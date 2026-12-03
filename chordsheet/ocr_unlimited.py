"""
ocr_unlimited.py — OCR fallback for scanned/image-only PDFs.

When ``pdf_extract.extract()`` finds almost no text, the PDF likely has no
text layer (a scan or phone photo). This module forwards the original PDF
bytes to the local Muse-Spark OCR micro-service
(``Unlimited-OCR/ocr_service_musespark.py`` on 127.0.0.1:8766, no GPU needed)
and returns positioned lines in the *same shape* as ``pdf_extract.extract()``
so the existing ``pdfimport.js`` -> ChordPro pipeline — chord/lyric pairing,
character anchors, template output file — works unchanged.

If the OCR service is not running, returns None and the caller keeps the
previous behaviour (attach-original fallback / error message).
"""
from __future__ import annotations

import json
import os
import urllib.request

OCR_URL = os.environ.get("OCR_URL", "http://127.0.0.1:8766/ocr")
OCR_DPI = int(os.environ.get("OCR_DPI", "200"))

# A text-layer PDF of a chord sheet has hundreds of characters. Anything far
# below that is a scan, an image export, or a corrupt extraction.
MIN_CHARS = int(os.environ.get("OCR_MIN_CHARS", "120"))
MIN_LINES = int(os.environ.get("OCR_MIN_LINES", "3"))


def char_count(extracted: dict) -> int:
    try:
        return sum(len(l.get("text", "").strip())
                   for p in extracted.get("pages", [])
                   for l in p.get("lines", []))
    except (AttributeError, TypeError):
        return 0


def line_count(extracted: dict) -> int:
    try:
        return sum(len(p.get("lines", []))
                   for p in extracted.get("pages", []))
    except (AttributeError, TypeError):
        return 0


def needs_ocr(extracted: dict) -> bool:
    """True when the text layer is missing/too thin to build a song from."""
    if not isinstance(extracted, dict) or not extracted.get("pages"):
        return True
    return char_count(extracted) < MIN_CHARS or line_count(extracted) < MIN_LINES


def ocr_available(timeout: float = 2.0) -> bool:
    base = OCR_URL.rsplit("/ocr", 1)[0]
    try:
        with urllib.request.urlopen(base + "/health", timeout=timeout) as r:
            return json.loads(r.read().decode("utf-8")).get("ok", False)
    except Exception:
        return False


def ocr_pdf_bytes(data: bytes, timeout: float = 1800.0) -> dict | None:
    """Send PDF bytes to the OCR service; return extracted-shaped dict or None."""
    req = urllib.request.Request(
        f"{OCR_URL}?dpi={OCR_DPI}", data=data,
        headers={"Content-Type": "application/pdf"}, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            result = json.loads(r.read().decode("utf-8"))
    except Exception as exc:
        print(f"[ocr] service unreachable: {exc}")
        return None
    if not isinstance(result, dict) or "pages" not in result:
        print(f"[ocr] service error: {str(result)[:200]}")
        return None
    result["ocr"] = True
    return result
