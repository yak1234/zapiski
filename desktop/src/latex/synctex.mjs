import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { buildPath } from './compile.mjs';

function run(args, pdfPath) {
  if (!fs.existsSync(pdfPath)) return Promise.reject(new Error(`synctex: PDF not found: ${pdfPath}`));
  return new Promise((resolve, reject) => {
    const p = spawn('synctex', args, { env: { ...process.env, PATH: buildPath() }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', (e) => reject(new Error(`Failed to start synctex: ${e.message}`)));
    p.on('close', (code) => {
      if (code !== 0) reject(new Error(`synctex ${args[0]} exited with ${code}:\n${out}${err}`));
      else resolve(out);
    });
  });
}

// Blocks of "Key:value" lines between "SyncTeX result begin" and "SyncTeX result end".
function parseBlocks(out) {
  const body = out.split(/SyncTeX result begin\r?\n/)[1];
  if (body === undefined || !/SyncTeX result end/.test(body)) return null;
  const blocks = [];
  let cur = null;
  for (const line of body.split(/\r?\n/)) {
    if (line.startsWith('SyncTeX result end')) break;
    const m = /^([A-Za-z]+):(.*)$/.exec(line);
    if (!m) continue;
    if (m[1] === 'Output' || (cur && m[1] in cur)) { cur = {}; blocks.push(cur); }
    if (!cur) { cur = {}; blocks.push(cur); }
    cur[m[1]] = m[2];
  }
  return blocks;
}

// `file` is relative to buildSrc (the shadow copy the compile runs in).
export async function forward({ pdfPath, buildSrc, file, line }) {
  const abs = path.isAbsolute(file) ? file : path.join(buildSrc, file);
  const out = await run(['view', '-i', `${line}:0:${abs}`, '-o', pdfPath], pdfPath);
  const b = parseBlocks(out);
  if (!b || !b.length || b[0].Page === undefined) return null;
  const r = b[0];
  return { page: Number(r.Page), x: Number(r.x), y: Number(r.y), w: Number(r.W), h: Number(r.H) };
}

export async function inverse({ pdfPath, buildSrc, page, x, y }) {
  const out = await run(['edit', '-o', `${page}:${x}:${y}:${pdfPath}`], pdfPath);
  const b = parseBlocks(out);
  if (!b || !b.length || !b[0].Input || !b[0].Line) return null;
  let input = b[0].Input;
  if (!path.isAbsolute(input)) input = path.join(buildSrc, input);
  const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  const rel = path.relative(real(buildSrc), real(input));
  if (rel === '' || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    throw new Error(`synctex resolved a file outside the build copy: ${b[0].Input}`);
  }
  return { file: rel, line: Number(b[0].Line) };
}
