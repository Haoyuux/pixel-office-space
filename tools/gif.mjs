// Portfolio GIF capture: node tools/gif.mjs [outDir]
// Starts a throwaway simulated office on ports 5185/5183 (beside a running dev stack), seeds mock projects and
// tickets, auto-approves every gate, and saves JPEG frames to outDir (default shots/gif-frames). Then run
// `python tools/make_gif.py` to stitch them.
import { spawn, execSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = process.argv[2] ?? join(root, 'shots', 'gif-frames');
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
const API_PORT = '5185', WEB_PORT = '5183', W = 1280, H = 720;
const API = `http://127.0.0.1:${API_PORT}`, WEB = `http://127.0.0.1:${WEB_PORT}`;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const children = [], temps = [];
const mkTemp = (p) => { const d = mkdtempSync(join(tmpdir(), p)); temps.push(d); return d; };
const cleanup = () => {
  for (const c of children) { try { execSync(`taskkill /pid ${c.pid} /T /F`, { stdio: 'ignore' }); } catch {} }
  for (const d of temps) { try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {} }
};
process.on('exit', cleanup);
const fail = (m) => { console.error('gif FAILED:', m); process.exit(1); };
async function waitFor(fn, what, ms = 90000) {
  const end = Date.now() + ms;
  for (;;) { try { const v = await fn(); if (v) return v; } catch {} if (Date.now() > end) fail(`timed out: ${what}`); await sleep(200); }
}
const quick = (u) => fetch(u, { signal: AbortSignal.timeout(3000) });
const api = async (method, path, body) => {
  const r = await fetch(API + path, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) throw new Error(`${method} ${path} -> ${r.status} ${await r.text()}`);
  return r.json();
};

const tmp = mkTemp('office-gif-');
const start = (args, env, cwd = root) => { const c = spawn('npx.cmd', args, { cwd, env: { ...process.env, ...env }, stdio: 'ignore', shell: true }); children.push(c); };
start(['tsx', 'server/src/main.ts'], { OFFICE_DATA: join(tmp, 'data'), OFFICE_PORT: API_PORT, OFFICE_STAGE_MS: '2500,4500', OFFICE_AGENTS: 'simulated' });
start(['vite', '--host', '127.0.0.1', '--port', WEB_PORT, '--strictPort'], { OFFICE_PORT: API_PORT }, join(root, 'web'));
await waitFor(async () => (await quick(API + '/api/projects')).ok, 'server');
await waitFor(async () => (await quick(WEB + '/')).ok, 'vite');

// ---- mock data
const MOCK = [
  { name: 'Storefront', accent: 'cyan', team: ['pm', 'techlead', 'frontend', 'backend', 'qa', 'uiux'], ticket: 'Add a one-click checkout with saved cards' },
  { name: 'Atlas API', accent: 'magenta', team: ['pm', 'techlead', 'backend', 'qa', 'devops', 'security'], ticket: 'Rate-limit the public endpoints and add API keys' },
  { name: 'Pulse', accent: 'amber', team: ['pm', 'frontend', 'backend', 'qa', 'writer'], ticket: 'Build a weekly analytics dashboard with charts' },
  { name: 'Ledger', accent: 'lime', team: ['pm', 'techlead', 'frontend', 'backend', 'qa', 'devops'], ticket: 'Export invoices to PDF and CSV' },
];
const projects = [];
for (const m of MOCK) {
  const folder = join(tmp, m.name.replace(/\W/g, '')); mkdirSync(folder, { recursive: true });
  let accent = m.accent;
  try { projects.push(await api('POST', '/api/projects', { name: m.name, folder, accent, team: m.team })); }
  catch { projects.push(await api('POST', '/api/projects', { name: m.name, folder, team: m.team })); }
}
console.log('projects:', projects.map(p => p.name).join(', '));

// Approve every gate as it opens so the pipeline keeps moving.
let stopApprover = false;
(async () => {
  while (!stopApprover) {
    for (const p of projects) {
      try {
        const { tickets } = await api('GET', `/api/projects/${p.id}/tickets?limit=5`);
        for (const t of tickets) {
          if (t.openGate === 'plan' || t.openGate === 'final') await api('POST', `/api/tickets/${t.id}/gates/${t.openGate}`, { decision: 'approved' });
          else if (t.openGate === 'stuck') await api('POST', `/api/tickets/${t.id}/gates/stuck`, { decision: 'accept' });
        }
      } catch {}
    }
    await sleep(700);
  }
})();

// ---- Chrome over CDP
const port = 9333 + Math.floor(Math.random() * 500);
const chrome = spawn('C:/Program Files/Google/Chrome/Application/chrome.exe', [
  '--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${mkTemp('gifprof-')}`,
  '--use-angle=swiftshader', '--enable-unsafe-swiftshader', `--window-size=${W},${H}`, 'about:blank'], { stdio: 'ignore' });
children.push(chrome);
const target = await waitFor(async () => (await (await quick(`http://127.0.0.1:${port}/json`)).json()).find(t => t.type === 'page'), 'chrome');
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise(r => { ws.onopen = r; });
let id = 0; const pending = new Map();
ws.onmessage = (m) => { const d = JSON.parse(m.data); if (pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); } };
const send = (method, params = {}) => new Promise(r => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const evalJs = async (e) => (await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true })).result?.result?.value;
await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });
await send('Page.navigate', { url: WEB + '/' });
await waitFor(async () => (await evalJs('document.title')) === 'READY', 'page READY', 180000);
await sleep(2500);

// Frames come from Chrome's screencast (pushed as they render, much faster than captureScreenshot).
let n = 0, recording = false;
const allTimes = [];
const onFrame = (d) => {
  send('Page.screencastFrameAck', { sessionId: d.params.sessionId });
  if (!recording) return;
  writeFileSync(join(outDir, `f${String(n++).padStart(4, '0')}.jpg`), Buffer.from(d.params.data, 'base64'));
  allTimes.push(Math.round((d.params.metadata.timestamp ?? Date.now() / 1000) * 1000));
};
const prevOnMessage = ws.onmessage;
ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.method === 'Page.screencastFrame') onFrame(d); else prevOnMessage(m); };
await send('Page.startScreencast', { format: 'jpeg', quality: 85, maxWidth: W, maxHeight: H, everyNthFrame: 1 });
const rec = async (ms, label) => { const from = n; recording = true; await sleep(ms); recording = false; console.log(`  ${label}: ${n - from} frames`); };
const fitBuilding = () => evalJs(`(() => { const o = window.__office; o.camera.fit(o.buildingBounds()); })()`);
const fitRoom = (pid, inset = 0) => evalJs(`(() => { const o = window.__office; o.camera.fit(o.roomBounds(${JSON.stringify(pid)}), ${inset}); })()`);

// 1. The whole office, idle life.
await fitBuilding();
await rec(4000, 'idle building');
// 2. Tickets land: bots gather and get to work.
for (const [i, p] of projects.slice(0, 3).entries()) await api('POST', `/api/projects/${p.id}/tickets`, { text: MOCK[i].ticket });
await rec(9000, 'building, teams working');
// 3. Into one room with its live feed.
await evalJs(`window.__store.getState().select(${JSON.stringify(projects[0].id)})`);
await sleep(600);
await fitRoom(projects[0].id, 560);
await rec(10000, 'Storefront room + feed');
// 4. Back out to the whole office.
await evalJs(`window.__store.getState().select(null)`);
await sleep(400);
await fitBuilding();
await rec(5000, 'building again');

await send('Page.stopScreencast');
writeFileSync(join(outDir, 'times.json'), JSON.stringify(allTimes));
stopApprover = true;
const err = await evalJs(`document.getElementById('err')?.textContent || ''`);
if (err) console.log('page error:', err);
console.log(`frames: ${n} -> ${outDir}`);
ws.close();
process.exit(0);
