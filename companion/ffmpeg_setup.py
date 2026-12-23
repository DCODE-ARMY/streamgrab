#!/usr/bin/env python3
"""
Finds ffmpeg, and downloads it on the first start when it is missing (Windows only).

The build comes from yt-dlp's own ffmpeg project and is checked against the SHA-256 published with
it. Nothing is installed system-wide: the files go to companion/bin. An existing ffmpeg, there or on
the PATH, is always used as it is.
"""

import hashlib
import os
from pathlib import Path, PurePosixPath
import platform
import shutil
import subprocess
import sys
import tempfile
import urllib.request
import zipfile

BIN_DIR = Path(__file__).resolve().parent / "bin"
RELEASE_URL = "https://github.com/yt-dlp/FFmpeg-Builds/releases/download/latest"
TIMEOUT_SEC = 30


class SetupError(Exception):
    pass


def exe(name: str) -> str:
    return f"{name}.exe" if os.name == "nt" else name


def find_ffmpeg_dir() -> str | None:
    if (BIN_DIR / exe("ffmpeg")).exists():
        return str(BIN_DIR)
    on_path = shutil.which("ffmpeg")
    return str(Path(on_path).resolve().parent) if on_path else None


def is_complete() -> bool:
    if all((BIN_DIR / exe(n)).exists() for n in ("ffmpeg", "ffprobe")):
        return True
    return bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))


def windows_asset() -> str | None:
    """The smaller "shared" build: the same ffmpeg, with its libraries in DLLs next to it."""
    if os.name != "nt":
        return None
    arch = {"AMD64": "win64", "ARM64": "winarm64"}.get(platform.machine().upper())
    return f"ffmpeg-master-latest-{arch}-gpl-shared.zip" if arch else None


def _open(url: str):
    req = urllib.request.Request(url, headers={"User-Agent": "streamgrab-companion"})
    return urllib.request.urlopen(req, timeout=TIMEOUT_SEC)


def _published_checksum(base_url: str, asset: str) -> str:
    with _open(f"{base_url}/checksums.sha256") as res:
        for line in res.read().decode("utf-8", "replace").splitlines():
            digest, _, name = line.strip().partition(" ")
            if name.strip().lstrip("*") == asset:
                return digest.lower()
    raise SetupError("no published checksum for this download")


def _download(url: str, dest: Path) -> str:
    digest = hashlib.sha256()
    with _open(url) as res, open(dest, "wb") as f:
        total = int(res.headers.get("Content-Length") or 0)
        done = 0
        shown = -1
        while chunk := res.read(1024 * 1024):
            f.write(chunk)
            digest.update(chunk)
            done += len(chunk)
            percent = done * 100 // total if total else 0
            if percent != shown:
                shown = percent
                print(f"\r  {done // 2**20} of {total // 2**20} MB ({percent}%)", end="", flush=True)
        print()
    if total and done != total:
        raise SetupError("the download was cut off")
    return digest.hexdigest()


def _extract(archive: Path, dest: Path):
    wanted = {"ffmpeg.exe", "ffprobe.exe"}
    with zipfile.ZipFile(archive) as z:
        for info in z.infolist():
            path = PurePosixPath(info.filename)
            if info.is_dir() or path.parent.name != "bin":
                continue
            if path.name in wanted or path.suffix == ".dll":
                # Only the bare name is used, so an archive cannot write outside dest
                with z.open(info) as src, open(dest / path.name, "wb") as out:
                    shutil.copyfileobj(src, out)
    if not all((dest / name).exists() for name in wanted):
        raise SetupError("the download does not contain ffmpeg")


def _runs(program: Path) -> bool:
    try:
        return subprocess.run([str(program), "-version"], capture_output=True, timeout=60).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def install(bin_dir: Path, base_url: str, asset: str):
    """Download, verify and only then move the files into place."""
    bin_dir.parent.mkdir(parents=True, exist_ok=True)
    # Next to the target, so the final move stays on one drive
    with tempfile.TemporaryDirectory(prefix=".ffmpeg-", dir=bin_dir.parent) as tmp:
        archive = Path(tmp) / "ffmpeg.zip"
        unpacked = Path(tmp) / "bin"
        unpacked.mkdir()

        expected = _published_checksum(base_url, asset)
        if _download(f"{base_url}/{asset}", archive) != expected:
            raise SetupError("the download does not match its published checksum")
        _extract(archive, unpacked)
        if not (_runs(unpacked / "ffmpeg.exe") and _runs(unpacked / "ffprobe.exe")):
            raise SetupError("the downloaded ffmpeg does not start on this PC")

        bin_dir.mkdir(exist_ok=True)
        for f in unpacked.iterdir():
            os.replace(f, bin_dir / f.name)


def main() -> int:
    """Never fails: the companion is still useful for single-file videos without ffmpeg."""
    if is_complete():
        return 0
    asset = windows_asset()
    if not asset:
        print("ffmpeg was not found. Install it with your package manager (for example: sudo apt install ffmpeg).")
        return 0
    print("ffmpeg is missing. Downloading it once (about 90 MB)...")
    try:
        install(BIN_DIR, RELEASE_URL, asset)
        print(f"ffmpeg is ready in {BIN_DIR}")
    except (SetupError, OSError, zipfile.BadZipFile) as exc:
        print(f"Could not set up ffmpeg: {exc}.")
        print("Starting without ffmpeg. Most YouTube and streaming videos need it, so run this again later,")
        print(f"or put ffmpeg.exe and ffprobe.exe in {BIN_DIR} yourself.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
