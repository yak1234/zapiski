// The editor window's live compile wiring (main.js + compile-loop + pdf + problems) in jsdom against a fake
// window.zapiskiEditor and a fake pdf.js. No Electron window opens, no latexmk runs.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { JSDOM, VirtualConsole } from 'jsdom';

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

const okResult = (pages, problems = []) => ({ ok: true, cancelled: false, pdfPath: '/c/out/main.pdf', pdf: new Uint8Array([pages]), problems, log: 'latexmk ok', ms: 1200, source: 'editor' });
const failResult = (problems, log = '! Undefined control sequence.\nl.3 \\foo') => ({ ok: false, cancelled: false, pdfPath: '/c/out/main.pdf', pdf: new Uint8Array([9]), problems, log, ms: 800, source: 'editor' });

function fakeBridge(files, { mainFiles = [{ path: 'main.tex', magic: {} }], settings: s0 = {}, results = [] } = {}) {
  const calls = { compile: [], forward: [], inverse: [], settingsSet: [], writeFile: [] };
  const handlers = {};
  let settings = { ...s0 };
  const queue = [...results];
  const enc = new TextEncoder();
  const api = {
    folder: '/fake/paper',
    listTree: async () => Object.keys(files).map((p) => ({ path: p, dir: false })),
    readFileBytes: async (p) => { if (!(p in files)) throw new Error(`ENOENT: ${p}`); return enc.encode(files[p]); },
    readFile: async (p) => { if (!(p in files)) throw new Error(`ENOENT: no such file ${p}`); return files[p]; },
    writeFile: async (p, text) => { calls.writeFile.push([p, text]); files[p] = text; },
    watch: (cb) => { handlers.watch = cb; return () => {}; },
    mainFiles: async () => mainFiles,
    bibKeys: async () => [],
    updateBuffer: async () => {},
    onBufferSet: () => () => {},
    onOpenFile: () => () => {},
    onDocxRequest: () => () => {},
    recoverySave: async () => {},
    recoveryList: async () => [],
    recoveryClear: async () => {},
    compile: async (main, engine, buffers) => {
      calls.compile.push(JSON.parse(JSON.stringify({ main, engine, buffers }))); // plain objects of this realm
      const r = queue.shift() ?? okResult(1);
      if (r instanceof Error) throw r;
      return r;
    },
    onCompile: (cb) => { handlers.compile = cb; return () => {}; },
    gitStatus: async () => ({ isRepo: false, hasRemote: false, branch: null, ahead: 0, behind: 0, changed: [], untracked: [], conflicted: [] }),
    onAgentEvent: () => () => {}, // the agent panel is tested in agent-panel.test.mjs
    forward: async (file, line) => { calls.forward.push([file, line]); return { page: 2, x: 72, y: 100, w: 300, h: 10 }; },
    inverse: async (page, x, y) => { calls.inverse.push([page, x, y]); return { file: 'sec/intro.tex', line: 2 }; },
    settings: {
      get: async () => ({ ...settings }),
      set: async (patch) => { calls.settingsSet.push(JSON.parse(JSON.stringify(patch))); settings = { ...settings, ...patch }; return { ...settings }; },
    },
  };
  return { api, calls, handlers };
}

async function boot(files, opts) {
  const src = await bundle();
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', { runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: new VirtualConsole() });
  const { window } = dom;
  windows.push(window);
  const rect = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };
  window.Range.prototype.getClientRects = () => Object.assign([], { item: () => null });
  window.Range.prototype.getBoundingClientRect = () => rect;
  window.Element.prototype.scrollIntoView = () => {};
  window.confirm = () => true;
  const bridge = fakeBridge(files, opts);
  window.zapiskiEditor = bridge.api;
  window.eval(src);
  await wait(100);
  const $ = (s) => window.document.querySelector(s);
  const $$ = (s) => [...window.document.querySelectorAll(s)];
  const view = () => $('.cm-content').cmTile.root.view;
  const click = (el, init = {}) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, ...init }));
  const key = (k, init = {}) => window.dispatchEvent(new window.KeyboardEvent('keydown', { key: k, bubbles: true, ...init }));
  return { window, $, $$, view, click, key, ...bridge };
}

const FILES = () => ({
  'main.tex': '\\documentclass{article}\n\\begin{document}\n\\input{sec/intro}\n\\end{document}\n',
  'sec/intro.tex': 'Intro.\nSecond line.\n\\foo\n',
  'notes.md': '# Notes\n',
});

test('live compile: save compiles at once; typing compiles after 1.5 s idle with the unsaved buffers', async () => {
  const r = await boot(FILES(), { results: [okResult(2), okResult(3)] });
  r.click(r.$('[data-path="main.tex"]'));
  await wait(50);
  const v = r.view();
  v.dispatch({ changes: { from: v.state.doc.length, insert: '%x\n' } });
  r.key('s', { metaKey: true });
  await wait(50);
  assert.equal(r.calls.compile.length, 1);
  assert.deepEqual(r.calls.compile[0], { main: 'main.tex', engine: 'pdflatex', buffers: {} });
  assert.equal(r.$$('#pdf-pane .pdf-page').length, 2);
  assert.match(r.$('.pdf-badge').textContent, /Compiled/);

  r.view().dispatch({ changes: { from: 0, insert: '%a\n' } });
  await wait(700);
  r.view().dispatch({ changes: { from: 0, insert: '%b\n' } });
  await wait(1000);
  assert.equal(r.calls.compile.length, 1, 'still typing: no compile yet');
  await wait(700);
  assert.equal(r.calls.compile.length, 2);
  assert.match(r.calls.compile[1].buffers['main.tex'], /^%b\n%a\n\\documentclass/);
  assert.equal(r.$$('#pdf-pane .pdf-page').length, 3);

  // editing a Markdown file does not compile
  r.click(r.$('[data-path="notes.md"]'));
  await wait(30);
  r.view().dispatch({ changes: { from: 0, insert: 'x' } });
  await wait(1700);
  assert.equal(r.calls.compile.length, 2);
});

test('live compile: a failed compile keeps the PDF with a "Compile failed" badge, lists Problems and underlines them', async () => {
  const problems = [
    { severity: 'error', file: 'sec/intro.tex', line: 3, message: 'Undefined control sequence.' },
    { severity: 'warning', file: 'main.tex', line: null, message: 'There were undefined references.' },
  ];
  const r = await boot(FILES(), { results: [okResult(2), failResult(problems)] });
  r.click(r.$('[data-path="main.tex"]'));
  await wait(30);
  r.click(r.$('#pdf-compile'));
  await wait(50);
  assert.equal(r.$$('#pdf-pane .pdf-page').length, 2);
  r.click(r.$('#pdf-compile'));
  await wait(50);
  assert.equal(r.$('.pdf-badge').textContent, 'Compile failed');
  assert.ok(r.$('.pdf-badge').classList.contains('bad'));
  assert.equal(r.$$('#pdf-pane .pdf-page').length, 2, 'the last good PDF stays');
  assert.equal(window_docs(r).length, 1, 'the failed result\'s PDF is not loaded over the good one');
  const rows = r.$$('#problems-pane .problem');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].querySelector('.problem-msg').textContent, 'Undefined control sequence.');

  // the badge shows the whole log
  r.click(r.$('.pdf-badge'));
  assert.ok(r.$$('.notice').some((n) => n.textContent.includes('! Undefined control sequence.\nl.3 \\foo')));

  // click → file opened at the line, underline and gutter mark there
  r.click(rows[0]);
  await wait(50);
  assert.equal(r.$('.tab.on').title, 'sec/intro.tex');
  const v = r.view();
  assert.equal(v.state.doc.lineAt(v.state.selection.main.head).number, 3);
  await wait(50);
  assert.ok(r.$('.cm-lintRange-error'), 'error underline');
  assert.ok(r.$('.cm-lint-marker-error'), 'gutter mark');
});

function window_docs(r) { return r.window.__pdfLog.docs; }

test('live compile: a compile that cannot start (no main file) is shown, not hidden', async () => {
  const r = await boot({ 'notes.tex': 'Just text.\n' }, { mainFiles: [] });
  r.click(r.$('[data-path="notes.tex"]'));
  await wait(30);
  r.click(r.$('#pdf-compile'));
  await wait(50);
  assert.equal(r.calls.compile.length, 0);
  assert.equal(r.$('.pdf-badge').textContent, 'Compile failed');
  assert.match(r.$('.pdf-empty').textContent, /No main file/);
  assert.match(r.$('#problems-pane').textContent, /No main file/);
});

test('main file: several candidates and no saved choice → picker; the choice is saved per folder', async () => {
  const files = { ...FILES(), 'paper_draft.tex': '\\documentclass{article}\n\\begin{document}\nDraft\n\\end{document}\n' };
  const r = await boot(files, { mainFiles: [{ path: 'main.tex', magic: {} }, { path: 'paper_draft.tex', magic: {} }] });
  r.click(r.$('[data-path="sec/intro.tex"]'));
  await wait(30);
  r.click(r.$('#pdf-compile'));
  await wait(50);
  const picker = r.$('.pdf-picker');
  assert.ok(picker, 'picker shown');
  assert.deepEqual([...picker.querySelectorAll('button[data-main]')].map((b) => b.dataset.main), ['main.tex', 'paper_draft.tex']);
  assert.equal(r.calls.compile.length, 0);
  r.click(picker.querySelector('button[data-main="paper_draft.tex"]'));
  await wait(50);
  assert.deepEqual(r.calls.settingsSet.at(-1), { mainFile: 'paper_draft.tex' });
  assert.equal(r.calls.compile[0].main, 'paper_draft.tex');
  assert.equal(r.$('.pdf-picker'), null);
  // next compile: no picker, the saved choice
  r.click(r.$('#pdf-compile'));
  await wait(50);
  assert.equal(r.$('.pdf-picker'), null);
  assert.equal(r.calls.compile[1].main, 'paper_draft.tex');
});

test('main file: % !TEX root and % !TEX program in the open file win over the saved choice', async () => {
  const files = {
    ...FILES(),
    'paper_draft.tex': '% !TEX root = main.tex\n\\documentclass{article}\n',
    'main.tex': '% !TEX program = xelatex\n\\documentclass{article}\n\\begin{document}\n\\input{paper_draft.tex}\n\\end{document}\n',
  };
  const r = await boot(files, {
    mainFiles: [{ path: 'main.tex', magic: {} }, { path: 'paper_draft.tex', magic: { root: 'main.tex' } }],
    settings: { mainFile: 'paper_draft.tex', engine: 'lualatex' },
  });
  r.click(r.$('[data-path="paper_draft.tex"]'));
  await wait(30);
  r.click(r.$('#pdf-compile'));
  await wait(50);
  assert.equal(r.$('.pdf-picker'), null);
  assert.deepEqual(r.calls.compile[0], { main: 'main.tex', engine: 'xelatex', buffers: {} });
  // without magic: saved main file and saved engine
  r.click(r.$('[data-path="sec/intro.tex"]'));
  await wait(30);
  files['paper_draft.tex'] = '\\documentclass{article}\n';
  r.click(r.$('#pdf-compile'));
  await wait(50);
  assert.deepEqual(r.calls.compile[1], { main: 'paper_draft.tex', engine: 'lualatex', buffers: {} });
});

test('SyncTeX: ⌘-click in the PDF opens the source line; ⌘J scrolls the PDF to the line and flashes it', async () => {
  const r = await boot(FILES(), { results: [okResult(3)] });
  r.click(r.$('[data-path="main.tex"]'));
  await wait(30);
  r.click(r.$('#pdf-compile'));
  await wait(50);
  const page = r.$$('#pdf-pane .pdf-page')[0];
  r.click(page, { metaKey: true, clientX: 30, clientY: 40 });
  await wait(50);
  assert.equal(r.calls.inverse.length, 1);
  assert.equal(r.calls.inverse[0][0], 1);
  assert.equal(r.$('.tab.on').title, 'sec/intro.tex');
  const v = r.view();
  assert.equal(v.state.doc.lineAt(v.state.selection.main.head).number, 2);
  assert.ok(r.$('.cm-flash-line'), 'the line flashes');

  r.key('j', { metaKey: true });
  await wait(50);
  assert.deepEqual(r.calls.forward.at(-1), ['sec/intro.tex', 2]);
  assert.ok(r.$$('#pdf-pane .pdf-page')[1].querySelector('.pdf-flash'));
});

test('agent compiles reach the PDF pane; the window\'s own pushed results are not shown twice', async () => {
  const r = await boot(FILES());
  r.handlers.compile({ ...okResult(4), source: 'agent' });
  await wait(50);
  assert.equal(r.$$('#pdf-pane .pdf-page').length, 4);
  r.handlers.compile({ ...okResult(5), source: 'editor' });
  await wait(50);
  assert.equal(r.$$('#pdf-pane .pdf-page').length, 4);
});
