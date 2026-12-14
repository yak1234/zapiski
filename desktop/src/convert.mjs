// Pandoc conversion between .docx, .md and .tex, next to the source file. Never overwrites: an existing target is
// an error naming it. pandoc is found with the same PATH the LaTeX compiler uses (a Finder-launched app has a minimal
// PATH). textView gives the agent a Markdown view of a .docx for quoting (docx_read, through ONLYOFFICE, is for editing).
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildPath } from './latex/compile.mjs';
import { resolveInside } from './paths.mjs';

export const PANDOC_MISSING = 'pandoc is not installed (or not on PATH). Install it with: brew install pandoc';
const FORMATS = { md: 'markdown', tex: 'latex', docx: 'docx' };
const EXT_FORMAT = { '.md': 'markdown', '.markdown': 'markdown', '.tex': 'latex', '.docx': 'docx' };

export function pandocPath(PATH = buildPath()) {
  for (const dir of PATH.split(path.delimiter)) {
    const p = path.join(dir, 'pandoc');
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch { /* next */ }
  }
  return null;
}

function runPandoc(args, { pandoc } = {}) {
  const bin = pandoc ?? pandocPath();
  if (!bin) return Promise.reject(new Error(PANDOC_MISSING));
  return new Promise((resolve, reject) => {
    execFile(bin, args, { env: { ...process.env, PATH: buildPath() }, maxBuffer: 1 << 30, encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err?.code === 'ENOENT') return reject(new Error(PANDOC_MISSING));
      if (err) return reject(new Error(`pandoc failed (${args.join(' ')}): ${(stderr || err.message).trim()}`));
      resolve(stdout);
    });
  });
}

function sourceFormat(rel) {
  const ext = path.extname(rel).toLowerCase();
  const f = EXT_FORMAT[ext];
  if (!f) throw new Error(`cannot convert from ${path.extname(rel) || rel}: pandoc conversion takes .md, .tex or .docx files`);
  return f;
}

/** The folder-relative path convert() would write, or an error for a bad source/target. */
export function targetFor(rel, to) {
  if (!FORMATS[to]) throw new Error(`convert target must be md, tex or docx; got ${JSON.stringify(to)}`);
  const from = sourceFormat(rel);
  if (from === FORMATS[to]) throw new Error(`${rel} is already a ${to} file`);
  return rel.slice(0, rel.length - path.extname(rel).length) + '.' + to;
}

export async function convert(folder, rel, to, opts = {}) {
  const outRel = targetFor(rel, to);
  const src = resolveInside(folder, rel).abs;
  const out = resolveInside(folder, outRel).abs;
  if (!fs.existsSync(src)) throw new Error(`${rel} does not exist`);
  if (fs.existsSync(out)) throw new Error(`${outRel} already exists; not overwriting it. Move or delete it first.`);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zapiski-pandoc-'));
  const tmp = path.join(tmpDir, `out.${to}`);
  try {
    const args = ['-f', sourceFormat(rel), '-t', FORMATS[to], '--wrap=none'];
    if (to === 'tex') args.push('-s');
    args.push('-o', tmp, src);
    await runPandoc(args, opts);
    try { fs.copyFileSync(tmp, out, fs.constants.COPYFILE_EXCL); } catch (e) {
      if (e.code === 'EEXIST') throw new Error(`${outRel} already exists; not overwriting it. Move or delete it first.`);
      throw e;
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  return { outPath: outRel };
}

/** Markdown text of a .docx, whole. */
export async function textView(folder, rel, opts = {}) {
  if (!rel.toLowerCase().endsWith('.docx')) throw new Error(`${rel} is not a .docx file; use read for text files.`);
  const src = resolveInside(folder, rel).abs;
  if (!fs.existsSync(src)) throw new Error(`${rel} does not exist`);
  return runPandoc(['-f', 'docx', '-t', 'markdown', '--wrap=none', src], opts);
}
