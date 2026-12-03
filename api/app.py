"""
api/app.py — ReChord's entire Python API as ONE ASGI app (Vercel runtime).

The new Vercel Python runtime loads a single `app`/`application` object and
routes every request to it, so storage + auth + pCloud + PDF live here and
vercel.json rewrites map each /api/* URL to this function with ?op=...:

  storage:  songs / song / projects / project / attach-upload / attach-page
  auth:     auth-login / auth-logout / auth-me / auth-password
  admin:    admin-users / admin-create / admin-reset / admin-role / admin-delete
  pcloud:   status / connect / callback / disconnect / tools / call /
            search / fetch            (per-user OAuth tokens in Mongo)
  pdf:      pdf                       (positioned text lines from a PDF)

Needs MONGO_URL/MONGODB_URI (Vercel MongoDB integration provides
MONGODB_URI). Without it every call answers 501 and the web client falls
back to browser-local storage.

Auth is a Bearer token (`Authorization: Bearer …`) with an HttpOnly
`rechord_token` cookie fallback. Passwords are PBKDF2-HMAC-SHA256 hashes;
pCloud tokens are AES-256-GCM sealed with PCLOUD_KEY (see _protect).
First request seeds admin/admin123 + user/user123 — change after deploy.
"""
import base64
import hashlib
import json
import os
import re
import secrets
import time
import urllib.parse
import urllib.request

DB_NAME = os.environ.get("RECHORD_DB", "RECHORD_DB")
SESSION_DAYS = int(os.environ.get("RECHORD_SESSION_DAYS", "7"))

_client = None

_USERNAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_\.\-]{1,31}$")
_HASH_ITERS = 200_000
DEFAULTS = (("admin", "admin123", "admin"), ("user", "user123", "user"))

_TITLE_RE = re.compile(r"\{title:\s*(.*?)\}", re.S)
_KEY_RE = re.compile(r"\{key:\s*(.*?)\}", re.S)

_SHEET_EXTS = {".pdf", ".txt", ".cho", ".chopro", ".pro", ".crd",
               ".md", ".text", ".doc", ".docx"}

MCP_URL = "https://mcp.pcloud.com/mcp"
MCP_RES_META = "https://mcp.pcloud.com/.well-known/oauth-protected-resource/mcp"
MCP_AUTH_META = "https://mcp.pcloud.com/.well-known/oauth-authorization-server"
MCP_PROTO = "2025-06-18"
CLIENT_NAME = "ReChord Studio"


# ------------------------------------------------------------------ db ---

def _db():
    global _client
    url = os.environ.get("MONGO_URL", os.environ.get("MONGODB_URI", ""))
    if not url:
        raise RuntimeError("storage not configured (set MONGO_URL)")
    if _client is None:
        from pymongo import MongoClient
        _client = MongoClient(url, serverSelectionTimeoutMS=8000)
        _client.admin.command("ping")
        db = _client[DB_NAME]
        for coll, spec in (("songs", [("owner", 1), ("name", 1)]),
                           ("projects", [("owner", 1), ("name", 1)]),
                           ("attachments", [("owner", 1), ("project", 1), ("file", 1)])
                           ):
            try:
                db[coll].create_index(spec, unique=True)
            except Exception:
                pass
        for coll in ("songs", "projects"):
            try:
                db[coll].drop_index("name_1")
            except Exception:
                pass
        try:
            db.attachments.drop_index("project_1_file_1")
        except Exception:
            pass
        try:
            db.users.create_index("username", unique=True)
        except Exception:
            pass
        try:
            db.sessions.create_index("token", unique=True)
        except Exception:
            pass
        try:
            db.pcloud_tokens.create_index("username", unique=True)
        except Exception:
            pass
        _ensure_seed(db)
    return _client[DB_NAME]


def _ensure_seed(db):
    try:
        if db.users.estimated_document_count() > 0:
            return
    except Exception:
        return
    for username, password, role in DEFAULTS:
        try:
            db.users.insert_one({"username": username,
                                 "password": _hash(password),
                                 "role": role, "created": time.time()})
        except Exception:
            pass
    for coll in ("songs", "projects", "attachments"):
        try:
            db[coll].update_many({"owner": {"$exists": False}},
                                 {"$set": {"owner": "admin"}})
        except Exception:
            pass


# ------------------------------------------------------------------ crypto ---

class UndecryptableError(RuntimeError):
    pass


def _key_bytes():
    raw = os.environ.get("PCLOUD_KEY", "").strip()
    if not raw:
        return None
    # Tolerate copy-paste artifacts: surrounding quotes and/or a KEY=...
    # prefix, in any order (quotes may wrap the whole KEY=... assignment).
    for _ in range(2):
        raw = raw.strip().strip("\"'")
        raw = re.sub(r"^(PCLOUD_KEY\s*=\s*)", "", raw,
                     flags=re.IGNORECASE).strip()
    if not raw:
        return None
    try:
        key = base64.b64decode(raw, validate=True)
    except Exception:
        raise ValueError("PCLOUD_KEY must be base64")
    if len(key) != 32:
        raise ValueError("PCLOUD_KEY must decode to 32 bytes (256-bit)")
    return key


def _aesgcm():
    try:
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
        return AESGCM
    except ImportError:
        return None


def _protect(data: dict) -> dict:
    key = _key_bytes()
    if key is None:
        return dict(data)
    AESGCM = _aesgcm()
    if AESGCM is None:
        raise RuntimeError("PCLOUD_KEY is set but 'cryptography' is not installed")
    nonce = secrets.token_bytes(12)
    ct = AESGCM(key).encrypt(nonce,
                             json.dumps(data, ensure_ascii=False).encode("utf-8"),
                             None)
    return {"enc": "v1", "blob": base64.b64encode(nonce + ct).decode()}


def _unprotect(data):
    if not isinstance(data, dict) or data.get("enc") != "v1":
        return data if isinstance(data, dict) else {}
    key = _key_bytes()
    if key is None:
        raise UndecryptableError("tokens are encrypted but PCLOUD_KEY is not set")
    AESGCM = _aesgcm()
    if AESGCM is None:
        raise UndecryptableError("tokens are encrypted but 'cryptography' is not installed")
    try:
        raw = base64.b64decode(data["blob"])
        nonce, ct = raw[:12], raw[12:]
        out = json.loads(AESGCM(key).decrypt(nonce, ct, None).decode("utf-8"))
    except UndecryptableError:
        raise
    except Exception as exc:
        raise UndecryptableError(f"cannot decrypt tokens ({exc})") from exc
    return out if isinstance(out, dict) else {}


# ------------------------------------------------------------------ auth ---

def _hash(password: str, salt_hex=None) -> str:
    salt_hex = salt_hex or secrets.token_hex(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"),
                             bytes.fromhex(salt_hex), _HASH_ITERS)
    return f"pbkdf2${_HASH_ITERS}${salt_hex}${dk.hex()}"


def _check(password: str, stored: str) -> bool:
    try:
        _, iters, salt_hex, hexed = stored.split("$")
        dk = hashlib.pbkdf2_hmac("sha256", (password or "").encode("utf-8"),
                                 bytes.fromhex(salt_hex), int(iters))
        return secrets.compare_digest(dk.hex(), hexed)
    except (ValueError, TypeError):
        return False


def _public(user: dict) -> dict:
    return {"username": user["username"], "role": user.get("role", "user"),
            "created": user.get("created", 0)}


def _check_username(name) -> str:
    name = (name or "").strip()
    if not _USERNAME_RE.match(name):
        raise ValueError("username must be 2-32 chars: letters, digits, _ . -")
    return name


def _check_password(pw):
    if not isinstance(pw, str) or len(pw) < 6:
        raise ValueError("password must be at least 6 characters")
    if len(pw) > 200:
        raise ValueError("password too long")


def _check_role(role) -> str:
    role = (role or "user").strip().lower()
    if role not in ("admin", "user"):
        raise ValueError("role must be 'admin' or 'user'")
    return role


def _bearer(headers: dict) -> str:
    auth = headers.get("authorization", "") or ""
    if auth.lower().startswith("bearer "):
        return auth[7:].strip()
    for part in (headers.get("cookie", "") or "").split(";"):
        k, _, v = part.strip().partition("=")
        if k.strip() == "rechord_token" and v.strip():
            return v.strip()
    return ""


def _session_user(db, token):
    if not token:
        return None
    try:
        s = db.sessions.find_one({"token": token}, {"_id": 0})
    except Exception:
        return None
    if not s or s.get("expires", 0) <= time.time():
        if s:
            try:
                db.sessions.delete_one({"token": token})
            except Exception:
                pass
        return None
    try:
        u = db.users.find_one({"username": s["username"]}, {"_id": 0})
    except Exception:
        return None
    return _public(u) if u else None


def _safe(name: str) -> str:
    return (re.sub(r"[^A-Za-z0-9 _\-'.()&]", "", name or "")
            .strip().strip(".")[:120] or "Untitled")


def _meta(text: str, name: str) -> dict:
    t = _TITLE_RE.search(text or "")
    k = _KEY_RE.search(text or "")
    return {"name": name,
            "title": t.group(1).strip() if t else name,
            "key": k.group(1).strip() if k else ""}


# ------------------------------------------------------- pcloud client ---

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
    return verifier, base64.urlsafe_b64encode(digest).rstrip(b"=").decode()


class PcloudAuthError(RuntimeError):
    pass


class _Pcloud:
    """pCloud MCP client with per-user Mongo token storage (encrypted at rest)."""

    def __init__(self, redirect_uri, db, username):
        self.redirect_uri = redirect_uri
        self.db = db
        self.username = username
        self._session_id = None
        self._metadata = None

    # tokens
    def _load_raw(self):
        try:
            d = self.db.pcloud_tokens.find_one({"username": self.username},
                                               {"_id": 0, "data": 1})
        except Exception:
            return {}
        return dict(d.get("data") or {}) if d else {}

    def _save_raw(self, data):
        self.db.pcloud_tokens.replace_one(
            {"username": self.username},
            {"username": self.username, "data": data, "updated": time.time()},
            upsert=True)

    def _load(self):
        try:
            return _unprotect(self._load_raw())
        except (UndecryptableError, ValueError) as exc:
            # Missing/changed/invalid key or tampered blob: act disconnected
            # so the user reconnects, instead of crashing every pCloud call.
            print(f"  [pcloud] stored tokens unreadable ({exc}) — reconnect required")
            return {}

    def _save(self, data):
        try:
            existing = self._load_raw()
        except Exception:
            existing = {}
        if isinstance(existing, dict) and existing.get("enc") == "v1":
            _unprotect(existing)  # fail loudly rather than clobber blindly
        self._save_raw(_protect(data))

    def status(self):
        tok = self._load()
        return {"connected": bool(tok.get("access_token")),
                "expires_at": tok.get("expires_at", 0)}

    def disconnect(self):
        try:
            self.db.pcloud_tokens.delete_one({"username": self.username})
        except Exception:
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

    # OAuth
    def _auth_metadata(self):
        if self._metadata is None:
            st, _, body = _http("GET", MCP_AUTH_META, timeout=20)
            if st != 200:
                raise RuntimeError(f"OAuth discovery failed (HTTP {st})")
            self._metadata = json.loads(body.decode("utf-8"))
        return self._metadata

    def _register(self):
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
        client_id = tok.get("client_id") or self._register()["client_id"]
        verifier, challenge = _pkce()
        tok = self._load()
        tok["pending"] = {"state": state, "verifier": verifier}
        self._save(tok)
        md = self._auth_metadata()
        q = urllib.parse.urlencode({
            "response_type": "code", "client_id": client_id,
            "redirect_uri": self.redirect_uri, "state": state,
            "code_challenge": challenge, "code_challenge_method": "S256",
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
            "grant_type": "authorization_code", "code": code,
            "redirect_uri": self.redirect_uri,
            "code_verifier": pending["verifier"], "client_id": tok["client_id"],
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
            "grant_type": "refresh_token", "refresh_token": tok["refresh_token"],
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

    # MCP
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
        st, rh, raw = _http("POST", MCP_URL, msg, headers, timeout=60)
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
        if self._session_id:
            return
        self.rpc("initialize", {
            "protocolVersion": MCP_PROTO, "capabilities": {},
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
            raise RuntimeError(f"pCloud tool {name}: {res.get('content', res)!r}"[:500])
        return res


def _mc(db, username, redirect_uri):
    mc = _Pcloud(redirect_uri, db, username)
    try:
        data = mc._load()
        if (data.get("client_id") and data.get("redirect_uri") and
                data["redirect_uri"] != redirect_uri):
            data.pop("client_id", None)
            data.pop("client_secret", None)
            mc._save(data)
    except Exception:
        pass
    return mc


def _pcloud_texts(res):
    out = []
    content = res.get("content", []) if isinstance(res, dict) else []
    for block in content:
        if not isinstance(block, dict):
            continue
        if block.get("type") == "text" and block.get("text"):
            out.append(block["text"])
        elif block.get("type") == "resource" and isinstance(block.get("resource"), dict):
            r = block["resource"]
            if r.get("text"):
                out.append(r["text"])
            elif r.get("blob"):
                out.append("BLOB:" + r["blob"][:0])
    if not out and isinstance(res, dict):
        out.append(json.dumps(res, ensure_ascii=False))
    return out


def _pcloud_entries(res):
    found = []
    for text in _pcloud_texts(res):
        try:
            data = json.loads(text)
        except (ValueError, TypeError):
            continue
        stack = [data]
        while stack:
            cur = stack.pop()
            if isinstance(cur, dict):
                name = cur.get("name") or cur.get("filename") or cur.get("title")
                if isinstance(name, str) and name:
                    found.append(cur)
                    continue
                stack.extend(cur.values())
            elif isinstance(cur, list):
                stack.extend(cur)
    entries = []
    for e in found:
        name = e.get("name") or e.get("filename") or e.get("title") or ""
        ext = "." + name.rsplit(".", 1)[-1].lower() if "." in name else ""
        if ext not in _SHEET_EXTS:
            continue
        entries.append({
            "name": name,
            "path": e.get("path") or e.get("fullpath") or "",
            "fileid": e.get("fileid") or e.get("fileId") or e.get("id") or "",
            "size": e.get("size") or 0,
            "modified": e.get("modified") or e.get("mtime") or "",
            "raw": {k: e[k] for k in list(e)[:12]},
        })
    return entries


# -------------------------------------------------------------- pdf ---

def _pdf_pages(doc):
    pages = []
    for page in doc:
        lines = []
        raw = page.get_text("rawdict")
        for block in raw["blocks"]:
            for line in block.get("lines", []):
                text_chars, xs, sizes, fonts = [], [], [], {}
                bold_w, tot_w, sup = 0.0, 0.0, False
                for span in line["spans"]:
                    bold = bool(span["flags"] & 16) or "bold" in span["font"].lower()
                    for ch in span["chars"]:
                        c = ch["c"]
                        if c == "\0":
                            continue
                        text_chars.append(c)
                        xs.append(round(ch["origin"][0], 2))
                        w = 1.0 if c.strip() else 0.15
                        tot_w += w
                        if bold:
                            bold_w += w
                        sizes.append(span["size"])
                        if c.strip():
                            fonts[span["font"]] = fonts.get(span["font"], 0) + 1
                        if span["flags"] & 1 and c.strip():
                            sup = True
                biggest = max(sizes) if sizes else 0
                body = {s["font"]: 0 for s in line["spans"] if abs(s["size"] - biggest) < 0.2}
                for s in line["spans"]:
                    if abs(s["size"] - biggest) < 0.2:
                        body[s["font"]] += len("".join(c["c"] for c in s["chars"]).strip())
                text = "".join(text_chars)
                if not text.strip():
                    continue
                lines.append({
                    "text": text, "xs": xs,
                    "x0": round(line["bbox"][0], 2), "x1": round(line["bbox"][2], 2),
                    "y": round(line["bbox"][1], 2), "y1": round(line["bbox"][3], 2),
                    "size": round(biggest, 2),
                    "font": max(body, key=body.get) if body else "",
                    "superscript": sup,
                    "bold": (bold_w / tot_w) > 0.5 if tot_w else False,
                })
        lines.sort(key=lambda l: (round(l["y"], 1), l["x0"]))
        pages.append({"width": page.rect.width, "height": page.rect.height, "lines": lines})
    return pages


# -------------------------------------------------------------- static ---

_STATIC_MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".woff2": "font/woff2",
    ".png": "image/png",
    ".ico": "image/x-icon",
}


def _web_roots():
    here = os.path.dirname(os.path.abspath(__file__))
    return [os.path.normpath(os.path.join(here, "..", "chordsheet", "web")),
            os.path.normpath(os.path.join(os.getcwd(), "chordsheet", "web")),
            os.path.normpath(os.path.join(os.getcwd(), "web"))]


def _serve_static(path, method):
    """Serve the frontend from the bundled chordsheet/web copy.

    The single-app runtime routes every path (including / and
    /index.html) to this function, so static files must be served here
    as well as from the CDN. Returns None when no file matches."""
    rel = (path or "/").split("?", 1)[0]
    if rel in ("", "/"):
        rel = "/index.html"
    # URL-space normalization (NOT os.path.normpath: on Windows that turns
    # "/" into backslashes, which breaks joins and traversal checks).
    segs = [s for s in rel.split("/") if s not in ("", ".")]
    if not segs or any(s == ".." for s in segs):
        return None
    for root in _web_roots():
        target = os.path.join(root, *segs)
        try:
            if not os.path.isfile(target):
                continue
            if os.path.commonpath([os.path.abspath(target),
                                    os.path.abspath(root)]) != os.path.abspath(root):
                continue
            with open(target, "rb") as f:
                data = f.read()
        except OSError:
            continue
        ext = os.path.splitext(target)[1].lower()
        ctype = _STATIC_MIME.get(ext, "application/octet-stream")
        cc = "no-store" if ext == ".html" else "public, max-age=3600"
        body = b"" if method == "HEAD" else data
        return 200, {"Content-Type": ctype, "Content-Length": str(len(data)),
                     "Cache-Control": cc}, body
    return None


# -------------------------------------------------------------- routing ---

# Path routing (primary). Accepts BOTH the rewritten form (/api/app.py/…)
# and the original pretty form (/api/songs, /api/auth/login, …) because
# depending on runtime behavior either may arrive in scope["path"].
# A literal ?op= query still wins when present (direct calls).
_EXACT_OPS = {
    "": "index",
    "songs": "songs",
    "projects": "projects",
    "pdf": "pdf",
    "attach": "attach-upload",  # ?project= rides in the original query
    "auth/login": "auth-login",
    "auth/logout": "auth-logout",
    "auth/me": "auth-me",
    "auth/password": "auth-password",
    "admin/users": "admin-users",
    "admin/reset-password": "admin-reset",
    "admin/set-role": "admin-role",
    "attach-upload": "attach-upload",
    "pcloud/status": "status",
    "pcloud/connect": "connect",
    "pcloud/callback": "callback",
    "pcloud/disconnect": "disconnect",
    "pcloud/tools": "tools",
    "pcloud/call": "call",
    "pcloud/search": "search",
    "pcloud/fetch": "fetch",
}


_PREFIX_OPS = [
    # (prefix after /api[/app.py]/, op, param keys for the segments)
    ("song/", "song", ["name"]),
    ("project/", "project", ["name"]),
    ("admin/users/", "admin-delete", ["name"]),
    ("attach-page/", "attach-page", ["project", "file"]),
    ("attach-upload/", "attach-upload", ["project"]),
    ("attach/", "attach-page", ["project", "file"]),
]


def _resolve_op(path, query):
    """Returns (op, query-with-path-params-merged)."""
    query = {k: list(v) for k, v in query.items()}
    op = (query.get("op", [""])[0] or "").strip()
    if op:
        return op, query
    p = urllib.parse.unquote(path or "").strip()
    for prefix in ("/api/app.py", "/api"):
        if p == prefix:
            p = ""
            break
        if p.startswith(prefix + "/"):
            p = p[len(prefix) + 1:]
            break
    p = p.strip("/")
    if p in _EXACT_OPS:
        return _EXACT_OPS[p], query
    for head, op, keys in _PREFIX_OPS:
        if p.startswith(head) and len(p) > len(head):
            rest = p[len(head):]
            for key in keys:
                seg, _, rest = rest.partition("/")
                query.setdefault(key, [seg])
            return op, query
    return "", query


def _json(status, obj, extra=None):
    body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
    headers = {"Content-Type": "application/json; charset=utf-8",
               "Content-Length": str(len(body)), "Cache-Control": "no-store"}
    headers.update(extra or {})
    return status, headers, body


def _raw(status, data: bytes, ctype: str):
    return status, {"Content-Type": ctype, "Content-Length": str(len(data)),
                    "Cache-Control": "no-store"}, data


def _html(status, page: str):
    body = ("<!doctype html><html><body style='font-family:sans-serif;"
            f"padding:40px'>{page}</body></html>").encode("utf-8")
    return status, {"Content-Type": "text/html; charset=utf-8",
                    "Content-Length": str(len(body)),
                    "Cache-Control": "no-store"}, body


def _dispatch(method, query, headers, body, host, proto, path=""):
    """Pure request handling. Returns (status, headers dict, body bytes)."""
    try:
        db = _db()
    except Exception as exc:
        return _json(501, {"error": str(exc)})
    op, query = _resolve_op(path, query)
    param = lambda k: _safe(urllib.parse.unquote(query.get(k, [""])[0]))

    def me():
        return _session_user(db, _bearer(headers))

    def need_user():
        user = me()
        return user, None if user else _json(401, {"error": "not signed in"})

    def need_admin():
        user = me()
        if user is None:
            return None, _json(401, {"error": "not signed in"})
        if user.get("role") != "admin":
            return None, _json(403, {"error": "admin only"})
        return user, None

    def json_body():
        try:
            return json.loads(body.decode("utf-8") or "{}")
        except ValueError:
            return None

    redirect_uri = f"{proto}://{host}/api/pcloud/callback"

    try:
        # ---------------- storage (GET) ----------------
        if method == "GET" and op == "songs":
            user, err = need_user()
            if err:
                return err
            out = [{"name": d["name"], "title": d.get("title") or d["name"],
                    "key": d.get("key") or ""}
                   for d in db.songs.find({"owner": user["username"]},
                                          {"_id": 0, "name": 1, "title": 1, "key": 1}).sort("name")]
            return _json(200, {"songs": out})
        if method == "GET" and op == "song":
            user, err = need_user()
            if err:
                return err
            d = db.songs.find_one({"owner": user["username"], "name": param("name")},
                                  {"_id": 0, "cho": 1})
            if not d:
                return _json(404, {"error": "not found"})
            return _raw(200, d["cho"].encode("utf-8"), "text/plain; charset=utf-8")
        if method == "GET" and op == "projects":
            user, err = need_user()
            if err:
                return err
            out = []
            for d in db.projects.find({"owner": user["username"]},
                                      {"_id": 0, "name": 1, "doc": 1}).sort("name"):
                doc = d.get("doc") or {}
                entries = doc.get("entries", []) if isinstance(doc, dict) else []
                out.append({"name": d["name"], "title": doc.get("title") or d["name"],
                            "count": len(entries)})
            return _json(200, {"projects": out})
        if method == "GET" and op == "project":
            user, err = need_user()
            if err:
                return err
            d = db.projects.find_one({"owner": user["username"], "name": param("name")},
                                      {"_id": 0, "doc": 1})
            if not d:
                return _json(404, {"error": "not found"})
            return _raw(200, json.dumps(d["doc"], ensure_ascii=False).encode(),
                        "application/json; charset=utf-8")
        if method == "GET" and op == "attach-page":
            user, err = need_user()
            if err:
                return err
            try:
                idx = max(0, int(query.get("page", ["0"])[0]))
            except ValueError:
                idx = 0
            d = db.attachments.find_one(
                {"owner": user["username"], "project": param("project"),
                 "file": os.path.basename(param("file"))}, {"_id": 0, "data": 1})
            if not d:
                return _json(404, {"error": "not found"})
            import pymupdf
            doc = pymupdf.open(stream=bytes(d["data"]), filetype="pdf")
            if idx >= len(doc):
                return _json(404, {"error": "page out of range"})
            return _raw(200, doc[idx].get_pixmap(dpi=150).tobytes("png"), "image/png")
        # ---------------- storage (PUT/DELETE) ----------------
        if method == "PUT" and op == "song":
            user, err = need_user()
            if err:
                return err
            name = param("name")
            text = body.decode("utf-8")
            meta = _meta(text, name)
            db.songs.replace_one(
                {"owner": user["username"], "name": name},
                {"owner": user["username"], "name": name, "cho": text,
                 "title": meta["title"], "key": meta["key"],
                 "updated": time.time()}, upsert=True)
            return _json(200, {"ok": True, "name": name})
        if method == "PUT" and op == "project":
            user, err = need_user()
            if err:
                return err
            name = param("name")
            try:
                parsed = json.loads(body.decode("utf-8"))
                if not isinstance(parsed.get("entries"), list):
                    raise ValueError("entries must be a list")
            except (ValueError, UnicodeDecodeError) as exc:
                return _json(400, {"error": f"invalid project: {exc}"})
            db.projects.replace_one(
                {"owner": user["username"], "name": name},
                {"owner": user["username"], "name": name, "doc": parsed,
                 "updated": time.time()}, upsert=True)
            keep = sorted({e.get("file") for e in parsed["entries"]
                           if isinstance(e, dict) and e.get("type") == "pdf" and e.get("file")})
            db.attachments.delete_many(
                {"owner": user["username"], "project": name, "file": {"$nin": keep}})
            return _json(200, {"ok": True, "name": name})
        if method == "DELETE" and op == "song":
            user, err = need_user()
            if err:
                return err
            db.songs.delete_one({"owner": user["username"], "name": param("name")})
            return _json(200, {"ok": True})
        if method == "DELETE" and op == "project":
            user, err = need_user()
            if err:
                return err
            name = param("name")
            db.projects.delete_one({"owner": user["username"], "name": name})
            db.attachments.delete_many({"owner": user["username"], "project": name})
            return _json(200, {"ok": True})
        # ---------------- auth ----------------
        if method == "POST" and op == "auth-login":
            payload = json_body()
            if payload is None:
                return _json(400, {"error": "invalid JSON"})
            try:
                username = _check_username(payload.get("username", ""))
            except ValueError:
                return _json(401, {"error": "wrong username or password"})
            try:
                u = db.users.find_one({"username": username}, {"_id": 0})
            except Exception as exc:
                return _json(500, {"error": f"store failed: {exc}"})
            if not u or not _check(payload.get("password", "") or "", u.get("password", "")):
                return _json(401, {"error": "wrong username or password"})
            token = secrets.token_hex(24)
            try:
                db.sessions.insert_one({"token": token, "username": username,
                                        "expires": time.time() + SESSION_DAYS * 86400})
            except Exception as exc:
                return _json(500, {"error": f"store failed: {exc}"})
            return _json(200, {"token": token, "user": _public(u)},
                         {"Set-Cookie": f"rechord_token={token}; HttpOnly; SameSite=Lax; Path=/"})
        if method == "POST" and op == "auth-logout":
            token = _bearer(headers)
            if token:
                try:
                    db.sessions.delete_one({"token": token})
                except Exception:
                    pass
            return _json(200, {"ok": True},
                         {"Set-Cookie": "rechord_token=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0"})
        if method == "GET" and op == "auth-me":
            user = me()
            if user is None:
                return _json(401, {"error": "not signed in"})
            return _json(200, {"user": user})
        if method == "POST" and op == "auth-password":
            user, err = need_user()
            if err:
                return err
            payload = json_body()
            if payload is None:
                return _json(400, {"error": "invalid JSON"})
            full = db.users.find_one({"username": user["username"]}, {"_id": 0})
            if not full or not _check(payload.get("current_password", "") or "",
                                       full.get("password", "")):
                return _json(403, {"error": "current password is wrong"})
            try:
                _check_password(payload.get("new_password", ""))
            except ValueError as exc:
                return _json(400, {"error": str(exc)})
            db.users.update_one({"username": user["username"]},
                                {"$set": {"password": _hash(payload["new_password"])}})
            return _json(200, {"ok": True})
        # ---------------- admin ----------------
        if method == "GET" and op == "admin-users":
            _, err = need_admin()
            if err:
                return err
            try:
                users = [{"username": d["username"], "role": d.get("role", "user"),
                          "created": d.get("created", 0)}
                         for d in db.users.find({}, {"_id": 0}).sort("username")]
            except Exception:
                users = []
            return _json(200, {"users": users})
        if method == "POST" and op in ("admin-create", "admin-users"):
            _, err = need_admin()
            if err:
                return err
            payload = json_body()
            if payload is None:
                return _json(400, {"error": "invalid JSON"})
            try:
                username = _check_username(payload.get("username", ""))
                _check_password(payload.get("password", ""))
                role = _check_role(payload.get("role", "user"))
            except ValueError as exc:
                return _json(400, {"error": str(exc)})
            if db.users.find_one({"username": username}, {"_id": 0, "username": 1}):
                return _json(400, {"error": f"user '{username}' already exists"})
            rec = {"username": username, "password": _hash(payload["password"]),
                   "role": role, "created": time.time()}
            db.users.insert_one(rec)
            return _json(200, {"user": _public(rec)})
        if method == "POST" and op == "admin-reset":
            _, err = need_admin()
            if err:
                return err
            payload = json_body()
            if payload is None:
                return _json(400, {"error": "invalid JSON"})
            try:
                target = _check_username(payload.get("username", ""))
                _check_password(payload.get("new_password", ""))
            except ValueError as exc:
                return _json(400, {"error": str(exc)})
            if not db.users.find_one({"username": target}, {"_id": 0, "username": 1}):
                return _json(400, {"error": f"user '{target}' not found"})
            db.users.update_one({"username": target},
                                {"$set": {"password": _hash(payload["new_password"])}})
            try:
                db.sessions.delete_many({"username": target})
            except Exception:
                pass
            return _json(200, {"ok": True})
        if method == "POST" and op == "admin-role":
            _, err = need_admin()
            if err:
                return err
            payload = json_body()
            if payload is None:
                return _json(400, {"error": "invalid JSON"})
            try:
                target = _check_username(payload.get("username", ""))
                role = _check_role(payload.get("role", "user"))
            except ValueError as exc:
                return _json(400, {"error": str(exc)})
            u = db.users.find_one({"username": target}, {"_id": 0})
            if not u:
                return _json(400, {"error": f"user '{target}' not found"})
            if u.get("role") == "admin" and role != "admin" and \
                    db.users.count_documents({"role": "admin"}) <= 1:
                return _json(400, {"error": "cannot demote the last admin"})
            db.users.update_one({"username": target}, {"$set": {"role": role}})
            return _json(200, {"user": _public({**u, "role": role})})
        if method == "DELETE" and op == "admin-delete":
            admin, err = need_admin()
            if err:
                return err
            try:
                target = _check_username(urllib.parse.unquote(query.get("name", [""])[0]))
            except ValueError as exc:
                return _json(400, {"error": str(exc)})
            if target == admin["username"]:
                return _json(400, {"error": "cannot delete your own account"})
            u = db.users.find_one({"username": target}, {"_id": 0})
            if not u:
                return _json(400, {"error": f"user '{target}' not found"})
            if u.get("role") == "admin" and \
                    db.users.count_documents({"role": "admin"}) <= 1:
                return _json(400, {"error": "cannot delete the last admin"})
            db.users.delete_one({"username": target})
            try:
                db.sessions.delete_many({"username": target})
            except Exception:
                pass
            return _json(200, {"ok": True})
        # ---------------- pcloud ----------------
        if method == "GET" and op == "status":
            user, err = need_user()
            if err:
                return err
            return _json(200, _mc(db, user["username"], redirect_uri).status())
        if method == "GET" and op == "tools":
            user, err = need_user()
            if err:
                return err
            try:
                return _json(200, {"tools": _mc(db, user["username"], redirect_uri).tools()})
            except PcloudAuthError as exc:
                return _json(400, {"error": str(exc)})
            except Exception as exc:
                return _json(400, {"error": str(exc)})
        if method == "POST" and op == "connect":
            user, err = need_user()
            if err:
                return err
            try:
                import secrets as _secrets
                mc = _mc(db, user["username"], redirect_uri)
                url = mc.authorize_url(_secrets.token_hex(12))
                data = mc._load()
                data["redirect_uri"] = redirect_uri
                mc._save(data)
            except Exception as exc:
                return _json(400, {"error": str(exc)})
            return _json(200, {"url": url, "opened": False})
        if method == "POST" and op == "disconnect":
            user, err = need_user()
            if err:
                return err
            try:
                _mc(db, user["username"], redirect_uri).disconnect()
            except Exception as exc:
                return _json(400, {"error": str(exc)})
            return _json(200, {"ok": True})
        if method == "GET" and op == "callback":
            code = query.get("code", [""])[0]
            state = query.get("state", [""])[0]
            errp = query.get("error", [""])[0]
            try:
                if errp:
                    raise RuntimeError(f"pCloud said: {errp}")
                username = None
                me_ = _session_user(db, _bearer(headers))
                if me_:
                    username = me_["username"]
                if username is None and state:
                    doc = db.pcloud_tokens.find_one(
                        {"data.pending.state": state}, {"_id": 0, "username": 1})
                    if doc:
                        username = doc["username"]
                if not username:
                    raise RuntimeError("Sign in to ReChord first, then connect pCloud.")
                _mc(db, username, redirect_uri).exchange(code, state)
                page = ("<h2>ReChord is connected to pCloud &#9989;</h2>"
                        "<p>You can close this tab and go back to ReChord.</p>")
            except Exception as exc:
                page = (f"<h2>Connection failed</h2><p>{exc}</p>"
                        "<p>Close this tab and retry in ReChord.</p>")
            return _html(200, page)
        if method == "POST" and op in ("call", "search", "fetch"):
            user, err = need_user()
            if err:
                return err
            mc = _mc(db, user["username"], redirect_uri)
            payload = json_body()
            if op == "call":
                if payload is None:
                    return _json(400, {"error": "invalid JSON"})
                try:
                    res = mc.call_tool(payload.get("tool", ""), payload.get("args", {}))

                    def conv(x):
                        if isinstance(x, (str, int, float, bool)) or x is None:
                            return x
                        if isinstance(x, dict):
                            return {str(k): conv(v) for k, v in x.items()}
                        if isinstance(x, (list, tuple)):
                            return [conv(v) for v in x]
                        return str(x)
                    return _json(200, conv(res))
                except PcloudAuthError as exc:
                    return _json(400, {"error": str(exc)})
                except Exception as exc:
                    return _json(400, {"error": str(exc)})
            if op == "search":
                if payload is None:
                    return _json(400, {"error": "invalid JSON"})
                try:
                    return _json(200, _pcloud_search(mc, payload.get("q", "")))
                except PcloudAuthError as exc:
                    return _json(400, {"error": str(exc)})
                except Exception as exc:
                    return _json(400, {"error": str(exc)})
            if op == "fetch":
                if payload is None:
                    return _json(400, {"error": "invalid JSON"})
                try:
                    return _json(200, _pcloud_fetch(mc, payload.get("ref", {})))
                except PcloudAuthError as exc:
                    return _json(400, {"error": str(exc)})
                except Exception as exc:
                    return _json(400, {"error": str(exc)})
        if method == "POST" and op == "attach-upload":
            user, err = need_user()
            if err:
                return err
            proj = param("project")
            if not proj:
                return _json(400, {"error": "missing ?project="})
            if not body:
                return _json(400, {"error": "empty upload"})
            try:
                import pymupdf
                import uuid
                from bson import Binary
                doc = pymupdf.open(stream=body, filetype="pdf")
                if len(doc) < 1:
                    raise ValueError("no pages")
                orig = _safe((headers.get("x-filename", "scan") or "scan")
                              .rsplit(".", 1)[0]) or "scan"
                fname = f"{uuid.uuid4().hex[:12]}_{orig}.pdf"
                db.attachments.replace_one(
                    {"owner": user["username"], "project": proj, "file": fname},
                    {"owner": user["username"], "project": proj, "file": fname,
                     "data": Binary(body), "pages": len(doc),
                     "width": round(doc[0].rect.width, 2),
                     "height": round(doc[0].rect.height, 2),
                     "updated": time.time()}, upsert=True)
                return _json(200, {"file": fname, "pages": len(doc),
                                   "width": round(doc[0].rect.width, 2),
                                   "height": round(doc[0].rect.height, 2)})
            except Exception as exc:
                return _json(400, {"error": f"Could not read this PDF: {exc}"})
        # ---------------- pdf ----------------
        if method == "POST" and op == "pdf":
            user, err = need_user()
            if err:
                return err
            if not body:
                return _json(400, {"error": "empty upload"})
            try:
                import pymupdf
            except ImportError:
                return _json(500, {"error": "PDF engine missing (pymupdf not installed)"})
            try:
                doc = pymupdf.open(stream=body, filetype="pdf")
                if len(doc) < 1:
                    return _json(400, {"error": "Could not read this PDF: no pages"})
                pages = _pdf_pages(doc)
                doc.close()
            except Exception as exc:
                return _json(400, {"error": f"Could not read this PDF: {exc}"})
            chars = sum(len(l["text"].strip()) for p in pages for l in p["lines"])
            nlines = sum(len(p["lines"]) for p in pages)
            if chars < 120 or nlines < 3:
                return _json(200, {"needs_ocr": True, "chars": chars, "lines": nlines})
            return _json(200, {"pages": pages})
        if method in ("GET", "HEAD") and op == "index":
            # Site root: the frontend, not JSON (the runtime routes / here).
            static = _serve_static("/index.html", method)
            if static is not None:
                return static
            return _json(200, {"ok": True, "service": "rechord-api"})
        if method in ("GET", "HEAD") and not op:
            # Frontend asset (or / itself): the runtime routes static-looking
            # paths here too, so serve them from the bundled web copy.
            static = _serve_static(path, method)
            if static is not None:
                return static
        return _json(404, {"error": f"unknown op (path={path!r})"})
    except Exception as exc:  # noqa: BLE001 — surfaced as JSON
        return _json(500, {"error": f"request failed: {exc}"})


def _pcloud_search(mc, query, max_tools=3):
    tools = mc.tools()
    names = [t.get("name", "") for t in tools if isinstance(t, dict)]
    if not names:
        return {"results": [], "tools": [], "note": "No tools exposed — reconnect pCloud."}
    scored = sorted(names,
                    key=lambda n: (0 if "search" in n.lower()
                                   else 1 if "find" in n.lower() or "list" in n.lower()
                                   else 2, n))
    tried, last_err = [], None
    for tool in scored[:max_tools]:
        for args in ({"query": query, "limit": 50}, {"q": query}, {"name": query},
                     {"filename": query}, {"path": "/", "query": query}):
            if tool in tried:
                continue
            try:
                res = mc.call_tool(tool, args)
            except Exception as exc:
                last_err = str(exc)
                if "validat" in last_err.lower() or "param" in last_err.lower() or "argument" in last_err.lower():
                    continue
                tried.append(tool)
                break
            entries = _pcloud_entries(res)
            return {"results": entries, "tools": names, "via": {"tool": tool, "args": args}}
    return {"results": [], "tools": names,
            "note": f"No search tool matched ({last_err or 'no file entries'}). "
                      f"Tools seen: {', '.join(names[:12])}"}


def _pcloud_fetch(mc, ref):
    import base64 as _b64
    ref = ref or {}
    fileid = ref.get("fileid") or ref.get("fileId") or ""
    name = ref.get("name", "sheet")
    if not fileid and isinstance(ref.get("raw"), dict):
        fileid = ref["raw"].get("fileid", "")
    try:
        fileid = int(str(fileid).lstrip("f"))
    except (ValueError, TypeError):
        raise RuntimeError("Pick the file again — its pCloud id is missing.")
    res = mc.call_tool("create_file_public_link", {"file_id": fileid})
    code, linkid = None, None
    for text in _pcloud_texts(res):
        try:
            data = json.loads(text)
        except (ValueError, TypeError):
            continue
        if isinstance(data, dict) and data.get("code"):
            code, linkid = data["code"], data.get("linkid")
            break
    if not code:
        raise RuntimeError("pCloud would not issue a download link for this file.")
    hosts = ["https://api.pcloud.com", "https://eapi.pcloud.com"]
    dl = None
    for host in hosts:
        try:
            req = urllib.request.Request(
                host + "/getpublinkdownload?code=" + urllib.parse.quote(code),
                headers={"User-Agent": "ReChord/1.0"})
            with urllib.request.urlopen(req, timeout=20) as r:
                info = json.loads(r.read().decode("utf-8"))
            if info.get("result") == 0 and info.get("hosts") and info.get("path"):
                dl = "https://" + info["hosts"][0] + info["path"]
                break
        except Exception:
            continue
    if not dl:
        raise RuntimeError("pCloud link created but the download host did not answer.")
    req = urllib.request.Request(dl, headers={"User-Agent": "ReChord/1.0"})
    with urllib.request.urlopen(req, timeout=50) as r:
        blob = r.read()
    if len(blob) < 100:
        raise RuntimeError("Download came back empty — retry the import.")
    return {"name": name, "data": _b64.b64encode(blob).decode(),
            "ext": ("." + name.rsplit(".", 1)[-1].lower()) if "." in name else "",
            "link_note": (f"pCloud public link #{linkid} was created for this import "
                            "(link expiry needs Premium). Remove it under pCloud → Public links.")
            if linkid else ""}


# ------------------------------------------------------------------ ASGI ---

async def app(scope, receive, send):
    """Single Vercel Function entrypoint. Dispatches on ?op= (see module doc)."""
    if scope.get("type") != "http":
        return
    method = (scope.get("method") or "GET").upper()
    qs = urllib.parse.parse_qs((scope.get("query_string") or b"").decode("utf-8", "replace"))
    query = {k: v for k, v in qs.items()}
    headers = {}
    for k, v in scope.get("headers") or []:
        try:
            headers[k.decode("latin-1").lower()] = v.decode("latin-1")
        except Exception:
            pass
    host = headers.get("host", "")
    if "," in host:  # proxies may append; first is the client-facing host
        host = host.split(",")[0].strip()
    host = headers.get("x-forwarded-host", host.split(",")[0].strip() if "," in host else host)
    proto = headers.get("x-forwarded-proto", "https").split(",")[0].strip()
    if proto not in ("http", "https"):
        proto = "https"
    body = b""
    while True:
        msg = await receive()
        if msg.get("type") == "http.request":
            body += msg.get("body", b"") or b""
            if not msg.get("more_body"):
                break
        elif msg.get("type") == "http.disconnect":
            return
    status, resp_headers, resp_body = _dispatch(
        method, query, headers, body, host, proto, scope.get("path", ""))
    raw = [(str(k).lower().encode("latin-1"), str(v).encode("latin-1"))
           for k, v in resp_headers.items()]
    await send({"type": "http.response.start", "status": status, "headers": raw})
    await send({"type": "http.response.body", "body": resp_body})
