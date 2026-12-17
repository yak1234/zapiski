import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { launch, tmpDir } from './helpers.mjs';
import { createTwoFilesPatch } from 'diff';

test('Write review shows word-level changes and resolves accept, reject and Escape', async () => {
  const tmp = tmpDir('zapiski-review-');
  const folder = path.join(tmp,'project');
  fs.mkdirSync(folder);
  const {app,win} = await launch({folder, profile:path.join(tmp,'profile'), executablePath:process.env.ZAPISKI_APP_EXECUTABLE});
  try {
    await expect(win.locator('#agent-mode')).toHaveValue('agent');
    await win.selectOption('#agent-mode','ask');
    await expect(win.locator('.agent-mode-hint')).toContainText('Read-only');
    await win.selectOption('#agent-mode','agent');
    const before = 'The press was widely read.\n', after = 'The press was widely circulated.\n';
    const proposal = {path:'paper.tex',target:'buffer',chatId:'demo',added:1,removed:1,patch:createTwoFilesPatch('a/paper.tex','b/paper.tex',before,after)};
    for (const action of ['reject','escape','accept']) {
      const decision = app.evaluate((_,{folder,proposal}) => globalThis.__zapiskiE2E.session(folder).reviewEdit(proposal),{folder,proposal});
      await expect(win.locator('#agent-review')).toBeVisible();
      await expect(win.locator('#agent-review .del mark')).toHaveText('read');
      await expect(win.locator('#agent-review .add mark')).toHaveText('circulated');
      if (process.env.ZAPISKI_REVIEW_SCREEN && action === 'reject') await win.locator('#agent-review').screenshot({ path:'/tmp/zreview.png' });
      if (action === 'escape') await win.keyboard.press('Escape');
      else await win.click('#review-'+action);
      expect(await decision).toBe(action==='accept');
    }
  } finally { await app.close(); fs.rmSync(tmp,{recursive:true,force:true}); }
});
