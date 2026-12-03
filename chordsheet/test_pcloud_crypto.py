"""test_pcloud_crypto.py — AES-256-GCM token encryption (pcloud_crypto.py) +
integration with the file store (pcloud_mcp) and the serverless Mongo
store (api/pcloud.py MongoPcloud).

Run from chordsheet/:  python test_pcloud_crypto.py
"""
import base64
import importlib.util
import json
import os
import secrets
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import pcloud_crypto as pc
from pcloud_crypto import UndecryptableError

PASS, FAIL = 0, 0


def check(name, cond, extra=""):
    global PASS, FAIL
    if cond:
        PASS += 1
        print(f"  PASS  {name}")
    else:
        FAIL += 1
        print(f"  FAIL  {name}  {extra}")


SAVED_KEY = os.environ.get("PCLOUD_KEY")
KEY_A = base64.b64encode(secrets.token_bytes(32)).decode()
KEY_B = base64.b64encode(secrets.token_bytes(32)).decode()


def set_key(k):
    if k is None:
        os.environ.pop("PCLOUD_KEY", None)
    else:
        os.environ["PCLOUD_KEY"] = k


print("== key handling ==")
set_key(None)
check("no key -> status off", pc.key_status() == "off")
check("no key -> key_bytes None", pc.key_bytes() is None)
set_key("not-base64!!!")
check("bad base64 -> status invalid", pc.key_status() == "invalid")
try:
    pc.key_bytes()
    check("bad base64 -> ValueError", False)
except ValueError:
    check("bad base64 -> ValueError", True)
set_key(base64.b64encode(b"short").decode())
check("wrong length -> status invalid", pc.key_status() == "invalid")
set_key(KEY_A)
check("good key -> status on", pc.key_status() == "on")

print("== plaintext legacy mode (no key) ==")
set_key(None)
tok = {"access_token": "secret-abc", "refresh_token": "r-xyz"}
check("protect passthrough without key", pc.protect(tok) == tok)
check("unprotect legacy passthrough", pc.unprotect(tok) == tok)
check("unprotect non-dict -> {}", pc.unprotect(None) == {})

print("== encrypted roundtrip ==")
set_key(KEY_A)
sealed = pc.protect(tok)
check("sealed has enc marker", sealed.get("enc") == "v1" and "blob" in sealed, sealed)
blob_text = json.dumps(sealed)
check("no plaintext secret in blob", "secret-abc" not in blob_text and "r-xyz" not in blob_text)
check("roundtrip decrypts", pc.unprotect(sealed) == tok)

print("== wrong key / tamper ==")
set_key(KEY_B)
try:
    pc.unprotect(sealed)
    check("wrong key raises", False)
except UndecryptableError:
    check("wrong key raises", True)
set_key(KEY_A)
tampered = dict(sealed)
raw = bytearray(base64.b64decode(tampered["blob"]))
raw[-1] ^= 1
tampered["blob"] = base64.b64encode(bytes(raw)).decode()
try:
    pc.unprotect(tampered)
    check("tampered blob raises", False)
except UndecryptableError:
    check("tampered blob raises", True)
set_key(None)
try:
    pc.unprotect(sealed)
    check("missing key raises", False)
except UndecryptableError:
    check("missing key raises", True)

print("== file store integration (pcloud_mcp) ==")
import tempfile
from pcloud_mcp import PcloudMCP

tmp = os.path.join(tempfile.mkdtemp(), "tok.json")
mc = PcloudMCP("http://x/cb", token_file=tmp)
set_key(KEY_A)
mc._save({"access_token": "file-secret", "pending": {"state": "s"}})
on_disk = json.load(open(tmp))
check("file holds enc blob, not secret",
      on_disk.get("enc") == "v1" and "file-secret" not in json.dumps(on_disk), on_disk)
check("file load roundtrips", mc._load() == {"access_token": "file-secret", "pending": {"state": "s"}})
# legacy plaintext file still readable, upgrades on save
json.dump({"access_token": "legacy-plain"}, open(tmp, "w"))
check("legacy file loads", mc._load() == {"access_token": "legacy-plain"})
mc._save(mc._load())
on_disk2 = json.load(open(tmp))
check("legacy upgraded to enc on save", on_disk2.get("enc") == "v1", on_disk2)
# clobber guard: encrypted on disk + key removed -> save must refuse
set_key(None)
try:
    mc._save({"access_token": "new-stuff"})
    check("clobber guard refuses", False)
except UndecryptableError:
    check("clobber guard refuses", True)
check("blob untouched after refused save", json.load(open(tmp)).get("enc") == "v1")
check("unreadable store reads as disconnected", mc._load() == {})

print("== serverless Mongo store integration (api/pcloud) ==")
os.environ.setdefault("MONGO_URL", "mongodb://127.0.0.1:27017/")
os.environ["RECHORD_DB"] = "__pcloud_crypto_test"
spec = importlib.util.spec_from_file_location(
    "vercel_pcloud_crypto",
    os.path.join(HERE, "..", "api", "pcloud.py"))
vpc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(vpc)
mdb = vpc._db()
mdb.pcloud_tokens.delete_many({})
set_key(KEY_A)
mmc = vpc.MongoPcloud("https://app/cb", mdb, "alice")
mmc._save({"access_token": "mongo-secret", "refresh_token": "rr"})
doc = mdb.pcloud_tokens.find_one({"username": "alice"})
check("mongo holds enc blob",
      doc and doc["data"].get("enc") == "v1", doc["data"] if doc else None)
check("mongo blob has no plaintext secret",
      doc and "mongo-secret" not in json.dumps(doc["data"]))
check("mongo load roundtrips",
      mmc._load() == {"access_token": "mongo-secret", "refresh_token": "rr"})
# other user isolated + legacy plaintext doc readable
mdb.pcloud_tokens.insert_one({"username": "bob", "data": {"access_token": "bob-plain"}})
bmc = vpc.MongoPcloud("https://app/cb", mdb, "bob")
check("legacy mongo doc loads", bmc._load() == {"access_token": "bob-plain"})
bmc._save(bmc._load())
doc2 = mdb.pcloud_tokens.find_one({"username": "bob"})
check("legacy mongo doc upgraded", doc2["data"].get("enc") == "v1")
mdb.pcloud_tokens.delete_many({})

if SAVED_KEY is None:
    os.environ.pop("PCLOUD_KEY", None)
else:
    os.environ["PCLOUD_KEY"] = SAVED_KEY

print(f"\n{PASS} passed, {FAIL} failed")
raise SystemExit(1 if FAIL else 0)
