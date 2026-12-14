// The Markdown preview wired into the editor window (bundle run in jsdom, fake bridge): a .md tab shows the preview
// in place of the PDF, follows edits, and a .tex tab shows the PDF again.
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

async function boot(files) {
  const code = (await build({ entryPoints: [path.join(here, '..', 'editor', 'main.js')], bundle: true, format: 'iife', write: false, logLevel: 'silent' })).outputFiles[0].text;
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', { runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  windows.push(window);
  const rect = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };
  window.Range.prototype.getClientRects = () => Object.assign([], { item: () => null });
  window.Range.prototype.getBoundingClientRect = () => rect;
  window.Element.prototype.scrollIntoView = () => {};
  window.confirm = () => true;
  const enc = new TextEncoder();
  const noop = () => () => {};
  window.zapiskiEditor = {
    folder: '/fake/folder',
    listTree: async () => Object.keys(files).sort().map((p) => ({ path: p, dir: false })),
    readFileBytes: async (p) => enc.encode(files[p]),
    readFile: async (p) => files[p],
    writeFile: async (p, t) => { files[p] = t; },
    watch: noop, mainFiles: async () => [], bibKeys: async () => [], updateBuffer: async () => {},
    onBufferSet: noop, onOpenFile: noop, onDocxRequest: noop,
    compile: async () => ({ ok: true, cancelled: false, pdfPath: null, pdf: null, problems: [], log: '', ms: 1, source: 'editor' }),
    onCompile: noop, onAgentEvent: noop,
    gitStatus: async () => ({ isRepo: false, hasRemote: false, branch: null, ahead: 0, behind: 0, changed: [], untracked: [], conflicted: [] }),
    recoverySave: async () => {}, recoveryList: async () => [], recoveryClear: async () => {},
    settings: { get: async () => ({}), set: async (x) => x },
  };
  window.eval(code);
  await wait(100);
  const $ = (s) => window.document.querySelector(s);
  return { window, $, view: () => $('.cm-content').cmTile.root.view, click: (el) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })) };
}

test('a .md tab shows the preview instead of the PDF and follows edits; a .tex tab shows the PDF again', async () => {
  const r = await boot({
    'notes.md': '# مقدمة\n\nنص[^1] <b>raw</b>\n\n[^1]: حاشية\n',
    'main.tex': '\\documentclass{article}\n',
  });
  assert.equal(r.$('#md-preview').hidden, true);
  assert.equal(r.$('#pdf-pane').hidden, false);

  r.click(r.$('[data-path="notes.md"]'));
  await wait(150);
  assert.equal(r.$('#md-preview').hidden, false);
  assert.equal(r.$('#pdf-pane').hidden, true);
  assert.ok(r.$('#md-preview h1[dir="auto"][data-ls="1"]'));
  assert.ok(r.$('#md-preview .footnote-ref'));
  assert.ok(r.$('#md-preview .footnotes'));
  assert.ok(!r.$('#md-preview b'), 'raw HTML is not rendered');

  const v = r.view();
  v.dispatch({ changes: { from: v.state.doc.length, insert: '\nNew paragraph\n' } });
  await wait(250);
  assert.match(r.$('#md-preview').textContent, /New paragraph/);

  r.click(r.$('[data-path="main.tex"]'));
  await wait(150);
  assert.equal(r.$('#md-preview').hidden, true);
  assert.equal(r.$('#pdf-pane').hidden, false);
});
