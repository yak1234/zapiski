import {test,expect} from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import {launch,tmpDir} from './helpers.mjs';

test('Appearance and search preferences follow the user across all views',async () => {
  const dir=tmpDir('zapiski-appearance-'), folder=path.join(dir,'paper');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder,'draft.tex'),'Original draft');
  const {app,win}=await launch({folder,profile:path.join(dir,'profile'),executablePath:process.env.ZAPISKI_APP_EXECUTABLE});
  try {
    await win.click('.tree-row[data-path="draft.tex"]');
    await expect(win.locator('.cm-content')).toContainText('Original draft');
    await win.locator('.cm-content').focus();
    await win.keyboard.insertText('Working copy ');
    await expect(win.locator('.cm-content')).toContainText('Working copy');
    await win.click('#pi-settings');
    await win.selectOption('#pref-theme','helix');
    await win.click('#pi-save');
    const next = app.context().waitForEvent('page');
    await win.click('[data-view=reader]');
    const lib = await next;
    await expect(lib.locator('body')).toHaveCSS('background-color','rgb(25, 32, 58)');
    for (const tab of ['reader','nlp','collections','search']) {
      await lib.click('[data-view='+tab+']');
      await lib.click('#pi-settings');
      await expect(lib.locator('#pref-theme')).toHaveValue('helix');
      await expect(lib.locator('#pi-shell')).toHaveCount(0);
      await lib.click('#pi-cancel');
    }
    await lib.fill('#s-query','Algeria');
    await lib.keyboard.press('Meta+,');
    await lib.selectOption('#pref-theme','light');
    await expect(lib.locator('body')).toHaveCSS('background-color','rgb(244, 243, 239)');
    await lib.click('#pi-cancel');
    await expect(lib.locator('body')).toHaveCSS('background-color','rgb(25, 32, 58)');
    await lib.click('#pi-settings');
    await lib.selectOption('#pref-theme','nord');
    await lib.fill('#pref-readingSize','23');
    await lib.click('[data-page=search]');
    await lib.selectOption('#pref-searchMode','keyword');
    await lib.fill('#pref-searchLimit','12');
    await lib.click('[data-page=models]');
    await expect(lib.locator('#pi-directory')).toContainText('768');
    await lib.click('#pi-save');
    await expect(lib.locator('#s-query')).toHaveValue('Algeria');
    await expect(lib.locator('#s-limit')).toHaveValue('12');
    await expect(lib.locator('[data-mode=keyword]')).toHaveClass(/on/);
    await lib.click('nav [data-write]');
    await expect(win.locator('body')).toHaveCSS('background-color','rgb(46, 52, 64)');
    await expect(win.locator('.cm-content')).toContainText('Working copy');
    await win.click('#pi-settings');
    await expect(win.locator('#pref-readingSize')).toHaveValue('23');
    await expect(win.locator('#pref-searchLimit')).toHaveValue('12');
    await win.selectOption('#pref-theme','dark');
    await win.click('#pi-save');
    await win.click('[data-view=search]');
    await expect(lib.locator('body')).toHaveCSS('background-color','rgb(27, 27, 26)');
    await expect(lib.locator('#s-query')).toHaveValue('Algeria');
  } finally {await app.close();fs.rmSync(dir,{recursive:true,force:true});}
});
