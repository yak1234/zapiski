// The agent panel's pure state: agent events (runtime.mjs) and the panel's own actions folded into a chat.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chatReducer, createChatState, lastUndoableTurn } from '../editor/chat-state.js';

const fold = (state, events) => events.reduce(chatReducer, state);
const PATCH = '===================================================================\n--- a/main.tex\n+++ b/main.tex\n@@ -1,2 +1,2 @@\n Hello.\n-Old line.\n+New line.\n';

test('chat-state: a turn folds into user message, streamed text, tool card, edit card and turn summary', () => {
  let s = createChatState('c1');
  assert.deepEqual(s.items, []);
  assert.equal(s.running, false);

  s = chatReducer(s, { type: 'user', text: 'Fix the intro', context: { activeFile: 'main.tex' }, mode: 'send' });
  assert.equal(s.running, true);
  assert.equal(s.items[0].kind, 'user');
  assert.equal(s.items[0].text, 'Fix the intro');
  assert.deepEqual(s.items[0].context, { activeFile: 'main.tex' });

  s = fold(s, [
    { type: 'text', chatId: 'c1', delta: 'Let me ' },
    { type: 'text', chatId: 'c1', delta: 'look.' },
    { type: 'tool_start', chatId: 'c1', toolId: 't1', name: 'read', input: { path: 'main.tex' } },
  ]);
  assert.equal(s.items.length, 3);
  assert.deepEqual({ kind: s.items[1].kind, text: s.items[1].text }, { kind: 'assistant', text: 'Let me look.' });
  assert.deepEqual({ kind: s.items[2].kind, name: s.items[2].name, status: s.items[2].status }, { kind: 'tool', name: 'read', status: 'running' });
  assert.deepEqual(s.items[2].input, { path: 'main.tex' });

  const long = 'x'.repeat(200000);
  s = fold(s, [
    { type: 'tool_end', chatId: 'c1', toolId: 't1', name: 'read', input: { path: 'main.tex' }, output: long },
    { type: 'tool_start', chatId: 'c1', toolId: 't2', name: 'edit', input: { path: 'main.tex', oldText: 'Old line.', newText: 'New line.' } },
    { type: 'edit', chatId: 'c1', turnId: 'T1', editId: 'e1', path: 'main.tex', target: 'disk', patch: PATCH, added: 1, removed: 1, citeWarning: 'Cite key nobody2000 is not in the .bib files.' },
    { type: 'tool_end', chatId: 'c1', toolId: 't2', name: 'edit', input: {}, output: 'Edited main.tex' },
    { type: 'text', chatId: 'c1', delta: 'Done.' },
    { type: 'turn_end', chatId: 'c1', turnId: 'T1', summary: { files: ['main.tex'], added: 1, removed: 1, removedLines: ['Old line.'] } },
  ]);
  assert.equal(s.items[2].status, 'done');
  assert.equal(s.items[2].output.length, 200000, 'tool output is kept whole');
  const kinds = s.items.map((i) => i.kind);
  assert.deepEqual(kinds, ['user', 'assistant', 'tool', 'tool', 'edit', 'assistant', 'turn']);
  const edit = s.items[4];
  assert.deepEqual(
    { id: edit.id, turnId: edit.turnId, path: edit.path, added: edit.added, removed: edit.removed, undone: edit.undone, citeWarning: edit.citeWarning },
    { id: 'e1', turnId: 'T1', path: 'main.tex', added: 1, removed: 1, undone: false, citeWarning: 'Cite key nobody2000 is not in the .bib files.' },
  );
  assert.equal(edit.patch, PATCH);
  const turn = s.items[6];
  assert.deepEqual(turn.summary, { files: ['main.tex'], added: 1, removed: 1, removedLines: ['Old line.'] });
  assert.equal(turn.undone, false);
  assert.equal(s.running, false);
  assert.equal(lastUndoableTurn(s), 'T1');
});

test('chat-state: undo marks an edit undone; conflicts and errors are kept; undo turn marks the turn and its edits', () => {
  let s = fold(createChatState('c1'), [
    { type: 'user', text: 'go', mode: 'send' },
    { type: 'edit', chatId: 'c1', turnId: 'T1', editId: 'e1', path: 'a.tex', target: 'disk', patch: PATCH, added: 1, removed: 1 },
    { type: 'edit', chatId: 'c1', turnId: 'T1', editId: 'e2', path: 'b.tex', target: 'buffer', patch: PATCH, added: 1, removed: 1 },
    { type: 'turn_end', chatId: 'c1', turnId: 'T1', summary: { files: ['a.tex', 'b.tex'], added: 2, removed: 2, removedLines: ['Old line.', 'Old line.'] } },
  ]);
  const before = s;
  s = chatReducer(s, { type: 'undo_edit_result', editId: 'e1', result: { ok: true, conflicts: [] } });
  assert.equal(s.items.find((i) => i.id === 'e1').undone, true);
  assert.equal(before.items.find((i) => i.id === 'e1').undone, false, 'the reducer does not mutate');
  assert.notEqual(s.items.find((i) => i.id === 'e1'), before.items.find((i) => i.id === 'e1'));
  assert.equal(s.items.find((i) => i.id === 'e2'), before.items.find((i) => i.id === 'e2'), 'unchanged items keep identity');

  s = chatReducer(s, { type: 'undo_edit_result', editId: 'e2', result: { ok: false, conflicts: ['b.tex'] } });
  const e2 = s.items.find((i) => i.id === 'e2');
  assert.equal(e2.undone, false);
  assert.deepEqual(e2.undoConflicts, ['b.tex']);

  s = chatReducer(s, { type: 'undo_edit_result', editId: 'e2', error: 'no edit e2 in chat c1' });
  assert.equal(s.items.find((i) => i.id === 'e2').undoError, 'no edit e2 in chat c1');

  s = chatReducer(s, { type: 'undo_turn_result', turnId: 'T1', result: { ok: false, conflicts: ['b.tex'] } });
  const t = s.items.find((i) => i.kind === 'turn');
  assert.equal(t.undone, false);
  assert.deepEqual(t.undoConflicts, ['b.tex']);
  s = chatReducer(s, { type: 'undo_turn_result', turnId: 'T1', result: { ok: true, conflicts: [] } });
  assert.equal(s.items.find((i) => i.kind === 'turn').undone, true);
  assert.ok(s.items.filter((i) => i.kind === 'edit').every((e) => e.undone), 'undoing the turn undoes its edits');
  assert.equal(lastUndoableTurn(s), null);
});

test('chat-state: blocked, error (verbatim), queued, steer and follow-up; events of other chats are ignored', () => {
  const huge = 'Error line\n'.repeat(5000);
  let s = fold(createChatState('c1'), [
    { type: 'user', text: 'push it', mode: 'send' },
    { type: 'blocked', chatId: 'c1', reason: 'git push was not asked for in this turn' },
    { type: 'user', text: 'also check refs', mode: 'steer' },
    { type: 'user', text: 'then compile', mode: 'followUp' },
    { type: 'queued', chatId: 'c1' },
    { type: 'text', chatId: 'other', delta: 'not mine' },
    { type: 'error', chatId: 'c1', message: huge },
  ]);
  assert.deepEqual(s.items.map((i) => i.kind), ['user', 'blocked', 'user', 'user', 'error']);
  assert.equal(s.items[1].reason, 'git push was not asked for in this turn');
  assert.equal(s.items[2].mode, 'steer');
  assert.equal(s.items[3].mode, 'followUp');
  assert.equal(s.items[4].message, huge);
  assert.equal(s.queued, 1);
  assert.equal(s.running, true);
});

const END = (turnId) => ({ type: 'turn_end', chatId: 'c1', turnId, summary: { files: [], added: 0, removed: 0, removedLines: [] } });

test('chat-state: running bookkeeping — normal turn, steer and follow-up', () => {
  let s = chatReducer(createChatState('c1'), { type: 'user', text: 'a', mode: 'send' });
  assert.equal(s.running, true);
  s = fold(s, [{ type: 'text', chatId: 'c1', delta: 'x' }, END('T1')]);
  assert.equal(s.running, false);
  s = chatReducer(s, { type: 'settled', result: { turnId: 'T1', summary: {} } });
  assert.equal(s.running, false, 'the settle after turn_end changes nothing');

  // steer and follow-up during a turn; the follow-up runs after it
  s = fold(s, [
    { type: 'user', text: 'b', mode: 'send' },
    { type: 'user', text: 'steer', mode: 'steer' }, { type: 'settled', result: { steered: true, turnId: 'T2' } },
    { type: 'user', text: 'then', mode: 'followUp' }, { type: 'queued', chatId: 'c1' }, { type: 'settled', result: { queued: true } },
  ]);
  assert.equal(s.queued, 1);
  s = chatReducer(s, END('T2'));
  assert.deepEqual([s.running, s.queued], [true, 1], 'the follow-up still has to run');
  s = chatReducer(s, END('T3'));
  assert.deepEqual([s.running, s.queued], [false, 0]);
});

test('chat-state: a send that is itself queued is not counted twice', () => {
  let s = fold(createChatState('c1'), [
    { type: 'user', text: 'a', mode: 'send' }, { type: 'queued', chatId: 'c1' }, { type: 'settled', result: { queued: true } },
  ]);
  assert.deepEqual([s.running, s.queued], [true, 1]);
  s = chatReducer(s, END('T1'));
  assert.deepEqual([s.running, s.queued], [false, 0]);
});

test('chat-state: stop with only a queued input clears running', () => {
  let s = fold(createChatState('c1'), [
    { type: 'user', text: 'a', mode: 'send' }, { type: 'queued', chatId: 'c1' }, { type: 'settled', result: { queued: true } }, { type: 'stopped' },
  ]);
  assert.deepEqual([s.running, s.queued], [false, 0]);
  // stop during a live turn: the turn's own (aborted) end still comes; the queued follow-up is cancelled
  s = fold(s, [
    { type: 'user', text: 'b', mode: 'send' }, { type: 'text', chatId: 'c1', delta: 'x' },
    { type: 'user', text: 'c', mode: 'followUp' }, { type: 'queued', chatId: 'c1' }, { type: 'settled', result: { queued: true } },
    { type: 'stopped' },
  ]);
  assert.deepEqual([s.running, s.queued], [true, 0]);
  s = chatReducer(s, END('T2'));
  assert.equal(s.running, false);
  // a queued input that had started (live, no call pending) is stopped: its end still comes
  s = fold(s, [
    { type: 'user', text: 'q', mode: 'send' }, { type: 'queued', chatId: 'c1' }, { type: 'settled', result: { queued: true } },
    { type: 'text', chatId: 'c1', delta: 'started' }, { type: 'stopped' },
  ]);
  assert.equal(s.running, true);
  s = chatReducer(s, END('T5'));
  assert.equal(s.running, false);
  // a direct send cancelled by stop before it started settles as cancelled, with no turn_end
  s = fold(s, [{ type: 'user', text: 'd', mode: 'send' }, { type: 'stopped' }, { type: 'settled', result: { turnId: null, cancelled: true } }]);
  assert.equal(s.running, false);
});

test('chat-state: a failed turn (error, no turn_end) ends it, queued or direct, counted once', () => {
  // queued follow-up fails when it starts
  let s = fold(createChatState('c1'), [
    { type: 'user', text: 'a', mode: 'send' },
    { type: 'user', text: 'b', mode: 'followUp' }, { type: 'queued', chatId: 'c1' }, { type: 'settled', result: { queued: true } },
    END('T1'),
  ]);
  assert.deepEqual([s.running, s.queued], [true, 1]);
  s = chatReducer(s, { type: 'error', chatId: 'c1', message: 'The turn could not finish: provider down' });
  assert.deepEqual([s.running, s.queued], [false, 0]);
  // direct send fails: the error event, then the settle with the same error
  s = fold(s, [
    { type: 'user', text: 'c', mode: 'send' }, { type: 'user', text: 'd', mode: 'followUp' }, { type: 'queued', chatId: 'c1' }, { type: 'settled', result: { queued: true } },
    { type: 'error', chatId: 'c1', message: 'The turn could not finish: boom' },
  ]);
  assert.deepEqual([s.running, s.queued], [true, 1], 'the queued follow-up is next');
  s = chatReducer(s, { type: 'settled', result: { turnId: null, error: 'boom' } });
  assert.deepEqual([s.running, s.queued], [true, 1], 'the failure is not counted twice');
  s = chatReducer(s, END('T9'));
  assert.equal(s.running, false);
  // setup error (no key): an error event and a settle with that error; no turn ran
  s = fold(s, [{ type: 'user', text: 'e', mode: 'send' }, { type: 'error', chatId: 'c1', message: 'OPENROUTER_API_KEY is not set' }, { type: 'settled', result: { turnId: null, error: 'OPENROUTER_API_KEY is not set' } }]);
  assert.equal(s.running, false);
  // the call itself rejected
  s = fold(s, [{ type: 'user', text: 'f', mode: 'send' }, { type: 'settled', result: null }]);
  assert.equal(s.running, false);
  // an error with no chat (the agent could not start) reaches the open chat
  s = chatReducer(s, { type: 'error', chatId: null, message: 'The agent could not start: OPENROUTER_API_KEY is not set' });
  assert.equal(s.items.at(-1).message, 'The agent could not start: OPENROUTER_API_KEY is not set');
});

test('chat-state: a stored transcript loads into the same items', () => {
  const messages = [
    { id: 1, kind: 'pi.system', model: [{ role: 'system', content: [] }] },
    { id: 2, kind: 'zapiski.user', data: { text: 'Fix it', context: { activeFile: 'main.tex' }, turnId: 'T1' } },
    { id: 3, kind: 'pi.user', model: [{ role: 'user', content: [{ type: 'text', text: '<context>…</context>\n\nFix it' }] }] },
    { id: 4, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: 'Reading.' }, { type: 'toolCall', id: 'k1', name: 'read', arguments: { path: 'main.tex' } }] }] },
    { id: 5, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'k1', toolName: 'read', content: [{ type: 'text', text: 'file text' }], isError: false }], data: { diagnostics: [] } },
    { id: 6, kind: 'zapiski.edit', data: { chatId: 'c9', turnId: 'T1', editId: 'e1', path: 'main.tex', target: 'disk', patch: PATCH, added: 1, removed: 1 } },
    { id: 7, kind: 'zapiski.user', data: { text: 'and the refs', steer: true, turnId: 'T1' } },
    { id: 8, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text: 'Done.' }] }] },
    { id: 9, kind: 'zapiski.turn_end', data: { turnId: 'T1', summary: { files: ['main.tex'], added: 1, removed: 1, removedLines: ['Old line.'] } } },
  ];
  const s = chatReducer(createChatState('c9'), { type: 'load', messages });
  assert.deepEqual(s.items.map((i) => i.kind), ['user', 'assistant', 'tool', 'edit', 'user', 'assistant', 'turn']);
  assert.equal(s.items[0].text, 'Fix it');
  assert.equal(s.items[1].text, 'Reading.');
  assert.deepEqual({ name: s.items[2].name, output: s.items[2].output, status: s.items[2].status }, { name: 'read', output: 'file text', status: 'done' });
  assert.equal(s.items[4].mode, 'steer');
  assert.equal(s.items[6].id, 'T1');
  assert.equal(s.running, false);
});

test('chat-state: the panel default model is the runtime default', async () => {
  const { DEFAULT_MODEL } = await import('../editor/chat-state.js');
  const runtime = await import('../src/agent/runtime.mjs');
  assert.equal(DEFAULT_MODEL, runtime.DEFAULT_MODEL);
});

test('chat-state: an undo result with an error message (nothing restored) is shown as an undo error, not as undone', () => {
  let s = fold(createChatState('c1'), [
    { type: 'user', text: 'go', mode: 'send' },
    { type: 'edit', chatId: 'c1', turnId: 'T1', editId: 'e1', path: 'notes/a.tex', target: 'disk', patch: '', added: 0, removed: 0 },
  ]);
  s = chatReducer(s, { type: 'undo_edit_result', editId: 'e1', result: { ok: false, conflicts: [], missing: ['notes/a.tex'], error: 'Nothing was undone: notes/a.tex is not in this edit\'s checkpoints.' } });
  const e = s.items.find((i) => i.id === 'e1');
  assert.equal(e.undone, false);
  assert.match(e.undoError, /Nothing was undone: notes\/a\.tex/);
});

test('chat-state: an edit keeps its quoteWarning (also from a stored transcript)', () => {
  const ev = { type: 'edit', chatId: 'c1', turnId: 'T1', editId: 'e1', path: 'a.tex', target: 'disk', patch: '', added: 0, removed: 0, quoteWarning: 'Unverified quote in a.tex: «x»' };
  const s = chatReducer(createChatState('c1'), ev);
  assert.equal(s.items[0].quoteWarning, 'Unverified quote in a.tex: «x»');
  const loaded = chatReducer(createChatState('c1'), { type: 'load', messages: [{ kind: 'zapiski.edit', data: ev }] });
  assert.equal(loaded.items[0].quoteWarning, 'Unverified quote in a.tex: «x»');
});

test('chat-state: an undone card keeps the undoId for Redo; a redo result makes it undoable again', () => {
  let s = fold(createChatState('c1'), [
    { type: 'user', text: 'go', mode: 'send' },
    { type: 'edit', chatId: 'c1', turnId: 'T1', editId: 'e1', path: 'a.tex', target: 'disk', patch: PATCH, added: 1, removed: 1 },
    { type: 'turn_end', chatId: 'c1', turnId: 'T1', summary: { files: ['a.tex'], added: 1, removed: 1, removedLines: [] } },
  ]);
  s = chatReducer(s, { type: 'undo_edit_result', editId: 'e1', result: { ok: true, conflicts: [], undoId: 'u-1' } });
  assert.equal(s.items.find((i) => i.id === 'e1').redoId, 'u-1');
  s = chatReducer(s, { type: 'redo_result', kind: 'edit', id: 'e1', result: { ok: true, conflicts: [], undoId: 'u-2' } });
  let e = s.items.find((i) => i.id === 'e1');
  assert.equal(e.undone, false);
  assert.equal(e.redoId, null);
  s = chatReducer(s, { type: 'undo_turn_result', turnId: 'T1', result: { ok: true, conflicts: [], undoId: 'u-3' } });
  assert.equal(s.items.find((i) => i.kind === 'turn').redoId, 'u-3');
  assert.equal(s.items.find((i) => i.id === 'e1').undone, true);
  s = chatReducer(s, { type: 'redo_result', kind: 'turn', id: 'T1', result: { ok: false, conflicts: ['a.tex'] } });
  assert.deepEqual(s.items.find((i) => i.kind === 'turn').undoConflicts, ['a.tex']);
  assert.equal(s.items.find((i) => i.kind === 'turn').undone, true);
  s = chatReducer(s, { type: 'redo_result', kind: 'turn', id: 'T1', result: { ok: true, conflicts: [] } });
  assert.equal(s.items.find((i) => i.kind === 'turn').undone, false);
  assert.equal(s.items.find((i) => i.id === 'e1').undone, false, 'the redo of the turn brings its edits back');
});
