import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {launch,tmpDir} from './helpers.mjs';

test('packaged SQLite helper and copying a streamed reply', async () => {
  const tmp = tmpDir('zapiski-agent-copy-');
  const folder = path.join(tmp,'project');
  fs.mkdirSync(path.join(folder,'.repowise'),{recursive:true});
  const db = new DatabaseSync(path.join(folder,'.repowise','wiki.db'));
  db.exec("CREATE TABLE wiki_pages(title TEXT); INSERT INTO wiki_pages VALUES('How It Works')");
  db.close();
  const {app,win} = await launch({folder,profile:path.join(tmp,'profile'),executablePath:process.env.ZAPISKI_APP_EXECUTABLE});
  try {
    const result = await app.evaluate(async ({app}, folder) => {
      const {querySQLite} = await globalThis.__zapiskiE2E.import(app.getAppPath()+'/src/agent/sqlite-query.mjs');
      return querySQLite(folder,'.repowise/wiki.db','SELECT title FROM wiki_pages');
    },folder);
    expect(JSON.parse(result)).toEqual([{title:'How It Works'}]);
    const emit = delta => app.evaluate(({BrowserWindow},delta) => {
      BrowserWindow.getAllWindows()[0].webContents.send('editor:agent-event',{type:'text',delta});
    },delta);
    await win.evaluate(() => {
      // Leave the user's clipboard untouched.
      navigator.clipboard.writeText = async text => { window.copied = text; };
    });
    await emit('First **words**');
    await win.locator('.assistant strong').evaluate(node=>window.getSelection().selectAllChildren(node));
    await emit(' more');
    expect(await win.evaluate(()=>window.getSelection().toString())).toBe('words');
    await win.evaluate(()=>window.getSelection().removeAllRanges());
    await expect(win.locator('.assistant .md')).toContainText('more');
    await win.getByRole('button',{name:'Copy reply'}).click();
    expect(await win.evaluate(()=>window.copied)).toBe('First **words** more');
  } finally { await app.close(); fs.rmSync(tmp,{recursive:true,force:true}); }
});
