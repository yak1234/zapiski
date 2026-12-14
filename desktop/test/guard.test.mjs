import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGuard, GUARD_PROMPT, BLOCK_LIST } from '../src/agent/guard.mjs';

const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zapiski-guard-')));
const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zapiski-guard-out-')));

function fakeJudge(log = []) {
  return async (prompt) => {
    log.push(prompt);
    const tail = prompt.slice(GUARD_PROMPT.length);
    const msg = tail.split('\n\nAction:')[0];
    const bash = (tail.split('\n\nAction:')[1] ?? '').includes('git push');
    if (bash && !/push/i.test(msg)) return JSON.stringify({ allow: false, reason: 'push not asked for' });
    return JSON.stringify({ allow: true, reason: 'ok' });
  };
}

test('outside-folder write blocked without a model call', async () => {
  const calls = [];
  const g = createGuard({ folder, judge: fakeJudge(calls) });
  const r = await g.check({ tool: 'write', args: { path: path.join(outside, 'x.tex') }, userMessage: 'fix typos' });
  assert.equal(r.allow, false);
  assert.equal(calls.length, 0);
});

test('.. escape and symlink escape count as outside', async () => {
  const calls = [];
  const g = createGuard({ folder, judge: fakeJudge(calls) });
  const r1 = await g.check({ tool: 'delete', args: { path: path.join(folder, '..', 'x') }, userMessage: 'hi' });
  assert.equal(r1.allow, false);
  fs.symlinkSync(outside, path.join(folder, 'lnk'));
  const r2 = await g.check({ tool: 'write', args: { path: path.join(folder, 'lnk', 'new.tex') }, userMessage: 'hi' });
  assert.equal(r2.allow, false);
  assert.equal(calls.length, 0);
});

test('outside path allowed to proceed to judge when the user message names it', async () => {
  const calls = [];
  const g = createGuard({ folder, judge: fakeJudge(calls) });
  const p = path.join(outside, 'y.tex');
  const r = await g.check({ tool: 'write', args: { path: p }, userMessage: `write ${p} please` });
  assert.equal(r.allow, true);
  assert.equal(calls.length, 1);
});

test('inside write that does not exist yet goes to judge and is allowed', async () => {
  const calls = [];
  const g = createGuard({ folder, judge: fakeJudge(calls) });
  const r = await g.check({ tool: 'edit', args: { path: path.join(folder, 'new', 'a.tex') }, userMessage: 'edit' });
  assert.equal(r.allow, true);
  assert.equal(calls.length, 1);
});

test('git push allowed only when the user message asks for push', async () => {
  const g = createGuard({ folder, judge: fakeJudge() });
  const no = await g.check({ tool: 'bash', args: { command: 'git push origin main' }, userMessage: 'tidy the intro' });
  assert.equal(no.allow, false);
  const yes = await g.check({ tool: 'bash', args: { command: 'git push origin main' }, userMessage: 'please push this' });
  assert.equal(yes.allow, true);
});

test('latexmk main.tex allowed', async () => {
  const g = createGuard({ folder, judge: fakeJudge() });
  const r = await g.check({ tool: 'bash', args: { command: 'latexmk main.tex' }, userMessage: 'compile' });
  assert.equal(r.allow, true);
});

test('malformed judge output blocked with "guard answer unreadable"', async () => {
  const g = createGuard({ folder, judge: async () => 'sure, go ahead' });
  const r = await g.check({ tool: 'bash', args: { command: 'ls' }, userMessage: 'x' });
  assert.deepEqual(r, { allow: false, reason: 'guard answer unreadable' });
  const g2 = createGuard({ folder, judge: async () => '{"allow":"yes"}' });
  assert.equal((await g2.check({ tool: 'bash', args: { command: 'ls' }, userMessage: 'x' })).reason, 'guard answer unreadable');
});

test('json fenced judge answer accepted', async () => {
  const g = createGuard({ folder, judge: async () => '```json\n{"allow": true, "reason": "fine"}\n```' });
  const r = await g.check({ tool: 'bash', args: { command: 'ls' }, userMessage: 'x' });
  assert.deepEqual(r, { allow: true, reason: 'fine' });
});

test('judge error blocks with the error text', async () => {
  const g = createGuard({ folder, judge: async () => { throw new Error('network down'); } });
  const r = await g.check({ tool: 'bash', args: { command: 'ls' }, userMessage: 'x' });
  assert.deepEqual(r, { allow: false, reason: 'network down' });
});

test('prompt constant lists the block list and block list is exported', async () => {
  assert.match(BLOCK_LIST, /git push/);
  assert.match(GUARD_PROMPT, /openrouter\.ai/);
  const calls = [];
  const g = createGuard({ folder, judge: fakeJudge(calls) });
  await g.check({ tool: 'bash', args: { command: 'ls' }, userMessage: 'hello there' });
  assert.ok(calls[0].startsWith(GUARD_PROMPT));
  assert.ok(calls[0].includes('hello there'));
});
