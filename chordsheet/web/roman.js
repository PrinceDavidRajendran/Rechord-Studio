/**
 * roman.js — key-relative chord numerals (Roman + Nashville-style degrees).
 *
 * Implements the chord-number-notation skill:
 *  - Case encodes the ACTUAL triad quality, even against the diatonic default:
 *    Bm7 in G is iii7, B7 in G is III7, Cm in G is iv.
 *  - Extensions append verbatim (Imaj7, ii7, V7, Vsus4).
 *  - vii° diminished; numerals never run past VII.
 *  - Slash bass gets its own degree (D/F# in G is V/VII).
 *
 * chordToRoman(chord, key)  -> 'III7' | 'iii7' | 'V/VII' (letters pass through
 *                              untouched when there is no key or no chord)
 * romanToChord(roman, key)  -> 'B7' | 'Bm7' | 'D/F#' (exact inverse, so a song
 *                              can round-trip and realise in any target key)
 */
import { parseChord, parseKey, NOTE_PC, scaleSpellings, alterName, mod12 } from './chords.js';

const LETTER_ORDER = ['C', 'D', 'E', 'F', 'G', 'A', 'B'];
const ROMAN = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII'];
const CORES = { I: 1, II: 2, III: 3, IV: 4, V: 5, VI: 6, VII: 7 };

function scalePcs(tonicPc, minor) {
  const steps = minor ? [0, 2, 3, 5, 7, 8, 10] : [0, 2, 4, 5, 7, 9, 11];
  return steps.map((s) => mod12(tonicPc + s));
}

function accPrefix(diff) {
  if (diff === 0) return '';
  if (diff < 0) return 'b'.repeat(Math.min(2, -diff));
  return '#'.repeat(Math.min(2, diff));
}

/**
 * Scale degree of a chord root in a key. The root's LETTER fixes the degree
 * (spelling determines function: Db in C is bII, F# in C is #IV); the pitch
 * difference to the diatonic tone gives the accidental.
 */
function degreeOf(key, rootName) {
  const k = parseKey(key);
  if (!k) return null;
  const li = LETTER_ORDER.indexOf(String(rootName)[0].toUpperCase());
  const ti = LETTER_ORDER.indexOf(k.root[0].toUpperCase());
  if (li < 0 || ti < 0) return null;
  const degree = ((li - ti + 7) % 7) + 1;
  const expected = scalePcs(k.pc, k.minor)[degree - 1];
  const actual = NOTE_PC[rootName];
  if (actual === undefined) return null;
  let diff = mod12(actual - expected);
  if (diff > 6) diff -= 12;
  return { degree, acc: diff, minor: k.minor };
}

/** Split a chord suffix into triad quality + extension remainder. */
function splitQuality(suffix) {
  const s = String(suffix || '');
  if (/^(dim|°)/i.test(s)) return { quality: 'dim', rest: s.replace(/^(dim|°)/i, '') };
  if (/^aug/i.test(s)) return { quality: 'aug', rest: s.slice(3) };
  if (s[0] === '+') return { quality: 'aug', rest: s.slice(1) };
  if (/^maj/i.test(s)) return { quality: 'major', rest: s };
  if (/^min/i.test(s)) return { quality: 'minor', rest: s.slice(3) };
  if (s[0] === 'm' && s[1] !== 'a') return { quality: 'minor', rest: s.slice(1) };
  if (s[0] === '-') return { quality: 'minor', rest: s.slice(1) };
  return { quality: 'major', rest: s };
}

function degreeNumeral(key, name, withQuality) {
  const info = degreeOf(key, name);
  if (!info) return null;
  let num = ROMAN[info.degree - 1];
  if (withQuality) {
    if (withQuality === 'minor' || withQuality === 'dim') num = num.toLowerCase();
    if (withQuality === 'dim') num += '°';
  }
  return accPrefix(info.acc) + num;
}

export function chordToRoman(chord, key) {
  const p = parseChord(chord);
  if (!p || !parseKey(key)) return chord;
  const { quality, rest } = splitQuality(p.suffix);
  const head = degreeNumeral(key, p.root, quality);
  if (!head) return chord;
  let out = head + (quality === 'aug' ? 'aug' : '') + rest;
  if (p.bass) {
    const b = degreeNumeral(key, p.bass, null);
    if (!b) return chord;
    out += '/' + b.toUpperCase();
  }
  return (p.pre || '') + out + (p.post || '');
}

function accValue(s) {
  let v = 0;
  for (const c of s || '') v += c === 'b' ? -1 : 1;
  return v;
}

/** Inverse of chordToRoman: realise a numeral as a letter chord in `key`. */
export function romanToChord(roman, key) {
  const k = parseKey(key);
  if (!k) return roman;
  let s = String(roman || '');
  let pre = '', post = '';
  const wrap = s.match(/^([(\[]+)(.*?)([)\]]+)$/);
  if (wrap) { pre = wrap[1]; s = wrap[2]; post = wrap[3]; }
  const m = s.match(/^([b#]{0,2})([IViv]+)(.*)$/);
  if (!m) return roman;
  const degree = CORES[m[2].toUpperCase()];
  if (!degree) return roman;
  let rest = m[3];
  let quality;
  const dm = rest.match(/^(°|dim|ø)/);
  if (dm) { quality = 'dim'; rest = rest.slice(dm[1].length); }
  else quality = m[2] === m[2].toUpperCase() ? 'major' : 'minor';
  if (/^aug/i.test(rest)) { quality = 'aug'; rest = rest.replace(/^aug/i, ''); }
  let bass = null;
  if (rest[0] === '/') {
    const bm = rest.slice(1).match(/^([b#]{0,2})([IViv]+)$/);
    if (bm && CORES[bm[2].toUpperCase()]) {
      bass = { acc: accValue(bm[1]), degree: CORES[bm[2].toUpperCase()] };
      rest = '';
    }
  }
  const pcs = scalePcs(k.pc, k.minor);
  // Spell from the degree's own diatonic tone so the numeral's accidental is
  // honored exactly (bII realises as Bb never A#, #V as F# never Gb).
  const spellings = scaleSpellings(key);
  const spellDegree = (degree, acc) => {
    const base = spellings[pcs[degree - 1]];
    return acc ? alterName(base, acc) : base;
  };
  const root = spellDegree(degree, accValue(m[1]));
  const marker = quality === 'minor' ? 'm' : quality === 'dim' ? 'dim' : quality === 'aug' ? 'aug' : '';
  let out = root + marker + rest;
  if (bass) {
    out += '/' + spellDegree(bass.degree, bass.acc);
  }
  return pre + out + post;
}
