"""Same-origin browser companion. Nginx validates the existing Palm session."""
import contextlib
import errno
import hashlib
import json
import logging
import os
import re
import secrets
import select
import shutil
import signal
import socket
import socketserver
import sqlite3
import stat
import subprocess
import tempfile
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from urllib.parse import parse_qs, quote, urlsplit

from provider import apply_model, catalog_from_session, invalidate, model_catalog, usage_snapshot
from handoff_files import HandoffError, MAX_WIRE, TOKEN, WORKSPACE_GUIDE, install, preview_text, receipt, restore, snapshot
from uploads import AttachmentUploads, CHUNK_SIZE, UploadError
import cli_update

ORIGIN = os.environ.get("PALM_AGY_ORIGIN", "http://localhost").rstrip("/")
STATE = Path(os.environ.get("STATE_DIRECTORY", "/var/lib/palm-antigravity"))
WORK = Path(os.environ.get("PALM_AGY_WORK", "/var/lib/palm-antigravity-workspaces"))
ENGINE = os.environ.get("PALM_AGY_ENGINE", "/run/palm-antigravity-engine.sock")
WEB_SOCKET = Path(os.environ.get("PALM_AGY_WEB_SOCKET", "/run/palm-antigravity/web.sock"))
HANDOFF_GROUP = os.environ.get("PALM_HANDOFF_GROUP")
FILE_LIMIT = 20 * 1024 ** 2
MIN_FREE = 4 * 1024 ** 3
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
REGION_REASON = "User location is not supported for the API use."
REGION_WARNING = "⚠ FAILED_PRECONDITION (code 400): " + REGION_REASON
REGION_DETAIL = "Google 拒绝了本次请求：当前地区不受支持。请用官方 Antigravity 检查账号能否对话。"
DIALOGUE_ERRORS = {
    "authorization": "Google 登录已失效或尚未授权，请重新连接账号。",
    "region": REGION_DETAIL,
    "quota": "Google 返回额度或频率限制。可查看余额和重置时间，或尝试其他模型。",
    "model": "所选模型或推理强度当前不可用。请刷新模型列表并重新选择。",
    "timeout": "Antigravity 等待响应超时。请稍后测试对话或重试。",
    "connection": "Antigravity 连接中断。请检查服务器网络，再测试对话。",
    "upstream": "Antigravity 未完成请求。可先测试对话，再决定是否重试。",
    "no_response": "Antigravity 没有返回可确认的文字回复。请测试对话或重试。",
    "response_limit": "本轮达到响应长度上限。可拆成较小的任务后继续。",
    "interrupted": "服务重启，请先核对已有成果。",
}
TEST_PROMPT = "Reply with exactly PALM_DIALOG_OK. Do not call tools or write any files."
WARNING_LINE = re.compile(r"^\s*⚠\ufe0f?\s+([A-Z_]+)\s*\(code\s+([0-9]+)\):\s*(.*?)\s*$")
log = logging.getLogger("palm-antigravity")

lock = threading.RLock()
cli_lock = threading.Lock()
running = None
login = None
login_starting = False
probing = False
engine_result = None
conversation_checking = False
cli_job = {"state": "idle"}
cli_manifest = None
cli_version_cache = None
db = None
uploads = None
active_uploads = {}


class PublicError(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


class RpcError(RuntimeError):
    def __init__(self, message, code=None, reason=""):
        super().__init__(message)
        self.code = code
        self.reason = reason


class DialogueIssue(PublicError):
    def __init__(self, code):
        super().__init__(DIALOGUE_ERRORS[code], 409)
        self.code = code


def now():
    return int(time.time())


def cached_installed_version():
    global cli_version_cache
    binary_path = cli_update.binary()
    info = binary_path.stat()
    fingerprint = (str(binary_path), info.st_ino, info.st_mtime_ns, info.st_size)
    with cli_lock:
        if cli_version_cache and cli_version_cache[0] == fingerprint:
            return cli_version_cache[1]
    version = cli_update.installed_version()
    with cli_lock:
        cli_version_cache = (fingerprint, version)
    return version


def cli_status(refresh=False):
    global cli_manifest
    with lock:
        job = dict(cli_job)
    available = os.access(cli_update.BASE, os.W_OK)
    latest = installed = None
    error = None
    try:
        installed = cached_installed_version()
        with cli_lock:
            manifest = cli_manifest
            should_fetch = job["state"] != "running" and (refresh or not manifest or now() - manifest[0] >= 300)
        if should_fetch:
            fetched = (now(), cli_update.release_manifest())
            with cli_lock:
                cli_manifest = fetched
                manifest = fetched
        if manifest:
            latest = manifest[1].version
    except (OSError, KeyError, TypeError, ValueError, subprocess.SubprocessError):
        error = "暂时无法检查 Antigravity CLI 更新，请稍后重试。"
    return {"installedVersion": installed, "latestVersion": latest, "job": job, "enabled": available,
            "updateAvailable": bool(installed and latest and cli_update.newer(installed, latest)), "error": error}


def run_cli_update(version):
    def verify():
        with Wire("cli-candidate", rpc_timeout=10) as wire:
            wire.acp()
            return wire.engine_version

    try:
        release = cli_update.release_manifest()
        if release.version != version:
            raise PublicError("官方最新版本已变化，请重新检查更新。", 409)
        if cli_update.newer(cli_update.installed_version(), version):
            cli_update.install(release, verify)
            invalidate()
        result = {"state": "succeeded", "message": f"Antigravity CLI {version} 已就绪。"}
    except PublicError as error:
        result = {"state": "failed", "message": str(error)}
    except Exception:
        log.exception("Antigravity CLI update failed")
        result = {"state": "failed", "message": "Antigravity CLI 更新失败，仍可继续使用原版本。"}
    with lock:
        cli_job.update(result)
        start_next_queued()


def start_cli_update(version):
    if not isinstance(version, str) or not cli_update.VERSION.fullmatch(version):
        raise PublicError("请先检查可更新版本。")
    with lock:
        if cli_job["state"] == "running":
            raise PublicError("Antigravity CLI 正在更新。", 409)
        if running or login or conversation_checking or query("SELECT 1 FROM turns WHERE status='queued' LIMIT 1"):
            raise PublicError("请等待任务、授权或测试结束后再更新。", 409)
        if not os.access(cli_update.BASE, os.W_OK):
            raise PublicError("此部署尚未启用网页 CLI 更新。", 503)
        if shutil.disk_usage(cli_update.BASE).free < 2 * 1024 ** 3:
            raise PublicError("磁盘可用空间不足 2 GiB，请清理后重试。", 507)
        if not cli_manifest or cli_manifest[1].version != version or not cli_update.newer(cli_update.installed_version(), version):
            raise PublicError("当前版本无需更新，请重新检查。", 409)
        cli_job.update(state="running", message=None)
        threading.Thread(target=run_cli_update, args=(version,), daemon=True).start()
        return dict(cli_job)


def identifier():
    return uuid.uuid4().hex


def query(sql, args=()):
    with lock:
        return [dict(row) for row in db.execute(sql, args).fetchall()]


def execute(sql, args=()):
    with lock, db:
        db.execute(sql, args)


def found(sql, args, message):
    rows = query(sql, args)
    if not rows:
        raise PublicError(message, 404)
    return rows[0]


def initialize_db():
    global db
    db = sqlite3.connect(STATE / "app.sqlite3", check_same_thread=False)
    db.row_factory = sqlite3.Row
    db.executescript("""
        PRAGMA journal_mode=WAL;
        PRAGMA busy_timeout=5000;
        PRAGMA foreign_keys=ON;
        CREATE TABLE IF NOT EXISTS projects (
            id TEXT PRIMARY KEY, name TEXT NOT NULL, created INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS chats (
            id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
            title TEXT NOT NULL, session_id TEXT, updated INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS turns (
            id TEXT PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chats(id),
            prompt TEXT NOT NULL, reply TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL, details TEXT, created INTEGER NOT NULL,
            attachments TEXT NOT NULL DEFAULT '[]'
        );
    """)
    additions = {
        "projects": {"archived": "INTEGER NOT NULL DEFAULT 0", "model": "TEXT", "workdir": "TEXT"},
        "chats": {"archived": "INTEGER NOT NULL DEFAULT 0"},
        "turns": {
            "attachments": "TEXT NOT NULL DEFAULT '[]'", "model": "TEXT",
            "started": "INTEGER", "finished": "INTEGER", "output_before": "TEXT",
            "results": "TEXT NOT NULL DEFAULT '[]'", "needs_review": "INTEGER NOT NULL DEFAULT 0",
            "attention_dismissed": "INTEGER NOT NULL DEFAULT 0",
            "failure_code": "TEXT",
        },
    }
    with db:
        for table, fields in additions.items():
            present = {row["name"] for row in db.execute(f"PRAGMA table_info({table})")}
            for field, declaration in fields.items():
                if field not in present:
                    db.execute(f"ALTER TABLE {table} ADD COLUMN {field} {declaration}")
        db.execute("""
            UPDATE turns SET status='interrupted', needs_review=1, finished=?,
                details=?, failure_code='interrupted'
            WHERE status IN ('running','waiting','cancelling')
        """, (now(), DIALOGUE_ERRORS["interrupted"]))
        db.execute("""
            UPDATE turns SET status='failed', details=?, reply='', failure_code='region'
            WHERE status='completed' AND trim(reply, ?) = ?
        """, (REGION_DETAIL, " \n\r\t", REGION_WARNING))
        db.execute("UPDATE turns SET failure_code='region' WHERE status='failed' AND failure_code IS NULL AND details=?",
                   (REGION_DETAIL,))
        db.execute("CREATE INDEX IF NOT EXISTS turn_chat ON turns(chat_id)")
        db.execute("CREATE INDEX IF NOT EXISTS chat_project ON chats(project_id)")


def project(project_id):
    if not isinstance(project_id, str) or not re.fullmatch(r"[0-9a-f]{32}", project_id):
        raise PublicError("项目不存在。", 404)
    return found("SELECT * FROM projects WHERE id=?", (project_id,), "项目不存在。")


def chat(chat_id):
    if not isinstance(chat_id, str) or not re.fullmatch(r"[0-9a-f]{32}", chat_id):
        raise PublicError("对话不存在。", 404)
    return found("SELECT * FROM chats WHERE id=?", (chat_id,), "对话不存在。")


def writable(project_id, chat_id=None):
    target = project(project_id)
    if target["archived"] or (chat_id is not None and chat(chat_id)["archived"]):
        raise PublicError("项目或对话已归档，请先恢复。", 409)
    return target


def update_entity(kind, body):
    is_project = kind == "project"
    table, label = ("projects", "name") if is_project else ("chats", "title")
    with lock:
        record = (project if is_project else chat)(body.get("id"))
        if not is_project and project(record["project_id"])["archived"]:
            raise PublicError("请先恢复所属项目。", 409)
        values = {}
        if label in body:
            name = body[label]
            if not isinstance(name, str) or not 0 < len(name.strip()) <= (50 if is_project else 80):
                raise PublicError("名称长度无效。")
            values[label] = name.strip()
        if "archived" in body:
            if not isinstance(body["archived"], bool):
                raise PublicError("归档状态无效。")
            if body["archived"]:
                owner = "chats.project_id" if is_project else "chats.id"
                active = running and query(
                    f"SELECT 1 FROM turns JOIN chats ON chats.id=turns.chat_id WHERE {owner}=? AND turns.id=?",
                    (record["id"], running["id"]),
                )
                unfinished = query(
                    f"""SELECT 1 FROM turns JOIN chats ON chats.id=turns.chat_id
                    WHERE {owner}=? AND (turns.status='queued' OR turns.needs_review=1) LIMIT 1""",
                    (record["id"],),
                )
                if active or unfinished:
                    raise PublicError("请先结束、取消或核对该范围的任务。", 409)
            values["archived"] = int(body["archived"])
        if not values:
            raise PublicError("没有需要修改的字段。")
        fields = ",".join(f"{key}=?" for key in values)
        execute(f"UPDATE {table} SET {fields} WHERE id=?", (*values.values(), record["id"]))
        return {"ok": True}


def name_ok(name):
    return (isinstance(name, str) and 0 < len(name.encode("utf-8")) <= 220
            and name not in (".", "..") and not name.startswith(".")
            and not any(c in name for c in "/\\")
            and all(ord(c) >= 32 and ord(c) != 127 for c in name))


@contextlib.contextmanager
def file_folder(project_id, kind):
    project(project_id)
    if kind not in ("inbox", "outbox"):
        raise PublicError("文件目录无效。")
    root_fd = os.open(WORK, DIR_FLAGS)
    try:
        project_fd = os.open(project_id, DIR_FLAGS, dir_fd=root_fd)
        try:
            fd = os.open(kind, DIR_FLAGS, dir_fd=project_fd)
            try:
                yield fd
            finally:
                os.close(fd)
        finally:
            os.close(project_fd)
    finally:
        os.close(root_fd)


def file_list(project_id, kind, fingerprint=False):
    with file_folder(project_id, kind) as fd:
        files = []
        for name in os.listdir(fd):
            if not name_ok(name):
                continue
            try:
                info = os.stat(name, dir_fd=fd, follow_symlinks=False)
            except FileNotFoundError:
                continue
            if stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
                row = {"name": name, "size": info.st_size}
                if fingerprint:
                    row["stamp"] = f"{info.st_size}:{info.st_mtime_ns}:{info.st_ino}"
                files.append(row)
        return sorted(files, key=lambda item: item["name"])


def require_space():
    if shutil.disk_usage(WORK).free < MIN_FREE:
        raise PublicError("磁盘剩余不足 4 GiB，已暂停新任务和上传。", 507)


def create_project(name):
    require_space()
    if not isinstance(name, str) or not name.strip() or len(name.strip()) > 50:
        raise PublicError("请输入 1 到 50 个字符的项目名称。")
    project_id = identifier()
    folder = WORK / project_id
    folder.mkdir(mode=0o2770)
    try:
        for child in ("inbox", "outbox"):
            (folder / child).mkdir(mode=0o2770)
        (folder / "AGENTS.md").write_text(WORKSPACE_GUIDE, encoding="utf-8")
        execute("INSERT INTO projects (id,name,created) VALUES (?, ?, ?)", (project_id, name.strip(), now()))
    except Exception:
        shutil.rmtree(folder)
        raise
    return project(project_id)


class Wire:
    def __init__(self, mode, cwd=None, rpc_timeout=25):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.buffer = b""
        self.next_id = 0
        self.rpc_timeout = rpc_timeout
        try:
            self.sock.settimeout(10)
            self.sock.connect(ENGINE)
            self.send({"mode": mode, **({"cwd": cwd} if cwd else {})})
        except BaseException:
            self.sock.close()
            raise

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()

    def close(self):
        self.sock.close()

    def send(self, value):
        self.sock.sendall((json.dumps(value, ensure_ascii=False) + "\n").encode())

    def receive(self, timeout=1):
        until = time.monotonic() + timeout
        while b"\n" not in self.buffer:
            left = until - time.monotonic()
            if left <= 0 or not select.select([self.sock], [], [], left)[0]:
                raise TimeoutError()
            chunk = self.sock.recv(65536)
            if not chunk:
                raise ConnectionError("Antigravity 执行进程已断开。")
            self.buffer += chunk
            if len(self.buffer) > 4 * 1024 ** 2:
                raise ConnectionError("Antigravity 响应超出大小限制。")
        line, self.buffer = self.buffer.split(b"\n", 1)
        value = json.loads(line)
        if not isinstance(value, dict):
            raise ConnectionError("Antigravity 响应格式无效。")
        return value

    def request(self, method, params):
        self.next_id += 1
        self.send({"jsonrpc": "2.0", "id": self.next_id, "method": method, "params": params})
        return self.next_id

    def notify(self, method, params):
        self.send({"jsonrpc": "2.0", "method": method, "params": params})

    def respond(self, rpc_id, value):
        self.send({"jsonrpc": "2.0", "id": rpc_id, "result": value})

    def reject(self, rpc_id):
        self.send({"jsonrpc": "2.0", "id": rpc_id,
                   "error": {"code": -32601, "message": "Client method unavailable"}})

    def call(self, method, params, timeout=None):
        rpc_id = self.request(method, params)
        expires = time.monotonic() + (self.rpc_timeout if timeout is None else timeout)
        while time.monotonic() < expires:
            message = self.receive(max(0.05, expires - time.monotonic()))
            if "method" in message:
                if "id" in message:
                    self.reject(message["id"])
            elif message.get("id") == rpc_id:
                return self.result(message)
        raise TimeoutError()

    @staticmethod
    def result(message):
        if "error" in message:
            error = message.get("error") or {}
            if not isinstance(error, dict):
                raise RpcError("Antigravity 请求失败。")
            data = error.get("data")
            reason = str(data.get("status") or data.get("reason") or "") if isinstance(data, dict) else ""
            raise RpcError(str(error.get("message", "Antigravity 请求失败。")), error.get("code"), reason)
        return message.get("result") or {}

    def acp(self):
        hello = self.receive(10)
        if not hello.get("ok"):
            raise ConnectionError("Antigravity 执行服务未启动。")
        self.engine_version = hello.get("version")
        return self.call("initialize", {
            "protocolVersion": 1, "clientCapabilities": {},
            "clientInfo": {"name": "palm-antigravity", "version": "1.0.0"},
        })


def provider_failure(message, code=None):
    text = message.casefold()
    if REGION_REASON.casefold() in text or any(value in text for value in ("unsupported region", "region is not supported")):
        return "region"
    if code == 401 or any(value in text for value in ("authentication required", "not authenticated", "sign in", "unauthenticated",
                                                       "not logged in", "invalid_grant", "oauth token expired")):
        return "authorization"
    if code == 429 or any(value in text for value in ("resource_exhausted", "quota exceeded", "quota exhausted", "rate limit", "too many requests")):
        return "quota"
    if any(value in text for value in ("model not found", "model is not available", "model is unavailable", "unsupported model", "model_not_found", "model_not_available")):
        return "model"
    if code in (408, 504) or any(value in text for value in ("deadline_exceeded", "timed out", "timeout")):
        return "timeout"
    if any(value in text for value in ("econnreset", "econnrefused", "network error", "connection reset", "network unreachable")):
        return "connection"
    return None


def dialogue_failure(error):
    if isinstance(error, DialogueIssue):
        return error.code
    if isinstance(error, TimeoutError):
        return "timeout"
    if isinstance(error, OSError):
        return "connection"
    if isinstance(error, RpcError):
        return provider_failure(f"{error.reason} {error}", error.code) or "upstream"
    return "upstream"


def auth_required(error):
    return dialogue_failure(error) == "authorization"


def split_provider_warning(reply):
    lines = reply.rstrip().splitlines()
    if not lines:
        return None, reply
    warning = WARNING_LINE.fullmatch(lines[-1])
    if not warning:
        return None, reply
    reason, status, message = warning.groups()
    status_code = int(status)
    code = provider_failure(reason + " " + message, status_code) or ("upstream" if status_code >= 400 else None)
    return (code, "\n".join(lines[:-1]).rstrip()) if code else (None, reply)


def probe():
    global engine_result, probing
    with lock:
        if running or conversation_checking or probing or login_starting or cli_job["state"] == "running":
            return engine_result or "unknown"
        if login:
            return "authorizing"
        probing = True
    status = None
    try:
        with Wire("acp") as wire:
            try:
                wire.acp()
                result = wire.call("session/new", {"cwd": "/home/antigravity/workspaces", "mcpServers": []})
                if isinstance(result, dict) and result.get("sessionId"):
                    try:
                        wire.call("session/close", {"sessionId": result["sessionId"]}, timeout=4)
                    except (RpcError, OSError):
                        pass
                status = "ready"
            except RpcError as error:
                if not auth_required(error):
                    raise
                status = "authorization_required"
    finally:
        with lock:
            probing = False
            if status is not None:
                engine_result = status
                if engine_result == "ready":
                    start_next_queued()
    return status or engine_result or "unknown"


def release_login(token):
    global login
    with lock:
        if login and login["token"] == token:
            timer = login.get("timer")
            if timer:
                timer.cancel()
            login["wire"].close()
            login = None


def begin_login():
    global login, login_starting, engine_result
    with lock:
        if running or conversation_checking or probing or cli_job["state"] == "running":
            raise PublicError("请在任务结束后再授权。", 409)
        if login:
            return {"url": login["url"], "token": login["token"]}
        if login_starting:
            raise PublicError("正在生成 Google 授权链接，请稍候。", 409)
        login_starting = True
    wire = None
    try:
        wire = Wire("login")
        result = wire.receive(35)
        if result.get("already"):
            wire.close()
            wire = None
            with lock:
                engine_result = "ready"
                start_next_queued()
            return {"already": True}
        url = urlsplit(result.get("url", ""))
        if url.scheme != "https" or url.netloc != "accounts.google.com":
            raise PublicError(result.get("error", "暂时无法生成 Google 授权链接。"), 502)
        token = secrets.token_urlsafe(32)
        timer = threading.Timer(600, release_login, args=(token,))
        timer.daemon = True
        with lock:
            login = {"wire": wire, "token": token, "url": url.geturl(), "used": False, "timer": timer}
            wire = None
            timer.start()
            return {"url": login["url"], "token": token}
    except BaseException:
        if wire is not None:
            wire.close()
        raise
    finally:
        with lock:
            login_starting = False


def finish_login(token, code):
    global engine_result
    if not isinstance(code, str) or not re.fullmatch(r"[A-Za-z0-9._~/-]{4,1000}", code):
        raise PublicError("请粘贴 Google 页面显示的授权码。")
    with lock:
        if not login or not isinstance(token, str) or not secrets.compare_digest(token, login["token"]):
            raise PublicError("授权链接已过期，请重新开始。", 409)
        if login["used"]:
            raise PublicError("正在核对授权，请稍候。", 409)
        login["used"] = True
        wire = login["wire"]
    try:
        wire.send({"code": code})
        result = wire.receive(105)
        if not result.get("ok"):
            raise PublicError("Google 授权未完成，请重新生成链接后再试。", 502)
        invalidate()
        with lock:
            engine_result = "ready"
        return {"ok": True}
    finally:
        release_login(token)
        with lock:
            if engine_result == "ready":
                start_next_queued()


TERMINAL = {"cancelled", "completed", "failed", "interrupted", "stopped"}


def output_snapshot(project_id):
    try:
        return {item["name"]: item["stamp"] for item in file_list(project_id, "outbox", fingerprint=True)}
    except OSError:
        return None


def capture_results(turn_id, project_id):
    baseline = found("SELECT output_before FROM turns WHERE id=?", (turn_id,), "任务不存在。")["output_before"]
    current = output_snapshot(project_id)
    if baseline is None or current is None:
        return None
    before = json.loads(baseline)
    names = sorted(name for name, stamp in current.items() if before.get(name) != stamp)
    execute("UPDATE turns SET results=? WHERE id=?", (json.dumps(names, ensure_ascii=False), turn_id))
    return names


def update_turn(turn_id, status, details=None, failure_code=None, reply=None):
    if status in TERMINAL:
        execute("UPDATE turns SET status=?, details=?, finished=?, needs_review=?, failure_code=?, reply=coalesce(?,reply) WHERE id=?",
                (status, details, now(), int(status == "interrupted"), failure_code, reply, turn_id))
    else:
        execute("UPDATE turns SET status=?, details=? WHERE id=?", (status, details, turn_id))


def review_turn(body):
    turn_id = body.get("id")
    if not isinstance(turn_id, str):
        raise PublicError("任务不存在。", 404)
    with lock:
        record = found("""
            SELECT turns.*, chats.project_id FROM turns JOIN chats ON chats.id=turns.chat_id WHERE turns.id=?
        """, (turn_id,), "任务不存在。")
        if record["status"] not in TERMINAL or running and running["id"] == turn_id:
            raise PublicError("请等任务结束。", 409)
        results = capture_results(turn_id, record["project_id"]) if record["needs_review"] else json.loads(record["results"])
        if body.get("confirmed") is True and record["needs_review"]:
            execute("UPDATE turns SET needs_review=0 WHERE id=?", (turn_id,))
            start_next_queued()
        return {"results": results, "status": record["status"], "needsReview": bool(record["needs_review"] and body.get("confirmed") is not True)}


def permission(wire, state, message, session_id):
    data = message.get("params", {})
    if data.get("sessionId") != session_id:
        wire.respond(message["id"], {"outcome": {"outcome": "cancelled"}})
        return
    request_id = identifier()
    tool = data.get("toolCall") or {}
    options = [
        {"id": entry["optionId"], "label": entry.get("name", ""), "kind": entry.get("kind", "")}
        for entry in data.get("options", [])
        if entry.get("kind") in ("allow_once", "reject_once") and entry.get("optionId")
    ]
    if not options:
        wire.respond(message["id"], {"outcome": {"outcome": "cancelled"}})
        return
    details = str(tool.get("title") or tool.get("kind") or "工具操作")[:300]
    raw = tool.get("rawInput")
    if isinstance(raw, dict):
        args = "\n".join(f"{key}: {raw[key]}"[:600] for key in
                         ("command", "cmd", "path", "filePath", "url", "description")
                         if isinstance(raw.get(key), str))
        if args:
            details += "\n" + args
    decision = {"id": request_id, "options": options, "title": details, "choice": None}
    with lock:
        state["permission"] = decision
        update_turn(state["id"], "waiting", "等待你的审批。")
    until = time.monotonic() + 900
    while time.monotonic() < until and not state["cancel"].is_set() and not decision["choice"]:
        state["wake"].wait(0.4)
        state["wake"].clear()
    with lock:
        state["permission"] = None
        cancelled = state["cancel"].is_set()
        outcome = ({"outcome": "selected", "optionId": decision["choice"]}
                   if decision["choice"] and not cancelled else {"outcome": "cancelled"})
        wire.respond(message["id"], {"outcome": outcome})
        update_turn(state["id"], "cancelling" if cancelled else "running")


def session_params(project_id):
    root = WORK / project_id
    if project(project_id)["workdir"] == "repository":
        root /= "repository"
    return {"cwd": str(root), "mcpServers": []}


def configure_model(wire, session_id, session, selected):
    catalog = catalog_from_session(session)
    if not selected:
        return catalog["default"]
    item = next((entry for entry in catalog["models"] if entry["id"] == selected), None)
    if not item:
        raise DialogueIssue("model")
    if selected != catalog["default"]:
        try:
            apply_model(wire, session_id, session, item)
        except RpcError as error:
            if dialogue_failure(error) != "upstream":
                raise
            raise DialogueIssue("model") from error
        except ValueError as error:
            raise DialogueIssue("model") from error
    return selected


def record_failure(turn_id, code, uncertain=False, reply=None, details=None):
    global engine_result
    if code == "authorization":
        with lock:
            engine_result = "authorization_required"
    details = details or DIALOGUE_ERRORS[code]
    if uncertain:
        details += " 执行结果待核对，请先查看已有成果。"
    update_turn(turn_id, "interrupted" if uncertain else "failed", details, code, reply)


def conversation_test(project_id):
    global conversation_checking, engine_result
    with lock:
        if running or login or conversation_checking or cli_job["state"] == "running":
            raise PublicError("请等当前任务、账号授权或对话测试结束后再试。", 409)
        selected = project(project_id)["model"] if project_id is not None else None
        conversation_checking = True
    model = selected
    issue = None
    try:
        require_space()
        with tempfile.TemporaryDirectory(dir=WORK, prefix=".dialog-check-") as cwd, Wire("acp", rpc_timeout=10) as wire:
            os.chmod(cwd, 0o2770)
            capabilities = wire.acp()
            session = wire.call("session/new", {"cwd": cwd, "mcpServers": []})
            session_id = session.get("sessionId")
            if not session_id:
                raise RpcError("No session identifier received")
            with lock:
                engine_result = "ready"
            prompt_pending = False
            try:
                model = configure_model(wire, session_id, session, selected)
                request = wire.request("session/prompt", {"sessionId": session_id, "prompt": [{"type": "text", "text": TEST_PROMPT}]})
                prompt_pending = True
                response = ""
                deadline = time.monotonic() + 25
                while time.monotonic() < deadline:
                    message = wire.receive(max(.05, deadline - time.monotonic()))
                    method = message.get("method")
                    if method == "session/request_permission":
                        wire.respond(message["id"], {"outcome": {"outcome": "cancelled"}})
                        raise DialogueIssue("no_response")
                    if method == "session/update" and message.get("params", {}).get("sessionId") == session_id:
                        update = message["params"].get("update") or {}
                        if update.get("sessionUpdate") in ("tool_call", "tool_call_update"):
                            raise DialogueIssue("no_response")
                        if update.get("sessionUpdate") == "agent_message_chunk":
                            content = update.get("content") or {}
                            if content.get("type") == "text":
                                response += str(content.get("text", ""))
                                if len(response) > 2048:
                                    raise DialogueIssue("no_response")
                    elif method and "id" in message:
                        wire.reject(message["id"])
                    elif not method and message.get("id") == request:
                        prompt_pending = False
                        reason = wire.result(message).get("stopReason")
                        issue, _ = split_provider_warning(response)
                        if not issue and (reason != "end_turn" or response.strip() != "PALM_DIALOG_OK"):
                            issue = "no_response"
                        break
                else:
                    raise TimeoutError()
            finally:
                if prompt_pending:
                    try:
                        wire.notify("session/cancel", {"sessionId": session_id})
                    except OSError:
                        pass
                if "close" in capabilities.get("agentCapabilities", {}).get("sessionCapabilities", {}):
                    try:
                        wire.call("session/close", {"sessionId": session_id}, timeout=3)
                    except (OSError, RpcError, ValueError):
                        pass
    except (OSError, ValueError, RpcError, DialogueIssue) as error:
        issue = dialogue_failure(error)
    finally:
        with lock:
            if issue == "authorization":
                engine_result = "authorization_required"
            conversation_checking = False
            start_next_queued()
    return {"ok": issue is None, "code": issue, "message": DIALOGUE_ERRORS[issue] if issue else "模型已正常回复测试消息。",
            "model": model, "checkedAt": now()}


def process_turn(state, record, prompt, attachments):
    global running, engine_result
    buffered = ""
    last_flush = 0.0
    turn_id = state["id"]
    submitted = False
    tool_activity = False
    try:
        params = session_params(record["project_id"])
        cwd = params["cwd"] if params["cwd"].endswith("/repository") else None
        with Wire("acp", cwd=cwd) as wire:
            capabilities = wire.acp()
            session_id = record["session_id"]
            if session_id:
                session_support = capabilities.get("agentCapabilities", {}).get("sessionCapabilities", {})
                if "resume" not in session_support:
                    raise PublicError("当前 Antigravity 版本无法恢复已有对话，请新建对话。", 409)
                session = wire.call("session/resume", {**params, "sessionId": session_id}, timeout=45)
            else:
                session = wire.call("session/new", params, timeout=45)
                session_id = session.get("sessionId")
                if not session_id:
                    raise RpcError("无法创建 Antigravity 会话。")
                execute("UPDATE chats SET session_id=? WHERE id=?", (session_id, record["id"]))
            if state["cancel"].is_set():
                update_turn(turn_id, "cancelled")
                return
            selected_model = state["model"]
            actual_model = configure_model(wire, session_id, session, selected_model)
            if not selected_model and actual_model:
                execute("UPDATE turns SET model=? WHERE id=?", (actual_model, turn_id))
            with lock:
                engine_result = "ready"
            private_root = WORK / record["project_id"]
            separated = params["cwd"] != str(private_root)
            note = (f"\n\n当前项目的附件目录为 {private_root / 'inbox'}。生成的成果请保存到 {private_root / 'outbox'}。"
                    if separated else "")
            if attachments:
                note += "\n\n本轮选定的附件：\n" + "\n".join(
                    f"- {private_root / 'inbox' / item}" if separated else f"- inbox/{item}" for item in attachments)
            request = wire.request("session/prompt", {
                "sessionId": session_id,
                "prompt": [{"type": "text", "text": prompt + note}],
            })
            submitted = True
            cancel_at = None
            deadline = time.monotonic() + 3600
            while time.monotonic() < deadline:
                if state["cancel"].is_set() and cancel_at is None:
                    wire.notify("session/cancel", {"sessionId": session_id})
                    cancel_at = time.monotonic()
                if cancel_at and time.monotonic() - cancel_at > 15:
                    record_failure(turn_id, "timeout", True, details="执行进程未确认取消。")
                    return
                try:
                    message = wire.receive(0.8)
                except TimeoutError:
                    message = {}
                method = message.get("method")
                raw_params = message.get("params")
                data = raw_params if isinstance(raw_params, dict) else {}
                if method == "session/request_permission":
                    tool_activity = True
                    permission(wire, state, message, session_id)
                elif method == "session/update" and data.get("sessionId") == session_id:
                    update = data.get("update")
                    update = update if isinstance(update, dict) else {}
                    kind = update.get("sessionUpdate")
                    if kind == "agent_message_chunk":
                        content = update.get("content")
                        content = content if isinstance(content, dict) else {}
                        if content.get("type") == "text":
                            buffered += str(content.get("text", ""))
                    elif kind in ("tool_call", "tool_call_update"):
                        tool_activity = True
                        if update.get("title"):
                            update_turn(turn_id, "cancelling" if cancel_at else "running", str(update["title"])[:300])
                elif method and "id" in message:
                    wire.reject(message["id"])
                finished = not method and message.get("id") == request
                if buffered and (finished or time.monotonic() - last_flush > 0.25):
                    execute("UPDATE turns SET reply=substr(reply || ?, 1, 300000) WHERE id=?", (buffered, turn_id))
                    buffered = ""
                    last_flush = time.monotonic()
                if finished:
                    res = wire.result(message)
                    reason = res.get("stopReason", "") if isinstance(res, dict) else ""
                    if reason == "cancelled":
                        update_turn(turn_id, "cancelled")
                    else:
                        reply = query("SELECT reply FROM turns WHERE id=?", (turn_id,))[0]["reply"]
                        issue, partial = split_provider_warning(reply)
                        if issue:
                            record_failure(turn_id, issue, tool_activity or bool(partial.strip()), partial)
                        elif reason == "end_turn" and (reply.strip() or tool_activity):
                            with lock:
                                capture_results(turn_id, record["project_id"])
                                update_turn(turn_id, "completed")
                        elif reason == "end_turn":
                            record_failure(turn_id, "no_response")
                        elif tool_activity:
                            record_failure(turn_id, "response_limit" if reason == "max_tokens" else "upstream", True)
                        elif reason == "max_tokens":
                            update_turn(turn_id, "stopped", DIALOGUE_ERRORS["response_limit"], "response_limit")
                        else:
                            update_turn(turn_id, "stopped", "Antigravity 已结束这一轮，请查看已有回复。", "upstream")
                    return
            record_failure(turn_id, "timeout", True)
    except Exception as error:
        if not isinstance(error, (OSError, ValueError, RpcError, PublicError)):
            log.exception("Unexpected error during ACP turn")
        issue = dialogue_failure(error)
        if issue == "upstream":
            log.warning("ACP turn failed (%s)", type(error).__name__)
        reply = (query("SELECT reply FROM turns WHERE id=?", (turn_id,))[0]["reply"] + buffered)[:300000]
        _, reply = split_provider_warning(reply)
        buffered = ""
        uncertain = submitted and (tool_activity or bool(reply.strip()) or isinstance(error, (OSError, ValueError)))
        record_failure(turn_id, issue, uncertain, reply, str(error) if isinstance(error, PublicError) else None)
    finally:
        try:
            if buffered:
                execute("UPDATE turns SET reply=substr(reply || ?, 1, 300000) WHERE id=?", (buffered, turn_id))
        finally:
            with lock:
                try:
                    results = capture_results(turn_id, record["project_id"])
                    if submitted and results:
                        execute("""UPDATE turns SET status='interrupted', needs_review=1,
                            details=details || ' 检测到成果文件变化，请先核对。'
                            WHERE id=? AND status IN ('failed','stopped')""", (turn_id,))
                finally:
                    running = None
                    start_next_queued()


def start_next_queued():
    global running
    if running or login or login_starting or probing or conversation_checking or cli_job["state"] == "running" or engine_result == "authorization_required":
        return
    queued = query("""
        SELECT t.id,t.chat_id,t.prompt,t.attachments,t.model FROM turns t
        JOIN chats c ON c.id=t.chat_id JOIN projects p ON p.id=c.project_id
        WHERE t.status='queued' AND c.archived=0 AND p.archived=0 AND NOT EXISTS (
            SELECT 1 FROM turns blocked JOIN chats bc ON bc.id=blocked.chat_id
            WHERE bc.project_id=p.id AND blocked.needs_review=1
        ) ORDER BY t.rowid LIMIT 1
    """)
    if not queued:
        return
    turn = queued[0]
    record = chat(turn["chat_id"])
    baseline = output_snapshot(record["project_id"])
    execute("UPDATE turns SET status='running', started=?, output_before=? WHERE id=?",
            (now(), None if baseline is None else json.dumps(baseline, ensure_ascii=False), turn["id"]))
    running = {"id": turn["id"], "model": turn["model"], "chat": turn["chat_id"], "permission": None,
               "cancel": threading.Event(), "wake": threading.Event()}
    threading.Thread(target=process_turn, daemon=True,
                     args=(running, record, turn["prompt"], json.loads(turn["attachments"]))).start()


def start_turn(chat_id, body):
    prompt = body.get("text", "")
    if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > 50000:
        raise PublicError("请输入 1 到 50000 个字符的任务内容。")
    attachments = body.get("attachments", [])
    if not isinstance(attachments, list) or len(attachments) > 20 or any(not name_ok(x) for x in attachments):
        raise PublicError("附件选择无效。")
    request_id = body.get("requestId", "")
    if not isinstance(request_id, str) or not re.fullmatch(r"[0-9a-f]{32}", request_id):
        raise PublicError("任务编号无效。")
    require_space()
    with lock:
        record = chat(chat_id)
        previous = query("SELECT chat_id FROM turns WHERE id=?", (request_id,))
        if previous:
            if previous[0]["chat_id"] != chat_id:
                raise PublicError("任务编号冲突。", 409)
            return {"id": request_id}
        if cli_job["state"] == "running":
            raise PublicError("Antigravity CLI 正在更新，请稍后提交任务。", 409)
        if login or engine_result == "authorization_required":
            raise PublicError("请先授权 Google 账号。", 409)
        if query("SELECT count(*) AS size FROM turns WHERE status='queued'")[0]["size"] >= 20:
            raise PublicError("任务队列已满，请等待已有任务完成。", 409)
        target = writable(record["project_id"], chat_id)
        names = {item["name"] for item in file_list(record["project_id"], "inbox")}
        if not set(attachments) <= names:
            raise PublicError("有附件已不存在。")
        with db:
            db.execute("INSERT INTO turns (id, chat_id, prompt, status, created, attachments, model) VALUES (?,?,?,?,?,?,?)",
                       (request_id, chat_id, prompt, "queued", now(), json.dumps(attachments, ensure_ascii=False), target["model"]))
            db.execute("UPDATE chats SET updated=? WHERE id=?", (now(), chat_id))
        start_next_queued()
        return {"id": request_id}


def action(turn_id, body, cancel=False):
    if not isinstance(turn_id, str) or not re.fullmatch(r"[0-9a-f]{32}", turn_id):
        raise PublicError("任务不存在。", 404)
    with lock:
        if not running or running["id"] != turn_id:
            if cancel and query("SELECT id FROM turns WHERE id=? AND status='queued'", (turn_id,)):
                update_turn(turn_id, "cancelled")
                return {"ok": True}
            raise PublicError("任务已结束，请刷新查看。", 409)
        if cancel:
            running["cancel"].set()
            update_turn(turn_id, "cancelling")
        else:
            pending = running["permission"]
            if (not pending or pending["id"] != body.get("permission")
                    or pending["choice"] or running["cancel"].is_set()
                    or body.get("option") not in {opt["id"] for opt in pending["options"]}):
                raise PublicError("审批已处理或已失效。", 409)
            pending["choice"] = body["option"]
        running["wake"].set()
        return {"ok": True}


@contextlib.contextmanager
def upload_guard(project_id):
    with lock:
        writable(project_id)
        active_uploads[project_id] = active_uploads.get(project_id, 0) + 1
    try:
        yield
    finally:
        with lock:
            active_uploads[project_id] -= 1
            if not active_uploads[project_id]:
                del active_uploads[project_id]


def save_upload(project_id, name, stream, length):
    require_space()
    if not name_ok(name) or length is None or length < 1 or length > FILE_LIMIT:
        raise PublicError("请选择小于 20 MiB 的文件，文件名需有效。", 413)
    temporary = ".upload-" + identifier()
    with upload_guard(project_id), file_folder(project_id, "inbox") as folder:
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                     0o660, dir_fd=folder)
        try:
            with os.fdopen(fd, "wb") as out:
                remaining = length
                while remaining:
                    chunk = stream.read(min(remaining, 65536))
                    if not chunk:
                        raise PublicError("文件上传中断。")
                    out.write(chunk)
                    remaining -= len(chunk)
            try:
                with lock:
                    writable(project_id)
                    os.link(temporary, name, src_dir_fd=folder, dst_dir_fd=folder, follow_symlinks=False)
            except FileExistsError:
                raise PublicError("已有同名附件，请改名后上传。", 409) from None
        finally:
            os.unlink(temporary, dir_fd=folder)
    return {"name": name, "size": length}


def set_model(body):
    target = project(body.get("project"))
    selection = body.get("model")
    if selection is not None and not isinstance(selection, str):
        raise PublicError("模型参数无效。")
    try:
        catalog = model_catalog(Wire)
    except RpcError as error:
        if auth_required(error):
            raise PublicError("请先连接 Google 账号。", 409) from None
        raise
    selection = selection or catalog["default"]
    if not selection or selection not in {entry["id"] for entry in catalog["models"]}:
        raise PublicError("模型暂不可用，请刷新列表后再选择。", 409)
    with lock:
        writable(target["id"])
        execute("UPDATE projects SET model=? WHERE id=?", (selection, target["id"]))
    return {"model": selection}


def task_history(project_id, before, task_id=None):
    project(project_id)
    try:
        row_before = 2**63-1 if before is None else int(before)
        if not 0 < row_before < 2**63:
            raise ValueError()
    except (ValueError, TypeError):
        raise PublicError("任务游标无效。") from None
    rows = query("""
        SELECT t.rowid AS cursor,t.id,t.chat_id,c.title AS chat_title,
            substr(t.prompt,1,240) AS title,t.status,t.details,t.created,t.started,t.finished,
            t.model,t.results,t.needs_review,t.failure_code FROM turns t JOIN chats c ON c.id=t.chat_id
        WHERE c.project_id=? AND t.rowid<? AND (? IS NULL OR t.id=?) ORDER BY t.rowid DESC LIMIT 41
    """, (project_id, row_before, task_id, task_id))
    items = rows[:40]
    for item in items:
        item["results"] = json.loads(item["results"])
    return {"tasks": items, "next": items[-1]["cursor"] if len(rows)>40 else None}


def tasks_needing_attention():
    return query("""
        SELECT t.id,p.id AS projectId,p.name AS projectName,c.id AS chatId,
            substr(t.prompt,1,240) AS title,substr(t.details,1,300) AS details,
            CASE WHEN t.needs_review=1 THEN 'review' ELSE 'failed' END AS kind,
            coalesce(t.finished,t.started,t.created)*1000 AS updated
        FROM turns t JOIN chats c ON c.id=t.chat_id JOIN projects p ON p.id=c.project_id
        WHERE p.archived=0 AND c.archived=0 AND (
            t.needs_review=1 OR (t.status='failed' AND t.attention_dismissed=0))
        ORDER BY updated DESC,t.id DESC
    """)


def search(project_id, keyword):
    project(project_id)
    if not isinstance(keyword, str) or not 1 <= len(keyword.strip()) <= 100:
        return {"results": []}
    needle = keyword.strip()
    hits = query("""
        SELECT c.id AS chat_id, c.title, t.id AS turn_id, substr(t.prompt,1,180) AS prompt,
         CASE WHEN instr(lower(t.reply),lower(?))>0
           THEN substr(t.reply,max(1,instr(lower(t.reply),lower(?))-30),180) ELSE '' END AS excerpt
        FROM chats c LEFT JOIN turns t ON c.id=t.chat_id
        WHERE c.project_id=? AND
          (instr(lower(c.title),lower(?))>0 OR instr(lower(t.prompt),lower(?))>0 OR instr(lower(t.reply),lower(?))>0)
        ORDER BY coalesce(t.created,c.updated) DESC LIMIT 30
    """, (needle, needle, project_id, needle, needle, needle))
    return {"results": hits}


def export_chat(chat_id):
    record = chat(chat_id)
    parts = ["# " + record["title"], ""]
    turns = query("SELECT prompt,reply FROM turns WHERE chat_id=? ORDER BY rowid", (record["id"],))
    for turn in turns:
        parts.extend(["## 我", "", turn["prompt"], "", "## Antigravity", "", turn["reply"], ""])
    return record["title"], "\n".join(parts).encode("utf-8")


PREVIEW_TYPES = {
    ".txt": "text/plain; charset=utf-8", ".md": "text/plain; charset=utf-8",
    ".log": "text/plain; charset=utf-8", ".json": "text/plain; charset=utf-8",
    ".csv": "text/plain; charset=utf-8", ".yaml": "text/plain; charset=utf-8",
    ".yml": "text/plain; charset=utf-8", ".pdf": "application/pdf",
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
    ".gif": "image/gif", ".webp": "image/webp",
}


def delete_file(body):
    project_id, kind, name = body.get("project"), body.get("kind"), body.get("name")
    if not name_ok(name):
        raise PublicError("文件名无效。")
    with lock:
        writable(project_id)
        if query("""
            SELECT 1 FROM turns t JOIN chats c ON c.id=t.chat_id WHERE c.project_id=?
            AND (t.status IN ('running','waiting','cancelling','queued') OR t.needs_review=1) LIMIT 1
        """, (project_id,)):
            raise PublicError("项目有进行中、排队或待核对任务，暂不能删除文件。", 409)
        with file_folder(project_id, kind) as directory:
            info = os.stat(name, dir_fd=directory, follow_symlinks=False)
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                raise PublicError("文件不存在。", 404)
            os.unlink(name, dir_fd=directory)
    return {"ok": True}


def state_view(project_id, chat_id, turn_id=None):
    with lock:
        projects = query("SELECT * FROM projects ORDER BY archived,created DESC,id")
        project_ids = {entry["id"] for entry in projects}
        if project_id not in project_ids:
            project_id = next((row["id"] for row in projects if not row["archived"]), None)
        chats = query("SELECT id,title,updated,archived FROM chats WHERE project_id=? ORDER BY archived,updated DESC,id",
                      (project_id,)) if project_id else []
        if chat_id not in {entry["id"] for entry in chats}:
            chat_id = next((row["id"] for row in chats if not row["archived"]), None)
        anchor = query("SELECT rowid AS cursor FROM turns WHERE chat_id=? AND id=?", (chat_id, turn_id)) if turn_id and chat_id else []
        turns = query("""
            SELECT id,prompt,reply,status,details,created,model,needs_review,attachments,failure_code FROM turns
            WHERE chat_id=? AND rowid<=? ORDER BY rowid DESC LIMIT 100
        """, (chat_id, anchor[0]["cursor"] if anchor else 2**63-1))[::-1] if chat_id else []
        for turn in turns:
            turn["attachments"] = json.loads(turn["attachments"])
        review_count = query("""
            SELECT count(*) AS total FROM turns t JOIN chats c ON t.chat_id=c.id
            WHERE c.project_id=? AND t.needs_review=1
        """, (project_id,))[0]["total"] if project_id else 0
        pending_uploads = uploads.list(project_id) if project_id else []
        pending = running["permission"] if running and running["chat"] == chat_id else None
        permission_view = {key: pending[key] for key in ("id", "options", "title")} if pending and not pending["choice"] else None
        return {
            "projects": projects, "projectId": project_id,
            "chats": chats, "chatId": chat_id, "turns": turns,
            "focusedTurn": turn_id if anchor else None, "reviewCount": review_count,
            "inbox": file_list(project_id, "inbox") if project_id else [],
            "uploads": pending_uploads,
            "outbox": file_list(project_id, "outbox") if project_id else [],
            "active": {"id": running["id"], "chat": running["chat"]} if running else None,
            "permission": permission_view,
            "queued": query("SELECT count(*) AS size FROM turns WHERE status='queued'")[0]["size"],
            "engine": "authorizing" if login else (engine_result or "unknown"),
            "conversationChecking": conversation_checking,
        }


class Handler(BaseHTTPRequestHandler):
    server_version = "Palm"
    sys_version = ""

    def setup(self):
        super().setup()
        with contextlib.suppress(OSError):
            self.connection.settimeout(30)

    def address_string(self):
        return "local"

    def log_message(self, *args):
        pass

    def write_headers(self, status, kind, length, extra=()):
        self.send_response(status)
        if kind:
            self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(length))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
        for key, value in extra:
            self.send_header(key, value)
        self.end_headers()

    def send_json(self, value, status=200, etag=False):
        data = json.dumps(value, ensure_ascii=False).encode()
        extra = ()
        if etag and status == 200:
            tag = 'W/"' + hashlib.sha256(data).hexdigest()[:24] + '"'
            extra = (("ETag", tag),)
            inm = self.headers.get("If-None-Match", "")
            if inm and any(part.strip() == tag for part in inm.split(",")):
                self.write_headers(304, None, 0, extra)
                return
        self.write_headers(status, "application/json; charset=utf-8", len(data), extra)
        if self.command != "HEAD":
            self.wfile.write(data)

    def length(self):
        try:
            return int(self.headers["Content-Length"])
        except (ValueError, TypeError):
            return None

    def body(self):
        size = self.length()
        if size is None or not 0 < size <= 256 * 1024:
            raise PublicError("请求格式或长度无效。")
        if self.headers.get_content_type() != "application/json":
            raise PublicError("请求类型无效。", 415)
        try:
            data = json.loads(self.rfile.read(size))
        except (ValueError, UnicodeError):
            raise PublicError("请求格式无效。") from None
        if not isinstance(data, dict):
            raise PublicError("请求格式无效。")
        return data

    def download(self, project_id, name, directory="outbox", preview=False):
        if not name_ok(name):
            raise PublicError("文件名无效。")
        content_type = PREVIEW_TYPES.get(Path(name).suffix.lower()) if preview else "application/octet-stream"
        if not content_type:
            raise PublicError("此格式请下载后查看。", 415)
        with file_folder(project_id, directory) as folder:
            fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=folder)
            with os.fdopen(fd, "rb") as content:
                info = os.fstat(content.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                    raise PublicError("文件不存在。", 404)
                size = min(info.st_size, 256 * 1024) if preview and content_type.startswith("text/") else info.st_size
                disposition = "inline" if preview else "attachment"
                self.write_headers(200, content_type, size, (
                    ("Content-Disposition", f"{disposition}; filename*=UTF-8''" + quote(name, safe="")),
                ))
                remaining = size if self.command != "HEAD" else 0
                while remaining:
                    chunk = content.read(min(remaining, 65536))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    remaining -= len(chunk)

    def route(self, mutate):
        url = urlsplit(self.path)
        path = url.path
        params = {key: value[0] for key, value in parse_qs(url.query, max_num_fields=10).items()}
        if mutate and self.headers.get("Origin") != ORIGIN:
            raise PublicError("请从掌心助理网页发起请求。", 403)

        if not mutate:
            if path == "/api/antigravity/cli/version":
                return self.send_json(cli_status(params.get("refresh") == "1"))
            if path == "/api/antigravity/state":
                return self.send_json(state_view(params.get("project"), params.get("chat"), params.get("turn")), etag=True)
            if path == "/api/antigravity/download":
                return self.download(params.get("project"), params.get("name"), params.get("kind", "outbox"))
            if path == "/api/antigravity/preview":
                return self.download(params.get("project"), params.get("name"), params.get("kind", "outbox"), preview=True)
            if path == "/api/antigravity/tasks":
                return self.send_json(task_history(params.get("project"), params.get("before"), params.get("task")))
            if path == "/api/antigravity/search":
                return self.send_json(search(params.get("project"), params.get("q")))
            if path == "/api/antigravity/export":
                name, data = export_chat(params.get("chat"))
                self.write_headers(200, "text/markdown; charset=utf-8", len(data), (
                    ("Content-Disposition", "attachment; filename*=UTF-8''" + quote(name + ".md", safe="")),
                ))
                if self.command != "HEAD":
                    self.wfile.write(data)
                return
            if path == "/api/antigravity/models":
                try:
                    return self.send_json(model_catalog(Wire, force=params.get("refresh") == "1"))
                except RpcError as error:
                    if auth_required(error):
                        raise PublicError("请先连接 Google 账号。", 409) from None
                    raise
            if path == "/api/antigravity/usage":
                if engine_result == "authorization_required" or login:
                    raise PublicError("请先连接 Google 账号。", 409)
                return self.send_json(usage_snapshot(Wire, force=params.get("refresh") == "1"))
        else:
            if path == "/api/antigravity/uploads/chunk":
                length = self.length()
                if self.headers.get_content_type() != "application/octet-stream":
                    raise PublicError("分片格式无效。", 415)
                if length is None or not 1 <= length <= CHUNK_SIZE:
                    raise PublicError("分片大小无效。", 413)
                offset = self.headers.get("X-Upload-Offset", "")
                if not re.fullmatch(r"[0-9]{1,9}", offset):
                    raise PublicError("缺少有效的分片位置。")
                self.connection.settimeout(100)
                project_id = params.get("project")
                with upload_guard(project_id):
                    data = self.rfile.read(length)
                    if len(data) != length:
                        raise PublicError("分片上传中断，请继续上传。")
                    return self.send_json(uploads.append(project_id, params.get("id"), int(offset), data))
            if path == "/api/antigravity/upload":
                if self.headers.get_content_type() != "application/octet-stream":
                    raise PublicError("文件上传格式无效。", 415)
                result = save_upload(params.get("project"), params.get("name"), self.rfile, self.length())
                return self.send_json(result, 201)
            body = self.body()
            if path == "/api/antigravity/cli/update":
                return self.send_json(start_cli_update(body.get("version")), 202)
            if path == "/api/antigravity/uploads/open":
                return self.send_json(uploads.open(body.get("project"), body))
            if path == "/api/antigravity/uploads/complete":
                with upload_guard(body.get("project")):
                    return self.send_json(uploads.complete(body.get("project"), body.get("id")))
            if path == "/api/antigravity/uploads/cancel":
                return self.send_json(uploads.cancel(body.get("project"), body.get("id")))
            if path == "/api/antigravity/projects":
                return self.send_json(create_project(body.get("name")), 201)
            if path == "/api/antigravity/chats":
                writable(body.get("project"))
                chat_id = identifier()
                title = body.get("title")
                if not isinstance(title, str) or not title.strip() or len(title.strip()) > 80:
                    raise PublicError("请输入 1 到 80 个字符的对话名称。")
                with lock:
                    writable(body["project"])
                    execute("INSERT INTO chats (id,project_id,title,session_id,updated) VALUES (?,?,?,?,?)", (chat_id, body["project"], title.strip(), None, now()))
                return self.send_json({"id": chat_id}, 201)
            if path == "/api/antigravity/projects/update":
                return self.send_json(update_entity("project", body))
            if path == "/api/antigravity/chats/update":
                return self.send_json(update_entity("chat", body))
            if path == "/api/antigravity/tasks/review":
                return self.send_json(review_turn(body))
            if path == "/api/antigravity/files/delete":
                return self.send_json(delete_file(body))
            if path == "/api/antigravity/models/select":
                return self.send_json(set_model(body))
            if path == "/api/antigravity/turns":
                return self.send_json(start_turn(body.get("chat"), body), 202)
            if path == "/api/antigravity/permissions":
                return self.send_json(action(body.get("turn"), body))
            if path == "/api/antigravity/cancel":
                return self.send_json(action(body.get("turn"), body, cancel=True))
            if path == "/api/antigravity/engine/check":
                return self.send_json({"engine": probe()})
            if path == "/api/antigravity/engine/test-conversation":
                return self.send_json(conversation_test(body.get("project")))
            if path == "/api/antigravity/engine/login":
                return self.send_json(begin_login())
            if path == "/api/antigravity/engine/authorize":
                return self.send_json(finish_login(body.get("token"), body.get("code")))
        raise PublicError("路径不存在。", 404)

    def handle_route(self, mutate):
        try:
            self.route(mutate)
        except (PublicError, UploadError) as error:
            self.send_json({"error": str(error)}, error.status)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except OSError as error:
            if error.errno in (errno.ENOENT, errno.ELOOP, errno.ENOTDIR):
                self.send_json({"error": "文件或服务暂时不可用。"}, 404)
            else:
                log.warning("I/O error during %s (%s)", self.command, type(error).__name__)
                self.send_json({"error": "服务暂不可用，请检查服务器状态。"}, 503)
        except (RpcError, ValueError, TypeError) as error:
            log.warning("Request could not complete (%s)", type(error).__name__)
            self.send_json({"error": "操作未完成，请检查输入或 Antigravity 状态。"}, 502)
        except Exception:
            log.exception("Unhandled error during %s", self.command)
            with contextlib.suppress(OSError):
                self.send_json({"error": "服务暂时不可用，请稍后重试。"}, 500)

    def do_GET(self):
        self.handle_route(False)

    do_HEAD = do_GET

    def do_POST(self):
        self.handle_route(True)


class UnixHTTP(socketserver.UnixStreamServer):
    request_queue_size = 32
    max_workers = 16

    def __init__(self, server_address, RequestHandlerClass):
        self._pool = ThreadPoolExecutor(max_workers=self.max_workers, thread_name_prefix="palm-http")
        super().__init__(server_address, RequestHandlerClass)

    def process_request(self, request, client_address):
        self._pool.submit(self._process_request_thread, request, client_address)

    def _process_request_thread(self, request, client_address):
        try:
            self.finish_request(request, client_address)
        except Exception:
            self.handle_error(request, client_address)
        finally:
            self.shutdown_request(request)

    def server_close(self):
        try:
            super().server_close()
        finally:
            self._pool.shutdown(wait=False, cancel_futures=False)


class HandoffHandler(Handler):
    """Private Unix socket. The HTTPS gateway has no access to this listener."""

    def route(self, mutate):
        if not mutate or self.path != "/handoff":
            raise PublicError("路径不存在。", 404)
        size = self.length()
        if not size or size > MAX_WIRE or self.headers.get_content_type() != "application/json":
            raise PublicError("接替请求格式无效。", 400)
        self.connection.settimeout(30)
        body = json.loads(self.rfile.read(size))
        action = body.get("action")
        if action == "attention":
            return self.send_json({"tasks": tasks_needing_attention()})
        project_id = body.get("project")
        if not isinstance(project_id, str) or not re.fullmatch(r"[0-9a-f]{32}", project_id):
            raise PublicError("项目编号无效。", 400)
        root = WORK / project_id
        with lock:
            if action == "dismiss-failed":
                with db:
                    result = db.execute("""
                        UPDATE turns SET attention_dismissed=1
                        WHERE id=? AND status='failed' AND needs_review=0
                            AND chat_id IN (SELECT id FROM chats WHERE project_id=?)
                    """, (body.get("task"), project_id))
                return self.send_json({"ok": result.rowcount > 0})
            if action == "receipt":
                return self.send_json({"applied": root.is_dir() and receipt(root, body.get("id"))
                                       and bool(query("SELECT 1 FROM projects WHERE id=?", (project_id,)))})
            creating = action == "install" and body.get("targetVersion") is None
            if not creating:
                target = writable(project_id)
                self.assert_idle(project_id)
                workdir = target["workdir"]
            else:
                workdir = "repository" if body["package"]["manifest"]["git"] else None
            try:
                if action == "review-task":
                    task = found("""
                        SELECT t.id,substr(t.prompt,1,240) AS title,t.results,t.status,t.needs_review
                        FROM turns t JOIN chats c ON c.id=t.chat_id WHERE c.project_id=? AND t.id=?
                    """, (project_id, body.get("task")), "任务不存在。")
                    if task["status"] != "completed" or task["needs_review"]:
                        raise PublicError("只能从已完成的任务发起复核。", 409)
                    return self.send_json({"id": task["id"], "title": task["title"],
                                           "outputs": ["outbox/" + name for name in json.loads(task["results"])[:20]]})
                if action in {"snapshot", "inventory"}:
                    value = snapshot(root, workdir, body.get("data") is True, body.get("selection"),
                                     excluded=body.get("excluded"), inventory=action == "inventory",
                                     target=body.get("target") is True)
                    if action == "inventory":
                        return self.send_json(value)
                    if body.get("data") is not True:
                        recent = query("""
                            SELECT substr(t.prompt,1,140) AS title FROM turns t JOIN chats c ON c.id=t.chat_id
                            WHERE c.project_id=? ORDER BY t.rowid DESC LIMIT 4
                        """, (project_id,))
                        value = {"name": target["name"], "manifest": value,
                                 "recent": [row["title"].split("\n", 1)[0] for row in recent]}
                    return self.send_json(value)
                if action == "restore":
                    restore(root, body.get("id"))
                    return self.send_json({"ok": True})
                if action == "text":
                    return self.send_json({"text": preview_text(root, workdir, body.get("path"))})
                if action == "install":
                    token = body.get("id")
                    if not isinstance(token, str) or not TOKEN.fullmatch(token):
                        raise PublicError("交接编号无效。")
                    install(root, workdir, body, group=True)
                    name = str(body.get("name", "接手项目"))[:50]
                    chat_id = token.replace("-", "")
                    with db:
                        if creating:
                            db.execute("INSERT OR IGNORE INTO projects (id,name,created,workdir) VALUES (?,?,?,?)",
                                       (project_id, name, now(), workdir))
                        db.execute("INSERT OR IGNORE INTO chats (id,project_id,title,session_id,updated) VALUES (?,?,?,?,?)",
                                   (chat_id, project_id, "项目复核" if body.get("reviewCopy") is True else "项目接替", None, now()))
                    return self.send_json({"chat": chat_id})
            except HandoffError as error:
                raise PublicError(str(error), 409) from None
        raise PublicError("接替操作无效。", 400)

    @staticmethod
    def assert_idle(project_id):
        if active_uploads.get(project_id):
            raise PublicError("项目有文件正在上传，请等上传完成后再接替。", 409)
        unfinished = query("""
            SELECT 1 FROM turns JOIN chats ON turns.chat_id=chats.id WHERE chats.project_id=?
            AND (turns.status IN ('queued','running','waiting','cancelling') OR needs_review=1) LIMIT 1
        """, (project_id,))
        if unfinished:
            raise PublicError("Antigravity 项目有排队、执行中或待核对的任务，请处理后再接替。", 409)


def cleanup_stale_artifacts():
    cutoff = time.time() - 7 * 86400
    with contextlib.suppress(OSError):
        for entry in WORK.iterdir():
            if entry.name.startswith(".dialog-check-") and entry.is_dir() and not entry.is_symlink():
                shutil.rmtree(entry, ignore_errors=True)
    recovery_root = WORK / ".palm-handoff-recovery"
    if recovery_root.is_dir() and not recovery_root.is_symlink():
        entries = []
        with contextlib.suppress(OSError):
            for entry in recovery_root.iterdir():
                if entry.is_dir() and not entry.is_symlink():
                    with contextlib.suppress(OSError):
                        entries.append((entry.stat().st_mtime, entry))
        entries.sort(key=lambda item: item[0], reverse=True)
        for index, (mtime, entry) in enumerate(entries):
            if index >= 5 or mtime < cutoff:
                shutil.rmtree(entry, ignore_errors=True)


def main():
    import grp
    global uploads

    logging.basicConfig(level=logging.INFO)
    initialize_db()
    uploads = AttachmentUploads(db, lock, WORK, file_folder, writable, require_space, name_ok)
    uploads.initialize()
    cleanup_stale_artifacts()
    with lock:
        start_next_queued()
    WEB_SOCKET.unlink(missing_ok=True)
    private_server = None
    with UnixHTTP(str(WEB_SOCKET), Handler) as service:
        group_name = os.environ.get("PALM_AGY_WEB_GROUP", "www-data")
        os.chown(WEB_SOCKET, -1, grp.getgrnam(group_name).gr_gid)
        WEB_SOCKET.chmod(0o660)
        if HANDOFF_GROUP:
            internal = WEB_SOCKET.with_name("handoff.sock")
            internal.unlink(missing_ok=True)
            private_server = UnixHTTP(str(internal), HandoffHandler)
            os.chown(internal, -1, grp.getgrnam(HANDOFF_GROUP).gr_gid)
            internal.chmod(0o660)
            threading.Thread(target=private_server.serve_forever, daemon=True).start()

        def handle_shutdown(signum, _frame):
            log.info("Shutting down palm-antigravity on signal %s", signum)
            with lock:
                if running:
                    running["cancel"].set()
            threading.Thread(target=service.shutdown, daemon=True).start()
            if private_server is not None:
                threading.Thread(target=private_server.shutdown, daemon=True).start()

        signal.signal(signal.SIGTERM, handle_shutdown)
        signal.signal(signal.SIGINT, handle_shutdown)
        try:
            service.serve_forever()
        finally:
            if private_server is not None:
                private_server.server_close()
            if db is not None:
                with contextlib.suppress(sqlite3.Error):
                    db.close()


if __name__ == "__main__":
    main()
