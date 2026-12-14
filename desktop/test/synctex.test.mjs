import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const fx = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'latex');
process.env.ZAPISKI_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'zapiski-cache-'));
const { Compiler } = await import('../src/latex/compile.mjs');
const { forward, inverse } = await import('../src/latex/synctex.mjs');

test('forward then inverse returns same file, line within 1', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'zapiski-fx-stx-'));
  fs.cpSync(path.join(fx, 'synctex'), folder, { recursive: true });
  const c = new Compiler(folder);
  const r = await c.compile({ main: 'main.tex', engine: 'pdflatex', buffers: {} });
  assert.equal(r.ok, true, r.log);
  const src = fs.readFileSync(path.join(folder, 'chapters', 'one.tex'), 'utf8').split('\n');
  const line = src.findIndex((l) => l.startsWith('Second')) + 1;
  assert.ok(line > 0);
  const f = await forward({ pdfPath: r.pdfPath, buildSrc: c.buildSrc, file: 'chapters/one.tex', line });
  assert.ok(f, 'forward found a position');
  assert.ok(f.page >= 1 && f.w > 0 && f.h > 0);
  const i = await inverse({ pdfPath: r.pdfPath, buildSrc: c.buildSrc, page: f.page, x: f.x + 1, y: f.y });
  assert.ok(i, 'inverse found a position');
  assert.equal(i.file, path.join('chapters', 'one.tex'));
  assert.ok(Math.abs(i.line - line) <= 1, `line ${i.line} vs ${line}`);
});

test('forward on a missing pdf rejects with synctex output', async () => {
  await assert.rejects(forward({ pdfPath: '/nonexistent/x.pdf', buildSrc: '/nonexistent', file: 'a.tex', line: 1 }));
});
