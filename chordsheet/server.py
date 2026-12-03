"""
ReChord — local server. No frameworks, no internet required.

    python server.py            # then open http://127.0.0.1:8765

Serves the web app, stores songs (ChordPro) and projects in MongoDB
(falls back to ./songs, ./projects, ./attachments files when MongoDB is
unreachable), and extracts positioned text from PDFs with PyMuPDF
(pip install pymupdf pymongo). Binds to 127.0.0.1 only: nothing is
reachable from the network.

Persistence: with MongoDB up, everything survives restarts. Without it,
the server keeps the old session-only behaviour — songs/projects/
attachments are wiped on startup (set CHORDSHEET_EPHEMERAL=0 to keep
files on disk).
"""
from __future__ import annotations

import json
import os
import re
import tempfile
import threading
import time
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import urllib.parse
import urllib.request
from urllib.parse import parse_qs, unquote, urlparse

ROOT = Path(__file__).resolve().parent
WEB = ROOT / "web"
SONGS = ROOT / "songs"
SONGS.mkdir(exist_ok=True)
PROJECTS = ROOT / "projects"
PROJECTS.mkdir(exist_ok=True)
ATTACH = ROOT / "attachments"
ATTACH.mkdir(exist_ok=True)
import mongo_store
import auth_store
mongo_store.configure(SONGS, PROJECTS, ATTACH)
PORT = int(os.environ.get("CHORDSHEET_PORT", "8765"))
OCR_SERVICE = os.environ.get("OCR_SERVICE_URL", "http://127.0.0.1:8766")
OCR_DPI = int(os.environ.get("OCR_DPI", "200"))

# Async OCR jobs: POST /api/ocr-pdf (or the auto fallback in /api/pdf) starts
# one and returns {job}; the browser polls GET /api/ocr-job for 0-100%
# progress while the worker forwards to the OCR service's own job queue.
OCR_JOBS = {}
OCR_JOBS_LOCK = threading.Lock()


def _ocr_job_new():
    import uuid
    jid = uuid.uuid4().hex[:12]
    with OCR_JOBS_LOCK:
        OCR_JOBS[jid] = {"status": "queued", "progress": 0, "stage": "queued",
                         "result": None, "error": None}
    return jid


def _ocr_job_set(jid, **kw):
    with OCR_JOBS_LOCK:
        if jid in OCR_JOBS:
            OCR_JOBS[jid].update(kw)


def _ocr_job_get(jid):
    with OCR_JOBS_LOCK:
        job = OCR_JOBS.get(jid)
        return dict(job) if job else None


def _ocr_service_call(path, data=None, timeout=30):
    import urllib.request
    req = urllib.request.Request(OCR_SERVICE + path, data=data, method="GET" if data is None else "POST")
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def _run_ocr_job(jid, data, dpi):
    """Forward a PDF to the OCR service and mirror its 0-100% progress."""
    try:
        _ocr_job_set(jid, status="working", progress=1, stage="contacting OCR service")
        try:
            started = _ocr_service_call(f"/ocr-async?dpi={dpi}", data=data, timeout=60)
            svc = (started or {}).get("job")
            if not svc:
                raise RuntimeError("bad OCR service response")
        except Exception as exc:
            raise RuntimeError("OCR service is not running. "
                               "Start it with chordsheet\\start-ocr.bat, then retry.") from exc
        _ocr_job_set(jid, stage="queued on OCR service")
        deadline = time.time() + 3600
        while True:
            if time.time() > deadline:
                raise RuntimeError("OCR timed out after 60 minutes")
            time.sleep(2)
            try:
                st = _ocr_service_call(f"/ocr-job?id={svc}", timeout=30)
            except Exception:
                continue  # transient network blip; keep polling
            _ocr_job_set(jid, progress=st.get("progress", 0),
                         stage="OCR: " + st.get("stage", "working"))
            if st.get("status") == "done":
                _ocr_job_set(jid, status="done", progress=100, stage="done",
                             result=st.get("result"))
                print(f"  [ocr] job {jid} done")
                return
            if st.get("status") == "error":
                raise RuntimeError(st.get("error") or "OCR failed")
    except Exception as exc:
        _ocr_job_set(jid, status="error", stage="failed", error=str(exc))
        print(f"  [ocr] job {jid} failed: {exc}")

def _bearer_token(handler) -> str:
    """Bearer token from the Authorization header or the login cookie."""
    auth = handler.headers.get("Authorization", "") or ""
    if auth.lower().startswith("bearer "):
        return auth[7:].strip()
    cookie = handler.headers.get("Cookie", "") or ""
    for part in cookie.split(";"):
        k, _, v = part.strip().partition("=")
        if k.strip() == "rechord_token" and v.strip():
            return v.strip()
    return ""


def _current_user(handler):
    """Public user record for the request token, or None."""
    return auth_store.get_session_user(_bearer_token(handler))


def _require_user(handler):
    """Send 401 unless logged in; returns the user dict."""
    user = _current_user(handler)
    if user is None:
        handler.json({"error": "not signed in"}, 401)
        return None
    return user


def _require_admin(handler):
    """Send 401/403 unless an admin is logged in; returns the user dict."""
    user = _current_user(handler)
    if user is None:
        handler.json({"error": "not signed in"}, 401)
        return None
    if user.get("role") != "admin":
        handler.json({"error": "admin only"}, 403)
        return None
    return user


MIME = {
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


def safe_name(name: str) -> str:
    name = re.sub(r"[^A-Za-z0-9 _\-'.()&]", "", name).strip().strip(".")
    return name[:120] or "Untitled"


class Handler(BaseHTTPRequestHandler):
    server_version = "ReChord/1.0"

    def log_message(self, fmt, *args):  # quieter console
        print("  " + fmt % args)

    # ------------------------------ helpers ------------------------------
    def send(self, code, body=b"", ctype="text/plain; charset=utf-8"):
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def json(self, obj, code=200):
        self.send(code, json.dumps(obj, ensure_ascii=False), "application/json; charset=utf-8")

    def body(self) -> bytes:
        return self.rfile.read(int(self.headers.get("Content-Length", 0) or 0))

    # ------------------------------ routing ------------------------------
    def do_GET(self):
        path = unquote(urlparse(self.path).path)
        if path == "/api/auth/me":
            user = _current_user(self)
            if user is None:
                return self.json({"error": "not signed in"}, 401)
            return self.json({"user": user})
        if path == "/api/admin/users":
            admin = _require_admin(self)
            if admin is None:
                return None
            return self.json({"users": auth_store.list_users()})
        if path == "/api/projects":
            user = _require_user(self)
            if user is None:
                return None
            out = [{"name": p["name"], "title": p["title"], "count": p["count"]}
                   for p in mongo_store.list_projects(user["username"])]
            return self.json({"projects": out})
        if path.startswith("/api/project/"):
            user = _require_user(self)
            if user is None:
                return None
            doc = mongo_store.get_project(user["username"], safe_name(path[len("/api/project/"):]))
            if doc is None:
                return self.json({"error": "not found"}, 404)
            return self.send(200, json.dumps(doc, ensure_ascii=False), "application/json; charset=utf-8")
        if path == "/api/songs":
            user = _require_user(self)
            if user is None:
                return None
            return self.json({"songs": mongo_store.list_songs(user["username"])})
        if path.startswith("/api/song/"):
            user = _require_user(self)
            if user is None:
                return None
            text = mongo_store.get_song(user["username"], safe_name(path[len("/api/song/"):]))
            if text is None:
                return self.json({"error": "not found"}, 404)
            return self.send(200, text, "text/plain; charset=utf-8")
        if path == "/api/health":
            return self.json({"ok": True})
        if path == "/api/pcloud/status":
            user = _require_user(self)
            if user is None:
                return None
            try:
                from pcloud_mcp import PcloudMCP
                mc = PcloudMCP(_pcloud_redirect())
                return self.json(mc.status())
            except Exception as exc:
                return self.json({"connected": False, "error": str(exc)})
        if path == "/api/pcloud/callback":
            qs = parse_qs(urlparse(self.path).query)
            code, state = qs.get("code", [""])[0], qs.get("state", [""])[0]
            err = qs.get("error", [""])[0]
            try:
                from pcloud_mcp import PcloudMCP
                if err:
                    raise RuntimeError(f"pCloud said: {err}")
                PcloudMCP(_pcloud_redirect()).exchange(code, state)
                page = ("<h2>ReChord is connected to pCloud &#9989;</h2>"
                        "<p>You can close this tab and go back to ReChord.</p>")
            except Exception as exc:
                page = f"<h2>Connection failed</h2><p>{exc}</p><p>Close this tab and retry in ReChord.</p>"
            return self.send(200, f"<!doctype html><html><body style='font-family:sans-serif;padding:40px'>{page}</body></html>",
                             "text/html; charset=utf-8")
        if path == "/api/pcloud/tools":
            user = _require_user(self)
            if user is None:
                return None
            try:
                from pcloud_mcp import PcloudMCP
                mc = PcloudMCP(_pcloud_redirect())
                return self.json({"tools": mc.tools()})
            except Exception as exc:
                return self.json({"error": str(exc)}, 400)
        if path.startswith("/api/attach/"):
            user = _require_user(self)
            if user is None:
                return None
            # /api/attach/<project>/<file>?page=i  -> rendered PNG of that PDF page
            parts = path[len("/api/attach/"):].split("/")
            if len(parts) != 2:
                return self.json({"error": "bad attach path"}, 404)
            proj = safe_name(parts[0])
            fname = os.path.basename(unquote(parts[1]))
            if not fname.endswith(".pdf"):
                return self.json({"error": "bad attach path"}, 404)
            try:
                qi = parse_qs(urlparse(self.path).query).get("page", ["0"])[0]
                idx = max(0, int(qi))
                png = mongo_store.get_attach_png(user["username"], proj, fname, idx)
                if png is None:
                    return self.json({"error": "not found"}, 404)
                return self.send(200, png, "image/png")
            except ImportError:
                return self.json({"error": "PyMuPDF is not installed. Run:  python -m pip install pymupdf"}, 500)
            except (ValueError, RuntimeError) as exc:
                return self.json({"error": f"could not render page: {exc}"}, 500)
        if path == "/api/ocr-job":
            user = _require_user(self)
            if user is None:
                return None
            jid = parse_qs(urlparse(self.path).query).get("id", [""])[0]
            job = _ocr_job_get(jid)
            if job is None:
                return self.json({"error": "unknown job"}, 404)
            out = {"status": job["status"], "progress": job["progress"],
                   "stage": job["stage"]}
            if job["status"] == "done":
                out["result"] = job["result"]
            if job["status"] == "error":
                out["error"] = job["error"]
            return self.json(out)
        # static files
        rel = "index.html" if path in ("/", "") else path.lstrip("/")
        target = (WEB / rel).resolve()
        if not str(target).startswith(str(WEB.resolve())) or not target.is_file():
            return self.send(404, "Not found")
        return self.send(200, target.read_bytes(), MIME.get(target.suffix, "application/octet-stream"))

    def do_PUT(self):
        path = unquote(urlparse(self.path).path)
        if path.startswith("/api/project/"):
            user = _require_user(self)
            if user is None:
                return None
            name = safe_name(path[len("/api/project/"):])
            data = self.body()
            try:
                parsed = json.loads(data.decode("utf-8"))
                if not isinstance(parsed.get("entries"), list):
                    raise ValueError("entries must be a list")
            except (ValueError, UnicodeDecodeError) as exc:
                return self.json({"error": f"invalid project: {exc}"}, 400)
            mongo_store.put_project(user["username"], name, parsed)
            # Garbage-collect attachments no longer referenced by the set.
            keep = {e.get("file") for e in parsed["entries"]
                    if isinstance(e, dict) and e.get("type") == "pdf" and e.get("file")}
            mongo_store.gc_attaches(user["username"], name, keep)
            return self.json({"ok": True, "name": name})
        if path.startswith("/api/song/"):
            user = _require_user(self)
            if user is None:
                return None
            name = safe_name(path[len("/api/song/"):])
            text = self.body().decode("utf-8")
            mongo_store.put_song(user["username"], name, text)
            return self.json({"ok": True, "name": name})
        self.send(404, "Not found")

    def do_DELETE(self):
        path = unquote(urlparse(self.path).path)
        if path.startswith("/api/admin/users/"):
            admin = _require_admin(self)
            if admin is None:
                return None
            target = unquote(path[len("/api/admin/users/"):])
            if target == admin["username"]:
                return self.json({"error": "cannot delete your own account"}, 400)
            try:
                auth_store.delete_user(target)
            except ValueError as exc:
                return self.json({"error": str(exc)}, 400)
            return self.json({"ok": True})
        if path.startswith("/api/project/"):
            user = _require_user(self)
            if user is None:
                return None
            name = safe_name(path[len("/api/project/"):])
            mongo_store.delete_project(user["username"], name)
            return self.json({"ok": True})
        if path.startswith("/api/song/"):
            user = _require_user(self)
            if user is None:
                return None
            mongo_store.delete_song(user["username"], safe_name(path[len("/api/song/"):]))
            return self.json({"ok": True})
        self.send(404, "Not found")

    def do_POST(self):
        path = unquote(urlparse(self.path).path)
        if path == "/api/auth/login":
            try:
                payload = json.loads(self.body().decode("utf-8") or "{}")
            except ValueError:
                return self.json({"error": "invalid JSON"}, 400)
            user = auth_store.verify(payload.get("username", ""), payload.get("password", ""))
            if user is None:
                return self.json({"error": "wrong username or password"}, 401)
            token = auth_store.create_session(user["username"])
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Set-Cookie", f"rechord_token={token}; HttpOnly; SameSite=Lax; Path=/")
            body = json.dumps({"token": token, "user": user}, ensure_ascii=False).encode()
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)
            return
        if path == "/api/auth/logout":
            auth_store.destroy_session(_bearer_token(self))
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Set-Cookie", "rechord_token=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0")
            body = b'{"ok": true}'
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)
            return
        if path == "/api/auth/password":
            user = _require_user(self)
            if user is None:
                return None
            try:
                payload = json.loads(self.body().decode("utf-8") or "{}")
            except ValueError:
                return self.json({"error": "invalid JSON"}, 400)
            full = auth_store.get_user(user["username"])
            if not auth_store.verify(user["username"], payload.get("current_password", "")):
                return self.json({"error": "current password is wrong"}, 403)
            try:
                auth_store.set_password(user["username"], payload.get("new_password", ""))
            except ValueError as exc:
                return self.json({"error": str(exc)}, 400)
            return self.json({"ok": True})
        if path == "/api/admin/users":
            admin = _require_admin(self)
            if admin is None:
                return None
            try:
                payload = json.loads(self.body().decode("utf-8") or "{}")
            except ValueError:
                return self.json({"error": "invalid JSON"}, 400)
            try:
                created = auth_store.create_user(payload.get("username", ""),
                                                 payload.get("password", ""),
                                                 payload.get("role", "user"))
            except ValueError as exc:
                return self.json({"error": str(exc)}, 400)
            return self.json({"user": created})
        if path == "/api/admin/reset-password":
            admin = _require_admin(self)
            if admin is None:
                return None
            try:
                payload = json.loads(self.body().decode("utf-8") or "{}")
            except ValueError:
                return self.json({"error": "invalid JSON"}, 400)
            try:
                target = auth_store.check_username(payload.get("username", ""))
                auth_store.set_password(target, payload.get("new_password", ""))
            except ValueError as exc:
                return self.json({"error": str(exc)}, 400)
            auth_store.destroy_user_sessions(target)  # force re-login everywhere
            return self.json({"ok": True})
        if path == "/api/admin/set-role":
            admin = _require_admin(self)
            if admin is None:
                return None
            try:
                payload = json.loads(self.body().decode("utf-8") or "{}")
            except ValueError:
                return self.json({"error": "invalid JSON"}, 400)
            try:
                updated = auth_store.set_role(payload.get("username", ""),
                                              payload.get("role", "user"))
            except ValueError as exc:
                return self.json({"error": str(exc)}, 400)
            return self.json({"user": updated})
        if path == "/api/attach":
            user = _require_user(self)
            if user is None:
                return None
            # Raw PDF attached to a project, stored unmodified for set printing.
            proj = safe_name(parse_qs(urlparse(self.path).query).get("project", [""])[0])
            if not proj:
                return self.json({"error": "missing ?project="}, 400)
            data = self.body()
            if not data:
                return self.json({"error": "empty upload"}, 400)
            try:
                import pymupdf  # noqa: F401 — version check only
            except ImportError:
                return self.json({"error": "PyMuPDF is not installed. Run:  python -m pip install pymupdf"}, 500)
            try:
                orig = safe_name(self.headers.get("X-Filename", "scan").rsplit(".", 1)[0]) or "scan"
                info = mongo_store.put_attach(user["username"], proj, orig, data)
            except Exception as exc:
                return self.json({"error": f"Could not read this PDF: {exc}"}, 400)
            return self.json(info)
        if path == "/api/pdf":
            user = _require_user(self)
            if user is None:
                return None
            data = self.body()
            if not data:
                return self.json({"error": "empty upload"}, 400)
            try:
                from pdf_extract import extract
            except ImportError:
                return self.json({"error": "PyMuPDF is not installed. Run:  python -m pip install pymupdf"}, 500)
            tmp = tempfile.NamedTemporaryFile(suffix=".pdf", delete=False)
            try:
                tmp.write(data)
                tmp.close()
                result = extract(tmp.name)
                # Scanned/image-only PDF: no text layer. Fall back to the
                # local Unlimited-OCR-2 service, which returns the same
                # positioned-lines shape so pdfimport.js works unchanged.
                try:
                    from ocr_unlimited import needs_ocr
                except ImportError:
                    needs_ocr = None
                if needs_ocr is not None and needs_ocr(result):
                    print("  [pdf] text layer too thin, queueing OCR job…")
                    jid = _ocr_job_new()
                    threading.Thread(target=_run_ocr_job, args=(jid, data, OCR_DPI),
                                     daemon=True).start()
                    return self.json({"ocr_job": jid}, 202)
                return self.json(result)
            except Exception as exc:  # malformed / scanned PDFs
                return self.json({"error": f"Could not read this PDF: {exc}"}, 500)
            finally:
                try:
                    os.unlink(tmp.name)
                except OSError:
                    pass
        if path == "/api/ocr-pdf":
            user = _require_user(self)
            if user is None:
                return None
            # Manual forced-OCR: queue the PDF for the Muse-Spark OCR service.
            # Returns {job} immediately; poll GET /api/ocr-job for progress.
            data = self.body()
            if not data:
                return self.json({"error": "empty upload"}, 400)
            jid = _ocr_job_new()
            print(f"  [ocr-pdf] forced OCR job {jid} queued…")
            threading.Thread(target=_run_ocr_job, args=(jid, data, OCR_DPI),
                             daemon=True).start()
            return self.json({"job": jid}, 202)
        if path == "/api/pcloud/connect":
            user = _require_user(self)
            if user is None:
                return None
            try:
                from pcloud_mcp import PcloudMCP
                import secrets as _secrets
                state = _secrets.token_hex(12)
                url = PcloudMCP(_pcloud_redirect()).authorize_url(state)
                print(f"  [pcloud] opening browser for OAuth…")
                threading.Timer(0.5, lambda: webbrowser.open(url)).start()
                return self.json({"url": url, "opened": True})
            except Exception as exc:
                return self.json({"error": str(exc)}, 400)
        if path == "/api/pcloud/disconnect":
            user = _require_user(self)
            if user is None:
                return None
            try:
                from pcloud_mcp import PcloudMCP
                PcloudMCP(_pcloud_redirect()).disconnect()
                return self.json({"ok": True})
            except Exception as exc:
                return self.json({"error": str(exc)}, 400)
        if path == "/api/pcloud/call":
            user = _require_user(self)
            if user is None:
                return None
            try:
                payload = json.loads(self.body().decode("utf-8") or "{}")
            except ValueError:
                return self.json({"error": "invalid JSON"}, 400)
            try:
                from pcloud_mcp import PcloudMCP
                res = PcloudMCP(_pcloud_redirect()).call_tool(
                    payload.get("tool", ""), payload.get("args", {}))
                return self.json(_pcloud_jsonable(res))
            except Exception as exc:
                return self.json({"error": str(exc)}, 400)
        if path == "/api/pcloud/search":
            user = _require_user(self)
            if user is None:
                return None
            try:
                payload = json.loads(self.body().decode("utf-8") or "{}")
            except ValueError:
                return self.json({"error": "invalid JSON"}, 400)
            try:
                from pcloud_mcp import PcloudMCP
                out = _pcloud_search(
                    PcloudMCP(_pcloud_redirect()), payload.get("q", ""))
                return self.json(out)
            except Exception as exc:
                return self.json({"error": str(exc)}, 400)
        if path == "/api/pcloud/fetch":
            user = _require_user(self)
            if user is None:
                return None
            try:
                payload = json.loads(self.body().decode("utf-8") or "{}")
            except ValueError:
                return self.json({"error": "invalid JSON"}, 400)
            try:
                from pcloud_mcp import PcloudMCP
                out = _pcloud_fetch(
                    PcloudMCP(_pcloud_redirect()), payload.get("ref", {}))
                return self.json(out)
            except Exception as exc:
                return self.json({"error": str(exc)}, 400)
        self.send(404, "Not found")


def _pcloud_redirect():
    return f"http://127.0.0.1:{PORT}/api/pcloud/callback"


def _pcloud_jsonable(res):
    """MCP tool results are content blocks; pass them through as plain JSON."""
    def conv(x):
        if isinstance(x, (str, int, float, bool)) or x is None:
            return x
        if isinstance(x, dict):
            return {str(k): conv(v) for k, v in x.items()}
        if isinstance(x, (list, tuple)):
            return [conv(v) for v in x]
        return str(x)
    return conv(res)


_SHEET_EXTS = {".pdf", ".txt", ".cho", ".chopro", ".pro", ".crd",
                ".md", ".text", ".doc", ".docx"}


def _pcloud_texts(res):
    """Collect every text payload out of an MCP tools/call result."""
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
    """Heuristically pull file entries out of a search/list tool result."""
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


def _pcloud_search(mc, query):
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
    for tool in scored[:6]:
        for args in ({"query": query, "limit": 50}, {"q": query}, {"name": query},
                     {"filename": query}, {"path": "/", "query": query}):
            if tool in tried:
                continue
            try:
                res = mc.call_tool(tool, args)
            except Exception as exc:
                last_err = str(exc)
                if "validat" in last_err.lower() or "param" in last_err.lower() or "argument" in last_err.lower():
                    continue  # wrong arg shape — try the next shape
                tried.append(tool)
                break
            entries = _pcloud_entries(res)
            return {"results": entries, "tools": names, "via": {"tool": tool, "args": args}}
    return {"results": [], "tools": names,
            "note": f"No search tool matched ({last_err or 'no file entries'}). "
                      f"Tools seen: {', '.join(names[:12])}"}


def _pcloud_fetch(mc, ref):
    """Fetch one file's bytes.

    Proven path (the MCP server exposes no raw download tool):
      create_file_public_link -> getpublinkdownload (no-auth REST) -> bytes.
    The public link stays on the file afterwards (link expiry is a Premium
    feature) — the caller tells the user where to remove it.
    """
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
            with urllib.request.urlopen(req, timeout=30) as r:
                info = json.loads(r.read().decode("utf-8"))
            if info.get("result") == 0 and info.get("hosts") and info.get("path"):
                dl = "https://" + info["hosts"][0] + info["path"]
                break
        except Exception:
            continue
    if not dl:
        raise RuntimeError("pCloud link created but the download host did not answer.")
    req = urllib.request.Request(dl, headers={"User-Agent": "ReChord/1.0"})
    with urllib.request.urlopen(req, timeout=180) as r:
        blob = r.read()
    if len(blob) < 100:
        raise RuntimeError("Download came back empty — retry the import.")
    return {"name": name, "data": _b64.b64encode(blob).decode(),
            "ext": ("." + name.rsplit(".", 1)[-1].lower()) if "." in name else "",
            "link_note": (f"pCloud public link #{linkid} was created for this import "
                            "(link expiry needs Premium). Remove it under pCloud → Public links.")
            if linkid else ""}


def _wipe_session():
    """Delete uploaded/session files so the next login starts empty."""
    import shutil
    for folder in (SONGS, PROJECTS, ATTACH):
        try:
            for f in folder.iterdir():
                try:
                    if f.is_dir() and not f.is_symlink():
                        shutil.rmtree(f)
                    else:
                        f.unlink()
                except OSError:
                    pass
        except OSError:
            pass


def main():
    created = auth_store.seed_defaults()
    if created:
        print(f"Users created: {', '.join(created)}")
        print("  demo logins: admin / admin123 (admin) | user / user123 (user)")
        # First boot: hand the pre-auth library to the admin account so the
        # existing songs/sets stay visible (in their own isolated session).
        claimed = mongo_store.claim_unowned("admin")
        if any(claimed.values()):
            print(f"  claimed pre-auth Mongo docs for admin: {claimed}")
        mongo_store.adopt_root_files("admin")
    else:
        users = auth_store.list_users()
        print(f"Users: {', '.join(u['username'] + ' (' + u['role'] + ')' for u in users)}")
    try:
        from pcloud_crypto import key_status
        ks = key_status()
    except ImportError:
        ks = "off"
    if ks == "on":
        print("pCloud token encryption: ON (AES-256-GCM via PCLOUD_KEY)")
    elif ks == "invalid":
        print("WARNING: PCLOUD_KEY is set but invalid (need base64 of 32 bytes) —"
              " pCloud connect will fail until it is fixed.")
    else:
        print("WARNING: PCLOUD_KEY not set — pCloud tokens are stored in PLAINTEXT."
              " Set PCLOUD_KEY to encrypt them.")
    store = mongo_store.backend()
    if store == "mongo":
        moved = mongo_store.migrate_from_disk("admin")
        print(f"Storage: MongoDB '{mongo_store.DB_NAME}' ({mongo_store.display_url()})")
        if moved["songs"] or moved["projects"] or moved["attachments"]:
            print(f"  migrated from disk: {moved['songs']} songs, "
                  f"{moved['projects']} projects, {moved['attachments']} attachments")
        print("  persistence ON — restarts keep your library and sets.")
    else:
        print(f"Storage: local files (MongoDB unreachable: {mongo_store.mongo_error()})")
        if os.environ.get("CHORDSHEET_EPHEMERAL", "1") == "1":
            _wipe_session()
            print("  ephemeral session mode: songs/projects/attachments wiped.")
        else:
            print("  persistence ON (files kept: CHORDSHEET_EPHEMERAL=0).")
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    url = f"http://127.0.0.1:{PORT}"
    print(f"ReChord running at {url}   (Ctrl+C to stop)")
    print(f"Songs folder: {SONGS}")
    if os.environ.get("CHORDSHEET_NO_BROWSER") != "1":
        threading.Timer(0.8, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nBye.")


if __name__ == "__main__":
    main()
