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

test('disk edits refresh the live PDF without a manual build',async()=>{
  const root=tmpDir('refresh-'),folder=root+'/paper';
  fs.mkdirSync(folder);
  const write=word=>fs.writeFileSync(folder+'/paper.tex',String.raw`\documentclass{article}
\begin{document}
${word}
\end{document}`);
  write('Before');
  const {app,win}=await launch({folder,profile:root+'/profile',executablePath:process.env.ZAPISKI_APP_EXECUTABLE});
  try {
    await win.click('[data-path="paper.tex"]');
    await win.click('#pdf-compile');
    const text=win.locator('.pdf-page .textLayer').first();
    await expect(text).toContainText('Before',{timeout:15000});
    for (const word of ['After', 'Again']) {
      write(word);
      await expect(text).toContainText(word,{timeout:15000});
      await expect(win.locator('#notices')).not.toContainText('The PDF could not be shown');
    }
  } finally {await app.close();fs.rmSync(root,{recursive:true,force:true});}
});

test('search bibliography and insert a citation at the cursor',async()=>{
  const root=tmpDir('cite-'),folder=root+'/paper';
  fs.mkdirSync(folder);
  fs.writeFileSync(folder+'/paper.tex',String.raw`\addbibresource{refs.bib}`);
  fs.writeFileSync(folder+'/refs.bib','@book{example, title={History},year={2001}}');
  const {app,win}=await launch({folder,profile:root+'/profile',executablePath:process.env.ZAPISKI_APP_EXECUTABLE});
  try {
    await win.click('[data-path="paper.tex"]');
    await win.click('[data-side=references]');
    await win.fill('#ref-filter','history');
    await win.click('#ref-list button:text("Insert")');
    await expect(win.locator('.cm-content').first()).toContainText('\\parencite{example}');
  } finally {await app.close();fs.rmSync(root,{recursive:true,force:true});}
});

test('format text, count words and exit focus mode',async()=>{
  const root=tmpDir('write-'),folder=root+'/paper';
  fs.mkdirSync(folder);
  fs.writeFileSync(folder+'/notes.md','Two words');
  const {app,win}=await launch({folder,profile:root+'/profile',executablePath:process.env.ZAPISKI_APP_EXECUTABLE});
  try {
    await win.click('[data-path="notes.md"]');
    await expect(win.locator('#words')).toContainText('2 words');
    await win.locator('.cm-content').first().focus();
    await win.keyboard.press('Meta+a');
    await win.click('[data-format=bold]');
    await expect(win.locator('.cm-content').first()).toContainText('**Two words**');
    await win.click('#writing-focus');
    await expect(win.locator('#side')).toBeHidden();
    await win.keyboard.press('Escape');
    await expect(win.locator('#side')).toBeVisible();
    await win.keyboard.press('Meta+s');
  } finally {await app.close();fs.rmSync(root,{recursive:true,force:true});}
});
