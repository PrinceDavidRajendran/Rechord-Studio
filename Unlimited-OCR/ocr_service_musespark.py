#!/usr/bin/env python3
"""Muse-Spark OCR micro-service — drop-in replacement for ocr_service.py.

Same HTTP API on 127.0.0.1:8766 so chordsheet/server.py works UNCHANGED:
  GET  /health     -> {ok, model_loaded, device, model}
  POST /ocr        -> PDF bytes in, {"pages": [...], "ocr": true} out (sync)
  POST /ocr-async  -> {job} immediately; poll GET /ocr-job?id=
  DELETE /ocr-job?id= -> forget a finished job

Difference: instead of loading Baidu Unlimited-OCR-2 on CUDA, each PDF page
is rendered to PNG and transcribed by the multimodal model
`opencode-go/muse-spark-1.3-contributor` via the opencode subscription
(`opencode run -m <model> -f page.png`). No GPU needed.

Positions: the LLM returns text only, so layout comes from the PROMPT's
position rules (leading spaces = indent, inner gaps = chord columns, blank
lines = vertical gaps), converted to x0/xs/y in text_to_pages().
"""
from __future__ import annotations

import io
import json
import os
import sys
import tempfile
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT.parent / "chordsheet"))
from musespark_ocr import MODEL, text_to_pages, transcribe_image  # noqa: E402

PORT = int(os.environ.get("OCR_PORT", "8766"))
DPI = int(os.environ.get("OCR_DPI", "200"))
JOB_TTL = int(os.environ.get("OCR_JOB_TTL", "3600"))

_JOBS: dict = {}
_JOBS_LOCK = threading.Lock()


def _job_new():
    jid = uuid.uuid4().hex[:12]
    with _JOBS_LOCK:
        _prune_locked()
        _JOBS[jid] = {"status": "queued", "progress": 0, "stage": "queued",
                      "result": None, "error": None, "created": time.time()}
    return jid


def _job_set(jid, **kw):
    with _JOBS_LOCK:
        job = _JOBS.get(jid)
        if job is not None:
            job.update(kw)


def _job_get(jid):
    with _JOBS_LOCK:
        _prune_locked()
        job = _JOBS.get(jid)
        return dict(job) if job else None


def _job_forget(jid):
    with _JOBS_LOCK:
        _JOBS.pop(jid, None)


def _prune_locked():
    now = time.time()
    for jid in [k for k, v in _JOBS.items()
                if now - v.get("created", now) > JOB_TTL]:
        _JOBS.pop(jid, None)


def render_pdf(data: bytes, dpi: int, max_pages: int):
    import pymupdf
    doc = pymupdf.open(stream=data, filetype="pdf")
    if len(doc) < 1:
        raise ValueError("no pages")
    sizes, pngs = [], []
    for i, page in enumerate(doc):
        if max_pages > 0 and i >= max_pages:
            break
        sizes.append((page.rect.width, page.rect.height))
        pix = page.get_pixmap(matrix=pymupdf.Matrix(dpi / 72.0, dpi / 72.0))
        pngs.append(pix.tobytes("png"))
    doc.close()
    if not pngs:
        raise ValueError("no pages")
    return sizes, pngs


def ocr_pages(sizes, pngs, progress_cb=None):
    """Transcribe each page PNG via muse-spark; return pdf_extract-shaped pages."""
    pages = []
    total = len(pngs)
    raws = []
    with tempfile.TemporaryDirectory() as tmp:
        for i, (png, (W, H)) in enumerate(zip(pngs, sizes)):
            img_path = Path(tmp) / f"page_{i}.png"
            img_path.write_bytes(png)
            raw = transcribe_image(img_path, model=MODEL)
            raws.append(raw)
            pages.extend(text_to_pages(raw, width=W, height=H))
            if progress_cb:
                progress_cb(i + 1, total)
    return pages, raws


def _run_job(jid, data, dpi, max_pages, include_raw):
    try:
        _job_set(jid, status="working", progress=1, stage="rendering pages")
        sizes, pngs = render_pdf(data, dpi, max_pages)

        def on_page(done, total):
            frac = done / max(1, total)
            _job_set(jid, progress=round(5 + 90 * frac, 1),
                     stage=f"transcribing page {done}/{total} (muse-spark)")

        _job_set(jid, progress=5, stage="transcribing (muse-spark, no GPU)")
        pages, raws = ocr_pages(sizes, pngs, progress_cb=on_page)
        _job_set(jid, progress=96, stage="aligning chord positions")
        result = {"pages": pages, "ocr": True, "engine": f"opencode:{MODEL}"}
        if include_raw:
            result["raw"] = "\n< luchar-page />\n".join(raws)
        _job_set(jid, status="done", progress=100, stage="done", result=result)
        print(f"[musespark-ocr] job {jid}: done, "
              f"{sum(len(p['lines']) for p in pages)} lines", flush=True)
    except Exception as exc:  # noqa: BLE001 - surfaced via job state
        _job_set(jid, status="error", stage="failed",
                 error=f"OCR failed: {exc}")
        print(f"[musespark-ocr] job {jid} failed: {exc}", flush=True)


def ocr_pdf_sync(data, dpi, max_pages, include_raw):
    jid = _job_new()
    _run_job(jid, data, dpi, max_pages, include_raw)
    job = _job_get(jid) or {}
    _job_forget(jid)
    if job.get("status") == "done":
        return job["result"]
    raise RuntimeError(job.get("error") or "OCR failed")


class Handler(BaseHTTPRequestHandler):
    server_version = "MuseSparkOCR-Service/1.0"

    def log_message(self, fmt, *args):
        print("  " + fmt % args)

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
        self.send(code, json.dumps(obj, ensure_ascii=False),
                  "application/json; charset=utf-8")

    def _opts(self, qs):
        try:
            return (int(qs.get("dpi", [DPI])[0]),
                    int(qs.get("max_pages", ["0"])[0]),
                    qs.get("include_raw", ["0"])[0] == "1")
        except ValueError:
            return None

    def do_GET(self):
        parts = urlparse(self.path)
        if parts.path == "/health":
            with _JOBS_LOCK:
                njobs = len(_JOBS)
            return self.json({"ok": True, "model_loaded": True,
                              "device": "opencode-subscription",
                              "model": MODEL, "jobs": njobs})
        if parts.path == "/ocr-job":
            jid = parse_qs(parts.query).get("id", [""])[0]
            job = _job_get(jid)
            if job is None:
                return self.json({"error": "unknown job"}, 404)
            out = {"status": job["status"], "progress": job["progress"],
                   "stage": job["stage"]}
            if job["status"] == "done":
                out["result"] = job["result"]
            if job["status"] == "error":
                out["error"] = job["error"]
            return self.json(out)
        return self.send(404, "Not found")

    def do_DELETE(self):
        parts = urlparse(self.path)
        if parts.path == "/ocr-job":
            _job_forget(parse_qs(parts.query).get("id", [""])[0])
            return self.json({"ok": True})
        return self.send(404, "Not found")

    def do_POST(self):
        parts = urlparse(self.path)
        if parts.path not in ("/ocr", "/ocr-async"):
            return self.send(404, "Not found")
        opts = self._opts(parse_qs(parts.query))
        if opts is None:
            return self.json({"error": "bad query params"}, 400)
        dpi, max_pages, include_raw = opts
        try:
            length = int(self.headers.get("Content-Length", 0) or 0)
        except ValueError:
            length = 0
        data = self.rfile.read(length) if length > 0 else b""
        if not data:
            return self.json({"error": "empty upload"}, 400)
        if parts.path == "/ocr-async":
            jid = _job_new()
            th = threading.Thread(target=_run_job,
                                  args=(jid, data, dpi, max_pages,
                                        include_raw), daemon=True)
            th.start()
            return self.json({"job": jid}, 202)
        try:
            return self.json(ocr_pdf_sync(data, dpi, max_pages, include_raw))
        except RuntimeError as exc:
            return self.json({"error": str(exc)}, 500)
        except Exception as exc:  # noqa: BLE001
            return self.json({"error": f"OCR failed: {exc}"}, 500)


def main():
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"Muse-Spark OCR service on http://127.0.0.1:{PORT} (model: {MODEL})")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nBye.")


if __name__ == "__main__":
    main()
