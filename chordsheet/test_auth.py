"""test_auth.py — end-to-end check of ReChord login, roles and per-user isolation.

Run while the server is up:  python test_auth.py  (CHORDSHEET_PORT respected)
Restores the dummy `user` password to `user123` at the end.
"""
import json
import os
import urllib.parse
import urllib.request

BASE = f"http://127.0.0.1:{os.environ.get('CHORDSHEET_PORT', '8765')}"
PASS, FAIL = 0, 0


def req(method, path, token=None, body=None, raw=False):
    data = None
    headers = {}
    # quote each path segment so names with spaces work
    head, sep, tail = path.partition("?")
    head = "/".join(urllib.parse.quote(s, safe="") for s in head.split("/"))
    path = head + (sep + tail if sep else "")
    if body is not None:
        if isinstance(body, (dict, list)):
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
        else:
            data = body
    if token:
        headers["Authorization"] = "Bearer " + token
    r = urllib.request.Request(BASE + path, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(r) as resp:
            payload = resp.read()
    except urllib.error.HTTPError as e:
        return e.code, (e.read() or b"").decode("utf-8", "replace")
    if raw:
        return 200, payload
    try:
        return 200, json.loads(payload.decode("utf-8") or "null")
    except ValueError:
        return 200, payload.decode("utf-8", "replace")


def check(name, cond, extra=""):
    global PASS, FAIL
    if cond:
        PASS += 1
        print(f"  PASS  {name}")
    else:
        FAIL += 1
        print(f"  FAIL  {name}  {extra}")


def login(username, password):
    code, data = req("POST", "/api/auth/login",
                     body={"username": username, "password": password})
    assert code == 200, f"login {username}: {code} {data}"
    return data["token"]


print("== anonymous access is blocked ==")
for m, p, b in [("GET", "/api/songs", None), ("GET", "/api/projects", None),
                ("GET", "/api/song/Gratitude", None),
                ("GET", "/api/project/0612", None),
                ("GET", "/api/auth/me", None),
                ("GET", "/api/admin/users", None),
                ("PUT", "/api/song/X", b"x"),
                ("PUT", "/api/project/X", {"title": "X", "entries": []}),
                ("DELETE", "/api/song/X", None),
                ("DELETE", "/api/project/X", None),
                ("POST", "/api/attach?project=X", b"zzz"),
                ("POST", "/api/pdf", b"zzz"),
                ("POST", "/api/ocr-pdf", b"zzz"),
                ("GET", "/api/ocr-job?id=nope", None)]:
    code, _ = req(m, p, body=b)
    check(f"{m} {p} -> 401", code == 401, f"got {code}")

code, _ = req("POST", "/api/auth/login",
              body={"username": "admin", "password": "wrongpw"})
check("wrong password -> 401", code == 401, f"got {code}")

print("== logins + seeded accounts ==")
t_admin = login("admin", "admin123")
t_user = login("user", "user123")
code, me = req("GET", "/api/auth/me", token=t_admin)
check("admin me.role == admin", code == 200 and me["user"]["role"] == "admin", me)
code, me = req("GET", "/api/auth/me", token=t_user)
check("user me.role == user", code == 200 and me["user"]["role"] == "user", me)

print("== admin keeps the pre-auth library ==")
code, songs = req("GET", "/api/songs", token=t_admin)
check("admin songs >= 5", code == 200 and len(songs["songs"]) >= 5, songs)
code, projs = req("GET", "/api/projects", token=t_admin)
check("admin projects >= 1", code == 200 and len(projs["projects"]) >= 1, projs)

print("== user starts with an empty isolated session ==")
code, songs = req("GET", "/api/songs", token=t_user)
check("user songs empty", code == 200 and songs["songs"] == [], songs)
code, projs = req("GET", "/api/projects", token=t_user)
check("user projects empty", code == 200 and projs["projects"] == [], projs)
code, _ = req("GET", "/api/song/Gratitude", token=t_user)
check("user cannot read admin song", code == 404, f"got {code}")
code, _ = req("GET", "/api/project/0612", token=t_user)
check("user cannot read admin project", code == 404, f"got {code}")

print("== user creates content; admin cannot see it ==")
user_song = "{title: User Song}\n{key: G}\n\nHello [G]world\n"
code, _ = req("PUT", "/api/song/User Song", token=t_user, body=user_song.encode())
check("user PUT song", code == 200, f"got {code}")
code, _ = req("PUT", "/api/project/UserSet", token=t_user,
              body={"title": "UserSet", "entries": [{"song": "User Song", "key": "G"}]})
check("user PUT project", code == 200, f"got {code}")
code, songs = req("GET", "/api/songs", token=t_user)
check("user sees own song", code == 200 and any(s["name"] == "User Song" for s in songs["songs"]), songs)
code, _ = req("GET", "/api/song/User Song", token=t_admin)
check("admin cannot read user song", code == 404, f"got {code}")
code, _ = req("GET", "/api/project/UserSet", token=t_admin)
check("admin cannot read user project", code == 404, f"got {code}")
code, projs = req("GET", "/api/projects", token=t_admin)
check("admin project list hides user set",
      code == 200 and all(p["name"] != "UserSet" for p in projs["projects"]), projs)

print("== same name in two accounts stays separate ==")
code, _ = req("PUT", "/api/song/Shared", token=t_admin, body=b"{title: A}\nA [C]one")
check("admin PUT Shared", code == 200, f"got {code}")
code, _ = req("PUT", "/api/song/Shared", token=t_user, body=b"{title: U}\nU [G]two")
check("user PUT Shared", code == 200, f"got {code}")
_, a = req("GET", "/api/song/Shared", token=t_admin, raw=False)
_, u = req("GET", "/api/song/Shared", token=t_user, raw=False)
check("Shared differs per user", a != u, f"{a!r} vs {u!r}")

print("== non-admin is fenced out of admin APIs ==")
for m, p, b in [("GET", "/api/admin/users", None),
                ("POST", "/api/admin/users", {"username": "z", "password": "zzzzzz"}),
                ("POST", "/api/admin/reset-password", {"username": "x", "new_password": "yyyyyy"}),
                ("POST", "/api/admin/set-role", {"username": "x", "role": "user"}),
                ("DELETE", "/api/admin/users/admin", None)]:
    code, _ = req(m, p, token=t_user, body=b)
    check(f"user {m} {p} -> 403", code == 403, f"got {code}")

print("== admin user management ==")
code, data = req("POST", "/api/admin/users", token=t_admin,
                 body={"username": "alice", "password": "alice123", "role": "user"})
check("admin creates alice", code == 200 and data["user"]["role"] == "user", (code, data))
t_alice = login("alice", "alice123")
check("alice can log in", bool(t_alice))
code, data = req("POST", "/api/admin/users", token=t_admin,
                 body={"username": "alice", "password": "alice123"})
check("duplicate username rejected", code == 400, (code, data))
code, data = req("POST", "/api/admin/users", token=t_admin,
                 body={"username": "bad name!", "password": "alice123"})
check("bad username rejected", code == 400, (code, data))
code, data = req("POST", "/api/admin/users", token=t_admin,
                 body={"username": "shorty", "password": "123"})
check("short password rejected", code == 400, (code, data))
code, users = req("GET", "/api/admin/users", token=t_admin)
names = [u["username"] for u in (users.get("users") or [])] if code == 200 else []
check("user list has admin/user/alice",
      code == 200 and set(("admin", "user", "alice")) <= set(names), users)
check("password hashes never leak",
      code == 200 and all("password" not in u for u in users["users"]), users)

print("== admin password reset ==")
code, _ = req("POST", "/api/admin/reset-password", token=t_admin,
              body={"username": "user", "new_password": "temp456"})
check("reset user password", code == 200, f"got {code}")
code, _ = req("POST", "/api/auth/login",
              body={"username": "user", "password": "user123"})
check("old password stops working", code == 401, f"got {code}")
t_user = login("user", "temp456")
check("new password works", bool(t_user))

print("== self-service password change ==")
code, _ = req("POST", "/api/auth/password", token=t_alice,
              body={"current_password": "nope", "new_password": "alice999"})
check("wrong current rejected", code == 403, f"got {code}")
code, _ = req("POST", "/api/auth/password", token=t_alice,
              body={"current_password": "alice123", "new_password": "alice999"})
check("alice changes own password", code == 200, f"got {code}")
t_alice = login("alice", "alice999")
check("alice new password works", bool(t_alice))

print("== last-admin guardrails ==")
code, _ = req("DELETE", "/api/admin/users/admin", token=t_admin)
check("cannot delete own account", code == 400, f"got {code}")
code, _ = req("POST", "/api/admin/set-role", token=t_admin,
              body={"username": "admin", "role": "user"})
check("cannot demote last admin", code == 400, f"got {code}")

print("== delete + logout ==")
code, _ = req("DELETE", "/api/admin/users/alice", token=t_admin)
check("admin deletes alice", code == 200, f"got {code}")
code, _ = req("POST", "/api/auth/login",
              body={"username": "alice", "password": "alice999"})
check("deleted alice cannot log in", code == 401, f"got {code}")
code, _ = req("POST", "/api/auth/logout", token=t_alice)
check("logout ok", code == 200, f"got {code}")

print("== cleanup: restore dummy password ==")
code, _ = req("POST", "/api/admin/reset-password", token=t_admin,
              body={"username": "user", "new_password": "user123"})
check("user password restored", code == 200, f"got {code}")
t_user = login("user", "user123")
code, _ = req("DELETE", "/api/song/User Song", token=t_user)
check("cleanup user song", code == 200, f"got {code}")
code, _ = req("DELETE", "/api/project/UserSet", token=t_user)
check("cleanup user project", code == 200, f"got {code}")
code, _ = req("DELETE", "/api/song/Shared", token=t_admin)
check("cleanup admin Shared", code == 200, f"got {code}")
code, _ = req("DELETE", "/api/song/Shared", token=t_user)
check("cleanup user Shared", code == 200, f"got {code}")
code, songs = req("GET", "/api/songs", token=t_user)
check("user empty again", code == 200 and songs["songs"] == [], songs)

print(f"\n{ PASS} passed, {FAIL} failed")
raise SystemExit(1 if FAIL else 0)
