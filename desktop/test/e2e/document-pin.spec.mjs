import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { launch, tmpDir } from './helpers.mjs';
import { zapiskiTools } from '../../src/agent/tools-zapiski.mjs';

test('Write selects an indexed source and retrieves passages only from that source', async () => {
  test.skip(!process.env.ZAPISKI_PIN_TEST, 'Requires a local library and running embedding models');
  const dir = tmpDir('zapiski-doc-pin-');
  const folder = path.join(dir, 'paper');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'sample.tex'), 'Sample');
  const { app, win } = await launch({folder, profile: path.join(dir, 'profile'), serveUserIndex:true, executablePath: process.env.ZAPISKI_APP_EXECUTABLE});
  try {
    await win.waitForSelector('#agent-document option:nth-child(2)', {state:'attached',timeout:20000});
    const docs = await win.evaluate(() => window.zapiskiEditor.literatureDocuments());
    const doc = docs.find(d => d.label.includes(process.env.ZAPISKI_PIN_TEST));
    expect(doc).toBeTruthy();
    await win.fill('#agent-input', 'Quote @' + doc.docid);
    await win.press('#agent-input', 'Enter');
    await expect(win.locator('#agent-document')).toHaveValue(doc.docid);
    const baseUrl = await app.evaluate(() => globalThis.__zapiskiE2E.serverUrl());
    const search = zapiskiTools({baseUrl, getDocument: () => doc}).find(t => t.name === 'search');
    for (const mode of ['search', 'query']) {
      const r = await search.execute('id', {query:process.env.ZAPISKI_PIN_QUERY || 'newspapers', mode, limit:4});
      console.log(mode, docs.length, r.details.results?.length, r.details.evidence?.length);
      if (!r.details.results) throw Error(r.content[0].text.slice(0,150));
      expect(r.details.evidence.length).toBeGreaterThan(0);
      expect(r.details.results.every(h => h.docid === doc.docid)).toBe(true);
    }
  } finally {
    await app.close();
    fs.rmSync(dir, {recursive:true,force:true});
  }
});
