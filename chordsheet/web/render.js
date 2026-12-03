/**
 * render.js — draws the song as printed pages.
 *
 * "pdf" look: same typeface, point sizes, bold black chords, baseline pitch,
 * margins and superscript extensions as the source PDF. Chords are positioned
 * by MEASURING the lyric prefix in that exact font (proportional fonts cannot
 * be aligned with character counts or `ch` units).
 *
 * Pagination is computed, not left to the browser: every row is an exact
 * multiple of the baseline pitch, so page breaks land where the source PDF
 * breaks, and the small-print footer sits inside every page (never overlapped).
 *
 * "mono" look: classic monospace chord sheet, chords anchored with `ch` units.
 */
import { defaultStyle, paginate, footerHeight } from './model.js';
import { chordToRoman } from './roman.js';

let ctx;
function measure(text, font) {
  if (!ctx) ctx = document.createElement('canvas').getContext('2d');
  ctx.font = font;
  return ctx.measureText(text).width;
}

export function fontStack(name) {
  const n = String(name || 'Arial').trim();
  if (/^liberation sans/i.test(n)) return '"Liberation Sans", Arial, Helvetica, sans-serif';
  if (/^calibri/i.test(n)) return `"${n}", Calibri, "Segoe UI", sans-serif`;
  return `"${n}", Arial, Helvetica, sans-serif`;
}

const MONO_STACK = '"Cascadia Mono", Consolas, "Courier New", monospace';

/** E7 -> E<sup>7</sup>, C#m7 -> C#m<sup>7</sup> (as printed in the source PDFs). */
function setChordText(span, chord, superscripts) {
  if (!superscripts || !/\d/.test(chord)) {
    span.textContent = chord;
    return;
  }
  span.innerHTML = '';
  let last = 0;
  for (const m of chord.matchAll(/\d+/g)) {
    span.appendChild(document.createTextNode(chord.slice(last, m.index)));
    const sup = document.createElement('sup');
    sup.textContent = m[0];
    span.appendChild(sup);
    last = m.index + m[0].length;
  }
  span.appendChild(document.createTextNode(chord.slice(last)));
}

const el = (tag, cls, text) => {
  const d = document.createElement(tag);
  if (cls) d.className = cls;
  if (text !== undefined) d.textContent = text;
  return d;
};

/** Rendering options for one lyric line (shared by full render and live re-layout). */
export function lyricLineOpts(song, look, { lyricsOnly = false, numMode = 'chords', monoSize = 15 } = {}) {
  const style = { ...defaultStyle(), ...(song.style || {}) };
  if (look === 'mono') {
    return { family: MONO_STACK, bodySize: `${monoSize}px`, pitch: '1.15em', mono: true, lyricsOnly, style, numMode, songKey: song.key || '' };
  }
  if (look === 'studio') {
    // Redesign sheet: always Arial at the song's size, flowing columns.
    return { family: `"Arial", "Liberation Sans", Helvetica, sans-serif`, bodySize: `${style.body}pt`, pitch: `${style.pitch}pt`, mono: false, lyricsOnly, style, numMode, songKey: song.key || '' };
  }
  return { family: fontStack(style.font), bodySize: `${style.body}pt`, pitch: `${style.pitch}pt`, mono: false, lyricsOnly, style, numMode, songKey: song.key || '' };
}

function renderLyricLine(line, o) {
  const wrap = el('div', 'sline');
  const text = el('div', 'lyrics', line.text || ' ');
  text.style.lineHeight = o.pitch;
  wrap.appendChild(text);
  relayoutLyricLine(wrap, line, o);
  return wrap;
}

/**
 * Rebuild the chord/numeral overlay rows of an existing .sline wrap in
 * place (the .lyrics div — and the user's caret — is left untouched).
 * Used by direct chart editing after lyric text changes.
 */
export function relayoutLyricLine(wrap, line, { family, bodySize, pitch, mono, lyricsOnly, style, numMode = 'chords', songKey = '' }) {
  wrap.querySelectorAll('.numrow,.chordrow').forEach((n) => n.remove());
  wrap.classList.toggle('no-chord-line', !(line.chords || []).length);
  const anchor = wrap.querySelector('.lyrics');
  const showNums = (numMode === 'both' || numMode === 'numerals') && songKey && !lyricsOnly;
  const numeralOf = (chord) => chordToRoman(chord, songKey);
  let withNums = false;
  if ((line.chords || []).length && !lyricsOnly) {
    if (numMode === 'both' && songKey) {
      withNums = true;
      const numrow = el('div', 'numrow');
      const numFont = `700 ${bodySize} ${family}`;
      let numRight = -Infinity;
      for (const c of [...line.chords].sort((a, b) => a.at - b.at)) {
        const label = numeralOf(c.chord);
        const s = el('span', 'num');
        s.style.lineHeight = pitch;
        setChordText(s, label, !mono && style.sup);
        if (mono) {
          const left = Math.max(c.at, numRight < 0 ? 0 : numRight);
          s.style.left = `${left}ch`;
          numRight = left + label.length + 1;
        } else {
          let left = measure(line.text.slice(0, c.at), `${bodySize} ${family}`);
          if (left < numRight) left = numRight;
          s.style.left = `${left}px`;
          numRight = left + measure(label, numFont) + measure(' ', numFont);
        }
        numrow.appendChild(s);
      }
      wrap.insertBefore(numrow, anchor);
    }
    const row = el('div', 'chordrow');
    const lyricFont = `${bodySize} ${family}`;
    const chordFont = `700 ${bodySize} ${family}`;
    let prevRight = -Infinity;
    for (const c of [...line.chords].sort((a, b) => a.at - b.at)) {
      const label = numMode === 'numerals' && showNums ? numeralOf(c.chord) : c.chord;
      const s = el('span', 'chord');
      s.style.lineHeight = pitch;
      setChordText(s, label, !mono && style.sup);
      if (mono) {
        const left = Math.max(c.at, prevRight < 0 ? 0 : prevRight);
        s.style.left = `${left}ch`;
        prevRight = left + label.length + 1;
      } else {
        // Exact x position = width of the lyric before the anchor, in Arial.
        let left = measure(line.text.slice(0, c.at), lyricFont);
        if (left < prevRight) left = prevRight; // widen only to avoid overlap
        s.style.left = `${left}px`;
        prevRight = left + measure(label, chordFont) + measure(' ', chordFont);
      }
      row.appendChild(s);
    }
    wrap.insertBefore(row, anchor);
  }
  wrap.classList.toggle('with-numerals', withNums);
}

function renderCredits(style) {
  const foot = el('div', 'credits');
  for (const credit of style.credits || []) {
    const d = el('div', 'credit', credit.text);
    d.style.fontFamily = fontStack(credit.font || style.font);
    d.style.fontSize = `${credit.size || style.body * 0.8}pt`;
    d.style.lineHeight = `${(credit.size || 10) * 1.32}pt`;
    foot.appendChild(d);
  }
  return foot;
}

function renderPdf(container, song, opts) {
  const numMode = opts.numMode || 'chords';
  const { pages, style, pitch } = paginate(song, { lyricsOnly: !!opts.lyricsOnly, numMode });
  const family = fontStack(style.font);
  const bodySize = `${style.body}pt`;
  const pitchCss = `${pitch}pt`;
  const [pageW, pageH] = style.page;
  const bottomPad = Math.max(48, 42 + footerHeight(style));

  container.className = 'sheet pdf';
  container.innerHTML = '';
  container.style.width = '';

  pages.forEach((lines, pi) => {
    const page = el('div', 'page');
    page.style.width = `${pageW}pt`;
    page.style.minHeight = `${pageH}pt`;
    page.style.padding = `${style.top}pt 40pt ${bottomPad}pt ${style.left}pt`;
    page.style.fontFamily = family;
    page.style.fontSize = bodySize;
    page.style.setProperty('--pitch', pitchCss);
    page.style.setProperty('--pageleft', `${style.left}pt`);

    if (pi === 0) {
      const h1 = el('h1', 'sheet-title', song.title);
      h1.style.fontFamily = family;
      h1.style.fontSize = `${style.title}pt`;
      h1.dataset.direct = 'title';
      page.appendChild(h1);
      if (song.key) {
        const key = el('div', 'sheet-key', `(Key of ${song.key})`);
        key.style.lineHeight = pitchCss;
        key.dataset.direct = 'key';
        page.appendChild(key);
      }
    }
    const miOf = new Map(song.lines.map((l, i) => [l, i]));
    for (const line of lines) {
      if (line.kind === 'blank') { page.appendChild(el('div', 'gap')); continue; }
      if (line.kind !== 'lyric') {
        const d = el('div', line.kind, line.text);
        d.style.lineHeight = pitchCss;
        d.dataset.mi = miOf.get(line) ?? -1;
        page.appendChild(d);
        continue;
      }
      const w = renderLyricLine(line, {
        family, bodySize, pitch: pitchCss, mono: false,
        lyricsOnly: !!opts.lyricsOnly, style, numMode, songKey: song.key || '',
      });
      w.dataset.mi = miOf.get(line) ?? -1;
      page.appendChild(w);
    }
    if (style.credits && style.credits.length) page.appendChild(renderCredits(style));
    container.appendChild(page);
  });
  return style;
}

function renderMono(container, song, opts) {
  const style = { ...defaultStyle(), ...(song.style || {}) };
  const family = MONO_STACK;
  const bodySize = `${opts.monoSize || 15}px`;
  const pitchCss = '1.15em';

  container.className = `sheet mono${opts.lyricsOnly ? ' no-chords' : ''}`;
  container.innerHTML = '';
  container.style.fontFamily = family;
  container.style.fontSize = bodySize;
  container.style.setProperty('--pitch', pitchCss);

  const h1m = el('h1', 'sheet-title', song.title);
  h1m.dataset.direct = 'title';
  container.appendChild(h1m);
  if (song.key) {
    const keym = el('div', 'sheet-key', `(Key of ${song.key})`);
    keym.dataset.direct = 'key';
    container.appendChild(keym);
  }
  song.lines.forEach((line, mi) => {
    if (line.kind === 'blank') { container.appendChild(el('div', 'gap')); return; }
    if (line.kind !== 'lyric') {
      const d = el('div', line.kind, line.text);
      d.dataset.mi = mi;
      container.appendChild(d);
      return;
    }
    const w = renderLyricLine(line, {
      family, bodySize, pitch: pitchCss, mono: true,
      lyricsOnly: !!opts.lyricsOnly, style, numMode: opts.numMode || 'chords', songKey: song.key || '',
    });
    w.dataset.mi = mi;
    container.appendChild(w);
  });
  return style;
}

/**
 * Studio look (redesign default): flowing two-column sheet, Arial body,
 * royal section pills, tag row. Same .sline/.chord DOM as the PDF look so
 * direct editing, drag-and-drop, transpose and numerals work unchanged.
 */
function renderStudio(container, song, opts) {
  const numMode = opts.numMode || 'chords';
  const o = lyricLineOpts(song, 'studio', { lyricsOnly: !!opts.lyricsOnly, numMode });
  container.className = `sheet studio${o.lyricsOnly ? ' no-chords' : ''}`;
  container.innerHTML = '';
  container.style.setProperty('--pitch', o.pitch);
  container.style.fontSize = o.bodySize;
  const chordCount = song.lines.reduce((n, l) => n + ((l.chords || []).length), 0);

  const h1 = el('h1', 'stitle', song.title);
  h1.dataset.direct = 'title';
  container.appendChild(h1);
  if (song.key) {
    const key = el('div', 'skey', `(Key of ${song.key})`);
    key.dataset.direct = 'key';
    container.appendChild(key);
  }
  const tags = el('div', 'stags');
  if (song.key) tags.appendChild(el('span', 'stag', `Key of ${song.key}`));
  tags.appendChild(el('span', 'stag', `${chordCount} chord${chordCount === 1 ? '' : 's'}`));
  if (o.lyricsOnly) tags.appendChild(el('span', 'stag', 'lyrics only'));
  container.appendChild(tags);

  const cols = el('div', 'cols');
  container.appendChild(cols);
  let sec = null;
  const miOf = new Map(song.lines.map((l, i) => [l, i]));
  const flushSec = () => { sec = null; };
  for (const line of song.lines) {
    const mi = miOf.get(line) ?? -1;
    if (line.kind === 'blank') {
      cols.appendChild(el('div', 'gap'));
      continue;
    }
    if (line.kind === 'section') {
      sec = el('div', 'sec');
      const h = el('h3', 'section', line.text);
      h.dataset.mi = mi;
      sec.appendChild(h);
      cols.appendChild(sec);
      continue;
    }
    if (line.kind !== 'lyric') {
      flushSec();
      const d = el('div', line.kind, line.text);
      d.style.lineHeight = o.pitch;
      d.dataset.mi = mi;
      cols.appendChild(d);
      continue;
    }
    const w = renderLyricLine(line, o);
    w.dataset.mi = mi;
    (sec || cols).appendChild(w);
  }
  if (o.style.credits && o.style.credits.length) {
    const foot = el('div', 'credits');
    for (const credit of o.style.credits || []) {
      const d = el('div', 'credit', credit.text);
      d.style.fontFamily = `"Arial", "Liberation Sans", Helvetica, sans-serif`;
      d.style.fontSize = `${credit.size || o.style.body * 0.8}pt`;
      foot.appendChild(d);
    }
    cols.appendChild(foot);
  }
  return o.style;
}

export function renderSheet(container, song, opts = {}) {
  const look = opts.look || 'pdf';
  const style = look === 'mono'
    ? renderMono(container, song, opts)
    : look === 'studio'
      ? renderStudio(container, song, opts)
      : renderPdf(container, song, opts);
  applyPrintPage(style, look);
  return style;
}

/**
 * Printed output uses the exact source page size. In pdf look each .page is
 * exactly one sheet, so printing is just one page per div.
 */
export function applyPrintPage(style, look = 'pdf') {
  let tag = document.getElementById('print-page-size');
  if (!tag) {
    tag = document.createElement('style');
    tag.id = 'print-page-size';
    document.head.appendChild(tag);
  }
  const [w, h] = (style && style.page) || [595.32, 841.92];
  if (look === 'mono' || look === 'studio') {
    // Flowing looks print as normal documents; the browser paginates.
    tag.textContent = '';
    return;
  }
  // min-height (not height): a box exactly as tall as the page plus a
  // sub-pixel rounding epsilon is what spawns phantom blank pages in
  // Chromium. 0.75pt short is invisible (0.26mm) and keeps footers at the foot.
  tag.textContent =
    `@page { size: ${w}pt ${h}pt; margin: 0; }` +
    `@media print { .page { height: auto; min-height: calc(${h}pt - 0.75pt); } }`;
}
