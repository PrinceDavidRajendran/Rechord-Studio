// Import the sample PDFs (already extracted to tests/fixtures) into ./songs.
// Usage: node tools/import_samples.mjs
import { readFileSync, writeFileSync, readdirSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { importPdf } from '../web/pdfimport.js';
import { toChordPro } from '../web/model.js';

const fixtures = fileURLToPath(new URL('../tests/fixtures/', import.meta.url));
const songs = fileURLToPath(new URL('../songs/', import.meta.url));
mkdirSync(songs, { recursive: true });

for (const f of readdirSync(fixtures).filter((f) => f.endsWith('.json'))) {
  const name = f.replace('.json', '');
  const { variants } = importPdf(JSON.parse(readFileSync(fixtures + f, 'utf8')), name);
  for (const v of variants) {
    // Multi-key PDFs: keep the first (primary) key only, transposition handles the rest.
    if (variants.length > 1 && v !== variants[0]) continue;
    const path = songs + '/' + v.song.title.replace(/[\\/:*?"<>|]/g, '') + '.cho';
    writeFileSync(path, toChordPro(v.song), 'utf8');
    console.log('wrote', path);
  }
}
