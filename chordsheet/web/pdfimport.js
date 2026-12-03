/**
 * pdfimport.js — positioned PDF lines (from pdf_extract.py) -> song model.
 *
 * Pipeline: rows -> columns (multi-key layouts) -> classify lines -> pair chord
 * lines with lyric lines -> convert each chord's glyph x coordinate into a
 * character anchor inside the lyric.
 */
import {
  newSong, lyric, section, blank, isSectionText, looksLikeChordLine, looksLikeCredit, defaultStyle, tidy,
  stripTokenEdges, ANNOT_RE, detectKeyLabel, detectTitleKeyTag, isKeyLabelLine,
} from './model.js';
import { isChord } from './chords.js';

const KEY_RE = /\(\s*key\s+of\s+([A-G][#b]?m?)\s*\)/gi;
const CREDIT_RE = /^(music\s*(and|&)\s*lyrics|words\s*(and|&)\s*music|copyright|©|ccli|songselect|note:|publishing|worldwide)/i;
/** Footer small print that can start mid-line (CCLI blocks). */
const FOOTER_RE = /all rights reserved|reproduct|licen[sc]e|songselect|www\.ccli/i;
export const isFooterJunk = (t) => CREDIT_RE.test(t) || FOOTER_RE.test(t);

/** Distinct "(Key of X)" column labels across the whole document. */
function columnKeyLabels(extracted) {
  const found = new Set();
  for (const page of extracted.pages) {
    for (const line of page.lines) {
      for (const m of line.text.matchAll(/\(\s*key\s+of\s+([A-G][#b]?m?)\s*\)/gi)) {
        found.add(m[1][0].toUpperCase() + m[1].slice(1));
      }
    }
  }
  return found;
}

/**
 * Merge one row's cells (same baseline, split across blocks) into a single
 * logical line. Boundary gaps become proportional spaces — except touching
 * cells ("Bm" + superscript "7") which join directly. xs stay parallel
 * to characters so chord anchors keep glyph accuracy.
 */
function mergeRowCells(cells) {
  const sorted = [...cells].sort((a, b) => a.x0 - b.x0);
  const spaceW = Math.max(2, Math.max(...sorted.map((c) => c.size)) * 0.45);
  let text = '';
  let xs = [];
  let x0 = Infinity, x1 = -Infinity, y = Infinity, size = 0;
  const fonts = {};
  let total = 0, boldChars = 0, sup = false;
  sorted.forEach((c, i) => {
    let ct = c.text, cxs = [...c.xs];
    // Edge spaces already encode a word break; coordinates refine wide gaps.
    const hadLead = /^ /.test(ct), hadTrail = / $/.test(ct);
    if (i > 0) {
      const lead = ct.length - ct.trimStart().length;
      ct = ct.trimStart(); cxs = cxs.slice(lead);
    }
    if (i < sorted.length - 1) {
      const trail = ct.length - ct.trimEnd().length;
      ct = ct.trimEnd(); cxs = cxs.slice(0, cxs.length - trail);
    }
    if (i > 0 && ct) {
      const prev = sorted[i - 1];
      const gap = c.x0 - prev.x1;
      const wide = gap < spaceW * 0.4 ? 0 : Math.min(40, Math.max(1, Math.round(gap / spaceW)));
      const add = Math.max(wide, hadLead || / $/.test(prev.text) ? 1 : 0);
      for (let k = 1; k <= add; k++) {
        text += ' ';
        xs.push(prev.x1 + (gap * k) / (add + 1)); // keep xs parallel to text
      }
    }
    text += ct;
    xs = xs.concat(cxs);
    x0 = Math.min(x0, c.x0); x1 = Math.max(x1, c.x1); y = Math.min(y, c.y);
    size = Math.max(size, c.size);
    if (c.superscript) sup = true;
    const chars = ct.replace(/\s/g, '').length;
    if (chars) {
      fonts[c.font] = (fonts[c.font] || 0) + chars;
      total += chars;
      if (c.bold) boldChars += chars;
    }
  });
  return {
    text, xs, x0, x1, y, y1: y + size, size,
    font: Object.keys(fonts).sort((a, b) => fonts[b] - fonts[a])[0] || '',
    bold: total > 0 && boldChars / total > 0.5,
    superscript: sup,
  };
}

/** Group lines printed on the same baseline into rows. */
function groupRows(page) {
  const rows = [];
  for (const line of page.lines) {
    const row = rows.find((r) => Math.abs(r.y - line.y) < Math.max(2, line.size * 0.25));
    if (row) row.cells.push(line);
    else rows.push({ y: line.y, cells: [line], page });
  }
  for (const r of rows) r.cells.sort((a, b) => a.x0 - b.x0);
  return rows;
}

/** Cluster left edges -> one cluster per printed column. */
function detectColumns(rows) {
  const starts = [];
  for (const r of rows) for (const c of r.cells) starts.push(c.x0);
  starts.sort((a, b) => a - b);
  const clusters = [];
  for (const x of starts) {
    const cl = clusters.find((c) => Math.abs(c.x - x) < 30);
    if (cl) { cl.x = (cl.x * cl.n + x) / (cl.n + 1); cl.n++; }
    else clusters.push({ x, n: 1 });
  }
  return clusters.sort((a, b) => a.x - b.x).map((c) => c.x);
}

/** "(Key of E)   (Key of F)" can live in ONE text run: split it per column. */
function splitKeyLabels(cell) {
  const matches = [...cell.text.matchAll(/\(\s*key\s+of\s+[A-G][#b]?m?\s*\)/gi)];
  if (matches.length < 2) return [cell];
  return matches.map((m, i) => {
    const start = m.index;
    const end = i + 1 < matches.length ? matches[i + 1].index : cell.text.length;
    return {
      ...cell,
      text: cell.text.slice(start, end),
      xs: cell.xs.slice(start, end),
      x0: cell.xs[start],
      x1: end < cell.text.length ? cell.xs[end] : cell.x1,
    };
  });
}

function nearestIndex(line, x) {
  const n = line.text.length;
  let best = 0, bestDist = Infinity;
  for (let j = 0; j <= n; j++) {
    const cx = j < n ? line.xs[j] : line.x1;
    const d = Math.abs(cx - x);
    if (d < bestDist) { bestDist = d; best = j; }
  }
  return best;
}

function chordTokens(line) {
  const out = [];
  const re = /\S+/g;
  let m;
  while ((m = re.exec(line.text))) {
    out.push({ token: m[0], index: m.index, x: line.xs[m.index] });
  }
  return out;
}

/** Strict (uppercase-root) chord test for inline extraction. */
function isInlineChord(token) {
  return token !== 'A' && isChord(token);
}

/**
 * Chords printed on the SAME baseline as lyric words
 * ("E I come before You B today"). Pulls the chord tokens out as anchors
 * and returns the remaining lyric text. Strict roots + at least two chords
 * + at least one word: ordinary lyrics can never trigger this.
 */
function extractInlineChords(line) {
  const toks = [];
  const re = /\S+/g;
  let m;
  while ((m = re.exec(line.text))) toks.push({ token: m[0], index: m.index });
  if (toks.length < 3) return null;
  const chordToks = toks.filter((t) => isInlineChord(t.token));
  if (chordToks.length < 2) return null;
  const words = toks.filter((t) => !isInlineChord(t.token) && !ANNOT_RE.test(stripTokenEdges(t.token)));
  if (!words.length) return null;
  let text = '';
  const chords = [];
  let last = 0;
  for (const c of chordToks) {
    text += line.text.slice(last, c.index);
    chords.push({ at: text.length, chord: c.token });
    last = c.index + c.token.length;
  }
  text += line.text.slice(last);
  text = text.replace(/\s+$/, '');
  // A removed chord leaves a double gap; collapse it and shift later anchors.
  text = text.replace(/ {2,}/g, (run, off) => {
    const shrink = run.length - 1;
    for (const c of chords) if (c.at > off) c.at -= Math.min(shrink, c.at - off);
    return ' ';
  });
  const lead = text.length - text.trimStart().length;
  if (lead) {
    text = text.trimStart();
    for (const c of chords) c.at -= lead;
  }
  for (const c of chords) c.at = Math.max(0, Math.min(c.at, text.length));
  return { text, chords };
}

/** "BCDEEE+Arial-BoldMT" -> "Arial", "LiberationSans-Bold" -> "Liberation Sans". */
export function cleanFontName(name) {
  let n = String(name || '').replace(/^[A-Z]{6}\+/, '');
  n = n.replace(/,(Bold|Italic|BoldItalic)$/i, '');
  n = n.replace(/-?(Bold|Italic|BoldItalic)?MT$/i, '');
  n = n.replace(/[- ]?(Bold|Italic|Regular|Book)$/gi, '');
  n = n.replace(/-/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2');
  return n.trim() || 'Arial';
}

function median(values) {
  if (!values.length) return 0;
  const v = [...values].sort((a, b) => a - b);
  return v[Math.floor(v.length / 2)];
}

/**
 * Template standards: every import (text-layer or OCR) is normalised to
 * these so an OCRed file looks like the rest of the library instead of
 * giant inflated type. Ranges are wide enough that faithful PDFs pass
 * through untouched — only OCR outliers get pulled back in line.
 */
export const TEMPLATE = {
  font: 'Arial',
  body: 12.5,   // pt, lyrics / chords / section labels
  title: 22,    // pt
  pitch: 14.4,  // pt, baseline-to-baseline distance
  left: 72, top: 72, // pt page margins
};

export function normalizeStyle(style, page) {
  const s = { ...style };
  const num = (v, fallback) => {
    const n = +v;
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  s.font = s.font || TEMPLATE.font;
  s.body = clamp(num(s.body, TEMPLATE.body), 10.5, 14.5);
  s.title = clamp(num(s.title, TEMPLATE.title), 16, 26);
  s.pitch = clamp(num(s.pitch, s.body * 1.15), s.body * 1.02, s.body * 1.45);
  s.left = clamp(num(s.left, TEMPLATE.left), 36, 108);
  s.top = clamp(num(s.top, TEMPLATE.top), 36, 144);
  // A negative/tiny header means the "title" sat below the first content
  // (classic OCR mis-pick) — drop it so pagination uses its estimate.
  if (!(s.headerH >= 24 && s.headerH <= 260)) s.headerH = null;
  if (page && (!Array.isArray(s.page) || !(s.page[0] > 200) || !(s.page[1] > 200))) {
    s.page = [page.width, page.height];
  }
  return s;
}

function buildSong(lines, label, page, credits, creditsTop) {
  const song = newSong();
  song.lines = [];
  const warnings = [];
  let maxSize = 0;
  for (const l of lines) maxSize = Math.max(maxSize, l.size);

  const allText = lines.map((l) => l.text).join('\n');
  // Title = biggest text near the top. Section headers ("Verse 2X"),
  // key labels, footers and artist-credit lines can never be the title —
  // OCR often prints those biggest. With no credible candidate (e.g. a
  // continuation page), the file name stands in so junk never crowns.
  const isTitleCandidate = (l) => {
    const t = l.text.trim();
    return !!t && !looksLikeChordLine(l.text) && !isSectionText(t) &&
      !isKeyLabelLine(t) && !isFooterJunk(t) && !looksLikeCredit(t);
  };
  const titleCands = lines.filter((l) => l.size >= maxSize - 0.5 && isTitleCandidate(l));
  let titleLine = titleCands[0] || null;
  // A "title" buried deep in the page is a mis-pick, not a title.
  if (titleLine && page && titleLine.y > page.height * 0.4) titleLine = null;
  song.title = (titleLine && titleLine.text.trim()) || label;
  const detected = detectKeyLabel(allText) || detectTitleKeyTag(song.title);
  if (detected) { song.key = detected; song.originalKey = detected; }

  // ---- Typography first: the line loop needs the baseline pitch so it can
  // reproduce the PDF's blank-line rhythm (which is what fixes page breaks). ----
  const style = defaultStyle();
  const body = lines.filter((l) => l !== titleLine && !isFooterJunk(l.text.trim()));
  if (body.length) {
    const fontCounts = {};
    for (const l of body) fontCounts[cleanFontName(l.font)] = (fontCounts[cleanFontName(l.font)] || 0) + l.text.length;
    style.font = Object.keys(fontCounts).sort((a, b) => fontCounts[b] - fontCounts[a])[0];
    style.body = median(body.map((l) => l.size));
    style.left = Math.round(Math.min(...body.map((l) => l.x0)) * 10) / 10;
    const gaps = [];
    for (let i = 1; i < body.length; i++) {
      const dy = body[i].y - body[i - 1].y;
      if (dy > 5 && dy < style.body * 1.6) gaps.push(dy);
    }
    if (gaps.length) style.pitch = Math.round(median(gaps) * 100) / 100;
    style.sup = body.some((l) => l.superscript);
  }
  if (titleLine) {
    style.title = titleLine.size;
    style.top = Math.round(titleLine.y * 10) / 10;
  }
  if (page) style.page = [Math.round(page.width * 100) / 100, Math.round(page.height * 100) / 100];
  style.credits = credits;
  if (creditsTop != null) style.footerTop = Math.round(creditsTop * 10) / 10;
  // Enforce template standards BEFORE the line loop: blank-line rhythm and
  // pagination below are derived from pitch, so OCR outliers must be
  // pulled back here, not after rendering.
  Object.assign(style, normalizeStyle(style, page));
  song.style = style;
  const pitch = style.pitch || 0;

  // Vertical rhythm: a gap of ~2 pitches in the PDF becomes one blank model
  // line, ~3 pitches two blanks, etc. This is what makes our pages break
  // where the original pages break.
  let prevBottom = null;
  let firstTop = null;
  const pushGap = (yTop) => {
    if (prevBottom == null || !(pitch > 0)) return;
    const n = Math.round((yTop - prevBottom) / pitch) - 1;
    for (let k = 0; k < Math.min(Math.max(n, 0), 3); k++) song.lines.push(blank());
  };
  const emit = (modelLine, yTop, yBottom) => {
    pushGap(yTop);
    song.lines.push(modelLine);
    prevBottom = yBottom;
    if (firstTop == null) firstTop = yTop;
  };

  // Header junk (artist credits, tempo lines) lives before the first real
  // content; bar-separated junk lines are never lyrics.
  const firstContentIdx = lines.findIndex((l) =>
    l !== titleLine && (isSectionText(l.text.trim()) || looksLikeChordLine(l.text)));

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const t = line.text.trim();
    if (!t) continue;
    if (line === titleLine) continue;
    if (isKeyLabelLine(t)) continue;
    if (/^\s*\(\d+\.\)\s*$/.test(t)) continue; // Chart ending marks: (1.) (2.)
    if (isFooterJunk(t)) continue;
    if (firstContentIdx >= 0 && i < firstContentIdx && t.includes('|') && !looksLikeChordLine(line.text)) continue;
    if (isSectionText(t)) { emit(section(t), line.y, line.y); continue; }

    if (looksLikeChordLine(line.text)) {
      const next = lines[i + 1];
      const pairable = next && next !== titleLine && next.text.trim() &&
        !looksLikeChordLine(next.text) && !isSectionText(next.text) &&
        Math.abs(next.y - line.y) < line.size * 3.2;
      const chords = chordTokens(line);
      if (pairable) {
        const text = next.text.replace(/\s+$/, '');
        const anchors = chords
          .map((c) => ({ at: nearestIndex(next, c.x), chord: c.token }))
          .filter((c) => isChord(stripTokenEdges(c.chord)));
        emit(lyric(text, anchors.map((a) => ({ at: Math.min(a.at, text.length), chord: a.chord }))), line.y, next.y);
        i++;
      } else {
        // Keep the row's own spacing as invisible lyric text so anchors
        // survive ChordPro round trips (chords over bar lines, turnarounds).
        const bare = chords.filter((c) => isChord(stripTokenEdges(c.token)));
        let spacer = line.text;
        [...bare].sort((a, b) => b.index - a.index).forEach((c) => {
          spacer = spacer.slice(0, c.index) + ' '.repeat(c.token.length) + spacer.slice(c.index + c.token.length);
        });
        spacer = spacer.replace(/\s+$/, '');
        emit(lyric(spacer, bare.map((c) => ({ at: Math.min(c.index, spacer.length), chord: c.token }))), line.y, line.y);
      }
      continue;
    }
    // Mixed baseline: chords share the line with lyric words.
    const mixed = extractInlineChords(line);
    if (mixed) {
      emit(lyric(mixed.text, mixed.chords), line.y, line.y);
      if (warnings.length < 8) warnings.push(`inline chords pulled from “${line.text.trim().slice(0, 48)}”`);
      continue;
    }
    emit(lyric(line.text.replace(/\s+$/, '')), line.y, line.y);
  }
  // Collapse repeated blank lines; drop leading/trailing blanks.
  song.lines = tidy(song).lines;
  // Measure the real header height (title top -> first content row) so page 1
  // breaks exactly where the source page breaks.
  if (titleLine && firstTop != null) {
    style.headerH = Math.round((firstTop - titleLine.y) * 10) / 10;
  }
  // A negative/tiny header means the title sat below the content (OCR
  // mis-pick on a title-less page) — drop it so pagination estimates.
  if (!(style.headerH >= 24 && style.headerH <= 260)) style.headerH = null;
  song.style = style;

  if (!song.lines.some((l) => (l.chords || []).length)) warnings.push('No chords detected in this column.');
  // Keep the exact printed positions; "Snap chords to words" is a manual option.
  return { song, warnings };
}

/**
 * @param extracted output of pdf_extract.py
 * @param name fallback song title
 * @returns { variants: [{song, warnings, label}], columns: number }
 */
export function importPdf(extracted, name = 'Imported song') {
  const variants = [];
  const rows = [];
  const credits = [];
  let creditsTop = null;
  for (const page of extracted.pages) {
    for (const line of page.lines) {
      if (line.y >= page.height * 0.94 || isFooterJunk(line.text.trim())) {
        if (credits.some((c) => c.text === line.text.replace(/\s+/g, ' ').trim())) continue; // repeated page footer
        credits.push({
          text: line.text.replace(/\uFFFD/g, '©').replace(/\s+/g, ' ').trim(),
          font: cleanFontName(line.font),
          size: line.size,
        });
        if (creditsTop == null || line.y < creditsTop) creditsTop = line.y;
      }
    }
    for (const row of groupRows(page)) {
      row.cells = row.cells
        .filter((c) => c.y < page.height * 0.94 && !isFooterJunk(c.text.trim()))
        .flatMap(splitKeyLabels);
      if (row.cells.length) rows.push(row);
    }
  }
  // Only split into key columns when the PDF actually prints 2+ distinct
  // "(Key of X)" labels. Otherwise centred/inline layouts would explode
  // into one fake "column" per distinct left edge.
  if (columnKeyLabels(extracted).size >= 2) {
    const columns = detectColumns(rows);
    for (let ci = 0; ci < columns.length; ci++) {
      const x = columns[ci];
      const lines = [];
      for (const row of rows) {
        const cell = row.cells.find((c) => Math.abs(c.x0 - x) < 30);
        if (cell) lines.push(cell);
      }
      if (!lines.length) continue;
      const { song, warnings } = buildSong(lines, name, extracted.pages[0], credits, creditsTop);
      if (!song.lines.length) continue;
      variants.push({ song, warnings, label: song.key ? `${song.title} (key of ${song.key})` : song.title });
    }
    return { variants, columns: variants.length };
  }
  // Single flow: merge each row's cells into one logical line.
  const lines = [];
  for (const row of rows) {
    if (!row.cells.length) continue;
    lines.push(row.cells.length === 1 ? row.cells[0] : mergeRowCells(row.cells));
  }
  if (!lines.length) return { variants, columns: 0 };
  const { song, warnings } = buildSong(lines, name, extracted.pages[0], credits, creditsTop);
  if (song.lines.length) {
    variants.push({ song, warnings, label: song.key ? `${song.title} (key of ${song.key})` : song.title });
  }
  return { variants, columns: variants.length };
}
