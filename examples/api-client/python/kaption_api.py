#!/usr/bin/env python3
"""Kaption API example client (Python 3.10+, needs the `cryptography` package; everything else is the standard library).

Spec: Kaption-AI monorepo features/mcp/api-mode.feature.yaml (api-mode.DOCS.2-4). Docs: docs/api-mode.md.

    python3 kaption_api.py init --name "Newsletter panel" --scopes read
    python3 kaption_api.py token --name "Newsletter panel"
    python3 kaption_api.py tools --name "Newsletter panel"
    python3 kaption_api.py call --name "Newsletter panel" list_communities '{"limit": 5}'

Add --base-url http://127.0.0.1:7866 to use the Kaption MCP hub on this computer instead of the cloud.

Safety (api-mode.DOCS.3): the private key lives only in ~/.kaption-api/<name>.jwk (mode 0600). This program never prints
the private key or an access token, makes a fresh DPoP key in memory for every run (api-mode.DPOP.6), and mints a new
token each run instead of storing one.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import re
import secrets
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature

DEFAULT_BASE_URL = "https://mcp.kaptionai.com"
KEY_DIR = Path.home() / ".kaption-api"
JWT_BEARER = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer"


# ─── Building blocks ─────────────────────────────────────────────────

def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def b64url_decode(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def endpoints(base_url: str = DEFAULT_BASE_URL) -> dict:
    """The relay (default) and the local hub name their endpoints differently; everything else is the same."""
    base = base_url.rstrip("/")
    host = urllib.parse.urlsplit(base).hostname
    prefix = "" if host in ("127.0.0.1", "localhost") else "/api/v1"
    return {
        "token": f"{base}{prefix}/oauth/token",
        "tools": f"{base}{prefix}/tools",
        "tool": lambda name: f"{base}{prefix}/tools/{urllib.parse.quote(name)}",
        "app_requests": f"{base}{prefix}/app-requests",
    }


def _int_b64(n: int) -> str:
    return b64url(n.to_bytes(32, "big"))


def public_jwk(key: ec.EllipticCurvePrivateKey) -> dict:
    numbers = key.public_key().public_numbers()
    return {"kty": "EC", "crv": "P-256", "x": _int_b64(numbers.x), "y": _int_b64(numbers.y)}


def private_jwk(key: ec.EllipticCurvePrivateKey) -> dict:
    return {**public_jwk(key), "d": _int_b64(key.private_numbers().private_value), "alg": "ES256"}


def key_from_jwk(jwk: dict) -> ec.EllipticCurvePrivateKey:
    if jwk.get("kty") != "EC" or jwk.get("crv") != "P-256":
        raise ValueError("this example handles ES256 (P-256) keys")
    return ec.derive_private_key(int.from_bytes(b64url_decode(jwk["d"]), "big"), ec.SECP256R1())


def sign_jwt(header: dict, payload: dict, key: ec.EllipticCurvePrivateKey) -> str:
    """ES256 compact JWS: the signature is r||s (32 bytes each), not DER."""
    signing_input = f"{b64url(json.dumps(header, separators=(',', ':')).encode())}.{b64url(json.dumps(payload, separators=(',', ':')).encode())}"
    r, s = decode_dss_signature(key.sign(signing_input.encode(), ec.ECDSA(hashes.SHA256())))
    return f"{signing_input}.{b64url(r.to_bytes(32, 'big') + s.to_bytes(32, 'big'))}"


def make_client_assertion(private_key: ec.EllipticCurvePrivateKey, client_id: str, token_url: str, now: int | None = None) -> str:
    """api-mode.TOKEN.2 — a private_key_jwt client assertion (RFC 7523), valid 60 seconds."""
    now = int(time.time()) if now is None else now
    payload = {"iss": client_id, "sub": client_id, "aud": token_url, "iat": now, "exp": now + 60, "jti": b64url(secrets.token_bytes(16))}
    return sign_jwt({"alg": "ES256", "typ": "JWT"}, payload, private_key)


def make_dpop_key() -> ec.EllipticCurvePrivateKey:
    """api-mode.DPOP.6 — a fresh DPoP key for this run, in memory only."""
    return ec.generate_private_key(ec.SECP256R1())


def make_dpop_proof(dpop_key: ec.EllipticCurvePrivateKey, method: str, url: str, access_token: str | None = None,
                    nonce: str | None = None, now: int | None = None) -> str:
    """api-mode.DPOP.1 — a DPoP proof (RFC 9449) for one request; with an access token it carries ath."""
    parts = urllib.parse.urlsplit(url)
    payload = {
        "htm": method.upper(),
        "htu": f"{parts.scheme}://{parts.netloc}{parts.path}",
        "iat": int(time.time()) if now is None else now,
        "jti": b64url(secrets.token_bytes(16)),
    }
    if access_token:
        payload["ath"] = b64url(hashlib.sha256(access_token.encode()).digest())
    if nonce:
        payload["nonce"] = nonce
    return sign_jwt({"typ": "dpop+jwt", "alg": "ES256", "jwk": public_jwk(dpop_key)}, payload, dpop_key)


def _send(method: str, url: str, headers: dict, body: bytes | None) -> tuple[int, dict, dict]:
    req = urllib.request.Request(url, data=body, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=60) as res:
            return res.status, dict(res.headers), json.loads(res.read() or b"null")
    except urllib.error.HTTPError as err:
        raw = err.read()
        try:
            parsed = json.loads(raw or b"null")
        except ValueError:
            parsed = {"detail": raw.decode(errors="replace")[:200]}
        return err.code, dict(err.headers), parsed


def _with_dpop(dpop_key, method: str, url: str, headers: dict, body: bytes | None, access_token: str | None = None):
    """Sends with a DPoP proof, retrying once when the server asks for its nonce (api-mode.DPOP.5)."""
    nonce = None
    for attempt in range(2):
        proof = make_dpop_proof(dpop_key, method, url, access_token, nonce)
        status, res_headers, parsed = _send(method, url, {**headers, "DPoP": proof}, body)
        asked = res_headers.get("DPoP-Nonce") or res_headers.get("dpop-nonce")
        code = (parsed or {}).get("error") or (parsed or {}).get("code") if isinstance(parsed, dict) else None
        if attempt == 0 and asked and status in (400, 401) and code == "use_dpop_nonce":
            nonce = asked
            continue
        return status, parsed
    raise RuntimeError("unreachable")


def mint_token(base_url: str, client_id: str, private_key, dpop_key, scope: str | None = None) -> dict:
    """api-mode.TOKEN.1-8 — a DPoP-bound access token: {access_token, expires_in, scope}. Keep it in memory."""
    token_url = endpoints(base_url)["token"]
    form = {
        "grant_type": "client_credentials",
        "client_id": client_id,
        "client_assertion_type": JWT_BEARER,
        "client_assertion": make_client_assertion(private_key, client_id, token_url),
    }
    if scope:
        form["scope"] = scope
    status, body = _with_dpop(dpop_key, "POST", token_url, {"Content-Type": "application/x-www-form-urlencoded"},
                              urllib.parse.urlencode(form).encode())
    if status != 200:
        raise RuntimeError(f"token request refused ({status} {body.get('error', '')}): {body.get('error_description', '')}")
    return body


def call_tool(base_url: str, access_token: str, dpop_key, tool: str, args: dict | None = None) -> tuple[int, dict]:
    """api-mode.CALL.1 — one tool call. A 401 means: mint a new token, never retry the old one (api-mode.DOCS.3)."""
    return _with_dpop(dpop_key, "POST", endpoints(base_url)["tool"](tool),
                      {"Authorization": f"DPoP {access_token}", "Content-Type": "application/json"},
                      json.dumps(args or {}).encode(), access_token)


def list_tools(base_url: str, access_token: str, dpop_key) -> tuple[int, dict]:
    return _with_dpop(dpop_key, "GET", endpoints(base_url)["tools"], {"Authorization": f"DPoP {access_token}"}, None, access_token)


# ─── Files (the private key never leaves ~/.kaption-api) ─────────────

def _slug(name: str) -> str:
    return (re.sub(r"[^a-z0-9]+", "-", name.strip().lower()).strip("-")[:60]) or "app"


def key_path(name: str) -> Path:
    return KEY_DIR / f"{_slug(name)}.jwk"


def app_path(name: str) -> Path:
    return KEY_DIR / f"{_slug(name)}.json"


def _write_private(path: Path, text: str) -> None:
    KEY_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(text)
    os.chmod(path, 0o600)


def _write_app(name: str, data: dict) -> None:
    path = app_path(name)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(data, f, indent=2)


def load_app(name: str) -> dict:
    private_key = key_from_jwk(json.loads(key_path(name).read_text()))
    app = json.loads(app_path(name).read_text())
    if not app.get("client_id"):
        raise RuntimeError(f'"{name}" is not approved yet: run init again or wait for approval.')
    return {**app, "private_key": private_key}


# ─── Commands ────────────────────────────────────────────────────────

def init(args) -> None:
    base_url = args.base_url or DEFAULT_BASE_URL
    key = ec.generate_private_key(ec.SECP256R1())
    _write_private(key_path(args.name), json.dumps(private_jwk(key)))
    request = {"name": args.name, "scopes": args.scopes.split(","), "public_key": public_jwk(key)}
    for field in ("lifetime", "session", "where"):
        if getattr(args, field):
            request[field] = getattr(args, field)
    status, _, asked = _send("POST", endpoints(base_url)["app_requests"], {"Content-Type": "application/json"}, json.dumps(request).encode())
    if status != 201:
        raise RuntimeError(f"app request refused ({status} {asked.get('code', '')}): {asked.get('detail', '')}")
    _write_app(args.name, {"name": args.name, "base_url": base_url, "request_id": asked["request_id"], "client_id": None})
    print(f"Private key saved to {key_path(args.name)} (only you can read it).")
    print(f"Open this link in the browser where you use WhatsApp with Kaption, and approve:\n  {asked['approve_url']}")
    print(f"Check that Kaption shows this match code: {asked['match_code']}")
    print("Waiting for approval (15 minutes at most)...")
    until = time.time() + asked["expires_in"]
    while time.time() < until:
        time.sleep(asked.get("interval", 5))
        status, _, state = _send("GET", f"{endpoints(base_url)['app_requests']}/{asked['request_id']}", {}, None)
        if state and state.get("status") == "approved":
            _write_app(args.name, {"name": args.name, "base_url": base_url, "client_id": state["client_id"]})
            print(f"Approved. client_id {state['client_id']} saved to {app_path(args.name)}.")
            return
        if status == 404 or (state and state.get("status") in ("denied", "expired")):
            raise RuntimeError(f"The request was {(state or {}).get('status', 'not found')}. Nothing was created.")
    raise RuntimeError("The request expired before it was approved.")


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="Kaption API example client")
    parser.add_argument("command", choices=["init", "token", "tools", "call"])
    parser.add_argument("rest", nargs="*")
    parser.add_argument("--name", required=True)
    parser.add_argument("--base-url")
    parser.add_argument("--scopes", default="read")
    parser.add_argument("--scope")
    parser.add_argument("--lifetime")
    parser.add_argument("--session")
    parser.add_argument("--where")
    args = parser.parse_args(argv)
    if args.command == "init":
        init(args)
        return 0
    app = load_app(args.name)
    base_url = args.base_url or app.get("base_url") or DEFAULT_BASE_URL
    dpop_key = make_dpop_key()
    minted = mint_token(base_url, app["client_id"], app["private_key"], dpop_key, args.scope)
    if args.command == "token":
        # Never print the token itself (api-mode.DOCS.3).
        print(json.dumps({"ok": True, "expires_in": minted["expires_in"], "scope": minted.get("scope")}))
        return 0
    if args.command == "tools":
        status, body = list_tools(base_url, minted["access_token"], dpop_key)
        print(json.dumps([{"name": t["name"], "scope": t["scope"]} for t in body["tools"]] if status == 200 else body, indent=2))
        return 0
    if not args.rest:
        raise SystemExit("call needs a tool name")
    tool, payload = args.rest[0], json.loads(args.rest[1] if len(args.rest) > 1 else "{}")
    status, body = call_tool(base_url, minted["access_token"], dpop_key, tool, payload)
    print(json.dumps(body, indent=2))
    return 1 if status >= 400 else 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except (RuntimeError, OSError, ValueError) as error:
        print(f"Error: {error}", file=sys.stderr)
        sys.exit(1)
