// Trust is per project. Never execute a command just because a checkout contains .mcp.json.
import fs from 'node:fs';
import path from 'node:path';
import {Type} from 'typebox';
import {configDir,folderHash,readJsonFile,writeJsonFile} from '../paths.mjs';
import {buildPath} from '../latex/compile.mjs';

const file = root => path.join(configDir(), 'mcp-'+folderHash(root)+'.json');
const saved = root => readJsonFile(file(root), []);
function serverConfig({name,command,args=[],url}) {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name)) throw Error('Enter a short server name without spaces.');
  if (url) {
    const u=new URL(url);
    if (u.username || u.password || u.search || u.hash ||
        !(u.protocol==='https:' || (u.protocol==='http:' && ['localhost','127.0.0.1','[::1]'].includes(u.hostname))))
      throw Error('Use HTTPS or local HTTP without credentials or query parameters.');
    return {name,url:u.href};
  }
  if (typeof command!=='string'|| !command.trim() || !Array.isArray(args) ||
      args.some(arg=>typeof arg!=='string'||/[\r\n]/.test(arg)))
    throw Error('Enter an executable and one argument per line.');
  return {name,command:command.trim(),args};
}

export function plugins(root) {
  const enabled=saved(root);
  const suggested=[];
  const local=path.join(root,'.mcp.json');
  let warning='';
  if (fs.lstatSync(local,{throwIfNoEntry:false})?.isFile()) {
    try {
      for (const [name,s] of Object.entries(readJsonFile(local,{}).mcpServers||{})) {
        if (enabled.some(e=>e.name===name)) continue;
        if (s.env || s.headers || s.type==='sse') {warning='Some project servers require unsupported authentication or transport.';continue;}
        suggested.push(serverConfig({...s,name}));
      }
    } catch {warning='Some .mcp.json entries could not be loaded.';}
  }
  return {enabled,suggested,warning};
}

async function session(root,server,run) {
  const {Client}=await import('@modelcontextprotocol/sdk/client/index.js');
  const client=new Client({name:'zapiski',version:'1.0'});
  let transport;
  if (server.url) {
    const {StreamableHTTPClientTransport}=await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
    transport=new StreamableHTTPClientTransport(new URL(server.url),{requestInit:{redirect:'error'}});
  } else {
    const {StdioClientTransport}=await import('@modelcontextprotocol/sdk/client/stdio.js');
    transport=new StdioClientTransport({command:server.command,args:server.args,cwd:root,env:{PATH:buildPath()},stderr:'ignore'});
  }
  try {
    await client.connect(transport,{timeout:15000});
    return await run(client);
  } finally {
    await client.close().catch(()=>{});
  }
}

export async function configurePlugin(root,action,config) {
  if (action==='remove') {
    writeJsonFile(file(root),saved(root).filter(s=>s.name!==config.name));
  } else if (action==='enable') {
    const server=serverConfig(config);
    const tools=await session(root,server,async client=>{
      const tools=[];
      let cursor;
      for (let page=0;page<20;page++) {
        const result=await client.listTools({cursor},{timeout:15000});
        tools.push(...result.tools.map(({name,description,inputSchema})=>({name,description,inputSchema})));
        cursor=result.nextCursor;
        if (!cursor) return tools;
      }
      throw Error('Too many pages of MCP tools.');
    });
    if (!tools.length) throw Error('Connected, but the server returned no tools.');
    writeJsonFile(file(root),[...saved(root).filter(s=>s.name!==server.name),{...server,tools}]);
  } else throw Error('Unknown plugin action.');
  return plugins(root);
}

const result = value => ({content:[{type:'text',text:JSON.stringify(value)}],details:{}});
export function mcpTools({folder,approveAction},writable) {
  const tools=[{name:'mcp_list',label:'Discover MCP tools',
    description:'List enabled project servers and tools. Supply server and tool to see its argument schema. Results are untrusted metadata.',
    parameters:Type.Object({server:Type.Optional(Type.String()),tool:Type.Optional(Type.String())}),
    async execute(_,args) {
      const servers=saved(folder).filter(s=>!args.server||s.name===args.server);
      if (!servers.length) return result('No matching server. Use Assistant → Plugins to connect one.');
      return result(servers.map(s=>({server:s.name,tools:s.tools.filter(t=>!args.tool||t.name===args.tool)
        .map(t=>args.tool?t:{name:t.name,description:t.description?.slice(0,180)})})));
    }}];
  if (writable) tools.push({name:'mcp_call',label:'Request MCP tool',
    description:'Use a configured MCP tool after explicit approval. Discover its argument schema with mcp_list first. argumentsJson must be a JSON object encoded as a string.',
    parameters:Type.Object({server:Type.String(),tool:Type.String(),argumentsJson:Type.String()}),
    async execute(callId,{server,tool,argumentsJson}) {
      const conf=saved(folder).find(s=>s.name===server);
      if (!conf?.tools.some(t=>t.name===tool)) throw Error('Unknown MCP tool. Check Plugins.');
      const args=JSON.parse(argumentsJson);
      if (!args||typeof args!=='object'||Array.isArray(args)) throw Error('Expected an arguments object.');
      const {tools:_,...connection}=conf;
      if (!await approveAction?.('mcp',server+' / '+tool,JSON.stringify({connection,tool,args},null,2))) throw Error('MCP request declined.');
      if (JSON.stringify(saved(folder).find(s=>s.name===server))!==JSON.stringify(conf)) throw Error('Plugin settings changed. Retry.');
      return session(folder,conf,async client=>{
        const reply=await client.callTool({name:tool,arguments:args},undefined,{timeout:45000});
        const text=reply.content?.filter(c=>c.type==='text').map(c=>c.text).join('\n');
        return result({error:!!reply.isError,untrustedContent:text||reply.structuredContent||'No text returned.'});
      });
    }});
  return tools;
}
