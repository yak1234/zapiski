import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { launch, tmpDir, testState } from './helpers.mjs';

test('Write highlights quotations and keys, shows source text and follows edits across tabs', async () => {
  const tmp = tmpDir('zapiski-citations-');
  const folder = path.join(tmp, 'draft');
  const lit = path.join(tmp, 'library');
  fs.mkdirSync(folder);
  fs.mkdirSync(lit);
  fs.writeFileSync(path.join(lit, 'example.md'), '---\ntitle: Garden\ncitekey: example\n---\n\nIn spring, the trees were green beside the river.');
  const env = { ...process.env, ...testState(tmp) };
  for (const args of [['collection', 'add', lit, '--name', 'demo'], ['update']]) execFileSync('zapiski', args, { env });
  fs.writeFileSync(path.join(folder, 'refs.bib'), '@book{example,title={Garden}}');
  fs.writeFileSync(path.join(folder, 'paper.tex'), String.raw`\documentclass{article}
\begin{document}
\enquote{trees were green}\parencite{example}
\enquote{trees were purple}\cite{example}
\cite{missing}
% \cite{ignored}
\end{document}`);
  fs.writeFileSync(path.join(folder, 'notes.md'), '"trees were green" [example]');
  const { app, win } = await launch({ folder, profile: path.join(tmp, 'profile'), executablePath: process.env.ZAPISKI_APP_EXECUTABLE });
  try {
    await win.locator('.tree-row[data-path="paper.tex"]').click({ timeout: 10000 });
    const marked = win.locator('.cm-citation');
    await expect(win.locator('.cite-summary')).toContainText('2 to review', { timeout: 10000 });
    await expect(marked.filter({ hasText: 'ignored' })).toHaveCount(0);
    await expect(win.locator('.cite-bad')).toHaveText('missing');
    await win.locator('.cite-match').first().click();
    await expect(win.locator('.cite-detail mark')).toHaveText('trees were green');
    await win.locator('.cite-next').click();
    await expect(win.locator('.cite-detail')).toContainText('not found');
    await win.locator('.cite-next').click();
    await expect(win.locator('.cite-detail')).toContainText('Missing');
    await expect.poll(() => win.evaluate(() => window.getSelection().toString())).toBe('missing');
    await win.keyboard.insertText('example');
    await expect(win.locator('.cite-bad')).toHaveCount(0);
    await expect(win.locator('.cite-linked')).toHaveText('example');
    await win.locator('.tree-row[data-path="notes.md"]').click();
    await expect(win.locator('.cite-summary')).toContainText('1 quote');
    await expect(win.locator('.cite-match').first()).toContainText('trees were green');
  } finally { await app.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
});
