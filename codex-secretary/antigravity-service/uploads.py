"""Durable attachment sessions. A chunk is acknowledged only after its bytes are synced."""
import hashlib
import json
import os
import re
import stat
import time

CHUNK_SIZE = 8 * 1024 ** 2
FILE_LIMIT = 95 * 1024 ** 2
TTL = 24 * 60 * 60
DIGEST = re.compile(r"[0-9a-f]{64}")


class UploadError(Exception):
    def __init__(self, message, status=409):
        super().__init__(message)
        self.status = status


class AttachmentUploads:
    def __init__(self, db, lock, work, file_folder, writable, require_space, name_ok):
        self.db = db
        self.lock = lock
        self.staging = work / ".palm-upload-staging"
        self.file_folder = file_folder
        self.writable = writable
        self.require_space = require_space
        self.name_ok = name_ok

    def initialize(self):
        self.staging.mkdir(mode=0o700, exist_ok=True)
        if self.staging.is_symlink() or not self.staging.is_dir():
            raise RuntimeError("Invalid attachment staging directory")
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS attachment_uploads (
                id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
                name TEXT NOT NULL, size INTEGER NOT NULL, hashes TEXT NOT NULL,
                received INTEGER NOT NULL DEFAULT 0, updated INTEGER NOT NULL,
                receipt TEXT, complete INTEGER NOT NULL DEFAULT 0
            );
            CREATE INDEX IF NOT EXISTS attachment_upload_project ON attachment_uploads(project_id,updated);
        """)
        with self.lock:
            self.cleanup()

    @staticmethod
    def info(folder, name):
        try:
            return os.stat(name, dir_fd=folder, follow_symlinks=False)
        except FileNotFoundError:
            return None

    @staticmethod
    def identity(info):
        if info is None or not stat.S_ISREG(info.st_mode):
            return None
        return f"{info.st_dev}:{info.st_ino}:{info.st_mtime_ns}:{info.st_size}"

    def part(self, upload_id):
        return self.staging / (upload_id + ".part")

    def update(self, sql, args):
        with self.db:
            self.db.execute(sql, args)

    def lookup(self, project_id, upload_id):
        if not isinstance(upload_id, str) or not DIGEST.fullmatch(upload_id):
            raise UploadError("上传会话无效。", 400)
        row = self.db.execute("SELECT * FROM attachment_uploads WHERE id=? AND project_id=?", (upload_id, project_id)).fetchone()
        if row is None:
            raise UploadError("上传会话已过期或取消，请重新选择文件。", 404)
        return row

    @staticmethod
    def summary(row):
        return {"id": row["id"], "name": row["name"], "size": row["size"],
                "received": row["received"], "complete": bool(row["complete"])}

    def remove(self, upload_id):
        self.part(upload_id).unlink(missing_ok=True)
        self.update("DELETE FROM attachment_uploads WHERE id=?", (upload_id,))

    def cleanup(self):
        cutoff = int(time.time()) - TTL
        for row in self.db.execute("SELECT id FROM attachment_uploads WHERE updated<?", (cutoff,)).fetchall():
            self.remove(row["id"])

    def canonical(self, row, folder):
        """Complete a publish whose HTTP connection or process ended after the file was linked."""
        current = self.info(folder, row["name"])
        if row["receipt"] and self.identity(current) == row["receipt"]:
            if not row["complete"]:
                os.fsync(folder)
                self.part(row["id"]).unlink(missing_ok=True)
                self.update("UPDATE attachment_uploads SET complete=1,updated=? WHERE id=?",
                            (int(time.time()), row["id"]))
            return True
        return False

    def list(self, project_id):
        with self.lock:
            self.cleanup()
            pending = self.db.execute(
                "SELECT * FROM attachment_uploads WHERE project_id=? AND complete=0 ORDER BY updated DESC", (project_id,),
            ).fetchall()
            if any(row["receipt"] for row in pending):
                with self.file_folder(project_id, "inbox") as folder:
                    pending = [row for row in pending if not self.canonical(row, folder)]
            return [self.summary(row) for row in pending]

    def open(self, project_id, body):
        name, size, hashes = body.get("name"), body.get("size"), body.get("hashes")
        if (not self.name_ok(name) or type(size) is not int or size < 1 or size > FILE_LIMIT
                or not isinstance(hashes, list) or len(hashes) != (size + CHUNK_SIZE - 1) // CHUNK_SIZE
                or any(not isinstance(value, str) or not DIGEST.fullmatch(value) for value in hashes)):
            raise UploadError("文件名、大小或分片校验信息无效。单个文件最多 95 MiB。", 400)
        manifest = json.dumps(hashes, separators=(",", ":"))
        key = hashlib.sha256(json.dumps([project_id, name, size, hashes], ensure_ascii=True).encode()).hexdigest()
        expected = body.get("resumeId")
        if expected is not None and expected != key:
            raise UploadError("所选文件与原上传内容不同，请重新选择原文件。")
        with self.lock, self.file_folder(project_id, "inbox") as folder:
            self.writable(project_id)
            self.cleanup()
            row = self.db.execute("SELECT * FROM attachment_uploads WHERE id=?", (key,)).fetchone()
            if row is not None and self.canonical(row, folder):
                return {**self.summary(row), "complete": True, "received": size}
            if self.info(folder, name) is not None:
                raise UploadError("已有同名附件，请改名后上传。")
            self.require_space()
            if row is not None and not row["complete"]:
                self.update("UPDATE attachment_uploads SET updated=? WHERE id=?", (int(time.time()), key))
                return self.summary(row)
            if expected is not None:
                raise UploadError("上传会话已过期或取消，请重新开始上传。", 404)
            if row is not None:
                self.remove(key)
            if self.db.execute("SELECT 1 FROM attachment_uploads WHERE project_id=? AND name=? AND complete=0",
                               (project_id, name)).fetchone():
                raise UploadError("该项目已有同名文件正在上传，请继续原上传或取消后重试。")
            total, project_total = self.db.execute(
                "SELECT count(*),count(CASE WHEN project_id=? THEN 1 END) FROM attachment_uploads WHERE complete=0", (project_id,),
            ).fetchone()
            if total >= 12 or project_total >= 4:
                raise UploadError("未完成的上传过多，请继续或取消已有上传。", 429)
            self.update("INSERT INTO attachment_uploads (id,project_id,name,size,hashes,updated) VALUES (?,?,?,?,?,?)",
                        (key, project_id, name, size, manifest, int(time.time())))
            return self.summary(self.lookup(project_id, key))

    def append(self, project_id, upload_id, offset, data):
        with self.lock:
            self.writable(project_id)
            row = self.lookup(project_id, upload_id)
            if offset < 0 or offset >= row["size"] or offset % CHUNK_SIZE or len(data) != min(CHUNK_SIZE, row["size"] - offset):
                raise UploadError("分片大小或位置不正确。", 400)
            expected = json.loads(row["hashes"])[offset // CHUNK_SIZE]
            if hashlib.sha256(data).hexdigest() != expected:
                raise UploadError("分片校验未通过，请重试。", 422)
            if offset < row["received"]:
                return self.summary(row)
            if offset != row["received"]:
                raise UploadError("服务器的上传位置已变化，请重新连接。")
            self.require_space()
            flags = os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK
            with os.fdopen(os.open(self.part(upload_id), flags, 0o660), "r+b") as content:
                info = os.fstat(content.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                    raise UploadError("上传暂存文件不可用。")
                if info.st_size < offset:
                    self.remove(upload_id)
                    raise UploadError("部分上传已丢失，请重新选择原文件开始。")
                content.truncate(offset)
                content.seek(offset)
                content.write(data)
                content.flush()
                os.fsync(content.fileno())
            if not offset:
                folder = os.open(self.staging, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
                try:
                    os.fsync(folder)
                finally:
                    os.close(folder)
            self.update("UPDATE attachment_uploads SET received=?,updated=? WHERE id=?",
                        (offset + len(data), int(time.time()), upload_id))
            return self.summary(self.lookup(project_id, upload_id))

    def complete(self, project_id, upload_id):
        with self.lock, self.file_folder(project_id, "inbox") as folder:
            self.writable(project_id)
            row = self.lookup(project_id, upload_id)
            result = {"name": row["name"], "size": row["size"]}
            if self.canonical(row, folder):
                return result
            if row["complete"]:
                raise UploadError("已上传的文件已变化，请重新选择文件。")
            if row["received"] != row["size"]:
                raise UploadError("分片尚未完整上传。")
            part = self.part(upload_id)
            info = part.lstat()
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size != row["size"]:
                raise UploadError("上传暂存文件未通过校验。")
            self.update("UPDATE attachment_uploads SET receipt=?,updated=? WHERE id=?",
                        (self.identity(info), int(time.time()), upload_id))
            try:
                os.link(part, row["name"], dst_dir_fd=folder, follow_symlinks=False)
            except FileExistsError:
                raise UploadError("已有同名附件，请改名后上传。") from None
            if not self.canonical(self.lookup(project_id, upload_id), folder):
                raise UploadError("附件未能确认保存，请重试。")
            return result

    def cancel(self, project_id, upload_id):
        with self.lock, self.file_folder(project_id, "inbox") as folder:
            row = self.lookup(project_id, upload_id)
            if self.canonical(row, folder) or row["complete"]:
                raise UploadError("文件已上传，可在附件列表里管理。")
            self.remove(upload_id)
            return {"ok": True}
