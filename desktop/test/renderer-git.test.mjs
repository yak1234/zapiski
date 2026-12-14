// The git bar wired into the editor window (main.js + gitbar.js) in jsdom against a fake window.zapiskiEditor.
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

const GIT = (over = {}) => ({ isRepo: true, hasRemote: true, branch: 'main', ahead: 1, behind: 2, changed: ['main.tex'], untracked: ['new.tex', 'fig.png'], conflicted: [], ...over });

async function boot(files, { git = GIT(), pull, push, busy = () => false } = {}) {
  const src = await bundle();
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', { runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: new VirtualConsole() });
  const { window } = dom;
  windows.push(window);
  const rect = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };
  window.Range.prototype.getClientRects = () => Object.assign([], { item: () => null });
  window.Range.prototype.getBoundingClientRect = () => rect;
  window.Element.prototype.scrollIntoView = () => {};
  const calls = { gitStatus: 0, gitFetch: 0, commitAndPull: [], commitAndPush: [], abortPull: 0, writeFile: [] };
  let cur = git;
  const enc = new TextEncoder();
  const noop = () => () => {};
  const agentHandlers = [];
  window.zapiskiEditor = {
    folder: '/fake/paper',
    listTree: async () => Object.keys(files).map((p) => ({ path: p, dir: false })),
    readFileBytes: async (p) => enc.encode(files[p]),
    readFile: async (p) => { if (!(p in files)) throw new Error(`ENOENT: ${p}`); return files[p]; },
    writeFile: async (p, text) => { calls.writeFile.push([p, text]); files[p] = text; },
    watch: noop, mainFiles: async () => [], bibKeys: async () => [], updateBuffer: async () => {},
    onBufferSet: noop, onOpenFile: noop, onDocxRequest: noop, onCompile: noop, onAgentEvent: (cb) => { agentHandlers.push(cb); return () => {}; },
    agentBusy: async () => busy(),
    recoverySave: async () => {}, recoveryList: async () => [], recoveryClear: async () => {},
    settings: { get: async () => ({}), set: async (p) => p },
    gitStatus: async () => { calls.gitStatus++; return JSON.parse(JSON.stringify(cur)); },
    gitFetch: async () => { calls.gitFetch++; },
    defaultCommitMessage: async () => 'Edits from Zapiski',
    commitAndPull: async (o) => { calls.commitAndPull.push(JSON.parse(JSON.stringify(o))); return pull ?? { ok: true, conflicted: [], output: 'ok\n' }; },
    commitAndPush: async (o) => { calls.commitAndPush.push(JSON.parse(JSON.stringify(o))); return push ?? { ok: true, output: 'pushed\n' }; },
    abortPull: async () => { calls.abortPull++; cur = GIT(); },
  };
  window.eval(src);
  await wait(100);
  const $ = (s) => window.document.querySelector(s);
  const $$ = (s) => [...window.document.querySelectorAll(s)];
  const click = (el) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  const agentEvent = (ev) => { for (const h of agentHandlers) h(ev); };
  return { window, $, $$, click, calls, agentEvent };
}

const FILES = () => ({ 'main.tex': 'hello\n', 'new.tex': 'x\n' });

test('git bar: hidden without a remote; shows branch with ahead/behind with one', async () => {
  const a = await boot(FILES(), { git: GIT({ hasRemote: false }) });
  assert.equal(a.$('#git-bar').hidden, true);
  const b = await boot(FILES());
  assert.equal(b.$('#git-bar').hidden, false);
  assert.equal(b.$('.git-branch').textContent, 'main ↑1 ↓2');
});

test('Push dialog: untracked file unticked and not included; ticking includes it', async () => {
  const r = await boot(FILES());
  r.click(r.$('.git-push'));
  await wait(50);
  assert.equal(r.$('.git-message').value, 'Edits from Zapiski');
  assert.match(r.$('.git-tracked').textContent, /main\.tex/);
  const boxes = r.$$('.git-untracked input[type=checkbox]');
  assert.deepEqual(boxes.map((b) => [b.dataset.path, b.checked]), [['new.tex', false], ['fig.png', false]]);
  r.click(r.$('.git-go'));
  await wait(50);
  assert.deepEqual(r.calls.commitAndPush, [{ message: 'Edits from Zapiski', include: [] }]);
  assert.equal(r.$('.git-overlay'), null);

  r.click(r.$('.git-push'));
  await wait(50);
  const cb = r.$('.git-untracked input[data-path="fig.png"]');
  cb.checked = true; cb.dispatchEvent(new r.window.Event('change', { bubbles: true }));
  r.click(r.$('.git-go'));
  await wait(50);
  assert.deepEqual(r.calls.commitAndPush[1].include, ['fig.png']);
});

test('Push failure shows git output verbatim', async () => {
  const r = await boot(FILES(), { push: { ok: false, output: '! [rejected] main -> main (fetch first)\n' } });
  r.click(r.$('.git-push'));
  await wait(50);
  r.click(r.$('.git-go'));
  await wait(50);
  assert.equal(r.$('.notice.bad .notice-body').textContent, '! [rejected] main -> main (fetch first)\n');
});

test('dirty tabs: offer Save all and continue; Cancel leaves git untouched', async () => {
  const r = await boot(FILES());
  r.click(r.$('[data-path="main.tex"]'));
  await wait(50);
  const v = r.$('.cm-content').cmTile.root.view;
  v.dispatch({ changes: { from: 0, insert: 'edited ' } });
  r.click(r.$('.git-push'));
  await wait(50);
  assert.match(r.$('.git-list').textContent, /main\.tex/);
  assert.equal(r.calls.writeFile.length, 0);
  r.click(r.$('.git-save-all'));
  await wait(100);
  assert.deepEqual(r.calls.writeFile, [['main.tex', 'edited hello\n']]);
  assert.ok(r.$('.git-go'), 'the commit dialog follows the save');
  r.click(r.$('.git-actions .btn:not(.dark)'));
  await wait(20);
  assert.equal(r.calls.commitAndPush.length, 0);
});

test('Pull conflict: conflicted files open in tabs and Abort pull calls abortPull', async () => {
  const files = { ...FILES(), 'new.tex': '<<<<<<< HEAD\na\n=======\nb\n>>>>>>> x\n' };
  const r = await boot(files, { pull: { ok: false, conflicted: ['new.tex'], output: 'CONFLICT (content): Merge conflict in new.tex\n' } });
  r.click(r.$('.git-pull'));
  await wait(50);
  r.click(r.$('.git-go'));
  await wait(100);
  assert.deepEqual(r.calls.commitAndPull, [{ message: 'Edits from Zapiski', include: [] }]);
  assert.ok(r.$$('.tab').some((t) => t.title === 'new.tex'), 'conflicted file open in a tab');
  assert.match(r.$('.notice.bad .notice-body').textContent, /CONFLICT \(content\)/);
  r.click(r.$$('.notice-actions button').find((b) => b.textContent === 'Abort pull'));
  await wait(50);
  assert.equal(r.calls.abortPull, 1);
});

test('rebase already in progress: offers Abort pull instead of a commit dialog', async () => {
  const r = await boot(FILES(), { git: GIT({ conflicted: ['new.tex'] }) });
  r.click(r.$('.git-pull'));
  await wait(80);
  assert.equal(r.$('.git-go'), null);
  assert.ok(r.$$('.notice-actions button').some((b) => b.textContent === 'Abort pull'));
});

test('window focus fetches at most once a minute', async () => {
  const r = await boot(FILES());
  r.window.dispatchEvent(new r.window.Event('focus'));
  r.window.dispatchEvent(new r.window.Event('focus'));
  await wait(50);
  assert.equal(r.calls.gitFetch, 1);
});

test('Pull and Push are disabled, with the reason, while the agent works on a turn; enabled again after', async () => {
  let busy = true;
  const r = await boot(FILES(), { busy: () => busy });
  r.agentEvent({ type: 'text', chatId: 'c', delta: 'working' });
  await wait(50);
  assert.equal(r.$('.git-pull').disabled, true);
  assert.equal(r.$('.git-push').disabled, true);
  assert.match(r.$('.git-pull').title, /agent is working/i);
  r.click(r.$('.git-pull'));
  await wait(50);
  assert.equal(r.$('.git-overlay'), null);
  assert.deepEqual(r.calls.commitAndPull, []);
  busy = false;
  r.agentEvent({ type: 'turn_end', chatId: 'c', turnId: 't', summary: { files: [], added: 0, removed: 0, removedLines: [] } });
  await wait(50);
  assert.equal(r.$('.git-pull').disabled, false);
  assert.doesNotMatch(r.$('.git-pull').title, /agent/i);
});

test('the dialog lists the changes as "Changes", not as all committed (staged new files are not committed)', async () => {
  const r = await boot(FILES());
  r.click(r.$('.git-push'));
  await wait(50);
  const subs = r.$$('.git-sub').map((n) => n.textContent);
  assert.ok(subs.some((t) => /^Changes/.test(t)), JSON.stringify(subs));
  assert.ok(!subs.some((t) => /\(committed\)/.test(t)), JSON.stringify(subs));
});
