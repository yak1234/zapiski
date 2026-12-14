import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { createAgentHost } from '../src/agent/runtime.mjs';
import { MODES } from '../src/agent/modes.mjs';
import { systemPrompt } from '../src/agent/prompts.mjs';

// A local stand-in for `zapiski serve`: records chat PUTs, answers nothing else.
let server;
let baseUrl;
const puts = [];
before(async () => {
  process.env.ZAPISKI_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'zapiski-agent-cache-'));
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      if (req.method === 'PUT' && req.url.startsWith('/api/editor/chats/')) {
        puts.push({ url: req.url, body: JSON.parse(body) });
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true }));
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

async function host(folder, { mode = 'editor', judge, faux: given } = {}) {
  const f = given ?? fauxModels();
  const events = [];
  const h = await createAgentHost({
    folder, mode, model: 'scripted', baseUrl, ui: { openFile: async () => {} },
    onEvent: (e) => events.push(e),
    models: f.models, provider: f.faux.provider.id,
    judge: judge ?? (async () => '{"allow": true, "reason": "fine"}'),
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
  assert.doesNotMatch(edit.citeWarning, /asseraf2019/);
  assert.match(events.find((e) => e.type === 'tool_end').output, /Unknown cite keys .*nobody1900/);
  await h.dispose();
});
