"""Companion server tests. Run with: python -m unittest discover -s tests

The server is copied to a temp directory first, so its token, config and job history are never
the real ones.
"""

import http.client
import importlib.util
import json
from pathlib import Path
import shutil
import tempfile
import threading
import unittest
from urllib.parse import urlencode

SERVER_PY = Path(__file__).resolve().parent.parent / "companion" / "server.py"


class CompanionTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = Path(tempfile.mkdtemp(prefix="sg-companion-test-"))
        app = cls.tmp / "app"
        app.mkdir()
        shutil.copy(SERVER_PY, app / "server.py")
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


if __name__ == "__main__":
    unittest.main()
