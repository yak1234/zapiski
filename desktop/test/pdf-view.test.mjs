// The PDF pane (editor/pdf.js) in jsdom with a fake pdf.js: page layout, text layer, scroll kept across
// recompiles, newest PDF wins, ⌘-click → inverse SyncTeX, forward SyncTeX reveal. No Electron window opens.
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
  const r = await build({
    entryPoints: [path.join(here, '..', 'editor', 'pdf.js')], bundle: true, format: 'iife', globalName: 'PdfView',
    write: false, logLevel: 'silent',
  });
  code = r.outputFiles[0].text;
  return code;
}

// Fake pdf.js: a document's page count is its first byte; getDocument of [0] fails like an invalid PDF.
// `gate` holds getDocument for a given first byte until released.
function fakePdfjs() {
  const log = { renders: [], textLayers: [], destroyed: [], gates: new Map() };
  const viewport = (scale) => ({ width: 600 * scale, height: 800 * scale, scale, rotation: 0, rawDims: { pageWidth: 600, pageHeight: 800, pageX: 0, pageY: 0 } });
  const pdfjs = {
    getDocument({ data }) {
      const n = data[0];
      const promise = (async () => {
        if (log.gates.has(n)) await log.gates.get(n).promise;
        if (n === 0) throw new Error('Invalid PDF structure.');
        return {
          numPages: n,
          async getPage(i) {
            if (n === 7 && i === 2) throw new Error('Page 2 is damaged.');
            return {
              getViewport: ({ scale }) => viewport(scale),
              render: ({ viewport: vp }) => { log.renders.push([n, i, vp.scale]); return { promise: Promise.resolve(), cancel() {} }; },
              streamTextContent: () => ({ doc: n, page: i }),
            };
          },
        };
      })();
      return { promise, async destroy() { log.destroyed.push(n); } };
    },
    TextLayer: class {
      constructor({ textContentSource, container }) { this.src = textContentSource; this.container = container; }
      render() { log.textLayers.push(this.src); this.container.append(Object.assign(this.container.ownerDocument.createElement('span'), { textContent: `text ${this.src.page}` })); return Promise.resolve(); }
    },
  };
  return { pdfjs, log };
}

async function setup() {
  const src = await bundle();
  const dom = new JSDOM('<!doctype html><html><body><div id="pane"></div></body></html>', { runScripts: 'outside-only', virtualConsole: new VirtualConsole() });
  const { window } = dom;
  windows.push(window);
  window.eval(src);
  const { pdfjs, log } = fakePdfjs();
  const inverse = [];
  const view = window.PdfView.createPdfView({
    container: window.document.getElementById('pane'), pdfjs, onInverse: (page, x, y) => inverse.push([page, x, y]),
  });
  const $ = (s) => window.document.querySelector(s);
  const $$ = (s) => [...window.document.querySelectorAll(s)];
  return { window, view, log, inverse, $, $$ };
}

test('pdf view: every page laid out with a canvas and a text layer, all rendered', async () => {
  const t = await setup();
  assert.match(t.$('.pdf-empty').textContent, /No PDF yet/);
  assert.equal(await t.view.show(new Uint8Array([3])), true);
  const pages = t.$$('.pdf-page');
  assert.equal(pages.length, 3);
  assert.deepEqual(pages.map((p) => p.dataset.page), ['1', '2', '3']);
  await wait(10);
  for (const p of pages) {
    assert.ok(p.querySelector('canvas'));
    assert.ok(p.querySelector('.textLayer span'));
  }
  assert.deepEqual(t.log.renders.map((r) => r[1]).sort(), [1, 2, 3]);
  assert.equal(t.log.textLayers.length, 3);
  assert.equal(t.view.hasPdf, true);
  assert.equal(t.$('.pdf-empty').hidden, true);
});

test('pdf view: scroll position is kept across recompiles; the old document is destroyed', async () => {
  const t = await setup();
  await t.view.show(new Uint8Array([4]));
  const scroller = t.$('.pdf-scroll');
  scroller.scrollTop = 500;
  scroller.scrollLeft = 20;
  await t.view.show(new Uint8Array([5]));
  assert.equal(t.$$('.pdf-page').length, 5);
  assert.equal(scroller.scrollTop, 500);
  assert.equal(scroller.scrollLeft, 20);
  assert.deepEqual(t.log.destroyed, [4]);
  await t.view.relayout();
  t.view.destroy();
  assert.deepEqual(t.log.destroyed, [4, 5]);
});

test('pdf view: when two PDFs load at once only the newest is shown', async () => {
  const t = await setup();
  let release;
  t.log.gates.set(2, { promise: new Promise((r) => { release = r; }) });
  const slow = t.view.show(new Uint8Array([2]));
  const fast = t.view.show(new Uint8Array([6]));
  assert.equal(await fast, true);
  release();
  assert.equal(await slow, false);
  await wait(10);
  assert.equal(t.$$('.pdf-page').length, 6);
  assert.ok(t.log.destroyed.includes(2), 'the superseded document is destroyed');
});

test('pdf view: a PDF that cannot be read keeps the pages shown and rejects with the reason', async () => {
  const t = await setup();
  await t.view.show(new Uint8Array([2]));
  await assert.rejects(t.view.show(new Uint8Array([0])), /Invalid PDF structure/);
  assert.equal(t.$$('.pdf-page').length, 2);
});

test('pdf view: status badge shows compiling / failed; failed keeps the pages', async () => {
  const t = await setup();
  await t.view.show(new Uint8Array([2]));
  t.view.setStatus({ kind: 'busy', text: 'Compiling…' });
  assert.equal(t.$('.pdf-badge').textContent, 'Compiling…');
  t.view.setStatus({ kind: 'bad', text: 'Compile failed', title: 'see Problems' });
  assert.ok(t.$('.pdf-badge').classList.contains('bad'));
  assert.equal(t.$('.pdf-badge').textContent, 'Compile failed');
  assert.equal(t.$$('.pdf-page').length, 2);
  t.view.setEmptyText('No main file.');
  assert.equal(t.$('.pdf-empty').hidden, true, 'the empty text only shows without a PDF');
});

test('pdf view: ⌘-click asks inverse SyncTeX with page and PDF points; a plain click does not', async () => {
  const t = await setup();
  await t.view.show(new Uint8Array([2]));
  await wait(10);
  const scale = t.view.scale;
  const span = t.$$('.pdf-page')[1].querySelector('.textLayer span');
  span.dispatchEvent(new t.window.MouseEvent('click', { bubbles: true, clientX: 100, clientY: 50 }));
  assert.deepEqual(t.inverse, []);
  span.dispatchEvent(new t.window.MouseEvent('click', { bubbles: true, metaKey: true, clientX: 100, clientY: 50 }));
  assert.deepEqual(t.inverse, [[2, 100 / scale, 50 / scale]]);
});

test('pdf view: reveal scrolls to the SyncTeX box and flashes it', async () => {
  const t = await setup();
  await assert.rejects(t.view.reveal({ page: 1, x: 10, y: 10, w: 10, h: 10 }), /No PDF/);
  await t.view.show(new Uint8Array([3]));
  await t.view.reveal({ page: 2, x: 72, y: 144, w: 200, h: 12 });
  const flash = t.$$('.pdf-page')[1].querySelector('.pdf-flash');
  assert.ok(flash);
  const s = t.view.scale;
  assert.equal(flash.style.left, `${72 * s}px`);
  assert.equal(flash.style.top, `${(144 - 12) * s}px`);
  assert.equal(flash.style.width, `${200 * s}px`);
  await assert.rejects(t.view.reveal({ page: 9, x: 0, y: 0, w: 0, h: 0 }), /page 9/);
});

test('pdf view: a refit (relayout) while a new PDF loads does not discard the new PDF', async () => {
  const t = await setup();
  await t.view.show(new Uint8Array([2]));
  let release;
  t.log.gates.set(3, { promise: new Promise((r) => { release = r; }) });
  const pending = t.view.show(new Uint8Array([3]));
  await t.view.relayout();
  release();
  assert.equal(await pending, true);
  assert.equal(t.$$('.pdf-page').length, 3);
});

test('pdf view: a page that cannot be read: the document is closed, the shown pages stay, the reason is given', async () => {
  const t = await setup();
  await t.view.show(new Uint8Array([2]));
  await assert.rejects(t.view.show(new Uint8Array([7])), /Page 2 is damaged/);
  assert.ok(t.log.destroyed.includes(7));
  assert.equal(t.$$('.pdf-page').length, 2);
});
