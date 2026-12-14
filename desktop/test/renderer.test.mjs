// The editor window's renderer bundle run in jsdom against a fake window.zapiskiEditor: no Electron window opens.
// Checks the wiring of tree, tabs, CodeMirror, save, disk watch, agent buffer edits, recovery and .bib errors.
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

async function bundle() {
  const r = await build({
    entryPoints: [path.join(here, '..', 'editor', 'main.js')], bundle: true, format: 'iife', write: false, logLevel: 'silent',
  });
  return r.outputFiles[0].text;
}

function fakeBridge(files, { bibError = null, recovery = {}, convertError = null } = {}) {
  const calls = { convert: [], updateBuffer: [], writeFile: [], recoverySave: [], recoveryClear: [], settingsSet: [] };
  const handlers = {};
  const rec = { ...recovery };
  let settings = {};
  const enc = new TextEncoder();
  const missing = (p) => Object.assign(new Error(`ENOENT: no such file or directory, open '${p}'`), { code: 'ENOENT' });
  const api = {
    folder: '/fake/paper',
    listTree: async () => {
      const dirs = new Set();
      for (const p of Object.keys(files)) { const parts = p.split('/'); for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/')); }
      return [...[...dirs].map((d) => ({ path: d, dir: true })), ...Object.keys(files).map((p) => ({ path: p, dir: false }))]
        .sort((a, b) => (a.path < b.path ? -1 : 1));
    },
    readFileBytes: async (p) => { if (!(p in files)) throw missing(p); return enc.encode(files[p]); },
    readFile: async (p) => { if (!(p in files)) throw missing(p); return files[p]; },
    writeFile: async (p, text) => { calls.writeFile.push([p, text]); files[p] = text; },
    watch: (cb) => { handlers.watch = cb; return () => {}; },
    mainFiles: async () => [{ path: 'main.tex', magic: {} }],
    bibKeys: async () => { if (bibError) throw new Error(bibError); return [{ key: 'smith2020', title: 'A Title', year: '2020', file: 'refs.bib' }]; },
    updateBuffer: async (p, text) => { calls.updateBuffer.push([p, text]); },
    onBufferSet: (cb) => { handlers.bufferSet = cb; return () => {}; },
    onOpenFile: (cb) => { handlers.openFile = cb; return () => {}; },
    onDocxRequest: (cb) => { handlers.docx = cb; return () => {}; },
    convert: async (p, to) => {
      calls.convert.push([p, to]);
      if (convertError) throw new Error(convertError);
      const out = p.replace(/\.[^.]+$/, `.${to}`);
      files[out] = 'converted';
      return { outPath: out };
    },
    compile: async () => ({ ok: true, cancelled: false, pdfPath: null, pdf: null, problems: [], log: '', ms: 1, source: 'editor' }),
    onCompile: () => () => {},
    gitStatus: async () => ({ isRepo: false, hasRemote: false, branch: null, ahead: 0, behind: 0, changed: [], untracked: [], conflicted: [] }),
    onAgentEvent: () => () => {}, // the agent panel is tested in agent-panel.test.mjs
    recoverySave: async (p, text) => { calls.recoverySave.push([p, text]); rec[p] = { path: p, text, savedAt: '2026-12-13T10:00:00Z' }; },
    recoveryList: async () => Object.values(rec),
    recoveryClear: async (p) => { calls.recoveryClear.push(p); delete rec[p]; },
    settings: {
      get: async () => ({ ...settings }),
      set: async (patch) => { calls.settingsSet.push(patch); settings = { ...settings, ...patch }; return { ...settings }; },
    },
  };
  return { api, calls, handlers, rec };
}

async function boot(files, opts) {
  const code = await bundle();
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', { runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  windows.push(window);
  // Layout APIs jsdom does not implement; CodeMirror measures with them.
  const rect = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };
  window.Range.prototype.getClientRects = () => Object.assign([], { item: () => null });
  window.Range.prototype.getBoundingClientRect = () => rect;
  window.Element.prototype.scrollIntoView = () => {};
  window.confirm = () => true;
  const bridge = fakeBridge(files, opts);
  window.zapiskiEditor = bridge.api;
  window.eval(code);
  await wait(100);
  const $ = (s) => window.document.querySelector(s);
  const $$ = (s) => [...window.document.querySelectorAll(s)];
  const view = () => $('.cm-content').cmTile.root.view; // what EditorView.findFromDOM reads
  const click = (el) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  return { window, $, $$, view, click, ...bridge };
}

const FILES = () => ({
  'main.tex': '\\documentclass{article}\r\n\\begin{document}\r\nHello.\r\n\\end{document}\r\n',
  'refs.bib': '@article{smith2020, title={A Title}, year=2020}\n',
  'notes.md': '# Notes\n',
  'sec/intro.tex': 'Intro.\n',
});

test('renderer: tree with main-file star; open a tab; edit → dirty, buffer sent in CRLF; ⌘S saves CRLF and clears', async () => {
  const r = await boot(FILES());
  const rows = r.$$('.tree-row').map((n) => n.dataset.path);
  assert.deepEqual(rows, ['sec', 'main.tex', 'notes.md', 'refs.bib']);
  assert.ok(r.$('[data-path="main.tex"] .star'));
  assert.equal(r.$('#bib-status').textContent, '1 cite key');
  for (const id of ['#pdf-pane', '#agent-panel', '#md-preview', '#git-bar', '#problems-pane']) assert.ok(r.$(id), id);

  r.click(r.$('[data-path="main.tex"]'));
  await wait(50);
  assert.deepEqual(r.$$('.tab').map((t) => t.title), ['main.tex']);
  assert.equal(r.view().state.doc.toString(), '\\documentclass{article}\n\\begin{document}\nHello.\n\\end{document}\n');

  const v = r.view();
  v.dispatch({ changes: { from: v.state.doc.line(3).to, insert: ' More.' } });
  assert.ok(r.$('.tab.dirty'));
  assert.ok(r.$('[data-path="main.tex"] .dirty'));
  await wait(400);
  assert.deepEqual(r.calls.updateBuffer.at(-1), ['main.tex', '\\documentclass{article}\r\n\\begin{document}\r\nHello. More.\r\n\\end{document}\r\n']);

  r.window.dispatchEvent(new r.window.KeyboardEvent('keydown', { key: 's', metaKey: true }));
  await wait(50);
  assert.deepEqual(r.calls.writeFile.at(-1), ['main.tex', '\\documentclass{article}\r\n\\begin{document}\r\nHello. More.\r\n\\end{document}\r\n']);
  assert.equal(r.$('.tab.dirty'), null);
  assert.deepEqual(r.calls.updateBuffer.at(-1), ['main.tex', null]);
});

test('renderer: disk change reloads a clean tab; on a dirty tab it shows Reload / Keep mine', async () => {
  const r = await boot(FILES());
  r.click(r.$('[data-path="notes.md"]'));
  await wait(50);
  // clean tab: reloaded
  const files = r.api; // writes through the fake bridge change its file map
  await files.writeFile('notes.md', '# Notes\nfrom outside\n');
  r.handlers.watch({ event: 'change', path: 'notes.md' });
  await wait(300);
  assert.equal(r.view().state.doc.toString(), '# Notes\nfrom outside\n');
  assert.equal(r.$('#tab-notice').hidden, true);

  // dirty tab: conflict bar, buffer kept
  const v = r.view();
  v.dispatch({ changes: { from: 0, insert: 'MINE ' } });
  await files.writeFile('notes.md', 'theirs\n');
  r.handlers.watch({ event: 'change', path: 'notes.md' });
  await wait(300);
  assert.equal(r.$('#tab-notice').hidden, false);
  assert.match(r.$('#tab-notice').textContent, /changed on disk/);
  assert.equal(r.view().state.doc.toString(), 'MINE # Notes\nfrom outside\n');
  const reload = [...r.$('#tab-notice').querySelectorAll('button')].find((b) => b.textContent === 'Reload');
  r.click(reload);
  await wait(20);
  assert.equal(r.view().state.doc.toString(), 'theirs\n');
  assert.equal(r.$('#tab-notice').hidden, true);
  assert.equal(r.$('.tab.dirty'), null);
});

test('renderer: agent edit of a dirty buffer updates the tab and writes recovery; typed-since is a conflict', async () => {
  const r = await boot(FILES());
  r.click(r.$('[data-path="sec"]'));
  r.click(r.$('[data-path="sec/intro.tex"]'));
  await wait(50);
  const v = r.view();
  v.dispatch({ changes: { from: 0, insert: 'A ' } });
  await wait(400); // buffer sent to main
  r.handlers.bufferSet({ path: 'sec/intro.tex', text: 'A Intro.\nAgent line.\n' });
  await wait(20);
  assert.equal(r.view().state.doc.toString(), 'A Intro.\nAgent line.\n');
  assert.deepEqual(r.calls.recoverySave.at(-1), ['sec/intro.tex', 'A Intro.\nAgent line.\n']);

  // the user types, then an agent edit based on the older text arrives before the buffer was sent
  r.view().dispatch({ changes: { from: 0, insert: 'B ' } });
  r.handlers.bufferSet({ path: 'sec/intro.tex', text: 'agent again\n' });
  await wait(20);
  assert.equal(r.view().state.doc.toString(), 'B A Intro.\nAgent line.\n');
  assert.match(r.$('#tab-notice').textContent, /agent edited/);
});

test('renderer: recovery copies are offered on open and restored as unsaved changes; unchanged ones are dropped', async () => {
  const r = await boot(FILES(), {
    recovery: {
      'notes.md': { path: 'notes.md', text: '# Notes\nrecovered\n', savedAt: '2026-12-13T09:00:00Z' },
      'refs.bib': { path: 'refs.bib', text: '@article{smith2020, title={A Title}, year=2020}\n', savedAt: null },
    },
  });
  await wait(50);
  assert.deepEqual(r.calls.recoveryClear, ['refs.bib']); // same as on disk: nothing to recover
  const n = r.$$('.notice').find((x) => /notes\.md were recovered/.test(x.textContent));
  assert.ok(n);
  r.click([...n.querySelectorAll('button')].find((b) => b.textContent === 'Restore'));
  await wait(50);
  assert.equal(r.view().state.doc.toString(), '# Notes\nrecovered\n');
  assert.ok(r.$('.tab.dirty'));
  assert.deepEqual(r.calls.writeFile, []); // nothing written until saved
});

test('renderer: a BibError is shown in the status bar and as a notice, not hidden', async () => {
  const r = await boot(FILES(), { bibError: 'refs.bib:3: unexpected end of input' });
  await wait(50);
  assert.match(r.$('#bib-status').textContent, /BibTeX error/);
  assert.equal(r.$('#bib-status').hidden, false);
  assert.ok(r.$$('.notice.bad').some((x) => x.textContent.includes('refs.bib:3: unexpected end of input')));
});

test('renderer: closing the window keeps dirty buffers as recovery copies; autosave toggle writes the setting', async () => {
  const r = await boot(FILES());
  r.click(r.$('[data-path="notes.md"]'));
  await wait(50);
  r.view().dispatch({ changes: { from: 0, insert: 'x' } });
  r.window.dispatchEvent(new r.window.Event('beforeunload'));
  await wait(20);
  assert.deepEqual(r.calls.recoverySave.at(-1), ['notes.md', 'x# Notes\n']);

  const box = r.$('#autosave');
  assert.equal(box.checked, false);
  box.checked = true;
  box.dispatchEvent(new r.window.Event('change'));
  await wait(50);
  assert.equal(JSON.stringify(r.calls.settingsSet.at(-1)), '{"autosave":true}'); // object made in the page's realm
  assert.deepEqual(r.calls.writeFile.at(-1), ['notes.md', 'x# Notes\n']); // turning it on saves dirty tabs
});

test('renderer: a lone CR stays a character in CodeMirror; edit + revert is clean; save keeps every other byte', async () => {
  const files = { ...FILES(), 'cr.tex': 'one\rtwo\r\nthree\nfour\r\n' };
  const r = await boot(files);
  r.click(r.$('[data-path="cr.tex"]'));
  await wait(50);
  const v = r.view();
  assert.equal(v.state.doc.lines, 4); // "one\rtwo", "three", "four", ""
  assert.equal(v.state.doc.toString(), 'one\rtwo\nthree\nfour\n');
  v.dispatch({ changes: { from: 0, insert: 'X' } });
  assert.ok(r.$('.tab.dirty'));
  v.dispatch({ changes: { from: 0, to: 1 } });
  assert.equal(r.$('.tab.dirty'), null);
  const at = v.state.doc.line(2).to;
  v.dispatch({ changes: { from: at, insert: '!' } });
  r.window.dispatchEvent(new r.window.KeyboardEvent('keydown', { key: 's', metaKey: true }));
  await wait(50);
  assert.deepEqual(r.calls.writeFile.at(-1), ['cr.tex', 'one\rtwo\r\nthree!\nfour\r\n']);
});

// Paste `text` at the end of the document through CodeMirror's own DOM handlers.
function pasteAtEnd(r, text) {
  const v = r.view();
  v.dispatch({ selection: { anchor: v.state.doc.length } });
  const ev = new r.window.Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(ev, 'clipboardData', { value: { getData: (type) => (type === 'text/plain' ? text : '') } });
  v.contentDOM.dispatchEvent(ev);
}

test('renderer: pasted CRLF text into a CRLF file is saved as CRLF (no CR CR LF)', async () => {
  const r = await boot(FILES());
  r.click(r.$('[data-path="main.tex"]'));
  await wait(50);
  pasteAtEnd(r, 'a\r\nb');
  assert.ok(!r.view().state.doc.toString().includes('\r'));
  r.window.dispatchEvent(new r.window.KeyboardEvent('keydown', { key: 's', metaKey: true }));
  await wait(50);
  const saved = r.calls.writeFile.at(-1)[1];
  assert.ok(saved.endsWith('\\end{document}\r\na\r\nb'), JSON.stringify(saved));
  assert.ok(!saved.includes('\r\r'), JSON.stringify(saved));
});

test('renderer: pasted CRLF (and lone CR) text into an LF file is saved as LF', async () => {
  const r = await boot(FILES());
  r.click(r.$('[data-path="notes.md"]'));
  await wait(50);
  pasteAtEnd(r, 'a\r\nb');
  pasteAtEnd(r, '\r\nc\rd');
  assert.equal(r.view().state.doc.toString(), '# Notes\na\nb\nc\nd');
  r.window.dispatchEvent(new r.window.KeyboardEvent('keydown', { key: 's', metaKey: true }));
  await wait(50);
  const saved = r.calls.writeFile.at(-1)[1];
  assert.ok(!saved.includes('\r'), JSON.stringify(saved));
  assert.equal(saved, '# Notes\na\nb\nc\nd');
});

test('renderer: the first edit reaches main at once; later keystrokes are debounced', async () => {
  const r = await boot(FILES());
  r.click(r.$('[data-path="notes.md"]'));
  await wait(50);
  r.view().dispatch({ changes: { from: 0, insert: 'a' } });
  assert.deepEqual(r.calls.updateBuffer.at(-1), ['notes.md', 'a# Notes\n']);
  r.view().dispatch({ changes: { from: 1, insert: 'b' } });
  assert.deepEqual(r.calls.updateBuffer.at(-1), ['notes.md', 'a# Notes\n']);
  await wait(400);
  assert.deepEqual(r.calls.updateBuffer.at(-1), ['notes.md', 'ab# Notes\n']);
});

test('renderer: saving with an open conflict bar does not write; it asks to settle the bar first', async () => {
  const r = await boot(FILES());
  r.click(r.$('[data-path="notes.md"]'));
  await wait(50);
  r.view().dispatch({ changes: { from: 0, insert: 'MINE ' } });
  await r.api.writeFile('notes.md', 'theirs\n');
  const writes = r.calls.writeFile.length;
  r.handlers.watch({ event: 'change', path: 'notes.md' });
  await wait(300);
  assert.equal(r.$('#tab-notice').hidden, false);
  r.window.dispatchEvent(new r.window.KeyboardEvent('keydown', { key: 's', metaKey: true }));
  await wait(50);
  assert.equal(r.calls.writeFile.length, writes);
  assert.ok(r.$$('.notice.warn').some((x) => /was not saved/.test(x.textContent)));
  // Keep mine, then saving overwrites deliberately
  r.click([...r.$('#tab-notice').querySelectorAll('button')].find((b) => b.textContent === 'Keep mine'));
  r.window.dispatchEvent(new r.window.KeyboardEvent('keydown', { key: 's', metaKey: true }));
  await wait(50);
  assert.deepEqual(r.calls.writeFile.at(-1), ['notes.md', 'MINE # Notes\n']);
});

test('renderer: right-click a file offers Convert to; success opens the new file in a tab', async () => {
  const r = await boot(FILES());
  r.$('[data-path="notes.md"]').dispatchEvent(new r.window.MouseEvent('contextmenu', { bubbles: true, clientX: 5, clientY: 5 }));
  const items = r.$$('.tree-menu button').map((b) => b.textContent);
  assert.deepEqual(items, ['Convert to tex', 'Convert to docx']);
  r.click(r.$$('.tree-menu button')[0]);
  await wait(100);
  assert.deepEqual(r.calls.convert, [['notes.md', 'tex']]);
  assert.equal(r.$('.tree-menu'), null);
  assert.deepEqual(r.$$('.tab').map((t) => t.title), ['notes.tex']);
});

test('renderer: a failed conversion shows the error verbatim and opens nothing', async () => {
  const r = await boot(FILES(), { convertError: 'notes.tex already exists; not overwriting it.' });
  r.$('[data-path="notes.md"]').dispatchEvent(new r.window.MouseEvent('contextmenu', { bubbles: true }));
  r.click(r.$$('.tree-menu button')[0]);
  await wait(100);
  assert.match(r.window.document.body.textContent, /notes\.tex already exists; not overwriting it\./);
  assert.deepEqual(r.$$('.tab').map((t) => t.title), []);
});

test('renderer: Restore over a tab with unsaved changes asks first; No keeps the typed text', async () => {
  const r = await boot(FILES(), { recovery: { 'notes.md': { path: 'notes.md', text: '# Notes\nrecovered\n', savedAt: '2026-12-13T09:00:00Z' } } });
  await wait(50);
  r.click(r.$('[data-path="notes.md"]'));
  await wait(50);
  r.view().dispatch({ changes: { from: r.view().state.doc.length, insert: 'typed now\n' } });
  await wait(20);
  const asked = [];
  r.window.confirm = (m) => { asked.push(m); return false; };
  const restoreButton = () => {
    const n = r.$$('.notice').find((x) => /notes\.md were recovered/.test(x.textContent));
    return n && [...n.querySelectorAll('button')].find((b) => b.textContent === 'Restore');
  };
  r.click(restoreButton());
  await wait(50);
  assert.equal(asked.length, 1);
  assert.match(asked[0], /notes\.md has unsaved changes/);
  assert.equal(r.view().state.doc.toString(), '# Notes\ntyped now\n');
  r.window.confirm = (m) => { asked.push(m); return true; };
  assert.ok(restoreButton(), 'the recovery notice stays after No');
  r.click(restoreButton());
  await wait(50);
  assert.equal(r.view().state.doc.toString(), '# Notes\nrecovered\n');
});
