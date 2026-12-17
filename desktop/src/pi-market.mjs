// Only import data. Never install dependencies, run lifecycle scripts or extract into a project.
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {gunzip} from 'node:zlib';
import {promisify} from 'node:util';
import tar from 'tar-stream';
import {parse} from 'yaml';
import {configDir,folderHash,readJsonFile,writeJsonFile} from './paths.mjs';

const registry='https://registry.npmjs.org';
const MiB=1024*1024;
const nameOK=n=>typeof n==='string' && n.length<=214 && /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i.test(n);
const tagged=m=>Array.isArray(m.keywords) && m.keywords.includes('pi-package');
const store=()=>path.join(configDir(),'pi-market.json');
const records=()=>readJsonFile(store(),[]);
const scopeId=(root,scope)=>{
  if(scope==='global') return 'global';
  if(scope==='project') return folderHash(root);
  throw Error('Choose an installation scope.');
};
const visible=(root,rows)=>{
  const id=folderHash(root);
  return rows.filter(r=>r.scope==='global'||r.scope===id);
};

export function installedCommands(root) {
  if(!root) return [];
  return visible(root,records()).filter(r=>r.enabled).flatMap(r=>
    r.commands.map(c=>({...c,source:r.name,version:r.version})));
}

async function request(url,limit=2*MiB) {
  const res=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(18000)});
  if(!res.ok) throw Error('npm returned HTTP '+res.status+'. Try again later.');
  const chunks=[];
  let bytes=0;
  for await(const chunk of res.body) {
    if((bytes+=chunk.length)>limit) throw Error('This package exceeds the download limit.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function searchPi(query='',page=0,get=request) {
  if(typeof query!=='string'||query.length>120||!Number.isSafeInteger(page)||page<0||page>500) throw Error('Invalid search.');
  const size=12;
  const params=new URLSearchParams({text:'keywords:pi-package '+query.trim(),size,from:size*page});
  const data=JSON.parse(await get(registry+'/-/v1/search?'+params));
  const rows=data.objects.map(o=>o.package).filter(m=>nameOK(m.name)&&tagged(m));
  return {more:(page+1)*size<data.total,items:rows.map(m=>({
    name:m.name,version:m.version,description:String(m.description||'').slice(0,250),
    publisher:m.publisher?.username||'',date:m.date?.slice(0,10),
    hints:(m.keywords||[]).filter(k=>typeof k==='string'&&/skill|prompt|theme|extension/i.test(k)).slice(0,3)
  }))};
}

function matches(file,patterns) {
  if(!Array.isArray(patterns)) return false;
  let included=false;
  for(const raw of patterns) {
    if(typeof raw!=='string'||raw.length>240||/[{}()]/.test(raw)) continue;
    const exclude=raw.startsWith('!');
    const p=raw.replace(/^!?(?:\.\/)?/,'').replace(/\/$/,'');
    if(!p||p==='.'||file===p||file.startsWith(p+'/')||path.matchesGlob(file,p)||
       path.matchesGlob(path.posix.dirname(file),p)) included=!exclude;
  }
  return included;
}

export function commandsFrom(files) {
  const manifest=JSON.parse(files.get('package.json'));
  const pi=manifest.pi??{skills:['skills'],prompts:['prompts']};
  const commands=[],skipped=[];
  const reserved=new Set(['new','compile','undo','skills','vale','cite']);
  if(pi.extensions?.length||[...files.keys()].some(f=>f.startsWith('extensions/'))) skipped.push('Executable Pi extensions');
  if(pi.themes?.length||[...files.keys()].some(f=>f.startsWith('themes/'))) skipped.push('Pi terminal themes');
  for(const [file,raw] of files) {
    if(!file.endsWith('.md')) continue;
    const skill=path.posix.basename(file)==='SKILL.md' && matches(file,pi.skills);
    if(!skill && !matches(file,pi.prompts)) continue;
    try {
      const header=/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw);
      const meta=header?parse(header[1],{schema:'failsafe',maxAliasCount:0}):{};
      const fallback=skill?path.posix.basename(path.posix.dirname(file)):path.posix.basename(file,'.md');
      const name=String(skill?(meta?.name||fallback):fallback).toLowerCase().replace(/[_. ]+/g,'-');
      let instructions=raw.slice(header?.[0].length||0).trim();
      if(!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)||name.length>64||!instructions||reserved.has(name)) throw Error();
      if(skill) {
        const prefix=path.posix.join(path.posix.dirname(file),'references')+'/';
        for(const [ref,body] of files) if(ref.startsWith(prefix)&&ref.endsWith('.md')) instructions+='\n\n'+ref+'\n'+body;
      }
      if(instructions.length>120000 || /\x00/.test(instructions)) throw Error();
      reserved.add(name);
      const description=typeof meta?.description==='string'?meta.description.slice(0,500):file;
      commands.push({name,description,instructions,kind:skill?'skill':'prompt',file});
    } catch {skipped.push(file);}
  }
  return {commands,skipped};
}

async function metadata(name,version,get) {
  if(!nameOK(name)||typeof version!=='string'||!/^(latest|\d+\.\d+\.\d+[-+.\w]*)$/.test(version)) throw Error('Invalid Pi package or version.');
  const meta=JSON.parse(await get(registry+'/'+encodeURIComponent(name)+'/'+version));
  if(!tagged(meta)||meta.name!==name||(version!=='latest'&&meta.version!==version)) throw Error('This release is not a matching Pi package.');
  return meta;
}

export async function resourceTypes(name,version,get=request) {
  const {pi}=await metadata(name,version,get);
  if(!pi) return ['Check archive'];
  const types=[];
  if(pi.skills?.length) types.push('Skills');
  if(pi.prompts?.length) types.push('Prompts');
  if(!types.length) types.push('No Markdown declared');
  return types;
}

export async function inspectPi(name,version='latest',get=request) {
  const meta=await metadata(name,version,get);
  const {tarball,integrity,unpackedSize}=meta.dist;
  if(new URL(tarball).origin!==registry||!/^sha512-[A-Za-z0-9+/]+=*$/.test(integrity)) throw Error('Expected a verified npm registry archive.');
  if(unpackedSize>32*MiB) throw Error('Package is larger than 32 MiB unpacked.');
  const bytes=await get(tarball,10*MiB);
  if('sha512-'+createHash('sha512').update(bytes).digest('base64')!==integrity) throw Error('Archive integrity check failed.');
  const archive=await promisify(gunzip)(bytes,{maxOutputLength:32*MiB});
  const files=new Map();
  const stream=tar.extract();
  stream.end(archive);
  let count=0;
  for await(const entry of stream) {
    const {name:key,type,size}=entry.header;
    if(++count>5000) throw Error('Too many files in package.');
    const file=key.slice(8);
    if(type!=='file'||!key.startsWith('package/')||file.includes('\\')||file.split('/').some(part=>!part||part==='..'||part==='.')||
       size>256*1024||!(file==='package.json'||file.endsWith('.md')||file.startsWith('extensions/')||file.startsWith('themes/'))) {
      entry.resume();continue;
    }
    const chunks=[];
    for await(const chunk of entry) chunks.push(chunk);
    if(files.has(file)) throw Error('Duplicate package resource.');
    files.set(file,Buffer.concat(chunks).toString('utf8'));
  }
  const manifest=JSON.parse(files.get('package.json')||'{}');
  if(manifest.name!==name||manifest.version!==meta.version) throw Error('Archive does not match its release.');
  const result=commandsFrom(files);
  if(JSON.stringify(result).length>4*MiB) throw Error('Package has too much prompt text to preview.');
  return {name,version:meta.version,integrity,...result};
}

// A per-window preview pins the exact bytes reviewed by the user. IPC never accepts command bodies.
export function marketplace(root,personalNames,inspect=inspectPi) {
  let pending, revision=0;
  function list() {
    return visible(root,records()).map(({name,version,scope,enabled,commands})=>({
      name,version,scope:scope==='global'?'global':'project',enabled,
      commands:commands.map(c=>c.name)
    }));
  }
  return async function market(action,args={}) {
    if(action==='types') return resourceTypes(args.name,args.version);
    if(action==='search') return searchPi(args.query,args.page);
    if(action==='list') return list();
    if(action==='preview') {
      const mine=++revision;
      const data=await inspect(args.name,args.version);
      if(mine!==revision) throw Error('Another preview was opened.');
      pending={...data,token:randomUUID()};
      return pending;
    }
    const scope=scopeId(root,args.scope);
    const rows=records();
    const same=r=>r.name===args.name&&r.scope===scope;
    const current=rows.find(same);
    const rest=rows.filter(r=>!same(r));
    if(action==='remove'&&current) {writeJsonFile(store(),rest);return list();}
    let next;
    if(action==='install'&&pending&&pending.token===args.token&&pending.name===args.name) {
      if(!Array.isArray(args.selected)) throw Error('Select commands from the preview.');
      const commands=pending.commands.filter(c=>args.selected.includes(c.name));
      if(!commands.length) throw Error('Select at least one command.');
      next={name:pending.name,version:pending.version,integrity:pending.integrity,scope,enabled:true,commands};
    } else if(action==='toggle'&&current) next={...current,enabled:!current.enabled};
    else throw Error('Reopen the package and review this version first.');
    if(next.enabled) {
      const used=new Set(personalNames());
      for(const other of rest) if(other.enabled&&(scope==='global'||other.scope==='global'||other.scope===scope))
        for(const c of other.commands) used.add(c.name);
      for(const c of next.commands) if(used.has(c.name)) throw Error('/'+c.name+' already exists. Deselect it or disable the other package.');
    }
    writeJsonFile(store(),[...rest,next]);
    pending=null;
    return list();
  };
}

export function expandPrompt(body,message) {
  const input=message.trim().replace(/^\/\S+\s*/,'');
  const args=[];
  for(let i=0;i<input.length;) {
    if(/\s/.test(input[i])) { i++; continue; }
    const start=i, quote=input[i];
    if(quote==='"'||quote==="'") {
      let arg='';
      i++;
      while(i<input.length && input[i]!==quote) {
        if(input[i]==='\\'&&input[i+1]===quote) i++;
        arg+=input[i++];
      }
      if(i<input.length) {args.push(arg); i++;continue;}
      i=start;
    }
    while(i<input.length&&!/\s/.test(input[i])) i++;
    args.push(input.slice(start,i));
  }
  const value=k=>k==='@'||k==='ARGUMENTS'?args.join(' '):args[Number(k)-1]||'';
  return body.replace(/\$(ARGUMENTS\b|@|\d+)|\$\{(@|\d+):-([^}]*)\}|\$\{@:(\d+)(?::(\d+))?\}/g,
    (_,key,k,fallback,start,len)=>{
      if(key) return value(key);
      if(k) return value(k)||fallback;
      const first=Math.max(0,Number(start)-1);
      return args.slice(first,len===undefined?undefined:first+Number(len)).join(' ');
    });
}
