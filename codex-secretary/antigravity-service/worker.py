"""Systemd socket worker for ACP and the CLI's interactive Google sign-in."""
import json
import os
import pty
import re
import select
import signal
import subprocess
import sys
import time
from urllib.parse import urlsplit
from cli_update import BASE, binary

AGY = str(binary())


def send(message):
    sys.stdout.write(json.dumps(message) + "\n")
    sys.stdout.flush()


def read_terminal(fd):
    try:
        return os.read(fd, 16384)
    except OSError:
        return b""


def google_login():
    master, slave = pty.openpty()
    env = dict(os.environ, SSH_CONNECTION="127.0.0.1 50000 127.0.0.1 22",
               TERM="dumb", NO_COLOR="1")
    process = subprocess.Popen([AGY, "acp", "--login"], stdin=slave, stdout=slave,
                               stderr=slave, env=env, start_new_session=True)
    os.close(slave)
    try:
        data = b""
        deadline = time.monotonic() + 30
        url = None
        while time.monotonic() < deadline and len(data) < 65536:
            if not select.select([master], [], [], 1)[0]:
                continue
            chunk = read_terminal(master)
            if not chunk:
                break
            data += chunk
            match = re.search(rb"https://accounts\.google\.com/[^\s\x1b]+", data)
            if match and b"press Enter" in data:
                url = match.group().decode("ascii")
                break
        if not url or urlsplit(url).hostname != "accounts.google.com":
            if process.poll() == 0:
                send({"already": True})
            else:
                send({"error": "未取得 Google 授权链接，请检查代理或通过 SSH 登录。"})
            return
        send({"url": url})
        if not select.select([sys.stdin], [], [], 600)[0]:
            return
        line = sys.stdin.buffer.readline(4096)
        if not line:
            return
        code = json.loads(line).get("code", "")
        if not isinstance(code, str) or not re.fullmatch(r"[A-Za-z0-9._~/-]{4,1000}", code):
            send({"error": "请粘贴 Google 页面显示的授权码。"})
            return
        try:
            import termios
            attrs = termios.tcgetattr(master)
            attrs[3] &= ~termios.ECHO
            termios.tcsetattr(master, termios.TCSANOW, attrs)
        except termios.error:
            pass
        os.write(master, code.encode("ascii") + b"\n")
        deadline = time.monotonic() + 90
        while process.poll() is None and time.monotonic() < deadline:
            if select.select([master], [], [], 1)[0] and not read_terminal(master):
                break
        if process.wait(timeout=3) == 0:
            send({"ok": True})
        else:
            send({"error": "Google 授权未完成，请重新生成链接后再试。"})
    except (OSError, ValueError, subprocess.TimeoutExpired):
        send({"error": "Google 授权未完成，请重新开始。"})
    finally:
        os.close(master)
        if process.poll() is None:
            os.killpg(process.pid, signal.SIGTERM)
            process.wait(timeout=5)


def main():
    hello = json.loads(sys.stdin.buffer.readline(256))
    if hello.get("mode") in ("acp", "cli-candidate"):
        cwd = hello.get("cwd")
        if isinstance(cwd, str) and re.fullmatch(r"/var/lib/palm-antigravity-workspaces/[0-9a-f]{32}/repository", cwd):
            os.environ.update(GIT_CONFIG_COUNT="1", GIT_CONFIG_KEY_0="safe.directory", GIT_CONFIG_VALUE_0=cwd)
        candidate = hello["mode"] == "cli-candidate"
        executable = str(BASE / "candidate") if candidate else AGY
        args = [executable, "acp", "--disable-telemetry", "--include-default-customizations=false"]
        if hello["mode"] == "acp" and os.environ.get("PALM_AGY_FULL_ACCESS") == "1":
            args.extend(["--sandbox=false", "--dangerously-skip-permissions"])
        else:
            args.append("--sandbox")
        version = (subprocess.check_output([executable, "--version"], text=True, timeout=5).strip()
                   if candidate else None)
        send({"ok": True, "version": version})
        os.execv(executable, args)
    if hello.get("mode") == "login":
        google_login()
    if hello.get("mode") == "usage":
        try:
            from usage_terminal import read_usage
            send(read_usage(AGY))
        except (OSError, ImportError, subprocess.SubprocessError):
            send({"unavailable": "暂时无法启动 Google 官方终端。"})


if __name__ == "__main__":
    main()
