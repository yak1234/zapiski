import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as recovery from '../src/recovery.mjs';
import { cacheDir } from '../src/paths.mjs';

const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));

function setup() {
  process.env.ZAPISKI_CACHE_DIR = tmp('zapiski-cache-');
  const folder = tmp('zapiski-rec-');
  const outside = tmp('zapiski-rec-out-');
  fs.mkdirSync(path.join(folder, 'sec'));
  fs.writeFileSync(path.join(folder, 'sec/a.tex'), 'disk\n');
  return { folder, outside };
}

test('recovery round trip: saved buffer is listed with its path and text, under cacheDir(recovery, folder)', () => {
  const { folder } = setup();
  recovery.saveRecovery(folder, 'sec/a.tex', 'unsaved é\r\n');
  const file = path.join(cacheDir('recovery', folder), 'sec/a.tex.json');
  assert.ok(fs.existsSync(file), file);
  const list = recovery.listRecovery(folder);
  assert.equal(list.length, 1);
  assert.equal(list[0].path, 'sec/a.tex');
  assert.equal(list[0].text, 'unsaved é\r\n');
  assert.equal(typeof list[0].savedAt, 'string');
  // saving again replaces it
  recovery.saveRecovery(folder, 'sec/a.tex', 'newer');
  assert.deepEqual(recovery.listRecovery(folder).map((r) => r.text), ['newer']);
});

test('clearRecovery (on save) removes the file; clearing twice is fine', () => {
  const { folder } = setup();
  recovery.saveRecovery(folder, 'sec/a.tex', 'x');
  recovery.saveRecovery(folder, 'b.md', 'y');
  recovery.clearRecovery(folder, 'sec/a.tex');
  assert.deepEqual(recovery.listRecovery(folder).map((r) => r.path), ['b.md']);
  recovery.clearRecovery(folder, 'sec/a.tex');
  assert.equal(fs.existsSync(path.join(cacheDir('recovery', folder), 'sec/a.tex.json')), false);
});

test('recovery is per folder', () => {
  const { folder } = setup();
  const other = tmp('zapiski-rec-other-');
  recovery.saveRecovery(folder, 'a.tex', 'x');
  assert.deepEqual(recovery.listRecovery(other), []);
});

test('recovery paths are checked to stay inside the folder', () => {
  const { folder, outside } = setup();
  fs.symlinkSync(outside, path.join(folder, 'link'));
  assert.throws(() => recovery.saveRecovery(folder, '../x.tex', 'x'), /outside the folder/);
  assert.throws(() => recovery.saveRecovery(folder, 'link/x.tex', 'x'), /outside the folder/);
  assert.throws(() => recovery.clearRecovery(folder, '/etc/passwd'), /outside the folder/);
  assert.throws(() => recovery.saveRecovery(folder, 'a.tex', 5), /text/);
});

test('a malformed recovery file is an error naming the file, not skipped', () => {
  const { folder } = setup();
  const dir = cacheDir('recovery', folder);
  fs.writeFileSync(path.join(dir, 'bad.tex.json'), '{not json');
  assert.throws(() => recovery.listRecovery(folder), /bad\.tex\.json/);
});

test('long text is stored whole', () => {
  const { folder } = setup();
  const big = 'x'.repeat(3_000_000) + '\n';
  recovery.saveRecovery(folder, 'big.tex', big);
  assert.equal(recovery.listRecovery(folder)[0].text.length, big.length);
});
