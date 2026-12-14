// The editor's compile loop and main-file choice, with a fake compile: no latexmk, no window.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chooseTarget, createCompileLoop, engineFor } from '../editor/compile-loop.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// A fake compile whose calls are kept and resolved by the test.
function fakeCompile() {
  const calls = [];
  const compile = (buffers) => new Promise((resolve, reject) => calls.push({ buffers, resolve, reject }));
  return { calls, compile };
}

const ok = (pdfPath = '/b/out/main.pdf') => ({ ok: true, cancelled: false, pdfPath, pdf: new Uint8Array([1]), problems: [], log: '' });
const failed = (pdfPath = '/b/out/main.pdf') => ({
  ok: false, cancelled: false, pdfPath, pdf: new Uint8Array([1]), log: '! Undefined control sequence.',
  problems: [{ severity: 'error', file: 'main.tex', line: 3, message: 'Undefined control sequence.' }],
});

test('compile loop: rapid typing compiles once after the idle time, with the buffers of that moment', async () => {
  const f = fakeCompile();
  let bufs = {};
  const loop = createCompileLoop({ compile: f.compile, buffers: () => bufs, idleMs: 40 });
  assert.equal(loop.state, 'idle');
  for (let i = 0; i < 5; i++) { bufs = { 'main.tex': `v${i}` }; loop.edited(); await wait(10); }
  assert.equal(f.calls.length, 0, 'no compile while typing');
  await wait(60);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0].buffers, { 'main.tex': 'v4' });
  assert.equal(loop.state, 'compiling');
  f.calls[0].resolve(ok());
  await wait(0);
  assert.equal(loop.state, 'ok');
  await wait(60);
  assert.equal(f.calls.length, 1, 'no further compile without an edit');
  loop.dispose();
});

test('compile loop: save compiles at once and drops the pending idle compile', async () => {
  const f = fakeCompile();
  const loop = createCompileLoop({ compile: f.compile, buffers: () => ({}), idleMs: 40 });
  loop.edited();
  loop.saved();
  assert.equal(f.calls.length, 1, 'save compiles immediately');
  f.calls[0].resolve(ok());
  await wait(80);
  assert.equal(f.calls.length, 1, 'the idle compile was dropped');
  loop.dispose();
});

test('compile loop: a failed result keeps the last good PDF and says failed', async () => {
  const f = fakeCompile();
  const seen = [];
  const loop = createCompileLoop({ compile: f.compile, buffers: () => ({}), onChange: (r) => seen.push([loop.state, r]) });
  const p1 = loop.saved();
  f.calls[0].resolve(ok('/b/out/good.pdf'));
  await p1;
  assert.equal(loop.lastGood.pdfPath, '/b/out/good.pdf');
  const p2 = loop.saved();
  f.calls[1].resolve(failed('/b/out/good.pdf'));
  await p2;
  assert.equal(loop.state, 'failed');
  assert.equal(loop.lastGood.pdfPath, '/b/out/good.pdf');
  assert.equal(loop.last.ok, false);
  assert.deepEqual(loop.last.problems, failed().problems);
  assert.deepEqual(seen.map((s) => s[0]), ['compiling', 'ok', 'compiling', 'failed']);
  loop.dispose();
});

test('compile loop: a new compile while one runs: only the newest result is shown', async () => {
  const f = fakeCompile();
  const shown = [];
  const loop = createCompileLoop({ compile: f.compile, buffers: () => ({}), onChange: (r) => { if (r) shown.push(r.pdfPath); } });
  loop.saved();
  loop.saved();
  assert.equal(f.calls.length, 2, 'the second compile is sent at once (main kills the first)');
  // main resolves the killed first run as cancelled after the second started; a late good result is ignored too
  f.calls[0].resolve({ ...ok('/old.pdf'), ok: false, cancelled: true });
  await wait(0);
  assert.equal(loop.state, 'compiling');
  f.calls[1].resolve(ok('/new.pdf'));
  await wait(0);
  assert.deepEqual(shown, ['/new.pdf']);
  assert.equal(loop.state, 'ok');

  // first resolves after the second: still ignored
  loop.saved(); loop.saved();
  f.calls[3].resolve(failed('/new.pdf'));
  await wait(0);
  f.calls[2].resolve(ok('/stale.pdf'));
  await wait(0);
  assert.equal(loop.state, 'failed');
  assert.equal(loop.lastGood.pdfPath, '/new.pdf');
  loop.dispose();
});

test('compile loop: a compile that throws is a failure with its message, not hidden', async () => {
  const loop = createCompileLoop({ compile: async () => { throw new Error('No main file: none found'); }, buffers: () => ({}) });
  await loop.saved();
  assert.equal(loop.state, 'failed');
  assert.equal(loop.last.ok, false);
  assert.match(loop.last.error, /No main file: none found/);
  assert.equal(loop.lastGood, null);
});

test('compile loop: results of compiles the agent ran are shown when the editor is not compiling', async () => {
  const f = fakeCompile();
  const loop = createCompileLoop({ compile: f.compile, buffers: () => ({}) });
  loop.external(ok('/agent.pdf'));
  assert.equal(loop.state, 'ok');
  assert.equal(loop.lastGood.pdfPath, '/agent.pdf');
  loop.external({ ...ok('/x.pdf'), cancelled: true, ok: false });
  assert.equal(loop.lastGood.pdfPath, '/agent.pdf', 'cancelled runs are ignored');
  loop.saved();
  loop.external(ok('/during.pdf'));
  assert.equal(loop.state, 'compiling', 'the editor\'s own newer compile wins');
  f.calls[0].resolve({ ...ok(), ok: false, cancelled: true }); // the agent killed it…
  await wait(0);
  loop.external(failed('/agent.pdf')); // …and its result is the one shown
  assert.equal(loop.state, 'failed');
  loop.dispose();
});

test('compile loop: the newest compile cancelled and nothing else arriving → back to the previous state, not stuck', async () => {
  const f = fakeCompile();
  const seen = [];
  const loop = createCompileLoop({ compile: f.compile, buffers: () => ({}), onChange: (r, info) => seen.push([loop.state, r?.pdfPath ?? null, info?.restored ?? false]) });
  const p0 = loop.saved();
  f.calls[0].resolve({ ...ok(), cancelled: true, ok: false });
  await p0;
  assert.equal(loop.state, 'idle');
  const p1 = loop.saved();
  f.calls[1].resolve(ok('/good.pdf'));
  await p1;
  const p2 = loop.saved();
  f.calls[2].resolve({ ...ok('/x.pdf'), cancelled: true, ok: false });
  await p2;
  assert.equal(loop.state, 'ok');
  assert.equal(loop.lastGood.pdfPath, '/good.pdf');
  assert.deepEqual(seen.at(-1), ['ok', '/good.pdf', true]);
  loop.dispose();
});

test('compile loop: the target (main file, engine) is settled before the compile is sent, so requests reach main in order', async () => {
  const f = fakeCompile();
  const targets = [];
  const target = () => new Promise((resolve) => targets.push(resolve));
  const compiles = [];
  const loop = createCompileLoop({
    target, buffers: () => ({}),
    compile: (bufs, t) => { compiles.push(t); return f.compile(bufs); },
  });
  const a = loop.saved();
  const b = loop.saved();
  assert.equal(loop.state, 'compiling');
  assert.equal(compiles.length, 0, 'nothing sent before the target is known');
  targets[1]({ main: 'b.tex', engine: 'pdflatex' }); // the newer request settles first
  await wait(0);
  targets[0]({ main: 'a.tex', engine: 'pdflatex' }); // the older one later: dropped, never sent after the newer
  await wait(0);
  assert.deepEqual(compiles, [{ main: 'b.tex', engine: 'pdflatex' }]);
  f.calls[0].resolve(ok('/b.pdf'));
  assert.equal(await a, null);
  assert.equal((await b).pdfPath, '/b.pdf');

  // a target that fails (no main file, picker cancelled) is a failure with its message
  const failing = createCompileLoop({ target: async () => { throw new Error('No main file chosen.'); }, compile: f.compile, buffers: () => ({}) });
  await failing.saved();
  assert.equal(failing.state, 'failed');
  assert.match(failing.last.error, /No main file chosen/);
  loop.dispose();
  failing.dispose();
});

test('compile loop: idle time defaults to 1.5 s', () => {
  const loop = createCompileLoop({ compile: async () => ok(), buffers: () => ({}) });
  assert.equal(loop.idleMs, 1500);
  loop.dispose();
});

test('chooseTarget: % !TEX root in the open file wins, then the saved choice, then the only candidate', () => {
  const cands = ['main.tex', 'paper_draft.tex'];
  assert.deepEqual(
    chooseTarget({ active: { path: 'paper_draft.tex', text: '% !TEX root = main.tex\n\\documentclass{article}' }, settings: { mainFile: 'paper_draft.tex' }, candidates: cands }),
    { main: 'main.tex', from: 'magic' });
  assert.deepEqual(
    chooseTarget({ active: { path: 'sec/a.tex', text: '% !TEX root = ../book.tex\n' }, settings: {}, candidates: cands }),
    { main: 'book.tex', from: 'magic' });
  assert.deepEqual(
    chooseTarget({ active: { path: 'sec/a.tex', text: 'x' }, settings: { mainFile: 'paper_draft.tex' }, candidates: cands }),
    { main: 'paper_draft.tex', from: 'settings' });
  assert.deepEqual(chooseTarget({ active: null, settings: {}, candidates: ['only.tex'] }), { main: 'only.tex', from: 'only' });
  assert.deepEqual(chooseTarget({ active: null, settings: {}, candidates: cands }), { pick: cands });
  assert.match(chooseTarget({ active: null, settings: {}, candidates: [] }).error, /No main file/);
  assert.match(chooseTarget({ active: { path: 'a.tex', text: '% !TEX root = ../../x.tex' }, settings: {}, candidates: cands }).error, /outside the folder/);
});

test('engineFor: magic program in the main file, then in the open file, then the folder setting, then pdflatex', () => {
  assert.equal(engineFor({ mainText: '% !TEX program = xelatex\n', activeText: '% !TEX program = lualatex', settings: { engine: 'pdflatex' } }), 'xelatex');
  assert.equal(engineFor({ mainText: '', activeText: '% !TEX program = lualatex', settings: { engine: 'xelatex' } }), 'lualatex');
  assert.equal(engineFor({ mainText: '', activeText: '', settings: { engine: 'xelatex' } }), 'xelatex');
  assert.equal(engineFor({ mainText: '', activeText: '', settings: {} }), 'pdflatex');
});
