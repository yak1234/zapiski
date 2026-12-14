import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import * as gs from '../src/gitsync.mjs';

const git = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const wr = (f, p, d) => { fs.mkdirSync(path.dirname(path.join(f, p)), { recursive: true }); fs.writeFileSync(path.join(f, p), d); };
function identify(f) { git(f, 'config', 'user.name', 'T'); git(f, 'config', 'user.email', 't@example.com'); }

// bare remote + two clones (a = the folder under test, b = another collaborator)
function setup() {
  const bare = tmp('zapiski-gs-bare-');
  git(bare, 'init', '-q', '--bare', '-b', 'main');
  const a = tmp('zapiski-gs-a-');
  git(a, 'init', '-q', '-b', 'main'); identify(a);
  git(a, 'remote', 'add', 'origin', bare);
  wr(a, 'main.tex', 'line one\nline two\nline three\n');
  git(a, 'add', '-A'); git(a, 'commit', '-qm', 'init'); git(a, 'push', '-qu', 'origin', 'main');
  const b = tmp('zapiski-gs-b-');
  git(b, 'clone', '-q', bare, b); identify(b);
  return { bare, a, b };
}

test('default commit message', () => assert.equal(gs.DEFAULT_COMMIT_MESSAGE, 'Edits from Zapiski'));

test('folder that is not a repo / has no remote', async () => {
  const plain = tmp('zapiski-gs-plain-');
  assert.equal((await gs.status(plain)).isRepo, false);
  const r = tmp('zapiski-gs-norem-'); git(r, 'init', '-q', '-b', 'main'); identify(r);
  const s = await gs.status(r);
  assert.equal(s.isRepo, true);
  assert.equal(s.hasRemote, false);
  assert.equal(s.branch, 'main');
});

test('status counts ahead/behind, changed, untracked', async () => {
  const { a, b } = setup();
  wr(b, 'remote.tex', 'x'); git(b, 'add', '-A'); git(b, 'commit', '-qm', 'r1'); git(b, 'push', '-q');
  wr(a, 'local.tex', 'y'); git(a, 'add', '-A'); git(a, 'commit', '-qm', 'l1');
  wr(a, 'main.tex', 'changed\n'); wr(a, 'new.tex', 'z');
  await gs.fetch(a);
  const s = await gs.status(a);
  assert.deepEqual([s.isRepo, s.hasRemote, s.branch, s.ahead, s.behind], [true, true, 'main', 1, 1]);
  assert.deepEqual(s.changed, ['main.tex']);
  assert.deepEqual(s.untracked, ['new.tex']);
  assert.deepEqual(s.conflicted, []);
});

test('untracked file is committed only when in include; tracked changes always', async () => {
  const { a, bare } = setup();
  wr(a, 'main.tex', 'edited\n'); wr(a, 'keep.tex', 'k'); wr(a, 'add.tex', 'a');
  const r = await gs.commitAndPush(a, { message: 'm1', include: ['add.tex'] });
  assert.equal(r.ok, true, r.output);
  const files = git(bare, 'ls-tree', '-r', '--name-only', 'main').split('\n').filter(Boolean).sort();
  assert.deepEqual(files, ['add.tex', 'main.tex']);
  assert.equal(git(bare, 'log', '-1', '--format=%s', 'main').trim(), 'm1');
  assert.deepEqual((await gs.status(a)).untracked, ['keep.tex']);
});

test('nothing to commit still pushes/pulls without error', async () => {
  const { a } = setup();
  const r = await gs.commitAndPush(a, { message: 'x', include: [] });
  assert.equal(r.ok, true, r.output);
  assert.equal((await gs.commitAndPull(a, { message: 'x', include: [] })).ok, true);
});

test('include outside the folder is rejected', async () => {
  const { a } = setup();
  await assert.rejects(gs.commitAndPush(a, { message: 'x', include: ['../evil.tex'] }), /outside/);
  await assert.rejects(gs.commitAndPull(a, { message: 'x', include: [path.join(os.tmpdir(), 'abs.tex')] }), /outside/);
});

test('pull --rebase with conflict: ok false, conflicted listed, abortPull restores', async () => {
  const { a, b } = setup();
  wr(b, 'main.tex', 'line one\nREMOTE\nline three\n'); git(b, 'commit', '-qam', 'remote'); git(b, 'push', '-q');
  wr(a, 'main.tex', 'line one\nLOCAL\nline three\n');
  const r = await gs.commitAndPull(a, { message: 'local edit', include: [] });
  assert.equal(r.ok, false);
  assert.deepEqual(r.conflicted, ['main.tex']);
  assert.ok(r.output.length > 0);
  assert.deepEqual((await gs.status(a)).conflicted, ['main.tex']);
  await gs.abortPull(a);
  assert.equal(fs.readFileSync(path.join(a, 'main.tex'), 'utf8'), 'line one\nLOCAL\nline three\n');
  assert.equal(git(a, 'log', '-1', '--format=%s').trim(), 'local edit');
  assert.deepEqual((await gs.status(a)).conflicted, []);
  assert.equal(git(a, 'status', '--porcelain').trim(), '');
});

test('clean pull brings in remote commit', async () => {
  const { a, b } = setup();
  wr(b, 'other.tex', 'o'); git(b, 'add', '-A'); git(b, 'commit', '-qm', 'o'); git(b, 'push', '-q');
  const r = await gs.commitAndPull(a, { message: 'x', include: [] });
  assert.equal(r.ok, true, r.output);
  assert.ok(fs.existsSync(path.join(a, 'other.tex')));
});

test('retry during an unresolved rebase is refused and commits nothing', async () => {
  const { a, b } = setup();
  wr(b, 'main.tex', 'line one\nREMOTE\nline three\n'); git(b, 'commit', '-qam', 'remote'); git(b, 'push', '-q');
  wr(a, 'main.tex', 'line one\nLOCAL\nline three\n');
  assert.equal((await gs.commitAndPull(a, { message: 'l', include: [] })).ok, false);
  const head = git(a, 'rev-parse', 'HEAD');
  for (const fn of [gs.commitAndPush, gs.commitAndPull]) {
    const r = await fn(a, { message: 'again', include: [] });
    assert.equal(r.ok, false);
    assert.match(r.output, /resolve or abort/);
    assert.equal(git(a, 'rev-parse', 'HEAD'), head);
  }
  assert.match(fs.readFileSync(path.join(a, 'main.tex'), 'utf8'), /<<<<<<</);
  await gs.abortPull(a);
});

test('files staged elsewhere are not committed', async () => {
  const { a, bare } = setup();
  wr(a, 'staged.tex', 's'); git(a, 'add', 'staged.tex');
  wr(a, 'main.tex', 'edited\n');
  const r = await gs.commitAndPush(a, { message: 'm', include: [] });
  assert.equal(r.ok, true, r.output);
  const files = git(bare, 'ls-tree', '-r', '--name-only', 'main').split('\n').filter(Boolean).sort();
  assert.deepEqual(files, ['main.tex']);
  assert.match(git(a, 'status', '--porcelain'), /^A  staged\.tex/);
});

test('a file named ..foo is allowed in include', async () => {
  const { a } = setup();
  wr(a, '..foo', 'x');
  const r = await gs.commitAndPush(a, { message: 'm', include: ['..foo'] });
  assert.equal(r.ok, true, r.output);
});

test('staged edit and staged git rm of tracked files are committed', async () => {
  const { a, bare } = setup();
  wr(a, 'two.tex', '2'); git(a, 'add', '-A'); git(a, 'commit', '-qm', 'two'); git(a, 'push', '-q');
  wr(a, 'main.tex', 'staged edit\n'); git(a, 'add', 'main.tex');
  git(a, 'rm', '-q', 'two.tex');
  const r = await gs.commitAndPush(a, { message: 'm', include: [] });
  assert.equal(r.ok, true, r.output);
  assert.deepEqual(git(bare, 'ls-tree', '-r', '--name-only', 'main').split('\n').filter(Boolean), ['main.tex']);
  assert.equal(git(bare, 'show', 'main:main.tex'), 'staged edit\n');
});

test('folder that is a repo subdirectory works', async () => {
  const { a, bare } = setup();
  wr(a, 'sub/p.tex', 'p'); git(a, 'add', '-A'); git(a, 'commit', '-qm', 'sub'); git(a, 'push', '-q');
  wr(a, 'sub/p.tex', 'p2'); wr(a, 'main.tex', 'outside\n');
  const r = await gs.commitAndPush(path.join(a, 'sub'), { message: 'm', include: [] });
  assert.equal(r.ok, true, r.output);
  assert.equal(git(bare, 'show', 'main:sub/p.tex'), 'p2');
  assert.equal(git(bare, 'show', 'main:main.tex'), 'line one\nline two\nline three\n');
});
