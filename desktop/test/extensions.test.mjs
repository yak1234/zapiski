import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {publicAddress,readLink} from '../src/agent/web.mjs';
import {skillTools} from '../src/agent/tools-skills.mjs';

test('read only supplied URLs and extract static HTML',async()=>{
  const u='https://example.org/hello';
  const fetch=async()=>({bytes:Buffer.from('<p>Hello &amp; world</p><script>no()</script>'),type:'text/html'});
  const result=await readLink(u,'read ('+u+')',0,fetch);
  assert.match(result,/Hello & world/);
  assert.doesNotMatch(result,/no\(\)/);
  await assert.rejects(readLink(u,'read '+u+'/longer',0,fetch),/exact/);
  for (const address of ['127.0.0.1','::1','169.254.169.254','::ffff:192.168.0.1','10.0.0.1']) {
    await assert.rejects(publicAddress(new URL(u),async()=>[{address}]),/private/);
  }
  await assert.rejects(publicAddress(new URL('file:///tmp/private')),/public/);
});

test('skill proposals require approval, persist and cannot overwrite', async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'skill-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  process.env.ZAPISKI_CONFIG_DIR=dir;
  let allow=false;
  const deps={approveAction:async()=>allow};
  const [list,create]=skillTools(deps,true);
  assert.equal(skillTools(deps,false).length,1);
  const args={name:'review-paper',description:'Review',instructions:'Read the paper.'};
  await assert.rejects(create.execute('',args),/declined/);
  allow=true;
  await create.execute('',args);
  assert.match((await list.execute()).content[0].text,/review-paper/);
  await assert.rejects(create.execute('',args),/exists/);
});
