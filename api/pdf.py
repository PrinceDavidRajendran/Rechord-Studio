"""
POST /api/pdf — positioned text lines from a chord-sheet PDF (Vercel serverless).

Request:  raw application/pdf bytes in the POST body.
Response: {"pages": [{"width","height","lines":[{text,xs,x0,x1,y,y1,size,font,superscript,bold}]}]}
          or {"needs_ocr": true, "chars": n, "lines": n} when the text layer
          is too thin for a song (client then OCRs page-by-page via /api/ocr).

Same line shape as chordsheet/pdf_extract.py + chordsheet/ocr_unlimited.py
thresholds (MIN_CHARS=120, MIN_LINES=3) so the web client behaves identically
on Vercel and on the local Python server.
"""
from http.server import BaseHTTPRequestHandler


MIN_CHARS = 120
MIN_LINES = 3


def extract_pages(doc):
    pages = []
    for page in doc:
        lines = []
        raw = page.get_text("rawdict")
        for block in raw["blocks"]:
            for line in block.get("lines", []):
                text_chars = []
                xs = []
                bold_weight = 0.0
                total_weight = 0.0
                sizes = []
                fonts = {}
                superscript = False
                for span in line["spans"]:
                    bold = bool(span["flags"] & 16) or "bold" in span["font"].lower()
                    for ch in span["chars"]:
                        c = ch["c"]
                        if c == "\0":
                            continue
                        text_chars.append(c)
                        xs.append(round(ch["origin"][0], 2))
                        weight = 1.0 if c.strip() else 0.15
                        total_weight += weight
                        if bold:
                            bold_weight += weight
                        sizes.append(span["size"])
                        if c.strip():
                            fonts[span["font"]] = fonts.get(span["font"], 0) + 1
                        if span["flags"] & 1 and c.strip():
                            superscript = True
                biggest = max(sizes) if sizes else 0
                body_fonts = {s["font"]: 0 for s in line["spans"] if abs(s["size"] - biggest) < 0.2}
                for s in line["spans"]:
                    if abs(s["size"] - biggest) < 0.2:
                        body_fonts[s["font"]] += len("".join(c["c"] for c in s["chars"]).strip())
                font = max(body_fonts, key=body_fonts.get) if body_fonts else ""
                text = "".join(text_chars)
                if not text.strip():
                    continue
                lines.append({
                    "text": text,
                    "xs": xs,
                    "x0": round(line["bbox"][0], 2),
                    "x1": round(line["bbox"][2], 2),
                    "y": round(line["bbox"][1], 2),
                    "y1": round(line["bbox"][3], 2),
                    "size": round(biggest, 2),
                    "font": font,
                    "superscript": superscript,
                    "bold": (bold_weight / total_weight) > 0.5 if total_weight else False,
                })
        lines.sort(key=lambda l: (round(l["y"], 1), l["x0"]))
        pages.append({"width": page.rect.width, "height": page.rect.height, "lines": lines})
    return pages


class handler(BaseHTTPRequestHandler):
    server_version = "ReChordCloud/1.0"

    def _send(self, code, obj):
        import json
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        try:
            length = int(self.headers.get("Content-Length", 0) or 0)
        except ValueError:
            length = 0
        data = self.rfile.read(length) if length > 0 else b""
        if not data:
            return self._send(400, {"error": "empty upload"})
        try:
            import pymupdf
        except ImportError:
            return self._send(500, {"error": "PDF engine missing (pymupdf not installed)"})
        try:
            doc = pymupdf.open(stream=data, filetype="pdf")
            if len(doc) < 1:
                return self._send(400, {"error": "Could not read this PDF: no pages"})
            pages = extract_pages(doc)
            doc.close()
        except Exception as exc:
            return self._send(400, {"error": f"Could not read this PDF: {exc}"})
        chars = sum(len(l["text"].strip()) for p in pages for l in p["lines"])
        nlines = sum(len(p["lines"]) for p in pages)
        if chars < MIN_CHARS or nlines < MIN_LINES:
            return self._send(200, {"needs_ocr": True, "chars": chars, "lines": nlines})
        return self._send(200, {"pages": pages})
