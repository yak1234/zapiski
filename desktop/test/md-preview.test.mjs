// Markdown preview: the Zapiski reader's rendering rules (html off, footnotes, dir=auto, data-ls/data-le, link guard)
// and the line <-> scroll mapping. Pure rendering runs in node; the pane runs in jsdom.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { renderPreview, blockForLine, createMdPreview } from '../editor/md-preview.js';

const FIXTURE = [
  '# مقدمة',            // 1
  '',                   // 2
  'نص عربي مع حاشية[^1] وكلمة English.', // 3
  '',                   // 4
  '<script>alert(1)</script>', // 5
  '',                   // 6
  '- one',              // 7
  '- two',              // 8
  '',                   // 9
  '```js',              // 10
  'let a = 1;',         // 11
  '```',                // 12
  '',                   // 13
  '[^1]: الحاشية هنا.', // 14
].join('\n');

test('every block carries dir=auto and its source lines; the footnote is rendered', () => {
  const { html } = renderPreview(FIXTURE);
  assert.match(html, /<h1 data-ls="1" data-le="1" dir="auto">مقدمة<\/h1>/);
  assert.match(html, /<p data-ls="3" data-le="3" dir="auto">/);
  assert.match(html, /<ul data-ls="7" data-le="8" dir="auto">/);
  assert.match(html, /<pre data-ls="10" data-le="12" dir="auto"><code class="language-js">/);
  assert.match(html, /class="footnote-ref"/);
  assert.match(html, /<section class="footnotes"[^>]*data-ls="14"/);
  assert.match(html, /<li id="fn1"[^>]*data-ls="14" data-le="14"[^>]*>/);
  assert.match(html, /الحاشية هنا/);
});

test('raw HTML is escaped, not rendered', () => {
  const { html } = renderPreview(FIXTURE);
  assert.ok(!html.includes('<script'));
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test('links: web links open outside, javascript: is not a link, relative links are marked blocked', () => {
  const { html } = renderPreview('[a](https://example.org) [b](javascript:alert(1)) [c](notes/x.md) [d](#top) https://bare.example.com');
  assert.match(html, /<a href="https:\/\/example.org" target="_blank" rel="noopener noreferrer">a<\/a>/);
  assert.ok(!/href="javascript:/i.test(html));
  assert.match(html, /<a href="notes\/x.md" data-blocked="">c<\/a>/);
  assert.match(html, /<a href="#top">d<\/a>/);
  assert.match(html, /href="https:\/\/bare.example.com" target="_blank"/);
});

test('front matter is shown as written and keeps the line numbers', () => {
  const { html, blocks } = renderPreview('---\ntitle: x\n---\n\nText\n');
  assert.match(html, /<pre class="frontmatter" data-ls="1" data-le="3" dir="auto">---\ntitle: x\n---<\/pre>/);
  assert.match(html, /<p data-ls="5" data-le="5" dir="auto">Text<\/p>/);
  assert.equal(blocks[0].ls, 1);
});

test('the whole document is rendered, however long', () => {
  const src = Array.from({ length: 3000 }, (_, i) => `Paragraph ${i + 1}\n`).join('\n');
  const { html, blocks } = renderPreview(src);
  assert.equal(blocks.length, 3000);
  assert.ok(html.includes('Paragraph 3000'));
  assert.match(html, /data-ls="5999" data-le="5999"/);
});

test('blockForLine: a line inside a block, between blocks (next block) and past the end (last block)', () => {
  const { blocks } = renderPreview(FIXTURE);
  assert.equal(blockForLine(blocks, 11), blocks.findIndex((b) => b.kind === 'fence'));
  assert.equal(blockForLine(blocks, 4), blocks.findIndex((b) => b.ls === 5));
  assert.equal(blockForLine(blocks, 999), blocks.length - 1);
});

function pane() {
  const dom = new JSDOM('<!doctype html><div id="p"></div>');
  const el = dom.window.document.getElementById('p');
  return { dom, el };
}

test('pane: update renders into the container; a click on a blocked or javascript link does nothing', () => {
  const { el } = pane();
  const seen = [];
  const p = createMdPreview({ container: el, onScrollLine: (l) => seen.push(l) });
  p.update(FIXTURE);
  assert.ok(el.querySelector('p[dir="auto"]'));
  assert.ok(el.querySelector('sup.footnote-ref'));
  p.update('[c](notes/x.md)');
  const a = el.querySelector('a');
  const ev = new el.ownerDocument.defaultView.MouseEvent('click', { bubbles: true, cancelable: true });
  a.dispatchEvent(ev);
  assert.equal(ev.defaultPrevented, true, 'a relative link never navigates the window');
});

test('pane: scrollToLine puts the block holding the line at the top; topLine reads it back', () => {
  const { el } = pane();
  const p = createMdPreview({ container: el, onScrollLine: () => {} });
  p.update('a\n\nb\n\nc\n');
  const blocks = [...el.querySelectorAll('[data-ls]')];
  // jsdom has no layout: give the blocks positions
  blocks.forEach((b, i) => { Object.defineProperty(b, 'offsetTop', { value: i * 100, configurable: true }); Object.defineProperty(b, 'offsetHeight', { value: 100, configurable: true }); });
  Object.defineProperty(el, 'offsetTop', { value: 0, configurable: true });
  p.scrollToLine(3);
  assert.equal(el.scrollTop, 100);
  assert.equal(p.topLine(), 3);
  p.scrollToLine(5);
  assert.equal(el.scrollTop, 200);
});

test('pane: a user scroll of the preview reports the top line; a program scroll does not', async () => {
  const { el } = pane();
  const seen = [];
  const p = createMdPreview({ container: el, onScrollLine: (l) => seen.push(l) });
  p.update('a\n\nb\n\nc\n');
  [...el.querySelectorAll('[data-ls]')].forEach((b, i) => { Object.defineProperty(b, 'offsetTop', { value: i * 100, configurable: true }); Object.defineProperty(b, 'offsetHeight', { value: 100, configurable: true }); });
  p.scrollToLine(3); // program scroll
  el.dispatchEvent(new el.ownerDocument.defaultView.Event('scroll'));
  assert.deepEqual(seen, []);
  el.scrollTop = 200; // user scroll
  el.dispatchEvent(new el.ownerDocument.defaultView.Event('scroll'));
  assert.deepEqual(seen, [5]);
});
