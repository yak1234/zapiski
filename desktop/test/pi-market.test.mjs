import test from 'node:test';
import assert from 'node:assert/strict';
import tar from 'tar-stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {gzipSync} from 'node:zlib';
import {createHash} from 'node:crypto';
import {commandsFrom,expandPrompt,inspectPi,marketplace,searchPi} from '../src/pi-market.mjs';
import {listSkills,withSkill} from '../src/skills.mjs';

const name='@example/checks';
const version='1.2.0';
const example='---\nname: check-facts\ndescription: Check claims\n---\nFind evidence.';
test('only tagged search results from npm are offered',async()=>{
  const result=await searchPi('foo & bar',1,async url=>{
    assert.equal(new URL(url).searchParams.get('text'),'keywords:pi-package foo & bar');
    return JSON.stringify({total:30,objects:[{package:{name,keywords:['pi-package'],version}},{package:{name:'other'}}]});
  });
  assert.deepEqual(result.items.map(i=>i.name),[name]);
  assert.ok(result.more);
});

test('checked archive imports only declared Markdown files and never follows links',async()=>{
  const pack=tar.pack();
  const manifest={name,version,pi:{skills:['./skills'],prompts:['./templates/*.md','!templates/private.md'],extensions:['./index.ts']}};
  pack.entry({name:'package/package.json'},JSON.stringify(manifest));
  pack.entry({name:'package/skills/check-facts/SKILL.md'},example);
  pack.entry({name:'package/skills/check-facts/references/example.md'},'Reviewed reference');
  pack.entry({name:'package/templates/outline.md'},'Summarize $@');
  pack.entry({name:'package/templates/private.md'},'Skip');
  pack.entry({name:'package/templates/link.md',type:'symlink',linkname:'/tmp/outside.md'});
  pack.entry({name:'package/templates/../oops.md'},'Skip');
  pack.entry({name:'package/index.ts'},'throw Error("do not run")');
  pack.finalize();
  const chunks=[];
  for await(const c of pack) chunks.push(c);
  const bytes=gzipSync(Buffer.concat(chunks));
  const dist={integrity:'sha512-'+createHash('sha512').update(bytes).digest('base64'),tarball:'https://registry.npmjs.org/test.tgz'};
  const get=async url=>url.endsWith('.tgz')?bytes:JSON.stringify({...manifest,keywords:['pi-package'],dist});
  const info=await inspectPi(name,version,get);
  assert.deepEqual(info.commands.map(c=>c.name),['check-facts','outline']);
  assert.match(info.commands[0].instructions,/Reviewed reference/);
  assert.match(info.skipped[0],/extensions/);
  dist.integrity='sha512-AAAA';
  await assert.rejects(inspectPi(name,version,get),/integrity/);
  dist.tarball='https://example.com/file';
  await assert.rejects(inspectPi(name,version,get),/archive/);
});

test('prompt arguments, quoted phrases and defaults are substituted once',()=>{
  const tpl='$1|$2|$@|$ARGUMENTS|${3:-missing}|${@:2:1}';
  assert.equal(expandPrompt(tpl,'/cmd "hello world" $1'),'hello world|$1|hello world $1|hello world $1|missing|$1');
  assert.equal(expandPrompt('${@:-none}','/cmd'),'none');
});

test('project installs, updates, disabled commands and conflict handling',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pi-market-'));
  process.env.ZAPISKI_CONFIG_DIR=dir;
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const other=path.join(dir,'other');
  fs.mkdirSync(other);
  const commands=commandsFrom(new Map([['package.json','{}'],['skills/check-facts/SKILL.md',example],['prompts/outline.md','Explain $1']])).commands;
  const market=marketplace(dir,()=>['outline'],async(name,version)=>({commands,name,version}));
  const args={name,scope:'project',selected:['check-facts'],version};
  await assert.rejects(market('install',args),/review/);
  const preview=await market('preview',args);
  args.token=preview.token;
  await assert.rejects(market('install',{...args,selected:['outline']}),/exists/);
  await market('install',args);
  assert.ok(listSkills(dir).some(s=>s.name==='check-facts'));
  assert.ok(!listSkills(other).some(s=>s.name==='check-facts'));
  assert.equal(withSkill({skillName:'check-facts'},dir).skillInstructions,'Find evidence.');
  await market('toggle',args);
  assert.ok(!listSkills(dir).some(s=>s.name==='check-facts'));
  const update=await market('preview',{...args,version:'2.0.0'});
  await market('install',{...args,token:update.token});
  assert.equal((await market('list'))[0].version,'2.0.0');
  await market('remove',args);
  const latest=await market('preview',args);
  await market('install',{...args,token:latest.token,scope:'global'});
  assert.ok(listSkills(other).some(s=>s.name==='check-facts'));
});

test('marketplace distinguishes skill declarations from executable extensions',async()=>{
  const {resourceTypes}=await import('../src/pi-market.mjs');
  const fetchMeta=pi=>async()=>JSON.stringify({name,version,keywords:['pi-package'],pi});
  assert.deepEqual(await resourceTypes(name,version,fetchMeta({extensions:['index.ts']})),['No Markdown declared']);
  assert.deepEqual(await resourceTypes(name,version,fetchMeta({skills:['skills'],prompts:['prompts']})),['Skills','Prompts']);
});
