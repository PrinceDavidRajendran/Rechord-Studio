# ReChord

A **local** chord-sheet app: create sheets, import your existing PDFs, transpose to any
key, and print/export. No accounts, no cloud, no internet needed after install.

## Run it

Double-click **`start.bat`** (or run `python server.py`), then open <http://127.0.0.1:8765>.

Requirements: Python 3.10+ and `pymupdf` (`python -m pip install pymupdf`, only needed
for PDF import — `start.bat` installs it for you). Node.js is only needed to run the tests.

Your three PDFs are already imported into `songs/` and appear in the library.

## Format fidelity (output looks like the source PDFs)

The preview and print use a **PDF look** (switchable to Monospace in the toolbar):

* Same **typeface and point sizes** as the source (title, 12 pt Arial body, 13.8 pt
  baseline pitch, …) — captured per PDF at import and stored in the file's
  `{sheet: {...}}` line, so it survives save/reload.
* **Chords bold black**, positioned by *measuring* the lyric in the real font
  (canvas `measureText`), not by counting characters — required for proportional
  fonts like Arial.
* **Superscript extensions** where the source uses them (`E`⁷, `Bm`⁷, `C#m`⁷).
* **Small-print credits** repeated at the foot of every page, as in the originals.
* **Computed pagination**: every row is an exact multiple of the baseline pitch,
  and the importer reproduces the PDF's blank-line rhythm and measured header
  height — so pages break where the original breaks (`I Thank God` → 2 pages
  with the Bridge on page 2, asserted by an automated test). Body text can never
  slide under the footer; the footer zone is reserved on every page.
* **Clean section layout**: at least one blank row always precedes a section
  heading (the source's own wider rhythm is preserved, never squeezed), and a
  section is never split across pages — if it doesn't fit, the whole block
  (Verse, Chorus, …) moves to the next page. Oversized sections are the only
  exception, and even then the heading stays glued to its first line.
* Print uses the **exact source page size** (`@page`), so Print → PDF is a true
  facsimile. Transposing never moves a chord: anchors are character indices.

## Why it is built this way (the two things you asked about)

### 1. Chord positioning

Your PDFs use **proportional fonts** (Arial/Calibri), so the number of spaces before a
chord is *not* a reliable position — counting characters gives visibly wrong alignment.
The importer therefore reads **every glyph's real x coordinate** (PyMuPDF `rawdict`) and
converts each chord's position into a **character anchor** in the lyric.

Internally a song is *not* stored as space-padded text. It is stored as:

```
He placed my feet on solid ground        <- lyric
  ^D/F#              ^G                  <- chord + character index
```

and saved on disk as **ChordPro** (`songs/*.cho`):

```
[D/F#]He placed my feet on [G]solid ground
```

Because the anchor is a character index, **transposing can never move a chord**, even
when `D` becomes `Ebsus4` and gets four characters wider. Space-padded formats cannot
promise that. The renderer positions chords with `left: <anchor>ch` in a monospace font,
so what you see, print and export all agree. Lines never wrap (wrapping would detach
lyrics from their anchors).

### 2. Transposition correctness

`web/chords.js` transposes **pitch classes**, never strings:

* root and slash-bass are transposed independently (`D/F#` → `Eb/G`);
* the quality/extension is preserved verbatim (`Bm7`, `Dsus`, `A7sus4`, `Cadd9`, `C6/9`);
* spelling comes from the **target key's scale**: `Eb` gives `Ab`, `F#` gives `E#`,
  `C#` gives `B#`, and chromatic chords use the spellings musicians actually write
  (`F` for ♭VII in G, `Bb` for ♭VII in C, `A#` as the third of `F#7` in E);
* anything that is not a chord (`N.C.`, `Verse`, `(repeat)`) is left untouched.

**Proof, not promises** — `npm test` runs 16 tests, including a publisher cross-check:
`My Redeemer Lives.pdf` prints the same song in E, F and G. The test imports the E column,
transposes it, and compares against the publisher's own F and G columns. Every chord
matches; the only differences are where the publisher *simplified* (`E7` printed as `F`),
which the test reports explicitly. The importer also found and fixed three real bugs
during development (`E#` instead of `F`, keys with accidentals not parsing, `C6/9`
mis-read as a slash chord).

## Using it

| Action | How |
|---|---|
| Create a song | **+ New song**, type `[D]lyrics [G]with [A]chords` |
| Import a PDF | **Import PDF…** (multi-key PDFs let you pick a column) |
| Import text | **Import text / ChordPro…** — auto-detects bracket vs two-line text |
| Transpose | **+ / −** (semitones), or pick a key → **Go**. `Alt+↑` / `Alt+↓` also work |
| Roman numerals | **Show: Chords / C + I / I V vi** (transpose card) — key-relative numerals per the chord-number skill (`Bm7`→`iii7` but `B7`→`III7` in G, `D/F#`→`V/VII`). **C + I** stacks numerals above the chords; **I V vi** replaces them with the key-independent chart. Transposing while in numeral view keeps `I V vi` fixed and respells the chords — the chart round-trips exactly, so it doubles as a portable generic standard |
| Back to start | **Original key** |
| Duplicates | **Duplicates** (sidebar footer) scans the library for identical re-imports and same-title edited versions, then merges your pick per group — setlist rows are repointed to the kept file automatically |
| Save | **Save** / `Ctrl+S` → `songs/<Title>.cho` |
| Export | **.cho**, **.txt** (classic chords-above-lyrics), **Print / PDF** |
| Clean layout | **Snap chords to words**, screen zoom slider, **Lyrics only** |
| Text style (Word-like) | Second toolbar row: typeface, **Text A−/A+** (lyrics & chords), **Title A−/A+**, **Spacing −/+**, and **Template** (one-click reset to the standard). Sizes are stored in the song (`{sheet:}`), so they print and persist — the zoom slider only magnifies your screen |
| Correct a chord | **Click any chord or line in the chart** — the cursor jumps to that exact spot in the Source editor (chord names come pre-selected, just retype). Also handy for fixing OCR misreads |
| Projects (setlists) | **+ New project**: add library songs or import PDFs straight into the set, transpose each song independently, drag/↑↓ to reorder, **Save project**. **Print set** produces one unified PDF (setlist cover + each song from a fresh page); **.cho** downloads the combined ChordPro. Row keys transpose only inside the set — **Edit song →** on a keyless file adopts the row key into the editor (Save to keep it) |
| Batch import | File pickers accept **multiple PDFs / text files at once** — each is extracted, saved to the library (name collisions get ` (2)` suffixes), and, in a project, appended to the set in order. Multi-key PDFs still ask which key per file; a progress toast tracks the queue. Re-importing an unchanged song no longer duplicates it — exact matches are skipped with an “already in library” note |

After importing a PDF, skim the preview: glyph positions in Word-made PDFs are slightly
approximate, so a chord may sit one character off. Fix it by moving the bracket in the
editor — the anchor is exactly where you put the `[`.

## Adding your own output format

Exporters are tiny pure functions in `web/model.js` (`toChordPro`, `toPlainText`) that
receive the song model (`title`, `key`, `lines[].text`, `lines[].chords[].at/chord`).
Add your format there and one button in `web/app.js` — positioning and transposition are
already solved, so a custom format is only formatting.

## Files

```
server.py            local HTTP server (127.0.0.1 only), song + project storage, PDF endpoint
ocr_unlimited.py     scanned-PDF detector + client for the local OCR service
start-ocr.bat        starts the Unlimited-OCR-2 service (scanned-PDF fallback)
projects/*.json      your setlists (ordered songs + per-song keys)
pdf_extract.py       PyMuPDF glyph-level PDF extraction
web/chords.js        music theory: parsing, transposition, key-aware spelling
web/model.js         song model, ChordPro + plain-text serialisers, word snapping, duplicate detection
web/pdfimport.js     columns -> lines -> chord/lyric pairing -> character anchors
web/roman.js         key-relative Roman numerals (chord <-> numeral, exact round trips)
web/app.js           UI
songs/*.cho          your library (plain text, version-control friendly)
tests/               16 automated tests incl. the publisher cross-check
```

## Scanned PDFs (OCR fallback)

Text PDFs import instantly via `pdf_extract.py`. When an upload has almost no
text layer (a scan or phone photo — under ~120 characters), `server.py`
forwards the original PDF bytes to the local **Unlimited-OCR-2** service and
uses its positioned lines instead. The OCR output is converted to the same
`{pages[].lines[]}` shape (block bboxes mapped to PDF points, per-character
`xs` interpolated), so chord/lyric pairing, character anchors and the final
`.cho` template file all work unchanged — the UI just notes “scanned PDF —
read with OCR” and asks you to verify chord positions.

Setup (one time): the model (~6.3 GB) and a CUDA GPU are required.

```
cd Unlimited-OCR
uv venv --python 3.10 .venv
uv pip install --python .venv/Scripts/python.exe torch==2.13.0 torchvision pillow transformers==4.52.1 huggingface-hub==0.36.0 tokenizers==0.21.4 addict==2.4.0 einops==0.8.2 easydict==1.13 accelerate
uv pip install --python .venv/Scripts/python.exe --index-url https://download.pytorch.org/whl/cu130 --reinstall torch==2.13.0 torchvision==0.28.0
uv pip install --python .venv/Scripts/python.exe triton-windows pymupdf
.venv/Scripts/hf.exe download baidu/Unlimited-OCR-2 --local-dir models/Unlimited-OCR-2
```

Run alongside ReChord (two terminals):

```
chordsheet\start-ocr.bat    # OCR service on 127.0.0.1:8766
python chordsheet\server.py  # ReChord on 127.0.0.1:8765
```

Text PDFs never touch the OCR service. If the service is not running,
scanned uploads fail with a message telling you to start it (the
attach-original fallback still applies inside projects). First OCR request
loads the model (~17 s on an 8 GB GPU); a 2-page chord sheet takes ~2–3 min
at ~8 tok/s. `tests/scanned-sample.ocr.json` + `tests/scanned-sample.cho`
are a recorded example of scan → OCR lines → ChordPro output.

**Force OCR manually** with the **OCR PDF…** button (song view sidebar, or
**OCR PDFs…** in a project). It sends the file straight to `/api/ocr-pdf`,
skipping text-layer detection — use it when a PDF has a partial or broken
text layer that imports badly, or to deliberately re-run a scan through OCR.
While OCR runs you get a **live 0–100% progress bar** (rendering → model
load → transcribing n/N tokens → aligning positions), driven by real token
counts from the model, for both the button and the automatic fallback.

Two OCR import fixes worth knowing: title detection no longer trusts the
model's noisy `title` labels or equal-size ties — artist-credit lines such
as “Brenton Brown, Paul Baloche” can never outrank the real title — and
title key tags like `HOSANNA (PRAISE IS RISING) [G*]` are recognised, so
transposition starts from the right key.

Every import (text-layer or OCR) is normalised to the template standard:
section headers can never become the title (a title-less continuation page
falls back to the file name), and runaway OCR measurements are clamped
(body 10.5–14.5pt, title 16–26pt, pitch proportional to body, margins
36–108/144pt, bad header heights dropped). If an older import still looks
oversized, open it and press **Template** in the style bar.

## Known limits

* Scanned/image-only PDFs are read via the local Unlimited-OCR-2 service when it is running (`start-ocr.bat`); without it they fail with a message telling you to start it.
* Word-made PDFs carry approximate spacing; expect to nudge an occasional chord.
* Nashville numbers and capo charts are not implemented yet.

## Import robustness (any reasonable format in, one unified sheet out)

* Chord lines may use lowercase (`em a d g`), annotations (`E (repeat x2)`),
  superscript extensions (`Bm⁷`, `A⁽⁴⁾`) and slash chords — all detected; a
  single unknown word still disqualifies a line so lyric text is never eaten.
  Ordinary words (`amen`, `and`, `day`) never parse as chords.
* Inline-gap layouts (SongSelect-style sheets with chords floating in lyric
  gaps) are merged into positioned lines; multi-key sheets still split into
  per-key variants, but single songs never produce phantom "columns".
* Chords printed on the same baseline as lyrics are pulled out as anchors
  (uppercase roots, two-or-more rule); the app tells you which lines this
  happened on so you can verify.
* Section headings recognised include Verse/Chorus/Bridge (incl. numbered
  `CHORUS 1A`), Pre- and Post-Chorus (any spacing), Intro/Outro/Tag/Middle 8/
  Reprise/Hook, `INSTRUMENTAL` and `Label:`-style headers; `(1.)`/`(2.)`
  endings and CCLI/small-print footers are skipped, never sung.
* Key labels understood: `(Key of D)`, `Key - D`, `Key: D`, `original key:`.
  The printed key always wins over the recording's original key.
* **Attach PDFs as-is**: when a PDF can't be read as music (or you just want
  it untouched), attach its original pages into a project. They print inside
  the combined set pixel-faithfully; an optional key labels them on the cover.
  Attached files are stored with the project and cleaned up on delete.
* Key metadata (`Original key: …`) lives invisibly in the file for the
  *Original key* button — it is never printed, and repeated transposing can
  never accumulate visible copies.

## Login, roles and per-user sessions

The local server (`python server.py`) now starts behind a login screen.

* **Roles** — `admin` manages accounts (list/create/delete users, reset any
  password, change roles); `user` gets an isolated library and can only
  change their own password. Every API route except `/api/health`,
  `/api/auth/login` and the static files requires a login; admin routes
  return 403 for non-admins.
* **Isolated sessions** — songs, projects and attachments are namespaced per
  username (Mongo `owner` field, or `songs/<user>/…` folders on disk), so two
  users can own same-named songs/sets without seeing each other.
* **Dummy accounts** (created on first boot; pre-existing library is handed
  to `admin`): `admin / admin123` (admin) · `user / user123` (user).
* **Tests** — `python test_auth.py` (61 API checks: 401s, isolation, resets,
  last-admin guardrails) and `node cdp_auth_test.mjs` (13 headless-Edge
  checks of the login gate, user chip, admin dialog and per-user sets).
* Cloud/Vercel mode keeps the old browser-local storage and skips login.
