import hashlib
import importlib.util
import json
import os
import shutil
import stat
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parent.parent
GATEWAY_SRC = REPO_ROOT / "muse-cli" / "gateway.py"


def load_gateway_module(workdir: Path):
    shutil.copy2(GATEWAY_SRC, workdir / "gateway.py")
    (workdir / "desc0.bin").write_bytes(b"")
    (workdir / "desc1.bin").write_bytes(b"")
    (workdir / "routes.json").write_text("[]", encoding="utf-8")

    class DummyWebSocket:
        def connect(self, *args, **kwargs):
            self.connected = True

        def send_bytes(self, data):
            pass

        def recv(self):
            return b"server-msg", 0

        def close(self):
            pass

    class DummyNoise:
        handshake_finished = True

        @classmethod
        def from_name(cls, _name):
            return cls()

        def set_as_initiator(self):
            pass

        def set_keypair_from_private_bytes(self, *args):
            pass

        def start_handshake(self):
            pass

        def write_message(self, _data):
            return b"msg"

        def read_message(self, _data):
            return b""

    class DummyProto:
        def ParseFromString(self, _b):
            pass

    curl_mod = types.ModuleType("curl_cffi")
    curl_req = types.ModuleType("curl_cffi.requests")
    curl_req.post = mock.MagicMock()
    curl_req.get = mock.MagicMock()
    curl_req.WebSocket = DummyWebSocket
    curl_mod.requests = curl_req

    noise_mod = types.ModuleType("noise")
    noise_conn = types.ModuleType("noise.connection")
    noise_conn.NoiseConnection = DummyNoise
    noise_conn.Keypair = types.SimpleNamespace(STATIC=1)
    noise_mod.connection = noise_conn

    google_mod = types.ModuleType("google")
    pb_mod = types.ModuleType("google.protobuf")
    dpb2 = types.SimpleNamespace(FileDescriptorProto=DummyProto)
    dpool = types.SimpleNamespace(
        DescriptorPool=lambda: types.SimpleNamespace(
            Add=lambda _x: None,
            FindMessageTypeByName=lambda _n: None,
        )
    )
    mfactory = types.SimpleNamespace(GetMessageClass=lambda _x: DummyProto)
    pb_mod.descriptor_pb2 = dpb2
    pb_mod.descriptor_pool = dpool
    pb_mod.message_factory = mfactory
    google_mod.protobuf = pb_mod

    stubs = {
        "curl_cffi": curl_mod,
        "curl_cffi.requests": curl_req,
        "noise": noise_mod,
        "noise.connection": noise_conn,
        "google": google_mod,
        "google.protobuf": pb_mod,
    }
    with mock.patch.dict(sys.modules, stubs):
        spec = importlib.util.spec_from_file_location("test_gateway_mod", workdir / "gateway.py")
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
    mod.WebSocket = DummyWebSocket
    mod.NoiseConnection = DummyNoise
    return mod


class GatewayAuthCacheTest(unittest.TestCase):
    def setUp(self):
        self.tmpdir = Path(tempfile.mkdtemp(prefix="gw-cache-test-"))
        self.cookies_file = self.tmpdir / "cookies.txt"
        self.cache_file = self.tmpdir / "auth-cache.json"
        self.cookies_file.write_text("hatch_sess=orig_s1; hatch_native_auth_device=dev1; datr=abc", encoding="utf-8")
        os.chmod(self.cookies_file, 0o600)
        self.env_patch = mock.patch.dict(
            os.environ,
            {
                "MUSE_CLI_COOKIES_FILE": str(self.cookies_file),
                "MUSE_CLI_AUTH_CACHE_FILE": str(self.cache_file),
                "MUSE_CLI_AUTH_CACHE": "1",
                "MUSE_CLI_VM_CACHE_TTL_S": "300",
                "MUSE_CLI_TOKEN_CACHE_TTL_S": "180",
            },
        )
        self.env_patch.start()
        self.gw = load_gateway_module(self.tmpdir)

    def tearDown(self):
        self.env_patch.stop()
        shutil.rmtree(self.tmpdir, ignore_errors=True)

    def test_cache_hit_skips_session_and_auth_check_and_sets_600_without_raw_cookies(self):
        cookies = self.gw.load_cookies(str(self.cookies_file))
        with mock.patch.object(self.gw, "fetch_session_info", return_value={"vm_id": "vm-1"}) as m_sess, \
             mock.patch.object(self.gw, "fetch_access_token", return_value="at-1") as m_auth, \
             mock.patch.object(self.gw, "fetch_hatch_token", return_value="ht-1") as m_hatch:
            self.gw.Gateway(cookies)
            self.assertEqual(m_sess.call_count, 1)
            self.assertEqual(m_auth.call_count, 1)
            self.assertEqual(m_hatch.call_count, 1)

            self.gw.Gateway(cookies)
            self.assertEqual(m_sess.call_count, 1)
            self.assertEqual(m_auth.call_count, 1)
            self.assertEqual(m_hatch.call_count, 2)

        mode = stat.S_IMODE(self.cache_file.stat().st_mode)
        self.assertEqual(mode, 0o600)
        raw_cache = self.cache_file.read_text(encoding="utf-8")
        self.assertNotIn("orig_s1", raw_cache)
        self.assertNotIn("hatch_sess=", raw_cache)
        parsed = json.loads(raw_cache)
        self.assertEqual(parsed["cookies_sha256"], hashlib.sha256(cookies.encode()).hexdigest())

    def test_ttl_expiry_refetches_access_token_and_preserves_rotation_path(self):
        cookies = self.gw.load_cookies(str(self.cookies_file))
        with mock.patch.dict(os.environ, {"MUSE_CLI_TOKEN_CACHE_TTL_S": "0"}):
            with mock.patch.object(self.gw, "fetch_session_info", return_value={"vm_id": "vm-1"}) as m_sess, \
                 mock.patch.object(self.gw, "fetch_access_token", side_effect=["at-1", "at-2"]) as m_auth, \
                 mock.patch.object(self.gw, "fetch_hatch_token", return_value="ht-1"):
                self.gw.Gateway(cookies)
                self.gw.Gateway(cookies)
                self.assertEqual(m_sess.call_count, 1)
                self.assertEqual(m_auth.call_count, 2)

    def test_rotated_cookies_write_updates_cache_fingerprint_for_next_call(self):
        cookies_before = self.gw.load_cookies(str(self.cookies_file))

        class FakeHeaders:
            def get_list(self, name):
                if name.lower() == "set-cookie":
                    return [
                        "hatch_sess=deleted; Max-Age=0; Path=/",
                        "hatch_sess=rot_s2; Max-Age=2592000; Path=/; HttpOnly",
                    ]
                return []

        fake_resp = types.SimpleNamespace(
            status_code=200,
            headers=FakeHeaders(),
            json=lambda: {"access_token": "at-rotated"},
        )

        with mock.patch.object(self.gw, "fetch_session_info", return_value={"vm_id": "vm-rot"}) as m_sess, \
             mock.patch.object(self.gw.rq, "post", side_effect=[
                 fake_resp,
                 types.SimpleNamespace(status_code=200, headers=types.SimpleNamespace(get_list=lambda _n: []), json=lambda: {"token": "ht-1"}),
                 types.SimpleNamespace(status_code=200, headers=types.SimpleNamespace(get_list=lambda _n: []), json=lambda: {"token": "ht-2"}),
             ]) as m_post:
            self.gw.Gateway(cookies_before)
            self.assertEqual(m_sess.call_count, 1)
            self.assertEqual(m_post.call_count, 2)

            cookies_after = self.gw.load_cookies(str(self.cookies_file))
            self.assertIn("rot_s2", cookies_after)

            self.gw.Gateway(cookies_after)
            self.assertEqual(m_sess.call_count, 1)
            self.assertEqual(m_post.call_count, 3)

    def test_401_404_502_on_cached_path_clears_cache_and_retries_from_origin(self):
        cookies = self.gw.load_cookies(str(self.cookies_file))
        for err in [
            self.gw.AuthError("hatch/token -> 401 unauthorized"),
            self.gw.AuthError("hatch/token -> 404 not found"),
            self.gw.GatewayError(502, "Bad Gateway"),
        ]:
            self.gw._write_auth_cache(
                self.gw._cookies_fingerprint(cookies),
                vm_id="stale-vm",
                vm_ts=self.gw.time.time(),
                access_token="stale-at",
                token_ts=self.gw.time.time(),
            )
            with mock.patch.object(self.gw, "fetch_session_info", return_value={"vm_id": "fresh-vm"}) as m_sess, \
                 mock.patch.object(self.gw, "fetch_access_token", return_value="fresh-at") as m_auth, \
                 mock.patch.object(self.gw, "fetch_hatch_token", side_effect=[err, "ht-fresh"]) as m_hatch:
                gw_inst = self.gw.Gateway(cookies)
                self.assertEqual(gw_inst.vm_id, "fresh-vm")
                self.assertEqual(m_sess.call_count, 1)
                self.assertEqual(m_auth.call_count, 1)
                self.assertEqual(m_hatch.call_count, 2)


if __name__ == "__main__":
    unittest.main()
