// E2E: a .docx in a temporary folder, opened in the editor window's ONLYOFFICE (offline) by the agent's docx
// tools; docx_replace_paragraph changes paragraph 2 and the window saves; pandoc reads the file back. The window
// is hidden (ZAPISKI_HIDDEN=1), uses its own profile (ZAPISKI_USER_DATA) and never touches the user's folders.
// ZAPISKI_E2E_SHOT=<png> also saves a picture of the window with the document open.
import { test, expect, _electron as electron } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { testState } from './helpers.mjs';

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const TOOLS_URL = pathToFileURL(path.join(desktop, 'src', 'agent', 'tools-docx.mjs')).href;

const PARAS = [
  'The first paragraph stays exactly as it is.',
  'The second paragraph is the one the agent replaces.',
  'The third paragraph also stays, with some Arabic: الصحافة الجزائرية.',
  'The fourth and last paragraph.',
];
const NEW_TEXT = 'The second paragraph, as the agent rewrote it.';

// Paragraphs of a .docx as pandoc reads them (plain text, one per block).
const pandocParas = (file) => execFileSync('pandoc', [file, '-t', 'plain', '--wrap=none'], { encoding: 'utf8' })
  .split(/\n{2,}/).map((s) => s.trim()).filter(Boolean);

test('agent replaces paragraph 2 of a .docx in offline ONLYOFFICE; saved file has only that change', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zapiski-e2e-docx-')));
  const folder = path.join(tmp, 'folder');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(tmp, 'src.md'), PARAS.join('\n\n') + '\n');
  execFileSync('pandoc', [path.join(tmp, 'src.md'), '-o', path.join(folder, 'paper.docx')]);
  const docx = path.join(folder, 'paper.docx');
  expect(pandocParas(docx)).toEqual(PARAS);

  const app = await electron.launch({
    args: [desktop, '--edit', folder],
    cwd: desktop,
    env: { ...process.env, ZAPISKI_HIDDEN: '1', ZAPISKI_E2E: '1', ZAPISKI_USER_DATA: path.join(tmp, 'profile'), ...testState(tmp) },
  });
  const stderr = [];
  app.process().stderr.on('data', (b) => stderr.push(String(b)));
  try {
    // Every request that left the machine (anything but the local zapiski serve) is recorded.
    await app.evaluate(({ session }) => {
      globalThis.__remote = [];
      session.defaultSession.webRequest.onCompleted((d) => {
        if (/^(https?|wss?):/i.test(d.url) && !/^(https?|wss?):\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/i.test(d.url)) globalThis.__remote.push(d.url);
      });
    });
    const win = await app.firstWindow();
    await win.waitForSelector('#tabbar', { timeout: 60000 });
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().every((w) => !w.isVisible()))).toBe(true);

    const run = (name, args) => app.evaluate(async (_e, { folder: f, toolsUrl, name: n, args: a }) => {
      const s = globalThis.__zapiskiE2E.session(f);
      const { docxTools } = await globalThis.__zapiskiE2E.import(toolsUrl);
      const edits = [];
      const authorSaves = [];
      const tools = docxTools({
        bridge: s.docxBridge, guard: { check: async () => ({ allow: true }) }, onEdit: (e) => edits.push(e),
        onAuthorSave: async (p) => { authorSaves.push(p); },
      });
      const r = await tools.find((t) => t.name === n).execute('e2e', a);
      return { text: r.content[0].text, edits, authorSaves };
    }, { folder, toolsUrl: TOOLS_URL, name, args });

    // docx_read opens the file in a tab (it was not open) and lists the paragraphs.
    const read = await run('docx_read', { path: 'paper.docx' });
    expect(read.text.split('\n').map((l) => l.replace(/^\[\d+\] \([^)]*\) /, ''))).toEqual(PARAS);
    await expect(win.locator('.tab.on .tab-name')).toHaveText('paper.docx');

    // The ONLYOFFICE frames are another origin with no editor bridge, and cannot reach the page's (checked from
    // the main process on every frame of the window: Playwright does not attach to custom-scheme frames).
    const frames = await app.evaluate(async ({ BrowserWindow }) => {
      const wc = BrowserWindow.getAllWindows()[0].webContents;
      const out = [];
      for (const f of wc.mainFrame.framesInSubtree) {
        if (!f.url.startsWith('zapiski-oo://onlyoffice/')) continue;
        const probe = `(() => { let p; try { p = typeof window.top.zapiskiEditor; } catch (e) { p = 'blocked'; } return { own: typeof window.zapiskiEditor, parentBridge: p }; })()`;
        out.push({ url: f.url, r: await Promise.race([f.executeJavaScript(probe), new Promise((r) => setTimeout(() => r('timeout'), 5000))]) });
      }
      return out;
    });
    expect(frames.length).toBeGreaterThan(1); // host page, editor, plugin
    for (const f of frames) expect(f.r, f.url).toEqual({ own: 'undefined', parentBridge: 'blocked' });
    expect(await win.evaluate(() => typeof window.zapiskiEditor)).toBe('object');

    const stale = await run('docx_replace_paragraph', { path: 'paper.docx', index: 2, oldText: 'not the text', newText: NEW_TEXT });
    expect(stale.text).toMatch(/^Not replaced/);
    expect(pandocParas(docx)).toEqual(PARAS);

    const before = fs.readFileSync(docx);
    const r = await run('docx_replace_paragraph', { path: 'paper.docx', index: 2, oldText: PARAS[1], newText: NEW_TEXT });
    expect(r.text).toMatch(/^Replaced paragraph 2 of paper\.docx/);
    expect(r.edits).toEqual([{ path: 'paper.docx', target: 'disk' }]);
    expect(fs.readFileSync(docx).equals(before)).toBe(false);

    const after = pandocParas(docx);
    expect(after).toEqual([PARAS[0], NEW_TEXT, PARAS[2], PARAS[3]]);

    // Undo restores the file on disk (checkpoint store): the clean tab reloads it, and the agent reads it back.
    const edited = fs.readFileSync(docx);
    fs.writeFileSync(docx, before);
    await expect.poll(async () => (await run('docx_read', { path: 'paper.docx' })).text.includes(PARAS[1]), { timeout: 60000 }).toBe(true);
    fs.writeFileSync(docx, edited);
    await expect.poll(async () => (await run('docx_read', { path: 'paper.docx' })).text.includes(NEW_TEXT), { timeout: 60000 }).toBe(true);

    // The author types in ONLYOFFICE: text entered through the editor's own API (asc_AddText, at the cursor, as an
    // undoable edit; key events cannot reach a hidden window's ONLYOFFICE input). The tab must turn dirty every time,
    // also after a save: with autosave on, each round of typing is saved.
    const type = (t) => app.evaluate(async ({ BrowserWindow }, text) => {
      const wc = BrowserWindow.getAllWindows()[0].webContents;
      const f = wc.mainFrame.framesInSubtree.find((x) => x.url.includes('/apps/documenteditor/main/index'));
      return f.executeJavaScript(`(() => { window.editor.asc_AddText(${JSON.stringify(text)}); return window.editor.isDocumentModified(); })()`);
    }, t);
    const tabDirty = () => win.evaluate(() => !!document.querySelector('.tab.on.dirty'));
    await win.evaluate(() => { const c = document.querySelector('#autosave'); c.checked = true; c.dispatchEvent(new Event('change')); });
    await type('TYPEDONE ');
    await expect.poll(() => pandocParas(docx)[0], { timeout: 30000 }).toBe(`TYPEDONE ${PARAS[0]}`);
    await expect.poll(tabDirty, { timeout: 10000 }).toBe(false);
    await type('TYPEDTWO ');
    await expect.poll(tabDirty, { timeout: 10000 }).toBe(true);
    await expect.poll(() => pandocParas(docx)[0], { timeout: 30000 }).toBe(`TYPEDONE TYPEDTWO ${PARAS[0]}`);
    await expect.poll(tabDirty, { timeout: 10000 }).toBe(false);

    // Autosave off, unsaved typing, then an agent edit: the author's text is saved first as its own write.
    await win.evaluate(() => { const c = document.querySelector('#autosave'); c.checked = false; c.dispatchEvent(new Event('change')); });
    await expect.poll(() => win.evaluate(() => window.zapiskiEditor.settings.get().then((x) => x.autosave)), { timeout: 10000 }).toBe(false);
    await type('AUTHOR ');
    await expect.poll(tabDirty, { timeout: 10000 }).toBe(true);
    expect(pandocParas(docx)[0]).toBe(`TYPEDONE TYPEDTWO ${PARAS[0]}`); // not saved yet
    const r4 = await run('docx_replace_paragraph', { path: 'paper.docx', index: 4, oldText: PARAS[3], newText: 'Agent fourth.' });
    expect(r4.text).toMatch(/^Replaced paragraph 4/);
    expect(r4.authorSaves).toEqual(['paper.docx']);
    expect(pandocParas(docx)).toEqual([`TYPEDONE TYPEDTWO AUTHOR ${PARAS[0]}`, NEW_TEXT, PARAS[2], 'Agent fourth.']);
    expect(await tabDirty()).toBe(false);

    // A save whose disk write fails leaves the tab dirty (ONLYOFFICE is marked saved only after the write).
    await type('UNWRITTEN ');
    await expect.poll(tabDirty, { timeout: 10000 }).toBe(true);
    const saveNow = () => win.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true })));
    fs.chmodSync(docx, 0o444);
    await saveNow();
    await expect(win.locator('.notice.bad', { hasText: 'Could not save paper.docx' })).toHaveCount(1, { timeout: 30000 });
    expect(await tabDirty()).toBe(true);
    expect(pandocParas(docx)[0]).toBe(`TYPEDONE TYPEDTWO AUTHOR ${PARAS[0]}`);
    fs.chmodSync(docx, 0o644);
    await saveNow();
    await expect.poll(() => pandocParas(docx)[0], { timeout: 30000 }).toBe(`TYPEDONE TYPEDTWO AUTHOR UNWRITTEN ${PARAS[0]}`);
    await expect.poll(tabDirty, { timeout: 10000 }).toBe(false);

    if (process.env.ZAPISKI_E2E_SHOT) {
      await new Promise((res) => setTimeout(res, 1500));
      const png = await app.evaluate(async ({ BrowserWindow }) => (await BrowserWindow.getAllWindows()[0].webContents.capturePage()).toPNG().toString('base64'));
      fs.mkdirSync(path.dirname(process.env.ZAPISKI_E2E_SHOT), { recursive: true });
      fs.writeFileSync(process.env.ZAPISKI_E2E_SHOT, Buffer.from(png, 'base64'));
    }

    // A paragraph with a footnote reference: docx_read says so, and replacing it is refused (it would delete the note).
    fs.writeFileSync(path.join(tmp, 'notes.md'), 'Plain first.\n\nSecond with a note.[^1]\n\n[^1]: The note text.\n');
    const notes = path.join(folder, 'notes.docx');
    execFileSync('pandoc', [path.join(tmp, 'notes.md'), '-o', notes]);
    const notesBefore = fs.readFileSync(notes);
    const nread = await run('docx_read', { path: 'notes.docx' });
    expect(nread.text).toMatch(/^\[2\] \([^)]*\) \[contains: footnote reference\] Second with a note\.$/m);
    expect(nread.text).toMatch(/^\[1\] \([^)]*\) Plain first\.$/m);
    const nrep = await run('docx_replace_paragraph', { path: 'notes.docx', index: 2, oldText: 'Second with a note.', newText: 'Gone.' });
    expect(nrep.text).toMatch(/^Not replaced: paragraph 2 of notes\.docx contains footnote reference\./);
    expect(fs.readFileSync(notes).equals(notesBefore)).toBe(true);

    expect(await app.evaluate(() => globalThis.__remote)).toEqual([]);
    expect(stderr.join('')).not.toMatch(/Blocked a network request from ONLYOFFICE/);
  } finally {
    await app.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
