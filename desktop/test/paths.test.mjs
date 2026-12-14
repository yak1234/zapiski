import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'zapiski-cache-'));
process.env.ZAPISKI_CACHE_DIR = cache;
const { folderHash, cacheDir } = await import('../src/paths.mjs');

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'zapiski-folder-'));
const link = folder + '-link';
fs.symlinkSync(folder, link);

test('folderHash is 16 hex chars and stable across symlinks', () => {
  assert.match(folderHash(folder), /^[0-9a-f]{16}$/);
  assert.equal(folderHash(folder), folderHash(link));
});

test('cacheDir creates <cache>/<kind>/<hash>', () => {
  const dir = cacheDir('latex-build', folder);
  assert.equal(dir, path.join(cache, 'latex-build', folderHash(folder)));
  assert.ok(fs.statSync(dir).isDirectory());
});

test('cacheDir without folder returns <cache>/<kind>', () => {
  assert.equal(cacheDir('agent'), path.join(cache, 'agent'));
});

test('cacheDir default root ends with /.cache/zapiski', async () => {
  const saved = process.env.ZAPISKI_CACHE_DIR;
  delete process.env.ZAPISKI_CACHE_DIR;
  const m = await import('../src/paths.mjs?default');
  assert.ok(m.cacheRoot().endsWith('/.cache/zapiski'));
  process.env.ZAPISKI_CACHE_DIR = saved;
});

test('cacheDir rejects unknown kind', () => {
  assert.throws(() => cacheDir('nope'));
});
