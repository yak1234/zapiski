import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as ipc from '../src/ipc.mjs';
import * as recent from '../src/recent.mjs';
import * as settings from '../src/settings.mjs';

const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const wr = (f, p, d) => { fs.mkdirSync(path.dirname(path.join(f, p)), { recursive: true }); fs.writeFileSync(path.join(f, p), d); };

function project() {
  const folder = tmp('zapiski-ipc-');
  const outside = tmp('zapiski-ipc-out-');
  wr(folder, 'main.tex', '\\documentclass{article}\n');
  wr(folder, 'sec/a.tex', 'A\n');
  wr(folder, '.git/HEAD', 'ref\n');
  wr(outside, 'secret.txt', 'secret\n');
  return { folder, outside };
}

// ---- path checks ------------------------------------------------------------------------------------------------

test('resolveInside accepts paths inside, relative or absolute', () => {
  const { folder } = project();
  assert.deepEqual(ipc.resolveInside(folder, 'sec/a.tex'), { abs: path.join(folder, 'sec/a.tex'), rel: 'sec/a.tex' });
  assert.equal(ipc.resolveInside(folder, path.join(folder, 'main.tex')).rel, 'main.tex');
  assert.equal(ipc.resolveInside(folder, 'new/dir/file.tex').rel, 'new/dir/file.tex');
});

test('resolveInside rejects ../ and absolute paths outside', () => {
  const { folder, outside } = project();
  for (const p of ['../x', 'sec/../../x', '..', path.join(outside, 'secret.txt'), '/etc/passwd']) {
    assert.throws(() => ipc.resolveInside(folder, p), /outside the folder/, p);
  }
  assert.throws(() => ipc.resolveInside(folder, 42), /path must be text/);
});

test('resolveInside rejects symlink escapes (dir, file, dangling)', () => {
  const { folder, outside } = project();
  fs.symlinkSync(outside, path.join(folder, 'linkdir'));
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(folder, 'linkfile'));
  fs.symlinkSync(path.join(outside, 'not-yet.txt'), path.join(folder, 'dangling'));
  assert.throws(() => ipc.resolveInside(folder, 'linkdir/secret.txt'), /outside the folder/);
  assert.throws(() => ipc.resolveInside(folder, 'linkdir/new.txt'), /outside the folder/);
  assert.throws(() => ipc.resolveInside(folder, 'linkfile'), /outside the folder/);
  assert.throws(() => ipc.resolveInside(folder, 'dangling'), /dangling symlink/);
  // a symlink that stays inside is fine
  fs.symlinkSync(path.join(folder, 'sec'), path.join(folder, 'inner'));
  assert.equal(ipc.resolveInside(folder, 'inner/a.tex').rel, 'sec/a.tex');
});

test('readFile / writeFile / bytes handlers refuse escapes and work inside', async () => {
  const { folder, outside } = project();
  fs.symlinkSync(outside, path.join(folder, 'linkdir'));
  await assert.rejects(ipc.readFile(folder, '../x'), /outside the folder/);
  await assert.rejects(ipc.readFile(folder, 'linkdir/secret.txt'), /outside the folder/);
  await assert.rejects(ipc.writeFile(folder, 'linkdir/pwn.txt', 'x'), /outside the folder/);
  await assert.rejects(ipc.writeFileBytes(folder, '../pwn.bin', new Uint8Array([1])), /outside the folder/);
  await assert.rejects(ipc.readFileBytes(folder, path.join(outside, 'secret.txt')), /outside the folder/);
  assert.equal(fs.existsSync(path.join(outside, 'pwn.txt')), false);

  assert.equal(await ipc.readFile(folder, 'sec/a.tex'), 'A\n');
  await ipc.writeFile(folder, 'sec/new/b.tex', 'é\r\n');
  assert.equal(fs.readFileSync(path.join(folder, 'sec/new/b.tex'), 'utf8'), 'é\r\n');
  await ipc.writeFileBytes(folder, 'doc.docx', new Uint8Array([0, 255, 7]));
  assert.deepEqual([...await ipc.readFileBytes(folder, 'doc.docx')], [0, 255, 7]);
  await assert.rejects(ipc.writeFile(folder, 'x.tex', 5), /text/);
});

test('listTree lists files and folders, skipping .git, without following outside links', async () => {
  const { folder, outside } = project();
  fs.symlinkSync(outside, path.join(folder, 'linkdir'));
  const tree = await ipc.listTree(folder);
  const paths = tree.map((e) => `${e.path}${e.dir ? '/' : ''}`);
  assert.deepEqual(paths, ['linkdir/', 'main.tex', 'sec/', 'sec/a.tex']);
  assert.equal(tree.find((e) => e.path === 'linkdir').symlink, true);
});

test('mainFiles returns root .tex files with \\documentclass and their magic comments', async () => {
  const { folder } = project();
  wr(folder, 'other.tex', '% !TEX program = xelatex\n\\documentclass{book}\n');
  assert.deepEqual(await ipc.mainFiles(folder), [
    { path: 'main.tex', magic: {} },
    { path: 'other.tex', magic: { program: 'xelatex' } },
  ]);
});

test('editFolderFromArgv finds --edit <folder> and --edit=<folder>', () => {
  assert.equal(ipc.editFolderFromArgv(['/App', '--edit', '/a/b']), '/a/b');
  assert.equal(ipc.editFolderFromArgv(['/App', '--foo', '--edit=/c d']), '/c d');
  assert.equal(ipc.editFolderFromArgv(['/App']), null);
  assert.equal(ipc.editFolderFromArgv(['/App', '--edit']), null);
});

// ---- recent folders -------------------------------------------------------------------------------------------

test('recent list dedupes, orders most recent first, keeps at least 10', () => {
  process.env.ZAPISKI_CONFIG_DIR = tmp('zapiski-cfg-');
  const dirs = Array.from({ length: 25 }, () => tmp('zapiski-r-'));
  assert.deepEqual(recent.readRecent(), []);
  recent.addRecent(dirs[0]);
  recent.addRecent(dirs[1]);
  recent.addRecent(dirs[0]);
  assert.deepEqual(recent.readRecent(), [dirs[0], dirs[1]]);
  // the same folder through a symlink is the same entry
  const link = path.join(tmp('zapiski-l-'), 'l');
  fs.symlinkSync(dirs[1], link);
  recent.addRecent(link);
  assert.deepEqual(recent.readRecent(), [dirs[1], dirs[0]]);
  for (const d of dirs) recent.addRecent(d);
  const list = recent.readRecent();
  assert.equal(list.length, recent.MAX_RECENT);
  assert.ok(recent.MAX_RECENT >= 10);
  assert.equal(list[0], dirs[24]);
  const file = path.join(process.env.ZAPISKI_CONFIG_DIR, 'recent-folders.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), list);
  recent.clearRecent();
  assert.deepEqual(recent.readRecent(), []);
});

test('a malformed recent file is an error naming the file, not an empty list', () => {
  process.env.ZAPISKI_CONFIG_DIR = tmp('zapiski-cfg-');
  fs.writeFileSync(path.join(process.env.ZAPISKI_CONFIG_DIR, 'recent-folders.json'), '{oops');
  assert.throws(() => recent.readRecent(), /recent-folders\.json/);
});

// ---- settings -------------------------------------------------------------------------------------------------

test('settings are stored per folder and validated', () => {
  process.env.ZAPISKI_CONFIG_DIR = tmp('zapiski-cfg-');
  const { folder } = project();
  const other = project().folder;
  assert.deepEqual(settings.getSettings(folder), {});
  assert.deepEqual(settings.setSettings(folder, { mainFile: 'main.tex', engine: 'xelatex' }), { mainFile: 'main.tex', engine: 'xelatex' });
  settings.setSettings(folder, { model: 'deepseek/deepseek-v4.1-flash-1017', split: 'vertical' });
  assert.deepEqual(settings.getSettings(folder), {
    mainFile: 'main.tex', engine: 'xelatex', model: 'deepseek/deepseek-v4.1-flash-1017', split: 'vertical',
  });
  assert.deepEqual(settings.getSettings(other), {});
  settings.setSettings(folder, { engine: null });
  assert.equal(settings.getSettings(folder).engine, undefined);
  assert.throws(() => settings.setSettings(folder, { engine: 'tex' }), /engine/);
  assert.throws(() => settings.setSettings(folder, { split: 'diagonal' }), /split/);
  assert.throws(() => settings.setSettings(folder, { colour: 'red' }), /unknown setting: colour/);
  assert.throws(() => settings.setSettings(folder, { mainFile: '../x.tex' }), /outside the folder/);
  const file = path.join(process.env.ZAPISKI_CONFIG_DIR, 'editor-settings.json');
  assert.ok(JSON.parse(fs.readFileSync(file, 'utf8'))[folder]);
});

// ---- editor session -------------------------------------------------------------------------------------------

function fakeHost(log, { busy = () => false } = {}) {
  return async (opts) => {
    log.push(['create', opts.folder, opts.mode, opts.baseUrl, opts.model]);
    return {
      opts,
      async resumePending() { log.push(['resume']); await new Promise((r) => setTimeout(r, 20)); log.push(['resumed']); return []; },
      async send(chatId, msg) { log.push(['send', chatId, msg]); return 'ok'; },
      async steer(chatId, t) { log.push(['steer', chatId, t]); },
      async followUp(chatId, t, c) { log.push(['followUp', chatId, t, c]); },
      async stop(chatId) { log.push(['stop', chatId]); },
      async undoEdit(c, e) { log.push(['undoEdit', c, e]); return { ok: true }; },
      async undoTurn(c, t) { log.push(['undoTurn', c, t]); return { ok: true }; },
      async undoUndo(c, u) { log.push(['undoUndo', c, u]); return { ok: true, undoId: 'u-2' }; },
      turnActive: () => busy(),
      async noteAuthorWrite(p) { log.push(['authorWrite', p]); },
      async dispose() { log.push(['dispose']); },
    };
  };
}

function makeSession(extra = {}) {
  process.env.ZAPISKI_CONFIG_DIR = tmp('zapiski-cfg-');
  const { folder, outside } = project();
  const sent = [];
  const log = [];
  const compiles = [];
  const compiler = {
    buildSrc: '/build/src',
    async compile(args) { compiles.push(args); return { ok: true, pdfPath: null, problems: [], log: '', ms: 1 }; },
    cancel() { log.push(['cancel']); },
  };
  const s = ipc.createEditorSession({
    folder, baseUrl: 'http://127.0.0.1:1', send: (ch, p) => sent.push([ch, p]),
    createHost: fakeHost(log), compiler, ...extra,
  });
  return { s, folder, outside, sent, log, compiles };
}

test('agent host: created in editor mode with the serve URL, resumePending runs before any send', async () => {
  const { s, folder, log } = makeSession();
  const r = await s.agentSend('c1', { text: 'hi', context: {} });
  assert.equal(r, 'ok');
  assert.deepEqual(log[0], ['create', folder, 'editor', 'http://127.0.0.1:1', 'deepseek/deepseek-v4.1-flash-1017']);
  assert.deepEqual(log.slice(1, 4).map((x) => x[0]), ['resume', 'resumed', 'send']);
  await s.agentSteer('c1', 'more');
  await s.agentFollowUp('c1', 'next', { activeFile: 'main.tex' });
  await s.agentStop('c1');
  assert.deepEqual(await s.agentUndoEdit('c1', 'e1'), { ok: true });
  assert.deepEqual(await s.agentUndoTurn('c1', 't1'), { ok: true });
  assert.deepEqual(await s.agentUndoUndo('c1', 'u-1'), { ok: true, undoId: 'u-2' });
  await s.dispose();
  assert.deepEqual(log.at(-1), ['dispose']);
  await assert.rejects(s.agentSend('c1', { text: 'x' }), /closed/);
});

test('agent host uses the model from the folder settings', async () => {
  process.env.ZAPISKI_CONFIG_DIR = tmp('zapiski-cfg-');
  const { folder } = project();
  settings.setSettings(folder, { model: 'some/other-model' });
  const log = [];
  const s = ipc.createEditorSession({ folder, baseUrl: 'u', send: () => {}, createHost: fakeHost(log), compiler: {} });
  await s.agentReady;
  assert.equal(log[0][4], 'some/other-model');
  await s.dispose();
});

test('agent host creation failure is shown verbatim on every agent call and as an error event', async () => {
  const sentEvents = [];
  process.env.ZAPISKI_CONFIG_DIR = tmp('zapiski-cfg-');
  const { folder } = project();
  const s = ipc.createEditorSession({
    folder, baseUrl: 'u', send: (ch, p) => sentEvents.push([ch, p]), compiler: {},
    createHost: async () => { throw new Error('journal locked'); },
  });
  await assert.rejects(s.agentSend('c', { text: 'x' }), /journal locked/);
  assert.ok(sentEvents.some(([ch, p]) => ch === 'editor:agent-event' && p.type === 'error' && /journal locked/.test(p.message)));
  await s.dispose();
});

test('agent events are forwarded to the window', async () => {
  const { s, sent } = makeSession();
  const host = await s.agentReady;
  host.opts.onEvent({ type: 'text', chatId: 'c', delta: 'x' });
  assert.deepEqual(sent.at(-1), ['editor:agent-event', { type: 'text', chatId: 'c', delta: 'x' }]);
  await s.dispose();
});

test('buffers: renderer updates are mirrored for the agent; agent writes go back to the window', async () => {
  const { s, sent } = makeSession();
  const host = await s.agentReady;
  const { buffers } = host.opts.ui;
  assert.equal(buffers.get('main.tex'), undefined);
  s.bufferUpdate('./main.tex', 'dirty text');
  assert.equal(buffers.get('main.tex'), 'dirty text');
  buffers.set('main.tex', 'agent text');
  assert.equal(buffers.get('main.tex'), 'agent text');
  assert.deepEqual(sent.at(-1), ['editor:buffer-set', { path: 'main.tex', text: 'agent text' }]);
  s.bufferUpdate('main.tex', null);
  assert.equal(buffers.get('main.tex'), undefined);
  assert.throws(() => s.bufferUpdate('../x', 'y'), /outside the folder/);
  await s.dispose();
});

test('ui.openFile is a request/response round trip to the window', async () => {
  const { s, sent } = makeSession();
  const host = await s.agentReady;
  const p = host.opts.ui.openFile({ path: 'sec/a.tex', line: 3 });
  const [ch, req] = sent.at(-1);
  assert.equal(ch, 'editor:request');
  assert.equal(req.kind, 'openFile');
  assert.deepEqual(req.payload, { path: 'sec/a.tex', line: 3 });
  s.reply(req.id, { ok: true });
  await p;
  const q = host.opts.ui.openFile({ path: 'main.tex' });
  const req2 = sent.at(-1)[1];
  s.reply(req2.id, { ok: false, error: 'no tab' });
  await assert.rejects(q, /no tab/);
  await assert.rejects(host.opts.ui.openFile({ path: '../x' }), /outside the folder/);
  const pending = host.opts.ui.openFile({ path: 'main.tex' });
  await s.dispose();
  await assert.rejects(pending, /closed/);
});

test('compile checks main and buffer paths, broadcasts the result, and gives the agent the same compiler', async () => {
  const { s, sent, compiles, folder } = makeSession();
  await assert.rejects(s.compile('../main.tex', 'pdflatex', {}), /outside the folder/);
  await assert.rejects(s.compile('main.tex', 'pdflatex', { '../x.tex': 'y' }), /outside the folder/);
  const r = await s.compile('main.tex', 'pdflatex', { 'sec/a.tex': 'B\n' });
  assert.equal(r.ok, true);
  assert.equal(r.source, 'editor');
  assert.deepEqual(compiles[0], { main: 'main.tex', engine: 'pdflatex', buffers: { 'sec/a.tex': 'B\n' } });
  assert.equal(sent.at(-1)[0], 'editor:compile');
  assert.equal(sent.at(-1)[1].source, 'editor');

  // agent compile: main from settings, engine from the magic comment, buffers from the mirror
  const host = await s.agentReady;
  fs.writeFileSync(path.join(folder, 'main.tex'), '% !TEX program = lualatex\n\\documentclass{article}\n');
  s.bufferUpdate('sec/a.tex', 'dirty');
  assert.deepEqual(host.opts.ui.getCompileArgs(), { main: 'main.tex', engine: 'lualatex', buffers: { 'sec/a.tex': 'dirty' } });
  await host.opts.ui.compiler.compile(host.opts.ui.getCompileArgs());
  assert.equal(compiles.length, 2);
  assert.equal(sent.at(-1)[0], 'editor:compile');
  assert.equal(sent.at(-1)[1].source, 'agent', 'the window shows agent compiles; its own come back as the call result');
  await s.dispose();
});

test('agent compile args: several main files and none chosen is an error naming them', async () => {
  const { s, folder } = makeSession();
  wr(folder, 'b.tex', '\\documentclass{article}\n');
  const host = await s.agentReady;
  assert.throws(() => host.opts.ui.getCompileArgs(), /main\.tex.*b\.tex|b\.tex.*main\.tex/);
  s.settingsSet({ mainFile: 'b.tex', engine: 'xelatex' });
  assert.deepEqual(host.opts.ui.getCompileArgs(), { main: 'b.tex', engine: 'xelatex', buffers: {} });
  await s.dispose();
});

test('forward / inverse go through the build copy and stay inside the folder', async () => {
  const calls = [];
  const synctex = {
    async forward(a) { calls.push(['f', a]); return { page: 1, x: 1, y: 2, w: 3, h: 4 }; },
    async inverse(a) { calls.push(['i', a]); return a.page === 9 ? { file: '../../etc/passwd', line: 1 } : { file: 'sec/a.tex', line: 7 }; },
  };
  const { s } = makeSession({ synctex });
  await assert.rejects(s.forward('main.tex', 1), /compile first/);
  s._setLastPdf('/build/out/main.pdf');
  assert.deepEqual(await s.forward('sec/a.tex', 5), { page: 1, x: 1, y: 2, w: 3, h: 4 });
  assert.deepEqual(calls[0], ['f', { pdfPath: '/build/out/main.pdf', buildSrc: '/build/src', file: 'sec/a.tex', line: 5 }]);
  await assert.rejects(s.forward('../x.tex', 1), /outside the folder/);
  assert.deepEqual(await s.inverse(2, 10, 20), { file: 'sec/a.tex', line: 7 });
  await assert.rejects(s.inverse(9, 1, 1), /outside the folder/);
  await s.dispose();
});

test('git include paths are checked before git runs', async () => {
  const { s } = makeSession();
  await assert.rejects(s.commitAndPull({ include: ['../x'] }), /outside the folder/);
  await assert.rejects(s.commitAndPush({ include: ['../x'] }), /outside the folder/);
  const st = await s.gitStatus();
  assert.equal(st.isRepo, false);
  await s.dispose();
});

test('chats and loadChat call zapiski serve with the folder', async () => {
  const urls = [];
  const fetchFn = async (url) => { urls.push(url); return { ok: true, async json() { return [{ chat_id: 'a' }]; } }; };
  const { s, folder } = makeSession({ fetchFn });
  assert.deepEqual(await s.chats(), [{ chat_id: 'a' }]);
  await s.loadChat('x/y');
  assert.equal(urls[0], `http://127.0.0.1:1/api/editor/chats?folder=${encodeURIComponent(folder)}`);
  assert.equal(urls[1], 'http://127.0.0.1:1/api/editor/chats/x%2Fy');
  await s.dispose();
});

test('a failing zapiski serve answer is an error with status and body', async () => {
  const fetchFn = async () => ({ ok: false, status: 404, async text() { return 'No chat z'; } });
  const { s } = makeSession({ fetchFn });
  await assert.rejects(s.loadChat('z'), /404.*No chat z/);
  await s.dispose();
});

test('convert checks the path and target format', async () => {
  const seen = [];
  const { s, folder } = makeSession({ convertFn: async (f, p, to) => { seen.push([f, p, to]); return { outPath: 'x.md' }; } });
  await assert.rejects(s.convert('../a.docx', 'md'), /outside the folder/);
  await assert.rejects(s.convert('main.tex', 'pdf'), /md, tex or docx/);
  assert.deepEqual(await s.convert('main.tex', 'md'), { outPath: 'x.md' });
  assert.deepEqual(seen, [[folder, 'main.tex', 'md']]);
  await s.dispose();
});

test('watch forwards changes relative to the folder, skipping .git; dispose closes it', async () => {
  let listener; let closed = false;
  const watchFn = (dir, opts, cb) => { listener = cb; return { close() { closed = true; }, on() {} }; };
  const { s, sent } = makeSession({ watchFn });
  s.watch();
  s.watch(); // idempotent
  listener('change', 'sec/a.tex');
  listener('rename', '.git/index');
  listener('rename', null);
  const events = sent.filter(([ch]) => ch === 'editor:watch').map(([, p]) => p);
  assert.deepEqual(events, [{ event: 'change', path: 'sec/a.tex' }, { event: 'rename', path: null }]);
  await s.dispose();
  assert.equal(closed, true);
});

test('recovery bridge: save / list / clear with the folder path checks', async () => {
  process.env.ZAPISKI_CACHE_DIR = tmp('zapiski-cache-');
  const { s, outside } = makeSession();
  fs.symlinkSync(outside, path.join(s.folder, 'linkdir'));
  await s.recoverySave('sec/a.tex', 'unsaved\r\n');
  assert.deepEqual((await s.recoveryList()).map((r) => [r.path, r.text]), [['sec/a.tex', 'unsaved\r\n']]);
  await assert.rejects(async () => s.recoverySave('../x.tex', 'x'), /outside the folder/);
  await assert.rejects(async () => s.recoverySave('linkdir/x.tex', 'x'), /outside the folder/);
  await assert.rejects(async () => s.recoveryClear(path.join(outside, 'x')), /outside the folder/);
  await s.recoveryClear('sec/a.tex');
  assert.deepEqual(await s.recoveryList(), []);
  for (const m of ['recoverySave', 'recoveryList', 'recoveryClear']) assert.ok(ipc.BRIDGE_METHODS.includes(m), m);
  await s.dispose();
});

test('autosave setting: boolean, off unless set', () => {
  process.env.ZAPISKI_CONFIG_DIR = tmp('zapiski-cfg-');
  const { folder } = project();
  assert.equal(settings.getSettings(folder).autosave, undefined);
  assert.equal(settings.setSettings(folder, { autosave: true }).autosave, true);
  assert.throws(() => settings.setSettings(folder, { autosave: 'yes' }), /autosave/);
  settings.setSettings(folder, { autosave: false });
  assert.equal(settings.getSettings(folder).autosave, false);
});

test('docx bridge: requests go to the window as kind docx; an unanswered one times out naming the command', async () => {
  const { s, sent } = makeSession({ docxTimeoutMs: 50 });
  const p = s.docxBridge.replaceParagraph('paper.docx', 2, 'new', 'old');
  const req = sent.find(([ch]) => ch === 'editor:request')[1];
  assert.equal(req.kind, 'docx');
  assert.deepEqual(req.payload, { op: 'replaceParagraph', path: 'paper.docx', index: 2, text: 'new', expected: 'old' });
  await assert.rejects(p, /did not answer docx replaceParagraph for paper\.docx within 0\.05 s/);
  s.reply(req.id, { ok: true, value: { ok: true } }); // a late answer is ignored
  const q = s.docxBridge.saveAuthorChanges('paper.docx');
  const req2 = sent.filter(([ch]) => ch === 'editor:request')[1][1];
  s.reply(req2.id, { ok: true, value: { saved: true } });
  assert.deepEqual(await q, { saved: true });
  assert.throws(() => s.docxBridge.readParagraphs('../outside.docx'));
  await s.dispose();
});

test("the window's writes are reported to the agent host as the author's (after the write); Pull/Push refuse while a turn runs", async () => {
  let busy = false;
  const log = [];
  const { s, folder } = makeSession({ createHost: fakeHost(log, { busy: () => busy }) });
  await s.agentReady;
  await s.writeFile('sec/a.tex', 'saved by the author\n');
  await s.writeFileBytes('paper.docx', new Uint8Array([1, 2, 3]));
  assert.deepEqual(log.filter((x) => x[0] === 'authorWrite'), [['authorWrite', 'sec/a.tex'], ['authorWrite', 'paper.docx']]);
  assert.equal(fs.readFileSync(path.join(folder, 'sec/a.tex'), 'utf8'), 'saved by the author\n');
  busy = true;
  await assert.rejects(s.commitAndPull({}), /agent.*turn/i);
  await assert.rejects(s.commitAndPush({}), /agent.*turn/i);
  assert.equal(await s.agentBusy(), true);
  busy = false;
  assert.equal(await s.agentBusy(), false);
  await s.dispose();
});

test("the window's save of an agent docx edit (during the docx request) is the agent's write, not the author's", async () => {
  const log = [];
  const { s, sent } = makeSession({ createHost: fakeHost(log) });
  await s.agentReady;
  const p = s.docxBridge.replaceParagraph('paper.docx', 1, 'new', 'old');
  const req = sent.filter(([ch]) => ch === 'editor:request').at(-1)[1];
  await s.writeFileBytes('paper.docx', new Uint8Array([9])); // the window saves the agent's change
  s.reply(req.id, { ok: true, value: { ok: true } });
  await p;
  assert.deepEqual(log.filter((x) => x[0] === 'authorWrite'), []);
  await s.writeFileBytes('paper.docx', new Uint8Array([10])); // a later save by the author
  assert.deepEqual(log.filter((x) => x[0] === 'authorWrite'), [['authorWrite', 'paper.docx']]);
  await s.dispose();
});

test('shared settings migrate without sharing shell permissions or editor state', () => {
  const dir = process.env.ZAPISKI_CONFIG_DIR = tmp('zapiski-shared-');
  const a = fs.realpathSync(project().folder), b = fs.realpathSync(project().folder);
  fs.writeFileSync(path.join(dir,'editor-settings.json'),JSON.stringify({
    [a]:{theme:'helix',shellAccess:{mode:'full',rules:[]},fontSize:18},
    [b]:{theme:'light',autosave:true},
  }));
  recent.addRecent(a);
  assert.deepEqual(settings.getAppSettings(),{theme:'helix'});
  assert.throws(()=>settings.setAppSettings({shellAccess:{mode:'full',rules:[]}}),/unknown setting/);
  assert.throws(()=>settings.setAppSettings({readingSize:100}));
  settings.setAppSettings({readingSize:20,theme:'nord'});
  settings.setSettings(b,{searchMode:'keyword',theme:null});
  assert.deepEqual(settings.getSettings(b),{readingSize:20,searchMode:'keyword',autosave:true});
  assert.deepEqual(settings.getSettings(a),{readingSize:20,searchMode:'keyword',fontSize:18,shellAccess:{mode:'full',rules:[]}});
});
