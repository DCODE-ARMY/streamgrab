"""Tests for the first-run ffmpeg download, against a fake local release server."""

import contextlib
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
from pathlib import Path
import shutil
import sys
import tempfile
import threading
import unittest
from unittest import mock
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "companion"))
import ffmpeg_setup  # noqa: E402

ASSET = "ffmpeg-test-win64.zip"


def make_zip(names):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for n in names:
            z.writestr(n, f"content of {n}")
    return buf.getvalue()


GOOD = make_zip([
    "build/bin/ffmpeg.exe", "build/bin/ffprobe.exe", "build/bin/ffplay.exe", "build/bin/avcodec-62.dll",
    "build/doc/readme.html", "build/bin/../../../evil.dll", "build/include/bin/other.h",
])


class FfmpegSetupTest(unittest.TestCase):
    def setUp(self):
        self.bin = Path(tempfile.mkdtemp(prefix="sg-ffmpeg-test-")) / "bin"
        self.addCleanup(shutil.rmtree, self.bin.parent, ignore_errors=True)
        self.files = {}
        files = self.files

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                body = files.get(self.path.lstrip("/"))
                self.send_response(200 if body is not None else 404)
                self.send_header("Content-Length", str(len(body or b"")))
                self.end_headers()
                self.wfile.write(body or b"")

            def log_message(self, *args):
                pass

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True).start()
        self.addCleanup(self.httpd.server_close)
        self.addCleanup(self.httpd.shutdown)
        self.base = f"http://127.0.0.1:{self.httpd.server_address[1]}"

    def publish(self, data, digest=None):
        self.files[ASSET] = data
        digest = digest or hashlib.sha256(data).hexdigest()
        self.files["checksums.sha256"] = f"{'0' * 64}  other.zip\n{digest}  {ASSET}\n".encode()

    def install(self, runs=True):
        with mock.patch.object(ffmpeg_setup, "_runs", return_value=runs), \
                contextlib.redirect_stdout(io.StringIO()):
            ffmpeg_setup.install(self.bin, self.base, ASSET)

    def names(self):
        return sorted(p.name for p in self.bin.iterdir()) if self.bin.exists() else []

    def test_installs_only_the_needed_files(self):
        self.publish(GOOD)
        self.install()
        self.assertEqual(self.names(), ["avcodec-62.dll", "ffmpeg.exe", "ffprobe.exe"])
        self.assertEqual((self.bin / "ffmpeg.exe").read_text(), "content of build/bin/ffmpeg.exe")
        self.assertEqual([p.name for p in self.bin.parent.iterdir()], ["bin"])

    def test_wrong_checksum_installs_nothing(self):
        self.publish(GOOD, digest="a" * 64)
        with self.assertRaisesRegex(ffmpeg_setup.SetupError, "checksum"):
            self.install()
        self.assertEqual(self.names(), [])

    def test_asset_missing_from_checksum_list_is_refused(self):
        self.publish(GOOD)
        self.files["checksums.sha256"] = b"0000  other.zip\n"
        with self.assertRaisesRegex(ffmpeg_setup.SetupError, "checksum"):
            self.install()
        self.assertEqual(self.names(), [])

    def test_incomplete_archive_and_broken_program_install_nothing(self):
        self.publish(make_zip(["build/bin/ffmpeg.exe"]))
        with self.assertRaises(ffmpeg_setup.SetupError):
            self.install()
        self.publish(GOOD)
        with self.assertRaisesRegex(ffmpeg_setup.SetupError, "start"):
            self.install(runs=False)
        self.assertEqual(self.names(), [])

    def test_offline_is_reported_but_never_fatal(self):
        out = io.StringIO()
        with mock.patch.object(ffmpeg_setup, "RELEASE_URL", "http://127.0.0.1:9"), \
                mock.patch.object(ffmpeg_setup, "BIN_DIR", self.bin), \
                mock.patch.object(ffmpeg_setup, "is_complete", return_value=False), \
                mock.patch.object(ffmpeg_setup, "windows_asset", return_value=ASSET), \
                contextlib.redirect_stdout(out):
            self.assertEqual(ffmpeg_setup.main(), 0)
        self.assertIn("without ffmpeg", out.getvalue())

    def test_existing_ffmpeg_is_left_alone(self):
        self.bin.mkdir(parents=True)
        for n in ("ffmpeg", "ffprobe"):
            (self.bin / ffmpeg_setup.exe(n)).write_text("mine")
        with mock.patch.object(ffmpeg_setup, "BIN_DIR", self.bin), \
                mock.patch.object(ffmpeg_setup, "install") as install, \
                contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(ffmpeg_setup.find_ffmpeg_dir(), str(self.bin))
            self.assertEqual(ffmpeg_setup.main(), 0)
        install.assert_not_called()


if __name__ == "__main__":
    unittest.main()
