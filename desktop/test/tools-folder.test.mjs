import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { folderTools } from '../src/agent/tools-folder.mjs';
import { lockFromContext } from '../src/agent/edit-lock.mjs';

function setup({ buffers = new Map(), lock = null, guard, reviewEdit } = {}) {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zapiski-tools-')));
  const edits = [];
  const checks = [];
  const g = guard ?? { check: async (c) => { checks.push(c); return { allow: true, reason: 'ok' }; } };
  const tools = folderTools({
    folder, guard: g, reviewEdit, contextChars: 100000,
    buffers: { get: (p) => buffers.get(p), set: (p, t) => buffers.set(p, t) },
    onEdit: (e) => edits.push(e), getLock: () => lock, getUserMessage: () => 'do it',
  });
  const t = Object.fromEntries(tools.map((x) => [x.name, x]));
  const run = async (name, args) => (await t[name].execute('id', args)).content[0].text;
  return { folder, edits, checks, t, run, buffers };
}

test('tool shape', () => {
  const { t } = setup();
  for (const n of ['read', 'write', 'edit', 'bash', 'grep', 'ls']) {
    assert.ok(t[n], n);
    assert.equal(typeof t[n].execute, 'function');
    assert.ok(t[n].parameters && t[n].description && t[n].label);
  }
});

test('read of a 3 MB file errors with both sizes; range read works', async () => {
  const { folder, run } = setup();
  const line = 'x'.repeat(99) + '\n';
  fs.writeFileSync(path.join(folder, 'big.txt'), line.repeat(30000));
  const err = await run('read', { path: 'big.txt' });
  assert.match(err, /3000000 characters/);
  assert.match(err, /30000 lines/);
  assert.match(err, /fromLine/);
  const part = await run('read', { path: 'big.txt', fromLine: 2, toLine: 3 });
  assert.equal(part, line.repeat(2));
  assert.equal(part.length, 200);
});

test('small read is whole, Arabic round-trips', async () => {
  const { folder, run } = setup();
  const ar = 'الصحافة الجزائرية\nسطر ثان\n';
  await run('write', { path: 'ar.tex', content: ar });
  assert.equal(fs.readFileSync(path.join(folder, 'ar.tex'), 'utf8'), ar);
  assert.equal(await run('read', { path: 'ar.tex' }), ar);
});

test('edit with two matches reports the count', async () => {
  const { folder, run } = setup();
  fs.writeFileSync(path.join(folder, 'a.tex'), 'foo bar foo');
  const r = await run('edit', { path: 'a.tex', oldText: 'foo', newText: 'baz' });
  assert.match(r, /occurs 2 times/);
  assert.equal(fs.readFileSync(path.join(folder, 'a.tex'), 'utf8'), 'foo bar foo');
  const none = await run('edit', { path: 'a.tex', oldText: 'zzz', newText: 'q' });
  assert.match(none, /occurs 0 times/);
});

test('CRLF file edited in CRLF', async () => {
  const { folder, edits, run } = setup();
  fs.writeFileSync(path.join(folder, 'c.tex'), 'one\r\ntwo\r\nthree\r\n');
  await run('edit', { path: 'c.tex', oldText: 'one\ntwo', newText: 'uno\ndos\ndos2' });
  assert.equal(fs.readFileSync(path.join(folder, 'c.tex'), 'utf8'), 'uno\r\ndos\r\ndos2\r\nthree\r\n');
  assert.deepEqual(edits, [{ path: 'c.tex', target: 'disk' }]);
});

test('dirty buffer is edited instead of disk', async () => {
  const buffers = new Map([['a.tex', 'draft text here']]);
  const { folder, edits, run } = setup({ buffers });
  fs.writeFileSync(path.join(folder, 'a.tex'), 'disk text here');
  await run('edit', { path: 'a.tex', oldText: 'draft', newText: 'final' });
  assert.equal(buffers.get('a.tex'), 'final text here');
  assert.equal(fs.readFileSync(path.join(folder, 'a.tex'), 'utf8'), 'disk text here');
  assert.deepEqual(edits, [{ path: 'a.tex', target: 'buffer' }]);
  assert.equal(await run('read', { path: 'a.tex' }), 'final text here');
});

test('locked turn refuses edit outside selection and write of a new file', async () => {
  const lock = lockFromContext({ path: 'a.tex', selection: 'hello world' });
  const { folder, run, edits } = setup({ lock });
  fs.writeFileSync(path.join(folder, 'a.tex'), 'hello world and more');
  const bad = await run('edit', { path: 'a.tex', oldText: 'more', newText: 'less' });
  assert.match(bad, /outside the author's selection/);
  const ok = await run('edit', { path: 'a.tex', oldText: 'hello', newText: 'bye' });
  assert.equal(fs.readFileSync(path.join(folder, 'a.tex'), 'utf8'), 'bye world and more');
  assert.equal(lock.text, 'bye world');
  assert.equal(edits.length, 1);
  const nw = await run('write', { path: 'new.tex', content: 'x' });
  assert.match(nw, /ask before creating files/);
  assert.equal(fs.existsSync(path.join(folder, 'new.tex')), false);
});

test('guard block is returned as the result and nothing runs', async () => {
  const guard = { check: async () => ({ allow: false, reason: 'no pushing' }) };
  const { folder, run } = setup({ guard });
  assert.match(await run('bash', { command: 'touch x' }), /no pushing/);
  assert.match(await run('write', { path: 'w.txt', content: 'a' }), /no pushing/);
  assert.equal(fs.existsSync(path.join(folder, 'x')), false);
  assert.equal(fs.existsSync(path.join(folder, 'w.txt')), false);
});

test('guard receives tool, args and user message', async () => {
  const { checks, run } = setup();
  await run('write', { path: 'w.txt', content: 'a' });
  await run('bash', { command: 'echo hi' });
  assert.deepEqual(checks[0], { tool: 'write', args: { path: 'w.txt', content: 'a' }, userMessage: 'do it' });
  assert.deepEqual(checks[1], { tool: 'bash', args: { command: 'echo hi' }, userMessage: 'do it' });
});

test('bash returns whole stdout, stderr and exit code; cwd is the folder', async () => {
  const { folder, run } = setup();
  const out = await run('bash', { command: 'pwd; seq 1 20000 | tail -1; echo oops >&2; exit 3' });
  assert.ok(out.includes(folder));
  assert.ok(out.includes('20000'));
  assert.ok(out.includes('oops'));
  assert.match(out, /exit code: 3/);
  const long = await run('bash', { command: 'seq 1 50000' });
  assert.ok(long.includes('\n50000\n'));
});

test('bash timeout is shown', async () => {
  const { run } = setup();
  const out = await run('bash', { command: 'sleep 5', timeoutMs: 200 });
  assert.match(out, /timed out after 200 ms/);
});

test('grep and ls', async () => {
  const { folder, run } = setup();
  fs.mkdirSync(path.join(folder, 'sub'));
  fs.writeFileSync(path.join(folder, 'sub', 'a.tex'), 'alpha\nbeta\n');
  fs.writeFileSync(path.join(folder, 'b.md'), 'beta\n');
  const g = await run('grep', { pattern: 'beta' });
  assert.match(g, /sub\/a\.tex:2:beta/);
  assert.match(g, /b\.md:1:beta/);
  const g2 = await run('grep', { pattern: 'beta', glob: '*.tex' });
  assert.ok(!g2.includes('b.md'));
  const l = await run('ls', {});
  assert.match(l, /sub\//);
  assert.match(l, /b\.md/);
  assert.match(await run('ls', { path: 'sub' }), /a\.tex/);
});

test('bash keeps multi-byte characters split across chunks', async () => {
  const { run } = setup();
  const out = await run('bash', { command: "printf x; yes ب | head -n 200000 | tr -d '\\n'" });
  assert.equal(out, 'stdout:\nx' + 'ب'.repeat(200000) + '\nexit code: 0');
});

test('bash timeout kills grandchildren and returns promptly', async () => {
  const { run } = setup();
  const t0 = Date.now();
  const out = await run('bash', { command: 'sleep 3; echo done', timeoutMs: 300 });
  assert.match(out, /timed out after 300 ms/);
  assert.ok(Date.now() - t0 < 1500);
});

test('overlapping matches are counted; edit guard gets old and new text', async () => {
  const { folder, run, checks } = setup();
  fs.writeFileSync(path.join(folder, 'o.txt'), 'aaa');
  assert.match(await run('edit', { path: 'o.txt', oldText: 'aa', newText: 'b' }), /occurs 2 times/);
  assert.deepEqual(checks[0].args, { path: 'o.txt', oldText: 'aa', newText: 'b' });
});

test('edit result: a pure insertion says nothing more; a change to existing text states the removed and new span whole', async () => {
  const { folder, run } = setup();
  fs.writeFileSync(path.join(folder, 'a.tex'), 'One. Two \\cite{x}. Three.\n');
  const ins = await run('edit', { path: 'a.tex', oldText: 'One.', newText: 'One. Added sentence.' });
  assert.match(ins, /^Edited a\.tex \(disk\)$/);
  const ins2 = await run('edit', { path: 'a.tex', oldText: 'Three.', newText: 'Before. Three.' });
  assert.match(ins2, /^Edited a\.tex \(disk\)$/);
  const long = 'Two \\cite{x}.'.padEnd(500, ' word');
  fs.writeFileSync(path.join(folder, 'b.tex'), `Start. ${long} End.\n`);
  const chg = await run('edit', { path: 'b.tex', oldText: `Start. ${long} End.`, newText: 'Start. Two. New. End.' });
  assert.match(chg, /^Edited b\.tex \(disk\)/);
  assert.match(chg, /changed existing text/i);
  assert.ok(chg.includes(long.slice(3)), 'the removed span is given whole');
  assert.match(chg, /New\./);
});

test('the system prompt: insert by keeping oldText, no unasked neighbour changes, never edit insert_quote text', async () => {
  const { systemPrompt } = await import('../src/agent/prompts.mjs');
  const p = systemPrompt({ folder: '/f', mode: 'editor' });
  assert.match(p, /newText = oldText \+ new text/);
  assert.match(p, /oldText unchanged/);
  assert.match(p, /neighbouring sentences/);
  assert.match(p, /suggest them in your answer/i);
  assert.match(p, /Don't edit text inserted by insert_quote/);
});

test('approval cannot overwrite an intervening edit or create a rejected file', async () => {
  const buffers = new Map([['draft.tex','Before']]);
  const { folder, run, edits } = setup({buffers,reviewEdit: async ({ path }) => {
    if (path === 'new.tex') return 'Rejected';
    buffers.set('draft.tex','User typed');
    return null;
  }});
  assert.match(await run('edit',{path:'draft.tex',oldText:'Before',newText:'After'}),/changed during review/);
  assert.equal(buffers.get('draft.tex'),'User typed');
  assert.match(await run('write',{path:'new.tex',content:'New document'}),/Rejected/);
  assert.ok(!fs.existsSync(path.join(folder,'new.tex')));
  assert.equal(edits.length,0);
});

test('repeated words target the highlighted occurrence with CRLF and refuse stale offsets', async () => {
  const lock = lockFromContext({path:'a.tex', selection:'press', selectionStart:6});
  const buffers = new Map([['a.tex','press\r\npress and press']]);
  const { run } = setup({lock,buffers});
  await run('edit',{path:'a.tex',oldText:'press',newText:'media'});
  assert.equal(buffers.get('a.tex'),'press\r\nmedia and press');
  buffers.set('a.tex','media\r\npress and press');
  assert.match(await run('edit',{path:'a.tex',oldText:'media',newText:'x'}),/moved or changed/);
  assert.equal(buffers.get('a.tex'),'media\r\npress and press');
});
