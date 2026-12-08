"""Receive a short-lived Worker or native R2 link into a persistent Modal Volume."""

import re
import subprocess
import sys
from pathlib import PurePosixPath

import modal

app = modal.App("chatgpt-r2-transfer-receiver")
volume = modal.Volume.from_name("chatgpt-r2-transfer-inputs", create_if_missing=True)
image = modal.Image.debian_slim(python_version="3.12").add_local_file(
    "pc2_receive.py", "/opt/transfer/pc2_receive.py", copy=True
).env({"PYTHONPATH": "/opt/transfer"})

NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$")


def check_download(url: str, sha256: str, name: str) -> None:
    """Reject destinations and source URLs outside the expected transfer contract."""
    from pc2_receive import validate_transfer_url
    validate_transfer_url(url)
    if not re.fullmatch(r"[0-9a-fA-F]{64}", sha256):
        raise ValueError("Expected a SHA-256 hex digest")
    if not NAME.fullmatch(name) or name in {".", ".."}:
        raise ValueError("Invalid destination filename")


@app.function(
    image=image,
    volumes={"/data": volume},
    cpu=0.125,
    memory=128,
    scaledown_window=2,
    timeout=2100,
)
def receive(url: str, sha256: str, name: str, extract: bool = False) -> dict:
    """Download and verify inside Modal, without a public upload endpoint."""
    check_download(url, sha256, name)
    output = f"/data/inputs/{name}"
    command = [
        sys.executable, "/opt/transfer/pc2_receive.py",
        "--url", url, "--sha256", sha256, "--output", output,
    ]
    if extract:
        if not name.lower().endswith(".zip"):
            raise ValueError("Extraction requires a .zip filename")
        command.extend(["--extract-to", f"/data/extracted/{PurePosixPath(name).stem}"])
    # Do not expose the signed URL via subprocess errors or result payloads.
    result = subprocess.run(command, capture_output=True, text=True, timeout=1950, check=False)
    if result.returncode:
        raise RuntimeError("Download or SHA-256 verification failed in Modal")
    volume.commit()
    return {"path": output, "sha256": sha256.lower(), "extracted": extract}


@app.function(image=image, cpu=0.125, memory=128, scaledown_window=2, timeout=60)
def resource_smoke() -> dict:
    """Exercise the smallest Modal request without accessing private files."""
    import hashlib
    import resource
    import tempfile
    from pathlib import Path

    # Exercise a 25 MiB resource smoke payload without retaining it in RAM.
    chunk = b"modal-lightweight-transfer-smoke\n" * 1024
    total = 25 * 1024 * 1024
    digest = hashlib.sha256()
    with tempfile.TemporaryDirectory() as root:
        target = Path(root) / "payload.txt"
        with target.open("wb") as output:
            remaining = total
            while remaining:
                block = chunk[:min(len(chunk), remaining)]
                output.write(block)
                digest.update(block)
                remaining -= len(block)
        verified = hashlib.sha256()
        with target.open("rb") as source:
            while block := source.read(1024 * 1024):
                verified.update(block)
        valid = verified.hexdigest() == digest.hexdigest()
    return {
        "verified": valid,
        "payload_bytes": total,
        "max_rss_kib": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss,
    }


@app.local_entrypoint()
def main(url: str = "", sha256: str = "", name: str = "attachment.bin",
         extract: bool = False, smoke: bool = False):
    """modal run modal/receive.py --url ... --sha256 ... --name ..."""
    if smoke:
        print(resource_smoke.remote())
        return
    check_download(url, sha256, name)
    print(receive.remote(url, sha256, name, extract))
