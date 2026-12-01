"""Install the official Antigravity CLI after verifying its release manifest."""
import hashlib
import json
import os
import platform
import re
import shutil
import subprocess
import tarfile
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from urllib.request import HTTPRedirectHandler, ProxyHandler, build_opener

BASE = Path("/var/lib/palm-antigravity-cli")
LEGACY = Path("/opt/palm-antigravity/bin/agy")
MANIFEST = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests"
VERSION = re.compile(r"[0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5}")
MAX_ARCHIVE = 400 * 1024 ** 2
MAX_BINARY = 512 * 1024 ** 2


@dataclass(frozen=True)
class Release:
    version: str
    url: str
    sha512: str


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def open_https(url, timeout=8):
    proxy = os.environ.get("PALM_AGY_CLI_PROXY")
    handlers = [NoRedirect()]
    if proxy:
        handlers.append(ProxyHandler({"https": proxy}))
    return build_opener(*handlers).open(url, timeout=timeout)


def binary():
    current = BASE / "current"
    return current if BASE.is_dir() and current.is_file() else LEGACY


def installed_version():
    output = subprocess.check_output([binary(), "--version"], timeout=5, stderr=subprocess.DEVNULL, text=True)
    version = output.strip()
    if not VERSION.fullmatch(version):
        raise ValueError("Unexpected Antigravity CLI version")
    return version


def newer(installed, latest):
    return tuple(map(int, latest.split("."))) > tuple(map(int, installed.split(".")))


def release_manifest():
    target = {
        "x86_64": ("amd64", "x64", "x64"),
        "aarch64": ("arm64", "arm", "arm64"),
    }.get(platform.machine())
    if platform.system() != "Linux" or not target:
        raise ValueError("Unsupported Antigravity CLI platform")
    architecture, directory, artifact = target
    with open_https(f"{MANIFEST}/linux_{architecture}.json") as response:
        value = json.loads(response.read(16384))
    release = Release(value["version"], value["url"], value["sha512"])
    if not VERSION.fullmatch(release.version) or not re.fullmatch(r"[0-9a-fA-F]{128}", release.sha512):
        raise ValueError("Invalid Antigravity release manifest")
    escaped_version = re.escape(release.version)
    if not re.fullmatch(
        rf"https://storage\.googleapis\.com/antigravity-public/antigravity-cli/"
        rf"{escaped_version}-[0-9]+/linux-{directory}/cli_linux_{artifact}\.tar\.gz",
        release.url,
    ):
        raise ValueError("Unexpected Antigravity download origin")
    return release


def stage_binary(release, destination):
    digest = hashlib.sha512()
    deadline = time.monotonic() + 900
    count = 0
    with tempfile.TemporaryFile(dir=destination.parent) as archive:
        with open_https(release.url, timeout=15) as response:
            while chunk := response.read1(1024 ** 2):
                count += len(chunk)
                if count > MAX_ARCHIVE or time.monotonic() > deadline:
                    raise ValueError("Antigravity download exceeded its limits")
                digest.update(chunk)
                archive.write(chunk)
        if digest.hexdigest() != release.sha512.lower():
            raise ValueError("Antigravity package checksum mismatch")
        archive.seek(0)
        with tarfile.open(fileobj=archive, mode="r:gz") as package:
            member = package.getmember("antigravity")
            if not member.isfile() or not 0 < member.size <= MAX_BINARY:
                raise ValueError("Invalid Antigravity binary in package")
            with package.extractfile(member) as source, destination.open("xb") as output:
                shutil.copyfileobj(source, output, 1024 ** 2)
    destination.chmod(0o755)


def install(release, verify):
    # Retain the existing installation until the engine has checked the candidate.
    with tempfile.TemporaryDirectory(prefix=".install-", dir=BASE) as root:
        stage = Path(root) / "agy"
        stage_binary(release, stage)
        candidate = BASE / "candidate"
        os.replace(stage, candidate)
        try:
            if verify() != release.version:
                raise ValueError("Antigravity engine did not confirm the expected version")
            current = BASE / "current"
            if current.is_file():
                previous = Path(root) / "previous"
                os.link(current, previous)
                os.replace(previous, BASE / "previous")
            os.replace(candidate, current)
        finally:
            candidate.unlink(missing_ok=True)
