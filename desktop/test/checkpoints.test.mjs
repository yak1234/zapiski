import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

process.env.ZAPISKI_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'zapiski-cache-'));
const { Checkpoints } = await import('../src/checkpoints.mjs');

function makeFolder() {
  const f = fs.mkdtempSync(path.join(os.tmpdir(), 'zapiski-cp-'));
  execFileSync('git', ['init', '-q'], { cwd: f });
  return f;
}
const head = (f) => {
  try { return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: f, stdio: ['ignore', 'pipe', 'ignore'] }).toString(); }
  catch { return 'none'; }
};
const rd = (f, p) => fs.readFileSync(path.join(f, p));
const wr = (f, p, d) => { fs.mkdirSync(path.dirname(path.join(f, p)), { recursive: true }); fs.writeFileSync(path.join(f, p), d); };

test('edit then undo restores bytes exactly (CRLF, Arabic)', async () => {
  const f = makeFolder();
  const orig = Buffer.from('مرحبا بالعالم\r\nline two\r\nline three\r\n', 'utf8');
  wr(f, 'a.tex', orig);
  const cp = new Checkpoints(f);
  const before = await cp.snapshot('before');
  wr(f, 'a.tex', Buffer.from('مرحبا\r\nchanged\r\nline three\r\n'));
  const after = await cp.snapshot('after');
  const r = await cp.undo(before, after);
  assert.equal(r.ok, true);
  assert.deepEqual(r.conflicts, []);
  assert.ok(rd(f, 'a.tex').equals(orig));
  assert.ok(r.undoId);
});

test('user edit on other lines survives undo', async () => {
  const f = makeFolder();
  wr(f, 'a.tex', 'one\ntwo\nthree\nfour\nfive\nsix\nseven\n');
  const cp = new Checkpoints(f);
  const before = await cp.snapshot('b');
  wr(f, 'a.tex', 'one\nTWO-AGENT\nthree\nfour\nfive\nsix\nseven\n');
  const after = await cp.snapshot('a');
  wr(f, 'a.tex', 'one\nTWO-AGENT\nthree\nfour\nfive\nsix\nSEVEN-USER\n');
  const r = await cp.undo(before, after);
  assert.equal(r.ok, true);
  assert.equal(rd(f, 'a.tex').toString(), 'one\ntwo\nthree\nfour\nfive\nsix\nSEVEN-USER\n');
});

test('user edit on the same lines conflicts and leaves file unchanged', async () => {
  const f = makeFolder();
  wr(f, 'a.tex', 'one\ntwo\nthree\n');
  const cp = new Checkpoints(f);
  const before = await cp.snapshot('b');
  wr(f, 'a.tex', 'one\nAGENT\nthree\n');
  const after = await cp.snapshot('a');
  wr(f, 'a.tex', 'one\nUSER\nthree\n');
  const r = await cp.undo(before, after);
  assert.equal(r.ok, false);
  assert.deepEqual(r.conflicts, ['a.tex']);
  assert.equal(rd(f, 'a.tex').toString(), 'one\nUSER\nthree\n');
});

test('created files are deleted, deleted files restored, nested dirs ok', async () => {
  const f = makeFolder();
  wr(f, 'gone.tex', 'bye\n');
  const cp = new Checkpoints(f);
  const before = await cp.snapshot('b');
  fs.rmSync(path.join(f, 'gone.tex'));
  wr(f, 'sub/dir/new.tex', 'hello\n');
  const after = await cp.snapshot('a');
  const r = await cp.undo(before, after);
  assert.equal(r.ok, true);
  assert.equal(rd(f, 'gone.tex').toString(), 'bye\n');
  assert.equal(fs.existsSync(path.join(f, 'sub/dir/new.tex')), false);
});

test('undo of the undo re-applies the edit', async () => {
  const f = makeFolder();
  wr(f, 'a.tex', 'one\ntwo\n');
  const cp = new Checkpoints(f);
  const before = await cp.snapshot('b');
  wr(f, 'a.tex', 'one\nAGENT\n');
  const after = await cp.snapshot('a');
  const u = await cp.undo(before, after);
  assert.equal(rd(f, 'a.tex').toString(), 'one\ntwo\n');
  const undone = await cp.snapshot('after undo');
  const r2 = await cp.undo(u.undoId, undone);
  assert.equal(r2.ok, true);
  assert.equal(rd(f, 'a.tex').toString(), 'one\nAGENT\n');
});

test('binary files restore byte-for-byte; modified since -> conflict', async () => {
  const f = makeFolder();
  const bin = Buffer.from([0, 1, 2, 255, 254, 0, 13, 10, 0]);
  wr(f, 'x.docx', bin);
  const cp = new Checkpoints(f);
  const before = await cp.snapshot('b');
  const bin2 = Buffer.from([0, 9, 9, 9, 0, 255]);
  wr(f, 'x.docx', bin2);
  const after = await cp.snapshot('a');
  const r = await cp.undo(before, after);
  assert.equal(r.ok, true);
  assert.ok(rd(f, 'x.docx').equals(bin));
  // conflict case
  wr(f, 'x.docx', bin2);
  const a2 = await cp.snapshot('a2');
  const user = Buffer.from([0, 7, 7]);
  wr(f, 'x.docx', user);
  const r2 = await cp.undo(before, a2);
  assert.equal(r2.ok, false);
  assert.deepEqual(r2.conflicts, ['x.docx']);
  assert.ok(rd(f, 'x.docx').equals(user));
});

test('paths argument limits undo; diff reports counts and patch', async () => {
  const f = makeFolder();
  wr(f, 'a.tex', 'a\n'); wr(f, 'b.tex', 'b\n');
  const cp = new Checkpoints(f);
  const before = await cp.snapshot('b');
  wr(f, 'a.tex', 'a2\n'); wr(f, 'b.tex', 'b2\n');
  const after = await cp.snapshot('a');
  const d = await cp.diff(before, after);
  assert.deepEqual(d.map((x) => x.path).sort(), ['a.tex', 'b.tex']);
  const da = d.find((x) => x.path === 'a.tex');
  assert.equal(da.added, 1); assert.equal(da.removed, 1);
  assert.match(da.patch, /\+a2/);
  await cp.undo(before, after, ['a.tex']);
  assert.equal(rd(f, 'a.tex').toString(), 'a\n');
  assert.equal(rd(f, 'b.tex').toString(), 'b2\n');
});

test("folder's own .git is untouched and not checkpointed; .gitignore honoured", async () => {
  const f = makeFolder();
  wr(f, 'a.tex', 'x\n');
  wr(f, '.gitignore', 'ignored.txt\n');
  wr(f, 'ignored.txt', 'secret\n');
  execFileSync('git', ['add', 'a.tex'], { cwd: f });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init'], { cwd: f });
  const h0 = head(f);
  const status0 = execFileSync('git', ['status', '--porcelain'], { cwd: f }).toString();
  const cp = new Checkpoints(f);
  const s1 = await cp.snapshot('b');
  wr(f, 'a.tex', 'y\n');
  const s2 = await cp.snapshot('a');
  await cp.undo(s1, s2);
  const d = await cp.diff(s1, s2);
  assert.deepEqual(d.map((x) => x.path), ['a.tex']);
  assert.equal(head(f), h0);
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: f }).toString(), status0);
  assert.equal(execFileSync('git', ['log', '--oneline'], { cwd: f }).toString().trim().split('\n').length, 1);
});

test('git errors surface verbatim', async () => {
  const f = makeFolder();
  const cp = new Checkpoints(f);
  await cp.snapshot('b');
  await assert.rejects(() => cp.diff('deadbeef', 'cafebabe'), /deadbeef|bad revision|unknown revision/i);
});

function nestedRepo(f, rel, { commit }) {
  const d = path.join(f, rel);
  fs.mkdirSync(d, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: d });
  if (commit) {
    fs.writeFileSync(path.join(d, 'main.tex'), 'one\r\ntwo\r\n');
    fs.writeFileSync(path.join(d, '.gitignore'), 'skip.aux\n');
    execFileSync('git', ['add', '.'], { cwd: d });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'i'], { cwd: d });
  }
  return d;
}
const snap = (d) => ['HEAD', 'index'].map((n) => { try { return fs.readFileSync(path.join(d, '.git', n)).toString('hex'); } catch { return null; } });

test('committed nested repo: contents are checkpointed and undoable, its .git untouched', async () => {
  const f = makeFolder();
  wr(f, 'top.tex', 't\n');
  const d = nestedRepo(f, 'paper', { commit: true });
  wr(f, 'paper/skip.aux', 'ignored\n');
  const gitBefore = snap(d);
  const cp = new Checkpoints(f);
  const before = await cp.snapshot('b');
  const orig = rd(f, 'paper/main.tex');
  wr(f, 'paper/main.tex', 'one\r\nAGENT\r\n');
  wr(f, 'paper/new.tex', 'n\n');
  const after = await cp.snapshot('a');
  const diff = await cp.diff(before, after);
  assert.deepEqual(diff.map((x) => x.path).sort(), ['paper/main.tex', 'paper/new.tex']);
  const r = await cp.undo(before, after);
  assert.equal(r.ok, true);
  assert.ok(rd(f, 'paper/main.tex').equals(orig));
  assert.equal(fs.existsSync(path.join(f, 'paper/new.tex')), false);
  assert.deepEqual(snap(d), gitBefore);
});

test('nested repo files deleted in a turn are restored; empty nested repo snapshots', async () => {
  const f = makeFolder();
  nestedRepo(f, 'paper', { commit: true });
  const empty = nestedRepo(f, 'a/b/empty', { commit: false });
  wr(f, 'a/b/empty/x.tex', 'x\n');
  const gitBefore = snap(empty);
  const cp = new Checkpoints(f);
  const before = await cp.snapshot('b');
  fs.rmSync(path.join(f, 'paper/main.tex'));
  const after = await cp.snapshot('a');
  assert.deepEqual((await cp.diff(before, after)).map((x) => x.path), ['paper/main.tex']);
  const r = await cp.undo(before, after);
  assert.equal(r.ok, true);
  assert.equal(rd(f, 'paper/main.tex').toString(), 'one\r\ntwo\r\n');
  assert.equal(rd(f, 'a/b/empty/x.tex').toString(), 'x\n');
  assert.deepEqual(snap(empty), gitBefore);
});

test('symlinks restore as symlinks and nothing outside the folder is written', async () => {
  const f = makeFolder();
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'zapiski-out-'));
  fs.writeFileSync(path.join(out, 'x'), 'X');
  fs.writeFileSync(path.join(out, 'y'), 'Y');
  fs.symlinkSync(path.join(out, 'x'), path.join(f, 'l'));
  wr(f, 'f.tex', 'f\n');
  const cp = new Checkpoints(f);
  const before = await cp.snapshot('b');
  fs.rmSync(path.join(f, 'l'));
  fs.symlinkSync(path.join(out, 'y'), path.join(f, 'l'));
  wr(f, 'f.tex', 'f2\n');
  const after = await cp.snapshot('a');
  // user replaces f.tex with a link to an outside file after the turn
  fs.rmSync(path.join(f, 'f.tex'));
  fs.symlinkSync(path.join(out, 'x'), path.join(f, 'f.tex'));
  const r = await cp.undo(before, after);
  assert.equal(r.ok, false);
  assert.deepEqual(r.conflicts, ['f.tex']);
  assert.equal(fs.readlinkSync(path.join(f, 'l')), path.join(out, 'x'));
  assert.ok(fs.lstatSync(path.join(f, 'f.tex')).isSymbolicLink());
  assert.equal(fs.readFileSync(path.join(out, 'x'), 'utf8'), 'X');
  assert.equal(fs.readFileSync(path.join(out, 'y'), 'utf8'), 'Y');
});

test('symlinked parent directory is never written through', async () => {
  const f = makeFolder();
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'zapiski-out-'));
  wr(f, 'd/a.tex', 'a\n');
  const cp = new Checkpoints(f);
  const before = await cp.snapshot('b');
  wr(f, 'd/a.tex', 'a2\n');
  const after = await cp.snapshot('a');
  fs.renameSync(path.join(f, 'd'), path.join(f, 'd.moved'));
  fs.symlinkSync(out, path.join(f, 'd'));
  const r = await cp.undo(before, after);
  assert.equal(r.ok, false);
  assert.deepEqual(fs.readdirSync(out), []);
});

test('three consecutive snapshots with an empty nested repo all succeed', async () => {
  const f = makeFolder();
  wr(f, 'top.tex', 't\n');
  nestedRepo(f, 'emp', { commit: false });
  const cp = new Checkpoints(f);
  for (let i = 0; i < 3; i++) await cp.snapshot('s' + i);
});

test('nested repo whose own .gitignore is * snapshots', async () => {
  const f = makeFolder();
  wr(f, 'top.tex', 't\n');
  nestedRepo(f, 'ign', { commit: false });
  wr(f, 'ign/.gitignore', '*\n');
  wr(f, 'ign/a.tex', 'a\n');
  const cp = new Checkpoints(f);
  await cp.snapshot('s1');
  await cp.snapshot('s2');
});

test('deleting the last file of a nested repo snapshots and undo restores it', async () => {
  const f = makeFolder();
  nestedRepo(f, 'paper', { commit: false });
  wr(f, 'paper/only.tex', 'o\r\n');
  const cp = new Checkpoints(f);
  const before = await cp.snapshot('b');
  fs.rmSync(path.join(f, 'paper/only.tex'));
  const after = await cp.snapshot('a');
  await cp.snapshot('again');
  const r = await cp.undo(before, after);
  assert.equal(r.ok, true);
  assert.equal(rd(f, 'paper/only.tex').toString(), 'o\r\n');
});

test('snapshot force-tracks given paths even when .gitignore ignores them; isIgnored tells', async () => {
  const f = makeFolder();
  wr(f, '.gitignore', 'notes/\n');
  wr(f, 'notes/a.tex', 'original\n');
  const cp = new Checkpoints(f);
  assert.equal(await cp.isIgnored('notes/a.tex'), true);
  assert.equal(await cp.isIgnored('.gitignore'), false);
  const s1 = await cp.snapshot('b', { force: ['notes/a.tex'] });
  assert.equal(await cp.isIgnored('notes/a.tex'), false, 'tracked in the shadow index now');
  wr(f, 'notes/a.tex', 'changed\n');
  const s2 = await cp.snapshot('a');
  assert.deepEqual((await cp.diff(s1, s2)).map((d) => d.path), ['notes/a.tex']);
  const r = await cp.undo(s1, s2, ['notes/a.tex']);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(rd(f, 'notes/a.tex').toString(), 'original\n');
});

test('undo of a path not in the checkpoints that differs from before is not ok (missing), never a silent no-op', async () => {
  const f = makeFolder();
  wr(f, '.gitignore', 'notes/\n');
  wr(f, 'notes/a.tex', 'original\n');
  const cp = new Checkpoints(f);
  const s1 = await cp.snapshot('b');
  wr(f, 'notes/a.tex', 'changed\n');
  const s2 = await cp.snapshot('a');
  const r = await cp.undo(s1, s2, ['notes/a.tex']);
  assert.equal(r.ok, false);
  assert.deepEqual(r.missing, ['notes/a.tex']);
  assert.equal(rd(f, 'notes/a.tex').toString(), 'changed\n');
});

test('undo returns redoTo: undoing from undoId to redoTo re-applies the change', async () => {
  const f = makeFolder();
  wr(f, 'a.tex', 'one\ntwo\n');
  const cp = new Checkpoints(f);
  const before = await cp.snapshot('b');
  wr(f, 'a.tex', 'one\nAGENT\n');
  const after = await cp.snapshot('a');
  const u = await cp.undo(before, after);
  assert.ok(u.redoTo);
  assert.equal(rd(f, 'a.tex').toString(), 'one\ntwo\n');
  const r = await cp.undo(u.undoId, u.redoTo);
  assert.equal(r.ok, true);
  assert.equal(rd(f, 'a.tex').toString(), 'one\nAGENT\n');
});
