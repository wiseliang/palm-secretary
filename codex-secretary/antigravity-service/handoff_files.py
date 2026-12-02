"""Local project snapshots and atomic installation, shared by both workspace owners."""
import base64
import contextlib
import ctypes
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import subprocess
import sys
import tempfile

MAX_BYTES = 32 * 1024 ** 2
MAX_FILES = 500
MAX_INVENTORY = 1200
MAX_WIRE = 46 * 1024 ** 2
MIN_FREE = 4 * 1024 ** 3
RESERVED = {".git", ".palm", ".palm-handoff", ".codex", ".gemini", ".antigravity", ".ssh",
            ".gnupg", ".npmrc", ".netrc", ".git-credentials", "__pycache__", "node_modules", ".venv", ".next"}
SECTIONS = {"inbox", "outbox", "work"}
TOKEN = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
HASH = re.compile(r"[0-9a-f]{40}")
WORKSPACE_GUIDE = "# Antigravity 项目\n\n附件目录为 `inbox/`，成果目录为 `outbox/`。\n"


class HandoffError(Exception):
    pass


def forbidden(name):
    lower = name.lower()
    return (lower in RESERVED or lower.startswith((".env", ".upload-")) or ".part-" in lower
            or lower.endswith((".pem", ".key", ".p12", ".pfx")) or lower in {"id_rsa", "id_ed25519"})


def file_path(value):
    if not isinstance(value, str) or len(value.encode("utf-8")) > 768:
        raise HandoffError("接替清单中有无效的文件路径。")
    parts = value.split("/")
    if (len(parts) < 2 or len(parts) > 20 or parts[0] not in SECTIONS
            or any(item in {"", ".", ".."} or "\\" in item or forbidden(item)
                   or any(ord(char) < 32 or ord(char) == 127 for char in item) for item in parts[1:])):
        raise HandoffError("接替清单中有无效或受保护的文件路径。")
    return parts[0], Path(*parts[1:])


def directory(root, workdir):
    if not workdir:
        return root
    raw = PurePosixPath(workdir)
    if raw.is_absolute() or any(part in {".", ".."} or forbidden(part) for part in raw.parts):
        raise HandoffError("该项目的工作目录暂不支持接替。")
    current = root
    for part in raw.parts:
        current /= part
        if current.is_symlink():
            raise HandoffError("该项目的工作目录包含符号链接。")
    return current


def git(root, *args, allowed=(0,), file_limit=None, output=subprocess.PIPE, input_data=None):
    env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
    env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL="/dev/null", GIT_TERMINAL_PROMPT="0",
               GIT_OPTIONAL_LOCKS="0")
    limit = ["/usr/bin/prlimit", f"--fsize={file_limit}", "--"] if file_limit else []
    result = subprocess.run([*limit, "/usr/bin/git", "-C", str(root), "-c", f"safe.directory={root}",
                             "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", *args],
                            env=env, input=input_data, stdout=output, stderr=subprocess.PIPE, timeout=22)
    if result.returncode not in allowed:
        raise HandoffError("Git 无法核对或恢复这个版本。请先检查仓库状态。")
    return result.stdout, result.returncode


def git_batch_sizes(root, objects):
    unique = list(dict.fromkeys(objects))
    if not unique:
        return {}
    payload = ("\n".join(unique) + "\n").encode("ascii")
    out, _ = git(root, "cat-file", "--batch-check=%(objectname) %(objectsize)", input_data=payload)
    sizes = {}
    for line in out.decode("ascii", "strict").splitlines():
        parts = line.split(" ", 1)
        if len(parts) != 2 or not parts[1].isdigit():
            raise HandoffError("Git 对象大小检查失败。")
        sizes[parts[0]] = int(parts[1])
    return sizes


def git_batch_blobs(root, objects):
    unique = list(dict.fromkeys(objects))
    if not unique:
        return {}
    payload = ("\n".join(unique) + "\n").encode("ascii")
    out, _ = git(root, "cat-file", "--batch", input_data=payload)
    blobs = {}
    pos = 0
    end = len(out)
    for obj in unique:
        nl = out.find(b"\n", pos)
        if nl == -1:
            raise HandoffError("Git 批量读取对象失败。")
        header = out[pos:nl].decode("ascii", "strict").split(" ")
        if len(header) < 3 or header[1] != "blob" or not header[2].isdigit():
            raise HandoffError("Git 批量读取对象类型异常。")
        size = int(header[2])
        start = nl + 1
        finish = start + size
        if finish > end:
            raise HandoffError("Git 对象数据被截断。")
        blobs[obj] = out[start:finish]
        pos = finish + 1
    return blobs


def git_files(root, project_root, selection):
    metadata = root / ".git"
    if not metadata.exists() and not metadata.is_symlink():
        return None, None, {}, {}, []
    if metadata.is_symlink() or not metadata.is_dir():
        raise HandoffError("该 Git 工作树使用外部元数据，首版暂不支持接替。")
    if (metadata / "objects" / "info" / "alternates").exists():
        raise HandoffError("该仓库依赖外部 Git 对象，首版暂不支持接替。")
    if git(root, "config", "--get-regexp", r"^filter\.", allowed=(0, 1))[1] == 0:
        raise HandoffError("该仓库启用了 Git 文件过滤器，首版暂不支持接替。")
    managed = ["inbox", "outbox", ".palm-handoff", "AGENTS.md"] if root == project_root else []
    tracked = {}
    index = git(root, "ls-files", "--stage", "-z")[0]
    for row in index.split(b"\0"):
        if not row:
            continue
        info, raw_name = row.split(b"\t", 1)
        mode, _, stage = info.decode("ascii").split()
        name = raw_name.decode("utf-8")
        if mode not in {"100644", "100755"} or stage != "0":
            raise HandoffError("Git 项目包含子模块、符号链接或未解决的冲突。")
        if root == project_root and name.split("/")[0] in {"inbox", "outbox"}:
            raise HandoffError("Git 跟踪了项目的附件或成果目录。")
        if selection is None:
            file_path("work/" + name)
        tracked[name] = mode == "100755"
    excluded = [f":(exclude,top){name}" for name in managed if name not in tracked]
    status = git(root, "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--", ".", *excluded)[0]
    if status and selection is None:
        raise HandoffError("Git 工作区还有未提交的改动。请先提交或整理，再转交。")
    head = git(root, "rev-parse", "--verify", "HEAD")[0].decode().strip()
    if not HASH.fullmatch(head):
        raise HandoffError("该 Git 仓库的对象格式暂不支持接替。")
    shallow_path = metadata / "shallow"
    shallow = shallow_path.read_text().splitlines() if shallow_path.is_file() else []
    if len(shallow) > MAX_FILES or any(not HASH.fullmatch(item) for item in shallow):
        raise HandoffError("Git 浅克隆信息无效。")
    repository = {"head": head, "shallow": sorted(shallow)}
    if selection is None:
        return repository, tracked, {}, {}, []
    if any((metadata / item).exists() for item in ("MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply")):
        raise HandoffError("请先结束 Git 合并或变基，再查看可接替的改动。")
    committed, dirty, excluded_paths = {}, {}, []
    for row in git(root, "ls-tree", "-rz", head)[0].split(b"\0"):
        if not row:
            continue
        info, raw = row.split(b"\t", 1)
        mode, kind, obj = info.decode().split()
        name = raw.decode("utf-8")
        if kind != "blob" or mode not in {"100644", "100755"}:
            raise HandoffError("Git 提交包含子模块或符号链接，暂不支持接替。")
        if root == project_root and name.split("/")[0] in {"inbox", "outbox"}:
            raise HandoffError("Git 跟踪了项目的附件或成果目录。")
        file_path("work/" + name)
        committed[name] = (obj, mode == "100755")
    for row in status.split(b"\0"):
        if not row:
            continue
        name = row[3:].decode("utf-8")
        candidate = root / name
        try:
            _, relative = file_path("work/" + name)
            target = safe_destination(root, relative)
            if target.exists() and not target.is_file():
                raise HandoffError("改动路径不是普通文件。")
        except HandoffError:
            if len(excluded_paths) < 40:
                excluded_paths.append("work/" + name)
            continue
        dirty[name] = "delete" if not candidate.exists() else "update" if name in committed else "add"
    if len(dirty) > MAX_FILES:
        raise HandoffError("Git 改动超过 500 个文件，请缩小项目范围。")
    if selection == "all":
        repository["index"] = hashlib.sha256(index).hexdigest()
    return repository, tracked, committed, dirty, excluded_paths


def read_regular(source, remaining, dir_fd=None):
    with os.fdopen(os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dir_fd), "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise HandoffError("接替只复制普通文件。")
        if info.st_size > remaining:
            raise HandoffError("本次接替超过 32 MiB 上限。")
        data = stream.read(remaining + 1)
    if len(data) > remaining:
        raise HandoffError("本次接替超过 32 MiB 上限。")
    return data, bool(info.st_mode & 0o111)


def read_project_file(root, source, remaining):
    relative = source.relative_to(root)
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    parent = os.open(root, flags)
    try:
        for part in relative.parts[:-1]:
            next_dir = os.open(part, flags, dir_fd=parent)
            os.close(parent)
            parent = next_dir
        return read_regular(relative.name, remaining, dir_fd=parent)
    finally:
        os.close(parent)


def manifest_version(manifest):
    canonical = {key: manifest[key] for key in ("files", "git", "omitted")}
    if "overlay" in manifest:
        canonical["overlay"] = manifest["overlay"]
    data = json.dumps(canonical, ensure_ascii=True, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(data.encode()).hexdigest()


@contextlib.contextmanager
def git_bundle(cwd, repository):
    with tempfile.TemporaryDirectory() as scratch:
        location = Path(scratch) / "repository.bundle"
        ceiling = MAX_BYTES + 1
        with location.open("wb") as stream:
            try:
                git(cwd, "bundle", "create", "-", "HEAD", file_limit=ceiling, output=stream)
            except HandoffError:
                if os.fstat(stream.fileno()).st_size != ceiling:
                    raise
        if git(cwd, "rev-parse", "--verify", "HEAD")[0].decode().strip() != repository["head"]:
            raise HandoffError("Git 版本刚刚发生变化，请重新预览。")
        yield location


def snapshot(root, workdir=None, include_data=False, selection=None, excluded=None, inventory=False, target=False):
    if root.is_symlink() or not root.is_dir():
        raise HandoffError("项目文件夹不可用。")
    cwd = directory(root, workdir)
    if not cwd.is_dir():
        raise HandoffError("该项目的工作目录不存在。")
    repository, tracked, committed, dirty, omitted = git_files(cwd, root, "all" if inventory else selection)
    git_dirty = bool(dirty or omitted)
    if selection == "choices":
        return {"git": repository, "dirty": [{"path": "work/" + name, "operation": op}
                for name, op in sorted(dirty.items())], "omitted": sorted(omitted)}
    excluded_paths = set(excluded or [])
    for name in excluded_paths:
        file_path(name)
    if repository and any(name.startswith("work/") for name in excluded_paths):
        raise HandoffError("已提交的 Git 文件只能随版本整体转交。")
    files, payload, items = {}, {}, {}
    reasons = {name: "受保护、符号链接或不支持的路径" for name in omitted}
    maximum = 128 * 1024 ** 2 if target else MAX_BYTES
    total = 0

    blob_sizes = {}
    blob_data = {}

    def add(section, name, source=None, executable=None, obj=None):
        nonlocal total
        key = f"{section}/{name}"
        file_path(key)
        if key in excluded_paths:
            return
        if inventory:
            size = blob_sizes[obj] if obj in blob_sizes else (int(git(cwd, "cat-file", "-s", obj)[0]) if obj is not None else source.lstat().st_size)
            items[key] = {"path": key, "size": size, "locked": section == "work" and repository is not None}
            if len(items) > MAX_INVENTORY:
                raise HandoffError("候选文件超过 1200 项，请先缩小项目范围。")
            return
        if len(files) >= (MAX_INVENTORY if target else MAX_FILES):
            raise HandoffError("本次接替超过 500 个文件上限。")
        if obj is None:
            data, mode = read_project_file(root, source, maximum - total)
        else:
            obj_size = blob_sizes[obj] if obj in blob_sizes else int(git(cwd, "cat-file", "-s", obj)[0])
            if obj_size > maximum - total:
                raise HandoffError("本次接替超过 32 MiB 上限。")
            data = blob_data[obj] if obj in blob_data else git(cwd, "cat-file", "blob", obj)[0]
            mode = False
        total += len(data)
        files[key] = {"size": len(data), "hash": hashlib.sha256(data).hexdigest(),
                      "executable": mode if executable is None else executable}
        if include_data:
            payload[key] = base64.b64encode(data).decode("ascii")

    def walk(section, base, prefix=""):
        if base.is_symlink():
            raise HandoffError("附件或成果目录为符号链接，无法安全接替。")
        if not base.is_dir():
            return
        for entry in sorted(base.iterdir()):
            relative = prefix + entry.name
            key = f"{section}/{relative}"
            if key in excluded_paths:
                continue
            if section == "work" and base == root and entry.name in {"inbox", "outbox", "AGENTS.md"}:
                continue
            if forbidden(entry.name) or entry.is_symlink():
                if entry.name == ".palm-handoff":
                    continue
                if inventory or excluded is not None:
                    if len(omitted) >= MAX_INVENTORY:
                        raise HandoffError("省略路径超过 1200 项，请先缩小项目范围。")
                if inventory or excluded is not None or len(omitted) < 40:
                    omitted.append(key)
                    reasons[key] = "符号链接" if entry.is_symlink() else "受保护或临时路径"
                continue
            file_path(f"{section}/{relative}")
            if entry.is_dir():
                walk(section, entry, relative + "/")
            elif entry.is_file():
                add(section, relative, entry)
            else:
                raise HandoffError("项目含有无法安全复制的特殊文件。")

    for section in ("inbox", "outbox"):
        walk(section, root / section)
    if tracked is None:
        if isinstance(selection, list) and selection:
            raise HandoffError("非 Git 项目没有可单独转交的未提交文件。")
        walk("work", cwd)
    elif selection is None and not inventory:
        for name, executable in tracked.items():
            add("work", name, cwd / name, executable)
    else:
        chosen = set() if inventory else set(dirty) if selection == "all" else {name.removeprefix("work/") for name in selection}
        if not chosen <= dirty.keys():
            raise HandoffError("所选改动已变化，请重新读取未提交文件。")
        committed_objs = [
            committed[name][0]
            for name in sorted(committed.keys() - chosen)
            if f"work/{name}" not in excluded_paths
        ]
        if committed_objs:
            blob_sizes.update(git_batch_sizes(cwd, committed_objs))
            if not inventory:
                if sum(blob_sizes[obj] for obj in committed_objs) <= maximum - total:
                    blob_data.update(git_batch_blobs(cwd, committed_objs))
        for name in sorted(committed.keys() | chosen):
            if name in chosen:
                if dirty[name] != "delete":
                    add("work", name, cwd / name)
            else:
                obj, executable = committed[name]
                add("work", name, executable=executable, obj=obj)

    if inventory:
        variants = []
        for name, operation in sorted(dirty.items()):
            candidate = cwd / name
            key = "work/" + name
            size = None if operation == "delete" else candidate.lstat().st_size
            variants.append({"path": key, "operation": operation, "size": size})
        bundle_size = 0
        if repository:
            with git_bundle(cwd, repository) as bundle:
                bundle_size = bundle.stat().st_size
        return {"files": list(items.values()), "edits": variants, "git": repository["head"] if repository else None, "gitDirty": git_dirty,
                "omitted": [{"path": name, "reason": reasons[name]} for name in sorted(reasons)],
                "bundleSize": bundle_size, "maxBytes": MAX_BYTES, "maxFiles": MAX_FILES}

    result = {"files": files, "git": repository, "omitted": sorted(omitted), "size": total}
    if selection is not None:
        result["dirty"] = [{"path": "work/" + name, "operation": op} for name, op in sorted(dirty.items())] if selection == "all" else []
        result["overlay"] = ["work/" + name for name in sorted(chosen)] if tracked is not None else []
    result["version"] = manifest_version(result)
    if not include_data and excluded is None:
        return result
    bundle = None
    if repository:
        with git_bundle(cwd, repository) as location:
            bundle_size = location.stat().st_size
            if bundle_size + total > MAX_BYTES:
                raise HandoffError("文件和 Git 版本包合计超过 32 MiB，请调整后重新预检。")
            if include_data:
                data, _ = read_regular(location, MAX_BYTES - total)
                bundle = {"data": base64.b64encode(data).decode("ascii"), "hash": hashlib.sha256(data).hexdigest()}
            if excluded is not None:
                result["bundleSize"] = bundle_size
    if not include_data:
        return result
    return {"manifest": result, "files": payload, "bundle": bundle}


def receipt(root, token):
    if not isinstance(token, str) or not TOKEN.fullmatch(token):
        raise HandoffError("交接编号无效。")
    marker = root / ".palm-handoff"
    if marker.is_symlink():
        raise HandoffError("项目的接替记录不可用。")
    return (marker / token).is_file() and not (marker / token).is_symlink()


def copy_local_tree(root, staged):
    remaining = 128 * 1024 ** 2

    def bounded_copy(source, dest):
        nonlocal remaining
        info = os.lstat(source)
        remaining -= info.st_size
        if not stat.S_ISREG(info.st_mode) or remaining < 0:
            raise HandoffError("原项目的本地文件过大或含特殊文件，暂不能安全合入。")
        return shutil.copy2(source, dest)

    shutil.copytree(root, staged, symlinks=True, copy_function=bounded_copy)


def checked_package(package):
    manifest = package["manifest"]
    if manifest_version(manifest) != manifest["version"] or set(package["files"]) != set(manifest["files"]):
        raise HandoffError("交接文件清单校验失败。")
    if len(manifest["files"]) > MAX_FILES:
        raise HandoffError("交接清单超过文件数量上限。")
    total = 0
    for name, entry in manifest["files"].items():
        file_path(name)
        data = base64.b64decode(package["files"][name], validate=True)
        total += len(data)
        if len(data) != entry["size"] or hashlib.sha256(data).hexdigest() != entry["hash"]:
            raise HandoffError("交接文件校验失败。")
    if manifest["git"]:
        layout = manifest["git"]
        if not HASH.fullmatch(layout["head"]) or any(not HASH.fullmatch(item) for item in layout["shallow"]):
            raise HandoffError("交接的 Git 版本无效。")
        bundle = base64.b64decode(package["bundle"]["data"], validate=True)
        total += len(bundle)
        if hashlib.sha256(bundle).hexdigest() != package["bundle"]["hash"]:
            raise HandoffError("交接的 Git 版本校验失败。")
    if total > MAX_BYTES:
        raise HandoffError("本次接替超过 32 MiB 上限。")
    return manifest


def safe_destination(folder, relative):
    dest = folder
    for part in relative.parts:
        dest /= part
        if dest.is_symlink():
            raise HandoffError("目标路径中出现符号链接，请先处理后再合入。")
    return dest


def apply_git(cwd, git_info, package, scratch, new):
    if new:
        cwd.mkdir(parents=True, exist_ok=True)
        git(cwd, "init", "--initial-branch=main")
    metadata = cwd / ".git"
    if git_info["shallow"]:
        previous = (metadata / "shallow").read_text().splitlines() if (metadata / "shallow").is_file() else []
        (metadata / "shallow").write_text("\n".join(sorted(set(previous + git_info["shallow"]))) + "\n")
    bundle = scratch / "incoming.bundle"
    bundle.write_bytes(base64.b64decode(package["bundle"]["data"], validate=True))
    git(cwd, "bundle", "unbundle", str(bundle))
    head = git_info["head"]
    if not new and git(cwd, "merge-base", "--is-ancestor", "HEAD", head, allowed=(0, 1))[1]:
        raise HandoffError("交回的 Git 版本无法快进。请先在两边核对提交。")
    git(cwd, "reset", "--hard", head)
    if git(cwd, "rev-parse", "HEAD")[0].decode().strip() != head:
        raise HandoffError("接替后的 Git 版本校验失败。")


def exchange(first, second):
    operation = ctypes.CDLL(None, use_errno=True).renameat2
    operation.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    if operation(-100, os.fsencode(first), -100, os.fsencode(second), 2) != 0:
        raise HandoffError("项目卷暂不支持原子合入，原项目仍可使用。")


def recovery_slot(root, token):
    if not isinstance(token, str) or not TOKEN.fullmatch(token):
        raise HandoffError("交接编号无效。")
    folder = root.parent / ".palm-handoff-recovery"
    slot = folder / token
    if folder.is_symlink() or slot.is_symlink():
        raise HandoffError("接替恢复目录不可用。")
    return slot


def recovery_digest(root):
    digest = hashlib.sha256()
    total = 0
    for folder, folders, files in os.walk(root, followlinks=False):
        parent = Path(folder)
        if parent == root and ".palm-handoff" in folders:
            folders.remove(".palm-handoff")
        folders.sort()
        for name in sorted(folders + files):
            entry = parent / name
            info = entry.lstat()
            digest.update(os.fsencode(entry.relative_to(root)) + b"\0" + str(info.st_mode).encode() + b"\0")
            if stat.S_ISLNK(info.st_mode):
                digest.update(os.fsencode(os.readlink(entry)) + b"\0")
            elif stat.S_ISREG(info.st_mode):
                data, _ = read_project_file(root, entry, 128 * 1024 ** 2 - total)
                total += len(data)
                if parent.name == ".git" and name == "index":
                    data = (git(parent.parent, "ls-files", "--stage", "-z")[0] + b"\0" +
                            git(parent.parent, "ls-files", "-v", "-z")[0])
                digest.update(hashlib.sha256(data).digest())
            elif not stat.S_ISDIR(info.st_mode):
                raise HandoffError("项目含有特殊文件，暂不能安全恢复。")
    return digest.hexdigest()


@contextlib.contextmanager
def staging(root, token, creating):
    if creating:
        with tempfile.TemporaryDirectory(dir=root.parent, prefix=".palm-handoff-stage-") as temporary:
            yield Path(temporary)
        return
    slot = recovery_slot(root, token)
    slot.parent.mkdir(mode=0o700, exist_ok=True)
    if slot.exists():
        shutil.rmtree(slot)
    slot.mkdir(mode=0o700)
    try:
        yield slot
    finally:
        (slot / "incoming.bundle").unlink(missing_ok=True)
        if not receipt(root, token):
            shutil.rmtree(slot)


def restore(root, token):
    slot = recovery_slot(root, token)
    backup = slot / "project"
    if not backup.is_dir() or backup.is_symlink():
        raise HandoffError("这次合入的恢复点不存在。")
    if not receipt(root, token) and receipt(backup, token):
        return
    if not receipt(root, token):
        raise HandoffError("项目的接替记录已变化，暂不能恢复。")
    try:
        expected = json.loads((root / ".palm-handoff" / token).read_text())["restoreDigest"]
    except (TypeError, ValueError, KeyError):
        raise HandoffError("这次合入的恢复记录不可用。") from None
    if recovery_digest(root) != expected:
        raise HandoffError("合入后项目已有新改动。请先保留这些改动，再恢复到合入前。")
    exchange(root, backup)
    for folder in (root.parent, slot):
        fd = os.open(folder, os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def preview_text(root, workdir, name):
    section, relative = file_path(name)
    folder = directory(root, workdir) if section == "work" else root / section
    try:
        data, _ = read_project_file(root, folder / relative, 64 * 1024)
        text = data.decode("utf-8")
        return text if not re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f]", text) else None
    except (OSError, UnicodeError, HandoffError):
        return None


def install(root, workdir, body, group=False):
    token = body["id"]
    if root.is_dir() and receipt(root, token):
        return
    package = body["package"]
    incoming = checked_package(package)
    creating = body["targetVersion"] is None
    selective = body.get("selective", False)
    overlay = set(incoming.get("overlay", []))
    requested = set(body["changes"]) | (overlay if creating else set())
    target_scan = "all" if selective else None
    if root.exists() == creating or root.is_symlink():
        raise HandoffError("目标项目版本已变化，请重新核对交接。")
    if not creating:
        old = snapshot(root, workdir, selection=target_scan, target=body.get("preflight") is True)
        if old["version"] != body["targetVersion"]:
            raise HandoffError("目标项目文件已变化，请重新核对差异。")
    if shutil.disk_usage(root.parent).free < MIN_FREE + 128 * 1024 ** 2:
        raise HandoffError("磁盘空间不足，暂时无法接替。")
    with staging(root, token, creating) as scratch:
        staged = scratch / "project"
        if creating:
            staged.mkdir(mode=0o770 if group else 0o700)
            if group:
                staged.chmod(0o2770)
            for section in ("inbox", "outbox"):
                (staged / section).mkdir(mode=0o770 if group else 0o700)
            (staged / "AGENTS.md").write_text(WORKSPACE_GUIDE, encoding="utf-8")
        else:
            copy_local_tree(root, staged)
        cwd = directory(staged, workdir)
        if incoming["git"] and body["gitChange"]:
            apply_git(cwd, incoming["git"], package, scratch, creating)
        def skip_git(name):
            return name.startswith("work/") and incoming["git"] and (not selective or creating and name not in overlay)
        for name in sorted(requested, key=lambda item: (-item.count("/"), item)):
            if name in incoming["files"]:
                continue
            section, relative = file_path(name)
            if skip_git(name):
                continue
            parent = cwd if section == "work" else staged / section
            dest = safe_destination(parent, relative)
            dest.unlink(missing_ok=True)
            while dest.parent != parent:
                dest = dest.parent
                try:
                    dest.rmdir()
                except OSError:
                    break
        for name in sorted(requested):
            entry = incoming["files"].get(name)
            if entry is None:
                continue
            section, relative = file_path(name)
            if skip_git(name):
                continue
            dest = safe_destination(cwd if section == "work" else staged / section, relative)
            dest.parent.mkdir(parents=True, exist_ok=True, mode=0o770 if group else 0o700)
            if dest.exists():
                dest.unlink()
            dest.write_bytes(base64.b64decode(package["files"][name], validate=True))
            dest.chmod((0o660 if group else 0o600) | ((0o110 if group else 0o100) if entry["executable"] else 0))
        actual = snapshot(staged, workdir, selection=target_scan, target=body.get("preflight") is True)
        if any(actual["files"].get(name) != incoming["files"].get(name) for name in requested):
            raise HandoffError("暂存文件与交接清单不一致，原项目仍可继续使用。")
        marker = staged / ".palm-handoff"
        if marker.is_symlink():
            raise HandoffError("目标项目的接替记录不可写。")
        marker.mkdir(mode=0o700, exist_ok=True)
        with (marker / token).open("x") as evidence:
            evidence.write(json.dumps({"restoreDigest": recovery_digest(staged) if not creating else None}) + "\n")
            evidence.flush()
            os.fsync(evidence.fileno())
        if creating:
            os.rename(staged, root)
        else:
            if snapshot(root, workdir, selection=target_scan, target=body.get("preflight") is True)["version"] != body["targetVersion"]:
                raise HandoffError("目标项目文件刚刚发生变化，请重新核对差异。")
            exchange(root, staged)
        fd = os.open(root.parent, os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def local_command(body):
    root = Path(body["root"])
    action = body["action"]
    if action in {"snapshot", "inventory"}:
        return snapshot(root, body.get("workdir"), body.get("data", False), body.get("selection"),
                        excluded=body.get("excluded"), inventory=action == "inventory", target=body.get("target") is True)
    if action == "receipt":
        return {"applied": root.is_dir() and receipt(root, body["id"])}
    if action == "install":
        install(root, body.get("workdir"), body)
        return {"ok": True}
    if action == "restore":
        restore(root, body["id"])
        return {"ok": True}
    if action == "text":
        return {"text": preview_text(root, body.get("workdir"), body["path"])}
    raise HandoffError("接替操作无效。")


if __name__ == "__main__":
    try:
        source = sys.stdin.buffer.read(MAX_WIRE + 1)
        if len(source) > MAX_WIRE:
            raise HandoffError("交接数据超过服务上限。")
        print(json.dumps(local_command(json.loads(source)), ensure_ascii=True))
    except HandoffError as error:
        print(json.dumps({"error": str(error)}, ensure_ascii=True))
    except (OSError, ValueError, TypeError, KeyError, subprocess.TimeoutExpired):
        print(json.dumps({"error": "项目文件或 Git 操作未完成。原项目仍可继续使用。"}, ensure_ascii=True))
