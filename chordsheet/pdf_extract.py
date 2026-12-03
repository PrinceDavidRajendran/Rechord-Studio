"""
pdf_extract.py — turn a chord-sheet PDF into positioned text lines.

Uses PyMuPDF's *rawdict* so every single character keeps its own x coordinate.
This matters: the PDFs we target use PROPORTIONAL fonts (Arial/Calibri), so the
number of leading spaces in a chord line is NOT a reliable column position.
Only real glyph coordinates give correct chord-to-lyric alignment.
"""
from __future__ import annotations


def extract(path: str) -> dict:
    import pymupdf  # imported lazily so the server runs without it for plain editing

    doc = pymupdf.open(path)
    pages = []
    for page in doc:
        lines = []
        raw = page.get_text("rawdict")
        for block in raw["blocks"]:
            for line in block.get("lines", []):
                text_chars = []   # characters in visual order
                xs = []           # x origin of each character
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
                # Dominant *body* font: the largest glyphs on the line, so a
                # superscripted "7" does not redefine the chord's typeface.
                biggest = max(sizes) if sizes else 0
                body_fonts = {s["font"]: 0 for s in line["spans"] if abs(s["size"] - biggest) < 0.2}
                for s in line["spans"]:
                    if abs(s["size"] - biggest) < 0.2:
                        # rawdict spans carry "chars", not "text"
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
    return {"pages": pages}


if __name__ == "__main__":
    import json
    import sys

    result = extract(sys.argv[1])
    if len(sys.argv) > 2:
        with open(sys.argv[2], "w", encoding="utf-8") as fh:
            json.dump(result, fh, ensure_ascii=False)
    else:
        print(json.dumps(result, ensure_ascii=False))
