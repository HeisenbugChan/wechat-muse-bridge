"""Muse gateway client: HTTPS auth + WebSocket/Noise-XX transport + protobuf envelopes.

Derived from the muse.ai web app's own protocol (route table + framing observed
in its client bundle). Talks to the user's personal VM gateway directly.
No browser needed after the initial cookie export.
"""
import fcntl
import hashlib
import json
import os
import re
import struct
import tempfile
import threading
import time
import urllib.parse
import uuid
import queue as queue_mod
from datetime import timezone
from email.utils import parsedate_to_datetime

from curl_cffi import requests as rq
from curl_cffi.requests import WebSocket
from noise.connection import NoiseConnection, Keypair
from google.protobuf import descriptor_pb2, descriptor_pool, message_factory

_HERE = os.path.dirname(os.path.abspath(__file__))
UA = ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36")
GATEWAY_HOST = "hatch.metaaivm.com"

_pool = descriptor_pool.DescriptorPool()
for _i in (0, 1):
    _fd = descriptor_pb2.FileDescriptorProto()
    with open(os.path.join(_HERE, f"desc{_i}.bin"), "rb") as fh:
        _fd.ParseFromString(fh.read())
    _pool.Add(_fd)


def _msg(name):
    return message_factory.GetMessageClass(_pool.FindMessageTypeByName(name))


NoiseTransportFrame = _msg("ingress_rev_proxy.NoiseTransportFrame")
ServiceRequest = _msg("hatch.noise.ServiceRequest")
ServiceResponse = _msg("hatch.noise.ServiceResponse")
ServiceFrame = _msg("hatch.noise.ServiceFrame")
ApplicationRequest = _msg("hatch.noise.ApplicationRequest")

with open(os.path.join(_HERE, "routes.json")) as fh:
    ROUTES = {e["method"]: e for e in json.load(fh)}

SERVICE_IDS = {"daemon": 0, "sentinel": 1, "vault": 2, "authd": 3}


class AuthError(RuntimeError):
    pass


class GatewayError(RuntimeError):
    def __init__(self, status, payload):
        super().__init__(f"gateway status={status} payload={payload!r}")
        self.status = status
        self.payload = payload


def _hatch_headers(cookies, access_token=None):
    h = {
        "User-Agent": UA,
        "Referer": "https://muse.ai/",
        "Origin": "https://muse.ai",
        "Sec-Fetch-Site": "same-origin",
        "Sec-Fetch-Mode": "cors",
        "Sec-Fetch-Dest": "empty",
        "Accept": "application/json",
        "Content-Type": "application/json",
        "Cookie": cookies,
    }
    if access_token:
        h["Authorization"] = f"Bearer {access_token}"
    return h


def _cookies_file_path():
    """Where the live cookies live. Env override exists only for testing."""
    override = os.environ.get("MUSE_CLI_COOKIES_FILE")
    if override:
        return override
    cfg_path = os.path.expanduser("~/.config/muse-cli/config.json")
    try:
        with open(cfg_path) as fh:
            cfg = json.load(fh)
        if isinstance(cfg, dict) and cfg.get("cookies_file"):
            return cfg["cookies_file"]
    except Exception:  # noqa: BLE001 - fall back to the default path
        pass
    return os.path.expanduser("~/.config/muse-cli/cookies.txt")


# Rotation observability (2.1). rotation.log gets one JSON line only when a
# response (a) carries a whitelisted field, (b) carries a first-seen
# non-whitelisted field, or (c) has a headers error / unparsable header.
# Routine repeats of known non-whitelisted fields (e.g. hatch_vml from
# api/session and api/hatch/token) only refresh rotation-state.json, at
# most once a minute, so polling cannot flush the event log.
_ROTATION_LOG_MAX_LINES = 2000
_ROTATION_STATE_MIN_INTERVAL_S = 60
_COOKIE_WHITELIST = {"hatch_sess", "hatch_native_auth_device"}  # 2.3: device added; datr stays log-only

# Option A short-TTL auth cache (v1.2.0):
# - Cuts repeated api/session + api/auth/check round-trips within one message window.
# - Short TTL (180s for access_token) ensures routine calls keep hitting api/auth/check
#   so hatch_sess / hatch_native_auth_device rotation persistence stays active.
# - On any 401 / 404 / 502 / AuthError / GatewayError after cache use, cache is cleared
#   immediately and Gateway retries once from origin.
_AUTH_CACHE_VM_TTL_S = 300
_AUTH_CACHE_TOKEN_TTL_S = 180


def _auth_cache_enabled():
    return os.environ.get("MUSE_CLI_AUTH_CACHE", "1") != "0"


def _auth_cache_vm_ttl():
    return max(0, int(os.environ.get("MUSE_CLI_VM_CACHE_TTL_S", str(_AUTH_CACHE_VM_TTL_S))))


def _auth_cache_token_ttl():
    return max(0, int(os.environ.get("MUSE_CLI_TOKEN_CACHE_TTL_S", str(_AUTH_CACHE_TOKEN_TTL_S))))


def _auth_cache_path():
    override = os.environ.get("MUSE_CLI_AUTH_CACHE_FILE")
    if override:
        return override
    return os.path.join(os.path.dirname(_cookies_file_path()), "auth-cache.json")


def _auth_health_path():
    override = os.environ.get("MUSE_CLI_AUTH_HEALTH_FILE")
    if override:
        return override
    return os.path.join(os.path.dirname(_cookies_file_path()), "auth-health.json")


def _auth_keepalive_lock_path():
    return os.path.join(os.path.dirname(_cookies_file_path()), "auth-keepalive.lock")


def _cookies_fingerprint(cookies):
    return hashlib.sha256(str(cookies or "").encode("utf-8", "ignore")).hexdigest()


def _read_auth_cache(cookies_fp):
    if not _auth_cache_enabled():
        return {}
    path = _auth_cache_path()
    lock_path = path + ".lock"
    try:
        if not os.path.exists(path):
            return {}
        with open(lock_path, "a+") as lock_fh:
            if not _acquire_cookies_lock(lock_fh, 2):
                return {}
            try:
                if not os.path.exists(path):
                    return {}
                with open(path, "r", encoding="utf-8") as fh:
                    data = json.load(fh)
            finally:
                fcntl.flock(lock_fh, fcntl.LOCK_UN)
        if not isinstance(data, dict) or data.get("cookies_sha256") != cookies_fp:
            return {}
        now = time.time()
        out = {}
        vm_id = data.get("vm_id")
        vm_ts = data.get("vm_ts")
        if isinstance(vm_id, str) and vm_id and isinstance(vm_ts, (int, float)):
            if 0 <= now - float(vm_ts) < _auth_cache_vm_ttl():
                out["vm_id"] = vm_id
                out["vm_ts"] = float(vm_ts)
        tok = data.get("access_token")
        tok_ts = data.get("token_ts")
        if isinstance(tok, str) and tok and isinstance(tok_ts, (int, float)):
            if 0 <= now - float(tok_ts) < _auth_cache_token_ttl():
                out["access_token"] = tok
                out["token_ts"] = float(tok_ts)
        return out
    except Exception:  # noqa: BLE001 - cache read must never break auth
        return {}


def _write_auth_cache(cookies_fp, vm_id=None, vm_ts=None, access_token=None, token_ts=None):
    if not _auth_cache_enabled():
        return
    path = _auth_cache_path()
    lock_path = path + ".lock"
    directory = os.path.dirname(path) or "."
    try:
        os.makedirs(directory, exist_ok=True)
        with open(lock_path, "a+") as lock_fh:
            if not _acquire_cookies_lock(lock_fh, 2):
                return
            tmp_path = None
            try:
                payload = {
                    "cookies_sha256": cookies_fp,
                    "vm_id": vm_id,
                    "vm_ts": vm_ts,
                    "access_token": access_token,
                    "token_ts": token_ts,
                    "updated_at": time.time(),
                }
                fd, tmp_path = tempfile.mkstemp(dir=directory, prefix=".auth-cache-", suffix=".tmp")
                with os.fdopen(fd, "w", encoding="utf-8") as fh:
                    json.dump(payload, fh, ensure_ascii=False)
                os.chmod(tmp_path, 0o600)
                os.replace(tmp_path, path)
                tmp_path = None
            finally:
                if tmp_path:
                    try:
                        os.unlink(tmp_path)
                    except Exception:  # noqa: BLE001
                        pass
                fcntl.flock(lock_fh, fcntl.LOCK_UN)
    except Exception:  # noqa: BLE001 - cache write must never break auth
        pass


def _clear_auth_cache():
    path = _auth_cache_path()
    lock_path = path + ".lock"
    try:
        if not os.path.exists(path):
            return
        with open(lock_path, "a+") as lock_fh:
            if not _acquire_cookies_lock(lock_fh, 2):
                return
            try:
                if os.path.exists(path):
                    os.unlink(path)
            finally:
                fcntl.flock(lock_fh, fcntl.LOCK_UN)
    except Exception:  # noqa: BLE001
        pass


def _utcnow():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def _rotation_caller():
    return os.environ.get("MUSE_CLI_CALLER", "cli")


def _cookie_fingerprint(value):
    import hashlib
    return hashlib.sha256(str(value).encode("utf-8", "ignore")).hexdigest()[:12]


def _rotation_paths():
    base = os.path.dirname(_cookies_file_path())
    return (os.path.join(base, "rotation.log"),
            os.path.join(base, "rotation-state.json"))


def _parse_set_cookie_header(header):
    """Describe one Set-Cookie header for the event log. Never returns a value.

    Only the attribute section (after the first ';') is scanned, so the
    cookie value itself is never regexed and can never leak into a field.
    """
    if not header or "=" not in header:
        return {"name": "unparsable", "max_age": None, "expires": None}
    name = header.split("=", 1)[0].strip()
    if not re.fullmatch(r"[A-Za-z0-9_\-]+", name or ""):
        return {"name": "unparsable", "max_age": None, "expires": None}
    attrs = header.split(";", 1)[1] if ";" in header else ""
    ma = re.search(r"(?:^|;)\s*Max-Age\s*=\s*(-?\d+)", attrs, re.I)
    exp = re.search(r"(?:^|;)\s*Expires\s*=\s*([^;]+)", attrs, re.I)
    return {"name": name,
            "max_age": int(ma.group(1)) if ma else None,
            "expires": exp.group(1).strip() if exp else None}


def _parse_expires_to_ts(expires):
    """Parse an Expires date to an epoch timestamp (UTC); None if unparseable."""
    try:
        dt = parsedate_to_datetime(expires)
    except Exception:  # noqa: BLE001 - malformed date must never break auth
        return None
    if dt is None:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.timestamp()


def _acquire_cookies_lock(lock_fh, timeout_s):
    deadline = time.time() + timeout_s
    while True:
        try:
            fcntl.flock(lock_fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return True
        except BlockingIOError:
            if time.time() >= deadline:
                return False
            time.sleep(0.05)


def _read_rotation_state_locked():
    _, state_path = _rotation_paths()
    try:
        if os.path.exists(state_path):
            with open(state_path) as fh:
                state = json.load(fh)
            if isinstance(state, dict):
                return state
    except Exception:  # noqa: BLE001
        pass
    return {}


def _append_rotation_event_locked(event):
    """Append one JSON line to rotation.log; caller must hold the lock."""
    log_path, _ = _rotation_paths()
    tmp = None
    try:
        lines = []
        if os.path.exists(log_path):
            with open(log_path) as fh:
                lines = fh.read().splitlines()
        lines.append(json.dumps(event, ensure_ascii=False))
        lines = lines[-_ROTATION_LOG_MAX_LINES:]
        fd, tmp = tempfile.mkstemp(dir=os.path.dirname(log_path) or ".",
                                   prefix=".rotation-", suffix=".tmp")
        with os.fdopen(fd, "w") as fh:
            fh.write("\n".join(lines) + "\n")
        os.chmod(tmp, 0o600)
        os.replace(tmp, log_path)
        tmp = None
    except Exception:  # noqa: BLE001 - observability must never break auth
        if tmp:
            try:
                os.unlink(tmp)
            except Exception:  # noqa: BLE001
                pass


def _update_rotation_state_locked(fields, inc, force=False):
    """Refresh rotation-state.json; caller must hold the lock."""
    _, state_path = _rotation_paths()
    now = time.time()
    try:
        state = _read_rotation_state_locked()
        if not force and state.get("last_check_ts") and \
                now - float(state["last_check_ts"]) < _ROTATION_STATE_MIN_INTERVAL_S:
            return
        state.update(fields)
        for k, v in inc.items():
            state[k] = int(state.get(k, 0)) + v
        state["last_check_ts"] = now
        tmp = None
        try:
            fd, tmp = tempfile.mkstemp(dir=os.path.dirname(state_path) or ".",
                                       prefix=".rotation-state-", suffix=".tmp")
            with os.fdopen(fd, "w") as fh:
                json.dump(state, fh, ensure_ascii=False)
            os.chmod(tmp, 0o600)
            os.replace(tmp, state_path)
            tmp = None
        except Exception:  # noqa: BLE001
            if tmp:
                try:
                    os.unlink(tmp)
                except Exception:  # noqa: BLE001
                    pass
    except Exception:  # noqa: BLE001
        pass


def _persist_rotated_cookie(response, current_cookies, endpoint="unknown"):
    """Save a rotated whitelisted cookie from a response, if one is present.

    Only api/auth/check has been observed (2026-11-20) to return a rotated
    hatch_sess: two headers, first Max-Age=0 (clear the old one), second
    Max-Age=2592000 (30 days) with a new value. The other endpoints return
    only hatch_vml / hatch_gw, so this is a no-op there. (2.3) Whitelist is
    {hatch_sess, hatch_native_auth_device}; one response may rotate several
    whitelisted fields and they are written back in a single atomic write.
    Selection is Max-Age-first per RFC 6265 (Max-Age <= 0 is a delete, never
    rescued by Expires); Expires-only headers count only when the date is
    in the future. (2.2) Before writing, every field is CAS-checked against
    the value this process started with: any field whose on-disk value has
    moved is a conflict and the whole batch is abandoned, so a half-new /
    half-old combination can never be written. Never logs a cookie value:
    the event log carries only header names, Max-Age/Expires, and a 12-char
    sha256 fingerprint per value (None when the field did not exist before).

    Observability (2026-11-30, 2.1): a JSON line goes to rotation.log
    (mode 600, last 2000 lines) only when the response carries a whitelisted
    field, a first-seen non-whitelisted field, or a headers error /
    unparsable header. Responses without Set-Cookie, and repeats of known
    non-whitelisted fields, only refresh rotation-state.json, at most once
    a minute, so routine polling cannot flush the event log.
    Persist failures never raise: the caller still has a working access
    token for this session, it just will not extend.
    Returns True only when the file was actually changed.
    """
    try:
        headers = response.headers
        raw = headers.get_list("set-cookie") if hasattr(headers, "get_list") else []
    except Exception:  # noqa: BLE001
        raw = None
    path = _cookies_file_path()
    lock_path = path + ".lock"
    try:
        lock_fh = open(lock_path, "a+")
    except Exception:  # noqa: BLE001
        return False
    try:
        if raw is None:
            if _acquire_cookies_lock(lock_fh, 10):
                try:
                    _append_rotation_event_locked({
                        "ts": _utcnow(), "caller": _rotation_caller(),
                        "endpoint": endpoint, "cookies": [],
                        "outcome": "headers-error"})
                    _update_rotation_state_locked(
                        {"endpoint": endpoint,
                         "last_event_outcome": "headers-error"},
                        {"set_cookie_events": 1}, force=True)
                finally:
                    fcntl.flock(lock_fh, fcntl.LOCK_UN)
            return False
        entries = [_parse_set_cookie_header(h) for h in raw if h]
        if not entries:
            if _acquire_cookies_lock(lock_fh, 0):
                try:
                    _update_rotation_state_locked(
                        {"endpoint": endpoint},
                        {"total_checks": 1, "no_cookie_checks": 1})
                finally:
                    fcntl.flock(lock_fh, fcntl.LOCK_UN)
            return False
        if not _acquire_cookies_lock(lock_fh, 10):
            return False
        try:
            state = _read_rotation_state_locked()
            seen_others = state.get("seen_other_cookies") or {}
            if not isinstance(seen_others, dict):
                seen_others = {}
            whitelist_present = any(
                e["name"] in _COOKIE_WHITELIST for e in entries)
            has_unparsable = any(e["name"] == "unparsable" for e in entries)
            new_other_names = {e["name"] for e in entries
                               if e["name"] not in _COOKIE_WHITELIST
                               and e["name"] != "unparsable"
                               and e["name"] not in seen_others}
            log_event = (whitelist_present or has_unparsable
                         or bool(new_other_names))
            for e in entries:
                if (e["name"] not in _COOKIE_WHITELIST
                        and e["name"] != "unparsable"):
                    seen_others[e["name"]] = {
                        "last_ts": time.time(),
                        "max_age": e["max_age"],
                        "expires": e["expires"]}
            current = {}
            for part in str(current_cookies or "").split(";"):
                if "=" in part:
                    k, v = part.strip().split("=", 1)
                    current[k.strip()] = v
            # --- selection (2.3): multi-field, attrs-first parse, RFC 6265 ---
            updates = {}
            for header in raw:
                if not header:
                    continue
                entry = _parse_set_cookie_header(header)
                name = entry["name"]
                if name not in _COOKIE_WHITELIST:
                    continue
                if entry["max_age"] is not None:
                    # Max-Age wins over Expires (RFC 6265); <= 0 means delete.
                    if entry["max_age"] <= 0:
                        continue
                    max_age, expires = entry["max_age"], None
                elif entry["expires"] is not None:
                    # Expires-only: valid only if in the future.
                    exp_ts = _parse_expires_to_ts(entry["expires"])
                    if exp_ts is None or exp_ts <= time.time():
                        continue
                    max_age, expires = None, entry["expires"]
                else:
                    continue  # neither Max-Age nor Expires: not a rotation
                value = header.split("=", 1)[1].split(";", 1)[0].strip()
                if not value:
                    continue
                updates[name] = (value, max_age, expires)
            event = {"ts": _utcnow(), "caller": _rotation_caller(),
                     "endpoint": endpoint,
                     "cookies": [{**e,
                                  "whitelisted": e["name"] in _COOKIE_WHITELIST,
                                  "first_seen": e["name"] in new_other_names}
                                 for e in entries]}
            saved = False
            if not updates:
                outcome = "no-applicable-rotation"
            else:
                with open(path) as fh:
                    raw_text = fh.read().strip()
                if raw_text.startswith("{"):
                    outcome = "json-file-refused"
                else:
                    parts = [p.strip() for p in raw_text.split(";")
                             if "=" in p]
                    disk = {}
                    for p in parts:
                        k, v = p.split("=", 1)
                        disk[k.strip()] = v
                    # --- whole-batch atomic CAS (2.2) ---
                    status = {}
                    for field, (new_val, _ma, _exp) in updates.items():
                        if disk.get(field) == new_val:
                            status[field] = "same"
                        elif disk.get(field) != current.get(field):
                            status[field] = "conflict"
                        else:
                            status[field] = "write"
                    event["fields"] = {
                        f: {"old_fp": _cookie_fingerprint(current[f]) if current.get(f) else None,
                            "disk_fp": _cookie_fingerprint(disk[f]) if disk.get(f) else None,
                            "new_fp": _cookie_fingerprint(updates[f][0]),
                            "status": status[f]} for f in updates}
                    if any(s == "conflict" for s in status.values()):
                        outcome = "cas-conflict"
                    elif all(s == "same" for s in status.values()):
                        outcome = "same-value"
                    else:
                        for field, (new_val, _ma, _exp) in updates.items():
                            if status[field] == "write":
                                disk[field] = new_val
                        ordered = []
                        seen = set()
                        for p in parts:
                            k = p.split("=", 1)[0].strip()
                            ordered.append(f"{k}={disk[k]}")
                            seen.add(k)
                        for k, v in disk.items():
                            if k not in seen:
                                ordered.append(f"{k}={v}")
                        new_text = "; ".join(ordered)
                        directory = os.path.dirname(path) or "."
                        fd, tmp_path = tempfile.mkstemp(
                            dir=directory, prefix=".cookies-", suffix=".tmp")
                        try:
                            with os.fdopen(fd, "w") as fh:
                                fh.write(new_text)
                                fh.flush()
                                os.fsync(fh.fileno())
                            os.chmod(tmp_path, 0o600)
                            os.replace(tmp_path, path)
                            try:
                                dir_fd = os.open(directory, os.O_RDONLY)
                                try:
                                    os.fsync(dir_fd)
                                finally:
                                    os.close(dir_fd)
                            except Exception:  # noqa: BLE001
                                pass
                        except Exception:  # noqa: BLE001
                            try:
                                os.unlink(tmp_path)
                            except Exception:  # noqa: BLE001
                                pass
                            raise
                        updated = [f for f in updates if status[f] == "write"]
                        import sys as _sys
                        desc = ", ".join(
                            f"{f} (max-age={updates[f][1]})"
                            if updates[f][1] is not None
                            else f"{f} (expires)" for f in updated)
                        print(f"muse-cli: rotated {desc} saved",
                              file=_sys.stderr)
                        outcome = "saved"
                        saved = True
            event["outcome"] = outcome
            if log_event:
                _append_rotation_event_locked(event)
                _update_rotation_state_locked(
                    {"endpoint": endpoint,
                     "last_event_outcome": outcome,
                     "last_set_cookie_ts": time.time(),
                     "seen_other_cookies": seen_others,
                     **({"last_saved_ts": time.time()} if saved else {})},
                    {"set_cookie_events": 1,
                     "saved": 1 if saved else 0},
                    force=True)
            else:
                _update_rotation_state_locked(
                    {"endpoint": endpoint,
                     "seen_other_cookies": seen_others},
                    {"total_checks": 1, "known_other_checks": 1})
            return saved
        finally:
            fcntl.flock(lock_fh, fcntl.LOCK_UN)
    except Exception:  # noqa: BLE001
        return False
    finally:
        lock_fh.close()


def _read_auth_health_locked():
    path = _auth_health_path()
    try:
        if os.path.exists(path):
            with open(path, "r", encoding="utf-8") as fh:
                data = json.load(fh)
            if isinstance(data, dict):
                return data
    except Exception:  # noqa: BLE001
        pass
    return {}


def _write_auth_health_locked(data):
    path = _auth_health_path()
    directory = os.path.dirname(path) or "."
    tmp_path = None
    try:
        os.makedirs(directory, exist_ok=True)
        fd, tmp_path = tempfile.mkstemp(dir=directory, prefix=".auth-health-", suffix=".tmp")
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh, ensure_ascii=False)
            fh.flush()
            os.fsync(fh.fileno())
        os.chmod(tmp_path, 0o600)
        os.replace(tmp_path, path)
        tmp_path = None
    except Exception:  # noqa: BLE001 - health telemetry must never break auth
        if tmp_path:
            try:
                os.unlink(tmp_path)
            except Exception:  # noqa: BLE001
                pass


def read_auth_health():
    """Read structured secret-free auth health state (mode 600)."""
    lock_path = _cookies_file_path() + ".lock"
    try:
        os.makedirs(os.path.dirname(lock_path) or ".", exist_ok=True)
        with open(lock_path, "a+") as lock_fh:
            if not _acquire_cookies_lock(lock_fh, 2):
                return _read_auth_health_locked()
            try:
                return _read_auth_health_locked()
            finally:
                fcntl.flock(lock_fh, fcntl.LOCK_UN)
    except Exception:  # noqa: BLE001
        return {}


def _record_auth_ok(endpoint="api/auth/check", rotated=False, is_keepalive=False):
    path = _cookies_file_path()
    lock_path = path + ".lock"
    now = time.time()
    try:
        os.makedirs(os.path.dirname(lock_path) or ".", exist_ok=True)
        with open(lock_path, "a+") as lock_fh:
            if not _acquire_cookies_lock(lock_fh, 2):
                return
            try:
                prev = _read_auth_health_locked()
                _, disk_fp = Gateway._disk_cookies_snapshot()
                prev_fp = prev.get("cookies_sha256")
                cookie_import_ts = prev.get("cookie_import_ts")
                if not cookie_import_ts or (not rotated and disk_fp and prev_fp and disk_fp != prev_fp):
                    cookie_import_ts = now
                state = {
                    **prev,
                    "status": "ok",
                    "cookies_sha256": disk_fp or prev_fp,
                    "cookie_import_ts": cookie_import_ts,
                    "last_auth_ok_ts": now,
                    "last_endpoint": endpoint,
                    "last_caller": _rotation_caller(),
                    "consecutive_401": 0,
                    "failed_cookies_sha256": None,
                    "last_error": None,
                    "updated_at": now,
                }
                if rotated:
                    state["last_rotation_ts"] = now
                if is_keepalive:
                    state["last_keepalive_ts"] = now
                _write_auth_health_locked(state)
            finally:
                fcntl.flock(lock_fh, fcntl.LOCK_UN)
    except Exception:  # noqa: BLE001
        pass


def _record_auth_failure(attempted_cookies, status_code, endpoint, detail="", is_keepalive=False):
    path = _cookies_file_path()
    lock_path = path + ".lock"
    now = time.time()
    attempted_fp = _cookies_fingerprint(attempted_cookies) if attempted_cookies else None
    try:
        os.makedirs(os.path.dirname(lock_path) or ".", exist_ok=True)
        with open(lock_path, "a+") as lock_fh:
            if not _acquire_cookies_lock(lock_fh, 2):
                return
            try:
                _, disk_fp = Gateway._disk_cookies_snapshot()
                # Race guard: if another process already rotated or refreshed cookies.txt
                # on disk, do not poison auth-health.json for the newer cookie.
                if disk_fp and attempted_fp and disk_fp != attempted_fp:
                    return
                prev = _read_auth_health_locked()
                fp = disk_fp or attempted_fp
                if status_code == 401:
                    prev_401 = int(prev.get("consecutive_401", 0)) if prev.get("failed_cookies_sha256") == fp else 0
                    state = {
                        **prev,
                        "status": "auth_expired",
                        "cookies_sha256": fp,
                        "failed_cookies_sha256": fp,
                        "last_401_ts": now,
                        "consecutive_401": prev_401 + 1,
                        "last_endpoint": endpoint,
                        "last_caller": _rotation_caller(),
                        "last_error": str(detail or f"{endpoint} -> 401")[:200],
                        "updated_at": now,
                    }
                    if is_keepalive:
                        state["last_keepalive_ts"] = now
                else:
                    state = {
                        **prev,
                        "last_transient_error_ts": now,
                        "last_transient_error": str(detail or f"{endpoint} -> {status_code}")[:200],
                        "last_endpoint": endpoint,
                        "last_caller": _rotation_caller(),
                        "updated_at": now,
                    }
                    if is_keepalive:
                        state["last_keepalive_ts"] = now
                _write_auth_health_locked(state)
            finally:
                fcntl.flock(lock_fh, fcntl.LOCK_UN)
    except Exception:  # noqa: BLE001
        pass


def fetch_access_token(cookies):
    r = rq.post("https://muse.ai/api/auth/check", headers=_hatch_headers(cookies),
                data=b"", impersonate="chrome", timeout=20)
    if r.status_code != 200:
        _record_auth_failure(cookies, r.status_code, "api/auth/check",
                             f"auth/check -> {r.status_code}")
        if r.status_code == 401:
            _clear_auth_cache()
        raise AuthError(f"auth/check -> {r.status_code} {r.text[:120]} (cookies expired? re-export)")
    rotated = _persist_rotated_cookie(r, cookies, endpoint="api/auth/check")
    _record_auth_ok(endpoint="api/auth/check", rotated=rotated)
    return r.json()["access_token"]


def fetch_hatch_token(cookies, access_token, vm_id):
    r = rq.post(
        "https://muse.ai/api/hatch/token",
        headers=_hatch_headers(cookies, access_token),
        json={"vmAddress": f"wss://{vm_id}.metaaivm.com/", "vmName": vm_id},
        impersonate="chrome", timeout=20,
    )
    if r.status_code != 200:
        if r.status_code == 401:
            _record_auth_failure(cookies, 401, "api/hatch/token", "hatch/token -> 401")
            _clear_auth_cache()
        raise AuthError(f"hatch/token -> {r.status_code} {r.text[:160]}")
    _persist_rotated_cookie(r, cookies, endpoint="api/hatch/token")
    return r.json()["token"]


def load_cookies(path):
    """Accept a curl-style 'a=b; c=d' file or {"cookies": {...}} JSON."""
    with open(path, encoding="utf-8") as fh:
        raw = fh.read().strip()
    if raw.startswith("{"):
        try:
            d = json.loads(raw)
            if isinstance(d, dict) and "cookies" in d and isinstance(d["cookies"], dict):
                return "; ".join(f"{k}={v}" for k, v in d["cookies"].items())
            return "; ".join(f"{k}={v}" for k, v in d.items())
        except json.JSONDecodeError:
            pass
    if "hatch_sess=" in raw or "datr=" in raw:
        for line in raw.splitlines():
            line = line.strip()
            if line and not line.startswith("#") and "=" in line and ";" in line:
                return line
        return " ".join(raw.split())
    # Netscape cookie-jar format
    parts = []
    for line in raw.splitlines():
        if not line or line.startswith("#"):
            continue
        cols = line.split("\t")
        if len(cols) >= 7:
            parts.append(f"{cols[5]}={cols[6]}")
    if not parts:
        raise AuthError(f"could not parse cookies file {path}")
    return "; ".join(parts)


def fetch_session_info(cookies):
    """Discover the user's assigned personal VM (id + gateway URL)."""
    r = rq.get("https://muse.ai/api/session", headers=_hatch_headers(cookies),
               impersonate="chrome", timeout=20)
    if r.status_code != 200:
        if r.status_code == 401:
            _record_auth_failure(cookies, 401, "api/session", "api/session -> 401")
            _clear_auth_cache()
        raise AuthError(f"api/session -> {r.status_code} (cookies expired? re-export)")
    _persist_rotated_cookie(r, cookies, endpoint="api/session")
    try:
        info = r.json()
    except ValueError:
        raise AuthError(f"api/session returned non-JSON ({r.text[:80]!r})")
    if "vm_id" not in info:
        # The VM is down/restarting: {"status":"unavailable",
        # "vm_resolution_issue":{"kind":"retryable"}}. Not an auth problem,
        # so say so: retry, or wake a known VM id directly.
        raise GatewayError(-1, f"VM unavailable ({info!r}); retry shortly or "
                               "`MUSE_VM_ID=<id> muse-cli wake`")
    return info


def keepalive_auth(min_interval_s=43200, force=False, cookies_file=None):
    """Lightweight HTTP-only auth keepalive via POST /api/auth/check.

    - Never opens a WebSocket and never wakes a sleeping Muse VM.
    - Cross-process serialized via auth-keepalive.lock (separate from cookies.txt.lock).
    - Cooperatively throttled across sibling bridges sharing one cookies.txt: if any
      process succeeded on api/auth/check within min_interval_s, returns skipped=True.
    - 401 circuit breaker: once a cookie fingerprint fails with 401, subsequent calls
      fail fast locally with 0 HTTP requests until cookies.txt changes (auto-recovery)
      or force=True is requested.
    """
    path = cookies_file or _cookies_file_path()
    if not path or not os.path.exists(path):
        return {
            "ok": False,
            "status": "missing_cookies",
            "circuit_open": False,
            "skipped": True,
            "error": "cookies file not found",
        }
    lock_path = _auth_keepalive_lock_path()
    os.makedirs(os.path.dirname(lock_path) or ".", exist_ok=True)
    with open(lock_path, "a+") as ka_lock:
        if not _acquire_cookies_lock(ka_lock, 10):
            return {
                "ok": True,
                "status": "busy",
                "circuit_open": False,
                "skipped": True,
                "error": "keepalive lock busy",
            }
        try:
            cookies = load_cookies(path)
            disk_fp = _cookies_fingerprint(cookies)
            health = read_auth_health()
            now = time.time()

            was_expired = health.get("status") == "auth_expired"
            failed_fp = health.get("failed_cookies_sha256")
            cookie_changed = bool(failed_fp and disk_fp != failed_fp)

            if was_expired and not cookie_changed and not force:
                return {
                    "ok": False,
                    "status": "auth_expired",
                    "circuit_open": True,
                    "skipped": True,
                    "last_401_ts": health.get("last_401_ts"),
                    "last_auth_ok_ts": health.get("last_auth_ok_ts"),
                    "consecutive_401": health.get("consecutive_401", 1),
                }

            if cookie_changed:
                _clear_auth_cache()

            if (
                not force
                and not cookie_changed
                and not was_expired
                and health.get("status") == "ok"
                and health.get("cookies_sha256") == disk_fp
            ):
                last_ok = float(health.get("last_auth_ok_ts") or 0)
                age_s = now - last_ok
                if 0 <= age_s < max(0, float(min_interval_s)):
                    return {
                        "ok": True,
                        "status": "ok",
                        "circuit_open": False,
                        "skipped": True,
                        "age_s": round(age_s, 1),
                        "min_interval_s": min_interval_s,
                        "last_auth_ok_ts": last_ok,
                        "last_rotation_ts": health.get("last_rotation_ts"),
                        "cookie_import_ts": health.get("cookie_import_ts"),
                    }

            try:
                r = rq.post(
                    "https://muse.ai/api/auth/check",
                    headers=_hatch_headers(cookies),
                    data=b"",
                    impersonate="chrome",
                    timeout=20,
                )
            except Exception as exc:  # noqa: BLE001
                _record_auth_failure(cookies, 0, "api/auth/check", str(exc), is_keepalive=True)
                return {
                    "ok": False,
                    "status": "transient_error",
                    "circuit_open": False,
                    "skipped": False,
                    "error": str(exc)[:200],
                    "ts": time.time(),
                }

            if r.status_code == 200:
                rotated = _persist_rotated_cookie(r, cookies, endpoint="api/auth/check")
                _record_auth_ok(endpoint="api/auth/check", rotated=rotated, is_keepalive=True)
                updated = read_auth_health()
                return {
                    "ok": True,
                    "status": "ok",
                    "circuit_open": False,
                    "skipped": False,
                    "rotated": rotated,
                    "recovered": bool(was_expired),
                    "last_auth_ok_ts": updated.get("last_auth_ok_ts"),
                    "last_rotation_ts": updated.get("last_rotation_ts"),
                    "cookie_import_ts": updated.get("cookie_import_ts"),
                    "ts": time.time(),
                }

            if r.status_code == 401:
                _record_auth_failure(
                    cookies, 401, "api/auth/check",
                    f"auth/check -> 401", is_keepalive=True,
                )
                _clear_auth_cache()
                return {
                    "ok": False,
                    "status": "auth_expired",
                    "circuit_open": True,
                    "skipped": False,
                    "http_status": 401,
                    "error": "auth/check -> 401",
                    "ts": time.time(),
                }

            _record_auth_failure(
                cookies, r.status_code, "api/auth/check",
                f"auth/check -> {r.status_code}", is_keepalive=True,
            )
            return {
                "ok": False,
                "status": "transient_error",
                "circuit_open": False,
                "skipped": False,
                "http_status": r.status_code,
                "error": f"auth/check -> {r.status_code}",
                "ts": time.time(),
            }
        finally:
            fcntl.flock(ka_lock, fcntl.LOCK_UN)


class Gateway:
    """One authenticated connection to the personal VM gateway."""

    def __init__(self, cookies, vm_id=None, access_token=None, hatch_token=None):
        self.ws = None
        self._used_auth_cache = False
        initial_fp = _cookies_fingerprint(cookies)
        try:
            self._connect_with_options(
                cookies, vm_id=vm_id, access_token=access_token,
                hatch_token=hatch_token, use_cache=True)
        except Exception as exc:
            if not self._should_retry_uncached(exc, initial_fp=initial_fp):
                raise
            _clear_auth_cache()
            self.close()
            fresh_cookies = self._reload_disk_cookies_if_present(cookies)
            self._connect_with_options(
                fresh_cookies, vm_id=vm_id, access_token=access_token,
                hatch_token=hatch_token, use_cache=False)

    @staticmethod
    def _disk_cookies_snapshot():
        path = _cookies_file_path()
        if not path or not os.path.exists(path):
            return None, None
        try:
            raw_cookies = load_cookies(path)
            if raw_cookies and raw_cookies.strip():
                return raw_cookies, _cookies_fingerprint(raw_cookies)
        except Exception:  # noqa: BLE001
            pass
        return None, None

    @staticmethod
    def _reload_disk_cookies_if_present(fallback_cookies):
        disk_cookies, _ = Gateway._disk_cookies_snapshot()
        return disk_cookies if disk_cookies else fallback_cookies

    def _refresh_after_cookie_write(self, active_cookies, active_fp, disk_before_fp):
        disk_cookies, disk_after_fp = self._disk_cookies_snapshot()
        if disk_before_fp and disk_after_fp and disk_before_fp == active_fp and disk_after_fp != disk_before_fp:
            return disk_cookies, disk_after_fp
        return active_cookies, active_fp

    def _should_retry_uncached(self, exc, initial_fp=None):
        if self._used_auth_cache:
            if isinstance(exc, (AuthError, GatewayError)):
                return True
            msg = str(exc)
            if any(code in msg for code in ("401", "404", "502")):
                return True
        # Cross-process rotation race: if another process rotated cookies.txt on disk
        # after our process loaded cookies, reload from disk and retry once.
        if initial_fp and isinstance(exc, AuthError):
            _, disk_fp = self._disk_cookies_snapshot()
            if disk_fp and disk_fp != initial_fp:
                return True
        return False

    def _connect_with_options(self, cookies, vm_id=None, access_token=None, hatch_token=None, use_cache=True):
        self._used_auth_cache = False
        active_cookies = cookies
        active_fp = _cookies_fingerprint(active_cookies)
        cached = _read_auth_cache(active_fp) if (use_cache and _auth_cache_enabled()) else {}

        vm_ts = None
        token_ts = None

        if vm_id is None:
            if "vm_id" in cached:
                vm_id = cached["vm_id"]
                vm_ts = cached["vm_ts"]
                self._used_auth_cache = True
            else:
                _, disk_before_fp = self._disk_cookies_snapshot()
                vm_id = fetch_session_info(active_cookies)["vm_id"]
                vm_ts = time.time()
                active_cookies, active_fp = self._refresh_after_cookie_write(
                    active_cookies, active_fp, disk_before_fp)
                # Refresh cache view if disk cookies rotated during fetch_session_info
                if use_cache and _auth_cache_enabled():
                    cached = _read_auth_cache(active_fp)
        elif "vm_id" in cached and cached["vm_id"] == vm_id:
            vm_ts = cached["vm_ts"]
        else:
            vm_ts = time.time()

        self.vm_id = vm_id

        if access_token is None:
            if "access_token" in cached:
                access_token = cached["access_token"]
                token_ts = cached["token_ts"]
                self._used_auth_cache = True
            else:
                _, disk_before_fp = self._disk_cookies_snapshot()
                access_token = fetch_access_token(active_cookies)
                token_ts = time.time()
                active_cookies, active_fp = self._refresh_after_cookie_write(
                    active_cookies, active_fp, disk_before_fp)
        elif "access_token" in cached and cached["access_token"] == access_token:
            token_ts = cached["token_ts"]
        else:
            token_ts = time.time()

        if _auth_cache_enabled() and vm_id and access_token:
            _write_auth_cache(
                active_fp,
                vm_id=vm_id,
                vm_ts=vm_ts,
                access_token=access_token,
                token_ts=token_ts,
            )

        if hatch_token is None:
            _, disk_before_fp = self._disk_cookies_snapshot()
            hatch_token = fetch_hatch_token(active_cookies, access_token, vm_id)
            active_cookies, active_fp = self._refresh_after_cookie_write(
                active_cookies, active_fp, disk_before_fp)

        url = (f"wss://{GATEWAY_HOST}/v1/noise?vm_id={vm_id}"
               f"&auth_token={urllib.parse.quote(hatch_token, safe='')}")
        ws = WebSocket()
        # verify=True is required: curl_cffi's WebSocket.connect defaults to
        # verify=None, which disables TLS certificate verification entirely.
        ws.connect(url, impersonate="chrome", timeout=20, verify=True)
        self.ws = ws
        noise = NoiseConnection.from_name(b"Noise_XX_25519_AESGCM_SHA256")
        noise.set_as_initiator()
        noise.set_keypair_from_private_bytes(Keypair.STATIC, os.urandom(32))
        noise.start_handshake()
        self.ws.send_bytes(bytes(noise.write_message(b"")))
        m2, _ = self.ws.recv()
        noise.read_message(bytes(m2))
        self.ws.send_bytes(bytes(noise.write_message(b"")))
        assert noise.handshake_finished
        self.noise = noise
        self.stream = 1
        self._send_lock = threading.Lock()
        self._recv_lock = threading.Lock()

    # -- low-level framing -------------------------------------------------
    def _send_envelope(self, service_id, frame_bytes):
        outer = ServiceRequest(service=service_id, payload=frame_bytes)
        chunk_id = struct.unpack("<q", os.urandom(8))[0]
        fr = NoiseTransportFrame(chunk_id=chunk_id, chunk_index=0, total_chunks=1,
                                 payload=outer.SerializeToString())
        with self._send_lock:
            self.ws.send_bytes(bytes(self.noise.encrypt(fr.SerializeToString())))

    def _read_frame(self):
        # Serialized so two threads can never interleave ws.recv / Noise
        # decrypt (which corrupts the transport state -> BAD_DECRYPT).
        # Callers must still avoid *logical* races: only one thread should
        # be consuming frames at a time, or responses get misrouted.
        with self._recv_lock:
            data, _flags = self.ws.recv()
            pt = bytes(self.noise.decrypt(bytes(data)))
        ntf = NoiseTransportFrame()
        ntf.ParseFromString(pt)
        sr = ServiceResponse()
        sr.ParseFromString(ntf.payload)
        sf = ServiceFrame()
        sf.ParseFromString(sr.payload)
        return sf

    def _open(self, method, path_params=None, body=None, query=None):
        route = ROUTES[method]
        path = route["path"]
        for k, v in (path_params or {}).items():
            path = path.replace("{" + k + "}", urllib.parse.quote(str(v), safe=""))
        if query:
            qs = urllib.parse.urlencode({k: v for k, v in query.items() if v is not None})
            if qs:
                path = path + ("&" if "?" in path else "?") + qs
        raw = b"" if body is None else (body if isinstance(body, bytes) else json.dumps(body).encode())
        req = ApplicationRequest(verb=route["http"], path=path, body=raw, end_body=True)
        h = req.headers.add()
        h.key = "x-request-id"
        h.value = str(uuid.uuid4())
        if raw:
            h2 = req.headers.add()
            h2.key = "content-type"
            h2.value = "application/json"
        frame = ServiceFrame(stream_id=self.stream)
        frame.request.CopyFrom(req)
        sid = self.stream
        self.stream += 1
        self._send_envelope(SERVICE_IDS.get(route.get("service", "daemon"), 0),
                            frame.SerializeToString())
        return sid

    # -- unary request/response --------------------------------------------
    def request(self, method, path_params=None, body=None, query=None, timeout=30):
        route = ROUTES[method]
        if route["http"] == "GET" and body is not None and query is None:
            query, body = body, None
        sid = self._open(method, path_params, body, query)
        status, chunks, deadline = None, [], time.time() + timeout
        while time.time() < deadline:
            sf = self._read_frame()
            if sf.stream_id != sid:
                continue
            kind = sf.WhichOneof("kind")
            if kind == "response":
                status = sf.response.status
                if sf.response.body:
                    chunks.append(bytes(sf.response.body))
                if sf.response.end_body:
                    break
            elif kind == "body_chunk":
                chunks.append(bytes(sf.body_chunk.data))
                if sf.body_chunk.end_body:
                    break
            elif kind == "reset":
                raise GatewayError(-1, f"stream reset {sf.reset.code}: {sf.reset.reason}")
        if status is None:
            raise TimeoutError(f"no response for {method}")
        payload = b"".join(chunks)
        if status < 200 or status >= 300:
            raise GatewayError(status, payload[:500].decode("utf-8", "replace"))
        return payload

    def call_json(self, method, path_params=None, body=None, query=None, timeout=30):
        raw = self.request(method, path_params, body, query, timeout)
        try:
            d = json.loads(raw) if raw else {}
        except json.JSONDecodeError:
            raise GatewayError(-1, f"non-JSON response: {raw[:200]!r}")
        if isinstance(d, dict) and d.get("ok") is False:
            raise GatewayError(-1, f"api error: {d.get('error')}")
        return d.get("result", d) if isinstance(d, dict) else d

    # -- subscriptions (ndjson event streams) -------------------------------
    def subscribe_raw(self, method, path_params=None, body=None, query=None,
                      max_records=100, idle_timeout=10, overall_timeout=120):
        """Open a subscription; returns list of raw record bytes."""
        sid = self._open(method, path_params, body, query)
        buf, records = b"", []
        q: queue_mod.Queue = queue_mod.Queue()
        stop = False

        def reader():
            try:
                while not stop:
                    q.put(self._read_frame())
            except Exception as e:  # noqa: BLE001
                q.put(e)

        threading.Thread(target=reader, daemon=True).start()
        deadline = time.time() + overall_timeout
        idle = time.time() + idle_timeout
        try:
            while time.time() < deadline and len(records) < max_records:
                try:
                    sf = q.get(timeout=2)
                except queue_mod.Empty:
                    if time.time() > idle:
                        break
                    continue
                if isinstance(sf, Exception):
                    raise sf
                if sf.stream_id != sid:
                    continue
                idle = time.time() + idle_timeout
                kind = sf.WhichOneof("kind")
                if kind == "response":
                    if sf.response.body:
                        buf += bytes(sf.response.body)
                    if sf.response.end_body and not buf:
                        break
                elif kind == "body_chunk":
                    buf += bytes(sf.body_chunk.data)
                    if sf.body_chunk.end_body:
                        break
                elif kind == "reset":
                    break
                while b"\n" in buf:
                    line, buf = buf.split(b"\n", 1)
                    if line.strip():
                        records.append(line)
                        if len(records) >= max_records:
                            break
        finally:
            nonlocal_stop = True
            stop = nonlocal_stop
        if buf.strip():
            records.append(buf)
        return records

    def subscribe_json(self, *a, **kw):
        out = []
        for line in self.subscribe_raw(*a, **kw):
            try:
                out.append(json.loads(line))
            except json.JSONDecodeError:
                continue
        return out

    def close(self):
        try:
            self.ws.close()
        except Exception:  # noqa: BLE001
            pass
