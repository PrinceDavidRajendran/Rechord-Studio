import test from 'node:test';
import assert from 'node:assert/strict';
import {
  transposeChord, parseChord, isChord, NOTE_PC, spellPitch, keyDistance,
  scaleSpellings, parseKey, keyPrefersFlats,
} from '../web/chords.js';

const ROOTS = ['C', 'C#', 'Db', 'D', 'D#', 'Eb', 'E', 'F', 'F#', 'Gb', 'G', 'G#', 'Ab', 'A', 'A#', 'Bb', 'B'];

test('every root transposes to the correct pitch for all 12 intervals', () => {
  for (const root of ROOTS) {
    for (let n = -12; n <= 12; n++) {
      for (const pref of ['sharp', 'flat']) {
        const out = transposeChord(root, n, { pref });
        const p = parseChord(out);
        assert.ok(p, `${root} + ${n} -> ${out} did not parse`);
        assert.equal(p.suffix, '', 'plain root keeps empty suffix');
        assert.equal(p.bass, null);
        assert.equal(NOTE_PC[p.root], ((NOTE_PC[root] + n) % 12 + 12) % 12,
          `${root} ${n >= 0 ? '+' : ''}${n} (${pref}) gave ${out}`);
      }
    }
  }
});

test('suffixes are preserved verbatim', () => {
  const cases = {
    Dsus: 'Ebsus', Bm7: 'Cm7', 'F#m11': 'Gm11', Cadd9: 'Dbadd9', 'A7sus4': 'Bb7sus4',
    'C#m7': 'Dm7', 'Gmaj7': 'Abmaj7', 'Bm7b5': 'Cm7b5', D2: 'Eb2', Cdim: 'Dbdim',
    Faug: 'Gbaug', 'E/G#': 'F/A', 'D/F#': 'Eb/G', 'A/C#': 'Bb/D', 'B/D#': 'C/E',
    'C6/9': 'Db6/9', 'G7(b9)': 'Ab7(b9)', 'Em7': 'Fm7',
  };
  for (const [input, expected] of Object.entries(cases)) {
    assert.equal(transposeChord(input, 1, { pref: 'flat' }), expected, input);
  }
});

test('transposing by zero and by octaves changes nothing', () => {
  for (const c of ['D/F#', 'C#m7', 'Bbmaj7', 'Dsus', 'A7sus4', 'G', 'F#m11']) {
    assert.equal(transposeChord(c, 0), c);
    assert.equal(transposeChord(c, 12), c);
    assert.equal(transposeChord(c, -12), c);
  }
});

test('non-chords are never corrupted', () => {
  for (const s of ['N.C.', 'Hello', 'Verse', 'I', '(repeat)', 'x2', '|', 'Thank', 'Does', 'Be']) {
    const out = transposeChord(s, 3);
    if (!isChord(s)) assert.equal(out, s, `${s} should be untouched`);
  }
  assert.equal(isChord('Be'), false);
  assert.equal(isChord('A'), true);
});

test('lowercase roots parse; ordinary words never do', () => {
  assert.equal(parseChord('em').root, 'E');
  assert.equal(parseChord('a/c#').root, 'A');
  assert.equal(parseChord('bb').root, 'Bb');
  assert.equal(parseChord('f#m11').suffix, 'm11');
  assert.equal(transposeChord('em', 2, { pref: 'sharp' }), 'F#m');
  assert.equal(transposeChord('d/f#', 2, { pref: 'sharp' }), 'E/G#');
  for (const w of ['and', 'all', 'be', 'day', 'for', 'can', 'every', 'amen', 'does', 'are', 'an']) {
    assert.equal(isChord(w), false, `${w} is a word, not a chord`);
  }
  assert.equal(isChord('am'), true); // A minor is a real chord
});

test('slash handling: 6/9 is a suffix, not a bass note', () => {
  assert.equal(parseChord('C6/9').bass, null);
  assert.equal(parseChord('C6/9').suffix, '6/9');
  assert.equal(parseChord('D/F#').bass, 'F#');
});

test('key-aware spelling uses the target key scale', () => {
  assert.deepEqual(scaleSpellings('D').filter(Boolean).sort(), ['A', 'B', 'C#', 'D', 'E', 'F#', 'G']);
  assert.equal(spellPitch(5, { key: 'F#' }), 'E#');   // F# major has E#, not F
  assert.equal(spellPitch(0, { key: 'C#' }), 'B#');   // C# major has B#
  assert.equal(spellPitch(8, { key: 'Eb' }), 'Ab');
  assert.equal(spellPitch(8, { key: 'D' }), 'G#');
  assert.equal(spellPitch(3, { key: 'F' }), 'Eb');
  assert.equal(spellPitch(3, { key: 'E' }), 'D#');
  assert.equal(keyPrefersFlats('Eb'), true);
  assert.equal(keyPrefersFlats('D'), false);
  assert.equal(keyPrefersFlats('Gm'), true);
  assert.equal(parseKey('F#m').minor, true);
});

test('minor keys spell through their relative major', () => {
  assert.equal(spellPitch(10, { key: 'Gm' }), 'Bb');
  assert.equal(spellPitch(6, { key: 'F#m' }), 'F#');
});

test('chromatic chords use musician-friendly borrowed spellings', () => {
  assert.equal(spellPitch(10, { key: 'C' }), 'Bb');  // bVII
  assert.equal(spellPitch(3, { key: 'C' }), 'Eb');   // bIII
  assert.equal(spellPitch(8, { key: 'C' }), 'Ab');   // bVI
  assert.equal(spellPitch(6, { key: 'C' }), 'F#');   // #IV
  assert.equal(spellPitch(1, { key: 'C' }), 'C#');
  assert.equal(spellPitch(5, { key: 'G' }), 'F');    // bVII, never E#
  assert.equal(spellPitch(10, { key: 'D' }), 'Bb');  // bVI
  assert.equal(spellPitch(5, { key: 'D' }), 'F');    // bIII
  assert.equal(spellPitch(10, { key: 'E' }), 'A#');  // third of F#7 (V/V)
  assert.equal(spellPitch(6, { key: 'F' }), 'Gb');
});

test('key distance picks the shortest movement', () => {
  assert.equal(keyDistance('D', 'Eb'), 1);
  assert.equal(keyDistance('E', 'D'), -2);
  assert.equal(keyDistance('C', 'B'), -1);
  assert.equal(keyDistance('B', 'C'), 1);
  assert.equal(keyDistance('D', 'D'), 0);
});

test('real song: I Thank God, D -> Eb', () => {
  const map = { D: 'Eb', G: 'Ab', Dsus: 'Ebsus', 'D/F#': 'Eb/G', Bm7: 'Cm7', Em7: 'Fm7', A: 'Bb' };
  for (const [input, expected] of Object.entries(map)) {
    assert.equal(transposeChord(input, 1, { key: 'Eb' }), expected, input);
  }
});

test('real song: Thank You Lord, E -> F', () => {
  const map = { E: 'F', B: 'C', 'F#m': 'Gm', 'C#m': 'Dm', A: 'Bb', 'A/C#': 'Bb/D', 'B/D#': 'C/E' };
  for (const [input, expected] of Object.entries(map)) {
    assert.equal(transposeChord(input, 1, { key: 'F' }), expected, input);
  }
});
