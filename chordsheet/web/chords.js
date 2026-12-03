/**
 * chords.js — music-theory transposition engine.
 * Pure ES module: runs in the browser and in Node (for tests).
 *
 * Guarantees:
 *  - Pitch is ALWAYS correct (transposition is done on pitch classes, never on strings).
 *  - Chord quality/extensions are preserved verbatim (m7, sus4, add9, dim, maj7, 7b9 ...).
 *  - Slash chords transpose root AND bass independently.
 *  - Spelling is derived from the TARGET KEY's scale, so F# major gives E# (not F),
 *    C# major gives B#, Eb major gives Ab (not G#).
 *  - Anything not recognised as a chord is returned unchanged (never corrupted).
 */

export const SHARP_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
export const FLAT_NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];

const LETTER_PC = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const LETTERS = ['C', 'D', 'E', 'F', 'G', 'A', 'B'];
const MAJOR_STEPS = [0, 2, 4, 5, 7, 9, 11];

export const NOTE_PC = (() => {
  const map = {};
  for (const L of LETTERS) {
    for (let acc = -2; acc <= 2; acc++) {
      const name = L + (acc > 0 ? '#'.repeat(acc) : 'b'.repeat(-acc));
      map[name] = (((LETTER_PC[L] + acc) % 12) + 12) % 12;
    }
  }
  return map;
})();

export const mod12 = (n) => ((n % 12) + 12) % 12;

/** Normalise unicode accidentals and whitespace. */
export function normaliseChordText(s) {
  return String(s)
    .replace(/[♯𝄪]/g, '#')
    .replace(/[♭]/g, 'b')
    .replace(/[𝄫]/g, 'bb')
    .trim();
}

const ROOT_RE = /^([A-Ga-g](?:#{1,2}|b{1,2}|B{1,2})?)(.*)$/;

/**
 * Split a chord into { root, suffix, bass } or return null if it is not a chord.
 * Handles "6/9" style suffixes (slash that is NOT a bass note) correctly.
 */
export function parseChord(input) {
  let s = normaliseChordText(input);
  if (!s) return null;
  if (/^(n\.?c\.?|nc|no chord)$/i.test(s)) return null;

  // Keep wrapping punctuation intact: (D)  [D]  D,
  let pre = '', post = '';
  const wrap = s.match(/^([(\[]+)(.*?)([)\]]*)$/);
  if (wrap) { pre = wrap[1]; s = wrap[2]; post = wrap[3]; }
  const trail = s.match(/^(.*?)([,;:!?]+)$/);
  if (trail) { s = trail[1]; post = trail[2] + post; }

  // Split off bass note only when the part after '/' is a plain note name.
  let body = s, bass = null;
  const slash = s.lastIndexOf('/');
  if (slash > 0) {
    const after = s.slice(slash + 1);
    if (/^[A-Ga-g](?:#{1,2}|b{1,2}|B{1,2})?$/.test(after)) {
      bass = after[0].toUpperCase() + after.slice(1).replace(/B/g, 'b');
      body = s.slice(0, slash);
    }
  }
  const m = body.match(ROOT_RE);
  if (!m) return null;
  // Normalise the root: uppercase letter, lowercase flats (the accidental
  // part can only contain #/b/B by construction, so this is unambiguous).
  const root = m[1][0].toUpperCase() + m[1].slice(1).replace(/B/g, 'b');
  const suffix = m[2];
  // A suffix must look like a chord quality, not a word ("Does"/"amen"
  // are not chords). A letter-led suffix needs a known quality whose
  // remainder is empty or carries numbers/alterations (m7, sus4, 7b9 …).
  if (suffix && !/^[a-z0-9#b+\-()/Δø°]*$/i.test(suffix)) return null;
  if (/^[a-z]/i.test(suffix)) {
    const q = suffix.match(/^(m(?!aj)|maj|min|dim|aug|sus|add|alt|no|omit|dom)/i);
    if (!q || !/(^$|[0-9#b+\-/(])/i.test(suffix.slice(q[0].length))) return null;
  }
  return { root, suffix, bass, pre, post };
}

export function isChord(input) {
  return parseChord(input) !== null;
}

/** Parse a key name like "D", "F#m", "Bb", "Eb major" -> { root, pc, minor }. */
export function parseKey(key) {
  if (!key) return null;
  const m = normaliseChordText(String(key).replace(/\(|\)|key of/gi, '')).trim()
    .match(/^([A-G](?:#|b)?)\s*(m|min|minor|major|maj)?\s*$/i);
  if (!m) return null;
  const root = m[1][0].toUpperCase() + m[1].slice(1);
  const minor = !!m[2] && /^(m|min|minor)$/i.test(m[2]);
  return { root, pc: NOTE_PC[root], minor };
}

const scaleCache = new Map();

/**
 * Scale spellings + scale degrees for a key (major, or minor via relative major).
 * names[pc]   -> diatonic spelling, e.g. F# major gives E# for pc 5.
 * degrees[pc] -> 1..7 for diatonic pitch classes, null otherwise.
 */
export function scaleInfo(key) {
  const k = typeof key === 'string' ? parseKey(key) : key;
  if (!k) return null;
  const cacheKey = k.root + (k.minor ? 'm' : '');
  if (scaleCache.has(cacheKey)) return scaleCache.get(cacheKey);
  const rootPc = k.minor ? mod12(k.pc + 3) : k.pc; // relative major
  const rootLetter = k.minor ? LETTERS[(LETTERS.indexOf(k.root[0]) + 2) % 7] : k.root[0];
  const names = new Array(12).fill(null);
  const degrees = new Array(12).fill(null);
  for (let i = 0; i < 7; i++) {
    const letter = LETTERS[(LETTERS.indexOf(rootLetter) + i) % 7];
    const pc = mod12(rootPc + MAJOR_STEPS[i]);
    const diff = mod12(pc - LETTER_PC[letter]);
    const acc = diff === 0 ? '' : diff === 1 ? '#' : diff === 2 ? '##'
      : diff === 11 ? 'b' : diff === 10 ? 'bb' : '';
    names[pc] = letter + acc;
    degrees[pc] = i + 1;
  }
  const info = { names, degrees, flats: names.some((n) => n && n.includes('b')) };
  scaleCache.set(cacheKey, info);
  return info;
}

export function scaleSpellings(key) {
  const info = scaleInfo(key);
  return info ? info.names : null;
}

/** Default accidental preference for a key: flats if the key signature uses flats. */
export function keyPrefersFlats(key) {
  const info = scaleInfo(key);
  return info ? info.flats : false;
}

/** Raise/lower a spelled note by semitones, e.g. Eb +1 -> E, C# -1 -> C. */
export function alterName(name, delta) {
  const m = name.match(/^([A-G])(#+|b+)?$/);
  if (!m) return name;
  const acc = m[2] ? (m[2][0] === '#' ? m[2].length : -m[2].length) : 0;
  const a = acc + delta;
  return m[1] + (a > 0 ? '#'.repeat(a) : a < 0 ? 'b'.repeat(-a) : '');
}

/**
 * Spell a pitch class.
 * opts: { key: 'Eb' } for key-aware spelling, or { pref: 'sharp'|'flat' }.
 */
export function spellPitch(pc, opts = {}) {
  pc = mod12(pc);
  const info = opts.key ? scaleInfo(opts.key) : null;
  if (info && info.names[pc]) return info.names[pc]; // diatonic: always the key's spelling
  const flats = opts.pref ? opts.pref === 'flat' : (info ? info.flats : false);
  if (info) {
    // Chromatic tone. Both a raised-lower-degree and a lowered-upper-degree
    // spelling are possible; musicians expect the borrowed chords bIII, bVI and
    // bVII (Bb in C, F in G, ...) rather than A# / E#.
    const lower = info.names[mod12(pc - 1)];
    const upper = info.names[mod12(pc + 1)];
    const sharpName = lower ? alterName(lower, 1) : null;
    const flatName = upper ? alterName(upper, -1) : null;
    const flatDegree = upper ? info.degrees[mod12(pc + 1)] : null;
    if (flatName && [3, 6, 7].includes(flatDegree)) return flatName;
    if (sharpName && flatName) return flats ? flatName : sharpName;
    if (sharpName) return sharpName;
    if (flatName) return flatName;
  }
  return (flats ? FLAT_NAMES : SHARP_NAMES)[pc];
}

/**
 * Transpose one chord by N semitones. Unrecognised input is returned unchanged.
 */
export function transposeChord(chord, semitones, opts = {}) {
  const p = parseChord(chord);
  if (!p) return chord;
  if (NOTE_PC[p.root] === undefined) return chord;
  if (!opts.key && !opts.pref) {
    // No key context: keep the accidental style the song already uses.
    opts = { ...opts, pref: /b/.test(p.root) || (p.bass && /b/.test(p.bass)) ? 'flat' : 'sharp' };
  }
  const root = spellPitch(NOTE_PC[p.root] + semitones, opts);
  let bass = '';
  if (p.bass) bass = '/' + spellPitch(NOTE_PC[p.bass] + semitones, opts);
  return p.pre + root + p.suffix + bass + p.post;
}

/** Semitone distance from one key to another, choosing the smallest movement. */
export function keyDistance(fromKey, toKey) {
  const a = parseKey(fromKey), b = parseKey(toKey);
  if (!a || !b) return 0;
  let d = mod12(b.pc - a.pc);
  if (d > 6) d -= 12;
  return d;
}

export const MAJOR_KEYS = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
