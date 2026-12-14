import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TabState, detectEol } from '../editor/tabs.js';

test('open: a fresh tab is clean and shows the disk text with \\n line ends', () => {
  const t = new TabState();
  t.open('a.tex', 'one\r\ntwo\r\n');
  assert.equal(t.isDirty('a.tex'), false);
  assert.equal(t.text('a.tex'), 'one\ntwo\n');
  assert.equal(t.eol('a.tex'), '\r\n');
  assert.deepEqual(t.paths(), ['a.tex']);
  assert.deepEqual(t.buffers(), {});
});

test('detectEol: CRLF when the file uses it, LF otherwise', () => {
  assert.equal(detectEol('a\r\nb\r\n'), '\r\n');
  assert.equal(detectEol('a\nb\n'), '\n');
  assert.equal(detectEol('no newline'), '\n');
});

test('edit makes a tab dirty; editing back to the disk text makes it clean', () => {
  const t = new TabState();
  t.open('a.tex', 'x\n');
  t.edit('a.tex', 'y\n');
  assert.equal(t.isDirty('a.tex'), true);
  assert.deepEqual(t.buffers(), { 'a.tex': 'y\n' });
  t.edit('a.tex', 'x\n');
  assert.equal(t.isDirty('a.tex'), false);
  assert.deepEqual(t.buffers(), {});
});

test('diskChanged on a clean tab reloads it', () => {
  const t = new TabState();
  t.open('a.tex', 'old\n');
  assert.equal(t.diskChanged('a.tex', 'new\n'), 'reloaded');
  assert.equal(t.text('a.tex'), 'new\n');
  assert.equal(t.isDirty('a.tex'), false);
});

test('diskChanged on a dirty tab is a conflict and keeps the buffer; reload or keep mine resolve it', () => {
  const t = new TabState();
  t.open('a.tex', 'old\n');
  t.edit('a.tex', 'mine\n');
  assert.equal(t.diskChanged('a.tex', 'theirs\n'), 'conflict');
  assert.equal(t.text('a.tex'), 'mine\n');
  assert.equal(t.isDirty('a.tex'), true);
  assert.equal(t.conflict('a.tex').kind, 'disk');
  assert.equal(t.conflict('a.tex').text, 'theirs\n');

  t.keepMine('a.tex');
  assert.equal(t.conflict('a.tex'), null);
  assert.equal(t.text('a.tex'), 'mine\n');
  assert.equal(t.isDirty('a.tex'), true);
  assert.equal(t.save('a.tex'), 'mine\n');

  t.edit('a.tex', 'mine2\n');
  assert.equal(t.diskChanged('a.tex', 'theirs2\n'), 'conflict');
  t.reload('a.tex');
  assert.equal(t.text('a.tex'), 'theirs2\n');
  assert.equal(t.isDirty('a.tex'), false);
  assert.equal(t.conflict('a.tex'), null);
});

test('diskChanged with the same text as on disk (our own save, a touch) changes nothing', () => {
  const t = new TabState();
  t.open('a.tex', 'x\n');
  t.edit('a.tex', 'y\n');
  assert.equal(t.diskChanged('a.tex', 'x\n'), 'unchanged');
  assert.equal(t.conflict('a.tex'), null);
  assert.equal(t.text('a.tex'), 'y\n');
  // a dirty buffer that matches the new disk text just becomes clean
  assert.equal(t.diskChanged('a.tex', 'y\n'), 'reloaded');
  assert.equal(t.isDirty('a.tex'), false);
});

test('applyAgentEdit on a dirty tab changes the buffer only, never the disk text', () => {
  const t = new TabState();
  t.open('a.tex', 'disk\n');
  t.edit('a.tex', 'mine\n');
  assert.equal(t.applyAgentEdit('a.tex', 'mine\n', 'mine\nagent\n'), 'applied');
  assert.equal(t.text('a.tex'), 'mine\nagent\n');
  assert.equal(t.isDirty('a.tex'), true);
  assert.equal(t.diskText('a.tex'), 'disk\n');
  assert.deepEqual(t.buffers(), { 'a.tex': 'mine\nagent\n' });
});

test('applyAgentEdit against text the user has since changed is a conflict, nothing is lost', () => {
  const t = new TabState();
  t.open('a.tex', 'disk\n');
  t.edit('a.tex', 'mine\n');
  t.edit('a.tex', 'mine typed more\n');
  assert.equal(t.applyAgentEdit('a.tex', 'mine\n', 'mine\nagent\n'), 'conflict');
  assert.equal(t.text('a.tex'), 'mine typed more\n');
  assert.deepEqual(t.conflict('a.tex'), { kind: 'agent', text: 'mine\nagent\n' });
  t.reload('a.tex'); // take the agent's version
  assert.equal(t.text('a.tex'), 'mine\nagent\n');
  assert.equal(t.isDirty('a.tex'), true);
  assert.equal(t.diskText('a.tex'), 'disk\n');
});

test('CRLF is restored on save, in buffers(), and agent text in CRLF is understood', () => {
  const t = new TabState();
  t.open('a.tex', 'one\r\ntwo\r\n');
  t.edit('a.tex', 'one\ntwo\nthree\n');
  assert.deepEqual(t.buffers(), { 'a.tex': 'one\r\ntwo\r\nthree\r\n' });
  assert.equal(t.applyAgentEdit('a.tex', 'one\r\ntwo\r\nthree\r\n', 'one\r\ntwo\r\nthree\r\nfour\r\n'), 'applied');
  assert.equal(t.text('a.tex'), 'one\ntwo\nthree\nfour\n');
  assert.equal(t.save('a.tex'), 'one\r\ntwo\r\nthree\r\nfour\r\n');
  assert.equal(t.isDirty('a.tex'), false);
});

test('LF files stay LF on save', () => {
  const t = new TabState();
  t.open('a.md', 'a\nb\n');
  t.edit('a.md', 'a\nb\nc\n');
  assert.equal(t.save('a.md'), 'a\nb\nc\n');
});

test('a failed write can be undone with revertSave: the tab is dirty again', () => {
  const t = new TabState();
  t.open('a.tex', 'disk\n');
  t.edit('a.tex', 'mine\n');
  t.save('a.tex');
  assert.equal(t.isDirty('a.tex'), false);
  t.revertSave('a.tex');
  assert.equal(t.isDirty('a.tex'), true);
  assert.equal(t.diskText('a.tex'), 'disk\n');
});

test('close removes a tab; unknown paths are errors, not silent', () => {
  const t = new TabState();
  t.open('a.tex', 'x');
  t.close('a.tex');
  assert.equal(t.has('a.tex'), false);
  assert.throws(() => t.edit('a.tex', 'y'), /not open: a\.tex/);
  assert.throws(() => t.save('nope'), /not open: nope/);
  assert.equal(t.applyAgentEdit('nope', 'a', 'b'), 'not-open');
});

test('a byte-order mark is kept through open and save', () => {
  const t = new TabState();
  t.open('a.tex', '﻿x\r\n');
  t.edit('a.tex', '﻿x\ny\n');
  assert.equal(t.save('a.tex'), '﻿x\r\ny\r\n');
});
