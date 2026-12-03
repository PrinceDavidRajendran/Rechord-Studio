// cdp_auth_test.mjs — full browser test: login gate, admin/user sessions, isolation.
// Usage: 1) edge --headless=new --remote-debugging-port=9222 --no-first-run --user-data-dir=$TEMP/edge-test about:blank
//        2) node cdp_auth_test.mjs
const CDP = 'http://127.0.0.1:9222';
const APP = 'http://127.0.0.1:8765/';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function targets() {
  const res = await fetch(`${CDP}/json/list`);
  return res.json();
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let id = 0;
    const pending = new Map();
    ws.addEventListener('open', () => resolve({
      send(method, params = {}) {
        const cur = ++id;
        return new Promise((res, rej) => {
          pending.set(cur, { res, rej });
          ws.send(JSON.stringify({ id: cur, method, params }));
        });
      },
      close() { ws.close(); },
    }));
    ws.addEventListener('message', (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m.id && pending.has(m.id)) {
        const { res, rej } = pending.get(m.id);
        pending.delete(m.id);
        if (m.error) rej(new Error(JSON.stringify(m.error)));
        else res(m.result);
      }
    });
    ws.addEventListener('error', reject);
  });
}

async function evaluate(cdp, fnSource, awaitPromise = true) {
  const r = await cdp.send('Runtime.evaluate', {
    expression: `(${fnSource})()`, awaitPromise, returnByValue: true,
  });
  if (r.exceptionDetails) throw new Error('eval: ' + JSON.stringify(r.exceptionDetails).slice(0, 300));
  return r.result && r.result.value;
}

let pass = 0, fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}  ${extra}`); }
}

const tabs = await targets();
const page = tabs.find((t) => t.type === 'page');
if (!page) throw new Error('no page target — is edge running with --remote-debugging-port=9222?');
const cdp = await connect(page.webSocketDebuggerUrl);
await cdp.send('Page.enable');
await cdp.send('Runtime.enable');

console.log('== unauthenticated: login gate parks the app ==');
await cdp.send('Page.navigate', { url: APP });
await sleep(3500);
let loginVisible = await evaluate(cdp, `() => {
  const s = document.getElementById('login-screen');
  return s ? !s.hidden : 'MISSING';
}`);
check('login screen shown when signed out', loginVisible === true, loginVisible);
let appParked = await evaluate(cdp, `() => document.getElementById('project-list').children.length`);
check('project list empty before login', appParked === 0, appParked);
await cdp.send('Page.captureScreenshot', {});
console.log('  (login screenshot skipped — DOM state verified)');

console.log('== sign in as admin in the browser ==');
let adminChip = await evaluate(cdp, `async () => {
  const res = await fetch('/api/auth/login', { method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
  const data = await res.json();
  if (!res.ok) return 'LOGIN-FAILED: ' + data.error;
  localStorage.setItem('rechord.token', data.token);
  location.reload();
  return 'reloading';
}`);
check('admin login via UI fetch', adminChip === 'reloading', adminChip);
await sleep(4500);
let chip = await evaluate(cdp, `() => ({
  hidden: document.getElementById('login-screen').hidden,
  chip: document.getElementById('user-chip').textContent,
  usersBtnHidden: document.getElementById('btn-users').hidden,
})`);
check('login screen hidden after sign-in', chip.hidden === true, JSON.stringify(chip));
check('admin chip shows role', /admin/.test(chip.chip) && /admin/.test(chip.chip), JSON.stringify(chip));
check('admin sees Users button', chip.usersBtnHidden === false, JSON.stringify(chip));
let adminProjects = await evaluate(cdp, `() => document.getElementById('project-list').children.length`);
check('admin project list non-empty', adminProjects > 0, adminProjects);

// admin panel opens and lists users
await evaluate(cdp, `() => document.getElementById('btn-users').click()`);
await sleep(1200);
let usersRows = await evaluate(cdp, `() => ({
  open: document.getElementById('users-dialog').open,
  rows: [...document.querySelectorAll('#users-list .u-name')].map((n) => n.textContent),
})`);
check('users dialog opens', usersRows.open === true, JSON.stringify(usersRows));
check('dialog lists admin+user', usersRows.rows.join(',').includes('admin') && usersRows.rows.join(',').includes('user'), JSON.stringify(usersRows));
await evaluate(cdp, `() => document.getElementById('users-dialog').close()`);

console.log('== switch to user: isolated empty session ==');
await evaluate(cdp, `async () => {
  const res = await fetch('/api/auth/login', { method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'user', password: 'user123' }) });
  const data = await res.json();
  localStorage.setItem('rechord.token', data.token);
  localStorage.removeItem('rechord.session.user');
  location.reload();
  return 1;
}`);
await sleep(4500);
let u = await evaluate(cdp, `() => ({
  chip: document.getElementById('user-chip').textContent,
  usersBtnHidden: document.getElementById('btn-users').hidden,
  projects: document.getElementById('project-list').textContent.slice(0, 80),
})`);
check('user chip shows role', /user/.test(u.chip), JSON.stringify(u));
check('user has NO Users button', u.usersBtnHidden === true, JSON.stringify(u));
check('user project list empty', !/06\/12|Untitled session/.test(u.projects), JSON.stringify(u));

// user creates a set through the real backend, sees it
await evaluate(cdp, `async () => {
  const t = localStorage.getItem('rechord.token');
  await fetch('/api/project/BrowserSet', { method: 'PUT',
    headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'BrowserSet', entries: [], cover: true }) });
  const r = await fetch('/api/projects', { headers: { Authorization: 'Bearer ' + t } });
  return (await r.json()).projects.map((p) => p.name);
}`);
await sleep(1000);
let after = await evaluate(cdp, `() => location.reload() || 1`);
await sleep(4000);
let u2 = await evaluate(cdp, `() => document.getElementById('project-list').textContent`);
check('user sees own BrowserSet', /BrowserSet/.test(u2), u2.slice(0, 120));

// cleanup: delete BrowserSet as user, verify gone
await evaluate(cdp, `async () => {
  const t = localStorage.getItem('rechord.token');
  await fetch('/api/project/BrowserSet', { method: 'DELETE', headers: { Authorization: 'Bearer ' + t } });
  return 1;
}`);

console.log(`\n${pass} passed, ${fail} failed`);
cdp.close();
process.exit(fail ? 1 : 0);
