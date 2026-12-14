// The ONLYOFFICE host page's saved-state logic (editor/onlyoffice-host/save-state.js) against a fake editor frame:
// the document is marked saved only after the page confirms the write, and only if nothing changed since export.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { exportPoint, markSaved } from '../editor/onlyoffice-host/save-state.js';

function fakeFrame(index) {
  const calls = [];
  const History = {
    Index: index, SavedIndex: null,
    Reset_SavedIndex() { calls.push(['Reset_SavedIndex']); this.SavedIndex = this.Index; },
    Set_SavedIndex(i) { calls.push(['Set_SavedIndex', i]); this.SavedIndex = i; },
  };
  const editor = {
    SetUnchangedDocument() { calls.push(['SetUnchangedDocument']); },
    CheckChangedDocument() { calls.push(['CheckChangedDocument']); },
  };
  return { calls, History, w: { AscCommon: { History }, editor } };
}

test('exportPoint records the history position when the export starts', () => {
  const f = fakeFrame(7);
  assert.equal(exportPoint(f.w), 7);
  assert.deepEqual(f.calls, []);
});

test('nothing typed since the export: marked saved and unchanged', () => {
  const f = fakeFrame(7);
  const at = exportPoint(f.w);
  assert.deepEqual(markSaved(f.w, at), { clean: true });
  assert.deepEqual(f.calls, [['Reset_SavedIndex'], ['SetUnchangedDocument']]);
});

test('an edit during the export: saved point set to the exported state, the document stays modified', () => {
  const f = fakeFrame(7);
  const at = exportPoint(f.w);
  f.History.Index = 8; // the author typed while ONLYOFFICE was exporting
  assert.deepEqual(markSaved(f.w, at), { clean: false });
  assert.deepEqual(f.calls, [['Set_SavedIndex', 7], ['CheckChangedDocument']]);
});

test('a frame without the saved-state functions is an error, not a silent clean tab', () => {
  assert.throws(() => exportPoint({}), /History/);
  const f = fakeFrame(1);
  delete f.w.editor.SetUnchangedDocument;
  assert.throws(() => markSaved(f.w, 1), /SetUnchangedDocument/);
});
