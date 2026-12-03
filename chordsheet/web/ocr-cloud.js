/**
 * ocr-cloud.js — Vercel-mode OCR: render PDF pages locally with PDF.js,
 * transcribe each page via POST /api/ocr (Meta Muse Spark primary,
 * cheap fallbacks on the same subscription), and synthesise positioned
 * lines in the exact shape of /api/pdf so pdfimport.js works unchanged.
 *
 * Classic script → window.RechordCloudOCR = { isCloud, ocrPdf }.
 * Loaded on every page but dormant unless hosted (non-localhost) or ?cloud=1.
 */
(function () {
  'use strict';

  const PDFJS_VERSION = '4.2.67';
  const OCR_DPI = 200;

  function isCloud() {
    try {
      const q = new URLSearchParams(location.search);
      if (q.has('cloud')) return q.get('cloud') !== '0';
      if (q.has('local')) return false;
      const h = location.hostname;
      return !(h === '' || h === 'localhost' || h === '127.0.0.1' || h === '[::1]');
    } catch (e) {
      return false;
    }
  }

  let pdfjs = null;
  async function ensurePdfJs() {
    if (pdfjs) return pdfjs;
    const lib = await import(
      `https://cdnjs.cloudflare.com/ajax/libs/pdf.js/${PDFJS_VERSION}/pdf.min.mjs`
    );
    lib.GlobalWorkerOptions.workerSrc =
      `https://cdnjs.cloudflare.com/ajax/libs/pdf.js/${PDFJS_VERSION}/pdf.worker.min.mjs`;
    pdfjs = lib;
    return lib;
  }

  /* ---- transcription → positioned lines (port of musespark_ocr.py) ---- */

  const CHORD_RE = new RegExp(
    '^[A-G](?:#{1,2}|b{1,2})?' +
      '(?:m(?!aj)|maj|min|dim|aug|sus|add|alt|dom)?' +
      '[0-9#b+\\-()/]*(/[A-G](?:#{1,2}|b{1,2})?)?$',
    'i'
  );
  const ANNOT_RE = /^(x\d+|repeat.*|\(.*\)|\[.*\])$/i;

  function looksLikeChordLine(text) {
    const toks = text.trim().split(/\s+/).filter(Boolean);
    if (!toks.length) return false;
    let hits = 0;
    for (const tok of toks) {
      const clean = tok.replace(/^[,:;!?(\[]+/, '').replace(/[,;:!?)\]]+$/, '');
      if (!clean || ANNOT_RE.test(clean)) continue;
      if (CHORD_RE.test(clean)) {
        hits++;
        continue;
      }
      return false;
    }
    return hits > 0;
  }

  function isSection(text) {
    return /^(verse|chorus|bridge|pre-?chorus|intro|outro|interlude|tag|ending|vamp|coda|turnaround)\b/i.test(
      text.trim()
    );
  }

  // Server already cleans, but belt-and-braces for any gateway echo.
  const STRIP_RE =
    /^\s*(transcribing[^.\n]*\.|i didn't find[^.\n]*\.|so i'll gather[^.\n]*\.|here.?s the transcription[^.\n]*:?\s*)/i;
  const CHATTER_RE =
    /transcrib|verbatim transcription|here.?s the|here is|preserving every chord|reference material|local copy|attached image|didn'?t find|gather reference/i;

  function cleanTranscription(text) {
    text = String(text || '').trim();
    for (let i = 0; i < 2; i++) {
      const next = text.replace(STRIP_RE, '');
      if (next === text) break;
      text = next;
    }
    const lines = text.split('\n');
    while (lines.length && CHATTER_RE.test(lines[0]) && lines[0].trim().length < 200) lines.shift();
    return lines.join('\n').trim();
  }

  function textToPages(raw, width, height, top = 72, left = 72, pitch = 14.4) {
    const SPACE_W = 4.0;
    const lines = [];
    let y = top;
    const rows = raw.split('\n');
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (!row.trim()) {
        y += pitch;
        continue;
      }
      const stripped = row.trim();
      const chord = looksLikeChordLine(stripped);
      let size, bold;
      if (i === 0 && !chord) {
        size = 22.0;
        bold = true;
      } else if (isSection(stripped)) {
        size = 12.5;
        bold = true;
      } else if (chord) {
        size = 12.5;
        bold = true;
      } else {
        size = 12.5;
        bold = false;
      }
      const unit = SPACE_W * (size / 12.5);
      const lead = row.length - row.replace(/^ +/, '').length;
      const text = row.trim();
      const x0 = left + lead * unit;
      const xs = [];
      let x = x0;
      const body = row.slice(lead).replace(/\s+$/, '');
      for (const ch of body) {
        if (ch === ' ') {
          x += unit;
          continue;
        }
        xs.push(Math.round(x * 100) / 100);
        x += unit * 0.9;
      }
      while (xs.length < text.length) {
        xs.push(Math.round(x * 100) / 100);
        x += unit;
      }
      lines.push({
        text,
        xs: xs.slice(0, text.length),
        x0: Math.round(x0 * 100) / 100,
        x1: Math.round(x * 100) / 100,
        y: Math.round(y * 100) / 100,
        y1: Math.round((y + size * 0.8) * 100) / 100,
        size,
        font: 'Arial',
        superscript: false,
        bold,
      });
      y += pitch;
    }
    lines.sort((a, b) => Math.round(a.y * 10) / 10 - (Math.round(b.y * 10) / 10) || a.x0 - b.x0);
    return [{ width: Math.round(width * 100) / 100, height: Math.round(height * 100) / 100, lines }];
  }

  async function ocrImage(pngBase64, session) {
    const res = await fetch('/api/ocr', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image: pngBase64, mime: 'image/png', session }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error((data && data.error) || `OCR failed (${res.status})`);
    if (!data.text) throw new Error(`OCR returned no text (via ${data.model || 'gateway'})`);
    return data;
  }

  /**
   * Transcribe a whole PDF (File/Blob/ArrayBuffer), page by page.
   * onProgress(done, total, stage) drives the existing progress toast.
   */
  async function ocrPdf(input, onProgress) {
    const { getDocument } = await ensurePdfJs();
    const bytes =
      input instanceof ArrayBuffer
        ? new Uint8Array(input)
        : new Uint8Array(await input.arrayBuffer());
    const pdf = await getDocument({ data: bytes }).promise;
    const pages = [];
    let engine = '';
    const session =
      (crypto.randomUUID ? crypto.randomUUID() : String(Date.now())) + '-rechord';
    const n = pdf.numPages;
    for (let i = 0; i < n; i++) {
      if (onProgress) onProgress(i, n, `transcribing page ${i + 1}/${n} (cloud OCR)`);
      const page = await pdf.getPage(i + 1);
      const vp = page.getViewport({ scale: OCR_DPI / 72 });
      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(vp.width);
      canvas.height = Math.floor(vp.height);
      await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
      const dataUrl = canvas.toDataURL('image/png');
      canvas.width = canvas.height = 0;
      const { text, model } = await ocrImage(dataUrl.split(',', 2)[1], session);
      engine = model ? `cloud:${model}` : engine;
      const pt = page.getViewport({ scale: 1 });
      pages.push(...textToPages(cleanTranscription(text), pt.width, pt.height));
      page.cleanup();
    }
    try {
      await pdf.destroy();
    } catch (e) {
      /* ignore */
    }
    if (onProgress) onProgress(n, n, 'done');
    return { pages, ocr: true, engine: engine || 'cloud' };
  }

  window.RechordCloudOCR = { isCloud, ocrPdf, ensurePdfJs, OCR_DPI };
})();
