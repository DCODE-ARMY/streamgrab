#!/usr/bin/env python3
"""
StreamGrab native companion (yt-dlp + ffmpeg).

A small HTTP server for the browser extension, reachable only from this machine
(127.0.0.1:47892).

Security
 - Every request needs the 256-bit token from token.txt and a matching Host header.
 - Requests with a web page's Origin are rejected; only browser extensions are allowed.
   A missing Origin is accepted because Chromium omits it on extension GET requests.
 - The token is handed to an extension only after the user says Yes in a dialog on this PC.
 - Output paths are never taken from the request, only from this server's own dialogs.

Downloads
 - Each job reserves a unique filename and reuses it on Resume.
 - Job history is kept in jobs.json without cookies or credentials.
 - Dialogs run in a separate process, so a GUI crash cannot take the server down.
"""

import atexit
import ctypes
import glob
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import parse_qs, urlparse

from ffmpeg_setup import find_ffmpeg_dir

HOST = "127.0.0.1"
PORT = 47892
ALLOWED_HOSTS = {f"{HOST}:{PORT}", f"localhost:{PORT}"}

COMPANION_DIR = Path(__file__).resolve().parent
TOKEN_FILE = COMPANION_DIR / "token.txt"
CONFIG_FILE = COMPANION_DIR / "config.json"
JOBS_STATE_FILE = COMPANION_DIR / "jobs.json"

JOBS_LOCK = threading.Lock()
COMPANION_JOBS: dict[str, dict] = {}
JOB_ORDER: list[str] = []
ACTIVE_PROCS: dict[str, subprocess.Popen] = {}
JOB_RUN_IDS: dict[str, int] = {}
JOB_PAYLOADS: dict[str, dict] = {}
RESERVED_STEMS: set[str] = set()
ACTIVE_COOKIE_FILES: set[str] = set()
DIALOG_LOCK = threading.Lock()
NEXT_RUN_ID = 1


def get_windows_downloads_dir() -> Path:
    """Query Windows Known Folder (FOLDERID_Downloads) in case user moved Downloads."""
    if os.name == "nt":
        try:
            from ctypes import wintypes

            class GUID(ctypes.Structure):
                _fields_ = [
                    ("Data1", wintypes.DWORD),
                    ("Data2", wintypes.WORD),
                    ("Data3", wintypes.WORD),
                    ("Data4", wintypes.BYTE * 8),
                ]

            # FOLDERID_Downloads = {374DE290-123F-4565-9164-39C4925E467B}
            fid = GUID(
                0x374DE290, 0x123F, 0x4565,
                (wintypes.BYTE * 8)(0x91, 0x64, 0x39, 0xC4, 0x92, 0x5E, 0x46, 0x7B),
            )
            p_path = ctypes.c_wchar_p()
            hr = ctypes.windll.shell32.SHGetKnownFolderPath(ctypes.byref(fid), 0, None, ctypes.byref(p_path))
            if hr == 0 and p_path.value:
                res = Path(p_path.value).resolve()
                ctypes.windll.ole32.CoTaskMemFree(p_path)
                if res.exists():
                    return res
        except Exception:
            pass
    return (Path.home() / "Downloads").resolve()


DEFAULT_DOWNLOADS_DIR = get_windows_downloads_dir()


def cleanup_temp_cookies():
    """Delete any leftover sg_cookies_*.txt files on startup and shutdown."""
    for p in list(ACTIVE_COOKIE_FILES):
        try:
            os.unlink(p)
        except OSError:
            pass
        ACTIVE_COOKIE_FILES.discard(p)
    try:
        pattern = os.path.join(tempfile.gettempdir(), "sg_cookies_*.txt")
        for fpath in glob.glob(pattern):
            try:
                os.unlink(fpath)
            except OSError:
                pass
    except Exception:
        pass


atexit.register(cleanup_temp_cookies)


def load_or_create_token() -> str:
    if TOKEN_FILE.exists():
        tok = TOKEN_FILE.read_text(encoding="utf-8").strip()
        if len(tok) >= 32:
            return tok
    tok = secrets.token_hex(32)
    TOKEN_FILE.write_text(tok + "\n", encoding="utf-8")
    return tok


def load_config() -> dict:
    if CONFIG_FILE.exists():
        try:
            data = json.loads(CONFIG_FILE.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return data
        except Exception:
            pass
    return {}


def save_config(cfg: dict):
    CONFIG_FILE.write_text(json.dumps(cfg, indent=2) + "\n", encoding="utf-8")
    invalidate_storage_summary_cache()


SCHEDULED_TASK_NAME = "StreamGrabCompanion"


def get_startup_shortcut_path() -> Path:
    appdata = os.environ.get("APPDATA") or str(Path.home() / "AppData" / "Roaming")
    return Path(appdata) / "Microsoft" / "Windows" / "Start Menu" / "Programs" / "Startup" / "StreamGrab Companion.lnk"


def _is_scheduled_task_enabled() -> bool:
    if os.name != "nt":
        return False
    try:
        creation_flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        res = subprocess.run(
            [
                "powershell", "-NoProfile", "-Command",
                f"$t = Get-ScheduledTask -TaskName '{SCHEDULED_TASK_NAME}' -ErrorAction SilentlyContinue; "
                "if ($t -and $t.State -ne 'Disabled') { 'ENABLED' } else { 'DISABLED' }",
            ],
            capture_output=True,
            text=True,
            creationflags=creation_flags,
            timeout=10,
        )
        return res.returncode == 0 and "ENABLED" in (res.stdout or "")
    except Exception:
        return False


CACHED_AUTOSTART_ENABLED: bool = True


def _refresh_autostart_cache():
    global CACHED_AUTOSTART_ENABLED
    CACHED_AUTOSTART_ENABLED = _is_scheduled_task_enabled() or get_startup_shortcut_path().exists()


def is_autostart_enabled() -> bool:
    if os.name != "nt":
        return False
    return CACHED_AUTOSTART_ENABLED


def set_autostart(enabled: bool) -> bool:
    global CACHED_AUTOSTART_ENABLED
    if os.name != "nt":
        CACHED_AUTOSTART_ENABLED = False
        return False
    lnk = get_startup_shortcut_path()
    creation_flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    if not enabled:
        try:
            if lnk.exists():
                lnk.unlink()
        except OSError:
            pass
        subprocess.run(
            [
                "powershell", "-NoProfile", "-Command",
                f"Disable-ScheduledTask -TaskName '{SCHEDULED_TASK_NAME}' -ErrorAction SilentlyContinue | Out-Null",
            ],
            capture_output=True,
            creationflags=creation_flags,
            timeout=15,
        )
        CACHED_AUTOSTART_ENABLED = False
        return False

    # Prefer Windows Scheduled Task (auto-restarts on crash, runs on battery, no 72h cap)
    pyw_path = Path(sys.executable).with_name("pythonw.exe")
    exe_path = str(pyw_path) if pyw_path.exists() else sys.executable
    srv_path = str(COMPANION_DIR / "server.py")
    ps_task = (
        f"$a = New-ScheduledTaskAction -Execute '{exe_path}' -Argument '\"{srv_path}\"' -WorkingDirectory '{str(COMPANION_DIR)}'; "
        "$t = New-ScheduledTaskTrigger -AtLogOn -User \"$env:USERDOMAIN\\$env:USERNAME\"; "
        "$s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries "
        "-ExecutionTimeLimit (New-TimeSpan -Seconds 0) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew; "
        f"Register-ScheduledTask -TaskName '{SCHEDULED_TASK_NAME}' -Action $a -Trigger $t -Settings $s -Force | Out-Null; "
        f"Enable-ScheduledTask -TaskName '{SCHEDULED_TASK_NAME}' -ErrorAction SilentlyContinue | Out-Null"
    )
    res = subprocess.run(
        ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps_task],
        capture_output=True,
        creationflags=creation_flags,
        timeout=15,
    )
    if res.returncode == 0:
        try:
            if lnk.exists():
                lnk.unlink()
        except OSError:
            pass
        CACHED_AUTOSTART_ENABLED = True
        return True

    # Fallback to Startup shortcut if Task Scheduler registration failed
    vbs_path = COMPANION_DIR / "start-companion-hidden.vbs"
    lnk.parent.mkdir(parents=True, exist_ok=True)
    ps_script = (
        "$ws = New-Object -ComObject WScript.Shell; "
        f"$s = $ws.CreateShortcut('{str(lnk)}'); "
        "$s.TargetPath = 'wscript.exe'; "
        f"$s.Arguments = '\"{str(vbs_path)}\"'; "
        f"$s.WorkingDirectory = '{str(COMPANION_DIR)}'; "
        "$s.WindowStyle = 7; "
        "$s.Description = 'StreamGrab Native Video Downloader Companion'; "
        "$s.Save()"
    )
    subprocess.run(
        ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps_script],
        capture_output=True,
        creationflags=creation_flags,
        timeout=15,
        check=True,
    )
    CACHED_AUTOSTART_ENABLED = lnk.exists()
    return CACHED_AUTOSTART_ENABLED


IMPORT_EXTENSIONS = {"mp4", "m4v", "mkv", "webm", "mov", "ogv", "flv", "ts", "m4a", "aac", "mp3", "opus", "ogg"}

MIN_START_FREE_BYTES = 256 * 1024 * 1024   # Require at least 256 MB free to start
MIN_ACTIVE_FREE_BYTES = 128 * 1024 * 1024  # Abort cleanly before filling drive completely
LOW_SPACE_WARN_BYTES = 2 * 1024 * 1024 * 1024  # Warn in UI below 2 GB free

STORAGE_ERROR_PATTERNS = [
    # Strict word boundaries (\b) so WinError 10060/10061/10065 network errors NEVER match winerror 1006
    ("disk_full", re.compile(r"no space left on device|errno 28\b|winerror 112\b|not enough space on the disk|disk full", re.I)),
    ("drive_missing", re.compile(r"winerror (?:3|15|21|55|1006|1167)\b|device is not ready|device which does not exist|cannot find the (?:path|drive)", re.I)),
    ("drive_error", re.compile(r"input/output error|errno 5\b|winerror 1117\b|i/o device error|read-only file system|crc error|cyclic redundancy", re.I)),
]


def get_drive_label(path_obj: Path) -> str:
    anchor = path_obj.anchor or str(path_obj)
    return anchor.rstrip("\\/") + "\\" if anchor.endswith((":\\", ":/", ":")) else anchor


def get_volume_filesystem(path_obj: Path) -> str:
    """Return Windows volume filesystem type (e.g. 'NTFS', 'exFAT', 'FAT32'), or '' if unavailable."""
    if os.name != "nt":
        return ""
    try:
        root = get_drive_label(path_obj)
        if not root:
            return ""
        fs_buf = ctypes.create_unicode_buffer(64)
        ok = ctypes.windll.kernel32.GetVolumeInformationW(
            ctypes.c_wchar_p(root),
            None, 0, None, None, None,
            fs_buf, len(fs_buf),
        )
        return fs_buf.value.upper() if ok else ""
    except Exception:
        return ""


def probe_storage_health(dir_path: Path, min_free_bytes: int = MIN_START_FREE_BYTES) -> dict:
    """
    Safely checks whether a target drive/directory is connected, readable/writable, and has free space.
    Never throws on unplugged USB drives or unready Windows devices (WinError 21/3/15/1167).
    """
    drive = get_drive_label(dir_path)
    try:
        anchor = Path(dir_path.anchor) if dir_path.anchor else dir_path
        if not anchor.exists():
            return {
                "ok": False,
                "code": "drive_missing",
                "drive": drive,
                "fsType": "",
                "freeBytes": 0,
                "totalBytes": 0,
                "message": f"Drive {drive} is not connected.",
            }
        # Verify directory exists or its parent/drive is reachable
        probe_target = dir_path if dir_path.exists() else anchor
        usage = shutil.disk_usage(probe_target)
        free_b = int(usage.free)
        total_b = int(usage.total)
        fs_type = get_volume_filesystem(probe_target)

        if free_b < min_free_bytes:
            free_mb = max(0, round(free_b / (1024 * 1024)))
            return {
                "ok": False,
                "code": "disk_full",
                "drive": drive,
                "fsType": fs_type,
                "freeBytes": free_b,
                "totalBytes": total_b,
                "message": f"Drive {drive} is out of space ({free_mb} MB free).",
            }

        return {
            "ok": True,
            "code": "ok",
            "drive": drive,
            "fsType": fs_type,
            "freeBytes": free_b,
            "totalBytes": total_b,
            "lowSpace": free_b < LOW_SPACE_WARN_BYTES,
            "message": "",
        }
    except FileNotFoundError:
        return {
            "ok": False,
            "code": "drive_missing",
            "drive": drive,
            "fsType": "",
            "freeBytes": 0,
            "totalBytes": 0,
            "message": f"Drive {drive} was disconnected or cannot be found.",
        }
    except PermissionError:
        return {
            "ok": False,
            "code": "not_writable",
            "drive": drive,
            "fsType": "",
            "freeBytes": 0,
            "totalBytes": 0,
            "message": f"No write permission on {dir_path}.",
        }
    except OSError as exc:
        winerr = getattr(exc, "winerror", None)
        if winerr in (3, 15, 21, 55, 1006, 1167):
            code = "drive_missing"
            msg = f"Drive {drive} is disconnected or not ready (WinError {winerr})."
        elif winerr in (39, 112):
            code = "disk_full"
            msg = f"Drive {drive} ran out of disk space."
        else:
            code = "drive_error"
            msg = f"Storage I/O error on {drive}: {exc}"
        return {
            "ok": False,
            "code": code,
            "drive": drive,
            "fsType": "",
            "freeBytes": 0,
            "totalBytes": 0,
            "message": msg,
        }


def classify_storage_error_line(line: str) -> str | None:
    if not line:
        return None
    for code, pat in STORAGE_ERROR_PATTERNS:
        if pat.search(line):
            return code
    return None


def get_configured_custom_dir() -> str:
    cfg = load_config()
    return (cfg.get("downloadDir") or "").strip()


def get_base_download_dir() -> Path:
    custom = get_configured_custom_dir()
    if custom:
        try:
            p = Path(custom).resolve()
            health = probe_storage_health(p, min_free_bytes=0)
            if health["ok"] and p.exists() and p.is_dir():
                return p
        except OSError:
            pass
    DEFAULT_DOWNLOADS_DIR.mkdir(parents=True, exist_ok=True)
    return DEFAULT_DOWNLOADS_DIR


def get_storage_status_summary() -> dict:
    custom = get_configured_custom_dir()
    if custom:
        try:
            p = Path(custom).resolve()
            h = probe_storage_health(p, min_free_bytes=MIN_START_FREE_BYTES)
            if h["ok"] and p.exists() and p.is_dir():
                warn = ""
                if h.get("lowSpace"):
                    warn = f"Low disk space on {h['drive']} ({round(h['freeBytes'] / (1024**3), 1)} GB free)"
                elif h.get("fsType") == "FAT32":
                    warn = f"Drive {h['drive']} uses FAT32 (4 GB max per file). Use NTFS/exFAT for 4+ GB videos."
                return {
                    "downloadsDir": str(p),
                    "configuredDir": str(p),
                    "configuredDirAvailable": True,
                    "freeBytes": h["freeBytes"],
                    "fsType": h.get("fsType", ""),
                    "storageWarning": warn,
                }
            # Configured external drive is disconnected, deleted, or full
            reason = h["message"] or f"Folder no longer exists ({p})."
            fallback_h = probe_storage_health(DEFAULT_DOWNLOADS_DIR, min_free_bytes=MIN_START_FREE_BYTES)
            return {
                "downloadsDir": str(DEFAULT_DOWNLOADS_DIR),
                "configuredDir": str(p),
                "configuredDirAvailable": False,
                "freeBytes": fallback_h["freeBytes"],
                "fsType": fallback_h.get("fsType", ""),
                "storageWarning": f"{reason} Will fall back to Downloads until available.",
            }
        except OSError:
            pass

    h = probe_storage_health(DEFAULT_DOWNLOADS_DIR, min_free_bytes=MIN_START_FREE_BYTES)
    warn = h["message"] if not h["ok"] else (
        f"Low disk space on {h['drive']} ({round(h['freeBytes'] / (1024**3), 1)} GB free)"
        if h.get("lowSpace") else (
            f"Drive {h['drive']} uses FAT32 (4 GB max per file). Use NTFS/exFAT for 4+ GB videos."
            if h.get("fsType") == "FAT32" else ""
        )
    )
    return {
        "downloadsDir": str(DEFAULT_DOWNLOADS_DIR),
        "configuredDir": "",
        "configuredDirAvailable": True,
        "freeBytes": h["freeBytes"],
        "fsType": h.get("fsType", ""),
        "storageWarning": warn,
    }


# Cached storage summary with non-blocking refresh so a sleeping USB drive never makes /health time out
STORAGE_CACHE_LOCK = threading.Lock()
STORAGE_CACHE: dict = {"data": None, "ts": 0.0, "refreshing": False}
STORAGE_CACHE_TTL_SEC = 10.0


def invalidate_storage_summary_cache():
    with STORAGE_CACHE_LOCK:
        STORAGE_CACHE["ts"] = 0.0


def get_cached_storage_status_summary() -> dict:
    now = time.monotonic()
    need_refresh = False
    cached = None
    with STORAGE_CACHE_LOCK:
        cached = STORAGE_CACHE["data"]
        if cached is None or (now - STORAGE_CACHE["ts"]) >= STORAGE_CACHE_TTL_SEC:
            if not STORAGE_CACHE["refreshing"]:
                STORAGE_CACHE["refreshing"] = True
                need_refresh = True

    if need_refresh:
        def _refresh():
            try:
                fresh = get_storage_status_summary()
                with STORAGE_CACHE_LOCK:
                    STORAGE_CACHE["data"] = fresh
                    STORAGE_CACHE["ts"] = time.monotonic()
            finally:
                with STORAGE_CACHE_LOCK:
                    STORAGE_CACHE["refreshing"] = False

        t = threading.Thread(target=_refresh, daemon=True)
        t.start()
        t.join(timeout=0.8)  # Return fast even if a sleeping USB drive takes 3+ seconds

    with STORAGE_CACHE_LOCK:
        if STORAGE_CACHE["data"] is not None:
            return dict(STORAGE_CACHE["data"])

    return {
        "downloadsDir": str(DEFAULT_DOWNLOADS_DIR),
        "configuredDir": get_configured_custom_dir(),
        "configuredDirAvailable": True,
        "freeBytes": 0,
        "fsType": "",
        "storageWarning": "Checking drive status…",
    }


def find_ytdlp():
    exe = shutil.which("yt-dlp")
    if exe:
        return [exe]
    # Fast in-process module check (no subprocess at startup)
    if importlib.util.find_spec("yt_dlp") is not None:
        return [sys.executable, "-m", "yt_dlp"]
    return None


def get_ytdlp_version(cmd) -> str:
    if not cmd:
        return "not-installed"
    try:
        creation_flags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
        res = subprocess.run(
            cmd + ["--version"],
            capture_output=True,
            text=True,
            creationflags=creation_flags,
            timeout=10,
        )
        if res.returncode == 0:
            return res.stdout.strip()
    except Exception:
        pass
    return "installed"


AUTH_TOKEN = load_or_create_token()
CACHED_YTDLP_CMD = find_ytdlp()
CACHED_YTDLP_VERSION = "yt-dlp" if CACHED_YTDLP_CMD else "not-installed"
CACHED_FFMPEG_DIR = find_ffmpeg_dir()


def setup_warning() -> str:
    missing = "yt-dlp" if not CACHED_YTDLP_CMD else "ffmpeg" if not CACHED_FFMPEG_DIR else ""
    if not missing:
        return ""
    return (
        f"The companion is missing {missing}, so many videos cannot be saved. "
        "Check your internet connection, close the companion window and run start-companion again."
    )


def _load_ytdlp_version_async():
    global CACHED_YTDLP_VERSION
    if CACHED_YTDLP_CMD:
        CACHED_YTDLP_VERSION = get_ytdlp_version(CACHED_YTDLP_CMD)


def persist_jobs_locked():
    """Persist job metadata to disk (WITHOUT credentials/cookies) so Resume survives companion restarts."""
    try:
        saved_jobs = []
        for jid in JOB_ORDER[-40:]:
            rec = COMPANION_JOBS.get(jid)
            pay = JOB_PAYLOADS.get(jid)
            if not rec:
                continue
            safe_payload = None
            if pay:
                safe_payload = {
                    k: v for k, v in pay.items()
                    if k not in ("cookies", "authorization", "customHeaders")
                }
            saved_jobs.append({"job": rec, "payload": safe_payload})
        tmp = JOBS_STATE_FILE.with_suffix(".tmp")
        tmp.write_text(json.dumps(saved_jobs, indent=2), encoding="utf-8")
        os.replace(tmp, JOBS_STATE_FILE)
    except Exception:
        pass


def load_persisted_jobs():
    if not JOBS_STATE_FILE.exists():
        return
    try:
        items = json.loads(JOBS_STATE_FILE.read_text(encoding="utf-8"))
        if not isinstance(items, list):
            return
        for entry in items:
            rec = entry.get("job")
            pay = entry.get("payload")
            if not isinstance(rec, dict) or not rec.get("jobId"):
                continue
            jid = rec["jobId"]
            # Any job that was running before shutdown is now resumable
            if rec.get("status") == "downloading":
                rec["status"] = "error"
                rec["speedBytesPerSec"] = 0
                rec["statusText"] = "Interrupted when companion stopped — click Resume to continue"
                rec["error"] = "Companion restarted"
            COMPANION_JOBS[jid] = rec
            JOB_ORDER.append(jid)
            if isinstance(pay, dict):
                JOB_PAYLOADS[jid] = pay
                if pay.get("_reservedStem"):
                    RESERVED_STEMS.add(pay["_reservedStem"].lower())
    except Exception:
        pass


def is_valid_http_url(url: str) -> bool:
    if not isinstance(url, str):
        return False
    url = url.strip()
    if not url or url.startswith("-") or any(c in url for c in "\r\n\x00"):
        return False
    parsed = urlparse(url)
    return parsed.scheme in ("http", "https") and bool(parsed.netloc)


def sanitize_title(raw: str) -> str:
    cleaned = re.sub(r'[<>:"/\\|?*~\x00-\x1f\x7f]', " ", raw or "video")
    cleaned = re.sub(r"\s+", " ", cleaned).strip(" .")
    return cleaned[:130] or "video"


def sanitize_header_val(val: str) -> str:
    if not isinstance(val, str):
        return ""
    return val.replace("\r", "").replace("\n", "").replace("\x00", "").strip()


def path_with_ext(stem_path: Path, ext: str) -> Path:
    """Append an extension. Path.with_suffix() would turn 'Clip v1.5' into 'Clip v1.mp4'."""
    return Path(f"{stem_path}.{ext}")


def resolve_save_as_choice(chosen_file: str) -> tuple[Path, str, bool]:
    """Split a Save As result into (stem, container extension, user agreed to replace a file)."""
    chosen = Path(chosen_file).resolve()
    ext = chosen.suffix.lstrip(".").lower()
    if ext in ("mp4", "mkv", "webm"):
        return chosen.with_suffix(""), ext, chosen.exists()
    return chosen, "mp4", False


def escape_ytdlp_template(path_str: str) -> str:
    """Double '%' so yt-dlp never expands %(id)s or %TEMP% inside filenames."""
    return path_str.replace("%", "%%")


def resolve_confined_output_dir(base_dir: Path, subfolder: str, create: bool = True) -> Path:
    base_resolved = base_dir.resolve()
    if not subfolder:
        if create:
            base_resolved.mkdir(parents=True, exist_ok=True)
        return base_resolved
    parts = [
        re.sub(r'[<>:"/\\|?*~\x00-\x1f\x7f]', "", p).strip(" .")
        for p in re.split(r"[\\/]+", subfolder)
    ]
    safe_parts = [p for p in parts if p and p not in (".", "..")]
    candidate = (base_resolved.joinpath(*safe_parts)).resolve() if safe_parts else base_resolved
    if not candidate.is_relative_to(base_resolved):
        raise ValueError("Subfolder escapes configured download directory")
    if create:
        candidate.mkdir(parents=True, exist_ok=True)
    return candidate


def snapshot_dir_names(out_dir: Path) -> set[str]:
    """Take a single os.listdir() snapshot outside JOBS_LOCK to avoid disk syscalls under lock."""
    try:
        return {name.lower() for name in os.listdir(out_dir)}
    except OSError:
        return set()


def reserve_unique_stem_locked(
    out_dir: Path,
    base_title: str,
    preferred_ext: str = "mp4",
    existing_names: set[str] | None = None,
) -> tuple[Path, str]:
    """
    Reserve a unique file stem checking both an in-memory directory snapshot
    and active/persisted job stems with zero disk syscalls inside JOBS_LOCK.
    """
    names = existing_names if existing_names is not None else snapshot_dir_names(out_dir)
    exts_to_check = {preferred_ext, "mp4", "mkv", "webm", "ts", "part", "ytdl"}
    for n in range(0, 1000):
        stem_name = base_title if n == 0 else f"{base_title} ({n})"
        candidate_stem = (out_dir / stem_name).resolve()
        stem_key = str(candidate_stem).lower()
        if stem_key in RESERVED_STEMS:
            continue
        low_stem = stem_name.lower()
        collision = any(
            f"{low_stem}.{ext}" in names or f"{low_stem}.{ext}.part" in names
            for ext in exts_to_check
        )
        if not collision:
            RESERVED_STEMS.add(stem_key)
            return candidate_stem, stem_name
    fallback_name = f"{base_title}_{int(time.time())}"
    fallback_stem = (out_dir / fallback_name).resolve()
    RESERVED_STEMS.add(str(fallback_stem).lower())
    return fallback_stem, fallback_name


PARTIAL_SUFFIX_RE = re.compile(r"(?:\.(?:part|ytdl)$|\.part-Frag\d+|\.temp\.\w+$)", re.I)


def cleanup_partial_files(stem_str: str):
    """Delete orphaned .part / .ytdl / .temp.* files when user dismisses/clears an unfinished job."""
    if not stem_str:
        return
    try:
        stem_path = Path(stem_str)
        parent = stem_path.parent
        prefix = stem_path.name + "."
        if not parent.exists():
            return
        for name in os.listdir(parent):
            if name.startswith(prefix) and PARTIAL_SUFFIX_RE.search(name):
                try:
                    (parent / name).unlink(missing_ok=True)
                except OSError:
                    pass
    except OSError:
        pass


def run_dialog_subprocess(script: str, args: list[str], timeout: int = 600) -> str:
    """Run tkinter dialogs in an isolated child Python process so GUI crashes never kill the server."""
    with DIALOG_LOCK:
        creation_flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" and hasattr(subprocess, "CREATE_NO_WINDOW") else 0
        proc = subprocess.run(
            [sys.executable, "-c", script, *args],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            creationflags=creation_flags,
            timeout=timeout,
        )
        if proc.returncode != 0:
            return ""
        return proc.stdout.strip()


def open_native_folder_dialog(initial_dir: str) -> str:
    script = (
        "import sys, tkinter as tk; from tkinter import filedialog; "
        "r=tk.Tk(); r.withdraw(); r.attributes('-topmost', True); "
        "p=filedialog.askdirectory(title='Choose StreamGrab Default Download Folder', initialdir=sys.argv[1]); "
        "r.destroy(); print(p or '')"
    )
    return run_dialog_subprocess(script, [initial_dir])


def open_native_save_as_dialog(initial_dir: str, default_stem: str) -> str:
    script = (
        "import sys, tkinter as tk; from tkinter import filedialog; "
        "r=tk.Tk(); r.withdraw(); r.attributes('-topmost', True); "
        "p=filedialog.asksaveasfilename(title='Save Video As — StreamGrab', initialdir=sys.argv[1], "
        "initialfile=sys.argv[2]+'.mp4', defaultextension='.mp4', "
        "filetypes=[('MP4 Video','*.mp4'),('Matroska Video','*.mkv'),('WebM Video','*.webm'),('All Files','*.*')]); "
        "r.destroy(); print(p or '')"
    )
    return run_dialog_subprocess(script, [initial_dir, default_stem])


PAIRING_TIMEOUT_SEC = 120
PAIRING_RETRY_SEC = 30
PAIRING: dict = {}


def reset_pairing():
    PAIRING.clear()
    PAIRING.update(id="", origin="", status="", declined_at=-PAIRING_RETRY_SEC)


reset_pairing()


def ask_pairing_permission(origin: str) -> bool:
    script = (
        "import sys, tkinter as tk; from tkinter import messagebox; "
        "r=tk.Tk(); r.withdraw(); r.attributes('-topmost', True); "
        "ok=messagebox.askyesno('StreamGrab companion', "
        "'Allow the StreamGrab extension to connect?\\n\\n'"
        "'Choose Yes only if you just clicked Connect in the extension.\\n\\n'+sys.argv[1], parent=r); "
        "r.destroy(); print('yes' if ok else '')"
    )
    try:
        return run_dialog_subprocess(script, [origin], timeout=PAIRING_TIMEOUT_SEC) == "yes"
    except subprocess.SubprocessError:
        return False


def _run_pairing(pair_id: str, origin: str):
    allowed = ask_pairing_permission(origin)
    with JOBS_LOCK:
        if PAIRING["id"] != pair_id:
            return
        PAIRING["status"] = "approved" if allowed else "declined"
        if not allowed:
            PAIRING["declined_at"] = time.monotonic()


def write_netscape_cookies(cookies: list[dict]) -> str | None:
    if not isinstance(cookies, list) or not cookies:
        return None
    lines = ["# Netscape HTTP Cookie File"]
    for c in cookies:
        if not isinstance(c, dict):
            continue
        domain = str(c.get("domain") or "").strip()
        name = str(c.get("name") or "").strip()
        value = str(c.get("value") or "")
        if not domain or not name or any(ch in domain + name + value for ch in "\r\n\t\x00"):
            continue
        include_sub = "TRUE" if domain.startswith(".") else "FALSE"
        path = str(c.get("path") or "/")
        secure = "TRUE" if c.get("secure") else "FALSE"
        exp = int(c.get("expirationDate") or 0)
        lines.append(f"{domain}\t{include_sub}\t{path}\t{secure}\t{exp}\t{name}\t{value}")

    if len(lines) <= 1:
        return None

    fd, temp_path = tempfile.mkstemp(prefix="sg_cookies_", suffix=".txt")
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")
    ACTIVE_COOKIE_FILES.add(temp_path)
    return temp_path


def kill_process_tree(proc: subprocess.Popen):
    """Kill the entire child process tree on Windows so yt-dlp/ffmpeg sub-processes don't keep writing."""
    if not proc:
        return
    try:
        if os.name == "nt":
            creation_flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
            subprocess.run(
                ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                capture_output=True,
                creationflags=creation_flags,
                timeout=8,
            )
        else:
            proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=3)
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass


def _parse_float(val: str) -> float:
    if not val or val in ("NA", "None", "null"):
        return 0.0
    try:
        return float(val)
    except ValueError:
        return 0.0


def _parse_int(val: str) -> int:
    return int(_parse_float(val))


def build_format_arg(max_height: int, audio_lang: str = "") -> str:
    """
    Build yt-dlp -f format selector for all resolutions up to 2K/4K/8K.
    Resolution capping is applied via build_format_sort_args (-S res:<max_height>)
    so portrait 2K/4K (1440x2560, 2160x3840) and CinemaScope 4K (3840x1608) work accurately.
    """
    lang = re.sub(r"[^a-zA-Z0-9_-]", "", audio_lang or "")
    if lang:
        return f"bestvideo*+bestaudio[language^={lang}]/bestvideo*+bestaudio/best"
    return "bestvideo*+bestaudio/best"


CODEC_SORT_MAP = {
    "AV1": "av01",
    "HEVC": "hevc",
    "VP9": "vp9",
    "H.264": "h264",
    "VP8": "vp8",
}


def build_format_sort_args(max_height: int, codec_label: str = "", is_hdr: bool | None = None) -> list[str]:
    """
    Use yt-dlp -S res:<N> when capped (e.g. 2160 for 4K, 1440 for 2K, 1080 for Full HD),
    plus optional HDR/SDR & codec preference when explicitly chosen from a manifest.
    """
    parts: list[str] = []
    if max_height and max_height > 0:
        parts.append(f"res:{int(max_height)}")
    if is_hdr is False and codec_label:
        parts.append("hdr:sdr")
    elif is_hdr is True:
        parts.append("hdr:12")
    vc = CODEC_SORT_MAP.get((codec_label or "").upper())
    if vc:
        parts.append(f"vcodec:{vc}")
    if parts:
        return ["-S", ",".join(parts)]
    return []


def run_ytdlp_job(job_id: str, payload: dict, run_id: int, is_retry: bool = False):
    url = payload["url"].strip()
    cookie_path = None

    with JOBS_LOCK:
        job = COMPANION_JOBS.get(job_id)
        if not job or JOB_RUN_IDS.get(job_id) != run_id:
            return

    try:
        title = sanitize_title(payload.get("title") or "video")
        base_dir = get_base_download_dir()

        # Open Save As dialog INSIDE the job thread (isolated subprocess) after returning 202
        if payload.get("askUpFront") and not payload.get("_reservedStem"):
            with JOBS_LOCK:
                if JOB_RUN_IDS.get(job_id) != run_id or job["status"] == "cancelled":
                    return
                job["phase"] = "choosing_file"
                job["statusText"] = "Waiting for Save As dialog…"

            chosen_file = open_native_save_as_dialog(str(base_dir), title)
            with JOBS_LOCK:
                if JOB_RUN_IDS.get(job_id) != run_id or job["status"] == "cancelled":
                    return
                if not chosen_file:
                    # If user cancelled "Save Elsewhere" relocation, restore previous stem so Resume still works
                    prev_stem = payload.pop("_prevReservedStem", None)
                    prev_ext = payload.pop("_prevTargetExt", None)
                    if prev_stem:
                        payload["_reservedStem"] = prev_stem
                        if prev_ext:
                            payload["_targetExt"] = prev_ext
                        RESERVED_STEMS.add(prev_stem.lower())
                        job["status"] = "error"
                        job["phase"] = "error"
                        job["statusText"] = "Save Elsewhere cancelled — click Resume or Save Elsewhere"
                        job["canRetry"] = True
                    else:
                        job["status"] = "cancelled"
                        job["phase"] = "cancelled"
                        job["statusText"] = "Save As cancelled"
                        job["canRetry"] = False
                    job["finishedAt"] = int(time.time() * 1000)
                    persist_jobs_locked()
                    return

                # Relocation confirmed: drop old stem reservation
                old_prev = payload.pop("_prevReservedStem", None)
                payload.pop("_prevTargetExt", None)
                if old_prev:
                    RESERVED_STEMS.discard(old_prev.lower())

                stem_path, chosen_ext, confirmed = resolve_save_as_choice(chosen_file)
                payload["_reservedStem"] = str(stem_path)
                payload["_targetExt"] = chosen_ext
                payload["_confirmedReplace"] = confirmed
                title = sanitize_title(stem_path.name)
                job["title"] = title
                RESERVED_STEMS.add(str(stem_path).lower())
                persist_jobs_locked()

        # Probe external/custom drive & snapshot directory names OUTSIDE JOBS_LOCK
        storage_notice = ""
        existing_reserved = payload.get("_reservedStem")
        resolved_out_dir = None
        dir_names_snapshot = None
        if not existing_reserved:
            custom_cfg = get_configured_custom_dir()
            if custom_cfg:
                custom_path = Path(custom_cfg)
                custom_health = probe_storage_health(custom_path, min_free_bytes=MIN_START_FREE_BYTES)
                if custom_health["ok"] and custom_path.exists() and custom_path.is_dir():
                    effective_base = custom_path.resolve()
                else:
                    effective_base = DEFAULT_DOWNLOADS_DIR
                    reason = custom_health["message"] or f"Folder no longer exists ({custom_path})."
                    storage_notice = f"{reason} Saved to Downloads instead."
            else:
                effective_base = DEFAULT_DOWNLOADS_DIR

            subfolder = "" if (payload.get("saveMode") == "folder" and not storage_notice) else (payload.get("subfolder") or "")
            resolved_out_dir = resolve_confined_output_dir(effective_base, subfolder, create=False)
            dir_names_snapshot = snapshot_dir_names(resolved_out_dir)

        with JOBS_LOCK:
            if not payload.get("_reservedStem"):
                assert resolved_out_dir is not None
                stem_path, final_title = reserve_unique_stem_locked(
                    resolved_out_dir, title, "mp4", existing_names=dir_names_snapshot
                )
                payload["_reservedStem"] = str(stem_path)
                payload["_targetExt"] = "mp4"
                job["title"] = final_title
            else:
                stem_path = Path(payload["_reservedStem"])
            target_ext = payload.get("_targetExt") or "mp4"
            confirmed_replace = bool(payload.get("_confirmedReplace")) and not is_retry
            payload["_confirmedReplace"] = False
            persist_jobs_locked()

        # Pre-flight storage health check on the actual target drive BEFORE launching yt-dlp
        target_dir = stem_path.parent
        pre_health = probe_storage_health(target_dir, min_free_bytes=MIN_START_FREE_BYTES)
        if not pre_health["ok"]:
            with JOBS_LOCK:
                if JOB_RUN_IDS.get(job_id) != run_id:
                    return
                job["status"] = "error"
                job["phase"] = "error"
                job["storageErrorCode"] = pre_health["code"]
                job["error"] = pre_health["message"]
                if pre_health["code"] == "drive_missing":
                    job["statusText"] = f"{pre_health['message']} Reconnect the drive and click Resume, or click Save Elsewhere."
                else:
                    job["statusText"] = f"{pre_health['message']} Free up space and click Resume, or click Save Elsewhere."
                job["finishedAt"] = int(time.time() * 1000)
                persist_jobs_locked()
            return

        # Verify directory is actually writable (catches read-only SD cards / write-protected USBs)
        try:
            target_dir.mkdir(parents=True, exist_ok=True)
            probe_file = target_dir / f".sg_probe_{secrets.token_hex(4)}.tmp"
            probe_file.write_bytes(b"ok")
            probe_file.unlink(missing_ok=True)
        except OSError as w_err:
            with JOBS_LOCK:
                if JOB_RUN_IDS.get(job_id) != run_id:
                    return
                job["status"] = "error"
                job["phase"] = "error"
                job["storageErrorCode"] = "not_writable"
                job["error"] = f"Cannot write to {target_dir}: {w_err}"
                job["statusText"] = f"Drive {get_drive_label(target_dir)} is not writable or disconnected — check drive, or click Save Elsewhere."
                job["finishedAt"] = int(time.time() * 1000)
                persist_jobs_locked()
            return

        # If user explicitly clicked Replace in Save As, remove target BEFORE first run (NOT on Resume)
        if confirmed_replace:
            target_file = path_with_ext(stem_path, target_ext)
            try:
                if target_file.exists():
                    target_file.unlink()
            except OSError:
                pass

        # Escape '%' in path template so yt-dlp never expands %(id)s or %TEMP%
        escaped_stem = escape_ytdlp_template(str(stem_path))
        out_template = f"{escaped_stem}.%(ext)s"
        expected_display = str(path_with_ext(stem_path, target_ext))

        concurrency = max(1, min(16, int(payload.get("concurrency") or 8)))
        max_height = int(payload.get("maxHeight") or 0)
        audio_lang = str(payload.get("audioLanguage") or "")
        codec_label = str(payload.get("codecLabel") or "")
        is_hdr = payload.get("isHdr") if isinstance(payload.get("isHdr"), bool) else None

        # Direct merge into target container (avoids double-writing 2K/4K VP9/AV1+Opus via MKV->MP4)
        merge_fmt, remux_fmt = {
            "mkv": ("mkv", "mkv"),
            "webm": ("webm/mkv", ""),
        }.get(target_ext, ("mp4", "mp4"))

        args = list(CACHED_YTDLP_CMD) + [
            "--ignore-config",
            "--no-playlist",
            "--encoding", "utf-8",
            "--continue",
            "--retries", "infinite",
            "--fragment-retries", "25",
            # Exponential backoff for BOTH HTTP and fragment retries
            "--retry-sleep", "http:exp=1:15",
            "--retry-sleep", "fragment:exp=1:30",
            "--socket-timeout", "25",
            "--concurrent-fragments", str(concurrency),
            "--abort-on-unavailable-fragments",
            "--merge-output-format", merge_fmt,
            *(["--remux-video", remux_fmt] if remux_fmt else []),
            "--newline",
            # Explicit --progress + 0.5s throttle so yt-dlp doesn't flood stdout pipe
            "--progress",
            "--progress-delta", "0.5",
            "--progress-template",
            "download:SG_PROG|%(progress.status)s|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s|%(progress.fragment_index)s|%(progress.fragment_count)s",
            "--progress-template",
            "postprocess:SG_PP|%(progress.status)s|%(progress.postprocessor)s",
            "--print", "after_move:SG_FINAL|%(filepath)s",
            "-o", out_template,
        ]

        if CACHED_FFMPEG_DIR:
            args += ["--ffmpeg-location", CACHED_FFMPEG_DIR]

        if not payload.get("exactVariantUrl"):
            args += ["-f", build_format_arg(max_height, audio_lang)]
            args += build_format_sort_args(max_height, codec_label, is_hdr)

        referer = sanitize_header_val(payload.get("referer") or "")
        if referer and is_valid_http_url(referer):
            args += ["--add-header", f"Referer:{referer}"]

        origin = sanitize_header_val(payload.get("origin") or "")
        if origin and is_valid_http_url(origin):
            args += ["--add-header", f"Origin:{origin}"]

        ua = sanitize_header_val(payload.get("userAgent") or "")
        if ua:
            args += ["--user-agent", ua]

        auth = sanitize_header_val(payload.get("authorization") or "")
        if auth:
            args += ["--add-header", f"Authorization:{auth}"]

        # Forward safe custom X-* headers captured from xhrSetup
        custom_hdrs = payload.get("customHeaders")
        if isinstance(custom_hdrs, dict):
            for hk, hv in custom_hdrs.items():
                hk_clean = re.sub(r"[^a-zA-Z0-9_-]", "", str(hk or ""))
                hv_clean = sanitize_header_val(str(hv or ""))
                if hk_clean.lower().startswith("x-") and hv_clean:
                    args += ["--add-header", f"{hk_clean}:{hv_clean}"]

        cookie_path = write_netscape_cookies(payload.get("cookies") or [])
        if cookie_path:
            args += ["--cookies", cookie_path]

        args += ["--", url]

        with JOBS_LOCK:
            if JOB_RUN_IDS.get(job_id) != run_id or job["status"] == "cancelled":
                return
            job["phase"] = "downloading"
            job["status"] = "downloading"
            job["statusText"] = "Resuming native disk download…" if is_retry else "Starting native disk download…"
            job["outputFilename"] = expected_display

        env = os.environ.copy()
        env["PYTHONIOENCODING"] = "utf-8"
        env["PYTHONUTF8"] = "1"

        creation_flags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
        proc = subprocess.Popen(
            args,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
            env=env,
            creationflags=creation_flags,
        )

        with JOBS_LOCK:
            if JOB_RUN_IDS.get(job_id) != run_id or job["status"] == "cancelled":
                kill_process_tree(proc)
                return
            ACTIVE_PROCS[job_id] = proc

        # 2-second Drive Health & Low-Space Watchdog Thread:
        # Catches unplugged/hung USB drives or full disks even if yt-dlp stdout blocks on an OS write syscall
        watchdog_stop = threading.Event()
        storage_abort_info = {"code": None, "message": ""}

        def storage_watchdog():
            while not watchdog_stop.wait(2.0):
                if proc.poll() is not None:
                    return
                h = probe_storage_health(target_dir, min_free_bytes=MIN_ACTIVE_FREE_BYTES)
                if not h["ok"]:
                    storage_abort_info["code"] = h["code"]
                    storage_abort_info["message"] = h["message"]
                    kill_process_tree(proc)
                    return

        wd_thread = threading.Thread(target=storage_watchdog, daemon=True)
        wd_thread.start()

        recent_errors: list[str] = []
        final_filepath = ""
        in_postprocess = False

        try:
            assert proc.stdout is not None
            for raw_line in proc.stdout:
                line = raw_line.strip()
                if not line:
                    continue

                if line.startswith("SG_PROG|"):
                    parts = line.split("|")
                    if len(parts) >= 9:
                        _, _p_status, dl_b, tot_b, est_b, spd, eta, frag_i, frag_n = parts[:9]
                        downloaded = _parse_int(dl_b)
                        total = _parse_int(tot_b) or _parse_int(est_b)
                        speed = _parse_int(spd)
                        eta_s = _parse_int(eta)
                        fi = _parse_int(frag_i)
                        fn = _parse_int(frag_n)

                        prog = 0.0
                        if fn > 0 and fi > 0:
                            prog = min(0.95, fi / fn)
                        elif total > 0 and downloaded > 0:
                            prog = min(0.95, downloaded / total)

                        with JOBS_LOCK:
                            if JOB_RUN_IDS.get(job_id) != run_id or job["status"] == "cancelled":
                                continue
                            job["phase"] = "downloading"
                            job["status"] = "downloading"
                            job["downloadedBytes"] = max(job.get("downloadedBytes", 0), downloaded)
                            job["speedBytesPerSec"] = speed
                            job["etaSec"] = eta_s
                            job["completedUnits"] = fi
                            job["totalUnits"] = fn
                            job["progress"] = prog
                            prefix = f"({storage_notice}) " if storage_notice else ""
                            if fn > 0:
                                job["statusText"] = f"{prefix}Native disk download ({fi}/{fn} fragments)…"
                            else:
                                job["statusText"] = f"{prefix}Native disk download…"
                    continue

                if line.startswith("SG_PP|"):
                    in_postprocess = True
                    parts = line.split("|")
                    pp_name = parts[2] if len(parts) > 2 else "FFmpeg"
                    with JOBS_LOCK:
                        if JOB_RUN_IDS.get(job_id) != run_id or job["status"] == "cancelled":
                            continue
                        job["phase"] = "remuxing"
                        job["progress"] = 0.97
                        job["statusText"] = f"Remuxing on disk ({pp_name})…"
                    continue

                if line.startswith("SG_FINAL|"):
                    final_filepath = line[len("SG_FINAL|"):].strip()
                    continue

                # Immediately abort --retries infinite if yt-dlp/ffmpeg logs disk-full or drive-removed I/O errors
                line_storage_err = classify_storage_error_line(line)
                if line_storage_err and not storage_abort_info["code"]:
                    storage_abort_info["code"] = line_storage_err
                    storage_abort_info["message"] = line[-200:]
                    kill_process_tree(proc)
                    break

                if "ERROR:" in line or "WARNING:" in line:
                    recent_errors.append(line)
                    if len(recent_errors) > 12:
                        recent_errors.pop(0)
        finally:
            watchdog_stop.set()
            wd_thread.join(timeout=1.0)

        rc = proc.wait()

        with JOBS_LOCK:
            if JOB_RUN_IDS.get(job_id) != run_id:
                return
            ACTIVE_PROCS.pop(job_id, None)
            if job["status"] == "cancelled":
                job["statusText"] = "Cancelled (click Resume to continue from disk)"
                job["finishedAt"] = int(time.time() * 1000)
                persist_jobs_locked()
                return

            job["finishedAt"] = int(time.time() * 1000)
            if rc == 0 and not storage_abort_info["code"]:
                if final_filepath and Path(final_filepath).exists():
                    job["outputFilename"] = final_filepath
                    job["downloadedBytes"] = Path(final_filepath).stat().st_size
                job["status"] = "complete"
                job["phase"] = "complete"
                job["storageErrorCode"] = ""
                job["progress"] = 1.0
                job["speedBytesPerSec"] = 0
                job["etaSec"] = 0
                out_ext_label = Path(job["outputFilename"]).suffix.lstrip(".").upper() or "MP4"
                folder_label = Path(job["outputFilename"]).parent.name
                job["statusText"] = (
                    f"Saved {out_ext_label} to {folder_label} ({storage_notice})"
                    if storage_notice
                    else f"Saved {out_ext_label} ({folder_label})"
                )
                persist_jobs_locked()
                print(f"[StreamGrab Companion] Completed: {job['outputFilename']}")
            else:
                drive_lbl = get_drive_label(target_dir)
                abort_code = storage_abort_info["code"]
                # Detect FAT32 4 GB single-file limit (Windows raises WinError 112 even with plenty of free space)
                if abort_code == "disk_full" and pre_health.get("fsType") == "FAT32":
                    post_h = probe_storage_health(target_dir, min_free_bytes=0)
                    if post_h["ok"] and post_h["freeBytes"] > 512 * 1024 * 1024:
                        abort_code = "fat32_limit"

                if abort_code == "drive_missing":
                    err_msg = f"Drive {drive_lbl} was disconnected during download."
                    status_msg = f"External drive {drive_lbl} disconnected! Reconnect & click Resume, or click Save Elsewhere."
                elif abort_code == "fat32_limit":
                    err_msg = f"Drive {drive_lbl} uses FAT32 (4 GB max file size)."
                    status_msg = f"Drive {drive_lbl} hit FAT32 4 GB single-file limit! Reformat to exFAT/NTFS or click Save Elsewhere."
                elif abort_code == "disk_full":
                    if in_postprocess:
                        err_msg = f"Drive {drive_lbl} ran out of space during MP4 remux."
                        status_msg = f"Drive {drive_lbl} ran out of space while remuxing to MP4 (needs ~2× video size free). Free space & Resume, or Save Elsewhere."
                    else:
                        err_msg = f"Drive {drive_lbl} ran out of disk space."
                        status_msg = f"Drive {drive_lbl} is full! Free up space & click Resume, or click Save Elsewhere."
                elif abort_code == "drive_error":
                    err_msg = f"Drive {drive_lbl} I/O error: {storage_abort_info['message']}"
                    status_msg = f"Drive {drive_lbl} I/O error (drive crashed or unstable). Check drive & Resume, or Save Elsewhere."
                else:
                    err_msg = next((e for e in reversed(recent_errors) if "ERROR:" in e), f"yt-dlp exited with code {rc}")
                    status_msg = f"Error (click Resume to continue from disk): {err_msg[-260:]}"

                job["status"] = "error"
                job["storageErrorCode"] = abort_code or ""
                job["error"] = err_msg[-260:]
                job["statusText"] = status_msg
                job["speedBytesPerSec"] = 0
                persist_jobs_locked()
                print(f"[StreamGrab Companion] Failed ({rc}, storage={abort_code}): {err_msg}")
    except Exception as exc:
        with JOBS_LOCK:
            if JOB_RUN_IDS.get(job_id) != run_id:
                return
            ACTIVE_PROCS.pop(job_id, None)
            if job["status"] != "cancelled":
                job["status"] = "error"
                job["error"] = str(exc)
                job["statusText"] = f"Error: {exc}"
                job["finishedAt"] = int(time.time() * 1000)
                persist_jobs_locked()
    finally:
        if cookie_path:
            ACTIVE_COOKIE_FILES.discard(cookie_path)
            try:
                os.unlink(cookie_path)
            except OSError:
                pass


def trim_old_jobs():
    while len(JOB_ORDER) > 50:
        old_id = JOB_ORDER[0]
        rec = COMPANION_JOBS.get(old_id)
        if rec and rec["status"] in ("downloading", "paused"):
            break
        JOB_ORDER.pop(0)
        COMPANION_JOBS.pop(old_id, None)
        old_p = JOB_PAYLOADS.pop(old_id, None)
        if old_p and old_p.get("_reservedStem"):
            RESERVED_STEMS.discard(old_p["_reservedStem"].lower())


class ExclusiveThreadingHTTPServer(ThreadingHTTPServer):
    """Prevent two companion instances from binding the same port on Windows."""
    allow_reuse_address = False

    def server_bind(self):
        if os.name == "nt" and hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()


class CompanionHandler(BaseHTTPRequestHandler):
    def _validated_extension_origin(self) -> tuple[bool, str | None]:
        """
        Chromium omits Origin on GET requests from extension service workers with host_permissions.
        - Missing Origin -> allowed ONLY alongside valid Host + valid 256-bit X-StreamGrab-Token.
        - chrome-extension:// or moz-extension:// -> allowed + echoed in ACAO.
        - Any web Origin (https://..., http://..., null) -> strictly rejected with 403!
        """
        raw_origin = self.headers.get("Origin")
        if raw_origin is None or raw_origin.strip() == "":
            return True, None
        origin = raw_origin.strip()
        if origin.startswith("chrome-extension://") or origin.startswith("moz-extension://"):
            return True, origin
        return False, None

    def _check_security(self, require_token: bool = True) -> tuple[bool, str | None]:
        host = (self.headers.get("Host") or "").strip().lower()
        if host not in ALLOWED_HOSTS:
            self._json(403, {"error": "Forbidden Host"}, origin=None)
            return False, None

        origin_ok, origin = self._validated_extension_origin()
        if not origin_ok:
            self._json(403, {"error": "Forbidden Origin: only browser extensions allowed"}, origin=None)
            return False, None

        if require_token:
            provided = (self.headers.get("X-StreamGrab-Token") or "").strip()
            if not provided or not hmac.compare_digest(provided, AUTH_TOKEN):
                self._json(401, {"error": "Invalid or missing X-StreamGrab-Token"}, origin=origin)
                return False, origin

        return True, origin

    def _send_cors(self, origin: str | None):
        if origin:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-StreamGrab-Token")

    def _json(self, code: int, obj: dict, origin: str | None):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self._send_cors(origin)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_json_body(self, origin: str | None) -> dict | None:
        ctype = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
        if ctype != "application/json":
            self._json(415, {"error": "Content-Type must be application/json"}, origin)
            return None
        length = int(self.headers.get("Content-Length", "0"))
        if length < 0 or length > 2_000_000:
            self._json(400, {"error": "Invalid request body size"}, origin)
            return None
        raw = self.rfile.read(length) if length > 0 else b"{}"
        try:
            data = json.loads(raw.decode("utf-8"))
            if not isinstance(data, dict):
                raise ValueError("Expected JSON object")
            return data
        except Exception:
            self._json(400, {"error": "Invalid JSON body"}, origin)
            return None

    def do_OPTIONS(self):
        host = (self.headers.get("Host") or "").strip().lower()
        origin_ok, origin = self._validated_extension_origin()
        if host not in ALLOWED_HOSTS or not origin_ok or not origin:
            self.send_response(403)
            self.end_headers()
            return
        self.send_response(204)
        self._send_cors(origin)
        self.end_headers()

    def do_GET(self):
        ok, origin = self._check_security(require_token=True)
        if not ok:
            return

        if self.path == "/health":
            with JOBS_LOCK:
                active_count = sum(1 for j in COMPANION_JOBS.values() if j["status"] == "downloading")
            storage = get_cached_storage_status_summary()
            self._json(200, {
                "ok": True,
                "canImport": True,
                "ytdlpInstalled": bool(CACHED_YTDLP_CMD),
                "ytdlpVersion": CACHED_YTDLP_VERSION,
                "ffmpegInstalled": bool(CACHED_FFMPEG_DIR),
                "downloadsDir": storage["downloadsDir"],
                "configuredDir": storage["configuredDir"],
                "configuredDirAvailable": storage["configuredDirAvailable"],
                "freeBytes": storage["freeBytes"],
                "fsType": storage.get("fsType", ""),
                "storageWarning": storage["storageWarning"] or setup_warning(),
                "activeJobs": active_count,
                "autoStartEnabled": is_autostart_enabled(),
            }, origin)
            return

        if self.path == "/jobs":
            with JOBS_LOCK:
                snapshot = [COMPANION_JOBS[jid] for jid in reversed(JOB_ORDER) if jid in COMPANION_JOBS]
            self._json(200, {"ok": True, "jobs": snapshot}, origin)
            return

        self._json(404, {"error": "Not found"}, origin)

    def _handle_pairing(self, path: str):
        """
        Lets an extension obtain the token once the user agrees. Asking returns at once and the
        extension polls for the answer, because its worker may not wait longer than 30 seconds.
        """
        ok, origin = self._check_security(require_token=False)
        if not ok:
            return
        if not origin:
            self._json(403, {"error": "Only browser extensions can connect"}, origin=None)
            return
        payload = self._read_json_body(origin)
        if payload is None:
            return

        if path == "/pair/status":
            with JOBS_LOCK:
                known = hmac.compare_digest(str(payload.get("pairId") or "").encode(), PAIRING["id"].encode())
                if not PAIRING["id"] or not known or PAIRING["origin"] != origin:
                    self._json(404, {"error": "Unknown request"}, origin)
                    return
                res = {"ok": True, "status": PAIRING["status"]}
                if PAIRING["status"] == "approved":
                    res["token"] = AUTH_TOKEN
                    PAIRING.update(id="", status="")
            self._json(200, res, origin)
            return

        with JOBS_LOCK:
            if PAIRING["status"] == "pending":
                self._json(409, {"error": "The companion is already asking. Look for its window."}, origin)
                return
            if time.monotonic() - PAIRING["declined_at"] < PAIRING_RETRY_SEC:
                self._json(429, {"error": "The connection was declined. Try again in half a minute."}, origin)
                return
            pair_id = secrets.token_urlsafe(24)
            PAIRING.update(id=pair_id, origin=origin, status="pending")
        threading.Thread(target=_run_pairing, args=(pair_id, origin), daemon=True).start()
        self._json(202, {"ok": True, "pairId": pair_id}, origin)

    def _handle_import(self, origin: str | None, query: str):
        """Save a file the browser engine already downloaded (small MP4s, live and MSE captures)."""
        params = {k: v[0] for k, v in parse_qs(query).items()}
        ext = params.get("ext", "").lower()
        if ext not in IMPORT_EXTENSIONS:
            self._json(400, {"error": "Unsupported file type"}, origin)
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0:
            self._json(400, {"error": "Empty file"}, origin)
            return

        stem_key = ""
        part_path = None
        try:
            out_dir = resolve_confined_output_dir(get_base_download_dir(), params.get("subfolder", ""))
            health = probe_storage_health(out_dir, min_free_bytes=length + MIN_ACTIVE_FREE_BYTES)
            if not health["ok"]:
                self._json(507, {"error": health["message"]}, origin)
                return
            names = snapshot_dir_names(out_dir)
            with JOBS_LOCK:
                stem_path, _ = reserve_unique_stem_locked(
                    out_dir, sanitize_title(params.get("title", "")), ext, existing_names=names
                )
                stem_key = str(stem_path).lower()

            final_path = path_with_ext(stem_path, ext)
            part_path = path_with_ext(final_path, "part")
            remaining = length
            with open(part_path, "wb") as f:
                while remaining > 0:
                    chunk = self.rfile.read(min(1024 * 1024, remaining))
                    if not chunk:
                        raise ConnectionError("Upload was interrupted")
                    f.write(chunk)
                    remaining -= len(chunk)
            os.replace(part_path, final_path)
            part_path = None
            self._json(200, {
                "ok": True,
                "path": str(final_path),
                "filename": final_path.name,
                "folderName": out_dir.name or str(out_dir),
            }, origin)
        except (OSError, ValueError) as exc:
            if part_path:
                try:
                    part_path.unlink(missing_ok=True)
                except OSError:
                    pass
            self._json(500, {"error": str(exc)}, origin)
        finally:
            if stem_key:
                with JOBS_LOCK:
                    RESERVED_STEMS.discard(stem_key)

    def do_POST(self):
        global NEXT_RUN_ID
        route = urlparse(self.path)
        if route.path in ("/pair", "/pair/status"):
            self._handle_pairing(route.path)
            return

        ok, origin = self._check_security(require_token=True)
        if not ok:
            return

        if route.path == "/import":
            self._handle_import(origin, route.query)
            return

        payload = self._read_json_body(origin)
        if payload is None:
            return

        # NEVER trust caller-provided internal path fields
        for forbidden_key in ("explicitOutputPath", "_reservedStem", "_targetExt", "_confirmedReplace"):
            payload.pop(forbidden_key, None)

        if self.path == "/autostart":
            try:
                enabled = bool(payload.get("enabled", True))
                now_enabled = set_autostart(enabled)
                self._json(200, {"ok": True, "autoStartEnabled": now_enabled}, origin)
            except Exception as exc:
                self._json(500, {"error": f"Failed to update Windows startup: {exc}"}, origin)
            return

        if self.path == "/pick-folder":
            try:
                chosen = open_native_folder_dialog(str(get_base_download_dir()))
                if not chosen:
                    self._json(200, {"ok": True, "cancelled": True, "downloadsDir": str(get_base_download_dir())}, origin)
                    return
                cfg = load_config()
                cfg["downloadDir"] = str(Path(chosen).resolve())
                save_config(cfg)
                self._json(200, {"ok": True, "cancelled": False, "downloadsDir": cfg["downloadDir"]}, origin)
            except Exception as exc:
                self._json(500, {"error": f"Folder dialog failed: {exc}"}, origin)
            return

        if self.path == "/reset-folder":
            cfg = load_config()
            cfg.pop("downloadDir", None)
            save_config(cfg)
            self._json(200, {"ok": True, "downloadsDir": str(get_base_download_dir())}, origin)
            return

        if self.path == "/cancel":
            job_id = str(payload.get("jobId") or "")
            proc_to_kill = None
            with JOBS_LOCK:
                job = COMPANION_JOBS.get(job_id)
                proc_to_kill = ACTIVE_PROCS.pop(job_id, None)
                if job:
                    NEXT_RUN_ID += 1
                    JOB_RUN_IDS[job_id] = NEXT_RUN_ID
                    job["status"] = "cancelled"
                    job["statusText"] = "Cancelled (click Resume to continue from disk)"
                    job["speedBytesPerSec"] = 0
                    job["finishedAt"] = int(time.time() * 1000)
                    persist_jobs_locked()
            if proc_to_kill:
                kill_process_tree(proc_to_kill)
            self._json(200, {"ok": True}, origin)
            return

        if self.path == "/retry":
            job_id = str(payload.get("jobId") or "")
            proc_to_kill = None
            with JOBS_LOCK:
                old_payload = JOB_PAYLOADS.get(job_id)
                job = COMPANION_JOBS.get(job_id)
                if not old_payload or not job:
                    self._json(404, {"error": "Job not found on companion"}, origin)
                    return
                if job["status"] == "downloading":
                    self._json(200, {"ok": True, "job": job}, origin)
                    return
                proc_to_kill = ACTIVE_PROCS.pop(job_id, None)
                # Accept fresh URL/headers/cookies on retry; reset exactVariantUrl if URL changed
                merged_payload = dict(old_payload)
                new_url = payload.get("url") or ""
                if is_valid_http_url(new_url) and new_url != merged_payload.get("url"):
                    merged_payload["url"] = new_url
                    merged_payload["exactVariantUrl"] = False
                for k in ("referer", "origin", "userAgent", "authorization", "customHeaders", "cookies"):
                    if payload.get(k):
                        merged_payload[k] = payload[k]
                relocate = bool(payload.get("useCurrentFolder"))
                if relocate:
                    # Open Save As so user can pick ANY healthy drive (don't loop back onto a FAT32/bad configured drive)
                    old_stem = merged_payload.pop("_reservedStem", None)
                    old_ext = merged_payload.pop("_targetExt", None)
                    if old_stem:
                        merged_payload["_prevReservedStem"] = old_stem
                    if old_ext:
                        merged_payload["_prevTargetExt"] = old_ext
                    job["downloadedBytes"] = 0
                    job["progress"] = 0.0
                    job["completedUnits"] = 0
                    job["totalUnits"] = 0
                    job["outputFilename"] = ""
                merged_payload["askUpFront"] = relocate  # Reuse reserved disk path on Resume; ask where to save on Save Elsewhere
                JOB_PAYLOADS[job_id] = merged_payload

                NEXT_RUN_ID += 1
                run_id = NEXT_RUN_ID
                JOB_RUN_IDS[job_id] = run_id
                job["status"] = "downloading"
                job["phase"] = "choosing_file" if relocate else "initializing"
                job["storageErrorCode"] = ""
                job["statusText"] = (
                    "Choose a new drive/folder in Save As…" if relocate else "Resuming from disk checkpoint…"
                )
                job["error"] = ""
                job["finishedAt"] = None
                persist_jobs_locked()

            if proc_to_kill:
                kill_process_tree(proc_to_kill)
            t = threading.Thread(target=run_ytdlp_job, args=(job_id, merged_payload, run_id, not relocate), daemon=True)
            t.start()
            self._json(202, {"ok": True, "jobId": job_id, "job": job}, origin)
            return

        if self.path == "/remove":
            job_id = str(payload.get("jobId") or "")
            proc_to_kill = None
            orphan_stem = ""
            with JOBS_LOCK:
                proc_to_kill = ACTIVE_PROCS.pop(job_id, None)
                removed_job = COMPANION_JOBS.pop(job_id, None)
                old_p = JOB_PAYLOADS.pop(job_id, None)
                JOB_RUN_IDS.pop(job_id, None)
                if old_p and old_p.get("_reservedStem"):
                    RESERVED_STEMS.discard(old_p["_reservedStem"].lower())
                    if removed_job and removed_job.get("status") != "complete":
                        orphan_stem = old_p["_reservedStem"]
                if job_id in JOB_ORDER:
                    JOB_ORDER.remove(job_id)
                persist_jobs_locked()
            if proc_to_kill:
                kill_process_tree(proc_to_kill)
            if orphan_stem:
                cleanup_partial_files(orphan_stem)
            self._json(200, {"ok": True}, origin)
            return

        if self.path == "/clear-completed":
            orphan_stems: list[str] = []
            with JOBS_LOCK:
                keep = []
                for jid in JOB_ORDER:
                    rec = COMPANION_JOBS.get(jid)
                    if rec and rec["status"] == "downloading":
                        keep.append(jid)
                    else:
                        COMPANION_JOBS.pop(jid, None)
                        old_p = JOB_PAYLOADS.pop(jid, None)
                        JOB_RUN_IDS.pop(jid, None)
                        if old_p and old_p.get("_reservedStem"):
                            RESERVED_STEMS.discard(old_p["_reservedStem"].lower())
                            if rec and rec.get("status") != "complete":
                                orphan_stems.append(old_p["_reservedStem"])
                JOB_ORDER[:] = keep
                persist_jobs_locked()
            for stem in orphan_stems:
                cleanup_partial_files(stem)
            self._json(200, {"ok": True}, origin)
            return

        if self.path != "/download":
            self._json(404, {"error": "Not found"}, origin)
            return

        if not CACHED_YTDLP_CMD:
            self._json(500, {"error": "yt-dlp is not installed. Run: python -m pip install -U yt-dlp[default]"}, origin)
            return

        if not is_valid_http_url(payload.get("url") or ""):
            self._json(400, {"error": "Invalid or non-http(s) url"}, origin)
            return

        title = sanitize_title(payload.get("title") or "video")

        # Validate subfolder confinement purely in-memory against DEFAULT_DOWNLOADS_DIR (never touch slow USB on HTTP thread)
        if not payload.get("askUpFront"):
            subfolder = "" if payload.get("saveMode") == "folder" else (payload.get("subfolder") or "")
            try:
                resolve_confined_output_dir(DEFAULT_DOWNLOADS_DIR, subfolder, create=False)
            except ValueError as err:
                self._json(400, {"error": str(err)}, origin)
                return

        job_id = f"native_{int(time.time())}_{secrets.token_hex(3)}"
        job_rec = {
            "jobId": job_id,
            "engine": "companion",
            "canRetry": True,
            "storageErrorCode": "",
            "kind": str(payload.get("kind") or "native"),
            "title": title,
            "qualityLabel": str(payload.get("qualityLabel") or "Native MP4"),
            "status": "downloading",
            "phase": "choosing_file" if payload.get("askUpFront") else "initializing",
            "statusText": "Waiting for Save As dialog…" if payload.get("askUpFront") else "Starting native disk download…",
            "progress": 0.0,
            "downloadedBytes": 0,
            "completedUnits": 0,
            "totalUnits": 0,
            "speedBytesPerSec": 0,
            "etaSec": 0,
            "startedAt": int(time.time() * 1000),
            "finishedAt": None,
            "outputFilename": "",
            "error": "",
        }

        with JOBS_LOCK:
            NEXT_RUN_ID += 1
            run_id = NEXT_RUN_ID
            COMPANION_JOBS[job_id] = job_rec
            # Share the same payload dict so _reservedStem set in run_ytdlp_job persists for Resume
            JOB_PAYLOADS[job_id] = payload
            JOB_RUN_IDS[job_id] = run_id
            JOB_ORDER.append(job_id)
            trim_old_jobs()
            persist_jobs_locked()

        # Return 202 IMMEDIATELY — even when askUpFront=True (dialog runs inside job thread so MV3 SW never times out)
        t = threading.Thread(target=run_ytdlp_job, args=(job_id, payload, run_id, False), daemon=True)
        t.start()
        self._json(202, {"ok": True, "jobId": job_id, "job": job_rec}, origin)

    def log_message(self, fmt, *args):
        if args and isinstance(args[0], str) and ("GET /jobs " in args[0] or "GET /health " in args[0]):
            return
        print(f"[HTTP] {fmt % args}")


if __name__ == "__main__":
    cleanup_temp_cookies()
    load_persisted_jobs()
    try:
        httpd = ExclusiveThreadingHTTPServer((HOST, PORT), CompanionHandler)
    except OSError as e:
        print(f"The companion seems to be running already, so this window can be closed. ({e})")
        sys.exit(1)
    # Fetch yt-dlp version, autostart status & warm storage cache asynchronously AFTER port is bound
    threading.Thread(target=_load_ytdlp_version_async, daemon=True).start()
    threading.Thread(target=_refresh_autostart_cache, daemon=True).start()
    threading.Thread(target=get_cached_storage_status_summary, daemon=True).start()
    print(f"\nThe StreamGrab companion is running (http://{HOST}:{PORT}).")
    print("  1. Keep this window open. Closing it stops the companion.")
    print("  2. First time: open StreamGrab in your browser and click Connect.")
    print(f"\n  ffmpeg: {CACHED_FFMPEG_DIR or 'not found'}")
    print(f"  token:  {TOKEN_FILE}\n")
    # 5s idle poll_interval cuts idle CPU wakeups 10x
    httpd.serve_forever(poll_interval=5.0)
