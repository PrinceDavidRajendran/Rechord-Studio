/**
 * cloud-store.js — Vercel-mode storage: the Python server has no disk on
 * serverless, and this app is session-scoped by design, so in cloud mode
 * songs/projects live in localStorage and attached PDFs in IndexedDB.
 * Exposes window.RechordCloud = { isCloud, handles, fetch, paintAttachImg }.
 * app.js delegates its storage REST calls here; PDF text + OCR still go to
 * the /api serverless functions.
 */
(function () {
  'use strict';

  function isCloud() {
    try {
      const q = new URLSearchParams(location.search);
      if (q.has('cloud')) return q.get('cloud') !== '0';
      if (q.has('local')) return false;
      const h = location.hostname;
      return !(h === '' || h === 'localhost' || h === '127.0.0.1' || h === '[::1]');
    } catch (e) {
      return false;
    }
  }

  const LS_SONGS = 'rechord.cloud.songs';
  const LS_PROJECTS = 'rechord.cloud.projects';

  function readLS(key) {
    try {
      return JSON.parse(localStorage.getItem(key) || '{}');
    } catch (e) {
      return {};
    }
  }
  function writeLS(key, obj) {
    try {
      localStorage.setItem(key, JSON.stringify(obj));
    } catch (e) {
      /* quota: keep memory-only */
    }
  }
  function safeName(name) {
    return String(name || '')
      .replace(/[^A-Za-z0-9 _\-'.()&]/g, '')
      .trim()
      .replace(/^\.+/, '')
      .slice(0, 120) || 'Untitled';
  }
  function parseTitleCho(text) {
    const m = /{title:\s*(.*?)}/i.exec(text || '');
    return (m && m[1].trim()) || '';
  }
  function parseKeyCho(text) {
    const m = /{key:\s*(.*?)}/i.exec(text || '');
    return (m && m[1].trim()) || '';
  }
  function jsonResponse(obj, status = 200) {
    return new Response(JSON.stringify(obj), {
      status,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });
  }
  function textResponse(text, status = 200) {
    return new Response(text, {
      status,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }

  /* ------------------------- attachments (IndexedDB) ------------------------- */
  const IDB_NAME = 'rechord-cloud';
  function idb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore('attach');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  async function idbPut(key, value) {
    const db = await idb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('attach', 'readwrite');
      tx.objectStore('attach').put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
  async function idbGet(key) {
    const db = await idb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('attach', 'readonly');
      const rq = tx.objectStore('attach').get(key);
      rq.onsuccess = () => resolve(rq.result);
      rq.onerror = () => reject(rq.error);
    });
  }
  async function idbDelPrefix(prefix) {
    const db = await idb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('attach', 'readwrite');
      const store = tx.objectStore('attach');
      const rq = store.openCursor();
      rq.onsuccess = () => {
        const cur = rq.result;
        if (!cur) return;
        if (String(cur.key).startsWith(prefix)) store.delete(cur.key);
        cur.continue();
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  function randomId() {
    const b = new Uint8Array(6);
    crypto.getRandomValues(b);
    return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  }

  async function attachPdfInfo(bytes) {
    const ocr = window.RechordCloudOCR;
    const { getDocument } = await ocr.ensurePdfJs();
    const pdf = await getDocument({ data: new Uint8Array(bytes) }).promise;
    const page = await pdf.getPage(1);
    const vp = page.getViewport({ scale: 1 });
    const info = { pages: pdf.numPages, width: vp.width, height: vp.height };
    page.cleanup();
    try {
      await pdf.destroy();
    } catch (e) {
      /* ignore */
    }
    return info;
  }

  /** Render an attached PDF page into an <img> (project preview, cloud mode). */
  async function paintAttachImg(img, project, file, pageIdx) {
    // Remote-first: a deployment with MongoDB renders the page server-side.
    const url = `/api/attach/${encodeURIComponent(project)}/${encodeURIComponent(file)}?page=${pageIdx}`;
    try {
      const res = await fetch(url, { method: 'GET' });
      const ct = res.headers.get('content-type') || '';
      if (res.ok && /image\/png/.test(ct)) {
        img.src = url;
        return;
      }
    } catch (e) {
      /* no remote store — render from browser IndexedDB below */
    }
    const bytes = await idbGet(`pdf:${project}/${file}`).catch(() => null);
    if (!bytes) return;
    const ocr = window.RechordCloudOCR;
    const { getDocument } = await ocr.ensurePdfJs();
    const pdf = await getDocument({ data: new Uint8Array(bytes) }).promise;
    if (pageIdx >= pdf.numPages) return;
    const page = await pdf.getPage(pageIdx + 1);
    const vp = page.getViewport({ scale: 150 / 72 });
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(vp.width);
    canvas.height = Math.floor(vp.height);
    await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
    img.src = canvas.toDataURL('image/png');
    canvas.width = canvas.height = 0;
    page.cleanup();
    try {
      await pdf.destroy();
    } catch (e) {
      /* ignore */
    }
  }

  /* ------------------------------ REST shim ------------------------------ */
  const STORAGE_PATHS = [
    '/api/songs',
    '/api/song/',
    '/api/projects',
    '/api/project/',
  ];

  function handles(path) {
    if (!isCloud()) return false;
    const p = String(path || '').split('?')[0];
    if (p === '/api/attach') return true;
    return STORAGE_PATHS.some((s) => p === s || p.startsWith(s));
  }

  async function readBody(options) {
    const body = options && options.body;
    if (!body) return new Uint8Array();
    if (body instanceof ArrayBuffer) return new Uint8Array(body);
    if (body instanceof Blob || body instanceof File) {
      return new Uint8Array(await body.arrayBuffer());
    }
    if (typeof body === 'string') return new TextEncoder().encode(body);
    return new Uint8Array();
  }

  async function cloudFetch(path, options) {
    const method = ((options && options.method) || 'GET').toUpperCase();
    const [rawPath, query] = String(path).split('?');
    const qs = new URLSearchParams(query || '');

    // Remote-first: when the deployment serves real storage endpoints
    // (Vercel + MONGO_URL, or the local server under ?cloud=1), their
    // answers are authoritative — including 401s (login mode). A 501
    // "storage not configured" means the deployment has no database, so
    // the browser-local shim below is the library (guest cloud mode).
    // Anything else — network error, or the HTML 404 of a deployment
    // without them — also falls through to the shim.
    try {
      const res = await fetch(path, options);
      const ct = res.headers.get('content-type') || '';
      if (res.status === 501) {
        let unconfigured = false;
        try {
          unconfigured = /storage not configured/i.test(
            (await res.clone().json()).error || '');
        } catch (e) { /* ignore */ }
        if (!unconfigured) return res;
      } else if (/application\/json/.test(ct)) return res;
      else if (/^text\/plain/.test(ct) && rawPath.startsWith('/api/song/') &&
          (res.ok || res.status === 404)) return res;
    } catch (e) {
      /* offline deployment — use the shim */
    }

    if (rawPath === '/api/songs') {
      const songs = readLS(LS_SONGS);
      return jsonResponse({
        songs: Object.keys(songs)
          .sort()
          .map((name) => ({
            name,
            title: parseTitleCho(songs[name]) || name,
            key: parseKeyCho(songs[name]),
          })),
      });
    }
    if (rawPath.startsWith('/api/song/')) {
      const name = safeName(decodeURIComponent(rawPath.slice('/api/song/'.length)));
      const songs = readLS(LS_SONGS);
      if (method === 'PUT') {
        const bytes = await readBody(options);
        songs[name] = new TextDecoder().decode(bytes);
        writeLS(LS_SONGS, songs);
        return jsonResponse({ ok: true, name });
      }
      if (method === 'DELETE') {
        delete songs[name];
        writeLS(LS_SONGS, songs);
        return jsonResponse({ ok: true });
      }
      if (!(name in songs)) return jsonResponse({ error: 'not found' }, 404);
      return textResponse(songs[name]);
    }
    if (rawPath === '/api/projects') {
      const projects = readLS(LS_PROJECTS);
      return jsonResponse({
        projects: Object.keys(projects)
          .sort()
          .map((name) => {
            let entries = [];
            try {
              entries = JSON.parse(projects[name]).entries || [];
            } catch (e) {
              /* ignore */
            }
            let title = name;
            try {
              title = JSON.parse(projects[name]).title || name;
            } catch (e) {
              /* ignore */
            }
            return { name, title, count: entries.length };
          }),
      });
    }
    if (rawPath.startsWith('/api/project/')) {
      const name = safeName(decodeURIComponent(rawPath.slice('/api/project/'.length)));
      const projects = readLS(LS_PROJECTS);
      if (method === 'PUT') {
        const bytes = await readBody(options);
        let parsed;
        try {
          parsed = JSON.parse(new TextDecoder().decode(bytes));
        } catch (e) {
          return jsonResponse({ error: 'invalid project JSON' }, 400);
        }
        if (!parsed || !Array.isArray(parsed.entries)) {
          return jsonResponse({ error: 'entries must be a list' }, 400);
        }
        projects[name] = JSON.stringify(parsed);
        writeLS(LS_PROJECTS, projects);
        // Garbage-collect detached PDFs like the local server does.
        const keep = new Set(
          (parsed.entries || []).filter((e) => e && e.type === 'pdf' && e.file).map((e) => e.file)
        );
        idbDelPrefix(`pdf:${name}/`).catch(() => {});
        return jsonResponse({ ok: true, name });
      }
      if (method === 'DELETE') {
        delete projects[name];
        writeLS(LS_PROJECTS, projects);
        idbDelPrefix(`pdf:${name}/`).catch(() => {});
        return jsonResponse({ ok: true });
      }
      if (!(name in projects)) return jsonResponse({ error: 'not found' }, 404);
      return new Response(projects[name], {
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      });
    }
    if (rawPath === '/api/attach' && method === 'POST') {
      const proj = safeName(qs.get('project') || '');
      if (!proj) return jsonResponse({ error: 'missing ?project=' }, 400);
      const bytes = await readBody(options);
      if (!bytes.length) return jsonResponse({ error: 'empty upload' }, 400);
      let info;
      try {
        info = await attachPdfInfo(bytes.buffer.slice(0));
      } catch (e) {
        return jsonResponse({ error: 'Could not read this PDF' }, 400);
      }
      const headers = (options && options.headers) || {};
      const rawName =
        (headers['X-Filename'] || headers['x-filename'] || 'scan').split(/[\\/]/).pop() || 'scan';
      const fname = `${randomId()}_${safeName(rawName.replace(/\.pdf$/i, '')) || 'scan'}.pdf`;
      try {
        await idbPut(`pdf:${proj}/${fname}`, bytes.buffer.slice(0));
      } catch (e) {
        return jsonResponse({ error: 'browser storage full — attach failed' }, 500);
      }
      return jsonResponse({ file: fname, pages: info.pages, width: +info.width.toFixed(2), height: +info.height.toFixed(2) });
    }
    return jsonResponse({ error: 'not found (cloud shim)' }, 404);
  }

  window.RechordCloud = { isCloud, handles, fetch: cloudFetch, paintAttachImg };
})();
