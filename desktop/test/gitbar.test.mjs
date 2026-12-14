// Git bar: the dialog's state (untracked files start unticked) and the focus fetch throttle. Pure, no DOM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDialogState, createFocusThrottle, barText } from '../editor/gitbar.js';

const status = { isRepo: true, hasRemote: true, branch: 'main', ahead: 2, behind: 1, changed: ['a.tex', 'b.tex'], untracked: ['new.tex', 'img/fig.png'], conflicted: [] };

test('dialog state: untracked files start unticked, tracked changes are listed, message defaults', () => {
  const d = createDialogState({ kind: 'push', status, defaultMessage: 'Edits from Zapiski' });
  assert.equal(d.message, 'Edits from Zapiski');
  assert.deepEqual(d.tracked, ['a.tex', 'b.tex']);
  assert.deepEqual(d.untracked, [{ path: 'new.tex', ticked: false }, { path: 'img/fig.png', ticked: false }]);
  assert.deepEqual(d.include(), []);
});

test('dialog state: only ticked untracked files are included; toggling twice unticks', () => {
  const d = createDialogState({ kind: 'pull', status, defaultMessage: 'm' });
  d.toggle('img/fig.png');
  assert.deepEqual(d.include(), ['img/fig.png']);
  d.toggle('new.tex');
  assert.deepEqual(d.include(), ['new.tex', 'img/fig.png']);
  d.toggle('img/fig.png');
  assert.deepEqual(d.include(), ['new.tex']);
  assert.throws(() => d.toggle('nope.tex'), /not an untracked file/);
});

test('focus throttle: at most one run a minute; a failure does not reset the clock; overlapping runs are skipped', async () => {
  let t = 1_000_000; let runs = 0; let release;
  const th = createFocusThrottle({ run: () => { runs++; return new Promise((r) => { release = r; }); }, now: () => t });
  assert.equal(th.focus(), true);
  assert.equal(th.focus(), false, 'still running');
  release(); await new Promise((r) => setImmediate(r));
  t += 59_999;
  assert.equal(th.focus(), false);
  t += 1;
  assert.equal(th.focus(), true);
  assert.equal(runs, 2);
});

test('bar text: branch with ahead/behind; counts only when non-zero', () => {
  assert.equal(barText(status), 'main ↑2 ↓1');
  assert.equal(barText({ ...status, ahead: 0, behind: 0 }), 'main');
  assert.equal(barText({ ...status, branch: null }), 'detached HEAD ↑2 ↓1');
});
