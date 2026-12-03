"""
mongo_store.py — ReChord persistence: MongoDB primary, local files fallback.

Same data the app already uses, now durable across restarts:
  songs       {owner, name (PK per owner), cho, title, key, updated}
  projects    {owner, name (PK per owner), doc, updated}
  attachments {owner, project, file (PK triple), data, pages, width, height, updated}

Every user owns an isolated session: all functions take an `owner`
(username) and never cross that boundary. If MongoDB is unreachable,
every function falls back to per-user folders:
./songs/<owner>, ./projects/<owner>, ./attachments/<owner>/<project>.

First boot with Mongo up auto-migrates any files on disk into the given
owner (empty collections only — Mongo never gets overwritten by files).

Env:
  MONGO_URL   mongodb://127.0.0.1:27017/  (default)
  RECHORD_DB  rechord                     (default)
"""
from __future__ import annotations

import json
import os
import re
import time
from pathlib import Path

MONGO_URL = os.environ.get("MONGO_URL", os.environ.get("MONGODB_URI", "mongodb://127.0.0.1:27017/"))
DB_NAME = os.environ.get("RECHORD_DB", "RECHORD_DB")

_DIRS = {"songs": None, "projects": None, "attach": None}
_client = None
_db = None
_mongo_tried = False
_mongo_ok = False
_last_error = ""


def configure(songs_dir: Path, projects_dir: Path, attach_dir: Path):
    _DIRS["songs"] = Path(songs_dir)
    _DIRS["projects"] = Path(projects_dir)
    _DIRS["attach"] = Path(attach_dir)


def backend() -> str:
    """'mongo' when MongoDB is reachable, else 'files'."""
    return "mongo" if _db_or_none() is not None else "files"


def display_url() -> str:
    """MONGO_URL with the password masked for logs."""
    return re.sub(r"://([^/:]+):[^@]+@", r"://\1:***@", MONGO_URL)


def mongo_error() -> str:
    _db_or_none()
    return _last_error


def _db_or_none():
    global _client, _db, _mongo_tried, _mongo_ok, _last_error
    if _mongo_tried:
        return _db if _mongo_ok else None
    _mongo_tried = True
    try:
        from pymongo import MongoClient
        _client = MongoClient(MONGO_URL, serverSelectionTimeoutMS=2500)
        _client.admin.command("ping")
        _db = _client[DB_NAME]
        # Per-owner uniqueness: two users may own the same song/set name.
        for coll, spec in (("songs", [("owner", 1), ("name", 1)]),
                           ("projects", [("owner", 1), ("name", 1)]),
                           ("attachments", [("owner", 1), ("project", 1), ("file", 1)])):
            try:
                _db[coll].create_index(spec, unique=True)
            except Exception:
                pass
        # Drop the pre-auth single-user unique indexes so cross-user
        # duplicates are legal (best-effort: missing index is fine).
        for coll in ("songs", "projects"):
            try:
                _db[coll].drop_index("name_1")
            except Exception:
                pass
        try:
            _db.attachments.drop_index("project_1_file_1")
        except Exception:
            pass
        _mongo_ok = True
    except Exception as exc:  # noqa: BLE001 — fallback to files
        _last_error = str(exc)[:160]
        _db = None
        _mongo_ok = False
    return _db if _mongo_ok else None


def _now() -> float:
    return time.time()


# ---------------------------------------------------------------- files ---
# Exact mirrors of the original server.py file logic (fallback path),
# namespaced per owner:  <base>/<owner>/...

_TITLE_RE = re.compile(r"\{title:\s*(.*?)\}", re.S)
_KEY_RE = re.compile(r"\{key:\s*(.*?)\}", re.S)


def _parse_song_meta(text: str, name: str) -> dict:
    title = _TITLE_RE.search(text or "")
    key = _KEY_RE.search(text or "")
    return {"name": name,
            "title": title.group(1).strip() if title else name,
            "key": (key.group(1).strip() if key else "")}


def _odir(base: Path, owner: str | None) -> Path:
    d = base if not owner else (base / owner)
    d.mkdir(parents=True, exist_ok=True)
    return d


def _f_list_songs(owner: str | None) -> list:
    out = []
    base = _odir(_DIRS["songs"], owner)
    for f in sorted(base.glob("*.cho")):
        try:
            text = f.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        out.append(_parse_song_meta(text, f.stem))
    return out


def _f_get_song(owner: str | None, name: str):
    f = _odir(_DIRS["songs"], owner) / (name + ".cho")
    if not f.exists():
        return None
    try:
        return f.read_text(encoding="utf-8")
    except OSError:
        return None


def _f_put_song(owner: str | None, name: str, text: str):
    (_odir(_DIRS["songs"], owner) / (name + ".cho")).write_text(text, encoding="utf-8")


def _f_delete_song(owner: str | None, name: str):
    try:
        (_odir(_DIRS["songs"], owner) / (name + ".cho")).unlink()
    except OSError:
        pass


def _f_list_projects(owner: str | None) -> list:
    out = []
    base = _odir(_DIRS["projects"], owner)
    for f in sorted(base.glob("*.json")):
        try:
            data = json.loads(f.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        entries = data.get("entries", []) if isinstance(data, dict) else []
        out.append({"name": f.stem, "title": data.get("title") or f.stem,
                    "count": len(entries)})
    return out


def _f_get_project(owner: str | None, name: str):
    f = _odir(_DIRS["projects"], owner) / (name + ".json")
    if not f.exists():
        return None
    try:
        return json.loads(f.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def _f_put_project(owner: str | None, name: str, doc: dict):
    (_odir(_DIRS["projects"], owner) / (name + ".json")).write_text(
        json.dumps(doc, ensure_ascii=False, indent=2), encoding="utf-8")


def _f_delete_project(owner: str | None, name: str):
    import shutil
    try:
        (_odir(_DIRS["projects"], owner) / (name + ".json")).unlink()
    except OSError:
        pass
    shutil.rmtree(_odir(_DIRS["attach"], owner) / name, ignore_errors=True)


def _f_attach_info(data: bytes, orig: str, owner: str | None, proj: str) -> dict:
    import uuid
    import pymupdf
    doc = pymupdf.open(stream=data, filetype="pdf")
    if len(doc) < 1:
        raise ValueError("no pages")
    w, h = doc[0].rect.width, doc[0].rect.height
    fname = f"{uuid.uuid4().hex[:12]}_{orig}.pdf"
    attdir = _odir(_DIRS["attach"], owner) / proj
    attdir.mkdir(parents=True, exist_ok=True)
    (attdir / fname).write_bytes(data)
    return {"file": fname, "pages": len(doc),
            "width": round(w, 2), "height": round(h, 2)}


def _f_get_attach_bytes(owner: str | None, proj: str, fname: str):
    f = _odir(_DIRS["attach"], owner) / proj / os.path.basename(fname)
    if not f.is_file():
        return None
    try:
        return f.read_bytes()
    except OSError:
        return None


def _render_page_png(data: bytes, idx: int, dpi: int = 150):
    import pymupdf
    doc = pymupdf.open(stream=data, filetype="pdf")
    if idx >= len(doc):
        raise ValueError("page out of range")
    return doc[idx].get_pixmap(dpi=dpi).tobytes("png")


# ---------------------------------------------------------------- public ---

def _oq(owner: str | None) -> dict:
    """Mongo owner filter. None matches only legacy unowned docs."""
    return {"owner": owner} if owner else {"owner": {"$exists": False}}


def list_songs(owner: str | None = None) -> list:
    db = _db_or_none()
    if db is None:
        return _f_list_songs(owner)
    try:
        return [{"name": d["name"], "title": d.get("title") or d["name"],
                 "key": d.get("key") or ""}
                for d in db.songs.find({**_oq(owner), }, {"_id": 0, "name": 1, "title": 1, "key": 1}).sort("name")]
    except Exception:
        return _f_list_songs(owner)


def get_song(owner: str | None, name: str):
    db = _db_or_none()
    if db is None:
        return _f_get_song(owner, name)
    try:
        d = db.songs.find_one({**_oq(owner), "name": name}, {"_id": 0, "cho": 1})
        return d["cho"] if d else None
    except Exception:
        return _f_get_song(owner, name)


def put_song(owner: str | None, name: str, text: str):
    db = _db_or_none()
    if db is None:
        return _f_put_song(owner, name, text)
    try:
        meta = _parse_song_meta(text, name)
        db.songs.replace_one(
            {**_oq(owner), "name": name},
            {"owner": owner, "name": name, "cho": text, "title": meta["title"],
             "key": meta["key"], "updated": _now()}, upsert=True)
    except Exception:
        _f_put_song(owner, name, text)


def delete_song(owner: str | None, name: str):
    db = _db_or_none()
    if db is None:
        return _f_delete_song(owner, name)
    try:
        db.songs.delete_one({**_oq(owner), "name": name})
    except Exception:
        pass
    _f_delete_song(owner, name)  # keep both backends in sync


def list_projects(owner: str | None = None) -> list:
    db = _db_or_none()
    if db is None:
        return _f_list_projects(owner)
    try:
        out = []
        for d in db.projects.find({**_oq(owner)}, {"_id": 0, "name": 1, "doc": 1}).sort("name"):
            doc = d.get("doc") or {}
            entries = doc.get("entries", []) if isinstance(doc, dict) else []
            out.append({"name": d["name"], "title": doc.get("title") or d["name"],
                        "count": len(entries)})
        return out
    except Exception:
        return _f_list_projects(owner)


def get_project(owner: str | None, name: str):
    db = _db_or_none()
    if db is None:
        return _f_get_project(owner, name)
    try:
        d = db.projects.find_one({**_oq(owner), "name": name}, {"_id": 0, "doc": 1})
        return d["doc"] if d else None
    except Exception:
        return _f_get_project(owner, name)


def put_project(owner: str | None, name: str, doc: dict):
    db = _db_or_none()
    if db is None:
        return _f_put_project(owner, name, doc)
    try:
        db.projects.replace_one(
            {**_oq(owner), "name": name},
            {"owner": owner, "name": name, "doc": doc, "updated": _now()}, upsert=True)
    except Exception:
        _f_put_project(owner, name, doc)


def delete_project(owner: str | None, name: str):
    db = _db_or_none()
    if db is None:
        return _f_delete_project(owner, name)
    try:
        db.projects.delete_one({**_oq(owner), "name": name})
        db.attachments.delete_many({**_oq(owner), "project": name})
    except Exception:
        pass
    _f_delete_project(owner, name)


def put_attach(owner: str | None, proj: str, orig: str, data: bytes) -> dict:
    """Store an attached PDF; returns {file, pages, width, height} (no bytes)."""
    db = _db_or_none()
    if db is None:
        info = _f_attach_info(data, orig, owner, proj)
        return {"file": info["file"], "pages": info["pages"],
                "width": info["width"], "height": info["height"]}
    try:
        from bson import Binary
        import pymupdf
        import uuid
        doc = pymupdf.open(stream=data, filetype="pdf")
        if len(doc) < 1:
            raise ValueError("no pages")
        fname = f"{uuid.uuid4().hex[:12]}_{orig}.pdf"
        db.attachments.replace_one(
            {**_oq(owner), "project": proj, "file": fname},
            {"owner": owner, "project": proj, "file": fname, "data": Binary(data),
             "pages": len(doc), "width": round(doc[0].rect.width, 2),
             "height": round(doc[0].rect.height, 2), "updated": _now()},
            upsert=True)
        info = {"file": fname, "pages": len(doc),
                "width": round(doc[0].rect.width, 2),
                "height": round(doc[0].rect.height, 2)}
    except Exception as exc:
        if isinstance(exc, (ValueError, ImportError)):
            raise
        info = _f_attach_info(data, orig, owner, proj)
        info = {"file": info["file"], "pages": info["pages"],
                "width": info["width"], "height": info["height"]}
        return info
    # Mirror to disk too (cheap, keeps the old folder usable as a backup).
    try:
        attdir = _odir(_DIRS["attach"], owner) / proj
        attdir.mkdir(parents=True, exist_ok=True)
        (attdir / info["file"]).write_bytes(data)
    except OSError:
        pass
    return info


def get_attach_png(owner: str | None, proj: str, fname: str, idx: int) -> bytes | None:
    """Render one attached-PDF page to PNG (for the set preview)."""
    db = _db_or_none()
    data = None
    if db is not None:
        try:
            d = db.attachments.find_one(
                {**_oq(owner), "project": proj, "file": os.path.basename(fname)},
                {"_id": 0, "data": 1})
            if d:
                data = bytes(d["data"])
        except Exception:
            data = None
    if data is None:
        data = _f_get_attach_bytes(owner, proj, fname)
    if data is None:
        return None
    return _render_page_png(bytes(data), idx)


def gc_attaches(owner: str | None, proj: str, keep: set):
    db = _db_or_none()
    if db is not None:
        try:
            db.attachments.delete_many(
                {**_oq(owner), "project": proj, "file": {"$nin": sorted(keep)}})
        except Exception:
            pass
    # File mirror GC (same as before).
    try:
        attdir = _odir(_DIRS["attach"], owner) / proj
        if attdir.is_dir():
            for f in attdir.glob("*.pdf"):
                if f.name not in keep:
                    f.unlink()
    except OSError:
        pass


def claim_unowned(owner: str):
    """Give pre-auth (owner-less) Mongo docs to `owner` (first admin boot)."""
    db = _db_or_none()
    if db is None:
        return {"songs": 0, "projects": 0, "attachments": 0}
    moved = {"songs": 0, "projects": 0, "attachments": 0}
    try:
        for coll, key in (("songs", "songs"), ("projects", "projects"),
                          ("attachments", "attachments")):
            r = db[coll].update_many({"owner": {"$exists": False}}, {"$set": {"owner": owner}})
            moved[key] = r.modified_count
    except Exception:
        pass
    return moved


def adopt_root_files(owner: str):
    """Move pre-auth root-level files into the owner's folders (files backend).

    Only moves when the owner's folder lacks that name — never overwrites.
    Idempotent: re-running is a no-op once the roots are empty.
    """
    import shutil
    if _DIRS["songs"] is None:
        return
    try:
        sdir = _odir(_DIRS["songs"], owner)
        for f in _DIRS["songs"].glob("*.cho"):
            if f.parent == sdir:
                continue
            dest = sdir / f.name
            if not dest.exists():
                shutil.move(str(f), str(dest))
        pdir = _odir(_DIRS["projects"], owner)
        for f in _DIRS["projects"].glob("*.json"):
            if f.parent == pdir:
                continue
            dest = pdir / f.name
            if not dest.exists():
                shutil.move(str(f), str(dest))
        adir = _odir(_DIRS["attach"], owner)
        for sub in _DIRS["attach"].iterdir():
            if not sub.is_dir() or sub == adir or sub.name == owner:
                continue
            # Skip other users' folders (contain a marker) — only adopt
            # legacy project dirs (which hold PDFs directly).
            if (sub / ".owner").exists():
                continue
            dest = adir / sub.name
            if dest.exists():
                continue
            shutil.move(str(sub), str(dest))
        (sdir / ".owner").write_text(owner, encoding="utf-8")
    except OSError:
        pass


def migrate_from_disk(owner: str | None = None) -> dict:
    """One-way rescue: copy on-disk files into EMPTY Mongo collections.

    Returns counts. Never overwrites Mongo data. With an owner, migrates
    that owner's folders (falling back to the legacy roots for the first
    admin boot).
    """
    moved = {"songs": 0, "projects": 0, "attachments": 0}
    db = _db_or_none()
    if db is None:
        return moved
    try:
        src_owner = owner
        if owner and not list_songs(owner) and not _f_list_songs(owner):
            # First admin boot: the library still sits in the legacy roots.
            src_owner = None
        if db.songs.count_documents({**_oq(owner)}) == 0:
            for item in _f_list_songs(src_owner):
                text = _f_get_song(src_owner, item["name"])
                if text is not None:
                    put_song(owner, item["name"], text)
                    moved["songs"] += 1
        if db.projects.count_documents({**_oq(owner)}) == 0:
            for item in _f_list_projects(src_owner):
                doc = _f_get_project(src_owner, item["name"])
                if isinstance(doc, dict):
                    put_project(owner, item["name"], doc)
                    moved["projects"] += 1
        if db.attachments.count_documents({**_oq(owner)}) == 0:
            base = _odir(_DIRS["attach"], src_owner)
            if base.is_dir():
                for projdir in base.iterdir():
                    if not projdir.is_dir():
                        continue
                    for f in projdir.glob("*.pdf"):
                        try:
                            put_attach(owner, projdir.name, f.stem, f.read_bytes())
                            moved["attachments"] += 1
                        except (OSError, ValueError):
                            continue
    except Exception:
        pass
    return moved
