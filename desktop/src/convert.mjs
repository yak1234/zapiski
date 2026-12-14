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

function runPandoc(args, { pandoc, cwd } = {}) {
  const bin = pandoc ?? pandocPath();
  if (!bin) return Promise.reject(new Error(PANDOC_MISSING));
  return new Promise((resolve, reject) => {
    execFile(bin, args, { cwd, env: { ...process.env, PATH: buildPath() }, maxBuffer: 1 << 30, encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err?.code === 'ENOENT') return reject(new Error(PANDOC_MISSING));
      if (err) return reject(new Error(`pandoc failed (${args.join(' ')}): ${(stderr || err.message).trim()}`));
      resolve({ stdout, stderr });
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

const warningLines = (stderr) => stderr.split('\n').map((l) => l.trim()).filter(Boolean);

// Returns {outPath, warnings}: warnings are pandoc's own messages (e.g. an image it could not find), never dropped.
// docx -> md extracts embedded images next to the output into <stem>_media/ (also checked against overwriting).
export async function convert(folder, rel, to, opts = {}) {
  const outRel = targetFor(rel, to);
  const src = resolveInside(folder, rel).abs;
  const out = resolveInside(folder, outRel).abs;
  if (!fs.existsSync(src)) throw new Error(`${rel} does not exist`);
  if (fs.existsSync(out)) throw new Error(`${outRel} already exists; not overwriting it. Move or delete it first.`);
  const from = sourceFormat(rel);
  const stem = path.basename(outRel, path.extname(outRel));
  const mediaName = `${stem}_media`;
  const mediaOut = path.join(path.dirname(out), mediaName);
  const extract = from === 'docx' && to === 'md';
  if (extract && fs.existsSync(mediaOut)) throw new Error(`${path.posix.join(path.posix.dirname(outRel), mediaName)} already exists; not overwriting it. Move or delete it first.`);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zapiski-pandoc-'));
  const tmp = path.join(tmpDir, `out.${to}`);
  let warnings;
  try {
    const args = ['-f', from, '-t', FORMATS[to], '--wrap=none', `--resource-path=${path.dirname(src)}`];
    if (to === 'tex') args.push('-s');
    if (extract) args.push(`--extract-media=${mediaName}`);
    args.push('-o', tmp, src);
    const { stderr } = await runPandoc(args, { ...opts, cwd: tmpDir });
    warnings = warningLines(stderr);
    try { fs.copyFileSync(tmp, out, fs.constants.COPYFILE_EXCL); } catch (e) {
      if (e.code === 'EEXIST') throw new Error(`${outRel} already exists; not overwriting it. Move or delete it first.`);
      throw e;
    }
    if (extract && fs.existsSync(path.join(tmpDir, mediaName))) {
      fs.cpSync(path.join(tmpDir, mediaName), mediaOut, { recursive: true, errorOnExist: true, force: false });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  return { outPath: outRel, warnings };
}

/**
 * Markdown text of a .docx, whole. Tracked changes and comments are shown (--track-changes=all). Embedded images
 * cannot be shown in text: a visible final line lists each one that is in the text but omitted here.
 */
export async function textView(folder, rel, opts = {}) {
  if (!rel.toLowerCase().endsWith('.docx')) throw new Error(`${rel} is not a .docx file; use read for text files.`);
  const src = resolveInside(folder, rel).abs;
  if (!fs.existsSync(src)) throw new Error(`${rel} does not exist`);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zapiski-pandoc-'));
  try {
    const { stdout } = await runPandoc(['-f', 'docx', '-t', 'markdown', '--wrap=none', '--track-changes=all', '--extract-media=media', src], { ...opts, cwd: tmpDir });
    const images = [];
    const walk = (dir, prefix) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const r = `${prefix}/${e.name}`;
        if (e.isDirectory()) walk(path.join(dir, e.name), r); else images.push(r);
      }
    };
    if (fs.existsSync(path.join(tmpDir, 'media'))) walk(path.join(tmpDir, 'media'), 'media');
    images.sort();
    return images.length
      ? `${stdout}\n\n[${images.length} image${images.length === 1 ? '' : 's'} omitted from this text view: ${images.join(', ')}]\n`
      : stdout;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
