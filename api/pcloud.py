"""
/api/pcloud.py — pCloud (via the official pCloud MCP server) for the Vercel
deployment (serverless). Mirrors the local server.py endpoints:

  GET    /api/pcloud/status              -> ?op=status
  POST   /api/pcloud/connect             -> ?op=connect      {url, opened:false}
  GET    /api/pcloud/callback?code=&state= -> ?op=callback   (HTML page)
  POST   /api/pcloud/disconnect          -> ?op=disconnect
  GET    /api/pcloud/tools               -> ?op=tools
  POST   /api/pcloud/call                -> ?op=call          {tool, args}
  POST   /api/pcloud/search              -> ?op=search        {q}
  POST   /api/pcloud/fetch               -> ?op=fetch         {ref}

Differences from local:
  * Tokens live per-user in Mongo (`pcloud_tokens`) instead of `.pcloud.json`
    (serverless has no persistent disk, and users must not share accounts).
  * The OAuth callback is https://<deployment>/api/pcloud/callback (derived
    from the request Host), not http://127.0.0.1:8765/….
  * connect returns {url} for the browser to open itself (no webbrowser).

Requires MONGO_URL/MONGODB_URI (same database as api/store.py). Every op
except callback needs a login (Bearer token or rechord_token cookie);
search/fetch/call/tools/disconnect work for any logged-in user on their
OWN pCloud connection.
"""
import json
import os
import sys
import time
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)),
                               "..", "chordsheet"))
from pcloud_mcp import PcloudMCP, PcloudAuthError  # noqa: E402

DB_NAME = os.environ.get("RECHORD_DB", "RECHORD_DB")
SESSION_DAYS = int(os.environ.get("RECHORD_SESSION_DAYS", "7"))

_client = None


def _db():
    global _client
    url = os.environ.get("MONGO_URL", os.environ.get("MONGODB_URI", ""))
    if not url:
        raise RuntimeError("storage not configured (set MONGO_URL)")
    if _client is None:
        from pymongo import MongoClient
        _client = MongoClient(url, serverSelectionTimeoutMS=8000)
        _client.admin.command("ping")
        _client[DB_NAME].pcloud_tokens.create_index("username", unique=True)
    return _client[DB_NAME]


class MongoPcloud(PcloudMCP):
    """PcloudMCP with per-user token storage in Mongo instead of a file."""

    def __init__(self, redirect_uri, db, username):
        super().__init__(redirect_uri, token_file=None)
        self.db = db
        self.username = username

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

    def disconnect(self):
        try:
            self.db.pcloud_tokens.delete_one({"username": self.username})
        except Exception:
            pass
        self._session_id = None


# ------------------------------------------------------------------ helpers ---

_SHEET_EXTS = {".pdf", ".txt", ".cho", ".chopro", ".pro", ".crd",
               ".md", ".text", ".doc", ".docx"}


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
    if not u:
        return None
    return {"username": u["username"], "role": u.get("role", "user"),
            "created": u.get("created", 0)}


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


def _pcloud_search(mc, query, max_tools=3):
    """Heuristic search over the MCP tools (capped for serverless timeouts)."""
    tools = mc.tools()
    names = [t.get("name", "") for t in tools if isinstance(t, dict)]
    if not names:
        return {"results": [], "tools": [],
                "note": "No tools exposed — reconnect pCloud."}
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


class handler(BaseHTTPRequestHandler):
    server_version = "ReChordPcloud/1.0"

    # -- plumbing -------------------------------------------------------
    def _send(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _send_html(self, code, html: str):
        body = html.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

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

    def _redirect_uri(self):
        host = (self.headers.get("Host", "") or
                self.headers.get("x-forwarded-host", "")).strip()
        proto = (self.headers.get("x-forwarded-proto", "") or "https").strip()
        if proto not in ("http", "https"):
            proto = "https"
        return f"{proto}://{host}/api/pcloud/callback"

    def _need_user(self, db):
        user = _session_user(db, _bearer(self))
        if user is None:
            self._send(401, {"error": "not signed in"})
            return None
        return user

    def _mc(self, db, username):
        mc = MongoPcloud(self._redirect_uri(), db, username)
        # A fresh deployment URL invalidates the registered redirect_uri —
        # re-register instead of failing the OAuth dance.
        try:
            data = mc._load()
            if (data.get("client_id") and data.get("redirect_uri") and
                    data["redirect_uri"] != self._redirect_uri()):
                data.pop("client_id", None)
                data.pop("client_secret", None)
                mc._save(data)
        except Exception:
            pass
        return mc

    # -- routing ---------------------------------------------------------
    def do_GET(self):
        try:
            db = _db()
        except Exception as exc:
            return self._send(501, {"error": str(exc)})
        q = self._qs()
        op = (q.get("op", [""])[0] or "").strip()
        try:
            if op == "status":
                user = self._need_user(db)
                if user is None:
                    return
                return self._send(200, self._mc(db, user["username"]).status())
            if op == "tools":
                user = self._need_user(db)
                if user is None:
                    return
                try:
                    return self._send(200, {"tools": self._mc(db, user["username"]).tools()})
                except PcloudAuthError as exc:
                    return self._send(400, {"error": str(exc)})
                except Exception as exc:
                    return self._send(400, {"error": str(exc)})
            if op == "callback":
                code = q.get("code", [""])[0]
                state = q.get("state", [""])[0]
                err = q.get("error", [""])[0]
                try:
                    if err:
                        raise RuntimeError(f"pCloud said: {err}")
                    # The browser redirect carries no login header, but the
                    # sign-in cookie usually arrives (Lax allows top-level
                    # GET). Fall back to the pending-state record.
                    username = None
                    me = _session_user(db, _bearer(self))
                    if me:
                        username = me["username"]
                    if username is None and state:
                        doc = db.pcloud_tokens.find_one(
                            {"data.pending.state": state}, {"_id": 0, "username": 1})
                        if doc:
                            username = doc["username"]
                    if not username:
                        raise RuntimeError("Sign in to ReChord first, then connect pCloud.")
                    self._mc(db, username).exchange(code, state)
                    page = ("<h2>ReChord is connected to pCloud &#9989;</h2>"
                            "<p>You can close this tab and go back to ReChord.</p>")
                except Exception as exc:
                    page = (f"<h2>Connection failed</h2><p>{exc}</p>"
                            "<p>Close this tab and retry in ReChord.</p>")
                return self._send_html(
                    200, "<!doctype html><html><body style='font-family:sans-serif;"
                         f"padding:40px'>{page}</body></html>")
            return self._send(404, {"error": "unknown op"})
        except Exception as exc:  # noqa: BLE001
            return self._send(500, {"error": f"pcloud failed: {exc}"})

    def do_POST(self):
        try:
            db = _db()
        except Exception as exc:
            return self._send(501, {"error": str(exc)})
        q = self._qs()
        op = (q.get("op", [""])[0] or "").strip()
        try:
            if op == "connect":
                user = self._need_user(db)
                if user is None:
                    return
                try:
                    import secrets as _secrets
                    mc = self._mc(db, user["username"])
                    url = mc.authorize_url(_secrets.token_hex(12))
                    data = mc._load()
                    data["redirect_uri"] = self._redirect_uri()
                    mc._save(data)
                except Exception as exc:
                    return self._send(400, {"error": str(exc)})
                # opened:false → the browser opens the URL itself
                # (serverless can't pop a browser like the local server).
                return self._send(200, {"url": url, "opened": False})
            if op == "disconnect":
                user = self._need_user(db)
                if user is None:
                    return
                try:
                    self._mc(db, user["username"]).disconnect()
                except Exception as exc:
                    return self._send(400, {"error": str(exc)})
                return self._send(200, {"ok": True})
            # Everything below needs the user's own pCloud connection.
            user = self._need_user(db)
            if user is None:
                return
            mc = self._mc(db, user["username"])
            payload = self._json_body()
            if op == "call":
                if payload is None:
                    return self._send(400, {"error": "invalid JSON"})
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
                    return self._send(200, conv(res))
                except PcloudAuthError as exc:
                    return self._send(400, {"error": str(exc)})
                except Exception as exc:
                    return self._send(400, {"error": str(exc)})
            if op == "search":
                if payload is None:
                    return self._send(400, {"error": "invalid JSON"})
                try:
                    return self._send(200, _pcloud_search(mc, payload.get("q", "")))
                except PcloudAuthError as exc:
                    return self._send(400, {"error": str(exc)})
                except Exception as exc:
                    return self._send(400, {"error": str(exc)})
            if op == "fetch":
                if payload is None:
                    return self._send(400, {"error": "invalid JSON"})
                try:
                    return self._send(200, _pcloud_fetch(mc, payload.get("ref", {})))
                except PcloudAuthError as exc:
                    return self._send(400, {"error": str(exc)})
                except Exception as exc:
                    return self._send(400, {"error": str(exc)})
            return self._send(404, {"error": "unknown op"})
        except Exception as exc:  # noqa: BLE001
            return self._send(500, {"error": f"pcloud failed: {exc}"})
