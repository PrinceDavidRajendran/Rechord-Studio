"""
/api/store.py — ReChord storage + auth API for the Vercel deployment (serverless).

Same REST shapes as the local Python server, backed by the deployment's
own MongoDB (set MONGO_URL — or use the Vercel MongoDB integration, which
provides MONGODB_URI; RECHORD_DB optional, default "rechord").

Storage (all per-user, all require login):
  GET    /api/songs                    -> ?op=songs
  GET    /api/song/:name               -> ?op=song&name=
  PUT    /api/song/:name               -> ?op=song&name=      (raw .cho body)
  DELETE /api/song/:name               -> ?op=song&name=
  GET    /api/projects                 -> ?op=projects
  GET    /api/project/:name            -> ?op=project&name=   (JSON body)
  PUT    /api/project/:name            -> ?op=project&name=   (JSON body)
  DELETE /api/project/:name            -> ?op=project&name=
  POST   /api/attach?project=          -> ?op=attach-upload   (raw PDF body)
  GET    /api/attach/:project/:file    -> ?op=attach-page     (?page=i -> PNG)

Auth (first two are public; the rest need a login, admin-* need admin):
  POST   /api/auth/login               -> ?op=auth-login      {username,password}
  POST   /api/auth/logout              -> ?op=auth-logout
  GET    /api/auth/me                  -> ?op=auth-me
  POST   /api/auth/password            -> ?op=auth-password   {current_password,new_password}
  GET    /api/admin/users              -> ?op=admin-users
  POST   /api/admin/users              -> ?op=admin-create    {username,password,role}
  DELETE /api/admin/users/:name        -> ?op=admin-delete&name=
  POST   /api/admin/reset-password     -> ?op=admin-reset     {username,new_password}
  POST   /api/admin/set-role           -> ?op=admin-role      {username,role}

Auth is a Bearer token (`Authorization: Bearer …`) with an HttpOnly
`rechord_token` cookie fallback (so attachment <img> previews stay
authenticated). Passwords are PBKDF2-HMAC-SHA256 hashes.

First request with an empty users collection seeds the dummy accounts
admin/admin123 (admin) + user/user123 (user) and hands any pre-auth
(owner-less) docs to admin — change these passwords after deploying.

When MONGO_URL is unset, every call answers 501 {error: "storage not
configured…"} and the web client's cloud shim falls back to browser
localStorage/IndexedDB, so old deployments keep working unchanged.
"""
import hashlib
import json
import os
import re
import secrets
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler

DB_NAME = os.environ.get("RECHORD_DB", "RECHORD_DB")
SESSION_DAYS = int(os.environ.get("RECHORD_SESSION_DAYS", "7"))

_client = None

_USERNAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_\.\-]{1,31}$")
_HASH_ITERS = 200_000

DEFAULTS = (("admin", "admin123", "admin"), ("user", "user123", "user"))


def _db():
    """Module-level cached client (reused across warm invocations)."""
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
                           ("attachments", [("owner", 1), ("project", 1), ("file", 1)])):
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
        _ensure_seed(db)
    return _client[DB_NAME]


def _ensure_seed(db):
    """First-boot: dummy admin/user + hand pre-auth docs to admin."""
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


def _bearer(handler) -> str:
    auth = handler.headers.get("Authorization", "") or ""
    if auth.lower().startswith("bearer "):
        return auth[7:].strip()
    cookie = handler.headers.get("Cookie", "") or ""
    for part in cookie.split(";"):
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


_TITLE_RE = re.compile(r"\{title:\s*(.*?)\}", re.S)
_KEY_RE = re.compile(r"\{key:\s*(.*?)\}", re.S)


def _meta(text: str, name: str) -> dict:
    t = _TITLE_RE.search(text or "")
    k = _KEY_RE.search(text or "")
    return {"name": name,
            "title": t.group(1).strip() if t else name,
            "key": k.group(1).strip() if k else ""}


class handler(BaseHTTPRequestHandler):
    server_version = "ReChordStore/1.1"

    # -- plumbing -------------------------------------------------------
    def _send(self, code, obj, extra_headers=None):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        for k, v in (extra_headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def _send_raw(self, code, data: bytes, ctype: str):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def _qs(self):
        return urllib.parse.parse_qs(
            urllib.parse.urlsplit(self.path).query)

    def _body(self) -> bytes:
        try:
            n = int(self.headers.get("Content-Length", 0) or 0)
        except ValueError:
            n = 0
        return self.rfile.read(n) if n > 0 else b""

    def _json_body(self):
        try:
            return json.loads(self._body().decode("utf-8") or "{}")
        except ValueError:
            return None

    def _me(self, db):
        return _session_user(db, _bearer(self))

    def _need_user(self, db):
        user = self._me(db)
        if user is None:
            self._send(401, {"error": "not signed in"})
            return None
        return user

    def _need_admin(self, db):
        user = self._me(db)
        if user is None:
            self._send(401, {"error": "not signed in"})
            return None
        if user.get("role") != "admin":
            self._send(403, {"error": "admin only"})
            return None
        return user

    # -- routing ---------------------------------------------------------
    def do_GET(self):
        try:
            db = _db()
        except Exception as exc:
            return self._send(501, {"error": str(exc)})
        q = self._qs()
        op = (q.get("op", [""])[0] or "").strip()

        def param(key):
            return _safe(urllib.parse.unquote(q.get(key, [""])[0]))

        try:
            if op == "auth-me":
                user = self._me(db)
                if user is None:
                    return self._send(401, {"error": "not signed in"})
                return self._send(200, {"user": user})
            if op == "admin-users":
                if self._need_admin(db) is None:
                    return
                try:
                    users = [{"username": d["username"], "role": d.get("role", "user"),
                              "created": d.get("created", 0)}
                             for d in db.users.find({}, {"_id": 0}).sort("username")]
                except Exception:
                    users = []
                return self._send(200, {"users": users})
            if op == "songs":
                user = self._need_user(db)
                if user is None:
                    return
                out = [{"name": d["name"], "title": d.get("title") or d["name"],
                        "key": d.get("key") or ""}
                       for d in db.songs.find(
                           {"owner": user["username"]},
                           {"_id": 0, "name": 1, "title": 1, "key": 1}).sort("name")]
                return self._send(200, {"songs": out})
            if op == "song":
                user = self._need_user(db)
                if user is None:
                    return
                d = db.songs.find_one({"owner": user["username"], "name": param("name")},
                                      {"_id": 0, "cho": 1})
                if not d:
                    return self._send(404, {"error": "not found"})
                return self._send_raw(200, d["cho"].encode("utf-8"),
                                      "text/plain; charset=utf-8")
            if op == "projects":
                user = self._need_user(db)
                if user is None:
                    return
                out = []
                for d in db.projects.find({"owner": user["username"]},
                                          {"_id": 0, "name": 1, "doc": 1}).sort("name"):
                    doc = d.get("doc") or {}
                    entries = doc.get("entries", []) if isinstance(doc, dict) else []
                    out.append({"name": d["name"], "title": doc.get("title") or d["name"],
                                "count": len(entries)})
                return self._send(200, {"projects": out})
            if op == "project":
                user = self._need_user(db)
                if user is None:
                    return
                d = db.projects.find_one({"owner": user["username"], "name": param("name")},
                                         {"_id": 0, "doc": 1})
                if not d:
                    return self._send(404, {"error": "not found"})
                return self._send_raw(200, json.dumps(d["doc"], ensure_ascii=False).encode(),
                                      "application/json; charset=utf-8")
            if op == "attach-page":
                user = self._need_user(db)
                if user is None:
                    return
                try:
                    idx = max(0, int(q.get("page", ["0"])[0]))
                except ValueError:
                    idx = 0
                d = db.attachments.find_one(
                    {"owner": user["username"], "project": param("project"),
                     "file": os.path.basename(param("file"))}, {"_id": 0, "data": 1})
                if not d:
                    return self._send(404, {"error": "not found"})
                import pymupdf
                doc = pymupdf.open(stream=bytes(d["data"]), filetype="pdf")
                if idx >= len(doc):
                    return self._send(404, {"error": "page out of range"})
                return self._send_raw(200, doc[idx].get_pixmap(dpi=150).tobytes("png"),
                                      "image/png")
            return self._send(404, {"error": "unknown op"})
        except Exception as exc:  # noqa: BLE001 — surfaced as JSON
            return self._send(500, {"error": f"store failed: {exc}"})

    def do_PUT(self):
        try:
            db = _db()
        except Exception as exc:
            return self._send(501, {"error": str(exc)})
        q = self._qs()
        op = (q.get("op", [""])[0] or "").strip()
        data = self._body()
        try:
            if op == "song":
                user = self._need_user(db)
                if user is None:
                    return
                name = _safe(urllib.parse.unquote(q.get("name", [""])[0]))
                text = data.decode("utf-8")
                meta = _meta(text, name)
                db.songs.replace_one(
                    {"owner": user["username"], "name": name},
                    {"owner": user["username"], "name": name, "cho": text,
                     "title": meta["title"], "key": meta["key"],
                     "updated": time.time()}, upsert=True)
                return self._send(200, {"ok": True, "name": name})
            if op == "project":
                user = self._need_user(db)
                if user is None:
                    return
                name = _safe(urllib.parse.unquote(q.get("name", [""])[0]))
                try:
                    parsed = json.loads(data.decode("utf-8"))
                    if not isinstance(parsed.get("entries"), list):
                        raise ValueError("entries must be a list")
                except (ValueError, UnicodeDecodeError) as exc:
                    return self._send(400, {"error": f"invalid project: {exc}"})
                db.projects.replace_one(
                    {"owner": user["username"], "name": name},
                    {"owner": user["username"], "name": name, "doc": parsed,
                     "updated": time.time()}, upsert=True)
                keep = sorted({e.get("file") for e in parsed["entries"]
                               if isinstance(e, dict) and e.get("type") == "pdf" and e.get("file")})
                db.attachments.delete_many(
                    {"owner": user["username"], "project": name, "file": {"$nin": keep}})
                return self._send(200, {"ok": True, "name": name})
            return self._send(404, {"error": "unknown op"})
        except Exception as exc:  # noqa: BLE001
            return self._send(500, {"error": f"store failed: {exc}"})

    def do_DELETE(self):
        try:
            db = _db()
        except Exception as exc:
            return self._send(501, {"error": str(exc)})
        q = self._qs()
        op = (q.get("op", [""])[0] or "").strip()
        try:
            if op == "song":
                user = self._need_user(db)
                if user is None:
                    return
                db.songs.delete_one(
                    {"owner": user["username"],
                     "name": _safe(urllib.parse.unquote(q.get("name", [""])[0]))})
                return self._send(200, {"ok": True})
            if op == "project":
                user = self._need_user(db)
                if user is None:
                    return
                name = _safe(urllib.parse.unquote(q.get("name", [""])[0]))
                db.projects.delete_one({"owner": user["username"], "name": name})
                db.attachments.delete_many({"owner": user["username"], "project": name})
                return self._send(200, {"ok": True})
            if op == "admin-delete":
                admin = self._need_admin(db)
                if admin is None:
                    return
                try:
                    target = _check_username(urllib.parse.unquote(q.get("name", [""])[0]))
                except ValueError as exc:
                    return self._send(400, {"error": str(exc)})
                if target == admin["username"]:
                    return self._send(400, {"error": "cannot delete your own account"})
                u = db.users.find_one({"username": target}, {"_id": 0})
                if not u:
                    return self._send(400, {"error": f"user '{target}' not found"})
                if u.get("role") == "admin" and \
                        db.users.count_documents({"role": "admin"}) <= 1:
                    return self._send(400, {"error": "cannot delete the last admin"})
                db.users.delete_one({"username": target})
                try:
                    db.sessions.delete_many({"username": target})
                except Exception:
                    pass
                return self._send(200, {"ok": True})
            return self._send(404, {"error": "unknown op"})
        except Exception as exc:  # noqa: BLE001
            return self._send(500, {"error": f"store failed: {exc}"})

    def do_POST(self):
        try:
            db = _db()
        except Exception as exc:
            return self._send(501, {"error": str(exc)})
        q = self._qs()
        op = (q.get("op", [""])[0] or "").strip()

        # -- public: login -------------------------------------------------
        if op == "auth-login":
            payload = self._json_body()
            if payload is None:
                return self._send(400, {"error": "invalid JSON"})
            try:
                username = _check_username(payload.get("username", ""))
            except ValueError:
                return self._send(401, {"error": "wrong username or password"})
            try:
                u = db.users.find_one({"username": username}, {"_id": 0})
            except Exception as exc:
                return self._send(500, {"error": f"store failed: {exc}"})
            if not u or not _check(payload.get("password", "") or "", u.get("password", "")):
                return self._send(401, {"error": "wrong username or password"})
            token = secrets.token_hex(24)
            try:
                db.sessions.insert_one({"token": token, "username": username,
                                        "expires": time.time() + SESSION_DAYS * 86400})
            except Exception as exc:
                return self._send(500, {"error": f"store failed: {exc}"})
            return self._send(200, {"token": token, "user": _public(u)},
                              {"Set-Cookie": f"rechord_token={token}; HttpOnly; SameSite=Lax; Path=/"})
        if op == "auth-logout":
            token = _bearer(self)
            if token:
                try:
                    db.sessions.delete_one({"token": token})
                except Exception:
                    pass
            return self._send(200, {"ok": True},
                              {"Set-Cookie": "rechord_token=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0"})

        try:
            if op == "auth-password":
                user = self._need_user(db)
                if user is None:
                    return
                payload = self._json_body()
                if payload is None:
                    return self._send(400, {"error": "invalid JSON"})
                full = db.users.find_one({"username": user["username"]}, {"_id": 0})
                if not full or not _check(payload.get("current_password", "") or "",
                                          full.get("password", "")):
                    return self._send(403, {"error": "current password is wrong"})
                try:
                    _check_password(payload.get("new_password", ""))
                except ValueError as exc:
                    return self._send(400, {"error": str(exc)})
                db.users.update_one({"username": user["username"]},
                                    {"$set": {"password": _hash(payload["new_password"])}})
                return self._send(200, {"ok": True})
            if op in ("admin-create", "admin-users"):
                # NOTE: the /api/admin/users rewrite can't split methods, so
                # POST /api/admin/users arrives here as op=admin-users.
                if self._need_admin(db) is None:
                    return
                payload = self._json_body()
                if payload is None:
                    return self._send(400, {"error": "invalid JSON"})
                try:
                    username = _check_username(payload.get("username", ""))
                    _check_password(payload.get("password", ""))
                    role = _check_role(payload.get("role", "user"))
                except ValueError as exc:
                    return self._send(400, {"error": str(exc)})
                if db.users.find_one({"username": username}, {"_id": 0, "username": 1}):
                    return self._send(400, {"error": f"user '{username}' already exists"})
                rec = {"username": username, "password": _hash(payload["password"]),
                       "role": role, "created": time.time()}
                db.users.insert_one(rec)
                return self._send(200, {"user": _public(rec)})
            if op == "admin-reset":
                if self._need_admin(db) is None:
                    return
                payload = self._json_body()
                if payload is None:
                    return self._send(400, {"error": "invalid JSON"})
                try:
                    target = _check_username(payload.get("username", ""))
                    _check_password(payload.get("new_password", ""))
                except ValueError as exc:
                    return self._send(400, {"error": str(exc)})
                if not db.users.find_one({"username": target}, {"_id": 0, "username": 1}):
                    return self._send(400, {"error": f"user '{target}' not found"})
                db.users.update_one({"username": target},
                                    {"$set": {"password": _hash(payload["new_password"])}})
                try:
                    db.sessions.delete_many({"username": target})
                except Exception:
                    pass
                return self._send(200, {"ok": True})
            if op == "admin-role":
                if self._need_admin(db) is None:
                    return
                payload = self._json_body()
                if payload is None:
                    return self._send(400, {"error": "invalid JSON"})
                try:
                    target = _check_username(payload.get("username", ""))
                    role = _check_role(payload.get("role", "user"))
                except ValueError as exc:
                    return self._send(400, {"error": str(exc)})
                u = db.users.find_one({"username": target}, {"_id": 0})
                if not u:
                    return self._send(400, {"error": f"user '{target}' not found"})
                if u.get("role") == "admin" and role != "admin" and \
                        db.users.count_documents({"role": "admin"}) <= 1:
                    return self._send(400, {"error": "cannot demote the last admin"})
                db.users.update_one({"username": target}, {"$set": {"role": role}})
                return self._send(200, {"user": _public({**u, "role": role})})
            if op == "attach-upload":
                user = self._need_user(db)
                if user is None:
                    return
                proj = _safe(urllib.parse.unquote(q.get("project", [""])[0]))
                if not proj:
                    return self._send(400, {"error": "missing ?project="})
                data = self._body()
                if not data:
                    return self._send(400, {"error": "empty upload"})
                try:
                    import pymupdf
                    import uuid
                    from bson import Binary
                    doc = pymupdf.open(stream=data, filetype="pdf")
                    if len(doc) < 1:
                        raise ValueError("no pages")
                    orig = _safe((self.headers.get("X-Filename", "scan") or "scan")
                                  .rsplit(".", 1)[0]) or "scan"
                    fname = f"{uuid.uuid4().hex[:12]}_{orig}.pdf"
                    db.attachments.replace_one(
                        {"owner": user["username"], "project": proj, "file": fname},
                        {"owner": user["username"], "project": proj, "file": fname,
                         "data": Binary(data), "pages": len(doc),
                         "width": round(doc[0].rect.width, 2),
                         "height": round(doc[0].rect.height, 2),
                         "updated": time.time()}, upsert=True)
                    return self._send(200, {"file": fname, "pages": len(doc),
                                            "width": round(doc[0].rect.width, 2),
                                            "height": round(doc[0].rect.height, 2)})
                except Exception as exc:  # noqa: BLE001
                    return self._send(400, {"error": f"Could not read this PDF: {exc}"})
            return self._send(404, {"error": "unknown op"})
        except Exception as exc:  # noqa: BLE001
            return self._send(500, {"error": f"store failed: {exc}"})
