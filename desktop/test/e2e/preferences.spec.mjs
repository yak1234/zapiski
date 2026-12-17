import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { launch, tmpDir } from './helpers.mjs';

test('preview, cancel and persist editor settings without changing the draft', async () => {
  const tmp = tmpDir('zapiski-prefs-');
  const folder = path.join(tmp, 'project');
  fs.mkdirSync(folder);
  const src = String.raw`\section{Literature review}
% Primary sources
The period under study spans 1920–1954. \parencite{asseraf2019electric}
\begin{equation}
  x = \frac{a}{b}
\end{equation}`;
  fs.writeFileSync(path.join(folder, 'paper.tex'), src);
  fs.writeFileSync(path.join(folder, 'schema.json'), '{"title":"Corpus","count":42}');
  const { app, win } = await launch({ folder, profile: path.join(tmp, 'profile'), executablePath: process.env.ZAPISKI_APP_EXECUTABLE });
  try {
    await win.locator('.tree-row[data-path="paper.tex"]').click();
    const initial = await win.locator('.cm-editor').first().evaluate(e => getComputedStyle(e).backgroundColor);
    const page = name => win.click('#pi-dialog [data-page="' + name + '"]');
    await win.keyboard.press('Meta+,');
    await expect(win.locator('#pi-appearance')).toBeVisible();
    await win.selectOption('#pref-theme', 'helix');
    await page('editor');
    await win.fill('#pref-fontSize','16');
    await expect(win.locator('.cm-editor').first()).toHaveCSS('background-color','rgb(18, 26, 50)');
    if (process.env.PREF_SCREEN) await win.locator('#pi-dialog').screenshot({path:'/tmp/zpref-dialog.png'});
    await win.click('#pi-cancel');
    await expect(win.locator('.cm-editor').first()).toHaveCSS('background-color',initial);
    await win.click('#pi-settings');
    await win.selectOption('#pref-theme','helix');
    await page('editor');
    await win.fill('#pref-fontSize','15');
    await win.uncheck('#pref-wrap');
    await page('writing');
    await win.selectOption('#pref-compileMode','manual');
    await page('search');
    await win.selectOption('#pref-searchMode','meaning');
    await page('models');
    await expect(win.locator('#pi-directory')).toContainText('768');
    await win.click('#pi-save');
    await expect(win.locator('#pi-dialog')).toBeHidden();
    await expect(win.locator('.cm-editor').first()).toHaveCSS('font-size','15px');
    expect(await win.evaluate(() => window.zapiskiEditor.settings.get())).toMatchObject({theme:'helix',fontSize:15, wrap:false, compileMode:'manual', searchMode:'meaning'});
    await win.locator('.tree-row[data-path="schema.json"]').click();
    await expect(win.locator('.cm-content').first()).toContainText('Corpus');
    expect(await win.locator('.cm-content .cm-line span').count()).toBeGreaterThan(1);
    await win.locator('.tree-row[data-path="paper.tex"]').click();
    await expect(win.locator('.cm-content').first()).toContainText('Primary sources');
    expect(fs.readFileSync(path.join(folder,'paper.tex'),'utf8')).toBe(src);
  } finally { await app.close(); fs.rmSync(tmp, { recursive:true, force:true }); }
});
