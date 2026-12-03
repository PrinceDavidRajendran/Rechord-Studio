/**
 * auth.js — ReChord login gate (local-server mode).
 *
 * Token (localStorage `rechord.token`) is attached by app.js's api() as
 * `Authorization: Bearer …`. On first load ensure() verifies the token:
 * valid → app boots; missing/invalid → the login overlay parks the boot
 * until a successful sign-in reloads the page. Any later 401 funnels
 * through handle401(), which drops the dead token and re-shows login.
 * In Vercel/cloud mode (browser-local storage) auth is skipped.
 */
(function () {
  'use strict';

  const TOKEN_KEY = 'rechord.token';
  let currentUser = null;

  function getToken() {
    try { return localStorage.getItem(TOKEN_KEY) || ''; }
    catch (e) { return ''; }
  }
  function setToken(t) {
    try {
      if (t) localStorage.setItem(TOKEN_KEY, t);
      else localStorage.removeItem(TOKEN_KEY);
    } catch (e) { /* ignore */ }
  }
  function authHeader() {
    const t = getToken();
    return t ? { Authorization: 'Bearer ' + t } : {};
  }
  function isCloud() {
    try {
      return !!(window.RechordCloud && window.RechordCloud.isCloud && window.RechordCloud.isCloud());
    } catch (e) { return false; }
  }

  async function fetchMe() {
    const t = getToken();
    if (!t) return null;
    try {
      const res = await fetch('/api/auth/me', { headers: authHeader() });
      if (!res.ok) return null;
      const data = await res.json();
      currentUser = data.user || null;
      return currentUser;
    } catch (e) { return null; }
  }

  function showLogin(note) {
    const screen = document.getElementById('login-screen');
    const err = document.getElementById('login-err');
    if (err) {
      if (note) { err.textContent = note; err.hidden = false; }
      else err.hidden = true;
    }
    if (screen) {
      screen.hidden = false;
      const u = document.getElementById('login-user');
      if (u && !u.value) setTimeout(() => u.focus(), 50);
    }
  }
  function hideLogin() {
    const screen = document.getElementById('login-screen');
    if (screen) screen.hidden = true;
  }

  /** Cloud probe: is this deployment backed by server storage + auth?
   *  200 → already signed in ({user}); 401 → login mode ('login');
   *  anything else (501 storage-unconfigured, 404, network) → guest mode. */
  async function probeServerAuth() {
    try {
      const res = await fetch('/api/auth/me', { headers: authHeader() });
      if (res.status === 401) return 'login';
      if (!res.ok) return 'guest';
      const data = await res.json();
      if (data && data.user) { currentUser = data.user; return { user: data.user }; }
      return 'guest';
    } catch (e) { return 'guest'; }
  }

  /** Boot gate: resolves with the user, or parks on the login screen. */
  function ensure() {
    if (!isCloud()) {
      return fetchMe().then((u) => {
        if (u) { hideLogin(); return u; }
        showLogin('');
        return new Promise(() => {}); // parked until sign-in reloads
      });
    }
    // Vercel: server login when the deployment has MongoDB, otherwise the
    // legacy browser-local guest mode (no account, storage in this browser).
    return probeServerAuth().then((mode) => {
      if (mode && mode.user) { hideLogin(); return mode.user; }
      if (mode === 'login') {
        showLogin('');
        return new Promise(() => {}); // parked until sign-in reloads
      }
      currentUser = { username: 'cloud', role: 'user', cloud: true };
      return currentUser;
    });
  }

  function handle401() {
    setToken('');
    currentUser = null;
    showLogin('Session expired — please sign in again.');
  }

  async function doLogin(username, password) {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    let data = {};
    try { data = await res.json(); } catch (e) { /* ignore */ }
    if (!res.ok) throw new Error(data.error || `Login failed (${res.status})`);
    setToken(data.token);
    currentUser = data.user;
    return data.user;
  }

  async function logout() {
    try {
      await fetch('/api/auth/logout', { method: 'POST', headers: authHeader() });
    } catch (e) { /* ignore */ }
    setToken('');
    location.reload();
  }

  function wireForm() {
    const form = document.getElementById('login-form');
    if (!form || form.dataset.wired) return;
    form.dataset.wired = '1';
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const u = document.getElementById('login-user');
      const p = document.getElementById('login-pass');
      const btn = form.querySelector('button[type="submit"]');
      const err = document.getElementById('login-err');
      if (err) err.hidden = true;
      if (btn) btn.disabled = true;
      try {
        await doLogin((u.value || '').trim(), p.value || '');
        location.reload(); // clean boot as the signed-in user
      } catch (ex) {
        if (err) { err.textContent = ex.message; err.hidden = false; }
        if (p) { p.value = ''; p.focus(); }
      } finally {
        if (btn) btn.disabled = false;
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', wireForm);
  } else {
    wireForm();
  }

  window.RechordAuth = {
    getToken, setToken, authHeader, ensure, handle401, logout,
    fetchMe,
    get user() { return currentUser; },
  };
})();
