import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bibKeys } from '../src/bib.mjs';

const fx = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

test('bibKeys lists keys from all .bib files, skipping .git and node_modules', async () => {
  // .git cannot live inside the repo's fixtures, so build that part in a temporary copy
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zapiski-bib-'));
  fs.cpSync(path.join(fx, 'bib'), dir, { recursive: true });
  fs.mkdirSync(path.join(dir, '.git'));
  fs.writeFileSync(path.join(dir, '.git', 'g.bib'), '@book{skipme2, title={x}}\n');
  const keys = await bibKeys(dir);
  const byKey = Object.fromEntries(keys.map((k) => [k.key, k]));
  assert.deepEqual(Object.keys(byKey).sort(), ['knuth84', 'lamport94']);
  assert.equal(byKey.knuth84.title, 'The {TeX}book');
  assert.equal(byKey.knuth84.year, '1984');
  assert.equal(byKey.knuth84.file, 'a.bib');
  assert.equal(byKey.lamport94.title, 'LaTeX: A Document Preparation System');
  assert.equal(byKey.lamport94.year, '1994');
  assert.equal(byKey.lamport94.file, path.join('sub', 'b.bib'));
});

test('malformed entry is reported with file and line, not skipped', async () => {
  await assert.rejects(bibKeys(path.join(fx, 'bib-bad')), (e) => {
    assert.match(e.message, /bad\.bib:6/);
    assert.match(e.message, /Unterminated/);
    assert.equal(e.errors[0].file, 'bad.bib');
    assert.equal(e.errors[0].line, 6);
    return true;
  });
});
