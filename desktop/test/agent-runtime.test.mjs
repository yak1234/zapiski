import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { Harness } from '@earendil-works/pi-durable';
import { createAgentHost, DEFAULT_MODEL, GUARD_MODEL } from '../src/agent/runtime.mjs';
import { Checkpoints } from '../src/checkpoints.mjs';
import { MODES } from '../src/agent/modes.mjs';
import { systemPrompt } from '../src/agent/prompts.mjs';

// A local stand-in for `zapiski serve`: records chat PUTs, answers nothing else.
let server;
let baseUrl;
const puts = [];
let putHold = null; // {match, gate, reached}: hold one chat PUT open until gate resolves
before(async () => {
  process.env.ZAPISKI_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'zapiski-agent-cache-'));
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      if (req.method === 'PUT' && req.url.startsWith('/api/editor/chats/')) {
        puts.push({ url: req.url, body: JSON.parse(body) });
        if (putHold && req.url.includes(putHold.match)) {
          const hold = putHold;
          putHold = null;
          hold.reached();
          hold.gate.then(() => { res.setHeader('content-type', 'application/json'); res.end('{"ok":true}'); });
          return;
        }
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === '/api/corpora/press?q=Alger&summary=1') {
        res.end(JSON.stringify({ matches: 12, records: 90 }));
        return;
      }
      if (req.method === 'GET' && req.url.startsWith('/api/document?')) {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ docid: '#d1', citekey: 'asseraf2019', title: 'Electric News', file: 'press.md', label: 'Press', line_start: 1, line_end: 1, total_lines: 1, text: 'The press law of 1881 was liberal for its time.' }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'not here' }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

function makeFolder() {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zapiski-agent-folder-')));
  fs.writeFileSync(path.join(folder, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nHello\n\\end{document}\n');
  return folder;
}

function fauxModels() {
  const faux = fauxProvider({ models: [{ id: 'scripted', contextWindow: 1000000 }] });
  const models = createModels();
  models.setProvider(faux.provider);
  return { faux, models };
}

async function host(folder, { mode = 'editor', judge, faux: given, checkpoints, reviewEdit } = {}) {
  const f = given ?? fauxModels();
  const events = [];
  const h = await createAgentHost({
    folder, mode, model: 'scripted', baseUrl, ui: { openFile: async () => {}, reviewEdit },
    onEvent: (e) => events.push(e),
    models: f.models, provider: f.faux.provider.id,
    judge: judge ?? (async () => '{"allow": true, "reason": "fine"}'),
    ...(checkpoints ? { checkpoints } : {}),
  });
  return { h, events, faux: f.faux };
}

const ctx = (extra = {}) => ({ activeFile: 'main.tex', selection: '', selectionLines: null, cursor: { line: 3, column: 1 }, lastCompile: null, ...extra });

test('system prompt carries the auto-mode rules', () => {
  const p = systemPrompt({ folder: '/some/folder', mode: 'editor' });
  assert.match(p, /auto mode/i);
  assert.match(p, /never shorten or remove/i);
  assert.match(p, /bib_keys/);
  assert.match(p, /insert_quote/);
  assert.match(p, /prefer `edit` over `write`/i);
  assert.match(p, /read .* before editing/i);
  assert.match(p, /untrusted/i);
  assert.match(p, /\/some\/folder/);
});

test('modes: editor has folder, zapiski and editor tools; ask has zapiski tools only', () => {
  assert.deepEqual(Object.keys(MODES).sort(), ['ask', 'editor']);
  assert.ok(MODES.editor.folderTools && MODES.editor.zapiskiTools && MODES.editor.editorTools);
  assert.deepEqual(Object.keys(MODES.ask), ['zapiskiTools']);
});

test('scripted edit: edit event, file changed, turn_end summary, chat saved; undoTurn restores', async () => {
  const folder = makeFolder();
  const original = fs.readFileSync(path.join(folder, 'main.tex'), 'utf8');
  const { h, events, faux } = await host(folder);
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('edit', { path: 'main.tex', oldText: 'Hello\n', newText: 'Hello world, again.\n' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage('Changed the greeting.'),
  ]);
  const putsBefore = puts.length;
  const turn = await h.send('chat-1', { text: 'Change the greeting', context: ctx() });
  const text = fs.readFileSync(path.join(folder, 'main.tex'), 'utf8');
  assert.match(text, /Hello world, again\./);

  const starts = events.filter((e) => e.type === 'tool_start');
  const ends = events.filter((e) => e.type === 'tool_end');
  assert.equal(starts.length, 1);
  assert.equal(starts[0].name, 'edit');
  assert.equal(starts[0].chatId, 'chat-1');
  assert.equal(ends[0].toolId, starts[0].toolId);
  assert.match(ends[0].output, /Edited main\.tex/);

  const edit = events.find((e) => e.type === 'edit');
  assert.ok(edit, 'edit event');
  assert.equal(edit.chatId, 'chat-1');
  assert.equal(edit.turnId, turn.turnId);
  assert.equal(edit.path, 'main.tex');
  assert.equal(edit.target, 'disk');
  assert.equal(edit.added, 1);
  assert.equal(edit.removed, 1);
  assert.match(edit.patch, /^\+Hello world, again\.$/m);
  assert.match(edit.patch, /^-Hello$/m);

  const textEvents = events.filter((e) => e.type === 'text').map((e) => e.delta).join('');
  assert.match(textEvents, /Changed the greeting\./);

  const end = events.find((e) => e.type === 'turn_end');
  assert.ok(end, 'turn_end');
  assert.equal(end.turnId, turn.turnId);
  assert.deepEqual(end.summary.files, ['main.tex']);
  assert.equal(end.summary.added, 1);
  assert.equal(end.summary.removed, 1);
  assert.deepEqual(end.summary.removedLines, ['Hello']);
  assert.ok(!events.some((e) => e.type === 'error'), JSON.stringify(events.filter((e) => e.type === 'error')));

  const put = puts.slice(putsBefore).find((p) => p.url === '/api/editor/chats/chat-1');
  assert.ok(put, 'chat PUT after the turn');
  assert.equal(put.body.folder, folder);
  assert.equal(put.body.title, 'Change the greeting');
  assert.ok(Array.isArray(put.body.messages) && put.body.messages.length >= 4);
  assert.ok(put.body.messages.some((m) => m.kind === 'zapiski.edit'));

  const undo = await h.undoTurn('chat-1', turn.turnId);
  assert.equal(undo.ok, true);
  assert.equal(fs.readFileSync(path.join(folder, 'main.tex'), 'utf8'), original);
  await h.dispose();
});

test('undoEdit reverts one edit; a buffer edit changes the buffer, not the disk', async () => {
  const folder = makeFolder();
  const original = fs.readFileSync(path.join(folder, 'main.tex'), 'utf8');
  const f = fauxModels();
  const buffers = new Map([['main.tex', original.replace('Hello', 'Hello (unsaved)')]]);
  const events = [];
  const h = await createAgentHost({
    folder, mode: 'editor', model: 'scripted', baseUrl,
    ui: { openFile: async () => {}, buffers: { get: (p) => buffers.get(p), set: (p, t) => buffers.set(p, t) } },
    onEvent: (e) => events.push(e), models: f.models, provider: f.faux.provider.id,
    judge: async () => '{"allow": true, "reason": "fine"}',
  });
  f.faux.setResponses([
    fauxAssistantMessage([fauxToolCall('edit', { path: 'main.tex', oldText: 'Hello (unsaved)', newText: 'Bonjour (unsaved)' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage('ok'),
  ]);
  await h.send('chat-b', { text: 'translate', context: ctx() });
  assert.equal(fs.readFileSync(path.join(folder, 'main.tex'), 'utf8'), original, 'disk untouched');
  assert.match(buffers.get('main.tex'), /Bonjour \(unsaved\)/);
  const edit = events.find((e) => e.type === 'edit');
  assert.equal(edit.target, 'buffer');
  assert.match(edit.patch, /^\+Bonjour \(unsaved\)$/m);
  const r = await h.undoEdit('chat-b', edit.editId);
  assert.equal(r.ok, true);
  assert.match(buffers.get('main.tex'), /Hello \(unsaved\)/);
  await h.dispose();
});

test('a blocked bash command produces a blocked event', async () => {
  const folder = makeFolder();
  const { h, events, faux } = await host(folder, { judge: async () => '{"allow": false, "reason": "git push was not asked for"}' });
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('bash', { command: 'git push origin main' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage('I was blocked from pushing.'),
  ]);
  await h.send('chat-2', { text: 'tidy up', context: ctx() });
  const blocked = events.find((e) => e.type === 'blocked');
  assert.ok(blocked, JSON.stringify(events));
  assert.equal(blocked.chatId, 'chat-2');
  assert.match(blocked.reason, /git push was not asked for/);
  await h.dispose();
});

test('missing OPENROUTER_API_KEY: error event naming the variable, no model tried', async () => {
  const folder = makeFolder();
  const saved = process.env.OPENROUTER_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
  const events = [];
  let judged = false;
  try {
    const h = await createAgentHost({
      folder, mode: 'editor', baseUrl, ui: { openFile: async () => {} }, onEvent: (e) => events.push(e),
      judge: async () => { judged = true; return '{"allow": true, "reason": ""}'; },
    });
    await h.send('chat-3', { text: 'hello', context: ctx() });
    const err = events.find((e) => e.type === 'error');
    assert.ok(err, JSON.stringify(events));
    assert.equal(err.chatId, 'chat-3');
    assert.match(err.message, /OPENROUTER_API_KEY/);
    assert.ok(!events.some((e) => e.type === 'text' || e.type === 'tool_start'));
    assert.equal(judged, false);
    await h.dispose();
  } finally {
    if (saved !== undefined) process.env.OPENROUTER_API_KEY = saved;
  }
});

test('simulated crash mid-turn, then resumePending finishes the turn', async () => {
  const folder = makeFolder();
  const first = fauxModels();
  let reached;
  const hung = new Promise((r) => (reached = r));
  first.faux.setResponses([
    fauxAssistantMessage([fauxToolCall('edit', { path: 'main.tex', oldText: 'Hello\n', newText: 'Hello, resumed.\n' })], { stopReason: 'toolUse' }),
    (_c, options) => new Promise((_res, rej) => {
      reached();
      options?.signal?.addEventListener('abort', () => rej(new Error('process went away')));
    }),
  ]);
  const a = await host(folder, { faux: first });
  const pending = a.h.send('chat-4', { text: 'resume me', context: ctx() }).catch((e) => e);
  await hung;
  await a.h.dispose(); // the "crash": the process goes away mid-request
  await pending;
  assert.match(fs.readFileSync(path.join(folder, 'main.tex'), 'utf8'), /Hello, resumed\./);
  assert.ok(!a.events.some((e) => e.type === 'turn_end'));

  const second = fauxModels();
  second.faux.setResponses([fauxAssistantMessage('Finished after the restart.')]);
  const b = await host(folder, { faux: second });
  const resumed = await b.h.resumePending();
  assert.deepEqual(resumed, ['chat-4']);
  await b.h.idle();
  const end = b.events.find((e) => e.type === 'turn_end');
  assert.ok(end, JSON.stringify(b.events));
  assert.equal(end.chatId, 'chat-4');
  assert.deepEqual(end.summary.files, ['main.tex']);
  assert.deepEqual(end.summary.removedLines, ['Hello']);
  assert.match(b.events.filter((e) => e.type === 'text').map((e) => e.delta).join(''), /Finished after the restart\./);
  assert.deepEqual(await b.h.resumePending(), []);
  await b.h.dispose();
});

test('mode ask offers the model no folder tools', async () => {
  const folder = makeFolder();
  let offered;
  const f = fauxModels();
  // Pi Durable sends tool declarations as positional system messages (toolsAdded) and/or context.tools.
  f.faux.setResponses([(context) => {
    const declared = [...(context.tools ?? []), ...context.messages.filter((m) => m.role === 'system').flatMap((m) => m.toolsAdded ?? [])];
    offered = declared.map((t) => t.name ?? t);
    return fauxAssistantMessage('Only literature here.');
  }]);
  const { h } = await host(folder, { mode: 'ask', faux: f });
  await h.send('chat-5', { text: 'what do I have on the press law?', context: ctx() });
  assert.ok(offered.includes('search'), offered.join(','));
  for (const n of ['read', 'write', 'edit', 'bash', 'grep', 'ls', 'compile', 'insert_quote']) assert.ok(!offered.includes(n), n);
  await h.dispose();
});

test('stop() ends the turn and kills the running bash process group', async () => {
  const folder = makeFolder();
  const { h, events, faux } = await host(folder);
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('bash', { command: 'echo $$ > shell.pid; sleep 60' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage('should not be needed'),
  ]);
  const turn = h.send('chat-6', { text: 'run it', context: ctx() });
  const pidFile = path.join(folder, 'shell.pid');
  for (let i = 0; i < 200 && !(fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim()); i++) await new Promise((r) => setTimeout(r, 25));
  const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  await h.stop('chat-6');
  await turn;
  let alive = true;
  for (let i = 0; i < 40 && alive; i++) {
    try { process.kill(pid, 0); await new Promise((r) => setTimeout(r, 25)); } catch { alive = false; }
  }
  assert.equal(alive, false, 'shell process group killed');
  assert.ok(events.some((e) => e.type === 'turn_end' && e.chatId === 'chat-6'));
  await h.dispose();
});

test('streamed text arrives once, in order, before the tool call', async () => {
  const folder = makeFolder();
  const faux = fauxProvider({ models: [{ id: 'scripted', contextWindow: 1000000 }], tokensPerSecond: 400, tokenSize: { min: 2, max: 4 } });
  const models = createModels();
  models.setProvider(faux.provider);
  const long = 'The press law of 1881 is discussed here. '.repeat(6);
  faux.setResponses([
    fauxAssistantMessage([{ type: 'text', text: 'Reading first. ' }, fauxToolCall('read', { path: 'main.tex' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage(long),
  ]);
  const { h, events } = await host(folder, { faux: { faux, models } });
  await h.send('chat-s', { text: 'summarise', context: ctx() });
  const texts = events.filter((e) => e.type === 'text');
  assert.equal(texts.map((e) => e.delta).join(''), 'Reading first. ' + long);
  const firstTool = events.findIndex((e) => e.type === 'tool_start');
  const firstText = events.findIndex((e) => e.type === 'text');
  assert.ok(firstText < firstTool);
  await h.dispose();
});

test('followUp while a turn runs becomes the next turn; steer joins the running turn', async () => {
  const folder = makeFolder();
  let release;
  const gate = new Promise((r) => (release = r));
  let steeredSeen = false;
  const f = fauxModels();
  f.faux.setResponses([
    fauxAssistantMessage([fauxToolCall('bash', { command: 'true' })], { stopReason: 'toolUse' }),
    async (context) => {
      steeredSeen = JSON.stringify(context.messages).includes('use British spelling');
      return fauxAssistantMessage('first done');
    },
    fauxAssistantMessage('second done'),
  ]);
  const { h, events } = await host(folder, {
    faux: f,
    judge: async () => { await gate; return '{"allow": true, "reason": "fine"}'; },
  });
  const first = h.send('chat-f', { text: 'first task', context: ctx() });
  while (!events.some((e) => e.type === 'tool_start')) await new Promise((r) => setTimeout(r, 10));
  const s = await h.steer('chat-f', 'use British spelling');
  assert.equal(s.steered, true);
  const q = await h.followUp('chat-f', 'second task', ctx());
  assert.equal(q.queued, true);
  release();
  await first;
  await h.idle();
  assert.equal(steeredSeen, true, 'steer reached the model within the first turn');
  const ends = events.filter((e) => e.type === 'turn_end' && e.chatId === 'chat-f');
  assert.equal(ends.length, 2);
  assert.notEqual(ends[0].turnId, ends[1].turnId);
  assert.match(events.filter((e) => e.type === 'text').map((e) => e.delta).join(''), /first done[\s\S]*second done/);
  await h.dispose();
});

test('a selection in the context locks edits to the selected passage', async () => {
  const folder = makeFolder();
  const { h, events, faux } = await host(folder);
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('edit', { path: 'main.tex', oldText: '\\documentclass{article}', newText: '\\documentclass{book}' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage('ok'),
  ]);
  await h.send('chat-l', { text: 'improve this', context: ctx({ selection: 'Hello', selectionLines: [3, 3] }) });
  assert.match(fs.readFileSync(path.join(folder, 'main.tex'), 'utf8'), /\\documentclass\{article\}/);
  assert.match(events.find((e) => e.type === 'tool_end').output, /outside the author's selection/);
  assert.ok(!events.some((e) => e.type === 'edit'));
  await h.dispose();
});

test('an edit citing a key missing from the .bib files carries a citeWarning', async () => {
  const folder = makeFolder();
  fs.writeFileSync(path.join(folder, 'refs.bib'), '@book{asseraf2019,\n  title = {Electric News},\n  year = {2019}\n}\n');
  const { h, events, faux } = await host(folder);
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('edit', { path: 'main.tex', oldText: 'Hello\n', newText: 'Hello \\parencite{asseraf2019,nobody1900}.\n' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage('ok'),
  ]);
  await h.send('chat-c', { text: 'cite', context: ctx() });
  const edit = events.find((e) => e.type === 'edit');
  assert.match(edit.citeWarning, /nobody1900/);
  assert.doesNotMatch(edit.citeWarning.split('\n')[0], /asseraf2019/);
  assert.match(edit.citeWarning, /Unverified source.*asseraf2019/);
  assert.match(events.find((e) => e.type === 'tool_end').output, /Unknown cite keys .*nobody1900/);
  await h.dispose();
});


const deferred = () => { let resolve; const promise = new Promise((r) => (resolve = r)); return { promise, resolve }; };
const untilEvent = async (events, pred) => { while (!events.some(pred)) await new Promise((r) => setTimeout(r, 5)); };

test('history is never compacted: a small context window still gets the whole earlier turn', async () => {
  const folder = makeFolder();
  // Window and sizes chosen so Pi Durable's default policy (reserve 16384, keep 20000 recent tokens) would summarise
  // the first message by the third turn.
  const faux = fauxProvider({ models: [{ id: 'scripted', contextWindow: 60000 }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const big = 'A long paragraph that must never be summarised. '.repeat(2500); // ~120 000 characters
  let secondContext;
  const answer = (t) => (context) => { secondContext = JSON.stringify(context.messages); return fauxAssistantMessage(t); };
  faux.setResponses([answer('first answer'), answer('second answer'), answer('third answer'), answer('fourth answer'), answer('fifth')]);
  const { h, events } = await host(folder, { faux: { faux, models } });
  const putsBefore = puts.length;
  await h.send('chat-k', { text: big, context: ctx() });
  await h.send('chat-k', { text: 'and again ' + 'more words here. '.repeat(3000), context: ctx() });
  await h.send('chat-k', { text: 'and once more ' + 'other words there. '.repeat(3000), context: ctx() });
  assert.ok(secondContext.includes(big), 'the first user message reached the model whole');
  const last = puts.slice(putsBefore).filter((p) => p.url === '/api/editor/chats/chat-k').at(-1);
  assert.ok(!last.body.messages.some((m) => m.kind === 'pi.compaction'), 'no compaction entry');
  assert.ok(!events.some((e) => e.type === 'error'), JSON.stringify(events.filter((e) => e.type === 'error')));
  await h.dispose();
});

test('a context overflow is an error event naming the sizes', async () => {
  const folder = makeFolder();
  const f = fauxModels();
  const overflow = () => fauxAssistantMessage('', { stopReason: 'error', errorMessage: "This model's maximum context length is 1000000 tokens. However, your messages resulted in 1200000 tokens." });
  f.faux.setResponses([overflow, overflow, overflow, overflow, overflow]);
  const { h, events } = await host(folder, { faux: f });
  await h.send('chat-o', { text: 'hi', context: ctx() });
  const err = events.find((e) => e.type === 'error');
  assert.ok(err, JSON.stringify(events));
  assert.match(err.message, /maximum context length/);
  assert.match(err.message, /conversation: \d+ characters/);
  assert.match(err.message, /context window: 1000000 tokens/);
  assert.ok(events.some((e) => e.type === 'turn_end' && e.chatId === 'chat-o'));
  await h.dispose();
});

test('a tool result over 50 KB and 2000 lines reaches the model whole', async () => {
  const folder = makeFolder();
  const content = Array.from({ length: 3000 }, (_, i) => `line ${i} ${'y'.repeat(40)}`).join('\n') + '\n';
  fs.writeFileSync(path.join(folder, 'big.txt'), content);
  let seen;
  const f = fauxModels();
  f.faux.setResponses([
    fauxAssistantMessage([fauxToolCall('read', { path: 'big.txt' })], { stopReason: 'toolUse' }),
    (context) => { seen = context.messages.filter((m) => m.role === 'toolResult').map((m) => textOf(m.content)).join(''); return fauxAssistantMessage('read it'); },
  ]);
  const { h } = await host(folder, { faux: f });
  await h.send('chat-big', { text: 'read big.txt', context: ctx() });
  assert.ok(content.length > 50 * 1024);
  assert.equal(seen, content);
  await h.dispose();
});
const textOf = (c) => (Array.isArray(c) ? c.filter((x) => x.type === 'text').map((x) => x.text).join('') : String(c));

test('one turn per folder: a send to another chat is queued; B\'s edit survives undoTurn(A)', async () => {
  const folder = makeFolder();
  fs.writeFileSync(path.join(folder, 'main.tex'), 'alpha\nmiddle 1\nmiddle 2\nmiddle 3\nmiddle 4\nomega\n');
  const gate = deferred();
  const f = fauxModels();
  f.faux.setResponses([
    fauxAssistantMessage([fauxToolCall('edit', { path: 'main.tex', oldText: 'alpha\n', newText: 'ALPHA by A\n' })], { stopReason: 'toolUse' }),
    async () => { await gate.promise; return fauxAssistantMessage('A done'); },
    fauxAssistantMessage([fauxToolCall('edit', { path: 'main.tex', oldText: 'omega\n', newText: 'OMEGA by B\n' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage('B done'),
  ]);
  const { h, events } = await host(folder, { faux: f });
  const a = h.send('chat-A', { text: 'edit top', context: ctx() });
  await untilEvent(events, (e) => e.type === 'edit' && e.chatId === 'chat-A');
  const b = await h.send('chat-B', { text: 'edit bottom', context: ctx() });
  assert.deepEqual(b, { queued: true });
  assert.ok(events.some((e) => e.type === 'queued' && e.chatId === 'chat-B'));
  assert.ok(!events.some((e) => e.type === 'tool_start' && e.chatId === 'chat-B'), 'B waits for A');
  gate.resolve();
  const turnA = await a;
  await h.idle();
  const endA = events.findIndex((e) => e.type === 'turn_end' && e.chatId === 'chat-A');
  const startB = events.findIndex((e) => e.type === 'tool_start' && e.chatId === 'chat-B');
  assert.ok(endA !== -1 && startB > endA, 'B started after A ended');
  const endB = events.find((e) => e.type === 'turn_end' && e.chatId === 'chat-B');
  assert.deepEqual(endB.summary.removedLines, ['omega'], 'B\'s summary holds only B\'s change');
  const u = await h.undoTurn('chat-A', turnA.turnId);
  assert.equal(u.ok, true, JSON.stringify(u));
  assert.equal(fs.readFileSync(path.join(folder, 'main.tex'), 'utf8'), 'alpha\nmiddle 1\nmiddle 2\nmiddle 3\nmiddle 4\nOMEGA by B\n');
  await h.dispose();
});

test('while a finished turn is still saving the chat, stop() cancels the queued follow-up', async () => {
  const folder = makeFolder();
  const gate = deferred();
  const asked = deferred();
  let calls = 0;
  const f = fauxModels();
  f.faux.setResponses([
    async () => { calls++; asked.resolve(); await gate.promise; return fauxAssistantMessage('first'); },
    () => { calls++; return fauxAssistantMessage('the follow-up must not run'); },
  ]);
  const { h, events } = await host(folder, { faux: f });
  const first = h.send('hold-stop', { text: 'one', context: ctx() });
  await asked.promise; // the first request is in flight
  assert.deepEqual(await h.followUp('hold-stop', 'two', ctx()), { queued: true });
  const held = deferred(); const reached = deferred();
  putHold = { match: 'hold-stop', gate: held.promise, reached: reached.resolve };
  gate.resolve();
  await reached.promise; // turn_end emitted, PUT in flight
  assert.ok(events.some((e) => e.type === 'turn_end'));
  await h.stop('hold-stop');
  held.resolve();
  await first;
  await h.idle();
  assert.equal(events.filter((e) => e.type === 'turn_end').length, 1, 'the follow-up never started');
  assert.equal(calls, 1);
  await h.dispose();
});

test('a send while the chat is saving waits; the next turn starts only after the save', async () => {
  const folder = makeFolder();
  const f = fauxModels();
  f.faux.setResponses([fauxAssistantMessage('first'), fauxAssistantMessage('second')]);
  const { h, events } = await host(folder, { faux: f });
  const held = deferred(); const reached = deferred();
  putHold = { match: 'hold-send', gate: held.promise, reached: reached.resolve };
  const first = h.send('hold-send', { text: 'one', context: ctx() });
  await reached.promise;
  assert.deepEqual(await h.send('hold-send', { text: 'two', context: ctx() }), { queued: true });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(f.faux.state.callCount, 1, 'second turn waits for the save');
  held.resolve();
  await first;
  await h.idle();
  const ends = events.filter((e) => e.type === 'turn_end');
  assert.equal(ends.length, 2);
  assert.equal(f.faux.state.callCount, 2);
  await h.dispose();
});

test('a failing after-turn snapshot is an error event and the chat stays usable', async () => {
  const folder = makeFolder();
  const real = new Checkpoints(folder);
  let failOnce = true;
  const flaky = {
    snapshot: (label) => (failOnce && String(label).startsWith('after turn') ? (failOnce = false, Promise.reject(new Error('disk full'))) : real.snapshot(label)),
    diff: (...a) => real.diff(...a),
    undo: (...a) => real.undo(...a),
    isIgnored: (rel) => real.isIgnored(rel),
  };
  const f = fauxModels();
  f.faux.setResponses([fauxAssistantMessage('first'), fauxAssistantMessage('second')]);
  const { h, events } = await host(folder, { faux: f, checkpoints: flaky });
  const r = await h.send('chat-fail', { text: 'one', context: ctx() });
  assert.match(r.error, /disk full/);
  const err = events.find((e) => e.type === 'error');
  assert.match(err.message, /disk full/);
  const r2 = await h.send('chat-fail', { text: 'two', context: ctx() });
  assert.ok(r2.turnId, JSON.stringify(r2));
  assert.equal(events.filter((e) => e.type === 'turn_end').length, 1);
  await h.dispose();
});

test('stop() while the turn is still starting cancels it before the model is called', async () => {
  const folder = makeFolder();
  const real = new Checkpoints(folder);
  const slow = deferred(); const reached = deferred();
  let first = true;
  const gated = {
    snapshot: async (label) => { if (first && String(label).startsWith('before turn')) { first = false; reached.resolve(); await slow.promise; } return real.snapshot(label); },
    diff: (...a) => real.diff(...a), undo: (...a) => real.undo(...a), isIgnored: (rel) => real.isIgnored(rel),
  };
  const f = fauxModels();
  f.faux.setResponses([fauxAssistantMessage('should not run'), fauxAssistantMessage('later')]);
  const { h } = await host(folder, { faux: f, checkpoints: gated });
  const t = h.send('chat-st', { text: 'one', context: ctx() });
  await reached.promise;
  const stopping = h.stop('chat-st');
  slow.resolve();
  await stopping;
  const r = await t;
  assert.equal(r.cancelled, true);
  assert.equal(f.faux.state.callCount, 0);
  const r2 = await h.send('chat-st', { text: 'two', context: ctx() });
  assert.ok(r2.turnId);
  await h.dispose();
});

test('the guard model is DeepSeek whatever the agent model is', () => {
  assert.equal(GUARD_MODEL, 'deepseek/deepseek-v4.1-flash-1017');
  assert.equal(DEFAULT_MODEL, GUARD_MODEL);
});

// A .docx tab with unsaved author changes: the window saves them first as the author's own write, the host
// checkpoints that, and the agent's edit (and its Undo, per edit or per turn) covers only the agent's change.
function fakeDocxWindow(folder, file) {
  const abs = path.join(folder, file);
  const w = { dirty: true, authorBytes: Buffer.from('ORIGINAL + AUTHOR UNSAVED'), calls: [] };
  w.docx = {
    async readParagraphs() { return [{ index: 1, text: 'p1', style: 'Normal', contains: [] }]; },
    async saveAuthorChanges() {
      w.calls.push('saveAuthorChanges');
      if (!w.dirty) return { saved: false };
      fs.writeFileSync(abs, w.authorBytes);
      w.dirty = false;
      return { saved: true };
    },
    async replaceParagraph() { w.calls.push('replace'); fs.writeFileSync(abs, Buffer.concat([w.authorBytes, Buffer.from(' + AGENT')])); return { ok: true }; },
    async insertAfter() { return { ok: true, index: 2 }; },
    async addComment() { return { ok: true }; },
  };
  return w;
}

for (const how of ['undoEdit', 'undoTurn']) {
  test(`docx: an agent edit on a dirty tab keeps the author's unsaved changes out of the agent's Undo (${how})`, async () => {
    const folder = makeFolder();
    const file = path.join(folder, 'paper.docx');
    fs.writeFileSync(file, 'ORIGINAL');
    const f = fauxModels();
    const win = fakeDocxWindow(folder, 'paper.docx');
    const events = [];
    const h = await createAgentHost({
      folder, mode: 'editor', model: 'scripted', baseUrl, ui: { openFile: async () => {}, docx: win.docx },
      onEvent: (e) => events.push(e), models: f.models, provider: f.faux.provider.id,
      judge: async () => '{"allow": true, "reason": "fine"}',
    });
    f.faux.setResponses([
      fauxAssistantMessage([fauxToolCall('docx_replace_paragraph', { path: 'paper.docx', index: 1, oldText: 'p1', newText: 'new' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('done'),
    ]);
    const turn = await h.send(`chat-docx-${how}`, { text: 'rewrite paragraph 1 of paper.docx', context: ctx({ activeFile: 'paper.docx' }) });
    assert.deepEqual(win.calls, ['saveAuthorChanges', 'replace']);
    assert.equal(fs.readFileSync(file, 'utf8'), 'ORIGINAL + AUTHOR UNSAVED + AGENT');
    const edit = events.find((e) => e.type === 'edit');
    assert.ok(edit, JSON.stringify(events.filter((e) => e.type === 'error' || e.type === 'tool_end')));
    const r = how === 'undoEdit' ? await h.undoEdit(`chat-docx-${how}`, edit.editId) : await h.undoTurn(`chat-docx-${how}`, turn.turnId);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(fs.readFileSync(file, 'utf8'), 'ORIGINAL + AUTHOR UNSAVED', 'the author\'s save survives the undo');
    await h.dispose();
  });
}

// Review finding: a path .gitignore ignores was invisible to the checkpoints, so Undo reported ok and restored nothing.
for (const how of ['undoEdit', 'undoTurn']) {
  test(`a file under a .gitignore'd folder: write, then ${how} restores it`, async () => {
    const folder = makeFolder();
    fs.writeFileSync(path.join(folder, '.gitignore'), 'notes/\n');
    fs.mkdirSync(path.join(folder, 'notes'));
    fs.writeFileSync(path.join(folder, 'notes', 'a.tex'), 'original notes\n');
    const { h, events, faux } = await host(folder);
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall('write', { path: 'notes/a.tex', content: 'overwritten\n' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage([fauxToolCall('write', { path: 'notes/new.tex', content: 'brand new\n' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('done'),
    ]);
    const turn = await h.send(`chat-ign-${how}`, { text: 'overwrite the notes', context: ctx() });
    assert.equal(fs.readFileSync(path.join(folder, 'notes', 'a.tex'), 'utf8'), 'overwritten\n');
    const edits = events.filter((e) => e.type === 'edit');
    assert.equal(edits.length, 2);
    assert.match(edits[0].patch, /^-original notes$/m);
    assert.match(edits[0].patch, /^\+overwritten$/m);
    assert.deepEqual(events.find((e) => e.type === 'turn_end').summary.files.sort(), ['notes/a.tex', 'notes/new.tex']);
    if (how === 'undoEdit') {
      for (const e of [...edits].reverse()) {
        const r = await h.undoEdit(`chat-ign-${how}`, e.editId);
        assert.equal(r.ok, true, JSON.stringify(r));
      }
    } else {
      const r = await h.undoTurn(`chat-ign-${how}`, turn.turnId);
      assert.equal(r.ok, true, JSON.stringify(r));
    }
    assert.equal(fs.readFileSync(path.join(folder, 'notes', 'a.tex'), 'utf8'), 'original notes\n');
    assert.equal(fs.existsSync(path.join(folder, 'notes', 'new.tex')), false, 'the created file is removed again');
    await h.dispose();
  });
}

const caseInsensitive = (() => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zapiski-case-'));
  fs.writeFileSync(path.join(d, 'a'), '');
  return fs.existsSync(path.join(d, 'A'));
})();

test('an edit naming the file in another letter case (case-insensitive disk) is recorded under its real name and undoes', { skip: !caseInsensitive && 'case-sensitive file system' }, async () => {
  const folder = makeFolder();
  const original = fs.readFileSync(path.join(folder, 'main.tex'), 'utf8');
  const { h, events, faux } = await host(folder);
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('edit', { path: 'MAIN.TEX', oldText: 'Hello\n', newText: 'Bonjour\n' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage('ok'),
  ]);
  await h.send('chat-case', { text: 'translate', context: ctx() });
  const edit = events.find((e) => e.type === 'edit');
  assert.equal(edit.path, 'main.tex');
  assert.match(edit.patch, /^\+Bonjour$/m);
  const r = await h.undoEdit('chat-case', edit.editId);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(fs.readFileSync(path.join(folder, 'main.tex'), 'utf8'), original);
  await h.dispose();
});

// Review finding: the author's own saves during a turn were reverted by Undo turn.
test("the author's save of a file during a turn survives Undo turn and is not counted as the turn's change", async () => {
  const folder = makeFolder();
  const original = fs.readFileSync(path.join(folder, 'main.tex'), 'utf8');
  fs.writeFileSync(path.join(folder, 'other.tex'), 'other before\n');
  const f = fauxModels();
  const events = [];
  let h = null;
  h = await createAgentHost({
    folder, mode: 'editor', model: 'scripted', baseUrl,
    // open_file is where the test lets the author save a file while the turn runs.
    ui: { openFile: async () => { fs.writeFileSync(path.join(folder, 'other.tex'), 'other saved by the author\n'); await h.noteAuthorWrite('other.tex'); } },
    onEvent: (e) => events.push(e), models: f.models, provider: f.faux.provider.id,
    judge: async () => '{"allow": true, "reason": "fine"}',
  });
  assert.equal(h.turnActive(), false);
  f.faux.setResponses([
    fauxAssistantMessage([fauxToolCall('edit', { path: 'main.tex', oldText: 'Hello\n', newText: 'Hello agent\n' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('open_file', { path: 'other.tex' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage('done'),
  ]);
  const turn = await h.send('chat-author', { text: 'edit main', context: ctx() });
  assert.deepEqual(events.find((e) => e.type === 'turn_end').summary.files, ['main.tex']);
  const r = await h.undoTurn('chat-author', turn.turnId);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(fs.readFileSync(path.join(folder, 'main.tex'), 'utf8'), original);
  assert.equal(fs.readFileSync(path.join(folder, 'other.tex'), 'utf8'), 'other saved by the author\n');
  await h.dispose();
});

test('turnActive is true while a turn runs; noteAuthorWrite outside a turn does nothing', async () => {
  const folder = makeFolder();
  const f = fauxModels();
  let seen = null;
  let h = null;
  h = await createAgentHost({
    folder, mode: 'editor', model: 'scripted', baseUrl,
    ui: { openFile: async () => { seen = h.turnActive(); } },
    onEvent: () => {}, models: f.models, provider: f.faux.provider.id,
    judge: async () => '{"allow": true, "reason": "fine"}',
  });
  await h.noteAuthorWrite('main.tex');
  f.faux.setResponses([fauxAssistantMessage([fauxToolCall('open_file', { path: 'main.tex' })], { stopReason: 'toolUse' }), fauxAssistantMessage('ok')]);
  await h.send('chat-active', { text: 'look', context: ctx() });
  assert.equal(seen, true);
  assert.equal(h.turnActive(), false);
  await h.dispose();
});

// Review finding: quotes were checked only inside insert_quote; the spec asks for a check after each edit.
test('an edit adding a quote not in any passage fetched this turn carries a quoteWarning; a fetched one does not', async () => {
  const folder = makeFolder();
  const { h, events, faux } = await host(folder);
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('get', { ref: '#d1' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('edit', { path: 'main.tex', oldText: 'Hello\n', newText: 'Hello \\enquote{The press law of 1881 was liberal} and \\enquote{words nobody wrote}.\n' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage('ok'),
  ]);
  await h.send('chat-q', { text: 'quote', context: ctx() });
  const edit = events.find((e) => e.type === 'edit');
  assert.match(edit.quoteWarning, /words nobody wrote/);
  assert.doesNotMatch(edit.quoteWarning, /press law/);
  assert.match(events.filter((e) => e.type === 'tool_end').at(-1).output, /Unverified quote.*words nobody wrote/s);
  await h.dispose();
});

test('a quote inserted by insert_quote passes the after-edit check (its passage counts as fetched)', async () => {
  const folder = makeFolder();
  fs.writeFileSync(path.join(folder, 'refs.bib'), '@book{asseraf2019,\n  title = {Electric News},\n  year = {2019}\n}\n');
  const { h, events, faux } = await host(folder);
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('insert_quote', { path: 'main.tex', afterText: 'Hello', quoteText: 'The press law of 1881', ref: '#d1', fromLine: 1, toLine: 1, citeKey: 'asseraf2019' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage('ok'),
  ]);
  await h.send('chat-q2', { text: 'quote', context: ctx() });
  const edit = events.find((e) => e.type === 'edit');
  assert.ok(edit, JSON.stringify(events.filter((e) => e.type === 'tool_end')));
  assert.equal(edit.quoteWarning, null);
  await h.dispose();
});

// Review finding: a failed turn was closed (turn = null) without aborting the run, which could still record into it.
test('a turn that cannot finish aborts its run before the turn is closed', async () => {
  const folder = makeFolder();
  const real = new Checkpoints(folder);
  const order = [];
  const flaky = {
    snapshot: (label, o) => (String(label).startsWith('after turn') ? (order.push('failed'), Promise.reject(new Error('disk full'))) : real.snapshot(label, o)),
    diff: (...a) => real.diff(...a), undo: (...a) => real.undo(...a), isIgnored: (rel) => real.isIgnored(rel),
  };
  // Pi Durable's conversation is internal: the harness the runtime opens is wrapped to see abort().
  const orig = Harness.open;
  Harness.open = async (...a) => {
    const harness = await orig(...a);
    const create = harness.createConversation.bind(harness);
    harness.createConversation = async (...b) => {
      const conv = await create(...b);
      const abort = conv.abort.bind(conv);
      conv.abort = (...x) => { order.push('abort'); return abort(...x); };
      return conv;
    };
    return harness;
  };
  try {
    const f = fauxModels();
    f.faux.setResponses([fauxAssistantMessage('first')]);
    const { h } = await host(folder, { faux: f, checkpoints: flaky });
    const r = await h.send('chat-abort', { text: 'one', context: ctx() });
    assert.match(r.error, /disk full/);
    assert.deepEqual(order, ['failed', 'abort']);
    await h.dispose();
  } finally {
    Harness.open = orig;
  }
});

// Spec: Undo is itself undoable. undoEdit/undoTurn return an undoId; undoUndo(undoId) puts the change back.
test('undo of an undo: undoEdit, undoTurn and a buffer edit come back with undoUndo, which is undoable again', async () => {
  const folder = makeFolder();
  const f = fauxModels();
  const buffers = new Map([['sec.tex', 'Buffer text\n']]);
  fs.writeFileSync(path.join(folder, 'sec.tex'), 'Buffer text\n');
  const events = [];
  const h = await createAgentHost({
    folder, mode: 'editor', model: 'scripted', baseUrl,
    ui: { openFile: async () => {}, buffers: { get: (p) => buffers.get(p), set: (p, t) => buffers.set(p, t) } },
    onEvent: (e) => events.push(e), models: f.models, provider: f.faux.provider.id,
    judge: async () => '{"allow": true, "reason": "fine"}',
  });
  f.faux.setResponses([
    fauxAssistantMessage([fauxToolCall('edit', { path: 'main.tex', oldText: 'Hello\n', newText: 'Hello agent\n' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('edit', { path: 'sec.tex', oldText: 'Buffer text', newText: 'Buffer agent' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage('ok'),
  ]);
  const turn = await h.send('chat-redo', { text: 'edit', context: ctx() });
  const [diskEdit, bufEdit] = events.filter((e) => e.type === 'edit');
  const main = () => fs.readFileSync(path.join(folder, 'main.tex'), 'utf8');
  assert.match(main(), /Hello agent/);

  const u1 = await h.undoEdit('chat-redo', diskEdit.editId);
  assert.equal(u1.ok, true);
  assert.ok(u1.undoId);
  assert.doesNotMatch(main(), /Hello agent/);
  const r1 = await h.undoUndo('chat-redo', u1.undoId);
  assert.equal(r1.ok, true, JSON.stringify(r1));
  assert.match(main(), /Hello agent/);
  assert.ok(r1.undoId, 'the redo is undoable too');
  const r1b = await h.undoUndo('chat-redo', r1.undoId);
  assert.equal(r1b.ok, true);
  assert.doesNotMatch(main(), /Hello agent/);
  await h.undoUndo('chat-redo', r1b.undoId);
  assert.match(main(), /Hello agent/);

  const u2 = await h.undoEdit('chat-redo', bufEdit.editId);
  assert.equal(buffers.get('sec.tex'), 'Buffer text\n');
  const r2 = await h.undoUndo('chat-redo', u2.undoId);
  assert.equal(r2.ok, true, JSON.stringify(r2));
  assert.equal(buffers.get('sec.tex'), 'Buffer agent\n');

  const u3 = await h.undoTurn('chat-redo', turn.turnId);
  assert.equal(u3.ok, true, JSON.stringify(u3));
  assert.doesNotMatch(main(), /Hello agent/);
  assert.equal(buffers.get('sec.tex'), 'Buffer text\n');
  const r3 = await h.undoUndo('chat-redo', u3.undoId);
  assert.equal(r3.ok, true, JSON.stringify(r3));
  assert.match(main(), /Hello agent/);
  assert.equal(buffers.get('sec.tex'), 'Buffer agent\n');
  await assert.rejects(h.undoUndo('chat-redo', 'u-nothing'), /no undo u-nothing/);
  await h.dispose();
});

test('research tools honor the source of each message in a shared chat', async () => {
  const { h, events, faux } = await host(makeFolder());
  try {
    for (const corpus of [{ key: 'press', name: 'Corpus Presse' }, null]) {
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall('corpus_summary', { q: 'Alger' })], { stopReason: 'toolUse' }),
        fauxAssistantMessage([fauxToolCall('get', { ref: '#d1' })], { stopReason: 'toolUse' }),
        fauxAssistantMessage('ok'),
      ]);
      await h.send('scope', { text: 'research', context: { ...ctx(), corpus } });
      const [summary, doc] = events.filter(e => e.type === 'tool_end').slice(-2);
      assert.match(summary.output, corpus ? /"matches":12/ : /Choose a corpus/);
      assert.match(doc.output, corpus ? /separate corpus/ : /press law/);
    }
  } finally { await h.dispose(); }
});

test('Pi updates an existing conversation at the next turn boundary', async () => {
  const faux = fauxProvider({ models: [{ id: 'first' }, { id: 'second' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  let prefs = { model: 'first', instructions: 'Test marker ALPHA' };
  const h = await createAgentHost({ folder: makeFolder(), model: prefs.model, getPreferences: () => prefs,
    baseUrl, provider: faux.provider.id, models });
  try {
    const prompts = [];
    faux.setResponses([1, 2].map(() => request => {
      prompts.push(JSON.stringify(request));
      return fauxAssistantMessage('ok');
    }));
    await h.send('settings', { text: 'First' });
    prefs = { model: 'second', instructions: 'Test marker BETA', thinkingLevel: 'off' };
    await h.send('settings', { text: 'Second' });
    assert.equal(h.model, 'second');
    assert.ok(prompts[0].includes('Test marker ALPHA'));
    assert.ok(prompts[1].includes('Test marker BETA'));
  } finally { await h.dispose(); }
});

test('Ask blocks edits and commands, Agent waits for review, rejected edits stay out of undo history', async () => {
  const folder = makeFolder();
  const file = path.join(folder, 'main.tex');
  const original = fs.readFileSync(file, 'utf8');
  const proposals = [];
  const { h, events, faux } = await host(folder, { reviewEdit: async change => {
    assert.equal(fs.readFileSync(file, 'utf8'), original);
    proposals.push(change);
    return proposals.length === 2;
  } });
  const edit = () => fauxToolCall('edit', { path:'main.tex', oldText:'Hello', newText:'Good morning' });
  const command = () => fauxToolCall('bash', { command:'touch unwanted' });
  const run = async (agentMode, call) => {
    faux.setResponses([fauxAssistantMessage([call], {stopReason:'toolUse'}), fauxAssistantMessage('Done.')]);
    return h.send('test', { text:'Update greeting', context:ctx({agentMode}) });
  };
  try {
    await run('ask',edit());
    await run('ask',command());
    await run('agent',command());
    assert.equal(proposals.length, 0);
    assert.equal(fs.existsSync(path.join(folder,'unwanted')),false);
    await run('agent', edit());
    assert.equal(proposals.length,1);
    assert.match(proposals[0].patch,/^-Hello$/m);
    assert.match(proposals[0].patch,/^\+Good morning$/m);
    assert.equal(fs.readFileSync(file,'utf8'), original);
    assert.equal(events.filter(e=>e.type==='edit').length,0);
    const accepted = await run('agent',edit());
    assert.equal(proposals.length,2);
    assert.equal(fs.readFileSync(file,'utf8'), original.replace('Hello','Good morning'));
    await h.undoTurn('test',accepted.turnId);
    assert.equal(fs.readFileSync(file,'utf8'),original);
    await run('auto',edit());
    assert.equal(proposals.length,2);
    assert.match(fs.readFileSync(file,'utf8'),/Good morning/);
  } finally { await h.dispose(); }
});

test('Ask and reviewed Agent can query a RepoWise wiki without opening a shell', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const folder = makeFolder();
  fs.mkdirSync(path.join(folder,'.repowise'));
  const file = '.repowise/wiki.db';
  const db = new DatabaseSync(path.join(folder,file));
  db.exec("CREATE TABLE wiki_pages(title TEXT); INSERT INTO wiki_pages VALUES('Overview')");
  db.close();
  const {h,events,faux} = await host(folder,{reviewEdit:async () => assert.fail('Unexpected edit')});
  try {
    for (const agentMode of ['ask','agent']) {
      const call = fauxToolCall('sqlite_query',{path:file,sql:'SELECT title FROM wiki_pages'});
      faux.setResponses([fauxAssistantMessage([call],{stopReason:'toolUse'}),fauxAssistantMessage('Done.')]);
      await h.send('repo',{text:'Query the wiki',context:ctx({agentMode})});
      const output = events.filter(e=>e.type==='tool_end' && e.name==='sqlite_query').at(-1);
      assert.equal(output.output,'[{"title":"Overview"}]');
    }
    assert.equal(events.filter(e=>e.type==='tool_end' && e.name==='sqlite_query').length,2);
  } finally { await h.dispose(); }
});

test('shell permissions follow project settings in an existing chat and keep Ask and selections restricted', async () => {
  const faux = fauxProvider({models:[{id:'first'}]});
  const models = createModels();
  models.setProvider(faux.provider);
  const prefs = {model:'first'};
  const events = [];
  const h = await createAgentHost({folder:makeFolder(),model:'first',getPreferences:()=>prefs,
    baseUrl, provider:faux.provider.id, models, onEvent:e=>events.push(e),
    judge:async ()=>'{"allow":false,"reason":"guard active"}'});
  async function run(agentMode, command, extra={}) {
    faux.setResponses([fauxAssistantMessage([fauxToolCall('bash',{command})],{stopReason:'toolUse'}),fauxAssistantMessage('Done')]);
    await h.send('rules',{text:'Check the shell',context:ctx({agentMode,...extra})});
    return events.filter(e=>e.type==='tool_end').at(-1).output;
  }
  try {
    assert.match(await run('auto','echo test'),/guard active/);
    prefs.shellAccess = {mode:'list',rules:['echo *']};
    assert.match(await run('agent','echo listed'),/stdout:\nlisted/);
    assert.match(await run('auto','pwd'),/outside the list/);
    assert.match(await run('agent','echo hi; pwd'),/operators/);
    prefs.shellAccess = {mode:'full',rules:[]};
    assert.match(await run('agent','echo hello | tr a-z A-Z'),/HELLO/);
    assert.match(await run('ask','echo unrestricted'),/read-only/);
    assert.match(await run('agent','echo unrestricted',{selection:'Hello',selectionStart:0,selectionLines:[1,1]}),/highlighted/);
    prefs.shellAccess = {mode:'off',rules:[]};
    assert.match(await run('auto','pwd'),/access is off/);
  } finally { await h.dispose(); }
});

test('Pi exposes skills and link reading in Ask and always reviews skill creation', async()=>{
  const folder=makeFolder();
  const prev=process.env.ZAPISKI_CONFIG_DIR;
  process.env.ZAPISKI_CONFIG_DIR=fs.mkdtempSync(path.join(os.tmpdir(),'pi-test-skills-'));
  const reviews=[];
  const {h,events,faux}=await host(folder,{reviewEdit:async proposal=>{reviews.push(proposal);return true;}});
  try {
    const send=async(agentMode,name,args)=>{
      faux.setResponses([fauxAssistantMessage([fauxToolCall(name,args)],{stopReason:'toolUse'}),fauxAssistantMessage('Done.')]);
      await h.send('test',{text:'Create a skill',context:ctx({agentMode})});
      return events.filter(e=>e.type==='tool_end').at(-1).output;
    };
    assert.match(await send('ask','read_url',{url:'https://example.org'}),/paste this exact/);
    const args={name:'check-work',description:'Check work',instructions:'List the claims.'};
    assert.match(await send('ask','create_skill',args),/read-only/);
    assert.equal(reviews.length,0);
    assert.match(await send('agent','create_skill',args),/Created/);
    assert.match(await send('auto','create_skill',{...args,name:'check-all'}),/Created/);
    assert.equal(reviews.length,2);
    assert.equal(reviews[0].target,'skill');
    assert.match(await send('ask','list_skills',{}),/check-work/);
    assert.match(await send('ask','mcp_call',{server:'test',tool:'test',argumentsJson:'{}'}),/read-only/);
  } finally {
    await h.dispose();
    if (prev===undefined) delete process.env.ZAPISKI_CONFIG_DIR; else process.env.ZAPISKI_CONFIG_DIR=prev;
  }
});
