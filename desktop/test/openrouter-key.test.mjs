import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createModels} from '@earendil-works/pi-ai/models';
import {openrouterProvider} from '@earendil-works/pi-ai/providers/openrouter';
import {agentAuth, initializeKeyStore, keySettings, KEY_VARIABLE} from '../src/openrouter-key.mjs';

test('an existing Pi model uses saved keys before environment and responds to rotation',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'openrouter-'));
  const previous=process.env[KEY_VARIABLE];
  t.after(()=>{
    fs.rmSync(dir,{recursive:true,force:true});
    if(previous===undefined) delete process.env[KEY_VARIABLE]; else process.env[KEY_VARIABLE]=previous;
  });
  process.env[KEY_VARIABLE]='fallback';
  const storage={isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>b.toString()};
  initializeKeyStore(storage,dir);
  const models=createModels({authContext:agentAuth});
  models.setProvider(openrouterProvider());
  const get=async()=> (await models.getAuth('openrouter'))?.auth.apiKey;
  assert.equal(await get(),'fallback');
  keySettings('save',' first ');
  assert.equal(await get(),'first');
  keySettings('save','second');
  assert.equal(await get(),'second');
  assert.equal(process.env[KEY_VARIABLE],'fallback');
  storage.isEncryptionAvailable=()=>false;
  assert.throws(()=>keySettings('save','third'),/unavailable/);
  assert.equal(await get(),'second');
  keySettings('remove');
  assert.equal(await get(),'fallback');
  delete process.env[KEY_VARIABLE];
  assert.equal(await get(),undefined);
});
