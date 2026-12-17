// Private, user-created Markdown skills shared across writing folders.
import {installedCommands,expandPrompt} from './pi-market.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { parse, stringify } from 'yaml';
import { configDir } from './paths.mjs';
import { buildPath } from './latex/compile.mjs';

const root = () => path.join(configDir(), 'skills');
const names = /^[a-z0-9]+(-[a-z0-9]+)*$/;
function folder(name) {
  if (typeof name !== 'string' || !names.test(name) || name.length > 64 || ['new','compile','undo','skills'].includes(name))
    throw Error('Use a unique command name with lowercase letters, numbers and single hyphens.');
  const dir = path.join(root(), name);
  if (fs.existsSync(dir) && !fs.lstatSync(dir).isDirectory()) throw Error('Use a local skill directory.');
  return dir;
}
function read(file) {
  if (!fs.lstatSync(file).isFile()) throw Error('Expected a local Markdown file.');
  return fs.readFileSync(file,'utf8');
}
export function readSkill(name,rootFolder) {
  if (rootFolder && name!=='cite' && !fs.existsSync(path.join(folder(name),'SKILL.md'))) {
    const item=installedCommands(rootFolder).find(c=>c.name===name);
    if(item) return item;
  }
  const file = path.join(folder(name), 'SKILL.md');
  const content = read(name === 'cite' && !fs.existsSync(file)
    ? path.join(import.meta.dirname, '..', 'skills', 'cite', 'SKILL.md') : file);
  const match = /^---\r?\n([\s\S]+?)\r?\n---\r?\n([\s\S]*)$/.exec(content);
  if (!match) throw Error('Invalid SKILL.md header.');
  const meta = parse(match[1]);
  if (meta.name !== name || typeof meta.description !== 'string') throw Error('Invalid skill metadata.');
  return { name, description: meta.description, instructions:match[2].trim(), header:match[1] };
}
export function listSkills(rootFolder) {

  const rows = [];
  for (const entry of fs.existsSync(root()) ? fs.readdirSync(root(), {withFileTypes:true}) : []) {
    if (!entry.isDirectory() || !names.test(entry.name)) continue;
    try {
      const {name,description} = readSkill(entry.name);
      rows.push({name,description});
    } catch { /* A malformed skill must not hide the others. */ }
  }
  if (!fs.existsSync(path.join(root(), 'cite'))) {
    const {name,description} = readSkill('cite');
    rows.push({name,description});
  }
  const used = new Set(rows.map(row=>row.name));
  for (const {name,description,source} of installedCommands(rootFolder)) {
    if (!used.has(name)) rows.push({name,description,source});
  }
  return rows.sort((a,b) => a.name.localeCompare(b.name));
}

export function saveSkill({ name, description, instructions, create }) {
  const dir = folder(name);
  if (create && name === 'cite') throw Error('That command already exists. Edit it in Skills.');
  if (name === 'vale') throw Error('Vale is a local command.');
  if (!description?.trim() || !instructions?.trim()) throw Error('Enter a description and instructions.');
  const meta = create ? {} : parse(readSkill(name).header);
  const header = stringify({...meta, name, description:description.trim()}, {lineWidth:0});
  const text = '---\n' + header + '---\n\n' + instructions.trim() + '\n';
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const file = path.join(dir,'SKILL.md');
  if (create) {
    try { fs.writeFileSync(file,text,{flag:'wx',mode:0o600}); }
    catch (err) { if (err.code === 'EEXIST') throw Error('That command already exists. Choose a different name.'); throw err; }
  } else {
    const temp = path.join(dir,'.save-' + crypto.randomUUID());
    fs.writeFileSync(temp,text,{flag:'wx',mode:0o600});
    fs.renameSync(temp,file);
  }
  return listSkills();
}

export function withSkill(context,rootFolder,message="") {
  const name = context?.skillName;
  if (!name) return context;
  if (name === 'vale') throw Error('Use the local Vale command.');
  const skill = readSkill(name,rootFolder);
  if (skill.source) {
    let instructions=skill.instructions;
    if (skill.kind==='prompt') {
      instructions=expandPrompt(instructions,message);
      for (const dep of installedCommands(rootFolder)) {
        if (dep.source===skill.source && dep.kind==='skill' && skill.instructions.includes(dep.name+' skill'))
          instructions+='\n\n'+dep.instructions;
      }
    }
    return {...context,skillInstructions:instructions};
  }
  const refs = path.join(folder(name),'references');
  const parts = [skill.instructions];
  if (fs.existsSync(refs) && fs.lstatSync(refs).isDirectory()) {
    for (const entry of fs.readdirSync(refs,{withFileTypes:true})) {
      if (entry.isFile() && entry.name.endsWith('.md')) parts.push('references/' + entry.name + '\n' + read(path.join(refs,entry.name)));
    }
  }
  return {...context, skillInstructions:parts.join('\n\n')};
}

export function checkVale({text, file}) {
  if (typeof text !== 'string' || !text.trim()) throw Error('Select text or open a text document first.');
  const dir = folder('vale');
  const config = path.join(dir,'.vale.ini');
  if (!fs.existsSync(config)) throw Error('The local Vale skill needs a .vale.ini configuration.');
  const ext = /\.tex$/i.test(file) ? '.tex' : '.md';
  return new Promise((resolve,reject) => {
    const proc = execFile('vale',['--config='+config,'--output=JSON','--no-exit','--ext='+ext],
      {cwd:dir,env:{...process.env, PATH:buildPath()}, timeout:60000, maxBuffer:32*1024*1024}, (error,stdout,stderr) => {
        if (error) return reject(Error(error.code === 'ENOENT' ? 'Install Vale to check your writing.' : stderr || error.message));
        try { resolve(Object.values(JSON.parse(stdout)).flat().sort((a,b) => a.Line - b.Line)); }
        catch { reject(Error('Vale could not return style results. Check its configuration.')); }
      });
    proc.stdin.on('error',reject);
    proc.stdin.end(text);
  });
}
