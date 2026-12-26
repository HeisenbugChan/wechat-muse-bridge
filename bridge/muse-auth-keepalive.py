#!/usr/bin/env python3
"""Lightweight HTTP-only Muse auth keepalive & health inspector.

Calls POST https://muse.ai/api/auth/check directly (no WebSocket, no VM wake)
so sliding session cookies (hatch_sess / hatch_native_auth_device) keep
rotating even when no WeChat messages arrive for days.

Exit codes:
  0: auth healthy (or skipped because another process refreshed within min-interval)
  2: auth expired (HTTP 401; circuit breaker open until cookies.txt changes)
  3: cookies file missing
  1: transient network/5xx error or unexpected failure
"""
import argparse
import contextlib
import json
import os
import sys
import time


def _status_only(gw_mod):
    path = gw_mod._cookies_file_path()
    exists = bool(path and os.path.exists(path))
    health = gw_mod.read_auth_health() if hasattr(gw_mod, "read_auth_health") else {}
    disk_fp = None
    mtime = None
    if exists:
        try:
            mtime = os.path.getmtime(path)
            cookies = gw_mod.load_cookies(path)
            disk_fp = gw_mod._cookies_fingerprint(cookies)
        except Exception:  # noqa: BLE001
            pass
    status = health.get("status") or ("unknown" if exists else "missing_cookies")
    failed_fp = health.get("failed_cookies_sha256")
    cookie_changed = bool(failed_fp and disk_fp and disk_fp != failed_fp)
    if status == "auth_expired" and cookie_changed:
        status = "pending_recovery"
    now = time.time()
    last_ok = health.get("last_auth_ok_ts")
    import_ts = health.get("cookie_import_ts")
    res = {
        "ok": status == "ok",
        "status": status,
        "cookies_present": exists,
        "cookies_mtime_ts": mtime,
        "cookie_changed_since_401": cookie_changed,
        "last_auth_ok_ts": last_ok,
        "last_auth_ok_age_s": round(now - float(last_ok), 1) if last_ok else None,
        "last_rotation_ts": health.get("last_rotation_ts"),
        "last_keepalive_ts": health.get("last_keepalive_ts"),
        "last_401_ts": health.get("last_401_ts"),
        "consecutive_401": health.get("consecutive_401", 0),
        "cookie_import_ts": import_ts,
        "cookie_import_age_days": round((now - float(import_ts)) / 86400.0, 2) if import_ts else None,
        "last_error": health.get("last_error"),
    }
    print(json.dumps(res, ensure_ascii=False), flush=True)
    if not exists:
        return 3
    if status == "auth_expired":
        return 2
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description="HTTP-only Muse auth keepalive (zero VM wake)")
    ap.add_argument("--min-interval", type=float, default=43200.0,
                    help="Skip HTTP call if last api/auth/check 200 was within N seconds (default 43200 = 12h)")
    ap.add_argument("--force", action="store_true",
                    help="Bypass throttle and 401 circuit breaker to probe api/auth/check now")
    ap.add_argument("--status", action="store_true",
                    help="Read-only health inspection (never sends HTTP requests)")
    ap.add_argument("--cookies-file", default=None,
                    help="Optional override for cookies.txt path")
    ap.add_argument("--caller", default=None,
                    help="Caller tag for rotation.log / auth-health.json (default: keepalive)")
    args = ap.parse_args()

    if args.cookies_file:
        os.environ["MUSE_CLI_COOKIES_FILE"] = args.cookies_file
    if args.caller:
        os.environ["MUSE_CLI_CALLER"] = args.caller
    elif "MUSE_CLI_CALLER" not in os.environ:
        os.environ["MUSE_CLI_CALLER"] = "keepalive"

    with contextlib.redirect_stdout(sys.stderr):
        from muse_cli import gateway as gw_mod

    if args.status:
        return _status_only(gw_mod)

    with contextlib.redirect_stdout(sys.stderr):
        if hasattr(gw_mod, "keepalive_auth"):
            res = gw_mod.keepalive_auth(
                min_interval_s=max(0.0, args.min_interval),
                force=args.force,
            )
        else:
            # Backward-compatible fallback if gateway.py has not been upgraded yet.
            path = gw_mod._cookies_file_path()
            if not path or not os.path.exists(path):
                res = {"ok": False, "status": "missing_cookies", "skipped": True}
            else:
                try:
                    cookies = gw_mod.load_cookies(path)
                    gw_mod.fetch_access_token(cookies)
                    res = {"ok": True, "status": "ok", "skipped": False, "legacy_gateway": True}
                except gw_mod.AuthError as exc:
                    is_401 = "401" in str(exc)
                    res = {
                        "ok": False,
                        "status": "auth_expired" if is_401 else "transient_error",
                        "skipped": False,
                        "error": str(exc)[:200],
                        "legacy_gateway": True,
                    }
                except Exception as exc:  # noqa: BLE001
                    res = {
                        "ok": False,
                        "status": "transient_error",
                        "skipped": False,
                        "error": str(exc)[:200],
                        "legacy_gateway": True,
                    }

    print(json.dumps(res, ensure_ascii=False), flush=True)
    status = res.get("status")
    if res.get("ok") or status == "busy":
        return 0
    if status == "auth_expired":
        return 2
    if status == "missing_cookies":
        return 3
    return 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:  # noqa: BLE001
        print(json.dumps({"ok": False, "status": "error", "error": str(exc)[:200]}), flush=True)
        raise SystemExit(1)
