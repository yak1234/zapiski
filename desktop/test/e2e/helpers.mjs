// Shared pieces of the Electron e2e specs: launch hidden with a test profile, record what the main process sends
// to the editor window (agent events, compile results), and remove what a test left in the user's caches.
import { _electron as electron, expect } from '@playwright/test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const tmpDir = (prefix) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));

// The app, hidden, with its own profile. `executablePath` launches a packaged app instead of the dev tree.
export async function launch({ folder, profile, executablePath, env = {} }) {
  const opts = {
    args: executablePath ? ['--edit', folder] : [desktop, '--edit', folder],
    env: { ...process.env, ZAPISKI_HIDDEN: '1', ZAPISKI_E2E: '1', ZAPISKI_USER_DATA: profile, ...env },
  };
  if (executablePath) opts.executablePath = executablePath; else opts.cwd = desktop;
  const app = await electron.launch(opts);
  const stderr = [];
  app.process().stderr.on('data', (b) => stderr.push(String(b)));
  const win = await app.firstWindow();
  await win.waitForSelector('#tabbar', { timeout: 60000 });
  return { app, win, stderr };
}

export async function allHidden(app) {
  return app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().every((w) => !w.isVisible()));
}

// Everything the main process sends on the editor:agent-event and editor:compile channels, kept in the main process.
export async function recordSends(app) {
  await app.evaluate(({ BrowserWindow }) => {
    globalThis.__sent = [];
    for (const w of BrowserWindow.getAllWindows()) {
      const wc = w.webContents;
      const orig = wc.send.bind(wc);
      wc.send = (ch, payload) => {
        if (ch === 'editor:agent-event') globalThis.__sent.push({ ch, payload });
        if (ch === 'editor:compile') globalThis.__sent.push({ ch, payload: { ...payload, pdf: payload?.pdf ? payload.pdf.length : null } });
        return orig(ch, payload);
      };
    }
  });
}

export const sent = (app) => app.evaluate(() => globalThis.__sent);
export const agentEvents = async (app) => (await sent(app)).filter((s) => s.ch === 'editor:agent-event').map((s) => s.payload);
export const compiles = async (app) => (await sent(app)).filter((s) => s.ch === 'editor:compile').map((s) => s.payload);

// Click Compile in the window and wait for the result it pushes; returns that result (pdf = byte length).
export async function compileNow(app, win, timeout = 240000) {
  const before = (await compiles(app)).length;
  await win.click('#pdf-compile');
  await expect.poll(async () => (await compiles(app)).length, { timeout }).toBeGreaterThan(before);
  return (await compiles(app))[before];
}

// Every file of a folder (except .git) → its bytes.
export function snapshot(root) {
  const out = new Map();
  (function walk(dir, prefix) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === '.git' && !prefix) continue;
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) walk(abs, rel);
      else if (e.isFile()) out.set(rel, fs.readFileSync(abs));
    }
  })(root, '');
  return out;
}

export function sameSnapshot(a, b) {
  const diffs = [];
  for (const k of new Set([...a.keys(), ...b.keys()])) {
    if (!a.has(k)) diffs.push(`added ${k}`);
    else if (!b.has(k)) diffs.push(`removed ${k}`);
    else if (!a.get(k).equals(b.get(k))) diffs.push(`changed ${k}`);
  }
  return diffs;
}

// The test's own traces in the user's caches and recent-folders list (keyed by the temporary folder's real path).
export function cleanupUserState(folders) {
  const cache = process.env.ZAPISKI_CACHE_DIR || path.join(os.homedir(), '.cache', 'zapiski');
  for (const f of folders) {
    let real;
    try { real = fs.realpathSync(f); } catch { real = f; }
    const hash = crypto.createHash('sha256').update(real).digest('hex').slice(0, 16);
    for (const kind of ['latex-build', 'latex-checkpoints', 'recovery']) {
      fs.rmSync(path.join(cache, kind, hash), { recursive: true, force: true });
    }
  }
  const config = process.env.ZAPISKI_CONFIG_DIR || path.join(os.homedir(), '.config', 'zapiski');
  const recent = path.join(config, 'recent-folders.json');
  try {
    const data = JSON.parse(fs.readFileSync(recent, 'utf8'));
    const reals = new Set(folders.map((f) => { try { return fs.realpathSync(f); } catch { return f; } }));
    const strip = (list) => list.filter((x) => !reals.has(typeof x === 'string' ? x : x?.path));
    const next = Array.isArray(data) ? strip(data) : { ...data, folders: Array.isArray(data.folders) ? strip(data.folders) : data.folders };
    fs.writeFileSync(recent, JSON.stringify(next, null, 2));
  } catch { /* no recent list */ }
}

// Waits for the process to exit; resolves with its exit code, or null after `ms`.
export function exitWithin(child, ms) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(child.exitCode ?? child.signalCode);
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(null), ms);
    child.once('exit', (code, sig) => { clearTimeout(t); resolve(code ?? sig); });
  });
}
