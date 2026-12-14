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

test('mixed line endings: editing one line leaves every other byte identical', () => {
  const t = new TabState();
  const disk = 'a\r\nb\nc\nd\r\ne';
  t.open('m.tex', disk);
  assert.equal(t.text('m.tex'), 'a\nb\nc\nd\ne');
  t.edit('m.tex', 'a\nb\nC\nd\ne');
  assert.equal(t.buffer('m.tex'), 'a\r\nb\nC\nd\r\ne');
  assert.equal(t.save('m.tex'), 'a\r\nb\nC\nd\r\ne');
  // a second edit after the save splices against the newly saved text
  t.edit('m.tex', 'a\nb\nC\nd\ne!');
  assert.equal(t.save('m.tex'), 'a\r\nb\nC\nd\r\ne!');
});

test('mixed line endings: inserted lines take the line ending of the line they are inserted into', () => {
  const t = new TabState();
  t.open('m.tex', 'a\r\nb\nc\n');
  t.edit('m.tex', 'a\nb\nnew1\nnew2\nc\n'); // inserted after "b\n" (an LF line)
  assert.equal(t.save('m.tex'), 'a\r\nb\nnew1\nnew2\nc\n');
  t.edit('m.tex', 'a\nX\nY\nb\nnew1\nnew2\nc\n'); // inserted at the start of "b" — next ending is LF
  const out = t.save('m.tex');
  assert.ok(out.startsWith('a\r\n'), out);
  assert.ok(out.endsWith('b\nnew1\nnew2\nc\n'), out);
});

test('a lone \\r is a character: kept through open, edit elsewhere and save; undoing makes the tab clean', () => {
  const t = new TabState();
  const disk = 'one\rtwo\r\nthree\n';
  t.open('r.tex', disk);
  assert.equal(t.text('r.tex'), 'one\rtwo\nthree\n');
  t.edit('r.tex', 'one\rtwo\nthree!\n');
  assert.equal(t.save('r.tex'), 'one\rtwo\r\nthree!\n');
  t.edit('r.tex', 'one\rtwo\nthree!!\n');
  t.edit('r.tex', 'one\rtwo\nthree!\n'); // undo back to the saved text
  assert.equal(t.isDirty('r.tex'), false);
});

test('buffers() for a mixed file use the same splice as save', () => {
  const t = new TabState();
  t.open('m.tex', 'a\r\nb\nc');
  t.edit('m.tex', 'a\nb\ncc');
  assert.deepEqual(t.buffers(), { 'm.tex': 'a\r\nb\ncc' });
});

test('revertSave after a splice restores the old disk text', () => {
  const t = new TabState();
  t.open('m.tex', 'a\r\nb\n');
  t.edit('m.tex', 'a\nB\n');
  t.save('m.tex');
  t.revertSave('m.tex');
  assert.equal(t.diskText('m.tex'), 'a\r\nb\n');
  assert.equal(t.isDirty('m.tex'), true);
});

test('edit stores the editor text as it is: a file with CR CR LF is clean when unchanged', () => {
  const t = new TabState();
  t.open('x.tex', 'a\r\r\nb\r\n');
  assert.equal(t.text('x.tex'), 'a\r\nb\n'); // a lone CR, then a line break
  t.edit('x.tex', 'a\r\nb\n');
  assert.equal(t.isDirty('x.tex'), false);
  t.edit('x.tex', 'a\r\nb!\n');
  assert.equal(t.save('x.tex'), 'a\r\r\nb!\r\n');
});

test('editDisk takes disk-form text (a recovery copy) and gives the editor form', () => {
  const t = new TabState();
  t.open('a.tex', 'x\r\ny\r\n');
  t.editDisk('a.tex', 'x\r\ny\r\nz\r\n');
  assert.equal(t.text('a.tex'), 'x\ny\nz\n');
  assert.equal(t.save('a.tex'), 'x\r\ny\r\nz\r\n');
});
