// E2E with the real model: a LaTeX paper folder, copied to a temporary folder (the original is never touched, and
// the copy has no git remote, so nothing can be pushed). The window compiles it (latexmk with biber) to a PDF,
// a ⌘-click in the PDF lands on the source line, and the agent (DeepSeek through OpenRouter, the app's default
// model) adds one sentence citing a source it finds with the real `zapiski serve`; the cite key must be in the
// folder's .bib, every new quote must be verbatim in the Zapiski document of the cited key, the result compiles, and Undo turn
// brings every file back byte for byte.
//
// ZAPISKI_E2E_PAPER: the folder to copy (required). ZAPISKI_E2E_REQUEST: the agent's request. ZAPISKI_E2E_AUTHOR:
// the author the cite key's .bib entry must name. ZAPISKI_E2E_TRANSCRIPT: where to write the agent's events (JSON).
// OPENROUTER_API_KEY must be set (run under `doppler run --` when it is not in the shell).
import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  agentEvents, allHidden, cleanupUserState, compileNow, desktop, launch, recordSends, sameSnapshot, snapshot, tmpDir,
} from './helpers.mjs';

const PAPER = process.env.ZAPISKI_E2E_PAPER;
const REQUEST = process.env.ZAPISKI_E2E_REQUEST || 'add one sentence citing Asseraf on the press law of 1881';
const AUTHOR = process.env.ZAPISKI_E2E_AUTHOR || 'Asseraf';
const TRANSCRIPT = process.env.ZAPISKI_E2E_TRANSCRIPT;
const QUOTES_URL = pathToFileURL(path.join(desktop, 'src', 'quotes.mjs')).href;
const BIB_URL = pathToFileURL(path.join(desktop, 'src', 'bib.mjs')).href;

// Quoted spans in LaTeX text: \enquote{…}, ``…'', "…", «…».
function quotesIn(text) {
  const out = [];
  for (const m of text.matchAll(/\\enquote\*?\{((?:[^{}]|\{[^{}]*\})*)\}/g)) out.push(m[1]);
  for (const m of text.matchAll(/``([^']+?)''/g)) out.push(m[1]);
  for (const m of text.matchAll(/«\s*([^»]+?)\s*»/g)) out.push(m[1]);
  return out.map((q) => q.replace(/\\textbackslash\{\}/g, '\\').replace(/\\textasciitilde\{\}/g, '~')
    .replace(/\\textasciicircum\{\}/g, '^').replace(/\\([%&#_{}$])/g, '$1'));
}

const citeKeysIn = (text) => {
  const keys = [];
  const body = text.replace(/(^|[^\\])%.*$/gm, '$1');
  for (const m of body.matchAll(/\\[A-Za-z]*cite[A-Za-z]*\*?(?:\s*\[[^\]]*\])*\s*\{([^}]*)\}/gi)) {
    for (const k of m[1].split(',')) if (k.trim()) keys.push(k.trim());
  }
  return keys;
};

test('LaTeX paper copy: biber compile, SyncTeX click, real agent cites a .bib source, Undo turn restores bytes', async () => {
  expect(PAPER, 'ZAPISKI_E2E_PAPER must name the paper folder to copy').toBeTruthy();
  expect(process.env.OPENROUTER_API_KEY, 'OPENROUTER_API_KEY is not set (run under `doppler run --`)').toBeTruthy();
  test.setTimeout(30 * 60 * 1000);

  const original = fs.realpathSync(PAPER);
  const originalBefore = snapshot(original);
  const originalGit = execFileSync('git', ['-C', original, 'status', '--porcelain'], { encoding: 'utf8' });

  const tmp = tmpDir('zapiski-e2e-latex-');
  const folder = path.join(tmp, path.basename(original));
  execFileSync('cp', ['-Rp', original, folder]);
  if (fs.existsSync(path.join(folder, '.git'))) {
    for (const r of execFileSync('git', ['-C', folder, 'remote'], { encoding: 'utf8' }).split('\n').filter(Boolean)) {
      execFileSync('git', ['-C', folder, 'remote', 'remove', r]);
    }
    expect(execFileSync('git', ['-C', folder, 'remote'], { encoding: 'utf8' }).trim()).toBe('');
  }

  const { app, win, stderr } = await launch({ folder, profile: path.join(tmp, 'profile') });
  let chatId = null;
  let serverUrl = null;
  try {
    expect(await allHidden(app)).toBe(true);
    await recordSends(app);
    serverUrl = await app.evaluate(() => globalThis.__zapiskiE2E.serverUrl());
    expect(serverUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    // No remote: the Pull/Push bar stays hidden.
    await expect(win.locator('#git-bar')).toBeHidden();

    // 1. Compile (latexmk runs biber for biblatex) → a PDF in the pane.
    const first = await compileNow(app, win);
    expect(first.ok, first.log).toBe(true);
    expect(first.pdf).toBeGreaterThan(1000);
    expect(first.log).toMatch(/biber/i);
    await expect(win.locator('.pdf-page canvas').first()).toBeVisible({ timeout: 60000 });
    const main = first.main;

    // 2. SyncTeX: Show in PDF for a body line, then ⌘-click that spot → the editor jumps to that line.
    const mainText = fs.readFileSync(path.join(folder, main), 'utf8').split('\n');
    const texWithBody = mainText.some((l) => /^\\documentclass/.test(l)) ? main
      : (mainText.map((l) => /\\input\{([^}]+)\}/.exec(l)?.[1]).find(Boolean) ?? main);
    const srcRel = texWithBody.endsWith('.tex') ? texWithBody : `${texWithBody}.tex`;
    const src = fs.readFileSync(path.join(folder, srcRel), 'utf8').split('\n');
    const begin = src.findIndex((l) => /\\begin\{document\}/.test(l));
    const line = src.findIndex((l, i) => i > begin && l.length > 200 && !/^\s*[%\\]/.test(l)) + 1; // a long prose line
    expect(line).toBeGreaterThan(0);
    const box = await app.evaluate(async (_e, { folder: f, srcRel: s, line: n }) => globalThis.__zapiskiE2E.session(f).forward(s, n), { folder, srcRel, line });
    expect(box, `SyncTeX forward for ${srcRel}:${line}`).toBeTruthy();
    const goto = (n) => app.evaluate(({ BrowserWindow }, a) => BrowserWindow.getAllWindows()[0].webContents.send('editor:request', { id: 1e9 + a.n, kind: 'openFile', payload: { path: a.p, line: a.n } }), { p: srcRel, n });
    await goto(line);
    await expect(win.locator('.tab.on .tab-name')).toHaveText(path.basename(srcRel));
    await win.click('#pdf-forward');
    // Show in PDF scrolled to the line and flashed it (SyncTeX forward ran in the window).
    await expect(win.locator(`.pdf-page[data-page="${box.page}"] .pdf-flash`)).toHaveCount(1, { timeout: 30000 });
    await goto(1);
    await expect(win.locator('#cursor-pos')).toHaveText(/^Ln 1,/);
    const spot = await win.evaluate((b) => {
      const div = document.querySelector(`.pdf-page[data-page="${b.page}"]`);
      const s = Number(div.style.getPropertyValue('--scale-factor'));
      const r = div.getBoundingClientRect();
      const h = b.h > 0 ? b.h : 10;
      return { x: r.left + (b.x + Math.min(b.w > 0 ? b.w / 2 : 20, 40)) * s, y: r.top + (b.y - h / 2) * s };
    }, box);
    await win.keyboard.down('Meta');
    await win.mouse.click(spot.x, spot.y);
    await win.keyboard.up('Meta');
    await expect(win.locator('#cursor-pos')).toHaveText(new RegExp(`^Ln ${line},`), { timeout: 30000 });

    // 3. The agent, through the panel, with the real model.
    const before = snapshot(folder);
    await win.fill('#agent-input', REQUEST);
    await win.click('#agent-send');
    const turnEnd = async () => (await agentEvents(app)).find((e) => e.type === 'turn_end' || (e.type === 'error' && e.chatId));
    await expect.poll(turnEnd, { timeout: 20 * 60 * 1000, intervals: [2000] }).toBeTruthy();
    const events = await agentEvents(app);
    chatId = events.find((e) => e.chatId)?.chatId ?? null;
    if (TRANSCRIPT) fs.writeFileSync(TRANSCRIPT, JSON.stringify({ request: REQUEST, events }, null, 2));
    const end = await turnEnd();
    expect(end.type, `the turn failed: ${end.message}`).toBe('turn_end');

    const tools = events.filter((e) => e.type === 'tool_end');
    expect(tools.some((t) => t.name === 'search'), 'the agent searched Zapiski').toBe(true);
    // The real zapiski serve answered every Zapiski call (search hits come back with their passages).
    for (const t of tools.filter((x) => ['search', 'get', 'multi_get', 'list_documents', 'list_collections', 'bibtex_for'].includes(x.name))) {
      expect(t.output, `${t.name} ${JSON.stringify(t.input)}`).not.toMatch(/(^|\n)Error/);
    }
    const edits = events.filter((e) => e.type === 'edit');
    expect(edits.length, 'the agent edited a file').toBeGreaterThan(0);

    // The edited .tex: new cite keys are in the folder's .bib (as it is now), one names the author.
    const after = snapshot(folder);
    const changed = sameSnapshot(before, after);
    const texChanged = changed.filter((c) => c.startsWith('changed ') && c.endsWith('.tex')).map((c) => c.slice(8));
    expect(texChanged.length, `changed files: ${changed.join(', ')}`).toBeGreaterThan(0);
    const { bibKeys } = await import(BIB_URL);
    const { verifyQuote } = await import(QUOTES_URL);
    const keys = await bibKeys(folder);
    const known = new Map(keys.map((k) => [k.key, k]));
    const bibAfter = [...after].filter(([k]) => k.toLowerCase().endsWith('.bib')).map(([, v]) => v.toString('utf8')).join('\n');
    // What the turn added: cite keys and quotes in the edited files now, minus those that were already there
    // (counted, so a second \parencite of a key already cited counts as new).
    const minus = (now, was) => { const left = [...was]; return now.filter((x) => { const i = left.indexOf(x); if (i < 0) return true; left.splice(i, 1); return false; }); };
    let newKeys = [];
    let newQuotes = [];
    for (const rel of texChanged) {
      const was = before.get(rel).toString('utf8');
      const now = after.get(rel).toString('utf8');
      newKeys.push(...minus(citeKeysIn(now), citeKeysIn(was)));
      newQuotes.push(...minus(quotesIn(now), quotesIn(was)));
    }
    newKeys = [...new Set(newKeys)];
    expect(newKeys.length, 'the turn added a citation').toBeGreaterThan(0);
    for (const k of newKeys) expect(known.has(k), `cite key ${k} is in the folder's .bib`).toBe(true);
    const entryOf = (k) => {
      const at = bibAfter.search(new RegExp(`@\\w+\\s*\\{\\s*${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*,`));
      if (at < 0) return '';
      const next = bibAfter.indexOf('\n@', at + 1);
      return bibAfter.slice(at, next < 0 ? undefined : next);
    };
    expect(newKeys.some((k) => new RegExp(AUTHOR, 'i').test(entryOf(k))), `a new cite names ${AUTHOR}: ${newKeys.join(', ')}`).toBe(true);

    // Every new quote is verbatim in the Zapiski document of a newly cited key (the passage the cite points to).
    const docs = [];
    for (const k of newKeys) {
      const res = await fetch(`${serverUrl}/api/document?${new URLSearchParams({ ref: k })}`);
      if (res.ok) docs.push((await res.json()).text);
    }
    const quoteChecks = newQuotes.map((q) => ({ q, ok: docs.some((d) => verifyQuote(q, d).ok) }));
    if (TRANSCRIPT) fs.writeFileSync(TRANSCRIPT, JSON.stringify({ request: REQUEST, newKeys, quoteChecks, events }, null, 2));
    for (const c of quoteChecks) expect(c.ok, `quote verified in the cited Zapiski document: ${c.q}`).toBe(true);
    for (const t of tools.filter((x) => x.name === 'insert_quote' && /^Inserted verified quote/.test(x.output))) {
      expect(newKeys).toContain(t.input.citeKey);
    }

    // It compiles, and the key resolves (no undefined citation for it).
    const recompiled = await compileNow(app, win);
    expect(recompiled.ok, recompiled.log).toBe(true);
    for (const k of newKeys) expect(recompiled.log).not.toMatch(new RegExp(`Citation '${k}'[^\\n]*undefined`));

    // 4. Undo turn → every file of the folder (.bib files included) is byte-identical to before the turn.
    await win.locator('.chat-item.turn .undo').last().click();
    await expect(win.locator('.chat-item.turn .undo').last()).toHaveText('Turn undone', { timeout: 60000 });
    expect(sameSnapshot(before, snapshot(folder))).toEqual([]);

    expect(stderr.join('')).not.toMatch(/Blocked a network request/);
  } finally {
    if (chatId && serverUrl) {
      await fetch(`${serverUrl}/api/editor/chats/${encodeURIComponent(chatId)}`, { method: 'DELETE' }).catch(() => {});
    }
    await app.close();
    // The original folder is exactly as it was.
    expect(sameSnapshot(originalBefore, snapshot(original))).toEqual([]);
    expect(execFileSync('git', ['-C', original, 'status', '--porcelain'], { encoding: 'utf8' })).toBe(originalGit);
    cleanupUserState([folder]);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
