import { keyDistance, parseKey, spellPitch, keyPrefersFlats } from './chords.js';
import {
  newSong, toChordPro, fromChordPro, toPlainText, fromPlainText, transposeSong, songStats, tidy,
  snapChordsToWords, isSectionText, paginate, transposeToKey, defaultStyle,
  songFingerprint, lyric, section, detectKeyLabel,
} from './model.js';
import { importPdf, TEMPLATE } from './pdfimport.js';
import { renderSheet, applyPrintPage, relayoutLyricLine, lyricLineOpts } from './render.js?v=23';
import { chordToRoman } from './roman.js';

const $ = (id) => document.getElementById(id);
const state = {
  view: 'project',
  song: newSong(),
  fileName: null,        // name on disk
  originalText: null,    // ChordPro at the imported/original key
  dirty: false,
  lyricsOnly: false,
  look: localStorage.getItem('chordsheet.look.v2') || 'studio',
  numMode: localStorage.getItem('rechord.nummode') || 'chords',
  theme: localStorage.getItem('rechord.theme') || 'studio',
  project: { title: '', entries: [], cover: true },
  projectName: null,     // filename on disk
  projectDirty: false,
  // When a song is opened via a project's "Edit song" row, this remembers
  // where to return: { entryIdx, songName }. Null = opened from library.
  editContext: null,
};

const songCache = {}; // library name -> ChordPro text (for project previews)

const MAJOR = ['C', 'C#', 'Db', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
const MINOR = ['Am', 'Bbm', 'Bm', 'Cm', 'C#m', 'Dm', 'Ebm', 'Em', 'Fm', 'F#m', 'Gm', 'G#m'];

/* ---------------------------------- helpers --------------------------------- */

function msg(text, isError = false) {
  const box = $('toasts');
  while (box.children.length >= 4) box.firstChild.remove();
  const t = document.createElement('div');
  t.className = 'toast' + (isError ? ' error' : '');
  t.textContent = text;
  const timer = setTimeout(dismiss, 4500);
  t.onclick = dismiss;
  box.appendChild(t);
  function dismiss() { clearTimeout(timer); t.classList.add('out'); setTimeout(() => t.remove(), 260); }
}

/* ChordPro syntax highlighting (overlay behind the transparent textarea). */
function escapeHtml(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function updateHl() {
  const value = $('editor').value;
  $('editor-hl-code').innerHTML = value.split('\n').map((line) => {
    const esc = escapeHtml(line);
    if (/^\s*\{.*\}\s*$/.test(line)) return `<span class="tok-dir">${esc}</span>`;
    if (!esc.trim()) return '';
    if (!line.includes('[') && isSectionText(line)) return `<span class="tok-sec">${esc}</span>`;
    return esc.replace(/\[([^\]\n]*)\]/g, '<span class="tok-chord">[$1]</span>');
  }).join('\n') + (value.endsWith('\n') ? ' ' : '');
  syncHl();
}
function syncHl() {
  const t = $('editor');
  $('editor-hl').scrollTop = t.scrollTop;
  $('editor-hl').scrollLeft = t.scrollLeft;
}

function fmtPt(v) {
  return String(Math.round((+v || 0) * 10) / 10).replace(/\.0$/, '');
}

/** Keep the Word-style bar in sync with the song's {sheet:} style. */
function syncStyleBar(song) {
  const st = { ...defaultStyle(), ...((song && song.style) || {}) };
  const set = (id, text) => { const n = $(id); if (n) n.textContent = text; };
  set('body-size-val', fmtPt(st.body));
  set('title-size-val', fmtPt(st.title));
  set('pitch-val', fmtPt(st.pitch));
  const font = $('style-font');
  if (font) {
    if (![...font.options].some((o) => o.value === st.font)) {
      const o = document.createElement('option');
      o.value = o.textContent = st.font;
      font.prepend(o);
    }
    font.value = st.font;
  }
}

/** Mutate the song's {sheet:} style through the editor (source of truth). */
function patchStyle(patch) {
  const song = currentSong();
  song.style = { ...defaultStyle(), ...(song.style || {}), ...patch };
  setSong(song);
  markDirty();
}

/**
 * Click-to-edit: a click on any chart line or chord jumps to that exact
 * spot in the Source editor (chord names get selected, ready to retype).
 */
function jumpChartToEditor(e) {
  // In direct-edit mode the chart itself is the editor — nothing to jump to.
  if ($('workspace').classList.contains('no-source')) return;
  const block = e.target.closest('.sline, .section, .comment');
  if (!block || !$('preview').contains(block)) return;
  state.song = currentSong(); // editor text is the source of truth
  // Rendered blocks (gaps aside) run in model order across pages, in both looks.
  const blocks = [...$('preview').querySelectorAll('.section, .sline, .comment')];
  const domIdx = blocks.indexOf(block);
  if (domIdx < 0) return;
  const nonBlank = state.song.lines
    .map((l, i) => ({ l, i }))
    .filter(({ l }) => l.kind !== 'blank');
  const target = nonBlank[domIdx];
  if (!target) return;
  // Source lines: leading {directives}, one blank, then one line per model line.
  const src = $('editor').value.split('\n');
  let head = 0;
  while (head < src.length && /^\s*\{.*\}\s*$/.test(src[head])) head++;
  if (src[head] === '') head++;
  const srcLine = head + target.i;
  const lineText = src[srcLine] ?? '';
  // Which chord was hit? Ordinal among its row == ordinal among [..] tokens.
  let k = -1;
  const hit = e.target.closest('.chord, .num');
  if (hit && hit.parentElement && target.l.kind === 'lyric') {
    k = [...hit.parentElement.children].indexOf(hit);
  }
  const ws = $('workspace');
  if (ws.classList.contains('chart-only') || ws.classList.contains('preview-only')) {
    $('seg-split').click();
  }
  const ed = $('editor');
  ed.focus({ preventScroll: true });
  const base = src.slice(0, srcLine).join('\n').length + (srcLine > 0 ? 1 : 0);
  if (k >= 0) {
    const re = /\[([^\]\n]*)\]/g;
    let m, n = -1, start = -1, end = -1;
    while ((m = re.exec(lineText))) {
      n++;
      if (n === k) { start = m.index; end = m.index + m[0].length; break; }
    }
    if (start >= 0) ed.setSelectionRange(base + start + 1, base + end - 1);
    else ed.setSelectionRange(base, base + lineText.length);
  } else {
    ed.setSelectionRange(base, base + lineText.length);
  }
  ed.scrollTop = Math.max(0, srcLine * 22.5 - ed.clientHeight / 2);
  syncHl();
}

function accidentalOpts(fallbackKey) {
  const mode = $('accidentals').value;
  if (mode === 'sharp') return { pref: 'sharp' };
  if (mode === 'flat') return { pref: 'flat' };
  return fallbackKey ? { key: fallbackKey } : {};
}

/* ------------------------- direct chart editing -------------------------
 * Word-like editing: the middle chart is the editor. Lyric / section / title
 * / key lines are contenteditable; chords rename in place (click), drag with
 * the mouse to move (within or across lines), insert with Ctrl+K
 * or the + Chord button, nudge with Alt+arrows, delete by clearing the name.
 * state.song stays the source of truth; the Source panel is just a mirror.
 */
function directModeActive() {
  return state.view === 'song' && $('workspace').classList.contains('no-source');
}

/** Chart visible in song view (any of Source/Split/Chart modes). Chord
 *  chips can be dragged/renamed/nudged whenever the chart is on screen. */
function songChartActive() {
  return state.view === 'song' && !$('workspace').hidden;
}

function setDirectEdit(on) {
  const prev = $('preview');
  if (!prev) return;
  prev.classList.toggle('direct', on);
  prev.querySelectorAll('.lyrics,.section,.comment,.sheet-title,.sheet-key,.stitle,.skey').forEach((n) => {
    n.contentEditable = on ? 'true' : 'false';
    n.spellcheck = false;
  });
  // Tag every chord span with its model address so rename/nudge/drag hit
  // the right anchor even when the row is sorted by position. Always tagged
  // (not just in chart mode) so chords can be dragged in split view too.
  prev.querySelectorAll('.sline[data-mi]').forEach(tagChordSpans);
}

/** Stamp a rendered row's chord spans with their model address. Must run
 *  after EVERY span rebuild — including incremental relayouts — or drag
 *  silently stops working on the rebuilt row. */
function tagChordSpans(wrap) {
  const line = state.song.lines[+wrap.dataset.mi];
  if (!line || line.kind !== 'lyric') return;
  const sorted = [...(line.chords || [])].sort((a, b) => a.at - b.at);
  wrap.querySelectorAll('.chordrow .chord').forEach((s, k) => {
    const obj = sorted[k];
    s.dataset.mi = wrap.dataset.mi;
    s.dataset.ci = obj ? line.chords.indexOf(obj) : -1;
  });
}

/** Resolve a chord span to its model address from live DOM order (robust
 *  even if the span was rebuilt without tags). */
function resolveChord(span) {
  const wrap = span && span.closest ? span.closest('.sline[data-mi]') : null;
  if (!wrap) return null;
  const mi = +wrap.dataset.mi;
  const line = state.song.lines[mi];
  if (!line || line.kind !== 'lyric') return null;
  const spans = [...wrap.querySelectorAll('.chordrow .chord')];
  const sorted = [...(line.chords || [])].sort((a, b) => a.at - b.at);
  const obj = sorted[Math.max(0, spans.indexOf(span))];
  if (!obj) return null;
  const ci = line.chords.indexOf(obj);
  span.dataset.mi = String(mi);
  span.dataset.ci = String(ci);
  return { mi, ci, obj };
}

function miOfNode(node) {
  const b = node && node.closest ? node.closest('[data-mi]') : null;
  return b ? +b.dataset.mi : -1;
}

function caretCharOffset(el) {
  const sel = getSelection();
  if (!sel.rangeCount) return 0;
  const r = sel.getRangeAt(0);
  if (!el.contains(r.startContainer)) return 0;
  const upto = (node, off) => {
    let n = 0;
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let t;
    while ((t = walker.nextNode())) {
      if (t === node) return n + Math.min(off, t.length);
      n += t.length;
    }
    return n;
  };
  if (r.startContainer.nodeType === 3) return upto(r.startContainer, r.startOffset);
  let n = 0;
  const kids = r.startContainer.childNodes;
  for (let i = 0; i < Math.min(r.startOffset, kids.length); i++) n += kids[i].textContent.length;
  if (r.startContainer !== el) n += upto(r.startContainer, r.startContainer.textContent.length);
  return n;
}

function setCaretIn(el, offset) {
  el.focus({ preventScroll: true });
  const sel = getSelection();
  const r = document.createRange();
  const nodes = [];
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let t;
  while ((t = walker.nextNode())) nodes.push(t);
  if (!nodes.length) { r.setStart(el, 0); r.collapse(true); }
  else {
    let rest = Math.max(0, offset || 0), node = nodes[0], off = 0;
    for (const x of nodes) {
      if (rest <= x.length) { node = x; off = rest; break; }
      rest -= x.length; node = x; off = x.length;
    }
    r.setStart(node, Math.min(off, node.length));
    r.collapse(true);
  }
  sel.removeAllRanges();
  sel.addRange(r);
}

function relayoutPreviewLine(mi) {
  const song = state.song;
  const line = song.lines[mi];
  if (!line || line.kind !== 'lyric') return;
  const wrap = $('preview').querySelector(`.sline[data-mi="${mi}"]`);
  if (!wrap) return;
  relayoutLyricLine(wrap, line, lyricLineOpts(song, state.look, { lyricsOnly: state.lyricsOnly, numMode: state.numMode }));
  tagChordSpans(wrap); // rebuilt spans need fresh model addresses
}

function syncPreviewEdit() {
  $('song-title').value = state.song.title;
  $('key-now').textContent = state.song.key || '–';
  $('editor').value = toChordPro(state.song);
  updateHl();
  updateChips(state.song);
  markDirty();
}

/** Lyric <-> section to match the ChordPro parser, so the model and a
 *  re-parse of the mirrored Source always agree. */
function maybeConvertKind(mi) {
  const check = (i) => {
    const line = state.song.lines[i];
    if (!line) return;
    if (line.kind === 'lyric' && !(line.chords || []).length && isSectionText(line.text)) {
      state.song.lines[i] = section(line.text.trim());
    } else if (line.kind === 'section' && !isSectionText(line.text)) {
      state.song.lines[i] = lyric(line.text, []);
    }
  };
  if (mi >= 0) check(mi);
  else state.song.lines.forEach((_, i) => check(i));
}

function commitPreviewEdit(pos) {
  maybeConvertKind(pos && pos.mi >= 0 ? pos.mi : -1);
  setSong(state.song);
  if (pos) focusLogical(pos);
  markDirty();
}

function focusLogical(pos) {
  if (!pos) return;
  const prev = $('preview');
  if (pos.sub === 'title' || pos.sub === 'key') {
    const n = prev.querySelector(pos.sub === 'title' ? '[data-direct="title"]' : '[data-direct="key"]');
    if (n) setCaretIn(n, pos.offset || 0);
    return;
  }
  const wrap = prev.querySelector(`[data-mi="${pos.mi}"]`);
  if (!wrap) return;
  if (pos.sub === 'chord' && pos.chord) {
    const line = state.song.lines[pos.mi];
    if (line) {
      const sorted = [...(line.chords || [])].sort((a, b) => a.at - b.at);
      const spans = wrap.querySelectorAll('.chordrow .chord');
      const s = spans[Math.max(0, sorted.indexOf(pos.chord))];
      if (s) { armChord(s); return; }
    }
  }
  const target = wrap.classList.contains('lyrics') ? wrap : (wrap.querySelector('.lyrics') || wrap);
  setCaretIn(target, pos.offset || 0);
}

let armedChord = null;
function chordLabelOf(span) {
  const hit = resolveChord(span);
  return hit ? hit.obj.chord : span.textContent;
}

function armChord(span) {
  if (!songChartActive()) return;
  if (span.contentEditable === 'true') return; // already editing: keep caret
  if (!resolveChord(span)) return;
  document.querySelectorAll('#preview .chord[contenteditable="true"]').forEach((s) => {
    if (s !== span) s.contentEditable = 'false';
  });
  span.textContent = chordLabelOf(span); // flatten <sup> for plain-text editing
  span.contentEditable = 'true';
  span.spellcheck = false;
  span.focus({ preventScroll: true });
  const sel = getSelection();
  const r = document.createRange();
  r.selectNodeContents(span);
  sel.removeAllRanges();
  sel.addRange(r);
  armedChord = { mi: +span.dataset.mi, ci: +span.dataset.ci };
}

function commitArmedChord(span, refocus = true) {
  const mi = +span.dataset.mi, ci = +span.dataset.ci;
  const line = state.song.lines[mi];
  const c = line && line.chords && line.chords[ci];
  span.contentEditable = 'false';
  armedChord = null;
  if (!c) { commitPreviewEdit(null); return; }
  const label = span.textContent.replace(/\n/g, '').trim();
  if (!label) line.chords.splice(ci, 1);
  else c.chord = label;
  if (refocus) commitPreviewEdit(label ? { mi, sub: 'chord', chord: c } : { mi, sub: 'lyric', offset: Math.min(c.at, line.text.length) });
  else commitPreviewEdit(null);
}

function insertChordAtCaret() {
  if (!directModeActive()) return;
  const sel = getSelection();
  let lyr = null;
  if (sel.rangeCount) {
    const an = sel.anchorNode;
    if (an) lyr = an.nodeType === 1 ? an.closest('.lyrics') : (an.parentElement ? an.parentElement.closest('.lyrics') : null);
  }
  if (!lyr || !$('preview').contains(lyr)) { msg('Click into a lyric line first, then + Chord.', true); return; }
  const mi = miOfNode(lyr);
  const line = state.song.lines[mi];
  if (!line || line.kind !== 'lyric') return;
  const at = Math.max(0, Math.min(caretCharOffset(lyr), line.text.length));
  const obj = { at, chord: '?' };
  line.chords.push(obj);
  commitPreviewEdit({ mi, sub: 'chord', chord: obj });
}

function splitLyricLine(mi, offset) {
  const line = state.song.lines[mi];
  if (!line || line.kind !== 'lyric') return;
  offset = Math.max(0, Math.min(offset, line.text.length));
  if (line.text === '' && !(line.chords || []).length) {
    // Word-like: Enter on an empty line leaves a paragraph gap behind.
    state.song.lines.splice(mi, 1, blank(), lyric('', []));
    commitPreviewEdit({ mi: mi + 1, sub: 'lyric', offset: 0 });
    return;
  }
  const stay = (line.chords || []).filter((c) => c.at < offset);
  const move = (line.chords || []).filter((c) => c.at >= offset).map((c) => ({ ...c, at: c.at - offset }));
  state.song.lines.splice(mi, 1,
    { ...line, text: line.text.slice(0, offset), chords: stay },
    { ...line, text: line.text.slice(offset), chords: move });
  for (const i of [mi, mi + 1]) {
    const l = state.song.lines[i];
    if (l && l.kind === 'lyric' && !(l.chords || []).length && isSectionText(l.text)) state.song.lines[i] = section(l.text.trim());
  }
  commitPreviewEdit({ mi: mi + 1, sub: 'lyric', offset: 0 });
}

function mergeLyricBackward(mi) {
  const lines = state.song.lines;
  if (mi <= 0) return;
  const line = lines[mi], prev = lines[mi - 1];
  if (!line || line.kind !== 'lyric') return;
  if (prev.kind === 'blank') {
    lines.splice(mi - 1, 1);
    commitPreviewEdit({ mi: mi - 1, sub: 'lyric', offset: 0 });
  } else if (prev.kind === 'lyric') {
    const j = prev.text.length;
    prev.text += line.text;
    prev.chords.push(...line.chords.map((c) => ({ ...c, at: c.at + j })));
    lines.splice(mi, 1);
    commitPreviewEdit({ mi: mi - 1, sub: 'lyric', offset: j });
  }
}

function mergeLyricForward(mi) {
  const lines = state.song.lines;
  const line = lines[mi], next = lines[mi + 1];
  if (!line || line.kind !== 'lyric' || !next) return;
  if (next.kind === 'blank') {
    lines.splice(mi + 1, 1);
    commitPreviewEdit({ mi, sub: 'lyric', offset: line.text.length });
  } else if (next.kind === 'lyric') {
    const j = line.text.length;
    line.text += next.text;
    line.chords.push(...next.chords.map((c) => ({ ...c, at: c.at + j })));
    lines.splice(mi + 1, 1);
    commitPreviewEdit({ mi, sub: 'lyric', offset: j });
  }
}

function syncLyricFromDom(lyr) {
  const mi = miOfNode(lyr);
  const line = state.song.lines[mi];
  if (!line || line.kind !== 'lyric') return;
  const t = lyr.textContent.replace(/\n/g, '');
  line.text = t;
  for (const c of line.chords || []) c.at = Math.max(0, Math.min(c.at, t.length));
  relayoutPreviewLine(mi);
  syncPreviewEdit();
}

function onPreviewBeforeInput(e) {
  if (!directModeActive()) return;
  if (e.inputType !== 'insertParagraph' && e.inputType !== 'insertLineBreak') return;
  const lyr = e.target.closest && e.target.closest('.lyrics');
  if (lyr && $('preview').contains(lyr)) {
    e.preventDefault();
    splitLyricLine(miOfNode(lyr), caretCharOffset(lyr));
  }
}

function onPreviewInput(e) {
  if (!directModeActive()) return;
  const t = e.target;
  if (t.closest && t.closest('.lyrics') && $('preview').contains(t)) { syncLyricFromDom(t.closest('.lyrics')); return; }
  if (t.closest && t.closest('.chord') && t.contentEditable === 'true') { markDirty(); return; }
  const head = t.closest && t.closest('[data-direct="title"],[data-direct="key"]');
  if (head && $('preview').contains(head)) {
    if (head.dataset.direct === 'title') state.song.title = head.textContent.replace(/\n/g, '');
    else {
      const k = detectKeyLabel(head.textContent);
      if (k) { state.song.key = k; if (!state.song.originalKey) state.song.originalKey = k; }
    }
    syncPreviewEdit();
    return;
  }
  const sec = t.closest && t.closest('.section,.comment');
  if (sec && $('preview').contains(sec)) {
    const line = state.song.lines[miOfNode(sec)];
    if (line && (line.kind === 'section' || line.kind === 'comment')) {
      line.text = sec.textContent.replace(/\n/g, '');
      syncPreviewEdit();
    }
  }
}

function onPreviewKeydown(e) {
  if (!songChartActive()) return;
  if (e.isComposing) return;
  const chordSpan = e.target.closest && e.target.closest('.chord');
  if (chordSpan && chordSpan.contentEditable === 'true') {
    if (e.key === 'Enter') { e.preventDefault(); commitArmedChord(chordSpan); }
    else if (e.key === 'Escape') {
      chordSpan.textContent = chordLabelOf(chordSpan);
      chordSpan.contentEditable = 'false';
      armedChord = null;
      commitPreviewEdit({ mi: +chordSpan.dataset.mi, sub: 'lyric', offset: 0 });
    }
    else if ((e.key === 'Backspace' || e.key === 'Delete') && chordSpan.textContent === '') {
      e.preventDefault();
      commitArmedChord(chordSpan);
    }
    else if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      e.preventDefault();
      const line = state.song.lines[+chordSpan.dataset.mi];
      const c = line && line.chords && line.chords[+chordSpan.dataset.ci];
      if (c) {
        const dir = e.key === 'ArrowRight' ? 1 : -1;
        let next = c.at + dir * (e.shiftKey ? 5 : 1);
        if (e.shiftKey) { // jump to the next/previous word start
          const t = line.text || '';
          const starts = [];
          for (const m of t.matchAll(/\S+/g)) starts.push(m.index);
          if (dir > 0) next = starts.find((s) => s > c.at) ?? t.length;
          else next = [...starts].reverse().find((s) => s < c.at) ?? 0;
        }
        c.at = Math.max(0, Math.min(line.text.length, next));
        commitPreviewEdit({ mi: +chordSpan.dataset.mi, sub: 'chord', chord: c });
      }
    }
    return;
  }
  // Everything below needs fully editable lyrics (Chart mode).
  if (!directModeActive()) return;
  if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'K')) { e.preventDefault(); insertChordAtCaret(); return; }
  if (e.key === 'Escape') { if (document.activeElement) document.activeElement.blur(); return; }
  const lyr = e.target.closest && e.target.closest('.lyrics');
  if (lyr && $('preview').contains(lyr)) {
    const mi = miOfNode(lyr);
    if (e.key === 'Enter') { e.preventDefault(); splitLyricLine(mi, caretCharOffset(lyr)); return; }
    if (e.key === 'Backspace' && caretCharOffset(lyr) === 0) { e.preventDefault(); mergeLyricBackward(mi); return; }
    if (e.key === 'Delete') {
      const line = state.song.lines[mi];
      if (line && caretCharOffset(lyr) >= (line.text || '').length) { e.preventDefault(); mergeLyricForward(mi); }
    }
    return;
  }
  const sec = e.target.closest && e.target.closest('.section,.comment');
  if (sec && $('preview').contains(sec) && e.key === 'Enter') {
    e.preventDefault();
    const mi = miOfNode(sec);
    const line = state.song.lines[mi];
    if (line) line.text = sec.textContent.replace(/\n/g, '');
    state.song.lines.splice(mi + 1, 0, lyric('', []));
    commitPreviewEdit({ mi: mi + 1, sub: 'lyric', offset: 0 });
    return;
  }
  const head = e.target.closest && e.target.closest('[data-direct="title"],[data-direct="key"]');
  if (head && e.key === 'Enter') { e.preventDefault(); head.blur(); }
}

function onPreviewFocusIn(e) {
  if (!directModeActive()) return;
  const lyr = e.target.closest && e.target.closest('.lyrics');
  if (lyr && $('preview').contains(lyr)) {
    const line = state.song.lines[miOfNode(lyr)];
    // Drop the render placeholder so typing starts from a clean line.
    if (line && line.kind === 'lyric' && line.text === '' && lyr.textContent === ' ') lyr.textContent = '';
  }
}

function onPreviewFocusOut(e) {
  if (!directModeActive()) return;
  const prev = $('preview');
  if (e.relatedTarget && prev.contains(e.relatedTarget)) {
    const lyr = e.target.closest && e.target.closest('.lyrics');
    if (lyr && prev.contains(lyr)) {
      const line = state.song.lines[miOfNode(lyr)];
      if (line && line.text === '' && lyr.textContent === '') lyr.textContent = ' ';
    }
    return;
  }
  // Left the chart: normalize kinds + full render to repair pagination.
  commitPreviewEdit(null);
}

function onPreviewPaste(e) {
  if (!directModeActive()) return;
  if (!$('preview').contains(e.target)) return;
  e.preventDefault();
  let text = ((e.clipboardData || window.clipboardData).getData('text') || '');
  text = text.replace(/\r/g, '').replace(/\n+/g, ' ');
  if (!text) return;
  if (!document.execCommand('insertText', false, text)) {
    const sel = getSelection();
    if (sel.rangeCount) {
      const r = sel.getRangeAt(0);
      r.deleteContents();
      r.insertNode(document.createTextNode(text));
      r.collapse(false);
      sel.removeAllRanges();
      sel.addRange(r);
      // execCommand path fires input automatically; the manual path needs a nudge.
      const ae = document.activeElement;
      if (ae && $('preview').contains(ae)) ae.dispatchEvent(new InputEvent('input', { bubbles: true }));
    }
  }
}

function onPreviewDrop(e) {
  // No drag-drop into the live chart (it would inject unparsed HTML).
  if (!directModeActive()) return;
  if ($('preview').contains(e.target)) e.preventDefault();
}

/* ------------------------- chord drag & drop -------------------------
 * Word-like freedom: grab any chord and drop it anywhere — slide along the
 * line or pull it onto another lyric line. Click (no move) still renames.
 */
let chordDrag = null;
let suppressChordClickUntil = 0;

/** Char index in a .lyrics div closest to viewport x. */
function lyricCharAtPoint(lyr, x) {
  const text = (lyr.textContent || '').replace(/\n/g, '');
  if (!text) return 0;
  try {
    const r = lyr.getBoundingClientRect();
    let range = null;
    if (document.caretRangeFromPoint) range = document.caretRangeFromPoint(x, r.top + Math.min(r.height - 1, 4));
    else if (document.caretPositionFromPoint) {
      const p = document.caretPositionFromPoint(x, r.top + 4);
      if (p) range = { startContainer: p.offsetNode, startOffset: p.offset };
    }
    if (range && lyr.contains(range.startContainer)) {
      if (range.startContainer.nodeType === 3) {
        let base = 0;
        const walker = document.createTreeWalker(lyr, NodeFilter.SHOW_TEXT);
        let t;
        while ((t = walker.nextNode())) {
          if (t === range.startContainer) return Math.max(0, Math.min(text.length, base + range.startOffset));
          base += t.length;
        }
      } else if (range.startContainer === lyr) {
        let n = 0;
        const kids = lyr.childNodes;
        for (let i = 0; i < Math.min(range.startOffset, kids.length); i++) n += kids[i].textContent.length;
        return Math.max(0, Math.min(text.length, n));
      }
    }
  } catch (err) { /* fall through to geometric search */ }
  try {
    const node = lyr.firstChild;
    if (!node || node.nodeType !== 3) return text.length;
    const r = document.createRange();
    r.selectNodeContents(node);
    let lo = 0, hi = node.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      r.setEnd(node, mid + 1);
      if (r.getBoundingClientRect().right < x) lo = mid + 1;
      else hi = mid;
    }
    return Math.max(0, Math.min(text.length, lo));
  } catch (err) { return text.length; }
}

/** Nearest lyric-line wrap to a viewport point (for cross-line drops). */
function slineAtPoint(x, y) {
  const prev = $('preview');
  const hit = document.elementFromPoint(x, y);
  const wrap = hit && hit.closest ? hit.closest('.sline[data-mi]') : null;
  if (wrap && prev.contains(wrap)) return wrap;
  let best = null, bestDy = Infinity;
  prev.querySelectorAll('.sline[data-mi]').forEach((w) => {
    const r = w.querySelector('.lyrics');
    if (!r) return;
    const b = r.getBoundingClientRect();
    if (x < b.left - 40 || x > b.right + 200) return;
    const dy = y < b.top ? b.top - y : y > b.bottom ? y - b.bottom : 0;
    if (dy < bestDy) { bestDy = dy; best = w; }
  });
  return bestDy <= 24 ? best : null;
}

function onChordDragMove(e) {
  const d = chordDrag;
  if (!d) return;
  if (!d.active && Math.hypot(e.clientX - d.x0, e.clientY - d.y0) < 4) return;
  if (!d.active) {
    d.active = true;
    d.span.classList.add('dragging');
    document.body.classList.add('chord-dragging');
  }
  e.preventDefault();
  const wrap = slineAtPoint(e.clientX, e.clientY);
  document.querySelectorAll('#preview .sline.drop-target').forEach((w) => {
    if (w !== wrap) w.classList.remove('drop-target');
  });
  if (wrap) wrap.classList.add('drop-target');
  if (wrap) {
    const lyr = wrap.querySelector('.lyrics');
    if (lyr) {
      d.targetWrap = wrap;
      d.targetMi = +wrap.dataset.mi;
      d.targetAt = lyricCharAtPoint(lyr, e.clientX);
      const row = wrap.querySelector('.chordrow') || d.span.parentElement;
      if (row && d.span.parentElement !== row) row.appendChild(d.span);
      const wr = wrap.getBoundingClientRect();
      d.span.style.left = `${Math.max(0, e.clientX - wr.left - 12)}px`;
    }
  }
}

function onChordDragUp() {
  const d = chordDrag;
  chordDrag = null;
  document.removeEventListener('mousemove', onChordDragMove);
  document.removeEventListener('mouseup', onChordDragUp);
  document.body.classList.remove('chord-dragging');
  if (!d) return;
  document.querySelectorAll('#preview .sline.drop-target').forEach((w) => w.classList.remove('drop-target'));
  if (!d.active) { armChord(d.span); return; } // plain click -> rename
  suppressChordClickUntil = Date.now() + 250;
  d.span.classList.remove('dragging');
  d.span.style.left = '';
  const srcLine = state.song.lines[d.mi];
  const tgtLine = state.song.lines[d.targetMi != null ? d.targetMi : d.mi];
  if (!srcLine || !tgtLine || tgtLine.kind !== 'lyric') { commitPreviewEdit(null); return; }
  const ci = srcLine.chords ? srcLine.chords.indexOf(d.obj) : -1;
  if (ci < 0) { commitPreviewEdit(null); return; }
  const at = Math.max(0, Math.min(d.targetAt != null ? d.targetAt : d.obj.at, (tgtLine.text || '').length));
  srcLine.chords.splice(ci, 1);
  const moved = { ...d.obj, at };
  tgtLine.chords.push(moved);
  commitPreviewEdit({ mi: d.targetMi != null ? d.targetMi : d.mi, sub: 'lyric', offset: at });
}

function onPreviewDirectClick(e) {
  if (!songChartActive()) return;
  if (Date.now() < suppressChordClickUntil) return; // ignore click after a drag
  const chord = e.target.closest && e.target.closest('.chord');
  if (chord && $('preview').contains(chord)) { armChord(chord); return; }
  const num = e.target.closest && e.target.closest('.num');
  if (num && $('preview').contains(num)) {
    const wrap = num.closest('.sline');
    const k = [...num.parentElement.children].indexOf(num);
    const s = wrap && wrap.querySelectorAll('.chordrow .chord')[k];
    if (s) armChord(s);
  }
}

function wireDirectEdit() {
  const prev = $('preview');
  prev.addEventListener('mousedown', (e) => {
    if (!songChartActive()) return;
    const chord = e.target.closest && e.target.closest('.chord');
    if (chord && chord.contentEditable !== 'true') {
      e.preventDefault(); // keep caret out of the lyric
      // Begin a potential drag: click (no move) renames, move repositions.
      if (e.button === 0 && !chordDrag) {
        const hit = resolveChord(chord);
        if (hit) {
          const { mi, ci, obj } = hit;
          chordDrag = { span: chord, mi, ci, obj, x0: e.clientX, y0: e.clientY,
            active: false, targetMi: mi, targetAt: obj.at, targetWrap: chord.closest('.sline') };
          document.addEventListener('mousemove', onChordDragMove);
          document.addEventListener('mouseup', onChordDragUp);
        }
      }
    }
  });
  prev.addEventListener('click', onPreviewDirectClick);
  prev.addEventListener('beforeinput', onPreviewBeforeInput);
  prev.addEventListener('input', onPreviewInput);
  prev.addEventListener('keydown', onPreviewKeydown);
  prev.addEventListener('focusin', onPreviewFocusIn);
  prev.addEventListener('focusout', onPreviewFocusOut);
  prev.addEventListener('paste', onPreviewPaste);
  prev.addEventListener('drop', onPreviewDrop);
  const add = $('btn-add-chord');
  if (add) {
    add.addEventListener('mousedown', (e) => e.preventDefault()); // keep chart caret
    add.addEventListener('click', () => insertChordAtCaret());
  }
}

function currentSong() {
  // The editor is the source of truth while typing.
  const song = fromChordPro($('editor').value);
  song.title = $('song-title').value.trim() || song.title || 'Untitled';
  return song;
}

function setSong(song, { resetOriginal = false } = {}) {
  state.song = tidy(song);
  if (!state.song.lines.length) state.song = newSong(song.title, song.key);
  $('song-title').value = state.song.title;
  $('editor').value = toChordPro(state.song);
  if (resetOriginal) state.originalText = $('editor').value;
  updateHl();
  render();
}

function render() {
  const song = state.song;
  $('key-now').textContent = song.key || '–';
  const style = renderSheet($('preview'), song, { look: state.look, lyricsOnly: state.lyricsOnly, numMode: state.numMode });
  applyPrintPage(style, state.look);
  const stats = songStats(song);
  updateChips(song, stats);
  try {
    if (state.look === 'studio') {
      const lines = song.lines.filter((l) => l.kind === 'lyric').length;
      $('page-count').textContent = `${lines} line${lines === 1 ? '' : 's'} · ${stats.chords} chord${stats.chords === 1 ? '' : 's'}`;
    } else {
      const { pages } = paginate(song, { lyricsOnly: state.lyricsOnly, numMode: state.numMode });
      $('page-count').textContent = `${pages.length} page${pages.length === 1 ? '' : 's'} · ${stats.chords} chord${stats.chords === 1 ? '' : 's'}`;
    }
  } catch { $('page-count').textContent = ''; }
  for (const [id, mode] of [['btn-num-chords', 'chords'], ['btn-num-both', 'both'], ['btn-num-roman', 'numerals']]) {
    const b = $(id);
    if (b) b.classList.toggle('active', state.numMode === mode);
  }
  const hint = $('num-hint');
  if (hint) hint.hidden = state.numMode === 'chords' || !!song.key;
  syncStyleBar(song);
  setDirectEdit(directModeActive());
}

/** Rebuild the chord chips row (cheap; safe to call on every keystroke). */
function updateChips(song, stats) {
  stats = stats || songStats(song);
  const chips = $('chord-summary');
  chips.innerHTML = '';
  const showNums = state.numMode !== 'chords' && song.key;
  for (const c of stats.chordList.slice(0, 14)) {
    const s = document.createElement('span');
    s.className = 'chip';
    s.textContent = showNums
      ? (state.numMode === 'numerals' ? chordToRoman(c, song.key) : `${c} ${chordToRoman(c, song.key)}`)
      : c;
    chips.appendChild(s);
  }
  if (stats.chords > 14) {
    const s = document.createElement('span');
    s.className = 'chip';
    s.textContent = `+${stats.chords - 14}`;
    chips.appendChild(s);
  }
}

function refreshSaveState() {
  const el = $('save-state');
  if (state.view === 'project') {
    el.dataset.dirty = state.projectDirty ? 'true' : 'false';
    el.querySelector('b').textContent = state.projectName
      ? `${state.projectName}${state.projectDirty ? ' (unsaved)' : ''}` : 'No project';
  } else {
    el.dataset.dirty = state.dirty ? 'true' : 'false';
    let label = state.fileName ? `${state.fileName}${state.dirty ? ' (unsaved)' : ''}` : 'Unsaved changes';
    // When editing from a project, surface the unsaved-set state too so
    // "Save" isn't mistaken for "project saved".
    if (state.editContext && state.project.entries.length && state.projectDirty) {
      label += ` · set “${state.project.title || state.projectName || 'project'}” unsaved`;
    }
    el.querySelector('b').textContent = label;
  }
  if (typeof updateEditBanner === 'function') updateEditBanner();
}
function markDirty() {
  if (state.view === 'project') state.projectDirty = true;
  else state.dirty = true;
  refreshSaveState();
}
function markClean(name) {
  state.dirty = false;
  refreshSaveState();
  if (state.view === 'song') $('save-state').querySelector('b').textContent = name;
}
function markProjectClean(name) {
  state.projectDirty = false;
  state.projectName = name;
  refreshSaveState();
}

/* -------------------------------- transposing -------------------------------- */

function applyTranspose(semitones, targetKey) {
  if (!semitones && !targetKey) return;
  const song = currentSong();
  const key = targetKey || song.key;
  const next = transposeSong(song, semitones, accidentalOpts(key));
  next.key = key;
  if (!next.originalKey) next.originalKey = song.originalKey || song.key;
  setSong(next);
  markDirty();
}

function semitoneStep(n) {
  const song = currentSong();
  const k = parseKey(song.key);
  let newKey = song.key;
  if (k) {
    newKey = spellPitch(k.pc + n, { pref: keyPrefersFlats(song.key) ? 'flat' : 'sharp' }) + (k.minor ? 'm' : '');
  }
  applyTranspose(n, newKey || undefined);
}

/* ---------------------------------- library ---------------------------------- */

async function api(path, options) {
  // Vercel/cloud mode: songs/projects/attachments live in the browser.
  if (window.RechordCloud && window.RechordCloud.handles(path)) {
    const res = await window.RechordCloud.fetch(path, options);
    if (!res.ok) {
      let detail = res.statusText;
      try { detail = (await res.clone().json()).error || detail; } catch { /* ignore */ }
      throw new Error(detail);
    }
    return res;
  }
  const opt = { ...(options || {}) };
  opt.headers = { ...(opt.headers || {}) };
  if (window.RechordAuth) Object.assign(opt.headers, window.RechordAuth.authHeader());
  const res = await fetch(path, opt);
  if (res.status === 401) {
    if (window.RechordAuth) window.RechordAuth.handle401();
    throw new Error('Not signed in — please log in.');
  }
  if (!res.ok) {
    let detail = res.statusText;
    try { detail = (await res.json()).error || detail; } catch { /* ignore */ }
    throw new Error(detail);
  }
  return res;
}

/* ------------------------------ auth: users & sessions ------------------------------ */

/** Per-user "last open project" key so accounts don't leak set names. */
function sessionKey() {
  const u = window.RechordAuth && window.RechordAuth.user;
  return 'rechord.session' + (u && u.username ? '.' + u.username : '');
}

function renderAuthArea(me) {
  const box = $('userbox');
  if (!box) return;
  if (!me || me.cloud) { box.hidden = true; return; }
  box.hidden = false;
  const chip = $('user-chip');
  if (chip) chip.textContent = `${me.username} · ${me.role}`;
  const ub = $('btn-users');
  if (ub) ub.hidden = me.role !== 'admin';
}

async function refreshUsersList() {
  const list = $('users-list');
  if (!list) return;
  list.innerHTML = '<p class="muted">Loading…</p>';
  let users = [];
  try {
    users = (await (await api('/api/admin/users')).json()).users || [];
  } catch (e) { list.innerHTML = `<p class="muted">${e.message}</p>`; return; }
  const me = window.RechordAuth && window.RechordAuth.user;
  list.innerHTML = '';
  if (!users.length) list.innerHTML = '<p class="muted">No users.</p>';
  for (const u of users) {
    const row = document.createElement('div');
    row.className = 'user-row';
    const isSelf = me && u.username === me.username;
    row.innerHTML = `<span class="u-name"></span>
      <span class="u-role"></span>
      <div class="u-actions">
        <input class="search u-newpw" type="password" placeholder="new password" autocomplete="new-password">
        <button class="btn sm u-reset">Reset password</button>
        <select class="u-role-sel" title="Role">
          <option value="user">user</option>
          <option value="admin">admin</option>
        </select>
        <button class="btn sm ghost danger u-del">Delete</button>
      </div>`;
    row.querySelector('.u-name').textContent = u.username + (isSelf ? ' (you)' : '');
    const roleEl = row.querySelector('.u-role');
    roleEl.textContent = u.role;
    if (u.role === 'admin') roleEl.classList.add('admin');
    const sel = row.querySelector('.u-role-sel');
    sel.value = u.role;
    sel.disabled = isSelf;
    sel.onchange = async () => {
      try {
        await api('/api/admin/set-role', { method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: u.username, role: sel.value }) });
        msg(`“${u.username}” is now ${sel.value}`);
        refreshUsersList();
        const fresh = window.RechordAuth ? await window.RechordAuth.fetchMe() : null;
        renderAuthArea(fresh || (window.RechordAuth && window.RechordAuth.user));
      } catch (e) { msg(e.message, true); sel.value = u.role; }
    };
    row.querySelector('.u-reset').onclick = async () => {
      const pw = row.querySelector('.u-newpw').value || '';
      if (pw.length < 6) return msg('New password must be at least 6 characters.', true);
      try {
        await api('/api/admin/reset-password', { method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: u.username, new_password: pw }) });
        row.querySelector('.u-newpw').value = '';
        msg(`Password reset for “${u.username}” — they must sign in again.`);
      } catch (e) { msg(e.message, true); }
    };
    const del = row.querySelector('.u-del');
    del.disabled = isSelf;
    del.title = isSelf ? 'You cannot delete your own account' : 'Delete user';
    del.onclick = async () => {
      if (!confirm(`Delete user “${u.username}”? Their library and sets are kept and return if the account is re-created.`)) return;
      try {
        await api('/api/admin/users/' + encodeURIComponent(u.username), { method: 'DELETE' });
        msg(`User “${u.username}” deleted`);
        refreshUsersList();
      } catch (e) { msg(e.message, true); }
    };
    list.appendChild(row);
  }
}

function wireAuthArea() {
  const out = $('btn-logout');
  if (out && !out.dataset.wired) {
    out.dataset.wired = '1';
    out.onclick = () => { if (window.RechordAuth) window.RechordAuth.logout(); };
  }
  const users = $('btn-users');
  if (users && !users.dataset.wired) {
    users.dataset.wired = '1';
    users.onclick = () => { refreshUsersList(); $('users-dialog').showModal(); };
  }
  const uc = $('users-close');
  if (uc && !uc.dataset.wired) {
    uc.dataset.wired = '1';
    uc.onclick = () => $('users-dialog').close();
  }
  const create = $('btn-user-create');
  if (create && !create.dataset.wired) {
    create.dataset.wired = '1';
    create.onclick = async () => {
      const name = ($('new-username').value || '').trim();
      const pw = $('new-password').value || '';
      const role = $('new-role').value || 'user';
      try {
        await api('/api/admin/users', { method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: name, password: pw, role }) });
        $('new-username').value = '';
        $('new-password').value = '';
        msg(`User “${name}” created (${role})`);
        refreshUsersList();
      } catch (e) { msg(e.message, true); }
    };
  }
  const pwBtn = $('btn-passwd');
  if (pwBtn && !pwBtn.dataset.wired) {
    pwBtn.dataset.wired = '1';
    pwBtn.onclick = () => {
      const me = window.RechordAuth && window.RechordAuth.user;
      const who = $('passwd-who');
      if (who) who.textContent = me && !me.cloud ? `Signed in as ${me.username} (${me.role}).` : '';
      const c = $('passwd-current'), n = $('passwd-new');
      if (c) c.value = '';
      if (n) n.value = '';
      $('passwd-dialog').showModal();
    };
  }
  const pc = $('passwd-cancel');
  if (pc && !pc.dataset.wired) {
    pc.dataset.wired = '1';
    pc.onclick = () => $('passwd-dialog').close();
  }
  const ps = $('passwd-save');
  if (ps && !ps.dataset.wired) {
    ps.dataset.wired = '1';
    ps.onclick = async () => {
      try {
        await api('/api/auth/password', { method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            current_password: $('passwd-current').value || '',
            new_password: $('passwd-new').value || '' }) });
        $('passwd-dialog').close();
        msg('Password changed');
      } catch (e) { msg(e.message, true); }
    };
  }
}

async function refreshLibrary(selectName) {
  // No song library in project-first ReChord: songs live inside sets.
  // Kept (guarded) so legacy call paths stay harmless.
  if (!$('song-list')) return [];
  try {
    const { songs } = await (await api('/api/songs')).json();
    const ul = $('song-list');
    ul.innerHTML = '';
    for (const s of songs) {
      const li = document.createElement('li');
      li.dataset.name = s.name;
      li.innerHTML = `<span class="t"></span><span class="k"></span>`;
      // Disambiguate re-imported copies: filename differs from parsed title.
      const label = s.name !== s.title ? s.name : s.title;
      li.querySelector('.t').textContent = label;
      li.querySelector('.t').title = label;
      li.querySelector('.k').textContent = s.key || '–';
      li.classList.toggle('active', s.name === (selectName || state.fileName));
      li.onclick = () => openSong(s.name);
      ul.appendChild(li);
    }
    $('song-count').textContent = songs.length ? `${songs.length} song${songs.length === 1 ? '' : 's'}` : '';
    return songs;
  } catch (e) {
    msg('Server not reachable: ' + e.message, true);
    return [];
  }
}

async function openSong(name, adoptKey, opts = {}) {
  try {
    // Remember project context BEFORE switching views so Save can sync back.
    if (opts.fromProject) {
      state.editContext = { entryIdx: opts.entryIdx ?? null, songName: name };
    } else {
      state.editContext = null;
    }
    updateEditBanner();
    showView('song');
    const text = name in songCache ? songCache[name] : await (await api('/api/song/' + encodeURIComponent(name))).text();
    state.fileName = name;
    const song = fromChordPro(text);
    // A setlist row can pin a key on a song whose file has none. Adopt it so
    // the editor opens transposable; saving persists {key:} into the .cho.
    const pinned = parseKey(adoptKey || '');
    const adopted = !song.key && !!pinned;
    if (adopted) {
      song.key = pinned.root + (pinned.minor ? 'm' : '');
      song.originalKey = song.originalKey || song.key;
    }
    setSong(song, { resetOriginal: true });
    if (adopted) {
      markDirty();
      msg(`No key in the file — adopted ${song.key} from the setlist row. Save to keep it.`);
    } else {
      markClean(name);
    }
    localStorage.setItem('chordsheet.last', name);
    refreshLibrary();
  } catch (e) { msg(e.message, true); }
}

function openSessionEntry(idx) {
  // Session-only edit: open the entry's in-memory text directly, no fetch.
  const entry = state.project.entries[idx];
  if (!entry || entry.type === 'pdf') return;
  const text = songCache[entry.song];
  if (text == null) return msg('Could not load this song.', true);
  state.editContext = { entryIdx: idx, songName: entry.song, session: true };
  updateEditBanner();
  showView('song');
  state.fileName = null;
  const song = fromChordPro(text);
  const pinned = parseKey(entry.key || '');
  if (!song.key && pinned) {
    song.key = pinned.root + (pinned.minor ? 'm' : '');
    song.originalKey = song.originalKey || song.key;
  }
  setSong(song, { resetOriginal: true });
  markDirty();
}

async function saveSong() {
  // Session-only edit (opened from the set): write back into the entry and
  // return to the project. Nothing touches a server-side song library.
  if (state.editContext && state.editContext.session) {
    const entry = state.project.entries[state.editContext.entryIdx];
    const song = currentSong();
    setSong(song);
    if (entry) {
      songCache[entry.song] = toChordPro(song);
      entry.song = song.title || entry.song || 'Untitled';
      if (song.key) entry.key = song.key;
    }
    state.editContext = null;
    showView('project');
    renderProject();
    markDirty();
    msg('Updated in the set — Save project to keep it.');
    return;
  }
  const song = currentSong();
  setSong(song);
  const prevName = state.fileName;
  const name = song.title.replace(/[\\/:*?"<>|]/g, '').trim() || 'Untitled';
  const renamed = prevName && prevName !== name;
  try {
    await api('/api/song/' + encodeURIComponent(name), { method: 'PUT', body: toChordPro(song) });
    songCache[name] = toChordPro(song);
    // Renamed via title edit: point the project row at the new file and
    // remove the orphan so the set never references a stale name.
    if (renamed) {
      try { await api('/api/song/' + encodeURIComponent(prevName), { method: 'DELETE' }); } catch { /* keep going */ }
      delete songCache[prevName];
      if (state.fileName === prevName) state.fileName = name;
    }
    state.fileName = name;
    markClean(name);
    if (!state.originalText) state.originalText = toChordPro(song);
    // Editing from a project row: keep the set in sync and persist it, so
    // "Save" never leaves the project showing "0 songs".
    if (state.editContext && state.editContext.entryIdx != null) {
      const entry = state.project.entries[state.editContext.entryIdx];
      if (entry && entry.type !== 'pdf') {
        entry.song = name;
        // The editor is the source of truth after an edit: adopt its key so
        // a transpose in edit mode sticks in the set (row steppers still win
        // for set-only transposes that leave the library untouched).
        if (song.key) entry.key = song.key;
        state.editContext.songName = name;
      }
      state.projectDirty = true;
      refreshSaveState();
      try {
        await saveProject();
      } catch { /* saveProject already toasted the error */ }
      updateEditBanner();
      msg(`Saved songs/${name}.cho — set updated`);
      return;
    }
    msg(`Saved songs/${name}.cho`);
  } catch (e) { msg('Save failed: ' + e.message, true); }
}

function download(filename, text) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

/* ----------------------------------- import ---------------------------------- */

async function handlePdf(file) {
  msg(`Reading ${file.name}…`);
  try {
    let extracted = await postPdfEndpoint(file, file.name, false);
    const { variants } = importPdf(extracted, file.name.replace(/\.pdf$/i, ''));
    if (!variants.length) throw new Error('No chord sheet found. Is this a scanned image PDF?');
    const use = (v) => {
      state.fileName = null;
      setSong(v.song, { resetOriginal: true });
      markDirty();
      const viaOcr = extracted.ocr ? ' (scanned PDF — read with OCR)' : '';
      msg(`Imported “${v.song.title}”${v.song.key ? ' in ' + v.song.key : ''}${viaOcr} — check the chord positions, then Save.`);
      const notes = [...v.warnings];
      if (extracted.ocr) notes.unshift('OCR text: nudge any chord whose anchor looks off.');
      if (notes.length) {
        msg(`Review ${notes.length} note${notes.length === 1 ? '' : 's'}: ` +
          notes.slice(0, 2).join(' · ') + (notes.length > 2 ? ' …' : ''), true);
      }
    };
    if (variants.length === 1) return use(variants[0]);
    const list = $('variant-list');
    list.innerHTML = '';
    for (const v of variants) {
      const b = document.createElement('button');
      b.textContent = v.label;
      b.onclick = () => { $('variant-dialog').close(); use(v); };
      list.appendChild(b);
    }
    $('variant-dialog').showModal();
  } catch (e) {
    msg(e.message, true);
  }
}

/* ------------------------- manual forced OCR ------------------------- */

/** Determinate 0-100% progress toast for long OCR jobs. */
function ocrBarToast(fileName, forced) {
  const box = $('toasts');
  while (box.children.length >= 4) box.firstChild.remove();
  const t = document.createElement('div');
  t.className = 'toast ocr';
  const name = document.createElement('div');
  name.className = 'ocr-name';
  name.textContent = (forced ? 'OCR force-reading ' : 'OCR reading ') + fileName;
  const row = document.createElement('div');
  row.className = 'ocr-row';
  const stage = document.createElement('div');
  stage.className = 'ocr-stage';
  stage.textContent = 'starting…';
  const pct = document.createElement('div');
  pct.className = 'ocr-pct';
  pct.textContent = '0%';
  row.append(stage, pct);
  const bar = document.createElement('div');
  bar.className = 'ocrbar';
  const fill = document.createElement('div');
  fill.className = 'ocrbar-fill';
  bar.appendChild(fill);
  t.append(name, row, bar);
  box.appendChild(t);
  return {
    update(frac, stageText) {
      const p = Math.max(0, Math.min(100, Math.round((frac || 0) * 100)));
      fill.style.width = p + '%';
      pct.textContent = p + '%';
      if (stageText) stage.textContent = stageText;
    },
    dismiss() { t.classList.add('out'); setTimeout(() => t.remove(), 260); },
  };
}

/** Poll GET /api/ocr-job until done; drives the progress bar. Resolves
 *  with the positioned-lines result (same shape as /api/pdf). */
async function importOcrJob(jobId, fileName, forced) {
  const bar = ocrBarToast(fileName, forced);
  try {
    for (;;) {
      await new Promise((r) => setTimeout(r, 1500));
      const st = await (await api('/api/ocr-job?id=' + encodeURIComponent(jobId))).json();
      bar.update((st.progress || 0) / 100, st.stage || '');
      if (st.status === 'done') { bar.update(1, 'done'); break; }
      if (st.status === 'error') throw new Error(st.error || 'OCR failed');
    }
    const done = await (await api('/api/ocr-job?id=' + encodeURIComponent(jobId))).json();
    bar.dismiss();
    return done.result;
  } catch (e) {
    bar.dismiss();
    throw e;
  }
}

/* ------------------------- Vercel / cloud OCR ------------------------- */

function isCloud() {
  return !!(window.RechordCloud && window.RechordCloud.isCloud && window.RechordCloud.isCloud());
}

/**
 * Cloud twin of importOcrJob: no server job queue on serverless, so the
 * browser renders each PDF page and POSTs it to /api/ocr itself, driving
 * the same determinate progress toast.
 */
async function importOcrCloudFlow(file, fileName, forced) {
  const bar = ocrBarToast(fileName, forced);
  try {
    const extracted = await window.RechordCloudOCR.ocrPdf(file, (done, total, stage) => {
      bar.update(total ? done / total : 0, stage || '');
    });
    bar.update(1, 'done');
    bar.dismiss();
    return extracted;
  } catch (e) {
    bar.dismiss();
    throw e;
  }
}

/**
 * POST a PDF for text-layer extraction. Local server returns {pages} or
 * {ocr_job}; the Vercel function returns {pages} or {needs_ocr} (the client
 * then OCRs page-by-page via importOcrCloudFlow).
 */
async function postPdfEndpoint(file, fileName, forced) {
  if (!isCloud()) {
    const res = await api('/api/pdf', {
      method: 'POST',
      headers: { 'Content-Type': 'application/pdf', 'X-Filename': file.name },
      body: file,
    });
    let extracted = await res.json();
    if (extracted.error) throw new Error(extracted.error);
    if (extracted.ocr_job) extracted = await importOcrJob(extracted.ocr_job, fileName, forced);
    return extracted;
  }
  const res = await fetch('/api/pdf', {
    method: 'POST',
    headers: { 'Content-Type': 'application/pdf', 'X-Filename': file.name },
    body: file,
  });
  let extracted = {};
  try {
    extracted = await res.json();
  } catch (e) {
    throw new Error(`PDF service failed (${res.status})`);
  }
  if (!res.ok) throw new Error(extracted.error || `PDF service failed (${res.status})`);
  if (extracted.error) throw new Error(extracted.error);
  if (extracted.needs_ocr) extracted = await importOcrCloudFlow(file, fileName, forced);
  return extracted;
}

async function importOcrJson(extracted, fileName) {
  if (extracted.error) throw new Error(extracted.error);
  const { variants } = importPdf(extracted, fileName.replace(/\.pdf$/i, ''));
  if (!variants.length) throw new Error('OCR returned no chord sheet — try a cleaner scan.');
  return variants;
}

async function handleOcrFile(file) {
  try {
    const extracted = isCloud()
      ? await importOcrCloudFlow(file, file.name, true)
      : await (async () => {
          const res = await api('/api/ocr-pdf', {
            method: 'POST',
            headers: { 'Content-Type': 'application/pdf', 'X-Filename': file.name },
            body: file,
          });
          const { job } = await res.json();
          if (!job) throw new Error('OCR queue rejected the file.');
          return importOcrJob(job, file.name, true);
        })();
    const variants = await importOcrJson(extracted, file.name);
    const use = (v) => {
      state.fileName = null;
      setSong(v.song, { resetOriginal: true });
      markDirty();
      msg(`Imported “${v.song.title}”${v.song.key ? ' in ' + v.song.key : ''} (forced OCR) — check the chord positions, then Save.`);
      const notes = ['forced OCR: nudge any chord whose anchor looks off.', ...v.warnings];
      msg(`Review ${notes.length} note${notes.length === 1 ? '' : 's'}: ` +
        notes.slice(0, 2).join(' · ') + (notes.length > 2 ? ' …' : ''), true);
    };
    if (variants.length === 1) return use(variants[0]);
    const list = $('variant-list');
    list.innerHTML = '';
    for (const v of variants) {
      const b = document.createElement('button');
      b.textContent = v.label;
      b.onclick = () => { $('variant-dialog').close(); use(v); };
      list.appendChild(b);
    }
    $('variant-dialog').showModal();
  } catch (e) {
    msg(e.message, true);
  }
}

async function handleOcrFiles(files) {
  if (files.length === 1 && state.view === 'song') return handleOcrFile(files[0]);
  const prog = progressToast(files.length);
  const lib = await libraryIndex();
  const taken = lib.taken;
  let ok = 0, skipped = 0, first = null;
  const failed = [], notes = [];
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    prog.update(i + 1, `OCR ${file.name}`);
    try {
      const extracted = isCloud()
        ? await importOcrCloudFlow(file, file.name, true)
        : await (async () => {
            const res = await api('/api/ocr-pdf', {
              method: 'POST',
              headers: { 'Content-Type': 'application/pdf' },
              body: file,
            });
            const { job } = await res.json();
            if (!job) throw new Error('OCR queue rejected the file.');
            return importOcrJob(job, file.name, true);
          })();
      const variants = await importOcrJson(extracted, file.name);
      let picks = variants;
      if (variants.length > 1) {
        const v = await pickVariant(variants);
        if (!v) continue;
        picks = [v];
      }
      for (const v of picks) {
        const saved = await stageSong(v.song, taken, lib.byFp);
        const name = saved.name;
        if (saved.dup) skipped++;
        if (state.view === 'project') {
          state.project.entries.push({ song: name, key: v.song.key || '' });
          if (!v.song.key) notes.push(`No key detected in “${v.song.title}” — set it in the row`);
        }
        if (!first) first = name;
        ok++;
        if (notes.length < 4) notes.push(`${v.song.title}: forced OCR — verify chord positions.`);
        for (const w of v.warnings) if (notes.length < 4) notes.push(`${v.song.title}: ${w}`);
      }
    } catch (err) {
      if (state.view === 'project') {
        ok += await openAttachDialogs([file], `OCR failed for ${file.name}: ${err.message}. Attach the original pages instead?`);
      } else {
        failed.push(`${file.name} (${err.message})`);
      }
    }
  }
  if (state.view === 'project') { renderProject(); markDirty(); }
  let summary = `OCR imported ${ok} song${ok === 1 ? '' : 's'}` + (skipped ? `, ${skipped} already in the set` : '') + (failed.length ? `, ${failed.length} failed` : '');
  if (ok && state.view === 'song') summary += ' — saved to library';
  if (ok && state.view === 'project') summary += ` — added at position ${state.project.entries.length}`;
  prog.done(summary, failed.length > 0);
  if (notes.length) msg('Review: ' + notes.slice(0, 2).join(' · ') + (notes.length > 2 ? ' …' : ''), true);
  if (failed.length) msg('Failed: ' + failed.slice(0, 2).join(' · ') + (failed.length > 2 ? ' …' : ''), true);
  if (ok && state.view === 'song' && first) openSong(first);
}

function handleText(file) {
  const reader = new FileReader();
  reader.onload = () => {
    const text = String(reader.result);
    const song = /\[.{1,12}\]|\{title:/.test(text) ? fromChordPro(text) : fromPlainText(text);
    if (!song.title || song.title === 'Untitled') song.title = file.name.replace(/\.[^.]+$/, '');
    state.fileName = null;
    setSong(song, { resetOriginal: true });
    markDirty();
    msg(`Imported ${file.name}`);
  };
  reader.readAsText(file);
}

/* ------------------------------ batch import --------------------------------- */

function readFileText(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error('Could not read ' + file.name));
    r.readAsText(file);
  });
}

/** Variant picker that can be awaited mid-batch (cancel = skip the file). */
function pickVariant(variants) {
  return new Promise((resolve) => {
    const list = $('variant-list');
    list.innerHTML = '';
    for (const v of variants) {
      const b = document.createElement('button');
      b.textContent = v.label;
      b.onclick = () => { $('variant-dialog').close(); resolve(v); };
      list.appendChild(b);
    }
    $('variant-cancel').onclick = () => { $('variant-dialog').close(); resolve(null); };
    $('variant-dialog').showModal();
  });
}

function progressToast(total) {
  const box = $('toasts');
  while (box.children.length >= 4) box.firstChild.remove();
  const t = document.createElement('div');
  t.className = 'toast';
  const s = document.createElement('span');
  t.appendChild(s);
  t.onclick = () => { t.classList.add('out'); setTimeout(() => t.remove(), 260); };
  box.appendChild(t);
  return {
    update(i, name) { s.textContent = `Importing ${i}/${total} · ${name}`; },
    done(text, isErr) {
      s.textContent = text;
      if (isErr) t.classList.add('error');
      setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 260); }, 7000);
    },
  };
}

// Project-only song staging: songs live in memory (songCache + fingerprint
// map) and are embedded into the project document on save. There is no
// song library — the whole set is saved as ONE project (entries embed
// their ChordPro text) and persists in MongoDB.
const sessionFp = new Map(); // ChordPro fingerprint -> session song name

async function libraryIndex() {
  const taken = new Set([...Object.keys(songCache),
    ...state.project.entries.map((e) => e && e.song).filter(Boolean)]);
  return { taken, byFp: sessionFp, files: [] };
}

/** Stage a song into memory (no library): entries embed the ChordPro text. */
async function stageSong(song, taken, byFp) {
  const body = toChordPro(song);
  const fp = songFingerprint(body);
  // Exact re-import (same music, whatever the filename): reuse the file
  // instead of stacking another " (2)" copy.
  if (byFp && byFp.has(fp)) return { name: byFp.get(fp), dup: true };
  const base = (song.title || 'Untitled').replace(/[\\/:*?"<>|]/g, '').trim() || 'Untitled';
  let name = base, i = 2;
  while (taken.has(name)) name = `${base} (${i++})`;
  taken.add(name);
  songCache[name] = body; // memory only — the set is saved as one document
  if (byFp) byFp.set(fp, name);
  return { name, dup: false };
}

/* --------------------------- duplicate scanner --------------------------- */

async function openDedupDialog() {
  msg('Scanning library for duplicates…');
  const lib = await libraryIndex();
  const groups = findDuplicates(lib.files);
  if (!groups.length) return msg('No duplicates found — library is clean.');
  let projNames = [];
  try {
    projNames = (((await (await api('/api/projects')).json()).projects) || []).map((p) => p.name);
  } catch { /* projects unavailable */ }
  const projData = {};
  await Promise.all(projNames.map(async (n) => {
    try { projData[n] = await (await api('/api/project/' + encodeURIComponent(n))).json(); } catch { /* ignore */ }
  }));
  const refsOf = (songName) => Object.keys(projData).filter((pn) =>
    ((projData[pn] && projData[pn].entries) || []).some((e) => e && e.song === songName));
  const list = $('dedup-list');
  list.innerHTML = '';
  groups.forEach((g, gi) => {
    const box = document.createElement('div');
    box.className = 'dup-group';
    const head = document.createElement('div');
    head.className = 'dup-head';
    const title = document.createElement('b');
    title.textContent = (g.members[0] && (g.members[0].title || g.members[0].name)) || 'Untitled';
    const kind = document.createElement('span');
    kind.className = 'dup-kind';
    kind.textContent = g.kind === 'exact' ? 'identical' : 'similar';
    head.append(title, kind);
    box.appendChild(head);
    const ranked = [...g.members].sort((a, b) =>
      (refsOf(b.name).length - refsOf(a.name).length) || (a.name.length - b.name.length));
    const keepDefault = ranked[0].name;
    for (const m of g.members) {
      const lab = document.createElement('label');
      lab.className = 'dup-row';
      const radio = document.createElement('input');
      radio.type = 'radio';
      radio.name = `keep-g${gi}`;
      radio.value = m.name;
      if (m.name === keepDefault) radio.checked = true;
      const nm = document.createElement('span');
      nm.className = 'dup-name';
      nm.textContent = m.name;
      const meta = document.createElement('span');
      meta.className = 'dup-meta';
      const refs = refsOf(m.name);
      meta.textContent = `${m.text.split('\n').length} lines${refs.length ? ' · in ' + refs.join(', ') : ''}`;
      lab.append(radio, nm, meta);
      box.appendChild(lab);
    }
    const skip = document.createElement('label');
    skip.className = 'dup-row skip';
    const radioS = document.createElement('input');
    radioS.type = 'radio';
    radioS.name = `keep-g${gi}`;
    radioS.value = '';
    const skipT = document.createElement('span');
    skipT.textContent = 'Keep all (skip group)';
    skip.append(radioS, skipT);
    box.appendChild(skip);
    list.appendChild(box);
  });
  $('dedup-desc').textContent =
    `${groups.length} group${groups.length === 1 ? '' : 's'} · merging repoints setlists to the kept file, then deletes the rest.`;
  $('dedup-dialog').showModal();
  $('dedup-merge').onclick = async () => {
    $('dedup-dialog').close();
    const renames = new Map();
    groups.forEach((g, gi) => {
      const sel = list.querySelector(`input[name="keep-g${gi}"]:checked`);
      const keep = sel && sel.value;
      if (!keep) return;
      for (const m of g.members) if (m.name !== keep) renames.set(m.name, keep);
    });
    if (!renames.size) return msg('Nothing selected.');
    let merged = 0;
    const errors = [];
    for (const [dead, keep] of renames) {
      for (const [pn, data] of Object.entries(projData)) {
        let dirty = false;
        for (const e of data.entries || []) {
          if (e && e.song === dead) { e.song = keep; dirty = true; }
        }
        if (dirty) {
          try {
            await api('/api/project/' + encodeURIComponent(pn), { method: 'PUT', body: JSON.stringify(data) });
          } catch (e) { errors.push(`${pn} (${e.message})`); }
        }
      }
      try {
        await api('/api/song/' + encodeURIComponent(dead), { method: 'DELETE' });
        merged++;
      } catch (e) { errors.push(`${dead} (${e.message})`); }
    }
    for (const [dead, keep] of renames) {
      delete songCache[dead];
      if (state.fileName === dead) state.fileName = keep;
      if (state.project && state.project.entries) {
        let touched = false;
        for (const e of state.project.entries) {
          if (e.song === dead) { e.song = keep; touched = true; }
        }
        if (touched && state.view === 'project') { renderProject(); }
      }
    }
    refreshLibrary();
    msg(`Merged ${merged} duplicate${merged === 1 ? '' : 's'}.` + (errors.length ? ' Errors: ' + errors.join(' · ') : ''), errors.length > 0);
  };
}

async function handlePdfFiles(files) {
  if (files.length === 1 && state.view === 'song') return handlePdf(files[0]);
  const prog = progressToast(files.length);
  const lib = await libraryIndex();
  const taken = lib.taken;
  let ok = 0, skipped = 0, first = null;
  const failed = [], notes = [];
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    prog.update(i + 1, file.name);
    try {
      let extracted = await postPdfEndpoint(file, file.name, false);
      const { variants } = importPdf(extracted, file.name.replace(/\.pdf$/i, ''));
      if (!variants.length) throw new Error('No chord sheet found.');
      let picks = variants;
      if (variants.length > 1) {
        const v = await pickVariant(variants);
        if (!v) continue; // user cancelled: skip this file
        picks = [v];
      }
      for (const v of picks) {
        const saved = await stageSong(v.song, taken, lib.byFp);
        const name = saved.name;
        if (saved.dup) skipped++;
        if (state.view === 'project') {
          state.project.entries.push({ song: name, key: v.song.key || '' });
          if (!v.song.key) notes.push(`No key detected in “${v.song.title}” — set it in the row`);
        }
        if (!first) first = name;
        ok++;
        if (extracted.ocr && notes.length < 4) notes.push(`${v.song.title}: scanned PDF read with OCR — verify chord positions.`);
        for (const w of v.warnings) if (notes.length < 4) notes.push(`${v.song.title}: ${w}`);
      }
    } catch (err) {
      if (state.view === 'project') {
        // Offer the fallback: attach the original pages unedited.
        ok += await openAttachDialogs([file], `Couldn't read music from ${file.name}: ${err.message}. Attach the original pages instead?`);
      } else {
        failed.push(`${file.name} (${err.message})`);
      }
    }
  }
  if (state.view === 'project') { renderProject(); markDirty(); }
  let summary = `Imported ${ok} song${ok === 1 ? '' : 's'}` + (skipped ? `, ${skipped} already in the set` : '') + (failed.length ? `, ${failed.length} failed` : '');
  if (ok && state.view === 'song') summary += ' — saved to library';
  if (ok && state.view === 'project') summary += ` — added at position ${state.project.entries.length}`;
  prog.done(summary, failed.length > 0);
  if (notes.length) msg('Review: ' + notes.slice(0, 2).join(' · ') + (notes.length > 2 ? ' …' : ''), true);
  if (failed.length) msg('Failed: ' + failed.slice(0, 2).join(' · ') + (failed.length > 2 ? ' …' : ''), true);
  if (ok && state.view === 'song' && first) openSong(first);
}

async function handleTextFiles(files) {
  if (files.length === 1 && state.view === 'song') return handleText(files[0]);
  const prog = progressToast(files.length);
  const lib = await libraryIndex();
  const taken = lib.taken;
  let ok = 0, skipped = 0, first = null;
  const failed = [];
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    prog.update(i + 1, file.name);
    try {
      const text = await readFileText(file);
      const song = /\[.{1,12}\]|\{title:/.test(text) ? fromChordPro(text) : fromPlainText(text);
      if (!song.title || song.title === 'Untitled') song.title = file.name.replace(/\.[^.]+$/, '');
      const saved = await stageSong(song, taken, lib.byFp);
      const name = saved.name;
      if (saved.dup) skipped++;
      if (state.view === 'project') {
        state.project.entries.push({ song: name, key: song.key || 'C' });
      }
      if (!first) first = name;
      ok++;
    } catch (err) {
      failed.push(`${file.name} (${err.message})`);
    }
  }
  if (state.view === 'project') { renderProject(); markDirty(); }
  refreshLibrary();
  let summary = `Imported ${ok} file${ok === 1 ? '' : 's'}` + (skipped ? `, ${skipped} already in the set` : '') + (failed.length ? `, ${failed.length} failed` : '');
  if (ok && state.view === 'project') summary += ` — added at position ${state.project.entries.length}`;
  prog.done(summary, failed.length > 0);
  if (failed.length) msg('Failed: ' + failed.slice(0, 2).join(' · ') + (failed.length > 2 ? ' …' : ''), true);
  if (ok && state.view === 'song' && first) openSong(first);
}

/* --------------------------- pCloud via MCP ---------------------------
 * Official pCloud MCP server (https://mcp.pcloud.com/mcp) with the user's
 * own pCloud login (OAuth in their browser). Search their chord sheets,
 * import straight into the editor, transpose as usual.
 */
let pcloudTimer = null;

async function pcloudStatus() {
  try {
    return await (await api('/api/pcloud/status')).json();
  } catch (e) {
    return { connected: false, error: String((e && e.message) || e) };
  }
}

function openPcloudDialog() {
  $('pcloud-dialog').showModal();
  refreshPcloud();
}

async function refreshPcloud() {
  // Hosted deployments without a database can't keep pCloud tokens.
  if (window.RechordCloud && window.RechordCloud.isCloud && window.RechordCloud.isCloud()) {
    try {
      const probe = await fetch('/api/auth/me');
      if (probe.status === 501) {
        $('pcloud-status').textContent = 'pCloud needs the hosted database — connect MONGO_URL/MONGODB_URI on Vercel to enable it here. Locally it works out of the box.';
        $('pcloud-connect').hidden = true;
        $('pcloud-disconnect').hidden = true;
        $('pcloud-search-row').hidden = true;
        $('pcloud-results').innerHTML = '';
        return;
      }
    } catch (e) { /* fall through to the normal flow */ }
  }
  $('pcloud-status').textContent = 'Checking connection…';
  const st = await pcloudStatus();
  const connected = !!st.connected;
  $('pcloud-status').textContent = connected
    ? 'Connected to pCloud — search your chord sheets below.'
    : 'Not connected.' + (st.error ? ' ' + st.error : ' Connect with your own pCloud login.');
  $('pcloud-connect').hidden = connected;
  $('pcloud-disconnect').hidden = !connected;
  $('pcloud-search-row').hidden = !connected;
  if (!connected) {
    $('pcloud-results').innerHTML = '';
  }
}

async function pcloudConnect() {
  $('pcloud-status').textContent = 'Opening pCloud login in your browser… approve there, then come back.';
  // Opened NOW (synchronously in the click) so popup blockers stay happy;
  // navigated to the approval URL once the server answers.
  const win = window.open('about:blank', '_blank');
  let data = null;
  try {
    data = await (await api('/api/pcloud/connect', { method: 'POST' })).json();
  } catch (e) {
    if (win) win.close();
    $('pcloud-status').textContent = 'Could not start login: ' + e.message;
    return;
  }
  if (data && data.url && !data.opened) {
    // Serverless (or any server that didn't pop the browser itself).
    if (win) win.location.href = data.url;
    else window.open(data.url, '_blank');
  } else if (win) {
    win.close(); // local server opened it for us
  }
  if (pcloudTimer) clearInterval(pcloudTimer);
  let waits = 0;
  pcloudTimer = setInterval(async () => {
    waits++;
    const st = await pcloudStatus();
    if (st.connected || waits > 60) {
      clearInterval(pcloudTimer);
      pcloudTimer = null;
      refreshPcloud();
      if (st.connected) msg('Connected to pCloud.');
    }
  }, 2000);
}

async function pcloudDisconnect() {
  try {
    await api('/api/pcloud/disconnect', { method: 'POST' });
  } catch (e) { /* ignore */ }
  refreshPcloud();
}

function fmtSize(n) {
  n = +n || 0;
  if (n > 1048576) return (n / 1048576).toFixed(1) + ' MB';
  if (n > 1024) return Math.round(n / 1024) + ' KB';
  return n + ' B';
}

async function pcloudSearch() {
  const q = $('pcloud-q').value.trim();
  const box = $('pcloud-results');
  if (!q) return;
  box.innerHTML = '<p class="muted">Searching pCloud…</p>';
  try {
    const data = await (await api('/api/pcloud/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ q }),
    })).json();
    if (data.error) throw new Error(data.error);
    const results = data.results || [];
    if (data.note && !results.length) {
      box.innerHTML = '';
      const p = document.createElement('p');
      p.className = 'muted';
      p.textContent = data.note;
      box.appendChild(p);
      return;
    }
    if (!results.length) {
      box.innerHTML = '<p class="muted">Nothing found — try fewer words.</p>';
      return;
    }
    box.innerHTML = '';
    results.forEach((entry, i) => {
      const row = document.createElement('div');
      row.className = 'pick-row';
      const nm = document.createElement('span');
      nm.className = 'pick-name';
      nm.textContent = entry.name;
      nm.title = entry.path || entry.name;
      const meta = document.createElement('span');
      meta.className = 'dup-meta';
      meta.textContent = fmtSize(entry.size) + (entry.path ? ' · ' + entry.path : '');
      const btn = document.createElement('button');
      btn.className = 'btn solid sm';
      btn.textContent = 'Import';
      btn.onclick = () => pcloudImport(entry, btn);
      row.append(nm, meta, btn);
      row.dataset.idx = i;
      box.appendChild(row);
    });
  } catch (e) {
    box.innerHTML = '<p class="muted">Search failed: ' + e.message + '</p>';
  }
}

async function pcloudImport(entry, btn) {
  const old = btn ? btn.textContent : '';
  if (btn) {
    btn.textContent = '…';
    btn.disabled = true;
  }
  const doneBtn = () => {
    if (btn) {
      btn.textContent = '✓';
      btn.disabled = false;
      setTimeout(() => { if (btn.textContent === '✓') btn.textContent = old || 'Import'; }, 1500);
    }
  };
  try {
    const data = await (await api('/api/pcloud/fetch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ref: entry }),
    })).json();
    if (data.error) throw new Error(data.error);
    const bytes = Uint8Array.from(atob(data.data), (c) => c.charCodeAt(0));
    const file = new File([bytes], data.name || entry.name || 'sheet', {
      type: data.ext === '.pdf' ? 'application/pdf' : 'text/plain',
    });
    if (data.link_note) msg(data.link_note);
    // Project-only: pin it as a setlist row (songs live inside the set).
    await pcloudImportToProject(file);
    doneBtn();
    return; // keep the dialog open for the next sheet
  } catch (e) {
    msg('pCloud import failed: ' + e.message, true);
    if (btn) {
      btn.textContent = old;
      btn.disabled = false;
    }
  }
}

/** Import one pCloud file as a project setlist row (entry + embedded text). */
async function pcloudImportToProject(file) {
  const lib = await libraryIndex();
  const base = file.name.replace(/\.[^.]+$/, '');
  if (/\.pdf$/i.test(file.name)) {
    const extracted = await postPdfEndpoint(file, file.name, false);
    const { variants } = importPdf(extracted, base);
    if (!variants.length) throw new Error('No chord sheet found in this file.' + (extracted.ocr ? '' : ' Is this a scanned image PDF?'));
    let picks = variants;
    if (variants.length > 1) {
      const v = await pickVariant(variants);
      if (!v) return;
      picks = [v];
    }
    for (const v of picks) {
      const saved = await stageSong(v.song, lib.taken, lib.byFp);
      state.project.entries.push({ song: saved.name, key: v.song.key || '' });
      if (!v.song.key) msg(`No key detected in “${v.song.title}” — set it in the row`, true);
    }
  } else {
    const text = await readFileText(file);
    const song = /\[.{1,12}\]|\{title:/.test(text) ? fromChordPro(text) : fromPlainText(text);
    if (!song.title || song.title === 'Untitled') song.title = base;
    const saved = await stageSong(song, lib.taken, lib.byFp);
    state.project.entries.push({ song: saved.name, key: song.key || '' });
  }
  renderProject();
  markDirty();
  msg(`Added “${base}” to the project — Save project to keep it.`);
}

/* ---------------------------------- projects --------------------------------- */

/** Show/hide the "back to project" escape hatch in song view. */
function updateEditBanner() {
  const btn = $('btn-back-project');
  if (!btn) return;
  const ctx = state.editContext;
  const show = state.view === 'song' && !!ctx &&
    state.project.entries.length > 0;
  btn.hidden = !show;
  if (!show) return;
  const title = state.project.title || state.projectName || 'Project';
  btn.textContent = `← ${title}${state.projectDirty ? ' •' : ''}`;
  btn.title = state.projectDirty
    ? `Back to “${title}” (unsaved changes kept)`
    : `Back to “${title}”`;
}

function showView(view) {
  state.view = view;
  closePopover();
  updateEditBanner();
  document.body.dataset.view = view;
  $('workspace').hidden = view !== 'song';
  $('projectview').hidden = view !== 'project';
  document.querySelectorAll('.bar.song-only').forEach((b) => { b.hidden = view !== 'song'; });
  document.querySelectorAll('.bar.project-only').forEach((b) => { b.hidden = view !== 'project'; });
  refreshSaveState();
  document.querySelectorAll('#song-list li').forEach((li) => {
    li.classList.toggle('active', view === 'song' && li.dataset.name === state.fileName);
  });
  document.querySelectorAll('#project-list li').forEach((li) => {
    li.classList.toggle('active', view === 'project' && li.dataset.name === state.projectName);
  });
  if (view === 'project') renderProjectPreview();
}

async function refreshProjects() {
  try {
    const { projects } = await (await api('/api/projects')).json();
    const ul = $('project-list');
    ul.innerHTML = '';
    for (const p of projects) {
      const li = document.createElement('li');
      li.dataset.name = p.name;
      li.innerHTML = `<span class="t"></span><span class="k"></span>`;
      li.querySelector('.t').textContent = p.title;
      li.querySelector('.t').title = p.title;
      li.querySelector('.k').textContent = `${p.count} song${p.count === 1 ? '' : 's'}`;
      li.classList.toggle('active', state.view === 'project' && p.name === state.projectName);
      li.onclick = () => openProject(p.name);
      ul.appendChild(li);
    }
    if (!projects.length) ul.innerHTML = `<li class="empty">No projects yet —<br>create one above.</li>`;
    $('project-count').textContent = projects.length ? `${projects.length}` : '';
  } catch (e) { /* server unreachable; library shows the same */ }
}

function newProject() {
  if (state.projectDirty && !confirm('Discard unsaved changes to the current project?')) return;
  for (const k of Object.keys(songCache)) delete songCache[k];
  sessionFp.clear();
  try { localStorage.removeItem(sessionKey()); } catch { /* ignore */ }
  state.editContext = null;
  state.project = { title: 'Untitled project', entries: [], cover: true, credits: true };
  state.projectName = null;
  state.projectDirty = false;
  showView('project');
  renderProject();
  markDirty();
  setTimeout(() => { $('project-title').focus(); $('project-title').select(); }, 50);
}

async function openProject(name) {
  if (state.projectDirty && name !== state.projectName &&
      !confirm(`Discard unsaved changes to “${state.project.title || state.projectName || 'current project'}”?`)) return;
  state.editContext = null;
  updateEditBanner();
  try {
    const data = await (await api('/api/project/' + encodeURIComponent(name))).json();
    state.project = {
      title: data.title || name,
      entries: Array.isArray(data.entries) ? data.entries : [],
      cover: data.cover !== false,
      credits: data.credits !== false,
    };
    for (const e of state.project.entries) {
      if (e && typeof e.data === 'string') songCache[e.song] = e.data;
    }
    state.projectName = name;
    state.projectDirty = false;
    showView('project');
    renderProject();
    refreshSaveState();
  } catch (e) { msg(e.message, true); }
}

function projectPayload() {
  // Whole-project save: each song entry embeds its ChordPro text, so the set
  // is ONE document and never depends on separate songs/*.cho files.
  return {
    title: state.project.title || 'Untitled project',
    cover: state.project.cover !== false,
    credits: state.project.credits !== false,
    entries: state.project.entries.map((e) => e.type === 'pdf'
      ? { type: 'pdf', file: e.file, name: e.name, key: e.key || '', pages: e.pages || 1 }
      : { song: e.song, key: e.key, data: songCache[e.song] ?? null }),
  };
}

async function saveProject() {
  const name = (state.projectName || state.project.title || 'Untitled project').replace(/[\\/:*?"<>|]/g, '').trim() || 'Untitled project';
  try {
    await api('/api/project/' + encodeURIComponent(name), { method: 'PUT', body: JSON.stringify(projectPayload()) });
    try { localStorage.setItem(sessionKey(), name); } catch { /* ignore */ }
    markProjectClean(name);
    refreshProjects();
    msg(`Project “${state.project.title}” saved (${state.project.entries.length} songs)`);
  } catch (e) { msg('Save failed: ' + e.message, true); }
}

function renderProject() {
  $('project-title').value = state.project.title || '';
  $('project-cover').checked = state.project.cover !== false;
  $('project-credits').checked = state.project.credits !== false;
  $('project-hint').textContent = `${state.project.entries.length} song${state.project.entries.length === 1 ? '' : 's'} in set`;
  const ul = $('entry-list');
  ul.innerHTML = '';
  if (!state.project.entries.length) {
    ul.innerHTML = `<div class="empty">This set is empty.<br>Import PDFs above — nothing is kept after you leave.</div>`;
  }
  if (state.selectedEntry >= state.project.entries.length) state.selectedEntry = 0;
  state.project.entries.forEach((entry, idx) => {
    const row = document.createElement('article');
    row.className = 'song' + (idx === state.selectedEntry ? ' sel' : '');
    row.draggable = false; // enabled only while gripping the handle (see below)
    row.dataset.idx = idx;
    if (idx === state.selectedEntry) row.setAttribute('aria-current', 'true');
    const isPdf = entry.type === 'pdf';
    row.innerHTML = `
      <div class="r1">
        <span class="drag" title="Drag to reorder">
          <svg viewBox="0 0 24 24" width="10" height="18" fill="currentColor" aria-hidden="true"><circle cx="9" cy="6" r="1.6"/><circle cx="15" cy="6" r="1.6"/><circle cx="9" cy="12" r="1.6"/><circle cx="15" cy="12" r="1.6"/><circle cx="9" cy="18" r="1.6"/><circle cx="15" cy="18" r="1.6"/></svg>
        </span>
        <span class="no${idx === state.selectedEntry ? '' : ' o'}">${idx + 1}</span>
        <div class="tt"><strong></strong><span class="sub"></span></div>
        ${idx === state.selectedEntry || !entry.key ? '' : `<span class="kc">${escapeHtml(entry.key)}</span>`}
        <button class="icon ghost" data-act="options" aria-label="Song options" title="Move or remove">⋯</button>
      </div>
      ${isPdf ? '' : `<div class="r2">
        <div class="step" role="group" aria-label="Key">
          <button data-act="down" aria-label="Down one semitone" title="Down one semitone">−</button>
          <b>${escapeHtml(entry.key || '–')}</b>
          <button data-act="up" aria-label="Up one semitone" title="Up one semitone">+</button>
        </div>
        <button class="lnk" data-act="reset" title="Back to the library song's key">Reset</button>
        <button class="lnk" data-act="edit" style="margin-left:auto" title="Open in song editor">Edit →</button>
      </div>`}`;
    row.querySelector('.tt strong').textContent = isPdf ? (entry.name || 'PDF') : (entry.song || 'Untitled');
    row.querySelector('.tt .sub').textContent = 'loading…';
    ul.appendChild(row);
  });
  renderSongPills();
  syncProjectTabs();
  refreshEntrySubs();
  renderProjectPreview();
}

/* Song pills above the preview + phone tab bar state. */
function renderSongPills() {
  const box = $('song-pills');
  if (!box) return;
  box.innerHTML = '';
  box.style.display = state.project.entries.length ? '' : 'none';
  state.project.entries.forEach((e, i) => {
    const b = document.createElement('button');
    b.textContent = `${i + 1} · ${presentLabel(e)}`;
    b.title = presentLabel(e);
    if (i === state.selectedEntry) b.classList.add('on');
    b.setAttribute('aria-label', `Song ${i + 1}: ${presentLabel(e)}`);
    b.onclick = () => selectEntry(i, { scroll: true });
    box.appendChild(b);
  });
}

/** Select a setlist song (highlights its card + pill). */
function selectEntry(idx, opts = {}) {
  if (idx < 0 || idx >= state.project.entries.length) return;
  state.selectedEntry = idx;
  renderProject();
  if (opts.scroll) {
    const page = $('project-preview').querySelector(`[data-entry="${idx}"]`);
    if (page) page.scrollIntoView({ block: 'start', behavior: 'smooth' });
    else $('project-preview').scrollTop = 0;
  }
}

/** Phone tab bar: Songs list vs Preview. */
function syncProjectTabs() {
  const pv = $('projectview');
  if (!pv) return;
  if (!pv.dataset.ptab) pv.dataset.ptab = 'songs';
  const cur = pv.dataset.ptab;
  const s = $('ptab-songs'), p = $('ptab-preview');
  if (s) s.classList.toggle('on', cur !== 'preview');
  if (p) p.classList.toggle('on', cur === 'preview');
}

function setProjectTab(which) {
  const pv = $('projectview');
  if (!pv) return;
  pv.dataset.ptab = which;
  syncProjectTabs();
}

/* Small anchored popover menu (entry options, project more). */
let openPop = null;
function closePopover() {
  if (openPop) { openPop.remove(); openPop = null; }
  document.removeEventListener('pointerdown', popOutside, true);
}
function popOutside(e) {
  if (openPop && !openPop.contains(e.target)) closePopover();
}
function openPopover(anchor, items) {
  closePopover();
  const pop = document.createElement('div');
  pop.className = 'pop';
  pop.setAttribute('role', 'menu');
  for (const it of items) {
    const b = document.createElement('button');
    b.className = 'pop-item' + (it.danger ? ' danger' : '');
    b.textContent = it.label;
    b.setAttribute('role', 'menuitem');
    b.onclick = (ev) => { ev.stopPropagation(); closePopover(); it.onClick(); };
    pop.appendChild(b);
  }
  document.body.appendChild(pop);
  const r = anchor.getBoundingClientRect();
  pop.style.minWidth = Math.max(180, r.width) + 'px';
  const pw = pop.offsetWidth, ph = pop.offsetHeight;
  pop.style.left = Math.max(8, Math.min(window.innerWidth - pw - 8, r.right - pw)) + 'px';
  pop.style.top = Math.max(8, r.bottom + 6) + 'px';
  if (parseFloat(pop.style.top) + ph > window.innerHeight - 8) {
    pop.style.top = Math.max(8, r.top - ph - 6) + 'px';
  }
  openPop = pop;
  document.addEventListener('pointerdown', popOutside, true);
}

function fillKeySelect(sel, current, allowEmpty = false) {
  sel.innerHTML = '';
  if (allowEmpty || !current) {
    const o = document.createElement('option');
    o.value = '';
    o.textContent = '—';
    sel.appendChild(o);
  }
  for (const [label, keys] of [['Major', MAJOR], ['Minor', MINOR]]) {
    const g = document.createElement('optgroup');
    g.label = label;
    for (const k of keys) {
      const o = document.createElement('option');
      o.value = o.textContent = k;
      g.appendChild(o);
    }
    sel.appendChild(g);
  }
  if (current && ![...sel.options].some((o) => o.value === current)) {
    const o = document.createElement('option');
    o.value = o.textContent = current;
    sel.appendChild(o);
  }
  sel.value = current || '';
}

async function refreshEntrySubs() {
  const rows = $('entry-list').querySelectorAll('.song');
  for (const row of rows) {
    const entry = state.project.entries[+row.dataset.idx];
    if (!entry) continue;
    const sub = row.querySelector('.tt .sub');
    const title = row.querySelector('.tt strong');
    const resetBtn = row.querySelector('[data-act="reset"]');
    if (entry.type === 'pdf') {
      title.classList.remove('missing');
      sub.textContent = `${entry.pages || '?'} pages · ${entry.key ? 'Key of ' + entry.key : 'key unknown'}`;
      if (resetBtn) resetBtn.textContent = entry.key ? 'Clear key' : 'Reset';
      continue;
    }
    try {
      const text = await loadSongText(entry.song);
      if (text == null) {
        title.classList.add('missing');
        sub.textContent = 'could not load — remove it and re-import';
        continue;
      }
      title.classList.remove('missing');
      const lib = fromChordPro(text);
      const orig = lib.originalKey || lib.key || '';
      sub.textContent = orig && orig !== entry.key
        ? `Original ${orig} · playing in ${entry.key || '–'}`
        : `Original ${entry.key || orig || '–'} · playing in ${entry.key || orig || '–'}`;
      if (resetBtn) resetBtn.textContent = orig ? `Reset to ${orig}` : 'Reset';
    } catch {
      sub.textContent = 'could not load';
    }
  }
}

function shiftKey(keyStr, n) {
  const k = parseKey(keyStr);
  if (!k) return keyStr;
  return spellPitch(k.pc + n, { pref: keyPrefersFlats(keyStr) ? 'flat' : 'sharp' }) + (k.minor ? 'm' : '');
}

async function loadSongText(name) {
  if (!(name in songCache)) {
    try {
      songCache[name] = await (await api('/api/song/' + encodeURIComponent(name))).text();
    } catch {
      songCache[name] = null;
    }
  }
  return songCache[name];
}

let previewToken = 0; // guards against overlapping async renders
async function renderProjectPreview() {
  if (state.view !== 'project') return;
  const my = ++previewToken;
  const entries = state.project.entries.map((e) => ({ ...e }));
  // Transpose library songs up-front, but keep them indexed so the preview
  // below can emit songs + attached PDFs in true setlist order.
  const transposed = new Array(entries.length).fill(null);
  const missing = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.type === 'pdf') continue;
    const text = await loadSongText(e.song);
    if (my !== previewToken || state.view !== 'project') return; // superseded
    if (text == null) { missing.push(e.song); continue; }
    transposed[i] = transposeToKey(fromChordPro(text), e.key);
  }
  if (my !== previewToken || state.view !== 'project') return;
  const box = $('project-preview');
  box.className = 'sheet pdf';
  box.innerHTML = '';
  const printable = transposed.filter(Boolean).length + entries.filter((e) => e.type === 'pdf').length;
  if (state.project.cover !== false && printable) {
    box.appendChild(buildCoverPage());
  }
  const first = transposed.find(Boolean);
  const pageStyle = first
    ? { ...defaultStyle(), ...(first.style || {}) }
    : defaultStyle();
  // Single ordered pass: each entry starts on a fresh page, in setlist order.
  entries.forEach((e, idx) => {
    if (e.type === 'pdf') {
      for (let i = 0; i < (e.pages || 1); i++) {
        const page = document.createElement('div');
        page.className = 'page attach-page';
        if (i === 0) page.dataset.entry = idx;
        page.style.width = `${pageStyle.page[0]}pt`;
        page.style.minHeight = `${pageStyle.page[1]}pt`;
        page.style.padding = '36pt 40pt 48pt 40pt';
        page.style.setProperty('--pageleft', '40pt');
        const img = document.createElement('img');
        img.loading = 'lazy';
        img.alt = e.name || 'attached PDF page';
        if (isCloud() && window.RechordCloud) {
          img.alt = `loading ${e.name || 'PDF'} p.${i + 1}…`;
          window.RechordCloud.paintAttachImg(img, state.projectName || '', e.file, i).catch(() => {
            img.alt = 'attached page unavailable';
          });
        } else {
          img.src = `/api/attach/${encodeURIComponent(state.projectName || '')}/${encodeURIComponent(e.file)}?page=${i}`;
        }
        page.appendChild(img);
        box.appendChild(page);
      }
      return;
    }
    const song = transposed[idx];
    if (!song) return;
    // Credits switch off: credit lines carry no chords and eat print space.
    if (state.project.credits === false) song.style = { ...(song.style || {}), credits: [] };
    const tmp = document.createElement('div');
    // Setlists stay paged/print-faithful: studio flows only on the song screen.
    const pvLook = state.look === 'studio' ? 'pdf' : state.look;
    renderSheet(tmp, song, { look: pvLook, lyricsOnly: state.lyricsOnly, numMode: state.numMode });
    [...tmp.querySelectorAll('.page')].forEach((p, pi) => { if (pi === 0) p.dataset.entry = idx; box.appendChild(p); });
  });
  const style = first ? { ...defaultStyle(), ...(first.style || {}) } : defaultStyle();
  applyPrintPage(style, state.look === 'studio' ? 'pdf' : state.look);
  const pages = box.querySelectorAll('.page').length;
  $('project-meta').textContent =
    `${entries.length} song${entries.length === 1 ? '' : 's'} · ${pages} page${pages === 1 ? '' : 's'}`;
  if (missing.length) msg('Not in library (skipped): ' + missing.join(', '), true);
}

function buildCoverPage() {
  const page = document.createElement('div');
  page.className = 'page';
  const style = defaultStyle();
  page.style.width = `${style.page[0]}pt`;
  page.style.minHeight = `${style.page[1]}pt`;
  page.style.padding = '120pt 72pt';
  page.style.fontFamily = '\'Segoe UI\', system-ui, sans-serif';
  page.style.textAlign = 'center';
  const today = new Date().toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });
  const rows = state.project.entries.map((e, i) =>
    `<div style="display:flex;justify-content:space-between;max-width:380pt;margin:0 auto;padding:5pt 0;border-bottom:1px solid #ddd;font-size:13pt;">` +
    `<span>${i + 1}. ${escapeHtml(e.type === 'pdf' ? (e.name || e.file || 'PDF') : e.song)}</span><span style="font-weight:700;">${escapeHtml(e.key || '—')}</span></div>`
  ).join('');
  page.innerHTML =
    `<div style="font-size:13pt;letter-spacing:3pt;color:#666;text-transform:uppercase;">Setlist</div>` +
    `<div style="font-size:30pt;font-weight:700;margin:10pt 0 4pt;">${escapeHtml(state.project.title || 'Untitled project')}</div>` +
    `<div style="font-size:12pt;color:#555;margin-bottom:30pt;">${today} · ${state.project.entries.length} song${state.project.entries.length === 1 ? '' : 's'}</div>` +
    rows;
  return page;
}

/* ------------------------------ attach as-is --------------------------------- */

async function ensureProjectSaved() {
  if (state.projectName) return state.projectName;
  const name = (state.project.title || 'Untitled project').replace(/[\\/:*?"<>|]/g, '').trim() || 'Untitled project';
  try {
    await api('/api/project/' + encodeURIComponent(name), { method: 'PUT', body: JSON.stringify(projectPayload()) });
    markProjectClean(name);
    refreshProjects();
    return name;
  } catch (e) {
    msg('Could not save project: ' + e.message, true);
    return null;
  }
}

function openAttachDialog(file, note) {
  return new Promise((resolve) => {
    $('attach-desc').textContent = note ||
      'Pages will be included in the set exactly as printed — chords cannot be transposed.';
    $('attach-name').textContent = file.name;
    fillKeySelect($('attach-key'), '', true);
    $('attach-key').value = '';
    $('attach-dialog').showModal();
    $('attach-confirm').onclick = async () => {
      $('attach-confirm').disabled = true;
      try {
        const name = await ensureProjectSaved();
        if (!name) { $('attach-dialog').close(); resolve(null); return; }
        const res = await api('/api/attach?project=' + encodeURIComponent(name), {
          method: 'POST',
          headers: { 'Content-Type': 'application/pdf', 'X-Filename': file.name },
          body: file,
        });
        const info = await res.json();
        $('attach-dialog').close();
        resolve({
          type: 'pdf', file: info.file,
          name: file.name.replace(/\.pdf$/i, ''),
          key: $('attach-key').value || '', pages: info.pages || 1,
        });
      } catch (e) {
        msg('Attach failed: ' + e.message, true);
        resolve(null);
      } finally {
        $('attach-confirm').disabled = false;
      }
    };
    $('attach-cancel').onclick = () => { $('attach-dialog').close(); resolve(null); };
  });
}

async function openAttachDialogs(files, note) {
  let attached = 0;
  for (const file of files) {
    const entry = await openAttachDialog(file, note);
    if (entry) {
      state.project.entries.push(entry);
      attached++;
    }
  }
  if (attached) {
    renderProject();
    markDirty();
    msg(`Attached ${attached} PDF${attached === 1 ? '' : 's'} — pages print exactly as in the original.`);
  }
  return attached;
}

function downloadProjectCho() {
  const jobs = state.project.entries.map(async (e) => {
    if (e.type === 'pdf') return null; // uneditable pages have no ChordPro form
    const text = await loadSongText(e.song);
    return text == null ? null : toChordPro(transposeToKey(fromChordPro(text), e.key));
  });
  Promise.all(jobs).then((docs) => {
    const body = docs.filter(Boolean).join('\n{new_page}\n\n');
    if (!body) return msg('Nothing to export — the set has no editable songs.', true);
    const skipped = state.project.entries.filter((e) => e.type === 'pdf').length;
    download(`${state.project.title || 'set'}.cho`, `{title: ${state.project.title || 'Setlist'}}\n\n` + body + '\n');
    msg('Combined ChordPro downloaded' + (skipped ? ` (${skipped} attached PDF${skipped === 1 ? '' : 's'} excluded)` : ''));
  });
}

function openPickDialog() {
  refreshLibrary().then((songs) => {
    const list = $('pick-list');
    list.innerHTML = '';
    if (!songs.length) list.innerHTML = `<div class="muted">Library is empty — import a PDF first.</div>`;
    const inSet = new Set(state.project.entries.map((e) => e.song));
    for (const s of songs) {
      const row = document.createElement('label');
      row.className = 'pick-row';
      row.innerHTML = `<input type="checkbox" value=""><span class="t"></span><span class="k"></span>`;
      row.querySelector('input').value = s.name;
      if (inSet.has(s.name)) row.querySelector('input').disabled = true;
      row.querySelector('.t').textContent = s.name !== s.title ? s.name : s.title;
      row.querySelector('.k').textContent = s.key || '–';
      list.appendChild(row);
    }
    $('pick-dialog').showModal();
  });
}

/* ------------------------------------ wiring --------------------------------- */

function init() {
  const sel = $('target-key');
  for (const [label, keys] of [['Major', MAJOR], ['Minor', MINOR]]) {
    const g = document.createElement('optgroup');
    g.label = label;
    for (const k of keys) {
      const o = document.createElement('option');
      o.value = o.textContent = k;
      g.appendChild(o);
    }
    sel.appendChild(g);
  }

  let debounce;
  $('editor').addEventListener('input', () => {
    markDirty();
    updateHl();
    clearTimeout(debounce);
    debounce = setTimeout(() => {
      state.song = currentSong();
      render();
    }, 180);
  });
  $('editor').addEventListener('scroll', syncHl);
  $('song-title').addEventListener('input', () => {
    markDirty();
    state.song = currentSong();
    render();
  });

  $('btn-up').onclick = () => semitoneStep(1);
  $('btn-down').onclick = () => semitoneStep(-1);
  $('btn-to-key').onclick = () => {
    const song = currentSong();
    const target = $('target-key').value;
    if (!parseKey(song.key)) return msg('Set a current key first (add {key: D} in the editor).', true);
    applyTranspose(keyDistance(song.key, target), target);
  };
  $('btn-reset').onclick = () => {
    if (!state.originalText) return msg('No original version stored for this song.', true);
    setSong(fromChordPro(state.originalText));
    markDirty();
    msg('Restored original key');
  };

  $('btn-new-project').onclick = () => newProject();
  $('btn-back-project').onclick = () => {
    // Return WITHOUT reloading from disk: in-memory entries (incl. unsaved)
    // are preserved, so the set never resets to "0 songs".
    showView('project');
    renderProject();
  };
  $('btn-save').onclick = saveSong;
  $('btn-save-project').onclick = saveProject;
  // Present mode (guarded: a stale cached page may lack the new nodes —
  // never let that abort init, or the whole app renders dead).
  wirePresent();
  $('btn-print-project').onclick = () => window.print();
  $('btn-print-preview').onclick = () => window.print();
  $('ptab-songs').onclick = () => setProjectTab('songs');
  $('ptab-preview').onclick = () => setProjectTab('preview');
  $('ptab-present').onclick = () => openPresent();
  $('btn-project-more').onclick = (e) => {
    openPopover(e.currentTarget, [
      { label: 'New project', onClick: () => newProject() },
      { label: 'Download .cho', onClick: () => downloadProjectCho() },
      { label: 'Print set', onClick: () => window.print() },
    ]);
  };
  $('btn-export-project-cho').onclick = downloadProjectCho;
  const setNumMode = (mode) => {
    state.numMode = mode;
    localStorage.setItem('rechord.nummode', mode);
    render();
    if (state.view === 'project') renderProjectPreview();
  };
  $('btn-num-chords').onclick = () => setNumMode('chords');
  $('btn-num-both').onclick = () => setNumMode('both');
  $('btn-num-roman').onclick = () => setNumMode('numerals');
  $('btn-ocr-project-pdf').onclick = () => $('file-ocr').click();
  $('btn-import-project-pdf').onclick = () => $('file-pdf').click();
  $('variant-cancel').onclick = () => { $('variant-dialog').close(); };
  $('file-ocr').onchange = (e) => { if (e.target.files.length) handleOcrFiles([...e.target.files]); e.target.value = ''; };
  $('btn-attach-pdf').onclick = () => $('file-attach').click();
  fillKeySelect($('attach-key'), '', true);
  $('file-attach').onchange = (e) => { if (e.target.files.length) openAttachDialogs([...e.target.files]); e.target.value = ''; };
  $('project-title').addEventListener('input', (e) => {
    state.project.title = e.target.value;
    markDirty();
  });
  $('project-cover').addEventListener('change', (e) => {
    state.project.cover = e.target.checked;
    markDirty();
    renderProjectPreview();
  });
  $('project-credits').addEventListener('change', (e) => {
    state.project.credits = e.target.checked;
    markDirty();
    renderProjectPreview();
  });
  $('entry-list').addEventListener('click', onEntryClick);
  // Grip-only dragging: the handle arms the row so text stays selectable.
  $('entry-list').addEventListener('mousedown', (e) => {
    const grip = e.target.closest('.drag');
    const row = e.target.closest('.song');
    if (grip && row) row.draggable = true;
  });
  document.addEventListener('mouseup', () => {
    document.querySelectorAll('#entry-list .song').forEach((r) => { r.draggable = false; });
  });
  $('entry-list').addEventListener('dragstart', (e) => {
    const row = e.target.closest('.song');
    if (!row) { e.preventDefault(); return; }
    e.dataTransfer.setData('text/plain', row.dataset.idx);
    e.dataTransfer.effectAllowed = 'move';
    requestAnimationFrame(() => row.classList.add('dragging'));
  });
  $('entry-list').addEventListener('dragend', () => {
    document.querySelectorAll('#entry-list .song').forEach((r) => {
      r.classList.remove('dragging', 'drop-target');
      r.draggable = false;
    });
  });
  const clearTargets = () => {
    document.querySelectorAll('#entry-list .drop-target').forEach((r) => r.classList.remove('drop-target'));
  };
  $('entry-list').addEventListener('dragover', (e) => {
    const row = e.target.closest('.song');
    if (row && !row.classList.contains('dragging')) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      if (!row.classList.contains('drop-target')) { clearTargets(); row.classList.add('drop-target'); }
    } else if (!row) {
      e.preventDefault(); // gaps: dropping appends to the end
      e.dataTransfer.dropEffect = 'move';
    }
  });
  $('entry-list').addEventListener('dragleave', (e) => {
    const row = e.target.closest('.song');
    if (row && e.target === row) row.classList.remove('drop-target');
  });
  $('entry-list').addEventListener('drop', (e) => {
    e.preventDefault();
    const from = +e.dataTransfer.getData('text/plain');
    if (Number.isNaN(from) || !state.project.entries[from]) return;
    const before = state.project.entries.map((x) => x.song).join('\n');
    const [moved] = state.project.entries.splice(from, 1);
    const row = e.target.closest('.song');
    let to = state.project.entries.length; // gap drop = append at end
    if (row) {
      const rect = row.getBoundingClientRect();
      const after = (e.clientY - rect.top) > rect.height / 2;
      to = +row.dataset.idx + (after ? 1 : 0);
      if (from < +row.dataset.idx) to -= 1; // removal shifted rows up
    }
    state.project.entries.splice(Math.max(0, Math.min(to, state.project.entries.length)), 0, moved);
    renderProject();
    if (state.project.entries.map((x) => x.song).join('\n') !== before) {
      markDirty();
      const pos = state.project.entries.indexOf(moved) + 1;
      msg(`Moved “${moved.song}” to position ${pos} of ${state.project.entries.length}`);
    }
  });
  $('btn-delete').onclick = async () => {
    if (state.view === 'project') {
      if (!state.projectName) return msg('This project is not saved yet.', true);
      if (!confirm(`Delete project “${state.projectName}”? Its songs only exist inside this set.`)) return;
      await api('/api/project/' + encodeURIComponent(state.projectName), { method: 'DELETE' });
      state.projectName = null;
      state.projectDirty = false;
      refreshProjects();
      refreshSaveState();
      return msg('Project deleted');
    }
  };
  $('btn-export-cho').onclick = () => download(`${currentSong().title}.cho`, toChordPro(currentSong()));
  $('btn-export-txt').onclick = () => download(`${currentSong().title}.txt`, toPlainText(currentSong()));
  $('btn-print').onclick = () => {
    state.song = currentSong();
    render();
    window.print();
  };

  $('btn-pcloud-project').onclick = () => openPcloudDialog();
  $('pcloud-close').onclick = () => { $('pcloud-dialog').close(); if (pcloudTimer) { clearInterval(pcloudTimer); pcloudTimer = null; } };
  $('pcloud-connect').onclick = () => pcloudConnect();
  $('pcloud-disconnect').onclick = () => pcloudDisconnect();
  $('pcloud-search').onclick = () => pcloudSearch();
  $('pcloud-q').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); pcloudSearch(); } });
  $('file-pdf').onchange = (e) => { if (e.target.files.length) handlePdfFiles([...e.target.files]); e.target.value = ''; };

  const setWsMode = (mode) => {
    const ws = $('workspace');
    ws.classList.toggle('source-only', mode === 'source');
    // Chart mode = Word-like direct editing: source panel hidden, transpose kept.
    ws.classList.toggle('no-source', mode === 'chart');
    ws.classList.remove('chart-only', 'preview-only');
    for (const [id, m] of [['seg-source', 'source'], ['seg-split', 'split'], ['seg-chart', 'chart']]) {
      const btn = $(id);
      if (btn) { btn.classList.toggle('on', m === mode); btn.setAttribute('aria-pressed', m === mode ? 'true' : 'false'); }
    }
    const mb = $('btn-mode');
    if (mb) mb.textContent = mode === 'chart' ? 'Show editor' : 'Preview only';
    if (mode !== 'source') { state.song = currentSong(); render(); }
  };
  const segSource = $('seg-source'), segSplit = $('seg-split'), segChart = $('seg-chart');
  if (segSource) segSource.onclick = () => setWsMode('source');
  if (segSplit) segSplit.onclick = () => setWsMode('split');
  if (segChart) segChart.onclick = () => setWsMode('chart');
  $('btn-mode').onclick = () => {
    const ws = $('workspace');
    const isChart = ws.classList.contains('no-source');
    setWsMode(isChart ? 'split' : 'chart');
  };
  $('btn-snap').onclick = () => { setSong(snapChordsToWords(currentSong())); markDirty(); msg('Chords snapped to word starts'); };
  $('btn-nochords').onclick = () => {
    state.lyricsOnly = !state.lyricsOnly;
    $('btn-nochords').textContent = state.lyricsOnly ? 'Show chords' : 'Lyrics only';
    render();
  };
  // Word-style formatting bar: point-size steppers + typeface, saved into {sheet:}.
  const stepStyle = (key, delta, min, max, keepRatio) => {
    const song = currentSong();
    const st = { ...defaultStyle(), ...(song.style || {}) };
    const next = Math.min(max, Math.max(min, Math.round((st[key] + delta) * 10) / 10));
    if (next === st[key]) return;
    const patch = { [key]: next };
    if (keepRatio && key === 'body' && st.body > 0) {
      patch.pitch = Math.round(st.pitch * (next / st.body) * 10) / 10;
    }
    patchStyle(patch);
  };
  $('btn-body-down').onclick = () => stepStyle('body', -0.5, 9, 18, true);
  $('btn-body-up').onclick = () => stepStyle('body', 0.5, 9, 18, true);
  $('btn-title-down').onclick = () => stepStyle('title', -1, 14, 32);
  $('btn-title-up').onclick = () => stepStyle('title', 1, 14, 32);
  $('btn-pitch-down').onclick = () => stepStyle('pitch', -0.5, 8, 26);
  $('btn-pitch-up').onclick = () => stepStyle('pitch', 0.5, 8, 26);
  $('style-font').onchange = (e) => patchStyle({ font: e.target.value });
  $('btn-template').onclick = () => {
    const song = currentSong();
    const keep = song.style || {};
    song.style = {
      ...defaultStyle(), ...TEMPLATE,
      page: keep.page || defaultStyle().page,
      credits: keep.credits || [],
      footerTop: keep.footerTop ?? null,
      sup: !!keep.sup, headerH: null,
    };
    setSong(song);
    markDirty();
    msg('Template style applied — Save to keep it');
  };
  $('preview').addEventListener('click', jumpChartToEditor);
  wireDirectEdit();
  // Default to Word-like direct editing (chart mode, transpose kept).
  setWsMode('chart');
  $('look').value = state.look;
  const applyTheme = () => {
    document.body.dataset.theme = state.theme;
    $('btn-theme').textContent = state.theme === 'stage' ? 'Studio mode' : 'Stage mode';
  };
  $('btn-theme').onclick = () => {
    state.theme = state.theme === 'stage' ? 'studio' : 'stage';
    localStorage.setItem('rechord.theme', state.theme);
    applyTheme();
  };
  applyTheme();
  $('look').onchange = (e) => {
    state.look = e.target.value;
    localStorage.setItem('chordsheet.look.v2', state.look);
    render();
  };
  $('zoom-val').textContent = $('font-size').value + '%';
  $('font-size').oninput = (e) => {
    $('preview').style.zoom = e.target.value / 100;
    $('zoom-val').textContent = e.target.value + '%';
  };

  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 's') {
      e.preventDefault();
      if (state.view === 'project') saveProject();
      else saveSong();
    }
    if (state.view !== 'song') return;
    if (e.altKey && e.key === 'ArrowUp') { e.preventDefault(); semitoneStep(1); }
    if (e.altKey && e.key === 'ArrowDown') { e.preventDefault(); semitoneStep(-1); }
  });

  // Project-first boot (behind the login gate): restore the last open set,
  // or start a fresh one. Everything persists per-user server-side.
  (async () => {
    const me = window.RechordAuth ? await window.RechordAuth.ensure() : null;
    renderAuthArea(me);
    wireAuthArea();
    refreshProjects();
    const pwanted = new URLSearchParams(location.search).get('project');
    if (pwanted) {
      try { await openProject(pwanted); return; } catch { /* fall through */ }
    }
    const lastSession = localStorage.getItem(sessionKey());
    if (lastSession) {
      try { await openProject(lastSession); return; } catch { /* fall through */ }
    }
    state.editContext = null;
    state.project = { title: 'Untitled session', entries: [], cover: true, credits: true };
    state.projectName = null;
    state.projectDirty = false;
    showView('project');
    renderProject();
    refreshSaveState();
  })();
}

/* ------------------------------ presentation mode ------------------------------
 * Live worship stage: full-screen dark room, big chart, instant transpose,
 * setlist pills + prev/next peeks. Key changes write straight back into the
 * setlist entries (session state), so exiting shows the played keys.
 */
const PRESENT_KEYS = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const present = { idx: 0, scale: 1, keysOpen: true };
let presentToken = 0;

function presentEntries() {
  return state.project.entries || [];
}
function presentLabel(e) {
  return e.type === 'pdf' ? (e.name || 'PDF') : (e.song || 'Untitled');
}

function openPresent() {
  const entries = presentEntries();
  if (!entries.length) return msg('Add songs to the set first, then press Present.');
  present.idx = Math.min(Math.max(present.idx, 0), entries.length - 1) || 0;
  if (!entries.length || present.idx >= entries.length) present.idx = 0;
  present.scale = 1;
  // Small screens start with the key grid collapsed so the chord sheet
  // owns the viewport; an explicit choice is remembered across sessions.
  let savedKeys = null;
  try { savedKeys = localStorage.getItem('rechord.present.keys'); } catch { /* ignore */ }
  present.keysOpen = savedKeys == null
    ? (window.innerWidth > 640 && window.innerHeight > 500)
    : savedKeys === '1';
  applyPresentKeys();
  $('present').hidden = false;
  document.body.classList.add('presenting');
  document.addEventListener('keydown', presentKeydown);
  renderPresent();
  $('present-exit').focus();
}

function closePresent() {
  $('present').hidden = true;
  document.body.classList.remove('presenting');
  document.removeEventListener('keydown', presentKeydown);
  renderProject();
  $('btn-present')?.focus();
}

function presentKeydown(e) {
  if ($('present').hidden) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    // Phone: first Escape dismisses the key sheet, second exits.
    if (window.innerWidth <= 640 && present.keysOpen) {
      present.keysOpen = false;
      applyPresentKeys();
    } else closePresent();
  }
  else if (e.key === 'ArrowRight' || e.key === 'PageDown') { e.preventDefault(); stepPresent(1); }
  else if (e.key === 'ArrowLeft' || e.key === 'PageUp') { e.preventDefault(); stepPresent(-1); }
  else if (e.key === '+' || e.key === '=') { e.preventDefault(); shiftPresent(1); }
  else if (e.key === '-' || e.key === '_') { e.preventDefault(); shiftPresent(-1); }
  else if (e.key === 'Home') { e.preventDefault(); jumpPresent(0); }
  else if (e.key === 'End') { e.preventDefault(); jumpPresent(presentEntries().length - 1); }
}

function stepPresent(d) {
  jumpPresent(present.idx + d);
}
function jumpPresent(i) {
  const n = presentEntries().length;
  if (!n) return;
  present.idx = Math.min(n - 1, Math.max(0, i));
  renderPresent();
}

/** Wire Present-mode controls. Null-safe so a stale cached page can never
 *  abort init() (which would leave the whole app dead: hidden rail, empty
 *  library, broken dialogs). */
function wirePresent() {
  const on = (id, fn) => { const n = $(id); if (n) n.onclick = fn; };
  on('btn-present', openPresent);
  on('present-exit', closePresent);
  on('present-prev', () => stepPresent(-1));
  on('present-next', () => stepPresent(1));
  on('present-prev-song', () => stepPresent(-1));
  on('present-next-btn', () => stepPresent(1));
  on('present-down', () => shiftPresent(-1));
  on('present-up', () => shiftPresent(1));
  on('present-smaller', () => nudgePresentScale(1 / 1.12));
  on('present-larger', () => nudgePresentScale(1.12));
  on('present-keys-toggle', () => {
    present.keysOpen = !present.keysOpen;
    applyPresentKeys();
  });
  on('present-keybtn', () => {
    present.keysOpen = !present.keysOpen;
    applyPresentKeys();
  });
  on('present-keys-done', () => {
    present.keysOpen = false;
    applyPresentKeys();
  });
  on('present-scrim', () => {
    present.keysOpen = false;
    applyPresentKeys();
  });
  on('present-prev-top', () => stepPresent(-1));
  on('present-size', cyclePresentSize);
  on('present-reset', presentReset);
}

/** Show/hide the 12-key grid (transpose + song nav stay visible). */
function applyPresentKeys() {
  const open = !!present.keysOpen;
  const root = $('present');
  if (root) root.classList.toggle('keys-collapsed', !open);
  const t = $('present-keys-toggle');
  if (t) {
    t.setAttribute('aria-expanded', open ? 'true' : 'false');
    t.innerHTML = open ? 'Keys &#9662;' : 'Keys &#9656;';
  }
  try { localStorage.setItem('rechord.present.keys', open ? '1' : '0'); } catch { /* ignore */ }
  const scrim = $('present-scrim');
  if (scrim) scrim.hidden = !open;
}
/** Phone Aa button: cycle through readable text sizes. */
function cyclePresentSize() {
  const steps = [1, 1.15, 1.3, 0.9];
  let i = steps.findIndex((s) => Math.abs(s - present.scale) < 0.03);
  present.scale = steps[(i + 1) % steps.length];
  renderPresent();
}
/** Rail / sheet Reset: back to the library song's own key. */
async function presentReset() {
  const entry = presentEntries()[present.idx];
  if (!entry || entry.type === 'pdf') return;
  const text = await loadSongText(entry.song);
  if (text == null) return msg('Song is missing from the library.', true);
  entry.key = fromChordPro(text).key || entry.key;
  markDirty();
  renderPresent();
}
function shiftPresent(n) {
  const entry = presentEntries()[present.idx];
  if (!entry || entry.type === 'pdf') return;
  const k = parseKey(entry.key || '');
  const base = k ? k.root + (k.minor ? 'm' : '') : 'C';
  entry.key = shiftKey(base, n) || base;
  markDirty();
  renderPresent();
}
function setPresentKey(key) {
  const entry = presentEntries()[present.idx];
  if (!entry || entry.type === 'pdf') return;
  entry.key = key;
  markDirty();
  // Phone: the key grid is a bottom sheet — picking a key dismisses it.
  if (window.innerWidth <= 640 && present.keysOpen) {
    present.keysOpen = false;
    applyPresentKeys();
  }
  renderPresent();
}
function nudgePresentScale(f) {
  present.scale = Math.min(1.6, Math.max(0.6, present.scale * f));
  renderPresent();
}
/** Keep every key readout in sync: big readout, phone key button,
 *  rail/sheet "Original" caption + Reset label, phone sub-caption. */
function syncPresentKeyChrome(playingKey, origKey, entry) {
  const keyEl = $('present-key');
  if (keyEl) keyEl.textContent = playingKey || '–';
  const kb = $('present-keybtn');
  if (kb) {
    kb.innerHTML = '';
    kb.appendChild(document.createTextNode(playingKey || '–'));
    const caret = document.createElement('small');
    caret.textContent = '▾';
    kb.appendChild(caret);
    kb.setAttribute('aria-label', `Choose key, now ${playingKey || 'unknown'}`);
    kb.disabled = !entry || entry.type === 'pdf';
  }
  const orig = $('present-orig');
  if (orig) orig.textContent = origKey ? `Original ${origKey}` : '';
  const reset = $('present-reset');
  if (reset) {
    reset.textContent = origKey ? `Reset to ${origKey}` : 'Reset';
    reset.disabled = !entry || entry.type === 'pdf' || !origKey;
    reset.style.opacity = reset.disabled ? 0.45 : '';
  }
  const subCap = $('present-sub');
  if (subCap && entry) {
    const entries = presentEntries();
    subCap.textContent = `Key ${playingKey || '–'} · song ${present.idx + 1} of ${entries.length}`;
  }
}

async function renderPresent() {
  const my = ++presentToken;
  const entries = presentEntries();
  const n = entries.length;
  if (!n) { closePresent(); return; }
  present.idx = Math.min(n - 1, Math.max(0, present.idx));
  const entry = entries[present.idx];
  const title = state.project.title || 'Untitled project';

  $('present-pos').textContent = `${title} · song ${present.idx + 1} of ${n}`;
  const songCap = $('present-song');
  if (songCap) songCap.textContent = presentLabel(entry);
  const subCap = $('present-sub');
  if (subCap) subCap.textContent = `Key ${entry.key || '–'} · song ${present.idx + 1} of ${n}`;
  const prevTop = $('present-prev-top');
  if (prevTop) prevTop.disabled = present.idx <= 0;

  // Setlist pills.
  const set = $('present-set');
  set.innerHTML = '';
  entries.forEach((e, i) => {
    const b = document.createElement('button');
    b.className = 'present-st' + (i === present.idx ? ' on' : '');
    b.setAttribute('aria-label', `Song ${i + 1}: ${presentLabel(e)}, key ${e.key || 'unknown'}`);
    if (i === present.idx) b.setAttribute('aria-current', 'true');
    const num = document.createElement('i');
    num.textContent = i + 1;
    b.appendChild(num);
    b.appendChild(document.createTextNode(e.key || '–'));
    b.title = presentLabel(e);
    b.onclick = () => jumpPresent(i);
    set.appendChild(b);
  });

  // Prev / next peeks.
  const prev = entries[present.idx - 1];
  const next = entries[present.idx + 1];
  const prevBtn = $('present-prev');
  const nextBtn = $('present-next');
  prevBtn.disabled = !prev;
  nextBtn.disabled = !next;
  $('present-prev-label').textContent = prev ? `${presentLabel(prev)} · ${prev.key || '–'}` : '';
  $('present-next-label').textContent = next ? `${presentLabel(next)} · ${next.key || '–'}` : '';
  prevBtn.setAttribute('aria-label', prev ? `Previous song: ${presentLabel(prev)}, key ${prev.key || 'unknown'}` : 'No previous song');
  nextBtn.setAttribute('aria-label', next ? `Next song: ${presentLabel(next)}, key ${next.key || 'unknown'}` : 'No next song');
  const nxb = $('present-next-btn');
  const narrow = window.innerWidth <= 640;
  const kindEl = $('present-next-kind');
  if (next) {
    nxb.disabled = false;
    $('present-next-btn-label').textContent = `${presentLabel(next)} · ${next.key || '–'} →`;
    if (kindEl) kindEl.textContent = narrow && next.key ? `Next · key ${next.key}` : 'Next song';
  } else {
    nxb.disabled = true;
    $('present-next-btn-label').textContent = 'End of set';
    if (kindEl) kindEl.textContent = 'Next song';
  }

  // Chart paper (white card stays intact: render into the inner div —
  // renderSheet() rewrites the container's className, which would wipe
  // the card styles if we rendered straight into #present-paper).
  const paper = $('present-paper');
  const sheetEl = $('present-sheet');
  sheetEl.innerHTML = '';
  const keyEl = $('present-key');
  const wasEl = $('present-was');
  const keysBox = $('present-keys');
  keysBox.innerHTML = '';
  const downBtn = $('present-down');
  const upBtn = $('present-up');

  if (entry.type === 'pdf') {
    paper.setAttribute('aria-label', `${presentLabel(entry)} (attached PDF)`);
    sheetEl.innerHTML = '';
    const h = document.createElement('h1');
    h.textContent = presentLabel(entry);
    h.className = 'present-paper-empty-title';
    const p = document.createElement('p');
    p.className = 'present-paper-empty';
    p.textContent = 'PDF attached as-is — chords cannot be transposed.';
    sheetEl.append(h, p);
    keyEl.textContent = entry.key || '–';
    wasEl.textContent = entry.key ? `Label ${entry.key}` : '';
    syncPresentKeyChrome(entry.key || '–', entry.key || '', entry);
    downBtn.disabled = upBtn.disabled = true;
    downBtn.style.opacity = upBtn.style.opacity = 0.45;
    return;
  }
  downBtn.disabled = upBtn.disabled = false;
  downBtn.style.opacity = upBtn.style.opacity = '';

  const text = await loadSongText(entry.song);
  if (my !== presentToken) return; // superseded
  if (text == null) {
    sheetEl.innerHTML = '';
    const p = document.createElement('p');
    p.className = 'present-paper-empty';
    p.textContent = `“${entry.song}” is missing from the library.`;
    sheetEl.appendChild(p);
    keyEl.textContent = entry.key || '–';
    wasEl.textContent = '';
    syncPresentKeyChrome(entry.key || '–', '', entry);
    [...set.children][present.idx]?.classList.add('missing');
    return;
  }
  const lib = fromChordPro(text);
  const origKey = lib.originalKey || lib.key || '';
  const playingKey = entry.key || lib.key || 'C';
  const song = transposeToKey(lib, playingKey);
  // Scale the engraving itself (not CSS zoom) so chord alignment stays exact.
  // Credits carry no chords and eat stage space — always hidden in Present.
  const bodyPt = 17 * present.scale;
  song.style = { ...(song.style || {}), body: bodyPt, pitch: bodyPt * 1.15, credits: [] };
  renderSheet(sheetEl, song, { look: 'studio', numMode: 'chords' });
  paper.setAttribute('aria-label', `${song.title}, key of ${song.key}`);

  keyEl.textContent = playingKey;
  const dist = origKey && playingKey ? keyDistance(origKey, playingKey) : 0;
  wasEl.textContent = !origKey ? ''
    : origKey === playingKey ? `Original key ${origKey}`
    : `Was ${origKey} · ${dist > 0 ? '+' : ''}${dist}`;
  syncPresentKeyChrome(playingKey, origKey, entry);

  const curPc = parseKey(playingKey)?.pc;
  const orgPc = parseKey(origKey)?.pc;
  // Spell the grid to match the song: flats (Bb, Eb…) when the playing key
  // lives on the flat side, otherwise sharps — the lit key then reads
  // exactly like the big readout (Bb, not A#).
  const gridNames = keyPrefersFlats(playingKey) || (!playingKey && keyPrefersFlats(origKey))
    ? ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B']
    : PRESENT_KEYS;
  for (const k of gridNames) {
    const b = document.createElement('button');
    const pc = parseKey(k).pc;
    b.className = 'present-ky' + (pc === curPc ? ' cur' : '') + (pc === orgPc && orgPc !== curPc ? ' org' : '');
    b.textContent = k;
    b.setAttribute('aria-label', `Key ${k}`);
    b.onclick = () => setPresentKey(k);
    keysBox.appendChild(b);
  }
}

/* Entry row actions (event delegation). */
function onEntryClick(e) {
  const row = e.target.closest('.song');
  if (!row) return;
  const idx = +row.dataset.idx;
  const entry = state.project.entries[idx];
  if (!entry) return;
  const btn = e.target.closest('button');
  // Tapping the card body selects the song (reveals its key controls).
  if (!btn) { selectEntry(idx); return; }
  const act = btn.dataset.act;
  if (act === 'options') {
    openPopover(btn, [
      { label: 'Move up', onClick: () => moveEntry(idx, -1) },
      { label: 'Move down', onClick: () => moveEntry(idx, 1) },
      { label: 'Remove from set', danger: true, onClick: () => {
        state.project.entries.splice(idx, 1);
        if (state.selectedEntry >= state.project.entries.length) state.selectedEntry = 0;
        renderProject();
        markDirty();
      } },
    ]);
    return;
  }
  if (act === 'remove') {
    state.project.entries.splice(idx, 1);
    if (state.selectedEntry >= state.project.entries.length) state.selectedEntry = 0;
    renderProject();
    markDirty();
  } else if (act === 'up') {
    entry.key = shiftKey(entry.key || 'C', 1);
    entryKeyChanged(idx);
  } else if (act === 'down') {
    entry.key = shiftKey(entry.key || 'C', -1);
    entryKeyChanged(idx);
  } else if (act === 'reset') {
    if (entry.type === 'pdf') {
      entry.key = '';
      renderProject();
      markDirty();
    } else {
      loadSongText(entry.song).then((text) => {
        if (text == null) return msg('Song is missing from the library.', true);
        entry.key = fromChordPro(text).key || entry.key;
        renderProject();
        markDirty();
      });
    }
  } else if (act === 'edit') {
    // Session-only: entries carry their own text, no server fetch.
    openSessionEntry(idx);
  } else if (act === 'up-row' || act === 'down-row') {
    moveEntry(idx, act === 'up-row' ? -1 : 1);
  }
}

/** Reorder helper shared by the options menu (selection follows the song). */
function moveEntry(idx, d) {
  const to = idx + d;
  if (to < 0 || to >= state.project.entries.length) return;
  const [moved] = state.project.entries.splice(idx, 1);
  state.project.entries.splice(to, 0, moved);
  state.selectedEntry = to;
  renderProject();
  markDirty();
}

function entryKeyChanged() {
  refreshEntrySubs();
  renderProjectPreview();
  markDirty();
}

init();
