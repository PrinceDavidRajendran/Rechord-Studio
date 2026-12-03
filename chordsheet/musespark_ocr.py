"""
musespark_ocr.py — chord-sheet text extraction via the opencode
subscription model (no local GPU needed).

Pipeline: render each PDF page to PNG, transcribe it verbatim with a
vision-capable model (default ``opencode-go/muse-spark-1.3-contributor``,
with cheap fallbacks on the same subscription), then convert the
model-spaced text into positioned lines in the SAME dict shape as
pdf_extract.extract() / ocr_unlimited.ocr_pdf_bytes() so the existing
web/pdfimport.js pipeline works unchanged.

Trade-off to know:
  * A local bbox OCR returns positioned boxes measured from the image,
    so chord-to-lyric alignment is glyph-accurate.
  * An LLM transcription returns text only, no coordinates. This module
    synthesises plausible positions (top-to-bottom, left margin 72pt,
    per-char xs interpolated). Chord pairing still works because
    pdfimport.js pairs a chord line with the NEXT lyric line and anchors
    by token order, but pixel-exact horizontal alignment is lost.

Used by:
  * Unlimited-OCR/ocr_service_musespark.py (the :8766 micro-service)

Usage:
    python musespark_ocr.py "../I Thank God.pdf" --pages 1
    python musespark_ocr.py "../ss.png"
    python musespark_ocr.py "../I Thank God.pdf" --pages 1 --json out.json
"""
from __future__ import annotations

import json
import re
import subprocess
import sys
import tempfile
from pathlib import Path

MODEL = "opencode-go/muse-spark-1.3-contributor"

# Fallback chain: primary Muse Spark 1.3, then cheap proven OCR backups on
# the same subscription. Overridable:  OCR_MODELS="a,b,c"  (bare IDs get
# the opencode-go/ prefix).
# Picked from the live gateway catalog by price among vision-capable models:
#   claude-haiku-5-5 ($0.10) — excellent verbatim transcription
#   muse-spark-1.2-contributor ($0.10) — same Muse family/prompt behaviour
def _model_chain():
    import os
    raw = os.environ.get(
        "OCR_MODELS",
        "opencode-go/muse-spark-1.3-contributor,"
        "opencode-go/claude-haiku-5-5,"
        "opencode-go/muse-spark-1.2-contributor")
    seen = []
    for m in raw.split(","):
        m = m.strip()
        if not m:
            continue
        if "/" not in m:
            m = "opencode-go/" + m
        if m not in seen:
            seen.append(m)
    return seen or [MODEL]

_PREAMBLE_STRIP_RE = re.compile(
    r"^\s*(transcribing[^.\n]*\.|i didn'?t find[^.\n]*\.|"
    r"so i'?ll gather[^.\n]*\.|here.?s the transcription[^.\n]*:?\s*)", re.I)

_PREAMBLE_LINE_RE = re.compile(
    r"transcrib|verbatim transcription|here.?s the|here is|preserving every chord|"
    r"reference material|local copy|attached image|didn'?t find|gather reference",
    re.I)


def _clean_transcription(text: str) -> str:
    """Drop the model's intro sentence (it ignores 'output ONLY')."""
    text = text.strip()
    # Strip up to 2 leading chatter sentences (they vary run to run).
    for _ in range(2):
        cleaned = _PREAMBLE_STRIP_RE.sub("", text)
        if cleaned == text:
            break
        text = cleaned
    lines = text.splitlines()
    while lines and _PREAMBLE_LINE_RE.search(lines[0]) and len(lines[0].strip()) < 200:
        lines.pop(0)
    return "\n".join(lines).strip()


PROMPT = (
    "Transcribe this chord chart image verbatim, line by line, top to bottom. "
    "Output ONLY the transcribed text with original line breaks. "
    "No preamble, no intro sentence, no commentary — start directly with the song title. "
    "Rules: keep every chord symbol exactly as printed (e.g. D/F#, Bm7, Asus4). "
    "Keep chord lines on their own lines above the lyric line they belong to — "
    "never merge chords into the lyric text. Keep section labels "
    "(Verse 1, Chorus, Bridge, Pre-chorus, etc.), key labels like (Key of D), "
    "titles and small footer credits. Do NOT correct spelling. "
    "POSITION RULES (important — you supply the layout, we convert spaces to coordinates): "
    "1) Preserve leading spaces: an indented/centred line must keep its indent as spaces. "
    "2) Preserve horizontal gaps inside chord lines: if two chords are far apart over the lyric, "
    "put proportional spaces between them so each chord sits roughly above its lyric word. "
    "3) Never strip or collapse multiple spaces. "
    "4) Preserve vertical rhythm: keep empty lines where the page shows a gap. "
    "5) One visual line = one text line."
)

# Minimal chord-line test (mirrors ocr_service.looks_like_chord_line).
_CHORD_RE = re.compile(
    r"^[A-G](?:#{1,2}|b{1,2})?"
    r"(?:m(?!aj)|maj|min|dim|aug|sus|add|alt|dom)?"
    r"[0-9#b+\-()/]*(\/[A-G](?:#{1,2}|b{1,2})?)?$",
    re.I,
)
_ANNOT_RE = re.compile(r"^(x\d+|repeat.*|\(.*\)|\[.*\])$", re.I)


def _looks_like_chord_line(text: str) -> bool:
    toks = text.strip().split()
    if not toks:
        return False
    hits = 0
    for tok in toks:
        clean = re.sub(r"^[,;:!?(\[]+", "", re.sub(r"[,;:!?)\]]+$", "", tok))
        if not clean or _ANNOT_RE.match(clean):
            continue
        if _CHORD_RE.match(clean):
            hits += 1
            continue
        return False
    return hits > 0


def _is_section(text: str) -> bool:
    return bool(re.match(
        r"^(verse|chorus|bridge|pre-?chorus|intro|outro|interlude|tag|ending|vamp|coda|turnaround)\b",
        text.strip(), re.I))


def _opencode_bin() -> str:
    """Locate the opencode CLI (handles npm .cmd shim on Windows + custom PATH)."""
    import os
    import shutil

    exe = Path.home() / "AppData/Roaming/npm/node_modules/@opencode/cli/bin/opencode.exe"
    if exe.is_file():
        return str(exe)
    for name in (os.environ.get("OPENCODE_BIN", ""), "opencode", "opencode.cmd"):
        found = shutil.which(name) if name else None
        if found:
            return found
    return "opencode"  # last resort: let subprocess raise a clear error


def transcribe_image(image_path: str | Path, model: str = MODEL,
                     timeout: float = 300.0) -> str:
    """Send one image to the opencode model, return raw transcribed text.

    Tries the OCR_MODELS fallback chain (default: muse-spark-1.3-contributor
    → claude-haiku-5-5 → muse-spark-1.2-contributor); first success wins.
    """
    exe = _opencode_bin()
    chain = _model_chain()
    if model != MODEL:
        chain = [model if "/" in model else "opencode-go/" + model]
    errors: list[str] = []
    for attempt in chain:
        try:
            return _transcribe_once(exe, image_path, attempt, timeout)
        except RuntimeError as exc:
            errors.append(f"{attempt}: {exc}")
    raise RuntimeError("all OCR models failed — " + " · ".join(errors)[:800])


def _transcribe_once(exe: str, image_path: str | Path, model: str,
                     timeout: float = 300.0) -> str:
    full = model if "/" in model else "opencode-go/" + model
    cmd = [exe, "run", "--model", full, "--format", "json",
           "-f", str(image_path), PROMPT]
    proc = subprocess.run(cmd, capture_output=True, text=True,
                          timeout=timeout, encoding="utf-8", errors="replace")
    if proc.returncode != 0:
        raise RuntimeError(f"opencode failed ({proc.returncode}): "
                           f"{(proc.stderr or proc.stdout)[:500]}")
    # --format json emits one JSON object per line; text chunks have type=text.
    chunks: list[str] = []
    for line in proc.stdout.splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            continue
        if obj.get("type") == "text":
            part = obj.get("part", {}) or {}
            if isinstance(part.get("text"), str):
                chunks.append(part["text"])
    text = "".join(chunks).strip()
    if not text:
        raise RuntimeError(f"empty transcription. raw stdout[:500]={proc.stdout[:500]!r}")
    return _clean_transcription(text)


def text_to_pages(raw: str, width: float = 595.32, height: float = 841.92,
                  top: float = 72.0, left: float = 72.0,
                  pitch: float = 14.4) -> list[dict]:
    """Convert model-spaced lines to pdf_extract-shaped lines.

    The model is instructed to preserve layout with spaces (leading indent +
    intra-line gaps); each space column maps to a fixed x step so chord
    anchors keep roughly the printed horizontal position. y still steps by
    pitch; blank lines from the model become vertical gaps.
    """
    SPACE_W = 4.0  # pt per space column at body size; scaled with size
    lines = []
    y = top
    for i, row in enumerate(raw.splitlines()):
        # Keep blank lines as vertical rhythm (skip emitting, just step).
        if not row.strip():
            y += pitch
            continue
        stripped = row.strip()
        is_chord = _looks_like_chord_line(stripped)
        if i == 0 and not is_chord:
            size, bold = 22.0, True   # probable title
        elif _is_section(stripped):
            size, bold = 12.5, True
        elif is_chord:
            size, bold = 12.5, True
        else:
            size, bold = 12.5, False
        unit = SPACE_W * (size / 12.5)
        lead = len(row) - len(row.lstrip(" "))
        # Drop indent from emitted text but keep it as x offset so
        # pdfimport.js sees the real column.
        text = row.strip()
        x0 = left + lead * unit
        xs: list[float] = []
        x = x0
        # Walk the ORIGINAL row (with inner spaces) so gaps position chords;
        # xs parallels emitted text chars (leading indent excluded).
        body = row[lead:].rstrip()
        for ch in body:
            if ch == " ":
                x += unit
                continue
            xs.append(round(x, 2))
            x += unit * (0.9 if ch.strip() else 1.0)
        # Fallback: 1:1 if spacing parse drifted (tabs etc.).
        while len(xs) < len(text):
            xs.append(round(x, 2))
            x += unit
        xs = xs[:len(text)]
        x1 = round(x, 2)
        lines.append({"text": text, "xs": xs, "x0": round(x0, 2), "x1": x1,
                      "y": round(y, 2), "y1": round(y + size * 0.8, 2),
                      "size": size, "font": "Arial",
                      "superscript": False, "bold": bold})
        y += pitch
    lines.sort(key=lambda l: (round(l["y"], 1), l["x0"]))
    return [{"width": round(width, 2), "height": round(height, 2), "lines": lines}]


def ocr_pdf_bytes(data: bytes, dpi: int = 200, max_pages: int = 0,
                  model: str = MODEL) -> dict:
    """Render PDF pages to PNG, transcribe each, return extracted-shaped dict."""
    import pymupdf

    doc = pymupdf.open(stream=data, filetype="pdf")
    if len(doc) < 1:
        raise ValueError("no pages")
    pages = []
    with tempfile.TemporaryDirectory() as tmp:
        n = len(doc) if not max_pages else min(len(doc), max_pages)
        for i in range(n):
            page = doc[i]
            pix = page.get_pixmap(matrix=pymupdf.Matrix(dpi / 72.0, dpi / 72.0))
            img_path = Path(tmp) / f"page_{i}.png"
            img_path.write_bytes(pix.tobytes("png"))
            print(f"[musespark] transcribing page {i + 1}/{n} ...", flush=True)
            raw = transcribe_image(img_path, model=model)
            print(f"[musespark] page {i + 1}: {len(raw)} chars, "
                  f"{len(raw.splitlines())} lines", flush=True)
            pages.extend(text_to_pages(raw, width=page.rect.width,
                                       height=page.rect.height))
    doc.close()
    return {"pages": pages, "ocr": True, "engine": f"opencode:{model}"}


def ocr_image_file(image_path: str | Path, model: str = MODEL) -> dict:
    """Transcribe a single image file (png/jpg) to extracted-shape dict."""
    from PIL import Image

    with Image.open(image_path) as im:
        w_px, h_px = im.size
    # Assume print scale ~96dpi -> points; exact size doesn't matter much
    # since pdfimport.js normalises style afterwards.
    W, H = round(w_px * 72 / 150, 2), round(h_px * 72 / 150, 2)
    raw = transcribe_image(image_path, model=model)
    return {"pages": text_to_pages(raw, width=W, height=H),
            "ocr": True, "engine": f"opencode:{model}", "raw": raw}


def main(argv: list[str]) -> int:
    import argparse

    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("input", help="PDF or image file to transcribe")
    ap.add_argument("--pages", type=int, default=1,
                    help="max PDF pages (0 = all); ignored for images")
    ap.add_argument("--model", default=MODEL)
    ap.add_argument("--json", default=None, help="write extracted JSON here")
    ap.add_argument("--dpi", type=int, default=200)
    args = ap.parse_args(argv)

    src = Path(args.input)
    if not src.is_file():
        print(f"file not found: {src}", file=sys.stderr)
        return 2
    if src.suffix.lower() in (".png", ".jpg", ".jpeg", ".webp"):
        result = ocr_image_file(src, model=args.model)
    else:
        result = ocr_pdf_bytes(src.read_bytes(), dpi=args.dpi,
                               max_pages=args.pages, model=args.model)
    n_lines = sum(len(p["lines"]) for p in result["pages"])
    print(f"\nDone: {len(result['pages'])} page(s), {n_lines} lines "
          f"via {result['engine']}", flush=True)
    for p in result["pages"]:
        for ln in p["lines"][:60]:
            tag = "CHORD" if _looks_like_chord_line(ln["text"]) else "text "
            print(f"  [{tag}] {ln['text']}")
    if args.json:
        Path(args.json).write_text(json.dumps(result, ensure_ascii=False, indent=1),
                                   encoding="utf-8")
        print(f"Saved: {args.json}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
