/**
 * POST /api/ocr — transcribe ONE chord-chart page image with Meta Muse Spark.
 *
 * Body (JSON): { image: "<base64 png>", mime: "image/png" }
 * Returns:     { text: "<verbatim transcription>", model: "<model that worked>" }
 *
 * Model chain (first success wins), overridable via OCR_MODELS env:
 *   1. muse-spark-1.3-contributor  (Meta Muse Spark — primary, $0.10/1M in)
 *   2. claude-haiku-5-5           (cheap + excellent verbatim transcription, $0.10/1M in)
 *   3. muse-spark-1.2-contributor (same Muse family, same prompt behaviour, $0.10/1M in)
 *
 * Calls the OpenCode Go OpenAI-compatible gateway directly — no CLI needed.
 * One page per call keeps it inside serverless timeouts; the browser loops
 * pages with a progress bar (same UX as the local async job queue).
 *
 * Env:
 *   OPENCODE_API_KEY  required — your OpenCode Go subscription key
 *   OCR_BASE_URL      optional — override the gateway base URL
 *   OCR_MODELS        optional — comma list, e.g. "muse-spark-1.3-contributor,claude-haiku-5-5"
 *   OCR_TIMEOUT_MS    optional — per-model timeout, default 55000
 */

export const maxDuration = 60;

const BASE_URL = (process.env.OCR_BASE_URL || 'https://opencode.ai/inference/go/openai/v1').replace(/\/+$/, '');
const MODELS = (process.env.OCR_MODELS ||
  'muse-spark-1.3-contributor,claude-haiku-5-5,muse-spark-1.2-contributor')
  .split(',')
  .map((s) => s.trim().replace(/^opencode-go\//, ''))
  .filter(Boolean);
const TIMEOUT_MS = Number(process.env.OCR_TIMEOUT_MS || 55000);

// Same brief as the local CLI prompter: verbatim, layout-preserving spaces,
// no commentary — the client converts spacing back into chord columns.
const PROMPT =
  'Transcribe this chord chart image verbatim, line by line, top to bottom. ' +
  'Output ONLY the transcribed text with original line breaks. ' +
  'No preamble, no intro sentence, no commentary — start directly with the song title. ' +
  'Rules: keep every chord symbol exactly as printed (e.g. D/F#, Bm7, Asus4). ' +
  'Keep chord lines on their own lines above the lyric line they belong to — ' +
  'never merge chords into the lyric text. Keep section labels ' +
  '(Verse 1, Chorus, Bridge, Pre-chorus, etc.), key labels like (Key of D), ' +
  'titles and small footer credits. Do NOT correct spelling. ' +
  'POSITION RULES (important — you supply the layout, we convert spaces to coordinates): ' +
  '1) Preserve leading spaces: an indented/centred line must keep its indent as spaces. ' +
  '2) Preserve horizontal gaps inside chord lines: if two chords are far apart over the lyric, ' +
  'put proportional spaces between them so each chord sits roughly above its lyric word. ' +
  '3) Never strip or collapse multiple spaces. ' +
  '4) Preserve vertical rhythm: keep empty lines where the page shows a gap. ' +
  '5) One visual line = one text line.';

// Mirrors test_musespark_ocr._clean_transcription: the models sometimes
// ignore "output ONLY" and prepend a chatter sentence.
const STRIP_RE =
  /^\s*(transcribing[^.\n]*\.|i didn't find[^.\n]*\.|so i'll gather[^.\n]*\.|here.?s the transcription[^.\n]*:?\s*)/i;
const CHATTER_RE =
  /transcrib|verbatim transcription|here.?s the|here is|preserving every chord|reference material|local copy|attached image|didn'?t find|gather reference/i;

function cleanTranscription(text) {
  text = String(text || '').trim();
  for (let i = 0; i < 2; i++) {
    const next = text.replace(STRIP_RE, '');
    if (next === text) break;
    text = next;
  }
  const lines = text.split('\n');
  while (lines.length && CHATTER_RE.test(lines[0]) && lines[0].trim().length < 200) lines.shift();
  return lines.join('\n').trim();
}

function contentToString(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p === 'string' ? p : p.text || p.refusal || ''))
      .join('');
  }
  return '';
}

async function tryModel(model, image, mime, session) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.OPENCODE_API_KEY}`,
        // Required by the Go gateway for chat requests (routing + caching).
        'x-opencode-session': session,
        // Same opt-in the CLI forwards for image requests.
        'TypeSafe-Danger-Zone-Images': 'true',
      },
      body: JSON.stringify({
        model,
        temperature: 0,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: PROMPT },
              {
                type: 'image_url',
                image_url: { url: `data:${mime};base64,${image}` },
              },
            ],
          },
        ],
      }),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 300);
      throw new Error(`${model}: HTTP ${res.status} ${detail}`);
    }
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    const text = cleanTranscription(contentToString(content));
    if (!text) throw new Error(`${model}: empty transcription`);
    if (/^i (cannot|can't|am unable)|as an ai\b/i.test(text.slice(0, 120))) {
      throw new Error(`${model}: refused (${text.slice(0, 80)}…)`);
    }
    return { text, model };
  } finally {
    clearTimeout(timer);
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'POST {image, mime?} only' });
  }
  if (!process.env.OPENCODE_API_KEY) {
    return res.status(500).json({
      error: 'OPENCODE_API_KEY is not set. Add it in Vercel → Project → Settings → Environment Variables.',
    });
  }
  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
  const image = body.image;
  const mime = body.mime || 'image/png';
  // One stable session per PDF ("conversation") for gateway routing + caching.
  const session = body.session || (await import('node:crypto')).randomUUID();
  if (!image || typeof image !== 'string') {
    return res.status(400).json({ error: 'missing {image} base64' });
  }
  const errors = [];
  for (const model of MODELS) {
    try {
      const out = await tryModel(model, image, mime, session);
      return res.status(200).json({ ...out, engine: `cloud:${out.model}` });
    } catch (err) {
      errors.push(String((err && err.message) || err));
    }
  }
  return res.status(502).json({
    error: `All OCR models failed: ${errors.join(' · ').slice(0, 600)}`,
    tried: MODELS,
  });
}
