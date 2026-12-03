import test from 'node:test';
import assert from 'node:assert/strict';
import { importPdf, normalizeStyle, TEMPLATE } from '../web/pdfimport.js';

// Mirrors a real Unlimited-OCR-2 read of a continuation page: no title on
// the page, the section header ("Verse 2X") printed biggest, block heights
// inflated (body ~17.8pt), and the "title" sitting deep (y ~ 250pt).
function ocrStyleInflated() {
  const line = (text, y, size, x0 = 72, extra = {}) => ({
    text, y, size, x0, x1: x0 + text.length * size * 0.55, y1: y + size,
    xs: [...text].map((_, i) => x0 + i * size * 0.55),
    font: 'Arial', superscript: false, bold: size > 16, ...extra,
  });
  return {
    pages: [{
      width: 595, height: 842,
      lines: [
        line('(Key of D)', 90, 13),
        line('Intro', 120, 17.78),
        line('D G D G', 150, 17.78, 72, { bold: true }),
        line('Verse 2X', 250, 22.23, 72, { bold: true }),
        line('G', 280, 17.78, 72, { bold: true }),
        line('Blessing and honor', 295, 17.78),
        line('Em7', 320, 17.78, 72, { bold: true }),
        line('Glory and power', 335, 17.78),
      ],
    }],
  };
}

test('OCR import matches template standards (no giant type)', () => {
  const { variants } = importPdf(ocrStyleInflated(), 'scan-page2.pdf');
  assert.equal(variants.length, 1);
  const song = variants[0].song;
  const s = song.style;
  console.log('\nnormalized style:', JSON.stringify(s));
  assert.ok(s.body >= 10.5 && s.body <= 14.5, `body ${s.body} in template range`);
  assert.ok(s.title >= 16 && s.title <= 26, `title ${s.title} in template range`);
  assert.ok(s.pitch >= s.body * 1.02 && s.pitch <= s.body * 1.45,
    `pitch ${s.pitch} proportional to body ${s.body}`);
  assert.ok(s.left >= 36 && s.left <= 108, `left margin ${s.left} sane`);
  assert.ok(s.top >= 36 && s.top <= 144, `top margin ${s.top} sane`);
  assert.ok(s.headerH === null || (s.headerH >= 24 && s.headerH <= 260),
    `headerH ${s.headerH} sane`);
  // A section header must never become the song title.
  assert.ok(!/verse/i.test(song.title), `title is not a section header: ${song.title}`);
});

test('OCR continuation page falls back to the file name', () => {
  const { variants } = importPdf(ocrStyleInflated(), 'Amazing Grace D');
  assert.equal(variants[0].song.title, 'Amazing Grace D');
});

test('normalizeStyle clamps outliers but keeps faithful PDFs', () => {
  const bad = normalizeStyle(
    { font: 'Arial', body: 17.78, title: 22.23, pitch: 22.23, left: 14.9, top: 250.1, headerH: -101.9 },
    { width: 595, height: 842 });
  assert.equal(bad.body, 14.5);
  assert.equal(bad.left, 36);
  assert.equal(bad.top, 144);
  assert.equal(bad.headerH, null);
  assert.ok(bad.pitch <= bad.body * 1.45);

  const good = { font: 'Arial', body: 12.48, title: 22.08, pitch: 14.4, left: 76.8, top: 76.7, headerH: 64.9, page: [595, 842] };
  assert.deepEqual(normalizeStyle({ ...good }, { width: 595, height: 842 }), good);
});

test('template constants are sane point sizes', () => {
  assert.equal(TEMPLATE.font, 'Arial');
  assert.ok(TEMPLATE.body >= 11 && TEMPLATE.body <= 14);
  assert.ok(TEMPLATE.title >= 18 && TEMPLATE.title <= 24);
});
