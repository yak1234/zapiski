import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lockFromContext, checkEdit, advanceLock, OUTSIDE, NO_NEW_FILES } from '../src/agent/edit-lock.mjs';

test('no selection means no lock', () => {
  assert.equal(lockFromContext(null), null);
  assert.equal(lockFromContext({ path: 'a.tex', selection: '   ' }), null);
  assert.equal(lockFromContext({ selection: 'x' }), null);
  assert.equal(checkEdit(null, 'a.tex', 'x'), null);
});

test('lock keeps path, text and lines', () => {
  const l = lockFromContext({ path: 'a.tex', selection: 'hello world', selectionLines: [3, 4] });
  assert.deepEqual(l, { path: 'a.tex', text: 'hello world', lines: [3, 4] });
});

test('checkEdit allows inside the selection only', () => {
  const l = lockFromContext({ path: 'a.tex', selection: 'hello world' });
  assert.equal(checkEdit(l, 'a.tex', 'hello'), null);
  assert.equal(checkEdit(l, 'a.tex', 'bye'), OUTSIDE);
  assert.equal(checkEdit(l, 'b.tex', 'hello'), OUTSIDE);
  assert.equal(checkEdit(l, 'a.tex', ''), OUTSIDE);
  assert.match(NO_NEW_FILES, /creating files/);
});

test('advanceLock follows earlier edits', () => {
  const l = lockFromContext({ path: 'a.tex', selection: 'hello world' });
  advanceLock(l, 'hello', 'goodbye');
  assert.equal(l.text, 'goodbye world');
  assert.equal(checkEdit(l, 'a.tex', 'goodbye'), null);
  assert.equal(checkEdit(l, 'a.tex', 'hello'), OUTSIDE);
});

test('CRLF selection and LF oldText (or the other way) are compared in one form; the lock advances across forms', () => {
  const l = lockFromContext({ path: 'a.tex', selection: 'first line\r\nsecond line\r\nthird' });
  assert.equal(checkEdit(l, 'a.tex', 'first line\nsecond line'), null);
  const m = lockFromContext({ path: 'a.tex', selection: 'first line\nsecond line' });
  assert.equal(checkEdit(m, 'a.tex', 'first line\r\nsecond line'), null);
  advanceLock(l, 'first line\nsecond line', 'one\ntwo');
  assert.equal(checkEdit(l, 'a.tex', 'one\ntwo\nthird'), null);
  assert.equal(checkEdit(l, 'a.tex', 'first line'), OUTSIDE);
});
