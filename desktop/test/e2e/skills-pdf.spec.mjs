import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { launch, recordSends, compileNow, tmpDir } from './helpers.mjs';
import os from 'node:os';

test('navigate a compiled PDF and manage writing commands', async () => {
  const tmp = tmpDir('zapiski-skills-');
  const folder = path.join(tmp, 'project');
  fs.mkdirSync(folder);
  if (process.env.ZAPISKI_SKILLS_LIVE) fs.cpSync(path.join(os.homedir(),'.config/zapiski/skills'),path.join(tmp,'config','skills'),{recursive:true});
  fs.writeFileSync(path.join(folder, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nIt is important to note that the crucial landscape has shifted.\n\\newpage\nAlgeria and the colonial press.\n\\newpage\nThird page.\n\\end{document}\n');
  const { app, win } = await launch({ folder, profile: path.join(tmp, 'profile'), executablePath: process.env.ZAPISKI_APP_EXECUTABLE });
  try {
    await recordSends(app);
    await win.locator('.tree-row[data-path="main.tex"]').click();
    expect((await compileNow(app, win)).ok).toBe(true);
    const pages = win.locator('.pdf-page');
    await expect(pages).toHaveCount(3);
    const width = async () => (await pages.first().boundingBox()).width;
    const before = await width();
    await win.click('.pdf-controls [data-action=in]');
    await expect.poll(width).toBeGreaterThan(before);
    await win.selectOption('select[aria-label="PDF zoom"]','page');
    await win.click('.pdf-controls [data-action=next]');
    await expect(win.locator('.pdf-number')).toHaveValue('2');
    await win.click('.pdf-controls [data-action=read]');
    await expect(win.locator('.pdf-pane.reading')).toBeVisible();
    await win.click('.pdf-controls [data-action=find]');
    await win.fill('[aria-label="Find in PDF"]','Algeria');
    await expect(win.locator('.pdf-find [role=status]')).toContainText('1/1');
    await expect.poll(() => win.evaluate(() => CSS.highlights.has('pdf-match'))).toBe(true);
    await win.keyboard.press('Escape');
    await win.keyboard.press('Escape');
    await win.click('#agent-skills');
    if (process.env.ZAPISKI_SKILLS_LIVE) await expect(win.locator('#skill-list')).toContainText('/yakub-writing-style');
    await win.click('#skill-new');
    await win.fill('#skill-name','review-test');
    await win.fill('#skill-description','Check the introduction');
    await win.fill('#skill-instructions','Identify the central claim.');
    await win.click('#skill-save');
    await expect(win.locator('#skill-info')).toContainText('Saved');
    await win.click('#skill-use');
    await expect(win.locator('#agent-input')).toHaveValue('/review-test ');
    if (process.env.ZAPISKI_SKILLS_LIVE) {
      await win.fill('#agent-input','/vale');
      await win.press('#agent-input','Enter');
      await expect(win.locator('.vale-finding').first()).toBeVisible();
    }
  } finally { await app.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
});
