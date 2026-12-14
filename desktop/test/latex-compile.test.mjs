import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const fx = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'latex');
process.env.ZAPISKI_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'zapiski-cache-'));
const { Compiler } = await import('../src/latex/compile.mjs');
const { parseLog } = await import('../src/latex/logparse.mjs');

function copyFixture(name) {
  const dst = fs.mkdtempSync(path.join(os.tmpdir(), `zapiski-fx-${name}-`));
  fs.cpSync(path.join(fx, name), dst, { recursive: true });
  return dst;
}
function listing(dir) {
  const out = [];
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p); else out.push(path.relative(dir, p));
    }
  })(dir);
  return out.sort();
}
const pdfText = (p) => execFileSync('pdftotext', [p, '-'], { encoding: 'utf8' });

test('biber fixture compiles, writes nothing into the folder', async () => {
  const folder = copyFixture('biber');
  const before = listing(folder);
  const c = new Compiler(folder);
  const r = await c.compile({ main: 'main.tex', engine: 'pdflatex', buffers: {} });
  assert.equal(r.ok, true, r.log);
  assert.equal(r.cancelled, false);
  assert.ok(fs.existsSync(r.pdfPath));
  assert.ok(fs.existsSync(r.synctexPath));
  assert.match(pdfText(r.pdfPath), /Knuth/);
  assert.deepEqual(listing(folder), before);
  assert.ok(path.isAbsolute(c.buildSrc));
  assert.ok(!r.pdfPath.startsWith(folder));
});

test('error fixture: ok false, Problem at main.tex line 4', async () => {
  const folder = copyFixture('broken');
  const c = new Compiler(folder);
  const r = await c.compile({ main: 'main.tex', engine: 'pdflatex', buffers: {} });
  assert.equal(r.ok, false);
  const p = r.problems.find((x) => x.severity === 'error');
  assert.ok(p, r.log);
  assert.equal(p.file, 'main.tex');
  assert.equal(p.line, 4);
  assert.match(p.message, /Undefined control sequence/);
  assert.ok(r.log.length > 0);
});

test('back-to-back compiles: first cancelled, second ok', async () => {
  const folder = copyFixture('biber');
  const c = new Compiler(folder);
  const a = c.compile({ main: 'main.tex', engine: 'pdflatex', buffers: {} });
  const b = c.compile({ main: 'main.tex', engine: 'pdflatex', buffers: {} });
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(ra.cancelled, true);
  assert.equal(rb.ok, true, rb.log);
  assert.equal(rb.cancelled, false);
});

test('unsaved buffer overrides disk; later compile without buffer restores disk; deleted files vanish', async () => {
  const folder = copyFixture('biber');
  const c = new Compiler(folder);
  const r1 = await c.compile({
    main: 'main.tex', engine: 'pdflatex',
    buffers: { 'main.tex': '\\documentclass{article}\\begin{document}UnsavedBufferText\\end{document}' },
  });
  assert.equal(r1.ok, true, r1.log);
  assert.match(pdfText(r1.pdfPath), /UnsavedBufferText/);
  fs.writeFileSync(path.join(folder, 'extra.tex'), 'x');
  await c.compile({ main: 'main.tex', engine: 'pdflatex', buffers: {} });
  assert.ok(fs.existsSync(path.join(c.buildSrc, 'extra.tex')));
  fs.rmSync(path.join(folder, 'extra.tex'));
  const r2 = await c.compile({ main: 'main.tex', engine: 'pdflatex', buffers: {} });
  assert.equal(r2.ok, true, r2.log);
  assert.match(pdfText(r2.pdfPath), /Hello fixture/);
  assert.ok(!fs.existsSync(path.join(c.buildSrc, 'extra.tex')));
});

test('failed compile keeps previous pdf on disk', async () => {
  const folder = copyFixture('biber');
  const c = new Compiler(folder);
  const ok = await c.compile({ main: 'main.tex', engine: 'pdflatex', buffers: {} });
  const bytes = fs.readFileSync(ok.pdfPath);
  const bad = await c.compile({ main: 'main.tex', engine: 'pdflatex', buffers: { 'main.tex': '\\documentclass{article}\\begin{document}\\nopeXYZ\\end{document}' } });
  assert.equal(bad.ok, false);
  assert.equal(bad.pdfPath, ok.pdfPath);
  assert.ok(fs.readFileSync(ok.pdfPath).equals(bytes));
});

test('parseLog: file-line-error, warnings with line, relative paths', () => {
  const folder = '/x/proj';
  const log = [
    '(./main.tex',
    './main.tex:12: Undefined control sequence.',
    'l.12 \\foo',
    'LaTeX Warning: Citation `a\' on page 1 undefined on input line 7.',
    "Package biblatex Warning: Please (re)run Biber on the file:",
    '(/x/proj/chapters/one.tex',
    '/x/proj/chapters/one.tex:3: Missing $ inserted.',
  ].join('\n');
  const ps = parseLog(log, folder);
  assert.deepEqual(ps.filter((p) => p.severity === 'error').map((p) => [p.file, p.line]),
    [['main.tex', 12], ['chapters/one.tex', 3]]);
  const w = ps.find((p) => p.severity === 'warning' && /Citation/.test(p.message));
  assert.equal(w.line, 7);
  assert.equal(w.file, 'main.tex');
});

test('compile works with a Finder-style minimal PATH', async () => {
  const { buildPath } = await import('../src/latex/compile.mjs');
  assert.ok(buildPath('/usr/bin:/bin').endsWith('/Library/TeX/texbin'));
  const saved = process.env.PATH;
  process.env.PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
  try {
    const c = new Compiler(copyFixture('biber'));
    const r = await c.compile({ main: 'main.tex', engine: 'pdflatex', buffers: {} });
    assert.equal(r.ok, true, r.log);
  } finally { process.env.PATH = saved; }
});

test('clean biber compile reports no stale intermediate-pass warnings', async () => {
  const c = new Compiler(copyFixture('biber'));
  const r = await c.compile({ main: 'main.tex', engine: 'pdflatex', buffers: {} });
  assert.equal(r.ok, true, r.log);
  assert.deepEqual(r.problems.filter((p) => /citation|rerun|undefined|empty/i.test(p.message)), []);
});

test('error compile reports its error exactly once', async () => {
  const c = new Compiler(copyFixture('broken'));
  const r = await c.compile({ main: 'main.tex', engine: 'pdflatex', buffers: {} });
  assert.equal(r.problems.filter((p) => p.severity === 'error' && p.line === 4).length, 1, JSON.stringify(r.problems));
});
