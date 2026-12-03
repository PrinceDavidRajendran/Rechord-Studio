import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normTitle, songFingerprint, lineSimilarity, findDuplicates,
} from '../web/model.js';

const A = `{title: Foo}\n{key: D}\n\nVerse 1:\n[D]la [G]la\n`;
const A_STYLE2 = `{title: Foo}\n{key: D}\n{sheet: {"left": 70}}\n\nVerse 1:\n[D]la [G]la\n`;
const A_EDIT = `{title: Foo}\n{key: D}\n\nVerse 1:\n[D]la [G]la\n\nChorus:\n[G]lo\n`;

test('titles normalize away copy suffixes', () => {
  assert.equal(normTitle('All Heaven Declare (2)'), 'all heaven declare');
  assert.equal(normTitle('Intro'), 'intro');
});

test('fingerprints ignore style metadata', () => {
  assert.equal(songFingerprint(A), songFingerprint(A_STYLE2));
});

test('exact re-imports group across different names', () => {
  const groups = findDuplicates([
    { name: 'Foo', title: 'Foo', text: A },
    { name: 'Foo (2)', title: 'Foo', text: A_STYLE2 },
    { name: 'Bar', title: 'Bar', text: A_EDIT },
  ]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].kind, 'exact');
  assert.deepEqual(groups[0].members.map((m) => m.name).sort(), ['Foo', 'Foo (2)']);
});

test('edited versions group as similar under one title', () => {
  const groups = findDuplicates([
    { name: 'Foo', title: 'Foo', text: A },
    { name: 'Foo (2)', title: 'Foo (2)', text: A_EDIT },
  ]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].kind, 'similar');
});

test('different songs never group', () => {
  const groups = findDuplicates([
    { name: 'Foo', title: 'Foo', text: A },
    { name: 'Baz', title: 'Baz', text: '{title: Baz}\n{key: E}\n\n[E]completely [A]different\n' },
    { name: 'Untitled', title: 'Untitled', text: '{title: Untitled}\n\n[Verse]\n[Am]other [G]thing\n' },
  ]);
  assert.equal(groups.length, 0);
});

test('line similarity is 1 for identical, low for unrelated', () => {
  assert.equal(lineSimilarity(['a', 'b'], ['a', 'b']), 1);
  assert.ok(lineSimilarity(['[D]la', 'Verse 1:'], ['[E]other', 'Chorus:']) < 0.6);
});
