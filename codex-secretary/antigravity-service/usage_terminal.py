"""Read only the official /usage and /credits terminal panels."""
import fcntl
import os
import pty
import re
import select
import signal
import struct
import subprocess
import termios
import time


def quota_rows(rows):
    output = []
    group = None
    channel = None
    window = None
    for raw in rows:
        row = raw.strip()
        if re.fullmatch(r"[A-Z][A-Z0-9 &-]{1,76} MODELS", row):
            group = {"name": row, "weekly": None, "fiveHour": None}
            output.append(group)
            channel, window = None, None
        elif group is not None and "Weekly Limit Remaining" in row:
            channel, window = "weekly", None
        elif group is not None and "Five Hour Limit Remaining" in row:
            channel, window = "fiveHour", None
        elif group is not None and channel and (match := re.search(r"(\d{1,3}(?:\.\d+)?)%\s*$", row)):
            value = float(match.group(1))
            if 0 <= value <= 100:
                window = {"remaining": value, "reset": None}
                group[channel] = window
        elif window is not None:
            timing = re.fullmatch(r"Refreshes in ((?:\d+[dhms]\s*)+)", row)
            if timing:
                window["reset"] = timing.group(1).strip()
    return [group for group in output if group["weekly"] is not None or group["fiveHour"] is not None]


def credits_row(rows):
    for row in rows:
        if "Remaining AI Credits:" not in row:
            continue
        value = row.split("Remaining AI Credits:", 1)[1].strip()
        if "not enabled" in value.lower():
            return None, "Google 账号尚未启用 AI 积分。"
        if re.fullmatch(r"[0-9][0-9,]*(?:\.\d+)?(?:\s+AI)?(?:\s+Credits)?", value, re.I):
            return value.split()[0], None
    return None, None


def read_usage(binary):
    import pyte

    master, slave = pty.openpty()
    process = None
    try:
        rows, cols = 55, 138
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
        env = dict(os.environ, TERM="xterm-256color", AGY_CLI_HIDE_LOGO="1", LANG="C.UTF-8")
        process = subprocess.Popen([binary], cwd="/home/antigravity/workspaces",
                                   stdin=slave, stdout=slave, stderr=slave, env=env,
                                   start_new_session=True)
    finally:
        os.close(slave)
        if process is None:
            os.close(master)
    screen = pyte.Screen(cols, rows)
    stream = pyte.ByteStream(screen)

    def read_until(predicate, timeout):
        until = time.monotonic() + timeout
        while time.monotonic() < until and process.poll() is None:
            if select.select([master], [], [], 0.25)[0]:
                try:
                    chunk = os.read(master, 65536)
                except OSError:
                    break
                if not chunk:
                    break
                stream.feed(chunk)
            if predicate(screen.display):
                break
        return list(screen.display)

    def has(rows, pattern):
        return any(pattern in row for row in rows)

    try:
        first = read_until(lambda r: any(has(r, v) for v in (
            "for shortcuts", "esc to dismiss", "Choose your color scheme",
            "Terms of Service & Data Use", "Do you trust the contents", "Settings Error",
        )), 10)
        gates = ("Choose your color scheme", "Terms of Service & Data Use", "Do you trust the contents", "Settings Error")
        if any(has(first, gate) for gate in gates):
            return {"unavailable": "请先在官方终端完成首次设置，或核对终端配置。"}
        if has(first, "esc to dismiss"):
            os.write(master, b"\x1b")
            first = read_until(lambda r: has(r, "for shortcuts") and not has(r, "esc to dismiss"), 3)
        if not has(first, "for shortcuts"):
            return {"unavailable": "Google 官方终端尚未就绪。请检查账号连接。"}
        os.write(master, b"/usage\r")
        rows = read_until(lambda r: has(r, "Models & Quota") and has(r, "esc Close")
                          and bool(quota_rows(r)), 12)
        quotas = quota_rows(rows) if has(rows, "Models & Quota") else []
        os.write(master, b"\x1b")
        read_until(lambda r: has(r, "for shortcuts") and not has(r, "Models & Quota"), 3)
        os.write(master, b"/credits\r")
        credit_panel = read_until(lambda r: has(r, "Remaining AI Credits:"), 8)
        credits, note = credits_row(credit_panel)
        value = {"credits": credits, "creditMessage": note, "quota": quotas}
        if not quotas:
            value["unavailable"] = "本次查询未收到可显示的模型配额。"
        if credits is None and note is None:
            value["creditMessage"] = "本次查询未收到积分余额。"
        return value
    finally:
        os.close(master)
        if process.poll() is None:
            os.killpg(process.pid, signal.SIGTERM)
            try:
                process.wait(timeout=2)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait(timeout=2)
