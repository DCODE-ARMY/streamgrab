"""Companion server tests. Run with: python -m unittest discover -s tests

The server is copied to a temp directory first, so its token, config and job history are never
the real ones.
"""

import http.client
import importlib.util
import json
from pathlib import Path
import shutil
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock
from urllib.parse import urlencode

SERVER_PY = Path(__file__).resolve().parent.parent / "companion" / "server.py"


class CompanionTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = Path(tempfile.mkdtemp(prefix="sg-companion-test-"))
        app = cls.tmp / "app"
        app.mkdir()
        for name in ("server.py", "ffmpeg_setup.py"):
            shutil.copy(SERVER_PY.with_name(name), app / name)
        sys.path.insert(0, str(app))
        spec = importlib.util.spec_from_file_location("sg_server_under_test", app / "server.py")
        cls.srv = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.srv)
        cls.httpd = cls.srv.ExclusiveThreadingHTTPServer(("127.0.0.1", 0), cls.srv.CompanionHandler)
        cls.port = cls.httpd.server_address[1]
        cls.srv.ALLOWED_HOSTS.add(f"127.0.0.1:{cls.port}")
        threading.Thread(target=cls.httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def setUp(self):
        self.out = Path(tempfile.mkdtemp(dir=self.tmp))
        self.srv.save_config({"downloadDir": str(self.out)})

    def request(self, method, path, body=None, token=True, headers=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        h = dict(headers or {})
        if token:
            h["X-StreamGrab-Token"] = self.srv.AUTH_TOKEN
        try:
            conn.request(method, path, body=body, headers=h)
            res = conn.getresponse()
            return res.status, json.loads(res.read() or b"{}")
        finally:
            conn.close()

    def do_import(self, body=b"x" * 3_000_000, **params):
        q = {"title": "My clip", "ext": "mp4", "subfolder": "", **params}
        return self.request("POST", f"/import?{urlencode(q)}", body)

    def names(self):
        return sorted(p.relative_to(self.out).as_posix() for p in self.out.rglob("*") if p.is_file())

    def test_health_advertises_import(self):
        self.assertTrue(self.request("GET", "/health")[1]["canImport"])

    def test_import_saves_into_chosen_folder_without_overwriting(self):
        code, res = self.do_import(b"first")
        self.assertEqual((code, res["ok"], res["filename"], res["folderName"]), (200, True, "My clip.mp4", self.out.name))
        self.assertEqual(self.do_import(b"second")[1]["filename"], "My clip (1).mp4")
        self.assertEqual(self.names(), ["My clip (1).mp4", "My clip.mp4"])
        self.assertEqual((self.out / "My clip.mp4").read_bytes(), b"first")

    def test_import_keeps_dots_in_title(self):
        self.assertEqual(self.do_import(title="Clip v1.5")[1]["filename"], "Clip v1.5.mp4")

    def test_import_cannot_escape_folder_or_write_other_types(self):
        code, res = self.do_import(title="..\\..\\evil", subfolder="../../up")
        self.assertEqual(code, 200)
        self.assertTrue(Path(res["path"]).resolve().is_relative_to(self.out.resolve()))
        self.assertEqual(self.do_import(ext="exe", body=b"x")[0], 400)
        self.assertEqual(self.do_import(body=b"")[0], 400)

    def test_import_requires_token_and_extension_origin(self):
        path = "/import?title=a&ext=mp4"
        self.assertEqual(self.request("POST", path, b"x", token=False)[0], 401)
        self.assertEqual(self.request("POST", path, b"x", headers={"Origin": "https://evil.test"})[0], 403)
        self.assertEqual(self.names(), [])

    def test_interrupted_import_leaves_nothing_behind(self):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        conn.putrequest("POST", "/import?title=cut&ext=mp4")
        conn.putheader("X-StreamGrab-Token", self.srv.AUTH_TOKEN)
        conn.putheader("Content-Length", "5000000")
        conn.endheaders()
        conn.send(b"x" * 100_000)
        conn.sock.shutdown(1)
        conn.getresponse().read()
        conn.close()
        self.assertEqual(self.names(), [])

    def test_replace_targets_the_confirmed_file_only(self):
        resolve = self.srv.resolve_save_as_choice
        (self.out / "Clip v1.5.mp4").write_bytes(b"old")
        (self.out / "Clip v1.mp4").write_bytes(b"unrelated")
        stem, ext, replace = resolve(str(self.out / "Clip v1.5.mp4"))
        self.assertEqual((stem.name, ext, replace), ("Clip v1.5", "mp4", True))
        self.assertEqual(self.srv.path_with_ext(stem, ext).name, "Clip v1.5.mp4")
        # Typed without a video extension: ".5" is part of the name
        self.assertEqual(resolve(str(self.out / "Other v2.5"))[:2], (self.out.resolve() / "Other v2.5", "mp4"))

    def test_health_says_what_is_missing(self):
        with mock.patch.multiple(self.srv, CACHED_YTDLP_CMD=["yt-dlp"], CACHED_FFMPEG_DIR=None):
            self.assertIn("missing ffmpeg", self.srv.setup_warning())
        with mock.patch.multiple(self.srv, CACHED_YTDLP_CMD=None, CACHED_FFMPEG_DIR=None):
            self.assertIn("missing yt-dlp", self.srv.setup_warning())
        with mock.patch.multiple(self.srv, CACHED_YTDLP_CMD=["yt-dlp"], CACHED_FFMPEG_DIR="x"):
            self.assertEqual(self.srv.setup_warning(), "")

    def test_pairing_dialog_script_runs(self):
        fake = self.tmp / "faketk" / "tkinter"
        fake.mkdir(parents=True)
        (fake / "__init__.py").write_text(
            "class Tk:\n    def __getattr__(self, name): return lambda *a, **k: None\n", encoding="utf-8")
        (fake / "messagebox.py").write_text(
            "def askyesno(title, text, parent=None): return 'chrome-extension://me' in text and '\\n\\n' in text\n",
            encoding="utf-8")
        with mock.patch.dict("os.environ", {"PYTHONPATH": str(fake.parent)}):
            self.assertTrue(self.srv.ask_pairing_permission("chrome-extension://me"))
            self.assertFalse(self.srv.ask_pairing_permission("other"))

    # --- Connecting an extension without copying the token

    EXT = {"Origin": "chrome-extension://abcdefghijklmnopabcdefghijklmnop"}

    def pair(self, path="/pair", body=None, headers=None):
        h = {"Content-Type": "application/json", **(self.EXT if headers is None else headers)}
        return self.request("POST", path, json.dumps(body or {}), token=False, headers=h)

    def pair_result(self, pair_id):
        for _ in range(100):
            code, res = self.pair("/pair/status", {"pairId": pair_id})
            if res.get("status") != "pending":
                return code, res
            time.sleep(0.02)
        self.fail("pairing never finished")

    def test_pairing_hands_out_the_token_only_after_yes(self):
        self.srv.reset_pairing()
        answer = threading.Event()

        def dialog(_origin):
            answer.wait(5)
            return True

        with mock.patch.object(self.srv, "ask_pairing_permission", dialog):
            code, res = self.pair()
            self.assertEqual(code, 202)
            self.assertEqual(self.pair("/pair/status", {"pairId": res["pairId"]})[1], {"ok": True, "status": "pending"})
            self.assertEqual(self.pair()[0], 409)  # one question at a time
            answer.set()
            _, done = self.pair_result(res["pairId"])
        self.assertEqual((done["status"], done["token"]), ("approved", self.srv.AUTH_TOKEN))
        self.assertNotIn("token", self.pair("/pair/status", {"pairId": res["pairId"]})[1])  # only once

    def test_pairing_declined_gives_no_token_and_blocks_repeats(self):
        self.srv.reset_pairing()
        with mock.patch.object(self.srv, "ask_pairing_permission", return_value=False):
            _, res = self.pair()
            _, done = self.pair_result(res["pairId"])
            self.assertEqual(done, {"ok": True, "status": "declined"})
            self.assertEqual(self.pair()[0], 429)

    def test_pairing_is_closed_to_web_pages_and_strangers(self):
        self.srv.reset_pairing()
        with mock.patch.object(self.srv, "ask_pairing_permission", return_value=True) as ask:
            self.assertEqual(self.pair(headers={"Origin": "https://evil.test"})[0], 403)
            self.assertEqual(self.pair(headers={})[0], 403)
            ask.assert_not_called()
            _, res = self.pair()
            other = {"Origin": "chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba"}
            for args in (("/pair/status", {"pairId": res["pairId"]}, other), ("/pair/status", {"pairId": "guess"}, None)):
                self.assertNotIn("token", self.pair(*args)[1])


if __name__ == "__main__":
    unittest.main()
