// E2E: a plain temporary folder with one .tex file, no .bib and no git. It compiles to a PDF, the Pull/Push bar
// stays hidden, and the agent (real model, the app's default, through OpenRouter) can edit the file.
// OPENROUTER_API_KEY must be set (run under `doppler run --` when it is not in the shell).
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { agentEvents, allHidden, cleanupUserState, compileNow, launch, recordSends, tmpDir } from './helpers.mjs';

const TEX = String.raw`\documentclass{article}
\begin{document}
A plain folder with one file and no bibliography.

The second paragraph of the plain document.
\end{document}
`;
const SENTENCE = 'Plain folders work too.';

test('plain folder: one .tex, no .bib, no git → compiles, no Pull/Push, the agent edits', async () => {
  expect(process.env.OPENROUTER_API_KEY, 'OPENROUTER_API_KEY is not set (run under `doppler run --`)').toBeTruthy();
  test.setTimeout(15 * 60 * 1000);
  const tmp = tmpDir('zapiski-e2e-plain-');
  const folder = path.join(tmp, 'notes');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'notes.tex'), TEX);

  const { app, win, stderr } = await launch({ folder, profile: path.join(tmp, 'profile') });
  let chatId = null;
  let serverUrl = null;
  try {
    expect(await allHidden(app)).toBe(true);
    await recordSends(app);
    serverUrl = await app.evaluate(() => globalThis.__zapiskiE2E.serverUrl());

    const r = await compileNow(app, win);
    expect(r.ok, r.log).toBe(true);
    expect(r.main).toBe('notes.tex');
    await expect(win.locator('.pdf-page canvas').first()).toBeVisible({ timeout: 60000 });

    // Not a git repository: no Pull/Push.
    await expect(win.locator('#git-bar')).toBeHidden();
    await expect(win.locator('.git-pull')).toBeHidden();
    await expect(win.locator('.git-push')).toBeHidden();
    // No .bib: no cite-key badge.
    await expect(win.locator('#bib-status')).toBeHidden();

    await win.fill('#agent-input', `In notes.tex, add the sentence "${SENTENCE}" as a new paragraph right after the second paragraph. Change nothing else.`);
    await win.click('#agent-send');
    const end = async () => (await agentEvents(app)).find((e) => e.type === 'turn_end' || (e.type === 'error' && e.chatId));
    await expect.poll(end, { timeout: 10 * 60 * 1000, intervals: [2000] }).toBeTruthy();
    const events = await agentEvents(app);
    chatId = events.find((e) => e.chatId)?.chatId ?? null;
    const e = await end();
    expect(e.type, `the turn failed: ${e.message}`).toBe('turn_end');
    expect(events.some((x) => x.type === 'edit' && x.path === 'notes.tex')).toBe(true);
    const text = fs.readFileSync(path.join(folder, 'notes.tex'), 'utf8');
    expect(text).toContain(SENTENCE);
    // Nothing else removed.
    for (const l of TEX.split('\n').filter(Boolean)) expect(text).toContain(l);
    expect(fs.readdirSync(folder).sort()).toEqual(['notes.tex']);

    const again = await compileNow(app, win);
    expect(again.ok, again.log).toBe(true);
    expect(stderr.join('')).not.toMatch(/Blocked a network request/);
  } finally {
    if (chatId && serverUrl) await fetch(`${serverUrl}/api/editor/chats/${encodeURIComponent(chatId)}`, { method: 'DELETE' }).catch(() => {});
    await app.close();
    cleanupUserState([folder]);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
