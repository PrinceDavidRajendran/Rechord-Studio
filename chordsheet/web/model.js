/**
 * model.js — the song document model and its serialisations.
 *
 * Canonical model (this is why positioning can never drift):
 *   chords are stored as { at: <character index in the lyric>, chord: 'D/F#' }
 * NOT as spaces. Chord names getting longer after transposing therefore has
 * zero effect on where a chord sits above the lyric.
 *
 * Serialisations:
 *   - ChordPro (.cho)  : "[D/F#]He placed my feet..."  <- canonical on-disk format
 *   - Classic text     : chord line padded with spaces above the lyric line
 */
import { isChord, transposeChord, keyDistance } from './chords.js';

/**
 * Page typography, captured from the source PDF so the output looks identical:
 * typeface, point sizes, baseline pitch, margins, superscript chord extensions,
 * and the small print credit lines at the foot of the page.
 */
export function defaultStyle() {
  return {
    font: 'Arial',          // typeface of lyrics + chords
    body: 12,               // pt, lyrics / chords / section labels
    title: 22,              // pt
    pitch: 13.8,            // pt, baseline-to-baseline distance
    left: 72, top: 72,      // pt page margins
    page: [595.32, 841.92], // pt, A4
    sup: false,             // print chord extensions as superscripts (E^7)
    headerH: null,          // pt, measured title-top -> first-row (page-1 breaks)
    footerTop: null,        // pt, y of the small-print footer (reserves print space)
    credits: [],            // [{ text, font, size }]
  };
}

export function newSong(title = 'Untitled', key = '') {
  return { title, key, originalKey: key, style: defaultStyle(), lines: [{ kind: 'lyric', text: '', chords: [] }] };
}

export const lyric = (text = '', chords = []) => ({ kind: 'lyric', text, chords });
export const section = (text) => ({ kind: 'section', text, chords: [] });
export const blank = () => ({ kind: 'blank', text: '', chords: [] });
export const comment = (text) => ({ kind: 'comment', text, chords: [] });

const SECTION_RE = /^\s*(verse|v\.?|chorus|pre[- ]?chorus|post[- ]?chorus|bridge|intro|outro|tag|interlude|instrumental|ending|coda|vamp|hook|refrain|turnaround|break|solo|reprise|middle\s?8)\b/i;

export function isSectionText(t) {
  const s = t.trim();
  if (!s) return false;
  if (s.length > 45) return false;
  return SECTION_RE.test(s) || (/^[A-Za-z0-9 ()/'-]+:$/.test(s) && s.length < 30);
}

/* ---------------------------------- ChordPro --------------------------------- */

export function toChordPro(song) {
  const out = [`{title: ${song.title}}`];
  if (song.key) out.push(`{key: ${song.key}}`);
  if (song.originalKey && song.originalKey !== song.key) out.push(`{comment: Original key: ${song.originalKey}}`);
  if (song.style) out.push(`{sheet: ${JSON.stringify(song.style)}}`);
  out.push('');
  for (const line of song.lines) {
    if (line.kind === 'blank') { out.push(''); continue; }
    if (line.kind === 'section') { out.push(line.text.trim()); continue; }
    if (line.kind === 'comment') { out.push(`{comment: ${line.text}}`); continue; }
    out.push(inlineChords(line));
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n');
}

/** Insert [chord] markers at their character anchors. */
export function inlineChords(line) {
  const chords = [...(line.chords || [])].sort((a, b) => a.at - b.at);
  let out = '', prev = 0;
  for (const c of chords) {
    const at = Math.max(prev, Math.min(c.at, line.text.length));
    out += line.text.slice(prev, at) + `[${c.chord}]`;
    prev = at;
  }
  return out + line.text.slice(prev);
}

export function fromChordPro(text) {
  const song = newSong();
  song.lines = [];
  for (const raw of String(text).replace(/\r/g, '').split('\n')) {
    const t = raw.trim();
    const directive = t.match(/^\{([a-z_]+)\s*:?\s*(.*?)\}$/i);
    if (directive) {
      const name = directive[1].toLowerCase(), value = directive[2];
      if (name === 'title' || name === 't') song.title = value;
      else if (name === 'key') { song.key = value; song.originalKey = song.originalKey || value; }
      else if (name === 'sheet') {
        try { song.style = { ...defaultStyle(), ...JSON.parse(value) }; } catch { /* keep default */ }
      }
      // Our own transpose metadata: restore it, never show it as a line.
      else if ((name === 'comment' || name === 'c') && /^original key:\s*([A-G][#b]?m?)\s*$/i.test(value)) {
        song.originalKey = value.match(/^original key:\s*([A-G][#b]?m?)\s*$/i)[1];
      }
      else if (name.startsWith('start_of_') || name === 'comment' || name === 'c') {
        if (value) song.lines.push(comment(value));
      } else if (name.startsWith('end_of_') || name === 'new_page') { /* ignore */ }
      else if (value) song.lines.push(comment(`${name}: ${value}`));
      continue;
    }
    if (!t) { song.lines.push(blank()); continue; }
    // Legacy pollutant from older versions: our metadata saved as a lyric line.
    const legacyKey = t.match(/^original key:\s*([A-G][#b]?m?)\s*$/i);
    if (legacyKey) { song.originalKey = legacyKey[1]; continue; }
    if (isKeyLabelLine(t)) continue;
    if (/^\s*\(\d+\.\)\s*$/.test(t)) continue; // Chart ending marks: (1.) (2.)
    if (!raw.includes('[') && isSectionText(raw)) { song.lines.push(section(raw.trim())); continue; }
    song.lines.push(parseInlineLine(raw));
  }
  if (!song.key) {
    const k = detectKeyLabel(text) || detectTitleKeyTag(song.title);
    if (k) { song.key = k; song.originalKey = song.originalKey || k; }
  }
  return tidy(song);
}

/** Drop leading/trailing blanks and collapse consecutive blank lines. */
export function tidy(song) {
  const lines = song.lines.filter((l, i, a) => !(l.kind === 'blank' && i && a[i - 1].kind === 'blank'));
  while (lines.length && lines[0].kind === 'blank') lines.shift();
  while (lines.length && lines[lines.length - 1].kind === 'blank') lines.pop();
  return { ...song, lines };
}

/** "  [D]He [G]walks" -> lyric line with character anchors. */
export function parseInlineLine(raw) {
  const chords = [];
  let text = '';
  const re = /\[([^\]]*)\]/g;
  let last = 0, m;
  while ((m = re.exec(raw))) {
    text += raw.slice(last, m.index);
    const c = m[1].trim();
    if (c) chords.push({ at: text.length, chord: c });
    last = m.index + m[0].length;
  }
  text += raw.slice(last);
  return lyric(text, chords);
}

/* ------------------------- Classic two-line text format ----------------------- */

/** Chord line + lyric line. Positions preserved; widened only on collision. */
export function toPlainText(song) {
  const out = [song.title, song.key ? `(Key of ${song.key})` : '', ''];
  for (const line of song.lines) {
    if (line.kind === 'blank') { out.push(''); continue; }
    if (line.kind !== 'lyric') { out.push(line.text, ''); continue; }
    if (!line.chords.length) { out.push(line.text); continue; }
    let chordLine = '';
    for (const c of [...line.chords].sort((a, b) => a.at - b.at)) {
      const want = Math.max(c.at, chordLine.length ? chordLine.length + 1 : 0);
      chordLine = chordLine.padEnd(want, ' ') + c.chord;
    }
    out.push(chordLine.replace(/\s+$/, ''), line.text);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '');
}

/** Edge punctuation (brackets, quotes) ignored when testing a token. */
export function stripTokenEdges(tok) {
  return tok.replace(/^[\(\['"]+/, '').replace(/[\)\]'"]+$/, '');
}

export const ANNOT_RE = /^(\|+|:|\/|-|%|\d+x|x\d+|\(\d+x\)|\d+\.?|N\.?C\.?|repeat|tacet|simile|\(\d+\))$/i;

/**
 * True when a line consists only of chord symbols / rhythm marks.
 * Tolerant of annotations in brackets ("E (repeat x2)") and of lowercase
 * roots ("em a d g"); a single unknown word still disqualifies the line.
 */
/**
 * Find the key a sheet is printed in. Priority order matters: an explicit
 * "Key - D" / "(Key of D)" describes the PRINTED chords, while
 * "original key: B" describes the recording — only a fallback.
 */
const KEY_RES = [
  /\(\s*(?:original\s+)?key\s*(?:of|:)?\s*([A-G][#b]?m?)\s*\)/i,
  /(?:^|[\s(])(?<!original )key\s*[-:]\s*([A-G][#b]?m?)\b/i,
  /(?:^|[\s(])(?<!original )key\s+of\s+([A-G][#b]?m?)\b/i,
  /original\s+key\s*:\s*([A-G][#b]?m?)\b/i,
];
export function detectKeyLabel(text) {
  const t = String(text);
  for (const re of KEY_RES) {
    const m = t.match(re);
    if (m) return m[1][0].toUpperCase() + m[1].slice(1);
  }
  return '';
}

/** Artist-credit lines ("Brenton Brown, Paul Baloche") that must never be
 *  picked as the song title when sizes tie (common in OCR output). */
export function looksLikeCredit(text) {
  const t = String(text || '').trim();
  if (!t || looksLikeChordLine(text)) return false;
  if (/^(music\b|words?\b|lyrics\b|copyright|©|ccli|publishing)/i.test(t)) return true;
  return /^[A-Z][A-Za-z.'-]*( [A-Z][A-Za-z.'-]+)+,/.test(t);
}

/** Chord-sheet title tags: "HOSANNA (PRAISE IS RISING) [G*]", "Song [Am]".
 * Checked against the title line only, so a trailing inline chord mid-lyric
 * ("…washed a[D]way") can never be mistaken for a key label. */
export function detectTitleKeyTag(title) {
  const t = String(title || '').trim();
  const m = t.match(/[\]\)]\s*\[([A-G][#b]?m?)\*?\]\s*$/) ||
    t.match(/\[([A-G][#b]?m?)\*\]\s*$/);
  return m ? m[1][0].toUpperCase() + m[1].slice(1) : '';
}

/** A line that only states the key (never a lyric): "(Key of E)",
 *  "Key - D | Tempo..." no — that one carries more; pure labels, or any
 *  fully parenthesised line that carries key info. */
export function isKeyLabelLine(text) {
  const t = String(text).trim();
  if (/^\s*\(?\s*(?:original\s+)?key\s*(?:of|:|-)?\s*[A-G][#b]?m?\s*\)?\s*$/i.test(t)) return true;
  return /^\s*\(.*\)\s*$/.test(t) && !!detectKeyLabel(t);
}

export function looksLikeChordLine(text) {
  const t = text.trim();
  if (!t) return false;
  if (isSectionText(t)) return false;
  const tokens = t.split(/\s+/);
  let chords = 0;
  for (const tok of tokens) {
    const clean = stripTokenEdges(tok);
    if (!clean) continue;
    if (ANNOT_RE.test(clean)) continue;
    if (isChord(clean)) { chords++; continue; }
    return false;
  }
  return chords > 0;
}

export function fromPlainText(text) {
  const song = newSong();
  song.lines = [];
  const rows = String(text).replace(/\r/g, '').split('\n');
  let i = 0;
  if (rows.length && rows[0].trim() && !looksLikeChordLine(rows[0])) song.title = rows[0].trim();
  const keyMatch = String(text).match(/\(\s*key\s+of\s+([A-G][#b]?m?)\s*\)/i);
  if (keyMatch) { song.key = keyMatch[1]; song.originalKey = song.key; }
  if (!song.key) {
    const k = detectKeyLabel(text);
    if (k) { song.key = k; song.originalKey = k; }
  }
  for (; i < rows.length; i++) {
    const raw = rows[i];
    const t = raw.trim();
    if (!t) { song.lines.push(blank()); continue; }
    if (i === 0 && t === song.title) continue;
    if (isKeyLabelLine(t)) continue;
    if (/^\s*\(\d+\.\)\s*$/.test(t)) continue; // Chart ending marks: (1.) (2.)
    const legacyKey = t.match(/^original key:\s*([A-G][#b]?m?)\s*$/i);
    if (legacyKey) { song.originalKey = legacyKey[1]; continue; }
    if (isSectionText(raw)) { song.lines.push(section(t)); continue; }
    if (looksLikeChordLine(raw)) {
      const chords = [];
      const re = /\S+/g;
      let m;
      while ((m = re.exec(raw))) {
        const tok = m[0];
        chords.push({ at: m.index, chord: tok, rhythm: !isChord(tok) });
      }
      const next = rows[i + 1];
      const usable = next !== undefined && next.trim() && !looksLikeChordLine(next) && !isSectionText(next);
      if (usable) {
        const text = next.replace(/\s+$/, '');
        song.lines.push(lyric(text, chords.filter((c) => !c.rhythm).map((c) => ({ at: Math.min(c.at, text.length), chord: c.chord }))));
        i++;
      } else {
        song.lines.push(lyric('', chords.filter((c) => !c.rhythm).map((c) => ({ at: c.at, chord: c.chord }))));
      }
      continue;
    }
    song.lines.push(lyric(raw.replace(/\s+$/, '')));
  }
  return song;
}

/**
 * Move each chord anchor to the start of the word it belongs to.
 * Source PDFs made in Word usually print chords a little right of the syllable;
 * chord sheets read better when the chord sits on the word onset.
 */
export function snapChordsToWords(song) {
  const lines = song.lines.map((l) => {
    if (l.kind !== 'lyric' || !l.text || !(l.chords || []).length) return l;
    const text = l.text;
    const chords = l.chords.map((c) => {
      let at = Math.min(c.at, text.length);
      if (at >= text.length) return c; // chord after the last word: leave it
      if (/\s/.test(text[at])) {
        // In a gap: attach to the next word if there is one close by.
        let j = at;
        while (j < text.length && /\s/.test(text[j])) j++;
        if (j < text.length && j - at <= 4) at = j;
        return { ...c, at };
      }
      let start = at;
      while (start > 0 && !/\s/.test(text[start - 1])) start--;
      return { ...c, at: start };
    });
    return { ...l, chords };
  });
  return { ...song, lines };
}

/* ------------------------------- Pagination --------------------------------- */
/** Height of one model line in pt (pdf look: every row is an exact multiple
 *  of the baseline pitch, which is what makes page breaks predictable). */
export function blockHeight(line, pitch, lyricsOnly = false, numMode = 'chords') {
  if (line.kind !== 'lyric') return pitch;
  if (!line.chords.length || lyricsOnly) return pitch;
  // Numerals above chords need their own row.
  return numMode === 'both' ? pitch * 3 : pitch * 2;
}

export function footerHeight(style) {
  return (style.credits || []).reduce((h, c) => h + (c.size || 10) * 1.32, 0);
}

/**
 * Split song lines into print pages. Returns { pages, style, pitch }.
 * Pure function (no DOM) so tests can assert page breaks.
 *
 * Layout rules:
 *  - At least one row of space precedes every section heading that does not
 *    start a page. The source PDF's own blank rhythm is preserved (it may
 *    use two rows); a gap is only added where the model has none.
 *  - A section is kept together: if it (plus its gap) does not fit in the
 *    remaining space, the whole section moves to the next page. Only a
 *    section taller than a full page is ever split, header glued to its
 *    first line.
 */
export function paginate(song, { lyricsOnly = false, numMode = 'chords' } = {}) {
  const style = { ...defaultStyle(), ...(song.style || {}) };
  const pitch = style.pitch;
  const reserve = 42 + footerHeight(style); // footer zone at the foot of each page
  const cap = style.page[1] - style.top - reserve;
  // Real measured header when available (imported PDFs), else an estimate.
  const headerH = style.headerH != null ? style.headerH
    : style.title * 1.15 + (song.key ? pitch * 1.35 : 0);
  const hOf = (line) => blockHeight(line, pitch, lyricsOnly, numMode);

  // Group lines into sections (heading + body). Blank rhythm is preserved
  // as-is; gaps are only ever added, never removed.
  const groups = [];
  let cur = { header: null, lines: [] };
  const flush = () => {
    if (cur.header || cur.lines.length) groups.push(cur);
    cur = { header: null, lines: [] };
  };
  for (const line of song.lines) {
    if (line.kind === 'section') { flush(); cur.header = line; }
    else cur.lines.push(line);
  }
  flush();

  const pages = [[]];
  let used = headerH;
  let empty = true;
  let endsBlank = false; // last placed line on this page is a blank row
  const fits = (h) => used + h <= cap + 1e-6;
  const place = (line) => {
    pages[pages.length - 1].push(line);
    used += hOf(line);
    empty = false;
    endsBlank = line.kind === 'blank';
  };
  const newPage = () => { pages.push([]); used = 0; empty = true; endsBlank = false; };
  // One breathing row before a heading, unless the rhythm already has one.
  const gapFor = (g) => (!empty && g.header && !endsBlank ? pitch : 0);

  for (const g of groups) {
    const bodyH = (g.header ? hOf(g.header) : 0) + g.lines.reduce((a, l) => a + hOf(l), 0);
    if (bodyH + pitch <= cap + 1e-6) {
      // Fits on one page: keep it whole, moving it over if needed.
      if (!empty && !fits(bodyH + gapFor(g))) newPage();
      if (gapFor(g)) place(blank());
      if (g.header) place(g.header);
      for (const line of g.lines) place(line);
      continue;
    }
    // Oversized section (taller than a page): split, header glued to first line.
    let first = true;
    const items = [...(g.header ? [g.header] : []), ...g.lines];
    for (const line of items) {
      const isHead = first && !!g.header;
      first = false;
      let need = hOf(line);
      if (isHead) need += pitch; // keep the first line with its heading
      if (isHead && gapFor(g)) need += pitch; // + the gap before the heading
      if (!empty && !fits(need)) newPage();
      if (isHead && gapFor(g)) place(blank());
      place(line);
    }
  }
  return { pages, style, pitch };
}

/* -------------------------------- Transposing -------------------------------- */

export function transposeSong(song, semitones, opts = {}) {
  const lines = song.lines.map((l) => ({
    ...l,
    chords: (l.chords || []).map((c) => ({ ...c, chord: transposeChord(c.chord, semitones, opts) })),
  }));
  return { ...song, lines };
}

/**
 * Resolve a project entry to a display-ready song: transpose the stored song
 * to the entry's pinned key (a no-op when they already match).
 */
export function transposeToKey(song, targetKey) {
  if (!targetKey || targetKey === song.key) return song;
  const next = transposeSong(song, keyDistance(song.key, targetKey), { key: targetKey });
  next.key = targetKey;
  if (!next.originalKey) next.originalKey = song.originalKey || song.key;
  return next;
}

export function songStats(song) {
  const set = new Set();
  for (const l of song.lines) for (const c of l.chords || []) set.add(c.chord);
  return { lines: song.lines.length, chords: set.size, chordList: [...set] };
}

/* ------------------------- duplicate detection -------------------------- */

/** Normalized title for grouping (strips ReChord's " (2)" copy suffixes). */
export function normTitle(title) {
  return String(title || '').replace(/\s*\(\d+\)\s*$/, '').trim().toLowerCase() || 'untitled';
}

/** Content lines for comparison: layout/style metadata is excluded because a
 *  re-import of the same PDF can measure slightly different positions. */
export function songContentLines(text) {
  return String(text || '').replace(/\r/g, '').split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^\{sheet:/i.test(l));
}

export function songFingerprint(text) {
  return songContentLines(text).join('\n').toLowerCase().replace(/[ \t]+/g, ' ');
}

/** Jaccard similarity over content lines (0..1). */
export function lineSimilarity(aLines, bLines) {
  const A = new Set(aLines), B = new Set(bLines);
  if (!A.size && !B.size) return 1;
  let inter = 0;
  for (const l of A) if (B.has(l)) inter++;
  return inter / (A.size + B.size - inter);
}

/**
 * Group likely-duplicate library files.
 * files: [{name, title, text}]
 * returns [{kind: 'exact'|'similar', members: [file, ...]}]
 * - exact: byte-identical music content (re-imports), whatever the names;
 * - similar: same normalized title + line similarity >= 0.6 (edited versions).
 */
export function findDuplicates(files) {
  const groups = [];
  const claimed = new Set();
  const fps = files.map((f) => ({ f, fp: songFingerprint(f.text) }));
  const byFp = new Map();
  for (const { f, fp } of fps) {
    if (!byFp.has(fp)) byFp.set(fp, []);
    byFp.get(fp).push(f);
  }
  for (const members of byFp.values()) {
    if (members.length > 1) {
      groups.push({ kind: 'exact', members: [...members] });
      members.forEach((m) => claimed.add(m.name));
    }
  }
  const byTitle = new Map();
  for (const { f } of fps) {
    if (claimed.has(f.name)) continue;
    const t = normTitle(f.title || f.name);
    if (!byTitle.has(t)) byTitle.set(t, []);
    byTitle.get(t).push(f);
  }
  const linesOf = (f) => songContentLines(f.text).map((l) => l.toLowerCase());
  for (const members of byTitle.values()) {
    if (members.length < 2) continue;
    const rest = [...members];
    while (rest.length) {
      const seed = rest.shift();
      const cluster = [seed];
      const seedLines = linesOf(seed);
      for (let i = rest.length - 1; i >= 0; i--) {
        if (lineSimilarity(seedLines, linesOf(rest[i])) >= 0.6) cluster.push(rest.splice(i, 1)[0]);
      }
      if (cluster.length > 1) {
        groups.push({ kind: 'similar', members: cluster });
        cluster.forEach((m) => claimed.add(m.name));
      }
    }
  }
  return groups;
}
