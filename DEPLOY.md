# ReChord on Vercel (MongoDB storage + login + cloud OCR via Meta Muse Spark)

Same app, two homes. Local dev (`python server.py`) is untouched.
Deploy the repo to Vercel and the site runs serverless with **per-user
login and server-side storage** — the same accounts, roles and isolation
as the local server.

| Piece | Local | Vercel |
|---|---|---|
| Web UI | `chordsheet/web/` via `server.py` | static output (`outputDirectory`) |
| Login / users | `server.py` + `auth_store.py` | `api/store.py` (same scheme, lazy-seeds) |
| Songs / projects / attachments | MongoDB or `./songs`, `./projects`, `./attachments` | deployment MongoDB (required for login mode) |
| pCloud import | `server.py` + `pcloud_mcp.py` (token in `.pcloud.json`) | `api/pcloud.py` (tokens per-user in Mongo) |
| PDF text layer | `server.py` + PyMuPDF | `api/pdf.py` (PyMuPDF on serverless) |
| Scanned-PDF OCR | `ocr_service_musespark.py` + opencode CLI | `api/ocr.js` → OpenCode Go gateway, page-by-page from the browser |

Without `MONGO_URL`/`MONGODB_URI` the deployment falls back to the old
behaviour: no login, songs/projects in browser `localStorage`, attachments
in IndexedDB (per-browser library). With MongoDB set, you get the login
screen and each user gets an isolated server-side library.

## 1. Create the database (Vercel MongoDB)

1. Vercel dashboard → your project → **Storage** → **Create Database** → MongoDB.
2. Connect it to the project. Vercel adds `MONGODB_URI` to the project env
   vars automatically (`api/store.py` reads `MONGO_URL` first, then
   `MONGODB_URI`; optional `RECHORD_DB`, default `RECHORD_DB`).
3. No collections to create — indexes and the dummy accounts are created
   on first request.

## 2. Environment variables (Vercel → Project → Settings → Environment Variables)

| Var | Required | What |
|---|---|---|
| `MONGODB_URI` | **yes** (or `MONGO_URL`) | Added automatically by the Vercel MongoDB integration. Without it the app runs login-free on browser storage. |
| `RECHORD_DB` | no | Database name. Default `RECHORD_DB`. |
| `OPENCODE_API_KEY` | **yes, for scan OCR** | Your OpenCode Go subscription key (OpenCode Console → subscribe to Go → copy API key). Paste the value; never commit it. |
| `PCLOUD_KEY` | **yes, for pCloud** | Base64 of 32 random bytes — encrypts stored pCloud OAuth tokens (AES-256-GCM). Without it tokens sit in plaintext. Generate: `python -c "import secrets,base64; print(base64.b64encode(secrets.token_bytes(32)).decode())"` |
| `OCR_BASE_URL` | no | Gateway base URL. Default `https://opencode.ai/inference/go/openai/v1`. Override only if told to. |
| `OCR_MODELS` | no | Fallback chain, first success wins. Default:<br>`muse-spark-1.3-contributor,claude-haiku-5-5,muse-spark-1.2-contributor` |
| `OCR_TIMEOUT_MS` | no | Per-model timeout. Default `55000` (fits the 60 s Hobby cap). Raise with `maxDuration` on Pro. |
| `RECHORD_SESSION_DAYS` | no | Login session lifetime. Default `7`. |

Redeploy after changing env vars. Root `requirements.txt` (`pymupdf`,
`pymongo`) is installed automatically for the Python functions.

## 3. Deploy

```bash
npm i -g vercel
vercel            # link + preview
vercel --prod     # production
```

Or: Vercel dashboard → Add New → Project → import the repo. No build command,
no framework preset. `vercel.json` already sets `outputDirectory:
chordsheet/web`, the function timeouts and all `/api/*` rewrites (storage,
`auth/*`, `admin/*`, OCR, PDF).

## 4. First login (MongoDB mode)

1. Open the deployed URL (add `?cloud=1` to force cloud mode anywhere, `?local=1` to force local paths).
2. The login screen appears (same as local). First request seeds the dummy accounts:
   `admin / admin123` (admin) · `user / user123` (user).
3. **Sign in as `admin` immediately and change both passwords**
   (header → **Password**; reset `user` via **Users**). Anyone who opens the
   URL before you do could otherwise claim the seeded admin.
4. Create real users via **Users** → Add user. Each user gets an isolated
   library and projects; admins can reset passwords / delete users there.

In guest mode (no MongoDB) there is no login — each browser keeps its own
library. Export `.cho`/`.txt` or Print-to-PDF for anything that must last.

## 4b. pCloud token encryption

pCloud access tokens grant full access to a user's cloud files, so they are sealed with AES-256-GCM (`PCLOUD_KEY`) before touching disk or MongoDB. Notes:

- Generate one key and use the **same value everywhere** (local env + Vercel). Different keys per environment just mean users reconnect pCloud once per environment — supported, but one key is simpler.
- Legacy plaintext tokens keep working and are re-saved encrypted on next use (connect/refresh). No migration step.
- **Lose the key → users reconnect.** Stored blobs become unreadable; the app treats them as disconnected and the user goes through Connect again. Nothing else breaks.
- Never commit the key. Locally, set it in your shell (`setx PCLOUD_KEY "…"` on Windows) or prefix the server start (`PCLOUD_KEY=… python server.py`).

## 5. Try it (including pCloud)

1. pCloud: open the **pCloud** tile → **Connect pCloud** opens the approval page in a new tab; approve, and the tab confirms the connection. Each hosted user connects their *own* pCloud account (tokens are stored per-user in MongoDB). Search works the same as locally: type a title, pick a file, import.
   - The OAuth callback is `https://<your-app>.vercel.app/api/pcloud/callback` (derived automatically). If you rename/redeploy to a new URL, the next Connect re-registers cleanly.
   - No database (guest mode) → the pCloud tile explains that hosted pCloud needs `MONGO_URL`/`MONGODB_URI`.
2. Import PDF → text PDFs parse via `/api/pdf`; scans auto-fall back to page-by-page cloud OCR with the same progress bar.
2. OCR PDF… → forced cloud OCR. The toast shows which stage each page is at.
3. Edit mode (drag chords, rename, transpose) is identical — it all runs client-side.

### The model chain (defaults, all on your Go subscription)

1. **`muse-spark-1.3-contributor`** — Meta Muse Spark, primary ($0.10/1M input). This is the model your OpenCode key unlocks.
2. **`claude-haiku-5-5`** — cheap + superb at verbatim transcription ($0.10/1M). Different model family, so it survives a Muse-side outage.
3. **`muse-spark-1.2-contributor`** — same Muse family/prompt behaviour ($0.10/1M), covers a 1.3-only incident.

Prices/specs verified against the live gateway catalog
(`GET /models` on the base URL). Set `OCR_MODELS` to reorder, e.g.
`OCR_MODELS=muse-spark-1.3-contributor,glm-5.3-flash,qwen3.8-flash`.

## 6. Know the limits

- **Hobby plan: 60 s per call.** One `/api/ocr` call = one page ≈ 15–50 s typically. Dense multi-page scans fit; if a page times out, retry (or move to Pro and raise `maxDuration` + `OCR_TIMEOUT_MS` together).
- **Muse Spark contributor models are restricted models.** In the OpenCode Console → Settings → Privacy, enable **“Allow paid endpoints that train on request data”**, or 1.3/1.2 calls fail and you’ll silently land on Haiku (check the “read with OCR” engine note). This is the #1 thing to check if Muse never seems to answer.
- **Guest mode storage is per-browser** (localStorage songs/projects, IndexedDB attachments). With MongoDB set, storage is per-user on the server and survives restarts everywhere.
- PDF.js loads from cdnjs at runtime (cloud mode only). Local offline use is unaffected.

## 7. Local dev (unchanged)

```bash
cd chordsheet
python server.py                 # http://127.0.0.1:8765
start-ocr.bat                    # Muse-Spark OCR service (needs opencode login)
```

`OCR_MODELS` is honoured by the local CLI path too
(`chordsheet/test_musespark_ocr.py`), same order, same defaults.

Login/roles/isolation are covered by `python test_auth.py` (local server,
61 checks) and `python test_store_vercel.py` (the Vercel function over real
HTTP against a throwaway Mongo db, 29 checks), plus `node cdp_auth_test.mjs`
(headless-Edge UI checks).
