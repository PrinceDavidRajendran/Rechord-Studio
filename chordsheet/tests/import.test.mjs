import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { importPdf } from '../web/pdfimport.js';
import { transposeSong, transposeToKey, toPlainText, toChordPro, fromChordPro, fromPlainText, paginate, newSong, lyric, section, detectKeyLabel, isKeyLabelLine } from '../web/model.js';
import { keyDistance } from '../web/chords.js';

const dir = fileURLToPath(new URL('./fixtures/', import.meta.url));
const load = (name) => JSON.parse(readFileSync(dir + name + '.json', 'utf8'));
const chordSeq = (song) => song.lines.flatMap((l) => (l.chords || []).map((c) => c.chord));

for (const name of readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => f.replace('.json', ''))) {
  test(`PDF import: ${name}`, () => {
    const { variants } = importPdf(load(name), name);
    assert.ok(variants.length >= 1, 'at least one variant');
    const song = variants[0].song;
    console.log(`\n--- ${name} :: ${variants.length} column(s) ---`);
    console.log(toPlainText(song).split('\n').slice(0, 26).join('\n'));
    assert.ok(song.title.length > 0);
    assert.ok(chordSeq(song).length > 0, 'chords were detected');
    // ChordPro round trip must be lossless.
    const round = fromChordPro(toChordPro(song));
    assert.deepEqual(chordSeq(round), chordSeq(song));
    assert.deepEqual(round.lines.map((l) => l.text), song.lines.map((l) => l.text));
    assert.deepEqual(
      round.lines.map((l) => (l.chords || []).map((c) => c.at)),
      song.lines.map((l) => (l.chords || []).map((c) => c.at)),
    );
  });
}

test('PUBLISHER CROSS-CHECK: My Redeemer Lives E column transposed == printed F and G columns', () => {
  const { variants } = importPdf(load('My Redeemer Lives'), 'My Redeemer Lives');
  assert.equal(variants.length, 3, 'three key columns detected');
  const [E, F, G] = variants.map((v) => v.song);
  assert.equal(E.key, 'E');
  assert.equal(F.key, 'F');
  assert.equal(G.key, 'G');
  const seqE = chordSeq(E), seqF = chordSeq(F), seqG = chordSeq(G);
  console.log('\nE:', seqE.join(' '));
  console.log('F:', seqF.join(' '));
  console.log('G:', seqG.join(' '));
  const toF = chordSeq(transposeSong(E, 1, { key: 'F' }));
  const toG = chordSeq(transposeSong(E, 3, { key: 'G' }));
  assert.equal(toF.length, seqF.length, 'same chord count as printed F column');
  assert.equal(toG.length, seqG.length, 'same chord count as printed G column');
  // The publisher sometimes SIMPLIFIES (E7 -> F, C#m7 -> Dm). We keep the full
  // chord, which is more faithful, so exact equality is required unless the
  // printed chord is a strict prefix (a simplification) of ours.
  const simplified = [];
  for (const [target, mine, printed] of [['F', toF, seqF], ['G', toG, seqG]]) {
    for (let i = 0; i < printed.length; i++) {
      assert.ok(
        mine[i] === printed[i] || mine[i].startsWith(printed[i]),
        `E->${target} chord #${i}: ${seqE[i]} became ${mine[i]}, publisher printed ${printed[i]}`,
      );
      if (mine[i] !== printed[i]) simplified.push(`E->${target}: ${seqE[i]} -> ${mine[i]} (printed ${printed[i]})`);
    }
  }
  console.log('\nPublisher simplifications (we keep the fuller chord):\n' + simplified.join('\n'));
});

test('pagination matches the source PDFs', () => {
  const counts = { 'I Thank God': 2, 'Thank You Lord': 1, 'My Redeemer Lives': 1 };
  for (const [name, expected] of Object.entries(counts)) {
    const { variants } = importPdf(load(name), name);
    const { pages } = paginate(variants[0].song);
    assert.equal(pages.length, expected, `${name}: expected ${expected} pages`);
  }
  // I Thank God: the Bridge must start on page 2, exactly like the original.
  const itg = importPdf(load('I Thank God'), 'I Thank God').variants[0].song;
  const { pages } = paginate(itg);
  assert.ok(!pages[0].some((l) => l.kind === 'section' && /bridge/i.test(l.text)), 'no Bridge on page 1');
  assert.ok(pages[1].some((l) => l.kind === 'section' && /bridge/i.test(l.text)), 'Bridge on page 2');
});

test('sections breathe and stay together', () => {
  for (const name of ['I Thank God', 'Thank You Lord', 'My Redeemer Lives']) {
    const song = importPdf(load(name), name).variants[0].song;
    const { pages } = paginate(song);
    pages.forEach((lines, pi) => {
      lines.forEach((l, i) => {
        if (l.kind !== 'section' || i === 0) return;
        assert.equal(lines[i - 1].kind, 'blank', `${name} p${pi + 1}: gap before "${l.text}"`);
      });
      if (pi > 0) {
        const first = lines.find((l) => l.kind !== 'blank');
        assert.ok(first && first.kind === 'section', `${name} p${pi + 1}: starts cleanly with a section`);
      }
    });
  }
});

test('overflowing section moves whole to the next page', () => {
  const song = newSong('Synthetic', 'C');
  song.lines = [section('Verse 1:')];
  for (let i = 0; i < 22; i++) song.lines.push(lyric(`line ${i} words here`, [{ at: 0, chord: 'C' }]));
  song.lines.push(section('Verse 2:'));
  song.lines.push(lyric('next page words', [{ at: 0, chord: 'G' }]));
  song.lines.push(lyric('more words', [{ at: 0, chord: 'D' }]));
  const { pages } = paginate(song);
  assert.equal(pages.length, 2);
  assert.ok(!pages[0].some((l) => l.text === 'Verse 2:'), 'Verse 2 not stranded on page 1');
  assert.equal(pages[1][0].kind, 'section', 'page 2 starts with the section');
  assert.equal(pages[1][0].text, 'Verse 2:');
});

test('original-key metadata never becomes visible lines', () => {
  const text = '{title: T}\n{key: E}\n{comment: Original key: D}\n\nVerse 1:\n[E]Hello\n';
  const song = fromChordPro(text);
  assert.equal(song.originalKey, 'D');
  assert.ok(!song.lines.some((l) => /original key/i.test(l.text || '')), 'no visible line');
  const out = toChordPro(song);
  assert.equal((out.match(/original key/gi) || []).length, 1, 'exactly one metadata directive');
  const again = fromChordPro(out);
  assert.deepEqual(again.lines.map((l) => l.text), song.lines.map((l) => l.text));
  assert.equal(again.originalKey, 'D');
  // Legacy files carrying the pollutant as a bare line are cleaned on load.
  const legacy = fromChordPro('{title: T}\n{key: E}\nOriginal key: C#\n[E]x\n');
  assert.equal(legacy.originalKey, 'C#');
  assert.ok(!legacy.lines.some((l) => /original key/i.test(l.text || '')));
  // Repeated transpose+save cycles never accumulate.
  let s = song;
  for (const k of ['F', 'G', 'A', 'Bb']) {
    s = transposeSong(s, keyDistance(s.key, k), { key: k });
    s.key = k;
    s = fromChordPro(toChordPro(s));
  }
  assert.equal((toChordPro(s).match(/original key/gi) || []).length, 1);
  assert.ok(!s.lines.some((l) => /original key/i.test(l.text || '')));
});

test('mixed baselines and lowercase chord lines import cleanly', () => {
  // Craft a minimal positioned-PDF: chords sharing a lyric baseline,
  // a lowercase chord line, and an annotated chord line.
  const mk = (text, y, size = 12, x0 = 72) => ({
    text, y, size, x0, x1: x0 + text.length * 7, y1: y + size,
    xs: [...text].map((_, i) => x0 + i * 7),
    font: 'Arial-BoldMT', bold: true, superscript: false,
  });
  const extracted = { pages: [{ width: 595, height: 842, lines: [
    mk('Weird Song', 72, 22),
    mk('(Key of C)', 100),
    mk('Verse 1:', 120),
    mk('E I come before You B today', 134),
    mk('em a d g', 162),
    mk('hello world', 176),
    mk('D (repeat x2)', 204),
    mk('final line', 218),
  ] }] };
  const { variants } = importPdf(extracted, 'Weird Song');
  assert.equal(variants.length, 1);
  const song = variants[0].song;
  const seq = song.lines.flatMap((l) => (l.chords || []).map((c) => c.chord));
  assert.ok(seq.includes('E') && seq.includes('B'), `inline chords found: ${seq}`);
  assert.ok(seq.includes('em') || seq.includes('Em'), `lowercase line found: ${seq}`);
  assert.ok(seq.includes('D'), 'annotated chord found');
  assert.ok(!seq.some((c) => /repeat|x2/i.test(c)), 'annotations are not chords');
  const texts = song.lines.map((l) => l.text);
  assert.ok(texts.includes('I come before You today'), 'inline lyric rebuilt');
  assert.ok(!texts.some((t) => /\bE\b.*\bB\b/.test(t) && /come/.test(t) && /E I come/.test(t)), 'no raw inline text left');
  assert.ok(variants[0].warnings.length >= 1, 'user is told about the inline rescue');
});

test('transposeToKey resolves a project entry to its display key', () => {
  const song = importPdf(load('Thank You Lord'), 'Thank You Lord').variants[0].song;
  assert.equal(song.key, 'E');
  const g = transposeToKey(song, 'G');
  assert.equal(g.key, 'G');
  assert.equal(g.originalKey, 'E');
  const seq = g.lines.flatMap((l) => (l.chords || []).map((c) => c.chord));
  assert.deepEqual(seq.slice(0, 4), ['G', 'D', 'Am', 'Em']);
  // Same key is a no-op returning the identical song.
  assert.equal(transposeToKey(song, 'E'), song);
  assert.equal(transposeToKey(song, null), song);
});

test('key labels in any wording resolve to the printed key', () => {
  assert.equal(detectKeyLabel('(Key of Eb)'), 'Eb');
  assert.equal(detectKeyLabel('Key - D | Tempo - 52 | Time - 6/8'), 'D');
  assert.equal(detectKeyLabel('Key: G'), 'G');
  assert.equal(detectKeyLabel('original key: B'), 'B');
  // The printed key wins over the recording's original key.
  assert.equal(detectKeyLabel('(based on the recording | original key: B)\nKey - D'), 'D');
  assert.equal(detectKeyLabel('keyboard player'), '');
  assert.equal(detectKeyLabel('give me the key of David'), '');
  assert.ok(isKeyLabelLine('(Key of E)'));
  assert.ok(isKeyLabelLine('Original key: C#'));
  assert.ok(!isKeyLabelLine('Thank You Lord'));
  assert.ok(!isKeyLabelLine('Key of David'));
});

test('PDF import: Gratitude (inline-chord layout, single variant)', () => {
  const { variants } = importPdf(load('Gratitude'), 'gratitude-chords-D');
  assert.equal(variants.length, 1, 'no phantom key columns');
  const song = variants[0].song;
  assert.equal(song.key, 'D');
  assert.ok(song.title.toLowerCase().includes('gratitude'));
  const seq = chordSeq(song);
  for (const c of ['Bm7', 'D', 'A(4)', 'G2']) assert.ok(seq.includes(c), `found ${c}`);
  assert.ok(!song.lines.some((l) => /ccli|worldwide|for use solely|note:/i.test(l.text || '')), 'no small print');
  assert.ok(!song.lines.some((l) => /^\(based on/i.test(l.text || '')), 'no recording header');
  assert.ok(!song.lines.some((l) => /^\(\d+\.\)$/.test((l.text || '').trim())), 'no ending marks');
});

test('plain text round trip keeps anchors', () => {
  const song = importPdf(load('Thank You Lord'), 'Thank You Lord').variants[0].song;
  const again = fromPlainText(toPlainText(song));
  assert.deepEqual(chordSeq(again), chordSeq(song));
  assert.deepEqual(
    again.lines.filter((l) => l.chords.length).map((l) => l.chords.map((c) => c.at)),
    song.lines.filter((l) => l.chords.length).map((l) => l.chords.map((c) => c.at)),
  );
});
