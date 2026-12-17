import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { launch, tmpDir } from './helpers.mjs';

test('shell list preview, full access and reset persist per folder', async () => {
  const tmp = tmpDir('zapiski-shell-');
  const folder = path.join(tmp,'project');
  fs.mkdirSync(folder);
  const {app,win} = await launch({folder,profile:path.join(tmp,'profile'),executablePath:process.env.ZAPISKI_APP_EXECUTABLE});
  try {
    const open = async () => {
      await win.click('#pi-settings');
      await win.click('[data-page="shell"]');
    };
    await open();
    await win.selectOption('#pi-access','list');
    const rows = win.locator('#pi-rules input');
    await rows.first().fill('git status *');
    await win.fill('#pi-try','git status --short');
    await expect(win.locator('#pi-result')).toContainText('Allowed');
    await win.fill('#pi-try','git status; touch unwanted');
    await expect(win.locator('#pi-result')).toContainText('Blocked');
    expect(fs.existsSync(path.join(folder,'unwanted'))).toBe(false);
    await win.click('#pi-save');
    await open();
    await expect(rows.first()).toHaveValue('git status *');
    await win.click('#pi-add-rule');
    await rows.last().fill('*');
    await expect(win.locator('#pi-warning')).toContainText('Full Bash access');
    await win.click('#pi-save');
    await expect(win.locator('.agent-mode-hint')).toContainText('Full shell access');
    await open();
    await expect(win.locator('#pi-access')).toHaveValue('full');
    await win.selectOption('#pi-access','list');
    await expect(rows).toHaveCount(1);
    await win.click('#pi-rules button');
    await expect(rows).toHaveCount(0);
    await win.click('#pi-reset');
    await win.click('#pi-save');
    await open();
    await expect(win.locator('#pi-access')).toHaveValue('default');
  } finally {await app.close(); fs.rmSync(tmp,{recursive:true,force:true});}
});
