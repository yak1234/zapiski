// The agent panel (agent-panel.js + chat-state.js + markdown.js) inside the editor bundle, run in jsdom against a
// fake window.zapiskiEditor whose agent calls are recorded and whose events the test pushes. No Electron, no model.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';

const here = path.dirname(fileURLToPath(import.meta.url));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const windows = [];
afterEach(() => { while (windows.length) windows.pop().close(); });

let code;
async function bundle() {
  if (code) return code;
  const fake = path.join(here, 'fixtures', 'editor', 'fake-pdfjs.js');
  const r = await build({
    entryPoints: [path.join(here, '..', 'editor', 'main.js')], bundle: true, format: 'iife', write: false, logLevel: 'silent',
    plugins: [{ name: 'fake-pdfjs', setup(b) { b.onResolve({ filter: /^\.\/pdfjs\.js$/ }, () => ({ path: fake })); } }],
  });
  code = r.outputFiles[0].text;
  return code;
}

const PATCH = '===================================================================\n--- a/main.tex\n+++ b/main.tex\n@@ -1,3 +1,3 @@\n \\documentclass{article}\n-Old line.\n+New line.\n \\end{document}\n';

function fakeBridge(files, { settings: s0 = {}, chats = [], stored = {}, undo = {} } = {}) {
  const calls = { agentSend: [], agentSteer: [], agentFollowUp: [], agentStop: [], agentUndoEdit: [], agentUndoTurn: [], agentUndoUndo: [], settingsSet: [], compile: [], loadChat: [] };
  const handlers = {};
  const sends = [];
  let settings = { ...s0 };
  const enc = new TextEncoder();
  const plain = (v) => JSON.parse(JSON.stringify(v ?? null));
  const api = {
    folder: '/fake/paper',
    listTree: async () => [{ path: 'sec', dir: true }, ...Object.keys(files).map((p) => ({ path: p, dir: false }))],
    readFileBytes: async (p) => enc.encode(files[p]),
    readFile: async (p) => files[p],
    writeFile: async (p, text) => { files[p] = text; },
    watch: () => () => {},
    mainFiles: async () => [{ path: 'main.tex', magic: {} }],
    bibKeys: async () => [],
    updateBuffer: async () => {},
    onBufferSet: () => () => {},
    onOpenFile: () => () => {},
    onDocxRequest: () => () => {},
    recoverySave: async () => {},
    recoveryList: async () => [],
    recoveryClear: async () => {},
    compile: async (main, engine) => {
      calls.compile.push([main, engine]);
      return { ok: false, cancelled: false, pdfPath: null, pdf: null, problems: [{ severity: 'error', file: 'main.tex', line: 2, message: 'Undefined control sequence.' }], log: 'log', ms: 900, source: 'editor' };
    },
    onCompile: () => () => {},
    agentSend: (chatId, msg) => { calls.agentSend.push([chatId, plain(msg)]); return new Promise((resolve) => sends.push(resolve)); },
    agentSteer: async (chatId, text) => { calls.agentSteer.push([chatId, text]); return { steered: true }; },
    agentFollowUp: async (chatId, text, context) => { calls.agentFollowUp.push([chatId, text, plain(context)]); return { queued: true }; },
    agentStop: async (chatId) => { calls.agentStop.push(chatId); },
    agentUndoEdit: async (chatId, editId) => { calls.agentUndoEdit.push([chatId, editId]); return undo.edit ?? { ok: true, conflicts: [] }; },
    agentUndoTurn: async (chatId, turnId) => { calls.agentUndoTurn.push([chatId, turnId]); return undo.turn ?? { ok: true, conflicts: [] }; },
    agentUndoUndo: async (chatId, undoId) => { calls.agentUndoUndo.push([chatId, undoId]); return undo.redo ?? { ok: true, conflicts: [], undoId: 'u-redo' }; },
    gitStatus: async () => ({ isRepo: false, hasRemote: false, branch: null, ahead: 0, behind: 0, changed: [], untracked: [], conflicted: [] }),
    onAgentEvent: (cb) => { (handlers.agentAll ??= []).push(cb); handlers.agent = (e) => { for (const h of handlers.agentAll) h(e); }; return () => {}; },
    agentBusy: async () => false,
    piOptions: async () => ({ defaultModel: 'deepseek/deepseek-v4.1-flash-1017',
      models: [{ id: 'deepseek/deepseek-chat', levels: ['low', 'high'] }] }),
    chats: async () => chats,
    loadChat: async (id) => { calls.loadChat.push(id); return stored[id]; },
    settings: {
      get: async () => ({ ...settings }),
      set: async (patch) => { calls.settingsSet.push(plain(patch)); settings = { ...settings, ...patch }; return { ...settings }; },
    },
  };
  return { api, calls, handlers, sends };
}

async function boot(files, opts) {
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', { runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  windows.push(window);
  const rect = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };
  window.Range.prototype.getClientRects = () => Object.assign([], { item: () => null });
  window.Range.prototype.getBoundingClientRect = () => rect;
  window.Element.prototype.scrollIntoView = () => {};
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  window.HTMLDialogElement.prototype.close = function () { this.open = false; };
  window.confirm = () => true;
  const bridge = fakeBridge(files, opts);
  if (opts?.documents) bridge.api.literatureDocuments = async () => opts.documents;
  if (opts?.screenshot) bridge.api.screenshot = true;
  window.zapiskiEditor = bridge.api;
  window.eval(await bundle());
  await wait(100);
  const $ = (s) => window.document.querySelector(s);
  const $$ = (s) => [...window.document.querySelectorAll(s)];
  const click = (el) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  const input = () => $('#agent-input');
  const type = (text) => { const i = input(); i.value = text; i.selectionStart = i.selectionEnd = text.length; i.dispatchEvent(new window.Event('input', { bubbles: true })); };
  const key = (k, mods = {}) => input().dispatchEvent(new window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...mods }));
  const emit = (e) => bridge.handlers.agent(e);
  const chatId = () => $('#agent-panel').dataset.chatId;
  return { window, $, $$, click, input, type, key, emit, chatId, ...bridge };
}

const FILES = () => ({
  'main.tex': '\\documentclass{article}\nOld line.\n\\end{document}\n',
  'sec/intro.tex': 'Intro.\n',
  'refs.bib': '@article{smith2020, title={A}}\n',
});

test('agent panel: header shows the default model; Enter sends text with the editor context', async () => {
  const r = await boot(FILES());
  assert.equal(r.$('#agent-model').textContent, 'deepseek/deepseek-v4.1-flash-1017');
  assert.ok(r.chatId(), 'a chat id exists before the first message');

  r.click(r.$('[data-path="main.tex"]'));
  await wait(50);
  // select line 2 ("Old line.") in CodeMirror
  const view = r.$('.cm-content').cmTile.root.view;
  const line = view.state.doc.line(2);
  view.dispatch({ selection: { anchor: line.from, head: line.to } });

  r.type('Rewrite this');
  r.key('Enter');
  await wait(20);
  assert.equal(r.calls.agentSend.length, 1);
  const [id, msg] = r.calls.agentSend[0];
  assert.equal(id, r.chatId());
  assert.equal(msg.text, 'Rewrite this');
  assert.equal(msg.context.activeFile, 'main.tex');
  assert.equal(msg.context.mainFile, 'main.tex');
  assert.equal(msg.context.selection, 'Old line.');
  assert.deepEqual(msg.context.selectionLines, [2, 2]);
  assert.deepEqual(msg.context.cursor, { line: 2, column: 10 });
  assert.equal(r.input().value, '', 'the composer is cleared');
  assert.ok(r.$('.chat-item.user').textContent.includes('Rewrite this'));
  assert.ok(!r.$('#agent-stop').hidden, 'Stop shows while the turn runs');
});

test('agent panel: streamed Markdown is sanitised and renders KaTeX; tool, edit and turn cards; Undo', async () => {
  const r = await boot(FILES(), { undo: { turn: { ok: false, conflicts: ['main.tex'] } } });
  r.type('go');
  r.key('Enter');
  await wait(10);
  const c = r.chatId();
  r.emit({ type: 'text', chatId: c, delta: 'Here is **bold** and $x^2$ <img src=x onerror="alert(1)"> ' });
  r.emit({ type: 'text', chatId: c, delta: '[link](javascript:alert(1)) <script>bad()</script>' });
  const md = r.$('.chat-item.assistant .md');
  assert.ok(md.querySelector('strong'));
  assert.ok(md.querySelector('.katex'), 'math is rendered by KaTeX');
  assert.equal(md.querySelector('img'), null, 'raw HTML is not rendered');
  assert.equal(md.querySelector('script'), null);
  assert.ok(![...md.querySelectorAll('a')].some((a) => /javascript/i.test(a.getAttribute('href') ?? '')), 'no javascript: links');

  const out = 'line\n'.repeat(30000);
  r.emit({ type: 'tool_start', chatId: c, toolId: 't1', name: 'bash', input: { command: 'ls -la' } });
  const card = r.$('.chat-item.tool');
  assert.ok(card.classList.contains('running'));
  assert.ok(card.textContent.includes('ls -la'));
  r.emit({ type: 'tool_end', chatId: c, toolId: 't1', name: 'bash', input: { command: 'ls -la' }, output: out });
  const card2 = r.$('.chat-item.tool');
  assert.ok(card2.classList.contains('done'));
  const outBox = card2.querySelector('details.tool-output');
  assert.ok(outBox && !outBox.open, 'output is folded');
  assert.equal(outBox.querySelector('pre').textContent, out, 'output is whole, never cut');
  r.emit({ type: 'tool_start', chatId: c, toolId: 't2', name: 'write', input: { path: '/etc/x' } });
  r.emit({ type: 'tool_end', chatId: c, toolId: 't2', name: 'write', input: {}, output: 'Blocked: writing outside the folder' });
  r.emit({ type: 'blocked', chatId: c, reason: 'writing outside the folder' });
  assert.ok(r.$$('.chat-item.tool')[1].classList.contains('failed'));
  assert.ok(r.$('.chat-item.blocked').textContent.includes('writing outside the folder'));

  r.emit({ type: 'edit', chatId: c, turnId: 'T1', editId: 'e1', path: 'main.tex', target: 'disk', patch: PATCH, added: 1, removed: 1, citeWarning: 'Cite key nobody2000 is not in any .bib file of the folder.', quoteWarning: 'Unverified quote in main.tex: «made up»' });
  const edit = r.$('.chat-item.edit');
  assert.ok(edit.textContent.includes('main.tex'));
  assert.ok(edit.querySelector('.count-add').textContent.includes('+1'));
  assert.ok(edit.querySelector('.count-del').textContent.includes('−1'));
  assert.equal(edit.querySelector('.diff .add').textContent, '+New line.');
  assert.equal(edit.querySelector('.diff .del').textContent, '-Old line.');
  assert.ok(edit.querySelector('.cite-warning').textContent.includes('nobody2000'));
  assert.ok(edit.querySelector('.quote-warning').textContent.includes('made up'));

  r.emit({ type: 'error', chatId: c, message: 'Provider said: 429\n' + 'detail '.repeat(3000) });
  assert.equal(r.$('.chat-item.error pre').textContent, 'Provider said: 429\n' + 'detail '.repeat(3000));

  r.emit({ type: 'turn_end', chatId: c, turnId: 'T1', summary: { files: ['main.tex'], added: 1, removed: 1, removedLines: ['Old line.'] } });
  r.sends.shift()({ turnId: 'T1' });
  await wait(10);
  assert.ok(r.$('#agent-stop').hidden, 'Stop hides at turn end');
  const turn = r.$('.chat-item.turn');
  assert.ok(turn.textContent.includes('main.tex'));
  assert.equal(turn.querySelector('.removed-lines li').textContent, 'Old line.');

  r.click(edit.querySelector('button.undo'));
  await wait(10);
  assert.deepEqual(r.calls.agentUndoEdit, [[c, 'e1']]);
  assert.ok(r.$('.chat-item.edit').classList.contains('undone'));

  r.click(r.$('.chat-item.turn button.undo'));
  await wait(10);
  assert.deepEqual(r.calls.agentUndoTurn, [[c, 'T1']]);
  assert.ok(r.$('.chat-item.turn .undo-conflicts').textContent.includes('main.tex'), 'conflicts shown plainly');
});

test('agent panel: while a turn runs Enter steers, ⌥Enter queues a follow-up, Stop stops', async () => {
  const r = await boot(FILES());
  r.type('first');
  r.key('Enter');
  await wait(10);
  r.type('also this');
  r.key('Enter');
  await wait(10);
  assert.deepEqual(r.calls.agentSteer, [[r.chatId(), 'also this']]);
  r.type('afterwards compile');
  r.key('Enter', { altKey: true });
  await wait(10);
  assert.equal(r.calls.agentFollowUp.length, 1);
  assert.equal(r.calls.agentFollowUp[0][1], 'afterwards compile');
  assert.equal(typeof r.calls.agentFollowUp[0][2], 'object');
  r.emit({ type: 'queued', chatId: r.chatId() });
  assert.ok(r.$$('.chat-item.user').some((n) => n.classList.contains('steer')));
  assert.ok(r.$$('.chat-item.user').some((n) => n.classList.contains('followUp')));
  r.click(r.$('#agent-stop'));
  await wait(10);
  assert.deepEqual(r.calls.agentStop, [r.chatId()]);
  // Shift+Enter is a newline, never a send
  r.type('a');
  r.key('Enter', { shiftKey: true });
  assert.equal(r.calls.agentSteer.length, 1);
});

test('agent panel: / commands (/compile, /undo, /new) and @ attaches a file from the tree', async () => {
  const r = await boot(FILES());
  r.type('/');
  const items = r.$$('#agent-menu .menu-item').map((n) => n.dataset.value);
  assert.deepEqual(items, ['/new', '/compile', '/undo']);
  r.type('/comp');
  assert.deepEqual(r.$$('#agent-menu .menu-item').map((n) => n.dataset.value), ['/compile']);
  r.key('Enter');
  await wait(50);
  assert.equal(r.calls.compile.length, 1, '/compile runs the compile');
  assert.equal(r.calls.agentSend.length, 0);

  // a finished turn to undo
  const c = r.chatId();
  r.emit({ type: 'turn_end', chatId: c, turnId: 'T9', summary: { files: ['main.tex'], added: 1, removed: 0, removedLines: [] } });
  r.type('/undo');
  r.key('Enter');
  await wait(10);
  assert.deepEqual(r.calls.agentUndoTurn, [[c, 'T9']]);

  r.type('/new');
  r.key('Enter');
  await wait(10);
  assert.notEqual(r.chatId(), c);
  assert.equal(r.$$('.chat-item').length, 0);

  r.type('look at @int');
  const files = r.$$('#agent-menu .menu-item').map((n) => n.dataset.value);
  assert.deepEqual(files, ['sec/intro.tex'], 'only files, matched by the text after @');
  r.key('Enter');
  assert.equal(r.input().value, 'look at @sec/intro.tex ');
  r.type(r.input().value + 'please');
  r.key('Enter');
  await wait(10);
  const [, msg] = r.calls.agentSend.at(-1);
  assert.equal(msg.text, 'look at @sec/intro.tex please');
  assert.deepEqual(msg.context.files, ['sec/intro.tex']);
});

test('agent panel: the chats of the folder are listed and a stored chat loads; model is settable', async () => {
  const stored = {
    old1: {
      chat_id: 'old1', title: 'Earlier chat', updated: 1765000000, messages: [
        { id: 1, kind: 'zapiski.user', data: { text: 'Earlier question', context: {}, turnId: 'T1' } },
        { id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text: 'Earlier answer' }] }] },
        { id: 3, kind: 'zapiski.turn_end', data: { turnId: 'T1', summary: { files: [], added: 0, removed: 0, removedLines: [] } } },
      ],
    },
  };
  const r = await boot(FILES(), { chats: [{ chat_id: 'old1', title: 'Earlier chat', updated: 1765000000 }], stored });
  r.click(r.$('#agent-sessions'));
  await wait(20);
  const rows = r.$$('#agent-session-list .session');
  assert.equal(rows.length, 1);
  assert.ok(rows[0].textContent.includes('Earlier chat'));
  r.click(rows[0]);
  await wait(20);
  assert.deepEqual(r.calls.loadChat, ['old1']);
  assert.equal(r.chatId(), 'old1');
  assert.ok(r.$('.chat-item.user').textContent.includes('Earlier question'));
  assert.ok(r.$('.chat-item.assistant').textContent.includes('Earlier answer'));

  r.click(r.$('#agent-model'));
  await wait(20);
  const box = r.$('#pi-model');
  box.value = 'deepseek/deepseek-chat';
  box.dispatchEvent(new r.window.Event('input'));
  r.$('#pi-thinking').value = 'low';
  r.$('#pi-instructions').value = 'Preserve spelling';
  r.$('#pi-dialog form').dispatchEvent(new r.window.Event('submit', { cancelable: true }));
  await wait(20);
  assert.deepEqual(r.calls.settingsSet.at(-1), { model: 'deepseek/deepseek-chat', thinkingLevel: 'low', instructions: 'Preserve spelling' });
  assert.equal(r.$('#agent-model').textContent, 'deepseek/deepseek-chat');
});

test('agent panel: files attached with @ reach the model in the context block', async () => {
  const { userContent } = await import('../src/agent/prompts.mjs');
  const out = userContent('look at @sec/intro.tex', { activeFile: 'main.tex', files: ['sec/intro.tex', 'refs.bib'] });
  assert.match(out, /attached files: sec\/intro\.tex, refs\.bib/);
  assert.ok(out.endsWith('look at @sec/intro.tex'));
});

test('agent panel: the event hook for screenshots exists only in a ZAPISKI_SCREENSHOT run', async () => {
  const plain = await boot(FILES());
  assert.equal(plain.window.__zapiskiAgentDebug, undefined);
  const shot = await boot(FILES(), { screenshot: true });
  const hook = shot.window.__zapiskiAgentDebug;
  hook.emit({ type: 'text', chatId: hook.chatId(), delta: 'from the hook' });
  assert.ok(shot.$('.chat-item.assistant').textContent.includes('from the hook'));
});

test('agent panel: diff keeps changed lines starting with --- or +++ (headers skipped only before the first @@)', async () => {
  const r = await boot(FILES());
  const patch = '===================================================================\n--- a/notes.md\n+++ b/notes.md\n@@ -1,3 +1,3 @@\n Title\n--- old rule\n+++ new rule\n End\n';
  r.emit({ type: 'edit', chatId: r.chatId(), turnId: 'T1', editId: 'e1', path: 'notes.md', target: 'disk', patch, added: 1, removed: 1 });
  const lines = r.$$('.chat-item.edit .diff span').map((n) => [n.className, n.textContent]);
  assert.deepEqual(lines, [['hunk', '@@ -1,3 +1,3 @@'], ['ctx', ' Title'], ['del', '--- old rule'], ['add', '+++ new rule'], ['ctx', ' End']]);
});

test('agent panel: a send queued behind another turn leaves Stop hidden once its turn ends', async () => {
  const r = await boot(FILES());
  r.type('go');
  r.key('Enter');
  r.emit({ type: 'queued', chatId: r.chatId() });
  r.sends.shift()({ queued: true });
  await wait(10);
  assert.ok(!r.$('#agent-stop').hidden);
  r.emit({ type: 'turn_end', chatId: r.chatId(), turnId: 'T1', summary: { files: [], added: 0, removed: 0, removedLines: [] } });
  assert.ok(r.$('#agent-stop').hidden, 'not stuck running');
});

test('agent panel: an undone edit offers Redo (undo of the undo); after it the card can be undone again', async () => {
  const r = await boot(FILES(), { undo: { edit: { ok: true, conflicts: [], undoId: 'u-1' } } });
  r.type('go');
  r.key('Enter');
  await wait(10);
  const c = r.chatId();
  r.emit({ type: 'edit', chatId: c, turnId: 'T1', editId: 'e1', path: 'main.tex', target: 'disk', patch: PATCH, added: 1, removed: 1 });
  assert.equal(r.$('.chat-item.edit button.redo'), null, 'no Redo before an undo');
  r.click(r.$('.chat-item.edit button.undo'));
  await wait(10);
  const redo = r.$('.chat-item.edit button.redo');
  assert.ok(redo, 'Redo on the undone card');
  r.click(redo);
  await wait(10);
  assert.deepEqual(r.calls.agentUndoUndo, [[c, 'u-1']]);
  const card = r.$('.chat-item.edit');
  assert.ok(!card.classList.contains('undone'));
  assert.equal(card.querySelector('button.undo').disabled, false);
  assert.equal(card.querySelector('button.redo'), null);
});

test('@ selects a literature document for the turn and the picker can clear it', async () => {
  const doc = { docid: '#abc123', collection: 'lit', label: 'Asseraf — Electric News', citekey: 'asseraf2019' };
  const r = await boot(FILES(), { documents: [doc] });
  r.type('Quote @electric');
  r.key('Enter');
  const picker = r.$('#agent-document');
  assert.equal(picker.value, doc.docid);
  assert.equal(r.input().value, 'Quote ');
  picker.value = '';
  picker.dispatchEvent(new r.window.Event('change'));
  picker.value = doc.docid;
  picker.dispatchEvent(new r.window.Event('change'));
  r.key('Enter');
  await wait(10);
  assert.deepEqual(r.calls.agentSend.at(-1)[1].context.literatureDocument, doc);
  assert.equal(picker.disabled, true);
});

test('mode is sent on each turn and a new chat starts in review mode', async () => {
  const r = await boot(FILES());
  const mode = r.$('#agent-mode');
  assert.equal(mode.value, 'agent');
  mode.value = 'ask';
  mode.dispatchEvent(new r.window.Event('change'));
  r.type('Explain this section');
  r.key('Enter');
  await wait(10);
  assert.equal(r.calls.agentSend[0][1].context.agentMode,'ask');
  assert.equal(mode.disabled, true);
  r.click(r.$('#agent-new'));
  assert.equal(mode.value,'agent');
});

test('live selection is visible before send and clearing it removes the attached passage', async () => {
  const r = await boot(FILES());
  r.click(r.$('[data-path="main.tex"]'));
  await wait(40);
  const view = r.$('.cm-content').cmTile.root.view;
  const line = view.state.doc.line(2);
  view.dispatch({ selection:{anchor:line.to,head:line.from} });
  const card = r.$('#agent-selection');
  assert.equal(card.hidden,false);
  assert.match(card.textContent,/main.tex · L2 · 2 words/);
  assert.equal(card.querySelector('.selection-snippet').textContent, 'Old line.');
  assert.equal(r.calls.agentSend.length,0);
  r.click(card.querySelector('.selection-clear'));
  assert.equal(card.hidden,true);
  r.type('Explain this file');
  r.key('Enter');
  assert.equal(r.calls.agentSend[0][1].context.selection,undefined);
});

test('a selected PDF passage is attached as read-only reference material', async () => {
  const r = await boot(FILES());
  r.click(r.$('[data-path="main.tex"]'));
  await wait(40);
  const page = r.window.document.createElement('div');
  page.className = 'pdf-page';
  page.dataset.page = '3';
  page.textContent = 'A passage from the compiled PDF.';
  r.$('#pdf-pane').append(page);
  r.window.getSelection().selectAllChildren(page);
  r.window.document.dispatchEvent(new r.window.Event('selectionchange'));
  assert.match(r.$('#agent-selection').textContent,/PDF p. 3/);
  r.type('Explain this');
  r.key('Enter');
  const c = r.calls.agentSend[0][1].context;
  assert.equal(c.agentMode,'ask');
  assert.equal(c.pdfSelection.text,page.textContent);
  assert.equal(c.selection,undefined);
});

test('a selection made during a running turn queues a new, accurately scoped follow-up', async () => {
  const r = await boot(FILES());
  r.click(r.$('[data-path="main.tex"]'));
  await wait(45);
  r.type('Explain the argument');
  r.key('Enter');
  const view = r.$('.cm-content').cmTile.root.view;
  const line = view.state.doc.line(2);
  view.dispatch({selection:{anchor:line.from,head:line.from+3}});
  r.type('Revise this');
  r.key('Enter');
  assert.equal(r.calls.agentSteer.length,0);
  const context = r.calls.agentFollowUp[0][2];
  assert.equal(context.selection,'Old');
  assert.equal(context.selectionStart,line.from);
  assert.deepEqual(context.selectionLines,[2,2]);
});

test('copy original message, code, reply and tool output without losing selected streaming text', async () => {
  const r = await boot(FILES());
  const copied = [];
  Object.defineProperty(r.window.navigator,'clipboard',{value:{writeText: async s => copied.push(s)}});
  r.type('My message');
  r.key('Enter');
  await wait(10);
  const chatId = r.chatId();
  const first = 'First **words**\n\n~~~sql\nSELECT 42;\n~~~\n';
  r.emit({type:'text',chatId,delta:first});
  const selection = r.window.getSelection();
  selection.selectAllChildren(r.$('.assistant strong'));
  r.emit({type:'text',chatId,delta:'More'});
  assert.equal(selection.toString(),'words');
  selection.removeAllRanges();
  r.window.document.dispatchEvent(new r.window.Event('selectionchange'));
  r.emit({type:'tool_start',chatId,toolId:'t',name:'sqlite_query',input:{}});
  r.emit({type:'tool_end',chatId,toolId:'t',name:'sqlite_query',input:{},output:'42'});
  for (const b of r.$$('.chat-copy')) r.click(b);
  assert.deepEqual(copied,['My message','SELECT 42;\n',first+'More','42']);
});

test('a setup failure leaves the message ready to retry after configuring the key', async () => {
  const r = await boot(FILES());
  r.type('Check this citation');
  r.key('Enter');
  await wait(20);
  r.sends.shift()({turnId:null,error:'OPENROUTER_API_KEY is not set'});
  await wait(20);
  assert.equal(r.input().value,'Check this citation');
});
