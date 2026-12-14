#!/usr/bin/env python3
"""Stream a local file to the user Muse VM via muse-cli Gateway fs.write."""
import argparse
import base64
import contextlib
import hashlib
import json
import os
import posixpath
import re
import struct
import sys
import time
from pathlib import PurePosixPath

from curl_cffi import requests as rq
from muse_cli.cli import connect, load_config, load_cookies
from muse_cli.gateway import (
    AuthError,
    GatewayError,
    NoiseTransportFrame,
    ServiceRequest,
    _hatch_headers,
    fetch_access_token,
    fetch_session_info,
)

DEFAULT_CHUNK_BYTES = 524288
MAX_CHUNK_BYTES = 524288
MAX_NOISE_PART_BYTES = 56000
BACKOFF_DELAYS = (3, 6, 10, 15)
_TRANSIENT_RE = re.compile(
    r"\b(?:502|503|504)\b|Bad Gateway|Service Unavailable|Gateway Timeout|"
    r"ECONNRESET|ETIMEDOUT|WebSocket|unavailable|timed?\s*out",
    re.IGNORECASE,
)
_AUTH_RE = re.compile(r"\b401\b|AuthError|cookies expired|unauthorized", re.IGNORECASE)


def _is_auth_error(exc: Exception) -> bool:
    return isinstance(exc, AuthError) or bool(_AUTH_RE.search(str(exc)))


def _is_transient_error(exc: Exception) -> bool:
    if _is_auth_error(exc):
        return False
    if isinstance(exc, TimeoutError):
        return True
    if isinstance(exc, GatewayError) and exc.status in (-1, 502, 503, 504):
        return True
    return bool(_TRANSIENT_RE.search(str(exc)))


def _wake_vm_once(cfg: dict, timeout_s: float) -> None:
    cookies = load_cookies(cfg["cookies_file"])
    at = fetch_access_token(cookies)
    vm_id = cfg.get("vm_id") or fetch_session_info(cookies)["vm_id"]
    rq.post(
        "https://muse.ai/api/hatch/vm/wake",
        headers=_hatch_headers(cookies, at),
        json={"vm_id": vm_id, "retry_count": 0},
        impersonate="chrome",
        timeout=max(3.0, min(15.0, timeout_s)),
    )


def _send_chunked_envelope(gw, service_id: int, frame_bytes: bytes) -> None:
    """Split large ServiceRequest payloads across multiple NoiseTransportFrames (<=56KB each)."""
    outer = ServiceRequest(service=service_id, payload=frame_bytes).SerializeToString()
    if len(outer) <= MAX_NOISE_PART_BYTES:
        chunk_id = struct.unpack("<q", os.urandom(8))[0]
        fr = NoiseTransportFrame(chunk_id=chunk_id, chunk_index=0, total_chunks=1, payload=outer)
        with gw._send_lock:
            gw.ws.send_bytes(bytes(gw.noise.encrypt(fr.SerializeToString())))
        return
    parts = [outer[i:i + MAX_NOISE_PART_BYTES] for i in range(0, len(outer), MAX_NOISE_PART_BYTES)]
    chunk_id = struct.unpack("<q", os.urandom(8))[0]
    total = len(parts)
    with gw._send_lock:
        for idx, part in enumerate(parts):
            fr = NoiseTransportFrame(chunk_id=chunk_id, chunk_index=idx, total_chunks=total, payload=part)
            gw.ws.send_bytes(bytes(gw.noise.encrypt(fr.SerializeToString())))


def _connect_with_wake(cfg: dict, deadline: float):
    woke = False
    for attempt in range(len(BACKOFF_DELAYS) + 1):
        if time.monotonic() >= deadline:
            raise TimeoutError("muse-fs-push connect timed out")
        try:
            gw = connect(cfg)
            gw._send_envelope = lambda sid, fb, _gw=gw: _send_chunked_envelope(_gw, sid, fb)
            return gw
        except Exception as exc:
            if not _is_transient_error(exc) or attempt >= len(BACKOFF_DELAYS):
                raise
            if not woke:
                woke = True
                try:
                    _wake_vm_once(cfg, deadline - time.monotonic())
                except Exception:
                    pass
            delay = min(BACKOFF_DELAYS[attempt], max(0.0, deadline - time.monotonic()))
            if delay <= 0:
                raise TimeoutError("muse-fs-push connect timed out waiting for VM wake") from exc
            time.sleep(delay)
    raise RuntimeError("unreachable")


def _validate_remote_path(raw: str) -> str:
    if not raw or raw.startswith("/") or "\\" in raw:
        raise ValueError(f"invalid remote relative path: {raw!r}")
    parts = PurePosixPath(raw).parts
    if not parts or any(p in ("", ".", "..") for p in parts):
        raise ValueError(f"unsafe remote relative path: {raw!r}")
    norm = posixpath.normpath(raw)
    if norm.startswith("/") or norm in ("", ".") or norm.startswith("../"):
        raise ValueError(f"normalized remote path unsafe: {norm!r}")
    return norm


def _resolve_default_chunk_bytes() -> int:
    env_val = os.environ.get("MUSE_FS_PUSH_CHUNK_BYTES", "").strip()
    if not env_val:
        return DEFAULT_CHUNK_BYTES
    try:
        parsed = int(env_val)
        return parsed
    except ValueError:
        return -1


def main() -> int:
    ap = argparse.ArgumentParser(description="Chunked raw-byte fs.write uploader")
    ap.add_argument("--local", required=True)
    ap.add_argument("--remote", required=True)
    ap.add_argument("--chunk-bytes", type=int, default=None)
    ap.add_argument("--max-bytes", type=int, default=20971520)
    ap.add_argument("--timeout", type=float, default=60.0)
    args = ap.parse_args()

    chunk_bytes = args.chunk_bytes if args.chunk_bytes is not None else _resolve_default_chunk_bytes()
    if chunk_bytes <= 0 or chunk_bytes > MAX_CHUNK_BYTES or args.max_bytes <= 0 or args.timeout <= 0:
        print(f"invalid numeric arguments (chunk_bytes={chunk_bytes}, allowed 1..{MAX_CHUNK_BYTES})", file=sys.stderr)
        return 2

    try:
        remote_path = _validate_remote_path(args.remote)
    except ValueError as exc:
        print(str(exc), file=sys.stderr)
        return 2

    if not os.path.isfile(args.local):
        print(f"local file not found: {args.local}", file=sys.stderr)
        return 2

    file_size = os.path.getsize(args.local)
    if file_size <= 0 or file_size > args.max_bytes:
        print(f"file size {file_size} out of bounds (1..{args.max_bytes})", file=sys.stderr)
        return 2

    deadline = time.monotonic() + args.timeout
    hasher = hashlib.sha256()
    total = 0
    chunks = 0

    # Redirect any stray prints from muse_cli / dependencies to stderr so stdout stays clean JSON.
    with contextlib.redirect_stdout(sys.stderr):
        cfg = load_config()
        gw = _connect_with_wake(cfg, deadline)
        try:
            with open(args.local, "rb") as fh:
                while True:
                    buf = fh.read(chunk_bytes)
                    if not buf:
                        break
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise TimeoutError("muse-fs-push upload timed out")
                    is_first = (chunks == 0)
                    body = {
                        "path": remote_path,
                        "overwrite": is_first,
                        "append": not is_first,
                        "create_parent": is_first,
                        "data_base64": base64.b64encode(buf).decode("ascii"),
                    }
                    raw = gw.request("fs.write", body=body, timeout=max(5.0, remaining))
                    if raw:
                        resp = json.loads(raw)
                        if resp.get("ok") is False:
                            raise RuntimeError(f"fs.write failed: {resp}")
                    hasher.update(buf)
                    total += len(buf)
                    chunks += 1
        finally:
            gw.close()

    print(json.dumps({
        "ok": True,
        "bytes": total,
        "chunks": chunks,
        "chunk_bytes": chunk_bytes,
        "sha256": hasher.hexdigest(),
        "remote_path": remote_path,
    }), flush=True)
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        print(f"muse-fs-push error: {exc}", file=sys.stderr)
        raise SystemExit(1)
