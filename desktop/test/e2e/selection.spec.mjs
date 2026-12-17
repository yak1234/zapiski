import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { launch, tmpDir } from './helpers.mjs';

test('selection follows the active source, survives composer focus and clears', async () => {
  const tmp = tmpDir('zapiski-selection-');
  const folder = path.join(tmp,'project');
  fs.mkdirSync(folder);
  const source = 'The colonial press shaped public debate.';
  fs.writeFileSync(path.join(folder,'draft.tex'),source);
  fs.writeFileSync(path.join(folder,'notes.md'),'Notes');
  const {app,win} = await launch({folder, profile:path.join(tmp,'profile'), executablePath:process.env.ZAPISKI_APP_EXECUTABLE});
  try {
    const card = win.locator('#agent-selection');
    await win.locator('[data-path="draft.tex"]').first().click();
    await win.click('#toggle-agent');
    await win.locator('.cm-content').first().focus();
    await win.keyboard.press('Meta+a');
    await win.keyboard.press('Meta+l');
    await expect(win.locator('#agent-input')).toBeFocused();
    await expect(card).toBeVisible();
    await expect(card).toContainText(source);
    await expect(card).toContainText('6 words');
    await win.fill('#agent-input','Rewrite this');
    await expect(card).toContainText(source);
    if (process.env.ZSEL_SCREEN) await win.locator('.agent-composer').screenshot({path:'/tmp/zsel.png'});
    await win.locator('.tree-row[data-path="notes.md"]').click();
    await expect(card).toBeHidden();
    await win.locator('.tree-row[data-path="draft.tex"]').click();
    await expect(card).toContainText(source);
    await win.click('.selection-clear');
    await expect(card).toBeHidden();
    await expect(win.locator('#agent-input')).toHaveValue('Rewrite this');
    expect(fs.readFileSync(path.join(folder,'draft.tex'),'utf8')).toBe(source);
  } finally { await app.close(); fs.rmSync(tmp,{recursive:true,force:true}); }
});
