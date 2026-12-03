import test from 'node:test';
import assert from 'node:assert/strict';
import { chordToRoman, romanToChord } from '../web/roman.js';

test('diatonic triads in C and G (skill table)', () => {
  assert.equal(chordToRoman('C', 'C'), 'I');
  assert.equal(chordToRoman('Dm', 'C'), 'ii');
  assert.equal(chordToRoman('Em', 'C'), 'iii');
  assert.equal(chordToRoman('F', 'C'), 'IV');
  assert.equal(chordToRoman('G', 'C'), 'V');
  assert.equal(chordToRoman('Am', 'C'), 'vi');
  assert.equal(chordToRoman('Bdim', 'C'), 'vii°');
  assert.equal(chordToRoman('G', 'G'), 'I');
  assert.equal(chordToRoman('C', 'G'), 'IV');
  assert.equal(chordToRoman('D', 'G'), 'V');
});

test('skill: iii7 vs III7, borrowed iv', () => {
  assert.equal(chordToRoman('Bm7', 'G'), 'iii7');
  assert.equal(chordToRoman('B7', 'G'), 'III7');
  assert.equal(chordToRoman('A7', 'G'), 'II7');
  assert.equal(chordToRoman('E7', 'G'), 'VI7');
  assert.equal(chordToRoman('Cm', 'G'), 'iv');
});

test('extensions append verbatim', () => {
  assert.equal(chordToRoman('Cmaj7', 'C'), 'Imaj7');
  assert.equal(chordToRoman('Dm7', 'C'), 'ii7');
  assert.equal(chordToRoman('G7', 'C'), 'V7');
  assert.equal(chordToRoman('Gsus4', 'C'), 'Vsus4');
  assert.equal(chordToRoman('C6/9', 'C'), 'I6/9');
});

test('slash bass gets its own degree', () => {
  assert.equal(chordToRoman('D/F#', 'G'), 'V/VII');
  assert.equal(chordToRoman('C/E', 'C'), 'I/III');
});

test('chromatic roots use letter spelling (bII, #IV, bVII)', () => {
  assert.equal(chordToRoman('Db', 'C'), 'bII');
  assert.equal(chordToRoman('F#', 'C'), '#IV');
  assert.equal(chordToRoman('Bb', 'C'), 'bVII');
  assert.equal(chordToRoman('Eb', 'C'), 'bIII');
});

test('non-chords and keyless input pass through', () => {
  assert.equal(chordToRoman('N.C.', 'C'), 'N.C.');
  assert.equal(chordToRoman('C', ''), 'C');
  assert.equal(chordToRoman('G', 'C'), 'V');
});

test('skill transposition I-III7-vi-IV across G, C, D', () => {
  const numerals = ['I', 'III7', 'vi', 'IV'];
  assert.deepEqual(numerals.map((n) => romanToChord(n, 'G')), ['G', 'B7', 'Em', 'C']);
  assert.deepEqual(numerals.map((n) => romanToChord(n, 'C')), ['C', 'E7', 'Am', 'F']);
  assert.deepEqual(numerals.map((n) => romanToChord(n, 'D')), ['D', 'F#7', 'Bm', 'G']);
});

test('round trips preserve chords in every key', () => {
  const chords = ['C', 'Dm7', 'Em', 'F', 'G7', 'Am', 'Bdim', 'Cmaj7', 'Gsus4', 'D/F#', 'Bm7', 'Bb'];
  for (const key of ['C', 'G', 'D', 'A', 'E', 'F', 'Bb', 'Eb']) {
    for (const c of chords) {
      const back = romanToChord(chordToRoman(c, key), key);
      assert.equal(back, c, `${c} in ${key} -> ${chordToRoman(c, key)} -> ${back}`);
    }
  }
});

test('minor keys use i-iio-III-iv-v-VI-VII', () => {
  assert.equal(chordToRoman('Am', 'Am'), 'i');
  assert.equal(chordToRoman('Dm', 'Am'), 'iv');
  assert.equal(chordToRoman('E', 'Am'), 'V');
  assert.equal(chordToRoman('G', 'Am'), 'VII');
});
