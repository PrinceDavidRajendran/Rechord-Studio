"""
auth_store.py — ReChord login sessions + user accounts.

Two roles:
  admin   full rights: list/create/delete users, reset any password.
  user    ordinary member: isolated library + projects, can change own password.

Every user owns an isolated session: songs/projects/attachments are
namespaced by username (see mongo_store owner=...), so one user's sets
are invisible to every other user.

Backends mirror mongo_store: MongoDB collections (users, sessions) when
reachable, otherwise ./users.json + ./sessions.json files. Passwords are
PBKDF2-HMAC-SHA256 hashes — never stored or returned in plain text.

Dummy accounts (created automatically on first boot when no users exist):
  admin / admin123   (role: admin)
  user  / user123    (role: user)
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
USERS_FILE = ROOT / "users.json"
SESSIONS_FILE = ROOT / "sessions.json"

SESSION_DAYS = int(os.environ.get("RECHORD_SESSION_DAYS", "7"))

_USERNAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_\.\-]{1,31}$")
_HASH_ITERS = 200_000

_db = None
_mongo_tried = False
_mongo_ok = False


def _db_or_none():
    global _db, _mongo_tried, _mongo_ok
    if _mongo_tried:
        return _db if _mongo_ok else None
    _mongo_tried = True
    try:
        import mongo_store
        db = mongo_store._db_or_none()
        if db is None:
            raise RuntimeError("no mongo")
        db.users.create_index("username", unique=True)
        db.sessions.create_index("token", unique=True)
        _db = db
        _mongo_ok = True
    except Exception:
        _db = None
        _mongo_ok = False
    return _db if _mongo_ok else None


# ------------------------------------------------------------------ hashing ---

def _hash(password: str, salt_hex: str | None = None) -> str:
    salt_hex = salt_hex or secrets.token_hex(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"),
                             bytes.fromhex(salt_hex), _HASH_ITERS)
    return f"pbkdf2${_HASH_ITERS}${salt_hex}${dk.hex()}"


def _check(password: str, stored: str) -> bool:
    try:
        _, iters, salt_hex, hexed = stored.split("$")
        dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"),
                                 bytes.fromhex(salt_hex), int(iters))
        return secrets.compare_digest(dk.hex(), hexed)
    except (ValueError, TypeError):
        return False


# ------------------------------------------------------------------ validation ---

def check_username(name: str) -> str:
    name = (name or "").strip()
    if not _USERNAME_RE.match(name):
        raise ValueError("username must be 2-32 chars: letters, digits, _ . -")
    return name


def check_password(pw: str):
    if not isinstance(pw, str) or len(pw) < 6:
        raise ValueError("password must be at least 6 characters")
    if len(pw) > 200:
        raise ValueError("password too long")


def check_role(role: str) -> str:
    role = (role or "user").strip().lower()
    if role not in ("admin", "user"):
        raise ValueError("role must be 'admin' or 'user'")
    return role


# ------------------------------------------------------------------ file backend ---

def _read_json(path: Path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default


def _write_json(path: Path, obj):
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(obj, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, path)


def _f_users() -> dict:
    data = _read_json(USERS_FILE, {})
    return data if isinstance(data, dict) else {}


def _f_put_users(users: dict):
    _write_json(USERS_FILE, users)


def _f_sessions() -> dict:
    data = _read_json(SESSIONS_FILE, {})
    return data if isinstance(data, dict) else {}


def _f_put_sessions(sessions: dict):
    # drop expired while writing
    now = time.time()
    sessions = {t: s for t, s in sessions.items()
                if isinstance(s, dict) and s.get("expires", 0) > now}
    _write_json(SESSIONS_FILE, sessions)


# ------------------------------------------------------------------ public API ---

def public(user: dict) -> dict:
    """Safe-to-send user record (no password hash)."""
    return {"username": user["username"], "role": user["role"],
            "created": user.get("created", 0)}


def list_users() -> list:
    db = _db_or_none()
    if db is None:
        users = _f_users()
        return [public({"username": k, **v}) for k, v in sorted(users.items())]
    try:
        return [{"username": d["username"], "role": d.get("role", "user"),
                 "created": d.get("created", 0)}
                for d in db.users.find({}, {"_id": 0}).sort("username")]
    except Exception:
        users = _f_users()
        return [public({"username": k, **v}) for k, v in sorted(users.items())]


def get_user(username: str) -> dict | None:
    try:
        username = check_username(username)
    except ValueError:
        return None
    db = _db_or_none()
    if db is None:
        u = _f_users().get(username)
        return {"username": username, **u} if u else None
    try:
        d = db.users.find_one({"username": username}, {"_id": 0})
        return d
    except Exception:
        u = _f_users().get(username)
        return {"username": username, **u} if u else None


def create_user(username: str, password: str, role: str = "user") -> dict:
    username = check_username(username)
    check_password(password)
    role = check_role(role)
    if get_user(username) is not None:
        raise ValueError(f"user '{username}' already exists")
    rec = {"username": username, "password": _hash(password),
           "role": role, "created": time.time()}
    db = _db_or_none()
    if db is None:
        users = _f_users()
        users[username] = {k: v for k, v in rec.items() if k != "username"}
        _f_put_users(users)
    else:
        try:
            db.users.insert_one(dict(rec))
        except Exception:
            users = _f_users()
            users[username] = {k: v for k, v in rec.items() if k != "username"}
            _f_put_users(users)
    return public(rec)


def verify(username: str, password: str) -> dict | None:
    u = get_user(username)
    if not u:
        return None
    if not _check(password or "", u.get("password", "")):
        return None
    return public(u)


def set_password(username: str, new_password: str) -> dict:
    username = check_username(username)
    check_password(new_password)
    u = get_user(username)
    if not u:
        raise ValueError(f"user '{username}' not found")
    hashed = _hash(new_password)
    db = _db_or_none()
    updated = False
    if db is not None:
        try:
            db.users.update_one({"username": username}, {"$set": {"password": hashed}})
            updated = True
        except Exception:
            updated = False
    if not updated:
        users = _f_users()
        if username not in users:
            raise ValueError(f"user '{username}' not found")
        users[username]["password"] = hashed
        _f_put_users(users)
    return public(get_user(username))


def set_role(username: str, role: str) -> dict:
    username = check_username(username)
    role = check_role(role)
    u = get_user(username)
    if not u:
        raise ValueError(f"user '{username}' not found")
    if u["role"] == "admin" and role != "admin":
        admins = [x for x in list_users() if x["role"] == "admin"]
        if len(admins) <= 1:
            raise ValueError("cannot demote the last admin")
    db = _db_or_none()
    updated = False
    if db is not None:
        try:
            db.users.update_one({"username": username}, {"$set": {"role": role}})
            updated = True
        except Exception:
            updated = False
    if not updated:
        users = _f_users()
        if username not in users:
            raise ValueError(f"user '{username}' not found")
        users[username]["role"] = role
        _f_put_users(users)
    return public(get_user(username))


def delete_user(username: str):
    username = check_username(username)
    u = get_user(username)
    if not u:
        raise ValueError(f"user '{username}' not found")
    if u["role"] == "admin":
        admins = [x for x in list_users() if x["role"] == "admin"]
        if len(admins) <= 1:
            raise ValueError("cannot delete the last admin")
    db = _db_or_none()
    if db is not None:
        try:
            db.users.delete_one({"username": username})
            db.sessions.delete_many({"username": username})
        except Exception:
            pass
    users = _f_users()
    if username in users:
        del users[username]
        _f_put_users(users)
    sessions = _f_sessions()
    sessions = {t: s for t, s in sessions.items() if s.get("username") != username}
    _f_put_sessions(sessions)
    # NOTE: the deleted user's library (songs/projects/attachments) is kept
    # on disk/Mongo under their owner name — an admin can re-create the
    # account later and the data reappears.


# ------------------------------------------------------------------ sessions ---

def _expiry() -> float:
    return time.time() + SESSION_DAYS * 86400


def create_session(username: str) -> str:
    token = secrets.token_hex(24)
    rec = {"token": token, "username": username, "expires": _expiry()}
    db = _db_or_none()
    if db is None:
        sessions = _f_sessions()
        sessions[token] = {"username": username, "expires": rec["expires"]}
        _f_put_sessions(sessions)
    else:
        try:
            db.sessions.insert_one(dict(rec))
        except Exception:
            sessions = _f_sessions()
            sessions[token] = {"username": username, "expires": rec["expires"]}
            _f_put_sessions(sessions)
    return token


def get_session_user(token: str) -> dict | None:
    """Validate a bearer token -> public user record, or None."""
    if not token:
        return None
    now = time.time()
    username, valid = None, False
    db = _db_or_none()
    if db is not None:
        try:
            s = db.sessions.find_one({"token": token}, {"_id": 0})
            if s and s.get("expires", 0) > now:
                username, valid = s["username"], True
            elif s:
                try:
                    db.sessions.delete_one({"token": token})
                except Exception:
                    pass
        except Exception:
            pass
    if not valid:
        s = _f_sessions().get(token)
        if isinstance(s, dict) and s.get("expires", 0) > now:
            username, valid = s["username"], True
    if not valid:
        return None
    u = get_user(username)
    return public(u) if u else None


def destroy_session(token: str):
    if not token:
        return
    db = _db_or_none()
    if db is not None:
        try:
            db.sessions.delete_one({"token": token})
        except Exception:
            pass
    sessions = _f_sessions()
    if token in sessions:
        del sessions[token]
        _f_put_sessions(sessions)


def destroy_user_sessions(username: str):
    """Log a user out everywhere (used after an admin password reset)."""
    db = _db_or_none()
    if db is not None:
        try:
            db.sessions.delete_many({"username": username})
        except Exception:
            pass
    sessions = _f_sessions()
    sessions = {t: s for t, s in sessions.items() if s.get("username") != username}
    _f_put_sessions(sessions)


# ------------------------------------------------------------------ seeding ---

DEFAULTS = (("admin", "admin123", "admin"), ("user", "user123", "user"))


def seed_defaults() -> list:
    """Create the dummy admin/user accounts on first boot. Returns created names."""
    if list_users():
        return []
    created = []
    for username, password, role in DEFAULTS:
        try:
            create_user(username, password, role)
            created.append(f"{username} ({role})")
        except ValueError:
            pass
    return created
