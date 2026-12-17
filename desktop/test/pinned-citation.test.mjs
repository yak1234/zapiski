import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pinnedContext, projectSource, citationTool} from '../src/agent/tools-citation.mjs';
import {userContent} from '../src/agent/prompts.mjs';

test('a stale pin follows the open bibliography without treating a proposed key as usable', async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(),'z-pin-'));
  t.after(()=>fs.rmSync(folder,{recursive:true,force:true}));
  fs.writeFileSync(path.join(folder,'refs.bib'),'');
  const pin = {docid:'#3574d0',citekey:null};
  const opts = {folder,buffers:new Map(),baseUrl:'http://localhost',getDocument:()=>pin};
  const doc = {...pin,title:'Colonial Press',meta:{meta_year:2026,meta_doi:'10.1234/test'}};
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    const route = new URL(url).pathname;
    if (route === '/api/document') return Response.json(doc);
    if (route === '/api/bibtex') return Response.json({key:'proposed'});
    assert.equal(route,'/api/citation');
    const body = JSON.parse(init.body);
    assert.equal(body.source,'@projectKey');
    assert.match(body.entry,/pages/);
    return Response.json({key:'projectKey'});
  });
  const first = await pinnedContext(pin,opts);
  assert.equal(first.proposedKey,'proposed');
  assert.equal(first.citekey,undefined);
  assert.match(userContent('cite it',{literatureDocument:first}),/format_citation/);
  opts.buffers.set('refs.bib','@article{projectKey,title={Colonial Press},year={2026},doi={10.1234/test},pages={817--823}}');
  assert.equal((await pinnedContext(pin,opts)).citekey,'projectKey');
  const tool = citationTool(opts);
  assert.equal((await tool.execute('x',{source:pin.docid})).details.key,'projectKey');
  await assert.rejects(tool.execute('x',{source:'#other'}),/selected document/);
  const row = {key:'test',title:doc.title,year:2026,doi:doc.meta.meta_doi};
  assert.equal(projectSource([{...row,year:2025}],doc),undefined);
  assert.equal(projectSource([{...row,doi:'10.1234/other'}],doc),undefined);
  assert.throws(()=>projectSource([row,row],doc),/Ambiguous/);
});
