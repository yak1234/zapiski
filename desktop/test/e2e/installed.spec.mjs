// E2E of the INSTALLED (packaged) app: it starts, finds its own files (pdf.js worker, KaTeX fonts, ONLYOFFICE) and
// compiles a copy of a LaTeX folder to a PDF. Runs only with ZAPISKI_APP_EXECUTABLE (the app's Contents/MacOS
// binary) and ZAPISKI_E2E_PAPER (the folder to copy; the copy has no git remote). ZAPISKI_E2E_SHOT=<png> saves a
// picture of the window with the PDF rendered. The window stays hidden.
import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { allHidden, cleanupUserState, compileNow, launch, recordSends, tmpDir } from './helpers.mjs';

const EXEC = process.env.ZAPISKI_APP_EXECUTABLE;
const PAPER = process.env.ZAPISKI_E2E_PAPER;

test('installed app: compiles a paper copy, pdf.js worker, KaTeX fonts and ONLYOFFICE load from the bundle', async () => {
  test.skip(!EXEC || !PAPER, 'set ZAPISKI_APP_EXECUTABLE and ZAPISKI_E2E_PAPER');
  test.setTimeout(10 * 60 * 1000);
  const tmp = tmpDir('zapiski-e2e-installed-');
  const folder = path.join(tmp, path.basename(fs.realpathSync(PAPER)));
  execFileSync('cp', ['-Rp', fs.realpathSync(PAPER), folder]);
  if (fs.existsSync(path.join(folder, '.git'))) {
    for (const r of execFileSync('git', ['-C', folder, 'remote'], { encoding: 'utf8' }).split('\n').filter(Boolean)) execFileSync('git', ['-C', folder, 'remote', 'remove', r]);
  }
  const { app, win, stderr } = await launch({ folder, profile: path.join(tmp, 'profile'), executablePath: EXEC });
  const consoleLines = [];
  win.on('console', (m) => consoleLines.push(`${m.type()}: ${m.text()}`));
  try {
    expect(await allHidden(app)).toBe(true);
    // The packaged app runs from its bundle, not from the dev tree.
    const appPath = await app.evaluate(({ app: a }) => a.getAppPath());
    expect(appPath.startsWith(path.resolve(EXEC, '..', '..'))).toBe(true);
    await recordSends(app);

    const r = await compileNow(app, win);
    expect(r.ok, r.log).toBe(true);
    await expect(win.locator('.pdf-page canvas').first()).toBeVisible({ timeout: 60000 });
    // pdf.js used its worker file from the bundle (no fallback to the main-thread "fake worker").
    expect(consoleLines.join('\n')).not.toMatch(/fake worker/i);

    // KaTeX's fonts load from the bundle (katex.min.css → dist/katex/fonts).
    const fonts = await win.evaluate(async () => (await document.fonts.load('16px KaTeX_Main')).map((f) => f.status));
    expect(fonts.length).toBeGreaterThan(0);
    expect(fonts.every((s) => s === 'loaded')).toBe(true);

    if (process.env.ZAPISKI_E2E_SHOT) {
      await new Promise((res) => setTimeout(res, 1500));
      const png = await app.evaluate(async ({ BrowserWindow }) => (await BrowserWindow.getAllWindows()[0].webContents.capturePage()).toPNG().toString('base64'));
      fs.mkdirSync(path.dirname(process.env.ZAPISKI_E2E_SHOT), { recursive: true });
      fs.writeFileSync(process.env.ZAPISKI_E2E_SHOT, Buffer.from(png, 'base64'));
    }

    // ONLYOFFICE: a .docx opened from the tree loads the offline editor from the bundle's vendor folder.
    const md = path.join(tmp, 'w.md');
    fs.writeFileSync(md, 'A Word file.\n');
    execFileSync('pandoc', [md, '-o', path.join(folder, 'zz-installed-check.docx')]);
    const row = win.locator('.tree-row[data-path="zz-installed-check.docx"]');
    await expect(row).toHaveCount(1, { timeout: 30000 });
    await row.click();
    await expect.poll(() => app.evaluate(async ({ BrowserWindow }) => {
      const f = BrowserWindow.getAllWindows()[0].webContents.mainFrame.framesInSubtree.find((x) => x.url.includes('/apps/documenteditor/main/index'));
      if (!f) return 'no frame';
      return f.executeJavaScript('typeof window.editor === "object" && !!window.editor ? "editor" : "loading"').catch((e) => e.message);
    }), { timeout: 120000 }).toBe('editor');
    expect(stderr.join('')).not.toMatch(/Blocked a network request/);
  } finally {
    await app.close();
    cleanupUserState([folder]);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
