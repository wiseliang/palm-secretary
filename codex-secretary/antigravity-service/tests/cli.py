"""Exercise checksum verification, candidate verification, and version retention."""
import hashlib
import io
import sys
import tarfile
import tempfile
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import cli_update

binary = b"test CLI payload"
archive = io.BytesIO()
with tarfile.open(fileobj=archive, mode="w:gz") as package:
    item = tarfile.TarInfo("antigravity")
    item.size = len(binary)
    package.addfile(item, io.BytesIO(binary))
payload = archive.getvalue()
release = cli_update.Release("1.5.21", "fixture", hashlib.sha512(payload).hexdigest())

with tempfile.TemporaryDirectory() as path:
    base = Path(path)
    current = base / "current"
    current.write_bytes(b"old")
    with patch.object(cli_update, "BASE", base), patch.object(cli_update, "open_https", side_effect=lambda *a, **k: io.BytesIO(payload)):
        def reject_unverified():
            raise AssertionError("unverified binary executed")

        try:
            cli_update.install(cli_update.Release(release.version, release.url, "0" * 128),
                               reject_unverified)
        except ValueError as error:
            assert "checksum" in str(error)
        else:
            raise AssertionError("Incorrect checksum was accepted")

        def verify():
            assert current.read_bytes() == b"old"
            assert (base / "candidate").read_bytes() == binary
            return release.version

        try:
            cli_update.install(release, lambda: "1.5.18")
        except ValueError:
            assert current.read_bytes() == b"old" and not (base / "candidate").exists()
        else:
            raise AssertionError("Incorrect candidate version was accepted")
        cli_update.install(release, verify)
        assert current.read_bytes() == binary and (base / "previous").read_bytes() == b"old"
        assert not (base / "candidate").exists()

assert cli_update.newer("1.5.9", "1.5.21")
assert not cli_update.newer("1.5.21", "1.5.9")
print("CLI checksum, candidate validation, atomic replacement and rollback file pass.")
