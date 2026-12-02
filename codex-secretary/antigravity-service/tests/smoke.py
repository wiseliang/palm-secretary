"""Exercise the web/ACP contract without a real account or production data."""
import grp
import hashlib
import http.client
import json
import os
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from urllib.parse import urlencode

APP = Path(__file__).resolve().parents[1]
ORIGIN = "https://ai.wiseliang.cloud"
REGION_REASON = "User location is not supported for the API use."
REGION_WARNING = f"\n⚠ FAILED_PRECONDITION (code 400): {REGION_REASON}\n"


class UnixConnection(http.client.HTTPConnection):
    def __init__(self, path):
        super().__init__("localhost", timeout=8)
        self.path = path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(str(self.path))


def fixture(client, workspaces, diagnosis):
    with client, client.makefile("rwb") as wire:
        def read():
            return json.loads(wire.readline())

        def write(value):
            wire.write((json.dumps(value) + "\n").encode())
            wire.flush()

        def response(request, value):
            write({"jsonrpc": "2.0", "id": request["id"], "result": value})

        def chunk(session_id, text):
            write({"jsonrpc": "2.0", "method": "session/update", "params": {
                "sessionId": session_id, "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": text}},
            }})

        try:
            assert read()["mode"] == "acp"
            write({"ok": True})
            message = read()
            assert message["method"] == "initialize"
            response(message, {"protocolVersion": 1, "agentCapabilities": {"sessionCapabilities": {"resume": {}, "close": {}}}})
            session = read()
            method = session["method"]
            assert method in {"session/new", "session/resume"}
            job_dir = Path(session["params"]["cwd"])
            if job_dir.parent != workspaces:
                assert str(job_dir) == "/home/antigravity/workspaces"
            if method == "session/resume":
                assert session["params"]["sessionId"] == "mock-session"
            response(session, {"sessionId": "mock-session",
                "models": {"currentModelId": "sample-high", "availableModels": [
                    {"modelId":"sample-high","name":"Sample (High)"}, {"modelId":"sample-low","name":"Sample (Low)"}
                ]}, "configOptions":[{"id":"model","currentValue":"sample","options":[{"value":"sample","name":"Sample"}]},
                                   {"id":"thought_level","currentValue":"high"}]})
            prompt = read()
            if prompt["method"] == "session/close":
                response(prompt,{})
                return
            if prompt["method"] == "session/set_config_option":
                assert prompt["params"]["configId"] == "thought_level" and prompt["params"]["value"] == "low"
                response(prompt, {"configOptions": [{"id":"model","currentValue":"sample"},
                                                   {"id":"thought_level","currentValue":"low"}]})
                prompt = read()
            assert prompt["method"] == "session/prompt"
            session_id = prompt["params"]["sessionId"]
            name = prompt["params"]["prompt"][0]["text"]
            if "PALM_DIALOG_OK" in name:
                assert method == "session/new" and job_dir.name.startswith(".dialog-check-") and not list(job_dir.iterdir())
                if diagnosis.get("quota"):
                    write({"jsonrpc": "2.0", "id": prompt["id"], "error": {"code": 429, "message": "Quota exhausted"}})
                else:
                    chunk(session_id, "PALM_DIA")
                    chunk(session_id, "LOG_OK")
                    response(prompt, {"stopReason": "end_turn"})
                close = read()
                assert close["method"] == "session/close"
                response(close, {})
                return
            if name.startswith("stop"):
                cancel = read()
                assert cancel["method"] == "session/cancel"
                response(prompt, {"stopReason": "cancelled"})
                return
            if method == "session/new":
                assert "inbox/输入.txt" in name
                assert (job_dir / "inbox" / "输入.txt").read_bytes() == b"hello"

                write({"jsonrpc": "2.0", "id": 99, "method": "session/request_permission", "params": {
                    "sessionId": session_id, "toolCall": {"title": "Write result"},
                    "options": [{"optionId": "allow", "kind": "allow_once", "name": "Allow once"},
                                {"optionId": "deny", "kind": "reject_once", "name": "Reject"}],
                }})
                outcome = read()
                assert outcome["result"]["outcome"]["optionId"] == "allow"
                (job_dir / "outbox" / "结果.txt").write_text("完成")
            if name.startswith("region RPC"):
                write({"jsonrpc": "2.0", "id": prompt["id"], "error": {"code": 400, "message": REGION_REASON}})
                return
            if name.startswith("login expired"):
                write({"jsonrpc": "2.0", "id": prompt["id"], "error": {"code": 401, "message": "Sign in"}})
                return
            if name.startswith("partial error"):
                (job_dir / "outbox" / "部分成果.txt").write_text("部分")
                chunk(session_id, "已有部分结果\n")
                write({"jsonrpc": "2.0", "id": prompt["id"], "error": {"code": 504, "message": "deadline exceeded"}})
                return
            if name.startswith("unknown warning"):
                chunk(session_id, "\n⚠ INTERNAL (code 500): Request could not complete.\n")
                response(prompt, {"stopReason": "end_turn"})
                return
            chunks = (REGION_WARNING[:35], REGION_WARNING[35:]) if name.startswith("region stream") else ("收到",)
            for text in chunks:
                chunk(session_id, text)
            response(prompt, {"stopReason": "end_turn"})
        except (BrokenPipeError, json.JSONDecodeError):
            return


def main():
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        state, work = root / "state", root / "work"
        state.mkdir()
        work.mkdir()
        web, engine = root / "web.sock", root / "engine.sock"
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        listener.bind(str(engine))
        listener.listen()
        diagnosis = {}

        def serve_fixture():
            while True:
                conn, _ = listener.accept()
                threading.Thread(target=fixture, args=(conn, work, diagnosis), daemon=True).start()

        threading.Thread(target=serve_fixture, daemon=True).start()
        env = {**os.environ, "STATE_DIRECTORY": str(state), "PALM_AGY_WORK": str(work),
               "PALM_AGY_WEB_SOCKET": str(web), "PALM_AGY_ENGINE": str(engine),
               "PALM_AGY_WEB_GROUP": grp.getgrgid(os.getgid()).gr_name, "PALM_AGY_ORIGIN": ORIGIN}

        def start_server():
            server = subprocess.Popen([sys.executable, str(APP / "server.py")], env=env)
            for _ in range(80):
                if web.exists():
                    return server
                if server.poll() is not None:
                    break
                time.sleep(.05)
            raise RuntimeError("Web process failed to start")

        process = start_server()

        def request(method, path, body=None, code=200, raw=False, origin=ORIGIN, extra=None):
            headers = {"Origin": origin, **(extra or {})}
            if body is not None:
                headers["Content-Type"] = "application/octet-stream" if raw else "application/json"
                body = body if raw else json.dumps(body).encode()
            conn = UnixConnection(web)
            try:
                conn.request(method, "/api/antigravity/" + path, body, headers)
                response = conn.getresponse()
                value = response.read()
                assert response.status == code, (response.status, value)
                return value if raw else json.loads(value)
            finally:
                conn.close()

        def wait_for(predicate):
            for _ in range(80):
                snapshot = request("GET", "state")
                result = predicate(snapshot)
                if result:
                    return result
                time.sleep(.075)
            raise AssertionError("Expected persisted state did not arrive")

        try:
            for _ in range(80):
                if web.exists():
                    break
                if process.poll() is not None:
                    raise RuntimeError("Web process failed")
                time.sleep(.05)
            request("POST", "projects", {"name": "private"}, code=403, origin="https://other.invalid")
            project = request("POST", "projects", {"name": "Smoke project"}, code=201)["id"]
            chat = request("POST", "chats", {"project": project, "title": "Smoke chat"}, code=201)["id"]
            models = request("GET", "models")
            assert models["default"]=="sample-high" and models["models"][1]["effort"]=="low"
            request("POST","models/select",{"project":project,"model":"sample-low"})
            request("POST","models/select",{"project":project,"model":"unlisted"}, code=409)
            request("POST","projects/update",{"id":project,"name":"课程项目"})
            request("POST","chats/update",{"id":chat,"title":"课程对话"})
            upload = "upload?" + urlencode({"project": project, "name": "输入.txt"})
            request("POST", upload, b"hello", code=201, raw=True)
            request("POST", upload, b"overwrite", code=409, raw=True)
            turn = {"chat": chat, "text": "write", "attachments": ["输入.txt"], "requestId": "1" * 32}
            request("POST", "turns", turn, code=202)
            request("POST", "turns", turn, code=202)
            approval = wait_for(lambda snapshot: snapshot["permission"])
            request("POST", "turns", {**turn, "text": "resume", "requestId": "2" * 32}, code=202)
            wait_for(lambda snapshot: snapshot["queued"] == 1)
            request("POST", "turns", {**turn, "text": "skip", "requestId": "4" * 32}, code=202)
            request("POST", "cancel", {"turn": "4" * 32})
            request("POST", "permissions", {"turn": turn["requestId"], "permission": approval["id"], "option": "allow"})
            wait_for(lambda snapshot: not snapshot["active"] and any(
                row["id"] == "2" * 32 and row["status"] == "completed" and row["reply"] == "收到"
                for row in snapshot["turns"]))
            before = request("GET", "state")["turns"]
            probe = request("POST", "engine/test-conversation", {"project": project})
            assert probe["ok"] and probe["model"] == "sample-low" and probe["code"] is None
            diagnosis["quota"] = True
            limited = request("POST", "engine/test-conversation", {"project": project})
            assert not limited["ok"] and limited["code"] == "quota"
            assert request("GET", "state")["turns"] == before
            assert not list(work.glob(".dialog-check-*"))
            download = "download?" + urlencode({"project": project, "name": "结果.txt"})
            assert request("GET", download, raw=True) == "完成".encode()
            assert request("GET", download.replace("download?", "preview?"), raw=True) == "完成".encode()
            history = request("GET", "tasks?" + urlencode({"project":project}))["tasks"]
            assert next(t for t in history if t["id"] == turn["requestId"])["results"] == ["结果.txt"]
            assert next(t for t in history if t["id"] == turn["requestId"])["model"] == "sample-low"
            assert request("GET", "search?" + urlencode({"project":project,"q":"收到"}))["results"]
            assert "write" in request("GET", "export?" + urlencode({"chat":chat}), raw=True).decode()
            request("POST","chats/update",{"id":chat,"archived":True})
            request("POST","turns",{**turn,"text":"blocked","requestId":"5"*32},code=409)
            request("POST","chats/update",{"id":chat,"archived":False})
            request("POST","projects/update",{"id":project,"archived":True})
            request("POST","files/delete",{"project":project,"kind":"inbox","name":"输入.txt"},code=409)
            request("POST","projects/update",{"id":project,"archived":False})
            (work / project / "outbox" / "linked.txt").symlink_to(state / "app.sqlite3")
            request("GET", "download?" + urlencode({"project": project, "name": "linked.txt"}), code=404)
            assert any(row["id"] == "4" * 32 and row["status"] == "cancelled"
                       for row in request("GET", "state")["turns"])
            request("POST", "turns", {**turn, "text": "stop", "requestId": "3" * 32}, code=202)
            time.sleep(.2)
            request("POST", "cancel", {"turn": "3" * 32})
            wait_for(lambda snapshot: not snapshot["active"] and snapshot["turns"][-1]["status"] == "cancelled")
            for request_id, text in (("8" * 32, "region stream"), ("9" * 32, "region RPC")):
                request("POST", "turns", {**turn, "text": text, "requestId": request_id}, code=202)
                failed = wait_for(lambda snapshot: next((item for item in snapshot["turns"]
                    if item["id"] == request_id and item["status"] == "failed"), None))
                assert not failed["reply"] and "当前地区不受支持" in failed["details"] and failed["failure_code"] == "region"
                assert failed["attachments"] == ["输入.txt"]
            request("POST", "turns", {**turn, "text": "partial error", "requestId": "b" * 32}, code=202)
            uncertain = wait_for(lambda snapshot: not snapshot["active"] and next((item for item in snapshot["turns"]
                if item["id"] == "b" * 32 and item["status"] == "interrupted"), None))
            assert uncertain["needs_review"] and uncertain["reply"].strip() == "已有部分结果" and uncertain["failure_code"] == "timeout"
            assert request("POST", "tasks/review", {"id": "b" * 32})["results"] == ["部分成果.txt"]
            request("POST", "tasks/review", {"id": "b" * 32, "confirmed": True})
            request("POST", "turns", {**turn, "text": "login expired", "requestId": "c" * 32}, code=202)
            expired = wait_for(lambda snapshot: snapshot["engine"] == "authorization_required" and next((item for item in snapshot["turns"]
                if item["id"] == "c" * 32 and item["status"] == "failed"), None))
            assert expired["failure_code"] == "authorization"
            assert request("POST", "engine/check", {})["engine"] == "ready"
            request("POST", "turns", {**turn, "text": "unknown warning", "requestId": "d" * 32}, code=202)
            warning = wait_for(lambda snapshot: not snapshot["active"] and next((item for item in snapshot["turns"]
                if item["id"] == "d" * 32 and item["status"] == "failed"), None))
            assert warning["failure_code"] == "upstream" and not warning["reply"]
            part_size = 8 * 1024 ** 2
            parts = [b"x" * part_size, b"y" * part_size, b"z" * (5 * 1024 ** 2 + 3)]
            upload_manifest = {"project": project, "name": "大文件.bin", "size": sum(map(len, parts)),
                               "hashes": [hashlib.sha256(part).hexdigest() for part in parts]}
            pending_upload = request("POST", "uploads/open", upload_manifest)
            session = {"project": project, "id": pending_upload["id"]}
            chunk_path = "uploads/chunk?" + urlencode(session)
            first_chunk = request("POST", chunk_path, parts[0], raw=True, extra={"X-Upload-Offset": "0"})
            assert json.loads(first_chunk)["received"] == part_size
            assert request("POST", chunk_path, parts[0], raw=True, extra={"X-Upload-Offset": "0"}) == first_chunk
            request("POST", chunk_path, parts[2], raw=True, extra={"X-Upload-Offset": str(part_size * 2)}, code=409)
            request("POST", chunk_path, parts[0], raw=True, extra={"X-Upload-Offset": str(part_size)}, code=422)
            request("POST", "uploads/complete", session, code=409)
            request("POST", "uploads/open", {**upload_manifest, "hashes": list(reversed(upload_manifest["hashes"])),
                                                "resumeId": session["id"]}, code=409)
            staged = request("GET", "state")
            assert staged["uploads"][0]["received"] == part_size
            assert not any(item["name"] == "大文件.bin" for item in staged["inbox"])
            process.terminate()
            process.wait(timeout=5)
            web.unlink(missing_ok=True)
            with sqlite3.connect(state/"app.sqlite3") as fixture_db:
                fixture_db.execute("INSERT INTO turns (id,chat_id,prompt,status,created,output_before) VALUES (?,?,?,?,?,?)",
                                   ("6"*32,chat,"recover","running",1,"{}"))
                fixture_db.execute("INSERT INTO turns (id,chat_id,prompt,status,created) VALUES (?,?,?,?,?)",
                                   ("7"*32,chat,"queued after restart","queued",2))
                fixture_db.execute("INSERT INTO turns (id,chat_id,prompt,status,created,reply) VALUES (?,?,?,?,?,?)",
                                   ("a"*32,chat,"previous rejection","completed",3,REGION_WARNING))
            recovery_root = work / ".palm-handoff-recovery"
            recovery_root.mkdir(parents=True, exist_ok=True)
            recovery_slots = []
            old_ts = time.time() - 30 * 86400
            for index in range(8):
                slot = recovery_root / f"slot-{index}"
                slot.mkdir()
                (slot / "marker.txt").write_text(f"keep-{index}", encoding="utf-8")
                if index < 3:
                    os.utime(slot, (old_ts, old_ts))
                recovery_slots.append(slot)
            process = start_server()
            assert all((slot / "marker.txt").exists() for slot in recovery_slots), "Handoff recovery points must never be pruned on startup"
            check = request("GET","state")
            assert check["reviewCount"]==1 and check["queued"]==1 and not check["active"]
            assert check["uploads"][0]["received"] == part_size
            resumed = request("POST", "uploads/open", {**upload_manifest, "resumeId": session["id"]})
            assert resumed["received"] == part_size
            for index in (1, 2):
                request("POST", chunk_path, parts[index], raw=True, extra={"X-Upload-Offset": str(index * part_size)})
            assert request("POST", "uploads/complete", session)["size"] == upload_manifest["size"]
            assert request("POST", "uploads/complete", session)["name"] == "大文件.bin"
            finished = request("GET", "state")
            assert not finished["uploads"] and any(item["name"] == "大文件.bin" for item in finished["inbox"])
            large = "download?" + urlencode({"project": project, "name": "大文件.bin", "kind": "inbox"})
            assert request("GET", large, raw=True) == b"".join(parts)
            discard = request("POST", "uploads/open", {**upload_manifest, "name": "取消.bin"})
            request("POST", "uploads/cancel", {"project": project, "id": discard["id"]})
            assert not request("GET", "state")["uploads"]
            migrated = next(item for item in check["turns"] if item["id"] == "a" * 32)
            assert migrated["status"] == "failed" and not migrated["reply"] and "当前地区不受支持" in migrated["details"]
            inspection = request("POST","tasks/review",{"id":"6"*32})
            assert inspection["needsReview"] and sorted(inspection["results"])==sorted(["结果.txt", "部分成果.txt"])
            request("POST","tasks/review",{"id":"6"*32,"confirmed":True})
            wait_for(lambda snapshot: not snapshot["active"] and any(
                item["id"] == "7" * 32 and item["status"] == "completed" for item in snapshot["turns"]))
            request("POST","files/delete",{"project":project,"kind":"inbox","name":"输入.txt"})
            assert not (work/project/"inbox"/"输入.txt").exists()
            print("Dialog isolation, OAuth and quota diagnostics, region classifications, resumable uploads, attachment recovery and task reconciliation passed.")
        finally:
            process.terminate()
            process.wait(timeout=5)
            listener.close()


if __name__ == "__main__":
    main()
