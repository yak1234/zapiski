import {test,expect} from '@playwright/test';
import fs from 'node:fs';
import {launch,tmpDir} from './helpers.mjs';
test('navigate outline, quick open, search project text, restore tabs',async()=>{
  const root=tmpDir('navigate-'),folder=root+'/paper';
  fs.mkdirSync(folder);
  fs.writeFileSync(folder+'/paper.tex','\\section{First}\nHello\n\\subsection{Next}');
  fs.writeFileSync(folder+'/notes.md','# Notes');
  fs.writeFileSync(folder+'/paper.log','generated');
  const start=()=>launch({folder,profile:root+'/profile',executablePath:process.env.ZAPISKI_APP_EXECUTABLE});
  let {app,win}=await start();
  try {
    await win.click('[data-path="paper.tex"]');
    await expect(win.locator('[data-path="paper.log"]')).toHaveCount(0);
    await win.click('[data-side=outline]');
    await win.click('#outline [data-line="3"]');
    await expect(win.locator('#cursor-pos')).toContainText('Ln 3');
    await win.keyboard.press('Meta+p');
    await win.fill('#quick-query','notes');
    await win.press('#quick-query','Enter');
    await expect(win.locator('.tab.on')).toContainText('notes.md');
    await win.keyboard.press('Meta+Shift+f');
    await win.fill('#quick-query','? Hello');
    await win.click('#quick-list button');
    await expect(win.locator('#cursor-pos')).toContainText('Ln 2');
    await app.close();
    ({app,win}=await start());
    await expect(win.locator('.tab')).toHaveCount(2);
    await expect(win.locator('.tab.on')).toContainText('paper.tex');
    await expect(win.locator('#cursor-pos')).toContainText('Ln 2');
  } finally {await app.close();fs.rmSync(root,{recursive:true,force:true});}
});
