import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import {launch,tmpDir} from './helpers.mjs';

test('citation skill previews a project DOI without editing the bibliography', async () => {
  const tmp = tmpDir('zapiski-cite-');
  const folder = path.join(tmp,'project');
  fs.mkdirSync(folder);
  const entry = '@article{smith2020,author={Smith, John},title={Test paper},journal={Example},year={2020},doi={10.1234/example}}';
  fs.writeFileSync(path.join(folder,'refs.bib'),entry);
  const {app,win} = await launch({folder,profile:path.join(tmp,'profile'),executablePath:process.env.ZAPISKI_APP_EXECUTABLE});
  try {
    await win.fill('#agent-input','/cite');
    await expect(win.locator('#agent-menu')).toContainText('/cite');
    await expect.poll(() => app.evaluate(()=>globalThis.__zapiskiE2E.serverUrl())).toBeTruthy();
    const result = await app.evaluate(async ({app},folder)=>{
      const {citationTool} = await globalThis.__zapiskiE2E.import(app.getAppPath()+'/src/agent/tools-citation.mjs');
      const tool = citationTool({folder,baseUrl:globalThis.__zapiskiE2E.serverUrl()});
      return JSON.parse((await tool.execute('test',{source:'https://doi.org/10.1234/example',style:'apa'})).content[0].text);
    },folder);
    expect(result.existingFile).toBe('refs.bib');
    expect(result.citation).toBe('(Smith, 2020)');
    expect(fs.readFileSync(path.join(folder,'refs.bib'),'utf8')).toBe(entry);
  } finally {await app.close(); fs.rmSync(tmp,{recursive:true,force:true});}
});
