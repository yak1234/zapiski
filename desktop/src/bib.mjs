import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initSync, parse } from '@retorquere/bibtex-parser';

const SKIP = new Set(['.git', 'node_modules']);
let ready = false;

// The package's async init() fetches the wasm over a URL, which Node and Electron's main
// process cannot do for file paths; load the bytes ourselves.
function ensureInit() {
  if (ready) return;
  const dir = path.dirname(fileURLToPath(import.meta.resolve('@retorquere/bibtex-parser')));
  initSync({ module: fs.readFileSync(path.join(dir, 'bibtex_parser_bg.wasm')) });
  ready = true;
}

function findBibFiles(root) {
  const out = [];
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP.has(e.name)) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && e.name.toLowerCase().endsWith('.bib')) out.push(p);
    }
  })(root);
  return out.sort();
}

const lineAt = (text, offset) => text.slice(0, offset).split('\n').length;

export class BibError extends Error {
  constructor(errors) {
    super(errors.map((e) => `${e.file}:${e.line}: ${e.message}`).join('\n'));
    this.name = 'BibError';
    this.errors = errors;
  }
}

// Throws BibError (naming file and line of every malformed entry) rather than skipping them.
export async function bibKeys(folder, {includeEntries = false, buffers} = {}) {
  ensureInit();
  const root = fs.realpathSync(folder);
  const keys = [];
  const errors = [];
  for (const abs of findBibFiles(root)) {
    const rel = path.relative(root, abs);
    const text = buffers?.get(rel) ?? fs.readFileSync(abs, 'utf8');
    const lib = parse(text);
    for (const err of lib.errors) {
      const at = err.input ? text.indexOf(err.input) : -1;
      errors.push({ file: rel, line: at >= 0 ? lineAt(text, at) : null, message: err.error });
    }
    for (const e of lib.entries) {
      if (!e.input) continue; // the parser's placeholder for an entry it reported as an error
      const f = e.fields;
      // verbatim: the parser's own title field is sentence-cased, which would alter the user's text
      let year = f.year;
      if (!year && typeof f.date === 'string') year = (/^\s*(\d{4})/.exec(f.date) || [])[1] || '';
      keys.push({ key: e.key, title: e.verbatim.title ?? '', year: year || '', file: rel,
        ...(includeEntries ? {entry:e.input, doi:e.verbatim.doi ?? '', isbn:e.verbatim.isbn ?? ''} : {}) });
    }
  }
  if (errors.length) throw new BibError(errors);
  return keys;
}
