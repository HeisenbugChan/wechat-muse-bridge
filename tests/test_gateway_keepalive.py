import json
import os
import shutil
import stat
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

from test_gateway_cache import load_gateway_module


class _FakeHeaders:
    def __init__(self, set_cookies=None):
        self._sc = list(set_cookies or [])

    def get_list(self, name):
        if name.lower() == "set-cookie":
            return list(self._sc)
        return []


class GatewayKeepaliveAndBreakerTest(unittest.TestCase):
    def setUp(self):
        self.tmpdir = Path(tempfile.mkdtemp(prefix="gw-ka-test-"))
        self.cookies_file = self.tmpdir / "cookies.txt"
        self.cache_file = self.tmpdir / "auth-cache.json"
        self.health_file = self.tmpdir / "auth-health.json"
        self.cookies_file.write_text(
            "hatch_sess=orig_s1; hatch_native_auth_device=dev1; datr=abc",
            encoding="utf-8",
        )
        os.chmod(self.cookies_file, 0o600)
        self.env_patch = mock.patch.dict(
            os.environ,
            {
                "MUSE_CLI_COOKIES_FILE": str(self.cookies_file),
                "MUSE_CLI_AUTH_CACHE_FILE": str(self.cache_file),
                "MUSE_CLI_AUTH_HEALTH_FILE": str(self.health_file),
                "MUSE_CLI_AUTH_CACHE": "1",
                "MUSE_CLI_CALLER": "test-keepalive",
            },
        )
        self.env_patch.start()
        self.gw = load_gateway_module(self.tmpdir)

    def tearDown(self):
        self.env_patch.stop()
        shutil.rmtree(self.tmpdir, ignore_errors=True)

    def test_keepalive_hits_only_auth_check_rotates_and_throttles_siblings(self):
        fake_resp = types.SimpleNamespace(
            status_code=200,
            headers=_FakeHeaders([
                "hatch_sess=deleted; Max-Age=0; Path=/",
                "hatch_sess=rot_s2; Max-Age=2592000; Path=/; HttpOnly",
            ]),
            json=lambda: {"access_token": "at-ka-1"},
            text='{"access_token":"at-ka-1"}',
        )
        with mock.patch.object(self.gw.rq, "post", return_value=fake_resp) as m_post, \
             mock.patch.object(self.gw.rq, "get") as m_get, \
             mock.patch.object(self.gw, "WebSocket") as m_ws:
            res1 = self.gw.keepalive_auth(min_interval_s=43200)
            self.assertTrue(res1["ok"])
            self.assertEqual(res1["status"], "ok")
            self.assertFalse(res1["skipped"])
            self.assertTrue(res1["rotated"])
            self.assertEqual(m_post.call_count, 1)
            self.assertEqual(m_post.call_args.args[0], "https://muse.ai/api/auth/check")
            # Zero api/session calls and zero WebSocket/VM wakeups
            self.assertEqual(m_get.call_count, 0)
            self.assertEqual(m_ws.call_count, 0)

            # Cookie rotated on disk
            self.assertIn("rot_s2", self.cookies_file.read_text(encoding="utf-8"))

            # Health file is 0600 and leaks zero raw cookie values
            mode = stat.S_IMODE(self.health_file.stat().st_mode)
            self.assertEqual(mode, 0o600)
            raw_health = self.health_file.read_text(encoding="utf-8")
            self.assertNotIn("rot_s2", raw_health)
            self.assertNotIn("orig_s1", raw_health)
            self.assertNotIn("hatch_sess=", raw_health)

            # Second call within min_interval_s skips HTTP completely
            res2 = self.gw.keepalive_auth(min_interval_s=43200)
            self.assertTrue(res2["ok"])
            self.assertTrue(res2["skipped"])
            self.assertEqual(m_post.call_count, 1)

    def test_401_trips_circuit_breaker_and_new_cookie_auto_recovers(self):
        resp_401 = types.SimpleNamespace(
            status_code=401,
            headers=_FakeHeaders([]),
            text="Unauthorized",
        )
        with mock.patch.object(self.gw.rq, "post", return_value=resp_401) as m_post:
            r1 = self.gw.keepalive_auth(min_interval_s=43200)
            self.assertFalse(r1["ok"])
            self.assertEqual(r1["status"], "auth_expired")
            self.assertTrue(r1["circuit_open"])
            self.assertEqual(m_post.call_count, 1)

            # Subsequent call with same expired cookie skips HTTP (0 spam!)
            r2 = self.gw.keepalive_auth(min_interval_s=43200)
            self.assertFalse(r2["ok"])
            self.assertEqual(r2["status"], "auth_expired")
            self.assertTrue(r2["circuit_open"])
            self.assertTrue(r2["skipped"])
            self.assertEqual(m_post.call_count, 1)

        # User re-imports fresh cookies.txt -> auto-clears breaker & recovers immediately
        self.cookies_file.write_text(
            "hatch_sess=fresh_s9; hatch_native_auth_device=dev9; datr=abc",
            encoding="utf-8",
        )
        resp_200 = types.SimpleNamespace(
            status_code=200,
            headers=_FakeHeaders([]),
            json=lambda: {"access_token": "at-recovered"},
            text='{"access_token":"at-recovered"}',
        )
        with mock.patch.object(self.gw.rq, "post", return_value=resp_200) as m_post:
            r3 = self.gw.keepalive_auth(min_interval_s=43200)
            self.assertTrue(r3["ok"])
            self.assertEqual(r3["status"], "ok")
            self.assertTrue(r3["recovered"])
            self.assertFalse(r3["skipped"])
            self.assertEqual(m_post.call_count, 1)

        health = self.gw.read_auth_health()
        self.assertEqual(health["status"], "ok")
        self.assertEqual(health["consecutive_401"], 0)
        self.assertIsNone(health["failed_cookies_sha256"])

    def test_transient_502_does_not_trip_401_circuit_breaker(self):
        resp_502 = types.SimpleNamespace(
            status_code=502,
            headers=_FakeHeaders([]),
            text="Bad Gateway",
        )
        with mock.patch.object(self.gw.rq, "post", return_value=resp_502) as m_post:
            r1 = self.gw.keepalive_auth(min_interval_s=43200)
            self.assertFalse(r1["ok"])
            self.assertEqual(r1["status"], "transient_error")
            self.assertFalse(r1["circuit_open"])
            self.assertEqual(m_post.call_count, 1)

            # Next call is NOT blocked by a 401 circuit breaker
            r2 = self.gw.keepalive_auth(min_interval_s=43200)
            self.assertEqual(m_post.call_count, 2)
            self.assertEqual(r2["status"], "transient_error")

    def test_cross_process_rotation_race_reloads_disk_cookies_and_retries_without_cache(self):
        stale_cookies = self.gw.load_cookies(str(self.cookies_file))
        # Simulate another sibling bridge rotating cookies.txt on disk after we loaded it
        self.cookies_file.write_text(
            "hatch_sess=rot_sib; hatch_native_auth_device=dev1; datr=abc",
            encoding="utf-8",
        )

        seen_cookies = []

        def fake_session(cookies):
            seen_cookies.append(cookies)
            if "orig_s1" in cookies:
                raise self.gw.AuthError("api/session -> 401 (cookies expired)")
            return {"vm_id": "vm-race-ok"}

        with mock.patch.dict(os.environ, {"MUSE_CLI_AUTH_CACHE": "0"}):
            with mock.patch.object(self.gw, "fetch_session_info", side_effect=fake_session) as m_sess, \
                 mock.patch.object(self.gw, "fetch_access_token", return_value="at-race") as m_auth, \
                 mock.patch.object(self.gw, "fetch_hatch_token", return_value="ht-race") as m_hatch:
                gw_inst = self.gw.Gateway(stale_cookies)
                self.assertEqual(gw_inst.vm_id, "vm-race-ok")
                self.assertEqual(m_sess.call_count, 2)
                self.assertEqual(m_auth.call_count, 1)
                self.assertEqual(m_hatch.call_count, 1)
                self.assertIn("orig_s1", seen_cookies[0])
                self.assertIn("rot_sib", seen_cookies[1])

    def test_stale_process_401_does_not_poison_health_for_newer_disk_cookie(self):
        stale_cookies = self.gw.load_cookies(str(self.cookies_file))
        # Newer cookie is already on disk
        self.cookies_file.write_text(
            "hatch_sess=disk_s2; hatch_native_auth_device=dev1; datr=abc",
            encoding="utf-8",
        )
        self.gw._record_auth_ok(endpoint="api/auth/check", rotated=True)
        # Stale process hits 401 with old cookie
        self.gw._record_auth_failure(stale_cookies, 401, "api/auth/check", "stale 401")
        health = self.gw.read_auth_health()
        self.assertEqual(health["status"], "ok")
        self.assertIsNone(health.get("failed_cookies_sha256"))


if __name__ == "__main__":
    unittest.main()
