"""test_store_vercel.py — exercise api/store.py (the Vercel function) over real
HTTP through socketpair, against a throwaway Mongo database.

Covers: lazy seed, login/logout/me, per-user storage isolation, admin
user management, 401/403/400 paths, and the 501 no-Mongo fallback.
"""
import importlib.util
import json
import os
import socket
import threading

os.environ["RECHORD_DB"] = "__rechord_vercel_test"
os.environ.setdefault("MONGO_URL", "mongodb://127.0.0.1:27017/")
# local throwaway db (same engine the deployment will use)

spec = importlib.util.spec_from_file_location(
    "vercel_store",
    os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "api", "store.py"))
store = importlib.util.module_from_spec(spec)
spec.loader.exec_module(store)

PASS, FAIL = 0, 0


def check(name, cond, extra=""):
    global PASS, FAIL
    if cond:
        PASS += 1
        print(f"  PASS  {name}")
    else:
        FAIL += 1
        print(f"  FAIL  {name}  {extra}")


def call(method, path, body=None, token=None, raw_body=None):
    """One HTTP exchange with the handler; returns (status, headers, payload)."""
    if body is not None and raw_body is None:
        raw_body = json.dumps(body).encode()
        ctype = "application/json"
    else:
        raw_body = raw_body or b""
        ctype = "application/octet-stream"
    client, server = socket.socketpair()

    def run():
        try:
            store.handler(server, ("127.0.0.1", 0), None)
        except Exception:
            pass

    t = threading.Thread(target=run, daemon=True)
    t.start()
    head = [f"{method} {path} HTTP/1.1", "Host: x",
            f"Content-Length: {len(raw_body)}",
            "Connection: close",
            f"Content-Type: {ctype}"]
    if token:
        head.append(f"Authorization: Bearer {token}")
    client.sendall(("\r\n".join(head) + "\r\n\r\n").encode() + raw_body)
    # No TCPServer here to close the socket, so frame by Content-Length.
    client.settimeout(15)
    buf = b""
    while b"\r\n\r\n" not in buf:
        chunk = client.recv(65536)
        if not chunk:
            break
        buf += chunk
    h, _, rest = buf.partition(b"\r\n\r\n")
    lines = h.decode("utf-8", "replace").split("\r\n")
    status = int(lines[0].split()[1])
    length = 0
    for ln in lines[1:]:
        if ln.lower().startswith("content-length:"):
            length = int(ln.split(":", 1)[1].strip())
    body = rest
    while len(body) < length:
        chunk = client.recv(65536)
        if not chunk:
            break
        body += chunk
    t.join(timeout=10)
    client.close()
    try:
        payload = json.loads(body.decode("utf-8") or "null")
    except ValueError:
        payload = body.decode("utf-8", "replace")
    return status, lines, payload


db = store._db()
for coll in ("songs", "projects", "attachments", "users", "sessions"):
    db[coll].delete_many({})
store._client = None  # force re-init so the empty-users seed path runs
print("== lazy seed on first boot ==")
s, _, me = call("GET", "/api/store.py?op=auth-me")
check("auth-me without token -> 401", s == 401, (s, me))
s, _, data = call("POST", "/api/store.py?op=auth-login",
                  body={"username": "admin", "password": "admin123"})
check("seeded admin can log in", s == 200 and data["user"]["role"] == "admin", (s, data))
t_admin = data["token"]
s, _, data = call("POST", "/api/store.py?op=auth-login",
                  body={"username": "user", "password": "user123"})
check("seeded user can log in", s == 200 and data["user"]["role"] == "user", (s, data))
t_user = data["token"]
s, _, users = call("GET", "/api/store.py?op=admin-users", token=t_admin)
check("seed created admin+user", s == 200 and len(users["users"]) == 2, (s, users))

print("== storage requires login, isolated per user ==")
s, _, _ = call("GET", "/api/store.py?op=songs")
check("songs without token -> 401", s == 401, s)
s, _, songs = call("GET", "/api/store.py?op=songs", token=t_user)
check("user songs start empty", s == 200 and songs == {"songs": []}, (s, songs))
s, _, _ = call("PUT", "/api/store.py?op=song&name=Hello",
               token=t_user, raw_body=b"{title: Hello}\nHi [C]there")
check("user PUT song", s == 200, s)
s, _, got = call("GET", "/api/store.py?op=song&name=Hello", token=t_user)
check("user GET own song (text/plain)", s == 200 and "Hi" in got, (s, got))
s, _, _ = call("GET", "/api/store.py?op=song&name=Hello", token=t_admin)
check("admin cannot read user song", s == 404, s)
s, _, _ = call("PUT", "/api/store.py?op=project&name=Set1", token=t_user,
               body={"title": "Set1", "entries": []})
check("user PUT project", s == 200, s)
s, _, projs = call("GET", "/api/store.py?op=projects", token=t_admin)
check("admin project list hides user set", s == 200 and projs == {"projects": []}, (s, projs))

print("== admin APIs ==")
s, _, _ = call("GET", "/api/store.py?op=admin-users", token=t_user)
check("user list users -> 403", s == 403, s)
s, _, data = call("POST", "/api/store.py?op=admin-create", token=t_admin,
                  body={"username": "zoe", "password": "zoezoe12", "role": "user"})
check("admin creates zoe", s == 200, (s, data))
s, _, data = call("POST", "/api/store.py?op=auth-login",
                  body={"username": "zoe", "password": "zoezoe12"})
check("zoe login works", s == 200, (s, data))
t_zoe = data["token"]
s, _, _ = call("POST", "/api/store.py?op=admin-reset", token=t_admin,
               body={"username": "user", "new_password": "temp9999"})
check("admin resets user pw", s == 200, s)
s, _, _ = call("POST", "/api/store.py?op=auth-login",
               body={"username": "user", "password": "user123"})
check("old user pw dead", s == 401, s)
s, _, data = call("POST", "/api/store.py?op=auth-login",
                  body={"username": "user", "password": "temp9999"})
check("new user pw works", s == 200, s)
t_user = data["token"]  # old sessions were destroyed
s, _, _ = call("GET", "/api/store.py?op=songs", token=t_zoe)
check("zoe sees only own (empty) songs", s == 200, s)
s, _, _ = call("POST", "/api/store.py?op=auth-password", token=t_zoe,
               body={"current_password": "zoezoe12", "new_password": "zoe0000"})
check("zoe self password change", s == 200, s)
s, _, _ = call("DELETE", "/api/store.py?op=admin-delete&name=zoe", token=t_zoe)
check("non-admin delete -> 403", s == 403, s)
s, _, _ = call("DELETE", "/api/store.py?op=admin-delete&name=zoe", token=t_admin)
check("admin deletes zoe", s == 200, s)
s, _, _ = call("DELETE", "/api/store.py?op=admin-delete&name=admin", token=t_admin)
check("cannot delete self", s == 400, s)

print("== logout + cookie fallback ==")
s, hdrs, _ = call("POST", "/api/store.py?op=auth-login",
                  body={"username": "admin", "password": "admin123"})
cookie = next((h for h in hdrs if h.lower().startswith("set-cookie")), "")
check("login sets cookie", "rechord_token=" in cookie, hdrs)
s, _, me = call("GET", "/api/store.py?op=auth-me", token=t_admin)
check("auth-me with token", s == 200 and me["user"]["username"] == "admin", (s, me))
s, _, _ = call("POST", "/api/store.py?op=auth-logout", token=t_admin)
check("logout ok", s == 200, s)
s, _, _ = call("GET", "/api/store.py?op=auth-me", token=t_admin)
check("token dead after logout", s == 401, s)
t_admin = call("POST", "/api/store.py?op=auth-login",
               body={"username": "admin", "password": "admin123"})[2]["token"]

print("== cleanup ==")
s, _, _ = call("POST", "/api/store.py?op=admin-reset", token=t_admin,
               body={"username": "user", "new_password": "user123"})
check("user pw restored", s == 200, s)
for coll in ("songs", "projects", "attachments", "users", "sessions"):
    db[coll].delete_many({})

print("\n== pcloud on serverless (per-user tokens, no real pCloud calls) ==")
store._client = None
store._db()  # reconnect + reseed admin/user after cleanup wipe
# fresh logins (password was restored to user123 in cleanup above)
t_admin = call("POST", "/api/store.py?op=auth-login",
               body={"username": "admin", "password": "admin123"})[2]["token"]
t_user = call("POST", "/api/store.py?op=auth-login",
              body={"username": "user", "password": "user123"})[2]["token"]
import importlib.util as _ilu
_spec2 = _ilu.spec_from_file_location(
    "vercel_pcloud",
    os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "api", "pcloud.py"))
pc = _ilu.module_from_spec(_spec2)
_spec2.loader.exec_module(pc)


def pcall(method, path, body=None, token=None, raw_body=None):
    if body is not None and raw_body is None:
        raw_body = json.dumps(body).encode()
        ctype = "application/json"
    else:
        raw_body = raw_body or b""
        ctype = "application/octet-stream"
    client, server = socket.socketpair()

    def run():
        try:
            pc.handler(server, ("127.0.0.1", 0), None)
        except Exception:
            pass
    t = threading.Thread(target=run, daemon=True)
    t.start()
    head = [f"{method} {path} HTTP/1.1", "Host: x",
            f"Content-Length: {len(raw_body)}",
            "Connection: close",
            f"Content-Type: {ctype}"]
    if token:
        head.append(f"Authorization: Bearer {token}")
    client.sendall(("\r\n".join(head) + "\r\n\r\n").encode() + raw_body)
    client.settimeout(15)
    buf = b""
    while b"\r\n\r\n" not in buf:
        chunk = client.recv(65536)
        if not chunk:
            break
        buf += chunk
    h, _, rest = buf.partition(b"\r\n\r\n")
    lines = h.decode("utf-8", "replace").split("\r\n")
    status = int(lines[0].split()[1])
    length = 0
    for ln in lines[1:]:
        if ln.lower().startswith("content-length:"):
            length = int(ln.split(":", 1)[1].strip())
    payload = rest
    while len(payload) < length:
        chunk = client.recv(65536)
        if not chunk:
            break
        payload += chunk
    t.join(timeout=10)
    client.close()
    ctype_res = ""
    for ln in lines[1:]:
        if ln.lower().startswith("content-type:"):
            ctype_res = ln.split(":", 1)[1].strip()
    if "application/json" in ctype_res:
        try:
            return status, json.loads(payload.decode("utf-8") or "null")
        except ValueError:
            return status, payload.decode("utf-8", "replace")
    return status, payload.decode("utf-8", "replace")


s, data = pcall("GET", "/api/pcloud.py?op=status")
check("pcloud status anon -> 401", s == 401, (s, data))
s, data = pcall("GET", "/api/pcloud.py?op=status", token=t_user)
check("pcloud status no token -> connected:false",
      s == 200 and data.get("connected") is False, (s, data))
s, data = pcall("POST", "/api/pcloud.py?op=connect")
check("pcloud connect anon -> 401", s == 401, (s, data))
s, data = pcall("POST", "/api/pcloud.py?op=search", token=t_user,
                body={"q": "amazing"})
check("pcloud search unconnected -> 400", s == 400, (s, data))
s, data = pcall("POST", "/api/pcloud.py?op=fetch", token=t_user,
                body={"ref": {}})
check("pcloud fetch unconnected -> 400", s == 400, (s, data))
s, data = pcall("POST", "/api/pcloud.py?op=call", token=t_user,
                body={"tool": "x", "args": {}})
check("pcloud call unconnected -> 400", s == 400, (s, data))
s, data = pcall("GET", "/api/pcloud.py?op=callback&code=z&state=z")
check("pcloud callback bad state -> failed page (200 html)",
      s == 200 and "Connection failed" in str(data), (s, str(data)[:120]))
# per-user token isolation: fake a stored token for admin only
pdb = pc._db()
pdb.pcloud_tokens.delete_many({})
pdb.pcloud_tokens.insert_one({"username": "admin",
                              "data": {"access_token": "x", "expires_at": 9999999999}})
s, data = pcall("GET", "/api/pcloud.py?op=status", token=t_admin)
check("pcloud token visible to its owner", s == 200 and data.get("connected") is True,
      (s, data))
s, data = pcall("GET", "/api/pcloud.py?op=status", token=t_user)
check("pcloud token invisible to other user", s == 200 and data.get("connected") is False,
      (s, data))
s, data = pcall("POST", "/api/pcloud.py?op=disconnect", token=t_admin)
check("pcloud disconnect ok", s == 200, (s, data))
s, data = pcall("GET", "/api/pcloud.py?op=status", token=t_admin)
check("pcloud disconnected afterwards", s == 200 and data.get("connected") is False,
      (s, data))
# callback user resolution via pending state (no login cookie)
pdb.pcloud_tokens.insert_one({"username": "user",
                              "data": {"pending": {"state": "abc123", "verifier": "v"}}})
s, data = pcall("GET", "/api/pcloud.py?op=callback&code=c&state=abc123")
check("callback finds user via pending state (fails only at exchange)",
      s == 200 and ("Connection failed" in str(data) and "Sign in" not in str(data)),
      (s, str(data)[:160]))
pdb.pcloud_tokens.delete_many({})
print("== 501 without MONGO_URL ==")
saved = os.environ.pop("MONGO_URL", None)
saved2 = os.environ.pop("MONGODB_URI", None)
store._client = None
s, _, data = call("GET", "/api/store.py?op=songs")
check("no mongo -> 501 storage not configured",
      s == 501 and "storage not configured" in str(data), (s, data))
s, _, data = call("GET", "/api/store.py?op=auth-me")
check("auth-me without mongo -> 501 (guest fallback)", s == 501, (s, data))
if saved:
    os.environ["MONGO_URL"] = saved
if saved2:
    os.environ["MONGODB_URI"] = saved2

print(f"\n{PASS} passed, {FAIL} failed")
raise SystemExit(1 if FAIL else 0)
