"""
pcloud_mcp.py — ReChord <-> pCloud over the official pCloud MCP server.

Remote MCP (Streamable HTTP) + OAuth 2.1 with dynamic client registration:
  https://mcp.pcloud.com/mcp
  discovery: /.well-known/oauth-protected-resource/mcp
             /.well-known/oauth-authorization-server

Flow:
  1. register()  -> client_id (public client, no secret)
  2. authorize_url() -> user approves in their browser (their own pCloud login)
  3. exchange(code) -> access + refresh tokens, stored in .pcloud.json (0600)
  4. rpc()/call_tool() -> JSON-RPC with session handling, SSE parsing,
     401 -> refresh -> retry once.

Only stdlib (urllib) — same style as the rest of ReChord.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import secrets
import time
import urllib.parse
import urllib.request

from pcloud_crypto import (UndecryptableError as _UndecryptableError,
                             protect as _protect, unprotect as _unprotect)

MCP_URL = "https://mcp.pcloud.com/mcp"
RESOURCE_METADATA_URL = "https://mcp.pcloud.com/.well-known/oauth-protected-resource/mcp"
AUTH_METADATA_URL = "https://mcp.pcloud.com/.well-known/oauth-authorization-server"

PROTOCOL_VERSION = "2025-06-18"
CLIENT_NAME = "ReChord Studio"

TOKEN_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".pcloud.json")


class PcloudAuthError(RuntimeError):
    """No (valid) tokens — the user must (re)connect."""


def _http(method, url, body=None, headers=None, timeout=60):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    for k, v in (headers or {}).items():
        req.add_header(k, v)
    if data is not None and not req.has_header("Content-type"):
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, dict(r.headers), r.read()
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers), e.read()


def _pkce():
    verifier = base64.urlsafe_b64encode(secrets.token_bytes(32)).rstrip(b"=").decode()
    digest = hashlib.sha256(verifier.encode()).digest()
    challenge = base64.urlsafe_b64encode(digest).rstrip(b"=").decode()
    return verifier, challenge


class PcloudMCP:
    def __init__(self, redirect_uri, token_file=TOKEN_FILE):
        self.redirect_uri = redirect_uri
        self.token_file = token_file
        self._session_id = None
        self._metadata = None

    # ---------------------------- token store ----------------------------
    # _load_raw/_save_raw are the storage primitives (file here, Mongo in
    # the serverless subclass). _load/_save wrap them with AES-256-GCM
    # when PCLOUD_KEY is set (see pcloud_crypto.py).
    def _load_raw(self):
        try:
            with open(self.token_file, encoding="utf-8") as f:
                data = json.load(f)
            return data if isinstance(data, dict) else {}
        except (OSError, ValueError):
            return {}

    def _save_raw(self, data):
        tmp = self.token_file + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f)
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        os.replace(tmp, self.token_file)

    def _load(self):
        try:
            return _unprotect(self._load_raw())
        except (_UndecryptableError, ValueError) as exc:
            # Key missing/changed or tampered blob: act disconnected so the
            # user reconnects, instead of crashing every pCloud call.
            print(f"  [pcloud] stored tokens unreadable ({exc}) — reconnect required")
            return {}

    def _save(self, data):
        try:
            existing = self._load_raw()
        except Exception:
            existing = {}
        if isinstance(existing, dict) and existing.get("enc") == "v1":
            # Never blindly clobber an encrypted record we can't read back
            # (e.g. key removed from env): fail loudly instead of losing it.
            _unprotect(existing)
        self._save_raw(_protect(data))

    def status(self):
        tok = self._load()
        return {"connected": bool(tok.get("access_token")),
                "expires_at": tok.get("expires_at", 0)}

    def disconnect(self):
        try:
            os.unlink(self.token_file)
        except OSError:
            pass
        self._session_id = None

    def _store_tokens(self, data):
        tok = self._load()
        tok["access_token"] = data["access_token"]
        if data.get("refresh_token"):
            tok["refresh_token"] = data["refresh_token"]
        tok["expires_at"] = time.time() + int(data.get("expires_in", 3600)) - 60
        if data.get("scope") is not None:
            tok["scope"] = data["scope"]
        self._save(tok)

    # ------------------------------- OAuth -------------------------------
    def _auth_metadata(self):
        if self._metadata is None:
            st, _, body = _http("GET", AUTH_METADATA_URL, timeout=20)
            if st != 200:
                raise RuntimeError(f"OAuth discovery failed (HTTP {st})")
            self._metadata = json.loads(body.decode("utf-8"))
        return self._metadata

    def register(self):
        """Dynamic client registration. Returns saved client record."""
        md = self._auth_metadata()
        st, _, body = _http("POST", md["registration_endpoint"], {
            "client_name": CLIENT_NAME,
            "redirect_uris": [self.redirect_uri],
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"],
            "token_endpoint_auth_method": "none",
        }, timeout=30)
        if st not in (200, 201):
            raise RuntimeError(f"Client registration failed (HTTP {st}): {body[:200]!r}")
        reg = json.loads(body.decode("utf-8"))
        tok = self._load()
        tok["client_id"] = reg["client_id"]
        if reg.get("client_secret"):
            tok["client_secret"] = reg["client_secret"]
        self._save(tok)
        return reg

    def authorize_url(self, state):
        tok = self._load()
        client_id = tok.get("client_id") or self.register()["client_id"]
        verifier, challenge = _pkce()
        tok = self._load()
        tok["pending"] = {"state": state, "verifier": verifier}
        self._save(tok)
        md = self._auth_metadata()
        q = urllib.parse.urlencode({
            "response_type": "code",
            "client_id": client_id,
            "redirect_uri": self.redirect_uri,
            "state": state,
            "code_challenge": challenge,
            "code_challenge_method": "S256",
            "resource": MCP_URL,
        })
        return md["authorization_endpoint"] + "?" + q

    def exchange(self, code, state):
        tok = self._load()
        pending = tok.get("pending") or {}
        if not pending or pending.get("state") != state:
            raise RuntimeError("OAuth state mismatch — restart the connect flow.")
        md = self._auth_metadata()
        form = urllib.parse.urlencode({
            "grant_type": "authorization_code",
            "code": code,
            "redirect_uri": self.redirect_uri,
            "code_verifier": pending["verifier"],
            "client_id": tok["client_id"],
            **({"client_secret": tok["client_secret"]} if tok.get("client_secret") else {}),
        }).encode()
        req = urllib.request.Request(md["token_endpoint"], data=form, method="POST")
        req.add_header("Content-Type", "application/x-www-form-urlencoded")
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                data = json.loads(r.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            raise RuntimeError(f"Token exchange failed (HTTP {e.code}): {e.read()[:200]!r}")
        tok.pop("pending", None)
        self._save(tok)
        self._store_tokens(data)
        self._session_id = None
        return {"ok": True}

    def _refresh(self):
        tok = self._load()
        if not tok.get("refresh_token"):
            raise PcloudAuthError("Session expired — reconnect pCloud.")
        md = self._auth_metadata()
        form = urllib.parse.urlencode({
            "grant_type": "refresh_token",
            "refresh_token": tok["refresh_token"],
            "client_id": tok.get("client_id", ""),
            **({"client_secret": tok["client_secret"]} if tok.get("client_secret") else {}),
        }).encode()
        req = urllib.request.Request(md["token_endpoint"], data=form, method="POST")
        req.add_header("Content-Type", "application/x-www-form-urlencoded")
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                self._store_tokens(json.loads(r.read().decode("utf-8")))
        except urllib.error.HTTPError:
            self.disconnect()
            raise PcloudAuthError("Session expired — reconnect pCloud.")

    # ------------------------------- MCP ---------------------------------
    def _parse_response(self, headers, raw):
        ctype = ""
        for k, v in headers.items():
            if k.lower() == "content-type":
                ctype = v
                break
        text = raw.decode("utf-8", errors="replace")
        if "text/event-stream" in ctype:
            payload = None
            for line in text.splitlines():
                if line.startswith("data:"):
                    data = line[5:].strip()
                    if data and data != "[DONE]":
                        payload = data
            if payload is None:
                raise RuntimeError(f"Empty SSE response: {text[:200]!r}")
            return json.loads(payload)
        try:
            return json.loads(text)
        except ValueError:
            raise RuntimeError(f"Unexpected MCP response: {text[:200]!r}")

    def rpc(self, method, params=None, _retried=False):
        tok = self._load()
        if not tok.get("access_token"):
            raise PcloudAuthError("pCloud is not connected.")
        if tok.get("expires_at", 0) < time.time() + 30 and tok.get("refresh_token"):
            try:
                self._refresh()
                tok = self._load()
            except PcloudAuthError:
                raise
        msg = {"jsonrpc": "2.0", "id": secrets.token_hex(4), "method": method}
        if params is not None:
            msg["params"] = params
        headers = {"Accept": "application/json, text/event-stream",
                   "Authorization": "Bearer " + tok["access_token"]}
        if self._session_id:
            headers["mcp-session-id"] = self._session_id
        st, rh, raw = _http("POST", MCP_URL, msg, headers, timeout=120)
        if st == 401 and not _retried:
            self._refresh()
            return self.rpc(method, params, _retried=True)
        if st == 401:
            raise PcloudAuthError("pCloud rejected the session — reconnect.")
        if st not in (200, 202):
            raise RuntimeError(f"MCP {method} failed (HTTP {st}): {raw[:300]!r}")
        for k, v in rh.items():
            if k.lower() == "mcp-session-id" and v:
                self._session_id = v
                break
        out = self._parse_response(rh, raw)
        if isinstance(out, dict) and out.get("error"):
            raise RuntimeError(f"MCP {method}: {out['error']}")
        return out.get("result", out)

    def ensure_session(self):
        global PROTOCOL_VERSION
        if self._session_id:
            return
        try:
            self.rpc("initialize", {
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": {"name": CLIENT_NAME, "version": "1.0"},
            })
        except RuntimeError as e:
            # Older server build: fall back to its declared version.
            import re
            m = re.search(r"(20\d\d-\d\d-\d\d)", str(e))
            if not m:
                raise
            PROTOCOL_VERSION = m.group(1)
            self.rpc("initialize", {
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": {"name": CLIENT_NAME, "version": "1.0"},
            })
        try:
            self.rpc("notifications/initialized", {})
        except RuntimeError:
            pass

    def tools(self):
        self.ensure_session()
        res = self.rpc("tools/list", {})
        return res.get("tools", []) if isinstance(res, dict) else []

    def call_tool(self, name, arguments=None):
        self.ensure_session()
        res = self.rpc("tools/call", {"name": name, "arguments": arguments or {}})
        if isinstance(res, dict) and res.get("isError"):
            detail = res.get("content", res)
            raise RuntimeError(f"pCloud tool {name}: {detail!r}"[:500])
        return res
