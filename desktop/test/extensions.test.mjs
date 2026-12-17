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

import {configurePlugin,plugins,mcpTools} from '../src/agent/mcp.mjs';
test('MCP requires explicit enablement, project scope and approval on every call',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mcp-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  process.env.ZAPISKI_CONFIG_DIR=dir;
  const server={command:process.execPath,args:[path.resolve('test/fixtures/mcp.cjs')]};
  fs.writeFileSync(path.join(dir,'.mcp.json'),JSON.stringify({mcpServers:{local:server}}));
  const {enabled,suggested}=plugins(dir);
  assert.equal(enabled.length,0);
  assert.equal(suggested.length,1);
  const saved=await configurePlugin(dir,'enable',suggested[0]);
  assert.equal(saved.enabled[0].tools[0].name,'echo');
  assert.equal(plugins(os.tmpdir()).enabled.length,0);
  let allow=false;
  const deps={folder:dir,approveAction:async()=>allow};
  assert.equal(mcpTools(deps,false).length,1);
  const [list,call]=mcpTools(deps,true);
  const args={server:'local',tool:'echo',argumentsJson:'{"text":"works"}'};
  assert.match((await list.execute('',args)).content[0].text,/inputSchema/);
  await assert.rejects(call.execute('',args),/declined/);
  allow=true;
  assert.match((await call.execute('',args)).content[0].text,/works/);
  await configurePlugin(dir,'remove',{name:'local'});
  await assert.rejects(call.execute('',args),/Unknown/);
});

import http from 'node:http';
test('Streamable HTTP connection discovers and invokes a tool',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'http-mcp-'));
  process.env.ZAPISKI_CONFIG_DIR=root;
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const server=http.createServer(async(req,res)=>{
    if(req.method!=='POST'){res.writeHead(405);res.end();return;}
    let body='';
    for await (const chunk of req) body+=chunk;
    const {id,method,params}=JSON.parse(body);
    if(id==null){res.writeHead(202);res.end();return;}
    const result=method==='initialize'?{protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'http',version:'1'}}:
      method==='tools/list'?{tools:[{name:'read',inputSchema:{type:'object'}}]}:{content:[{type:'text',text:'ok-http'}]};
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify({jsonrpc:'2.0',id,result}));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const url='http://127.0.0.1:'+server.address().port+'/mcp';
  await configurePlugin(root,'enable',{name:'remote',url});
  const [,call]=mcpTools({folder:root,approveAction:async()=>true},true);
  assert.match((await call.execute('',{server:'remote',tool:'read',argumentsJson:'{}'})).content[0].text,/ok-http/);
});
