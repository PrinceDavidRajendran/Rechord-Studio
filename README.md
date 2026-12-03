# ReChord Studio

Chord-sheet editor + worship setlists, deployed on Vercel with per-user
login, server-side MongoDB storage, pCloud import, and cloud OCR
(Meta Muse Spark via your OpenCode Go key).

## Deploy

See **[DEPLOY.md](DEPLOY.md)** — database, env vars (`MONGODB_URI`,
`OPENCODE_API_KEY`, `PCLOUD_KEY`), first login, limits.

## Layout

- `chordsheet/web/` — static app (served as the site)
- `api/` — serverless functions: `store.py` (storage + auth + users),
  `pcloud.py` (pCloud import, per-user tokens), `pdf.py` (PDF text layer),
  `ocr.js` (page OCR), `health.js`
- `chordsheet/pcloud_mcp.py`, `chordsheet/pcloud_crypto.py` — shared by `api/pcloud.py`
- `requirements.txt` — Python deps for the functions
- `vercel.json` — output dir, timeouts, `/api/*` rewrites

Local-dev files, tests, mockups and personal imports live only on disk
(see `.gitignore`) — they are not part of this repo.
