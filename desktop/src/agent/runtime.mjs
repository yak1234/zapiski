// Editor agent runtime on Pi Durable: one Harness per opened folder, one durable conversation per chat.
//
// Journal: Pi Durable's SQLite storage (node:sqlite, present in Electron 45's Node 24) at
// cacheDir('agent', folder)/journal.sqlite. A turn is one user input and the run that answers it. Each turn takes a
// checkpoint before and after; each edit takes one too, and its diff is computed against the previous snapshot of that
// path. Turn bookkeeping (before snapshot, edits, queued follow-ups) lives in a Pi Durable document of the
// conversation, committed together with the input, so a turn interrupted by a quit or crash resumes from the journal.
import { KEY_VARIABLE, openRouterKey, agentAuth } from '../openrouter-key.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels, getSupportedThinkingLevels } from '@earendil-works/pi-ai/models';
import { openrouterProvider } from '@earendil-works/pi-ai/providers/openrouter';
import { ConversationIdle, GenerationTask, Harness, LiveDoc, createRegistry, defineDoc, defineExtension, hook, section } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { applyPatch, createTwoFilesPatch, parsePatch, reversePatch } from 'diff';
import { Checkpoints } from '../checkpoints.mjs';
import { cacheDir } from '../paths.mjs';
import { lockFromContext } from './edit-lock.mjs';
import { shellPolicy, shellPlan } from './shell-policy.mjs';
import { createGuard } from './guard.mjs';
import { pinnedContext } from './tools-citation.mjs';
import { buildModeTools } from './modes.mjs';
import { systemPrompt, userContent } from './prompts.mjs';
import { checkCitationSources } from '../quotes.mjs';
import { checkCiteKeysInFile, checkNewQuotes } from './tools-editor.mjs';

export const DEFAULT_MODEL = 'deepseek/deepseek-v4.1-flash-1017';
export const DEFAULT_CONTEXT_CHARS = 300000;
export { KEY_VARIABLE } from '../openrouter-key.mjs';
/** The guard's check always runs on this model, whatever model the agent uses (user decision). */
export const GUARD_MODEL = DEFAULT_MODEL;
// Provider wording for a request larger than the model's context window.
const OVERFLOW = /context|too long|too many tokens|maximum.*tokens|token limit|exceed/i;

const ctx = BACKGROUND_CONTEXT;
const READ_TOOLS = new Set(['mcp_list', 'read_url', 'list_skills', 'sqlite_query', 'read', 'ls', 'grep', 'bib_keys', 'search', 'get', 'multi_get', 'list_documents',
  'list_collections', 'bibtex_for', 'format_citation', 'corpus_summary', 'corpus_search', 'corpus_get']);
const EDIT_TOOLS = new Set(['edit', 'write', 'insert_quote']);

const NO_LIMIT = { maxBytes: Infinity, maxLines: Infinity }; // tool results are never cut (project rule)

const ChatsDoc = defineDoc({
  kind: 'zapiski.chats', version: 1, scope: 'session',
  initial: () => ({ chats: {} }), checkpointWhen: () => true,
});
const ChatDoc = defineDoc({
  kind: 'zapiski.chat', version: 1, scope: 'conversation', history: 'latest', fork: 'initial',
  initial: () => ({ chatId: null, active: null, turns: {}, followUps: [] }), checkpointWhen: () => true,
});

const clone = (v) => JSON.parse(JSON.stringify(v ?? null));
const textOfContent = (content) => (Array.isArray(content) ? content.filter((c) => c && c.type === 'text').map((c) => c.text).join('') : typeof content === 'string' ? content : '');
const resultText = (r) => textOfContent(r?.content);

/** Lines removed in unified patches (hunk bodies only, so a removed line starting with "--" is still counted). */
export function removedLinesOf(patch) {
  const out = [];
  let inHunk = false;
  for (const line of String(patch ?? '').split('\n')) {
    if (line.startsWith('diff --git ') || line.startsWith('Index: ') || line.startsWith('=====')) { inHunk = false; continue; }
    if (line.startsWith('@@')) { inHunk = true; continue; }
    if (!inHunk) continue;
    if (line.startsWith('-')) out.push(line.slice(1));
  }
  return out;
}

function countPatch(patch) {
  let added = 0;
  let removed = 0;
  for (const p of parsePatch(patch)) for (const h of p.hunks) for (const l of h.lines) {
    if (l.startsWith('+')) added++;
    else if (l.startsWith('-')) removed++;
  }
  return { added, removed };
}

function textPatch(rel, before, after) {
  return createTwoFilesPatch(`a/${rel}`, `b/${rel}`, before, after, '', '', { context: 3 });
}

/** The guard's model call: one completion from the configured model; failures throw (the guard then blocks). */
export function createJudge({ models, provider = 'openrouter', model = DEFAULT_MODEL, setupError = () => null }) {
  return async (prompt) => {
    const err = setupError();
    if (err) throw new Error(err);
    const m = models.getModel(provider, model);
    if (!m) throw new Error(`Model ${model} is not available from provider ${provider}.`);
    const msg = await models.completeSimple(m, { messages: [{ role: 'user', content: prompt, timestamp: Date.now() }] });
    if (msg.stopReason === 'error' || msg.stopReason === 'aborted') throw new Error(`guard model call failed: ${msg.errorMessage ?? msg.stopReason}`);
    return textOfContent(msg.content);
  };
}

/**
 * createAgentHost({folder, mode, model, baseUrl, ui, onEvent}) → AgentHost.
 * ui: {openFile, buffers?: {get,set}, compiler?, getCompileArgs?}. For tests (and other providers): models (a pi-ai
 * Models), provider (default 'openrouter'), judge (guard model call), contextChars, checkpoints (a Checkpoints).
 */
export async function createAgentHost({
  folder, mode = 'editor', model = DEFAULT_MODEL, getPreferences, baseUrl, ui = {}, onEvent = () => {},
  models: givenModels, provider = 'openrouter', judge: givenJudge, contextChars: givenChars, checkpoints: givenCheckpoints,
}) {
  const folderReal = fs.realpathSync.native(folder);
  const models = givenModels ?? (() => { const m = createModels({authContext:agentAuth}); m.setProvider(openrouterProvider()); return m; })();
  const modelInfo = models.getModel(provider, model);
  let contextChars = givenChars ?? (modelInfo?.contextWindow ? modelInfo.contextWindow * 3 : DEFAULT_CONTEXT_CHARS);
  const buffers = ui.buffers ?? { get: () => undefined, set: () => { throw new Error('no editor buffers in this window'); } };
  const checkpoints = givenCheckpoints ?? new Checkpoints(folderReal);
  const emit = (e) => { try { onEvent(e); } catch { /* a UI listener never breaks the turn */ } };

  function setupError() {
    if (getPreferences && !models.getModel(provider, getPreferences().model ?? DEFAULT_MODEL)) {
      return 'Unknown model. Choose an available model in Pi settings.';
    }
    if (provider === 'openrouter' && !openRouterKey()) {
      return `${KEY_VARIABLE} is not set. Open Settings → API keys, save your OpenRouter key and retry this message.`;
    }
    if (!getPreferences && !models.getModel(provider, model)) return `Model ${model} is not available from provider ${provider}. No other model is tried.`;
    return null;
  }

  // The guard's DeepSeek check: always GUARD_MODEL on OpenRouter, independent of the agent's model setting.
  const keyError = () => (openRouterKey() ? null : `${KEY_VARIABLE} is not set. Open Settings → API keys and save your OpenRouter key to run the command guard.`);
  const judgeModels = provider === 'openrouter' && !givenModels ? models : (() => { const m = createModels({authContext:agentAuth}); m.setProvider(openrouterProvider()); return m; })();
  const judge = givenJudge ?? createJudge({ models: judgeModels, provider: 'openrouter', model: GUARD_MODEL, setupError: keyError });
  const guard = createGuard({ folder: folderReal, judge });

  function interaction(chat) {
    if (mode === 'ask') return 'ask';
    const selected = chat.turn?.context?.agentMode;
    if (selected === 'ask' || selected === 'auto') return selected;
    // Older headless callers have no approval surface. The desktop always supplies one.
    if (!selected && !ui.reviewEdit) return 'auto';
    return 'agent';
  }

  async function reviewEdit(chat, { path, before, after, target }) {
    if (interaction(chat) === 'auto') return null;
    if (interaction(chat) === 'ask' || !ui.reviewEdit) return 'Editing is unavailable.';
    if (disposed || chat.stopRequested || !chat.turn) return 'Turn stopped.';
    if (before === after) return 'No change to apply.';
    if (before?.includes('\0') || after.includes('\0') || before?.includes('\ufffd')) return 'Only text files support edit review.';
    const patch = textPatch(path, before ?? '', after);
    const turn = chat.turn;
    const approved = await ui.reviewEdit({ chatId: chat.chatId, path, patch, target, create: before === null, ...countPatch(patch) });
    if (approved !== true || disposed || chat.stopRequested || chat.turn !== turn) {
      return 'Change rejected. Leave the file unchanged and do not retry this proposal.';
    }
    return null;
  }

  const toolDeps = (chat) => ({
    folder: folderReal, guard, buffers, contextChars, baseUrl, ui,
    compiler: ui.compiler ?? { compile: async () => { throw new Error('no compiler attached to this window'); } },
    getCompileArgs: ui.getCompileArgs ?? (() => ({})),
    onEdit: (e, before) => chat.pendingEdits.push({ ...e, before }),
    getPreferences,
    reviewEdit: change => reviewEdit(chat, change),
    async approveAction(target, path, body) {
      const turn = chat.turn;
      if (!turn || disposed || chat.stopRequested || !ui.reviewEdit || interaction(chat)==='ask') return false;
      const patch = textPatch(path,'',body);
      const approved = await ui.reviewEdit({chatId:chat.chatId,target,path,patch,...countPatch(patch)});
      return approved === true && chat.turn===turn && !disposed && !chat.stopRequested;
    },
    getDocument: () => chat.turn?.context?.literatureDocument,
    getCorpus: () => chat.turn?.context?.corpus,
    getLock: () => chat.lock,
    getUserMessage: () => chat.userMessage,
    processes: chat.processes,
    onAuthorSave: (p) => authorSave(chat, p),
  });

  // Declarations for the registry come from one build of the mode's tools; each chat gets its own instances.
  const prototype = buildModeTools(mode, toolDeps({ pendingEdits: [], lock: null, userMessage: '', processes: new Set() }));
  const chats = new Map(); // chatId → chat
  const byConv = new Map(); // conversationId → chat
  let disposed = false;

  const registered = prototype.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters,
    outputLimits: NO_LIMIT,
    async execute(args, api) {
      const chat = await chatForConversation(api.conversationId);
      return runTool(chat, t.name, args ?? {}, api.callId);
    },
  }));

  const extension = defineExtension({
    name: `zapiski-${mode}`,
    tools: registered,
    sections: [section('zapiski', () => systemPrompt({ folder: folderReal, mode }), { tag: false })],
    hooks: [hook(GenerationTask, {
      afterResponse: async (message, api) => {
        const chat = byConv.get(api.conversationId);
        if (!chat) return;
        const live = await api.snapshot(LiveDoc, api.conversationId, ctx);
        const key = `${live?.run?.taskId ?? api.taskId}:${live?.generation?.attempt ?? 0}`;
        flushText(chat, key, textOfContent(message.content));
        chat.doneKeys.add(key);
      },
    })],
  });
  const registry = createRegistry();
  registry.install(extension);

  const journal = path.join(cacheDir('agent', folderReal), 'journal.sqlite');
  const harness = await Harness.open(await openNodeSqliteStorage(journal), {
    models, registry,
    identity: { attribution: { name: 'Zapiski' } },
    settings: {
      toolExecution: 'sequential',
      progress: { partialIntervalMs: 50 },
      afterFailedRun: 'keep',
      // Chat history is never summarised or shortened (project rule): no compaction, in the background or at the
      // threshold. A conversation that outgrows the model fails with an error that names the sizes.
      compaction: { enabled: false, backgroundTokens: 0 },
    },
  }, ctx);

  // ---- chats ------------------------------------------------------------------------------------------------

  function flushText(chat, key, text) {
    const prev = chat.emitted.get(key) ?? '';
    if (text.length > prev.length && text.startsWith(prev)) {
      chat.emitted.set(key, text);
      emit({ type: 'text', chatId: chat.chatId, delta: text.slice(prev.length) });
    }
  }

  async function makeChat(chatId, conv) {
    const state = (await harness.snapshot(ChatDoc, conv.id, ctx)) ?? {};
    const chat = {
      chatId, conv, convId: conv.id, processes: new Set(), pendingEdits: [], passages: [],
      turn: state.active ? clone(state.active) : null,
      lock: null, userMessage: '', emitted: new Map(), doneKeys: new Set(), running: null, watch: null,
    };
    if (chat.turn) {
      chat.lock = lockFromContext(lockContext(chat.turn.context));
      chat.userMessage = chat.turn.userMessage;
    }
    chat.tools = new Map(buildModeTools(mode, toolDeps(chat)).map((t) => [t.name, t]));
    chats.set(chatId, chat);
    byConv.set(conv.id, chat);
    chat.watch = await conv.watch(ctx);
    chat.watch.start(async (call) => {
      if (call.kind !== 'value') return;
      const live = call.value.docs['pi.live'];
      const g = live?.generation;
      if (!g?.message) return;
      const key = `${live?.run?.taskId}:${g.attempt ?? 0}`;
      if (chat.doneKeys.has(key)) return;
      flushText(chat, key, textOfContent(g.message.content));
    });
    return chat;
  }

  async function getChat(chatId) {
    if (chats.has(chatId)) return chats.get(chatId);
    const map = (await harness.snapshot(ChatsDoc, ctx))?.chats ?? {};
    let conv = map[chatId] !== undefined ? await harness.conversation(map[chatId], ctx) : undefined;
    if (!conv) {
      conv = await harness.createConversation({
        ownership: { kind: 'ownerless' },
        agent: { model: { provider, modelId: model }, cwd: folderReal },
        init: async (tx, id) => {
          (await tx.doc(ChatDoc, id)).chatId = chatId;
          (await tx.doc(ChatsDoc)).chats[chatId] = id;
        },
      }, ctx);
    }
    if (chats.has(chatId)) return chats.get(chatId); // another call attached meanwhile
    return makeChat(chatId, conv);
  }

  async function chatForConversation(convId) {
    if (byConv.has(convId)) return byConv.get(convId);
    const state = await harness.snapshot(ChatDoc, convId, ctx);
    if (!state?.chatId) throw new Error(`conversation ${convId} has no chat`);
    return getChat(state.chatId);
  }

  // ---- paths and buffers ------------------------------------------------------------------------------------

  function resolvePath(p) {
    const expanded = p === '~' || p.startsWith('~/') ? path.join(os.homedir(), p.slice(1)) : p;
    const abs = path.resolve(folderReal, expanded);
    const r = path.relative(folderReal, abs);
    const inside = r === '' || (!r.startsWith('..' + path.sep) && r !== '..' && !path.isAbsolute(r));
    return { abs, rel: inside ? r.split(path.sep).join('/') : abs, inside };
  }

  // resolvePath, with the name as the disk spells it (a case-insensitive disk accepts MAIN.TEX for main.tex; the
  // checkpoints know only main.tex). For a path that does not exist yet, its deepest existing folder is resolved.
  function realPath(p) {
    const r = resolvePath(p);
    if (!r.inside) return r;
    let probe = r.abs;
    const tail = [];
    for (;;) {
      try {
        const real = path.join(fs.realpathSync.native(probe), ...tail);
        const rel = path.relative(folderReal, real);
        if (rel === '' || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return r;
        return { abs: real, rel: rel.split(path.sep).join('/'), inside: true };
      } catch {
        if (path.dirname(probe) === probe) return r;
        tail.unshift(path.basename(probe));
        probe = path.dirname(probe);
      }
    }
  }

  // Before an agent tool writes an existing file that .gitignore keeps out of the checkpoints: track it from its
  // current state, so the edit's diff and Undo (per edit and per turn) have a base. The turn's own start snapshot
  // does not hold the file, so it is undone to this snapshot (turn.bases), like an author's save.
  async function trackIgnored(chat, p) {
    const turn = chat.turn;
    if (!turn || buffers.get(resolvePath(p).rel) !== undefined) return;
    const { abs, rel, inside } = realPath(p);
    if (!inside || !fs.existsSync(abs) || !(await checkpoints.isIgnored(rel))) return;
    const snap = await checkpoints.snapshot(`track ${rel} (ignored by .gitignore) before an agent edit (turn ${turn.turnId})`, { force: [rel] });
    turn.prevSnap[rel] = snap;
    turn.bases = { ...(turn.bases ?? {}), [rel]: turn.bases?.[rel] ?? snap };
  }

  function currentOf(p) {
    const { abs, rel } = resolvePath(p);
    const buf = buffers.get(rel);
    if (buf !== undefined) return { text: buf, target: 'buffer' };
    try { return { text: fs.readFileSync(abs, 'utf8'), target: 'disk' }; } catch { return { text: null, target: 'disk' }; }
  }

  function lockContext(c) {
    if (!c) return null;
    const active = c.activeFile ? resolvePath(c.activeFile).rel : undefined;
    return { path: active, selection: c.selection, selectionStart: c.selectionStart, selectionLines: c.selectionLines };
  }

  // ---- tools --------------------------------------------------------------------------------------------------

  async function runTool(chat, name, args, callId) {
    const tool = chat.tools.get(name);
    emit({ type: 'tool_start', chatId: chat.chatId, toolId: callId, name, input: args });
    const before = EDIT_TOOLS.has(name) && typeof args.path === 'string' ? currentOf(args.path) : undefined;
    chat.pendingEdits = [];
    let r;
    try {
      const access = interaction(chat);
      if (chat.lock && name === 'bash') throw Error('Shell commands cannot be limited to a highlighted passage. Use edit instead.');
      let plan = null;
      if (name === 'bash' && access !== 'ask') {
        const policy = shellPolicy(getPreferences?.().shellAccess);
        // A change to settings must never expand an in-progress turn's privileges.
        if (JSON.stringify(policy) !== JSON.stringify(chat.turn?.shellAccess ?? shellPolicy()))
          throw Error('Shell settings changed. Start a new turn to use them.');
        plan = shellPlan(policy, args.command);
      }
      if (!plan && access !== 'auto' && !READ_TOOLS.has(name) && !(access === 'agent' && (EDIT_TOOLS.has(name) || name === 'create_skill' || name === 'mcp_call'))) {
        throw Error(access === 'ask' ? 'Ask is read-only. Answer without changing files.' :
          'Agent review supports text edits only. Do not bypass review. Other actions require Auto mode.');
      }
      if ((EDIT_TOOLS.has(name) || name.startsWith('docx_')) && typeof args.path === 'string') await trackIgnored(chat, args.path);
      if (chat.turn?.context?.corpus && ['search', 'get', 'multi_get', 'list_documents', 'list_collections', 'bibtex_for', 'format_citation', 'insert_quote'].includes(name)) {
        throw Error('A separate corpus is selected. Use corpus_summary, corpus_search or corpus_get. Switch to Literature for library references.');
      }
      r = name === 'bash' ? await tool.execute(callId, args, plan) : await tool.execute(callId, args);
    } catch (e) {
      r = { content: [{ type: 'text', text: `Error: ${e?.message ?? e}` }], details: {} };
    }
    let out = resultText(r);
    // Passages fetched in this turn: what the after-edit quote check accepts.
    if (r?.details?.evidence) chat.passages.push(...r.details.evidence);
    else if (typeof r?.details?.passageText === 'string') chat.passages.push({ text: r.details.passageText });
    if (out.startsWith('Blocked: ')) emit({ type: 'blocked', chatId: chat.chatId, reason: out.slice('Blocked: '.length) });
    const edits = chat.pendingEdits;
    chat.pendingEdits = [];
    for (const e of edits) {
      const rec = await recordEdit(chat, e, e.before ?? before);
      if (rec.citeWarning) out += `\n${rec.citeWarning}`;
      if (rec.quoteWarning) out += `\n${rec.quoteWarning}`;
    }
    emit({ type: 'tool_end', chatId: chat.chatId, toolId: callId, name, input: args, output: out });
    let details = {};
    // Keep evidence in this turn only. The journal already records the tool output.
    try {
      const { evidence, ...rest } = r.details ?? {};
      details = clone(rest) ?? {};
    } catch { details = {}; }
    return { output: [{ type: 'text', text: out }], details };
  }

  // The author's own save of a file during a turn (any save from the window, or a .docx tab with unsaved changes
  // saved before an agent edit): checkpointed now, so that file's agent edits diff and undo from here, not from the
  // turn's start, and Undo turn never reverts the author's save.
  async function authorSave(chat, p) {
    const turn = chat.turn;
    if (!turn) return;
    const { rel, inside } = realPath(p);
    if (!inside) return;
    const snap = await checkpoints.snapshot(`author's save of ${rel} (turn ${turn.turnId})`, { force: [rel] });
    turn.prevSnap[rel] = snap;
    turn.bases = { ...(turn.bases ?? {}), [rel]: snap };
  }

  async function recordEdit(chat, { path: p, target }, before) {
    const turn = chat.turn;
    const { abs, rel, inside } = target === 'disk' ? realPath(p) : resolvePath(p);
    const editId = `e-${crypto.randomUUID()}`;
    const afterText = target === 'buffer' ? buffers.get(rel) : fs.readFileSync(abs, 'utf8');
    let rec;
    let d = null;
    if (target === 'disk' && inside) {
      // Forced: a new file in a .gitignore'd folder is checkpointed too (trackIgnored covers existing ones).
      const snap = await checkpoints.snapshot(`edit ${editId} (turn ${turn.turnId})`, { force: [rel] });
      const from = turn.prevSnap[rel] ?? turn.before;
      d = (await checkpoints.diff(from, snap)).find((x) => x.path === rel) ?? null;
      turn.prevSnap[rel] = snap;
      if (d || !before || before.text === afterText) {
        d = d ?? { added: 0, removed: 0, patch: '' };
        rec = { editId, turnId: turn.turnId, path: rel, target, kind: 'checkpoint', from, to: snap, patch: d.patch, added: d.added, removed: d.removed };
      }
    }
    if (!rec) {
      // Buffers, paths outside the folder, and a disk file the checkpoints did not catch: diff the text itself.
      const beforeText = before?.text ?? '';
      const patch = textPatch(rel, beforeText, afterText);
      rec = { editId, turnId: turn.turnId, path: rel, target, kind: 'text', before: beforeText, after: afterText, existed: before?.text !== null && before?.text !== undefined, patch, ...countPatch(patch) };
    }
    rec.citeWarning = await checkCiteKeysInFile(folderReal, rel, afterText);
    rec.quoteWarning = before ? checkNewQuotes(rel, before.text ?? '', afterText, chat.passages.map(p => p.text)) : null;
    if (before && /\.(tex|md|markdown)$/i.test(rel)) {
      const warning = checkCitationSources(before.text ?? '', afterText, chat.passages);
      if (warning) rec.citeWarning = [rec.citeWarning, warning].filter(Boolean).join('\n');
    }
    turn.edits.push(rec);
    const event = { chatId: chat.chatId, turnId: turn.turnId, editId, path: rel, target, patch: rec.patch, added: rec.added, removed: rec.removed, citeWarning: rec.citeWarning, quoteWarning: rec.quoteWarning };
    await harness.commit(async (tx) => {
      await chat.conv.admit(tx, { type: 'write', entry: { kind: 'zapiski.edit', data: clone(event) } });
      (await tx.doc(ChatDoc, chat.convId)).active = clone(turn);
    }, ctx);
    emit({ type: 'edit', ...event });
    return rec;
  }

  // ---- turns --------------------------------------------------------------------------------------------------
  //
  // One turn runs at a time per host (folder): checkpoints and undo cover the whole folder, so two chats editing at
  // once would corrupt each other's diffs. Inputs that arrive while a turn runs (a follow-up in the same chat, or a
  // send to another chat) are queued durably in their chat's document, ordered by `seq`, and started in order when
  // the running turn has fully finished (chat saved included).

  let active = null; // the chat whose turn is starting, running or finishing; PUMPING while the queue is read
  const PUMPING = { chatId: null };
  const queue = []; // chatIds, one per queued input, in arrival order
  let seq = 0;

  async function enqueue(chat, text, context) {
    const item = { text, context: clone(context ?? {}) ?? {}, seq: Date.now() * 1000 + (seq++ % 1000) };
    await harness.commit(async (tx) => {
      const d = await tx.doc(ChatDoc, chat.convId);
      d.followUps = clone([...(d.followUps ?? []), item]);
    }, ctx);
    queue.push(chat.chatId);
    emit({ type: 'queued', chatId: chat.chatId });
    pump();
    return { queued: true };
  }

  /** Starts a turn now when the host is idle, else queues the input. */
  async function submitTurn(chat, text, context) {
    const err = setupError();
    if (err) {
      emit({ type: 'error', chatId: chat.chatId, message: err });
      return { turnId: null, error: err };
    }
    if (active !== null || disposed) return enqueue(chat, text, context);
    active = chat; // claimed synchronously: anything arriving from here on queues
    return runWhole(chat, () => beginTurn(chat, text, context));
  }

  /** Starts the next queued input once the host is idle. */
  async function pump() {
    if (active !== null || disposed) return;
    active = PUMPING;
    try {
      while (queue.length && !disposed) {
        const chat = await getChat(queue.shift());
        let next = null;
        await harness.commit(async (tx) => {
          const d = await tx.doc(ChatDoc, chat.convId);
          if (d.followUps?.length) {
            next = clone(d.followUps[0]);
            d.followUps = clone(d.followUps.slice(1));
          }
        }, ctx);
        if (!next) continue; // cancelled by stop()
        active = chat;
        runWhole(chat, () => beginTurn(chat, next.text, next.context));
        return;
      }
    } catch (e) {
      emit({ type: 'error', chatId: null, message: `Could not start the next queued input: ${e?.message ?? e}` });
    }
    if (active === PUMPING) active = null;
  }

  /**
   * The whole life of one turn while this chat holds the host: begin (or re-attach), wait, finish. Never rejects:
   * a failure is an `error` event, and the turn is closed in the journal so the chat is usable again.
   */
  function runWhole(chat, begin) {
    chat.stopRequested = false;
    chat.finishing = false;
    const p = (async () => {
      try {
        if (begin) {
          const started = await begin();
          if (started?.cancelled) return started;
        }
        return await awaitAndFinish(chat);
      } catch (e) {
        if (disposed) return { turnId: chat.turn?.turnId ?? null, interrupted: true };
        const message = e?.message ?? String(e);
        emit({ type: 'error', chatId: chat.chatId, message: `The turn could not finish: ${message}` });
        // A run still going would record into a closed turn: abort it first.
        if (chat.turn) {
          try { await abortChat(chat); } catch (e2) { emit({ type: 'error', chatId: chat.chatId, message: `Could not abort the run of the failed turn: ${e2?.message ?? e2}` }); }
        }
        await closeFailedTurn(chat, message);
        return { turnId: null, error: message };
      } finally {
        if (active === chat) active = null;
        if (!disposed) pump();
      }
    })();
    chat.running = p;
    p.finally(() => { if (chat.running === p) chat.running = null; }).catch(() => {});
    return p;
  }

  async function closeFailedTurn(chat, message) {
    const t = chat.turn;
    chat.turn = null;
    chat.lock = null;
    chat.userMessage = '';
    if (!t) return;
    try {
      await harness.commit(async (tx) => {
        const d = await tx.doc(ChatDoc, chat.convId);
        d.turns[t.turnId] = clone({ before: t.before, after: null, edits: t.edits, failed: message, bases: t.bases ?? {} });
        d.active = null;
      }, ctx);
    } catch (e) {
      emit({ type: 'error', chatId: chat.chatId, message: `Could not record the failed turn ${t.turnId}: ${e?.message ?? e}` });
    }
  }

  async function beginTurn(chat, text, context) {
    const turnId = `t-${crypto.randomUUID()}`;
    const c = clone(context ?? {}) ?? {};
    if (ui.reviewEdit && !c.agentMode) c.agentMode = 'agent';
    if (c.activeFile) c.activeFile = resolvePath(c.activeFile).rel;
    if (getPreferences) {
      // Apply only at the turn boundary, including chats restored from the SQLite journal.
      const prefs = getPreferences();
      model = prefs.model ?? DEFAULT_MODEL;
      const info = models.getModel(provider, model);
      if (!info) throw Error('Choose an available model in Pi settings.');
      await chat.conv.configure({
        model: { provider, modelId: model },
        thinkingLevel: prefs.thinkingLevel ?? null,
        instructions: prefs.instructions || null,
      }, ctx);
      const limit = givenChars ?? (info.contextWindow ? info.contextWindow * 3 : DEFAULT_CONTEXT_CHARS);
      if (chat.contextChars !== limit) {
        contextChars = chat.contextChars = limit;
        chat.tools = new Map(buildModeTools(mode, toolDeps(chat)).map(t => [t.name, t]));
      }
    }
    const shellAccess = shellPolicy(getPreferences?.().shellAccess);
    if (c.literatureDocument && !c.corpus && mode === 'editor') {
      c.literatureDocument = await pinnedContext(c.literatureDocument, {folder:folderReal, buffers, baseUrl});
    }
    const turnBefore = await checkpoints.snapshot(`before turn ${turnId}`);
    if (chat.stopRequested) return { turnId: null, cancelled: true };
    const turn = { turnId, shellAccess, before: turnBefore, userMessage: text, context: c, prevSnap: {}, bases: {}, edits: [], submissionId: null };
    const draft = {
      type: 'input', content: userContent(text, c, shellAccess), requestId: turnId,
      entry: { kind: 'zapiski.user', data: { text, context: c, turnId } },
    };
    turn.submissionId = await harness.commit(async (tx) => {
      const id = await chat.conv.admit(tx, draft);
      (await tx.doc(ChatDoc, chat.convId)).active = clone({ ...turn, submissionId: id });
      return id;
    }, ctx);
    chat.turn = turn;
    chat.passages = [];
    chat.lock = lockFromContext(lockContext(c));
    chat.userMessage = text;
    if (chat.stopRequested) await abortChat(chat); // stop() came while the input was being admitted
    return { turnId };
  }

  async function sizesNote(chat) {
    try {
      const view = await chat.conv.context(ctx);
      const chars = JSON.stringify(view.messages).length;
      const win = models.getModel(provider, model)?.contextWindow;
      return ` (conversation: ${chars} characters, about ${Math.ceil(chars / 3)} tokens; ${model} context window: ${win ?? 'unknown'} tokens). History is never summarised or shortened; start a new chat to continue.`;
    } catch (e) {
      return ` (could not measure the conversation: ${e?.message ?? e})`;
    }
  }

  async function awaitAndFinish(chat) {
    const t = chat.turn;
    const sub = await harness.submission(t.submissionId, ctx);
    if (!sub) throw new Error(`submission ${t.submissionId} of turn ${t.turnId} is missing from the journal`);
    const settled = await sub.wait(ctx);
    if (disposed) return { turnId: t.turnId, interrupted: true };
    if (settled.status === 'unanswered' && settled.reason !== 'aborted') {
      const detail = settled.detail === undefined ? '' : `: ${typeof settled.detail === 'string' ? settled.detail : JSON.stringify(settled.detail)}`;
      const overflow = settled.reason === 'model_error' && OVERFLOW.test(detail);
      emit({
        type: 'error', chatId: chat.chatId,
        message: `The model run ended without an answer (${settled.reason})${detail}${overflow ? await sizesNote(chat) : ''}`,
      });
    }
    return finishTurn(chat);
  }

  async function finishTurn(chat) {
    const t = chat.turn;
    const afterId = await checkpoints.snapshot(`after turn ${t.turnId}`);
    // A file the author saved during the turn counts from that save (t.bases), as Undo turn restores it.
    const bases = t.bases ?? {};
    const diffs = (await checkpoints.diff(t.before, afterId)).filter((d) => !(d.path in bases));
    for (const [rel, base] of Object.entries(bases)) diffs.push(...(await checkpoints.diff(base, afterId)).filter((d) => d.path === rel));
    const files = [];
    let added = 0;
    let removed = 0;
    const removedLines = [];
    for (const d of diffs) {
      files.push(d.path);
      added += d.added;
      removed += d.removed;
      removedLines.push(...removedLinesOf(d.patch));
    }
    for (const e of t.edits) {
      if (e.kind !== 'text') continue;
      if (!files.includes(e.path)) files.push(e.path);
      added += e.added;
      removed += e.removed;
      removedLines.push(...removedLinesOf(e.patch));
    }
    const summary = { files, added, removed, removedLines };
    await harness.commit(async (tx) => {
      await chat.conv.admit(tx, { type: 'write', entry: { kind: 'zapiski.turn_end', data: clone({ turnId: t.turnId, summary }) } });
      const d = await tx.doc(ChatDoc, chat.convId);
      d.turns[t.turnId] = clone({ before: t.before, after: afterId, edits: t.edits, bases: t.bases ?? {} });
      d.active = null;
    }, ctx);
    chat.turn = null;
    chat.lock = null;
    chat.userMessage = '';
    chat.finishing = true; // the turn is over; only the chat save remains
    emit({ type: 'turn_end', chatId: chat.chatId, turnId: t.turnId, summary });
    await saveChat(chat); // still holding the host: inputs arriving now queue
    return { turnId: t.turnId, summary };
  }

  async function abortChat(chat) {
    const aborting = chat.conv.abort(ctx);
    killProcesses(chat);
    await aborting;
    killProcesses(chat);
  }

  async function transcript(chat) {
    const out = [];
    let cursor;
    do {
      const page = await chat.conv.entries({ order: 'ascending' }, 500, cursor, ctx);
      for (const e of page.items) {
        const m = { id: e.id, kind: e.kind };
        if (e.model !== undefined) m.model = e.model;
        if (e.data !== undefined) m.data = e.data;
        out.push(m);
      }
      cursor = page.next;
    } while (cursor !== undefined);
    return out;
  }

  async function saveChat(chat) {
    if (!baseUrl) {
      emit({ type: 'error', chatId: chat.chatId, message: 'Chat not saved: no Zapiski server address (baseUrl) for this window.' });
      return;
    }
    try {
      const messages = clone(await transcript(chat));
      const first = messages.find((m) => m.kind === 'zapiski.user');
      const title = first ? String(first.data?.text ?? '').split('\n')[0] : '';
      const res = await fetch(`${baseUrl}/api/editor/chats/${encodeURIComponent(chat.chatId)}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ folder: folderReal, title, messages }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
    } catch (e) {
      emit({ type: 'error', chatId: chat.chatId, message: `Saving the chat to Zapiski failed: ${e?.message ?? e}` });
    }
  }

  function killProcesses(chat) {
    for (const pid of chat.processes) {
      try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ }
    }
  }

  async function findEdit(chat, editId) {
    const state = await harness.snapshot(ChatDoc, chat.convId, ctx);
    const all = [...(state?.active?.edits ?? []), ...Object.values(state?.turns ?? {}).flatMap((t) => t.edits ?? [])];
    return all.find((e) => e.editId === editId);
  }

  // Reverses one text change (an agent's edit of a buffer or of a file outside the checkpoints, or a recorded undo).
  // change: what it wrote ({path, target, was, now}; null text = no file), so the undo can be undone in turn.
  function undoText(e) {
    let target = e.target;
    const cur = () => {
      if (target === 'buffer') {
        const b = buffers.get(e.path);
        if (b !== undefined) return b;
        target = 'disk'; // the buffer was saved or closed since: its text is on disk now
      }
      try { return fs.readFileSync(resolvePath(e.path).abs, 'utf8'); } catch { return null; }
    };
    let current = cur();
    if (current === null && e.after === '') current = ''; // the file was removed (an undone creation): it is empty
    let restored;
    if (current === e.after) restored = e.before;
    else if (current !== null) {
      const res = applyPatch(current, reversePatch(parsePatch(e.patch)[0]));
      restored = res === false ? null : res;
    }
    if (restored === null || restored === undefined) return { ok: false, conflicts: [e.path] };
    const was = target === 'disk' && !fs.existsSync(resolvePath(e.path).abs) ? null : current;
    let now = restored;
    if (target === 'buffer') buffers.set(e.path, restored);
    else if (!e.existed && restored === '') { fs.rmSync(resolvePath(e.path).abs, { force: true }); now = null; }
    else fs.writeFileSync(resolvePath(e.path).abs, restored, 'utf8');
    return { ok: true, conflicts: [], change: { path: e.path, target, was, now } };
  }

  // An undo is itself undoable (Redo): it is recorded under an id with the checkpoints around its folder writes
  // (undo(from, to) reverses them) and the text changes it made.
  async function recordUndo(chat, checkpoint, texts) {
    const undoId = `u-${crypto.randomUUID()}`;
    await harness.commit(async (tx) => {
      const d = await tx.doc(ChatDoc, chat.convId);
      d.undos = clone({ ...(d.undos ?? {}), [undoId]: { checkpoint, texts } });
    }, ctx);
    return undoId;
  }

  // ---- the host -----------------------------------------------------------------------------------------------

  return {
    folder: folderReal,
    mode,
    get model() { return model; },
    get contextChars() { return contextChars; },
    preferences() {
      return {
        provider, guard: GUARD_MODEL, configured: !!openRouterKey(), defaultModel: DEFAULT_MODEL,
        models: models.getModels(provider).map(m => ({
          id: m.id, context: m.contextWindow, levels: getSupportedThinkingLevels(m),
        })).sort((a, b) => a.id.localeCompare(b.id)),
      };
    },
    toolNames: prototype.map((t) => t.name),

    /** True while a turn holds this folder (starting, running or finishing). */
    turnActive() {
      return active !== null && active !== PUMPING;
    },

    /** The author wrote p from the window: during a turn it is checkpointed as the author's save (see authorSave). */
    async noteAuthorWrite(p) {
      const chat = active !== null && active !== PUMPING ? active : null;
      if (chat?.turn) await authorSave(chat, p);
    },

    async send(chatId, { text, context } = {}) {
      return submitTurn(await getChat(chatId), text, context);
    },

    async steer(chatId, text) {
      const chat = await getChat(chatId);
      if (active !== chat || !chat.turn) return submitTurn(chat, text, chat.turn?.context ?? {});
      chat.userMessage = `${chat.userMessage}\n\n${text}`; // the guard counts steers as the author's consent too
      chat.turn.userMessage = chat.userMessage;
      try {
        await harness.commit(async (tx) => {
          await chat.conv.admit(tx, {
            type: 'input', content: text, whenBusy: 'steer', whenIdle: 'reject',
            entry: { kind: 'zapiski.user', data: { text, steer: true, turnId: chat.turn.turnId } },
          });
          (await tx.doc(ChatDoc, chat.convId)).active = clone(chat.turn);
        }, ctx);
        return { steered: true, turnId: chat.turn.turnId };
      } catch (e) {
        if (e instanceof ConversationIdle || e?.name === 'ConversationIdle') return enqueue(chat, text, chat.turn?.context ?? {});
        throw e;
      }
    },

    async followUp(chatId, text, context = {}) {
      return submitTurn(await getChat(chatId), text, context);
    },

    async stop(chatId) {
      const chat = chats.get(chatId);
      if (!chat) return;
      // Queued inputs of this chat are cancelled, including one the queue has taken but not started yet.
      for (let i = queue.length - 1; i >= 0; i--) if (queue[i] === chatId) queue.splice(i, 1);
      await harness.commit(async (tx) => { (await tx.doc(ChatDoc, chat.convId)).followUps = []; }, ctx);
      if (active !== chat || chat.finishing) return; // nothing left to stop while the chat is only being saved
      chat.stopRequested = true;
      ui.cancelReview?.(chatId);
      killProcesses(chat);
      if (chat.turn) await abortChat(chat);
      if (chat.running) await chat.running.catch(() => {});
    },

    async undoEdit(chatId, editId) {
      const chat = await getChat(chatId);
      const e = await findEdit(chat, editId);
      if (!e) throw new Error(`no edit ${editId} in chat ${chatId}`);
      if (e.kind === 'checkpoint') {
        const r = await checkpoints.undo(e.from, e.to, [e.path]);
        const out = { ok: r.ok, conflicts: r.conflicts, missing: r.missing, undoId: await recordUndo(chat, { from: r.undoId, to: r.redoTo }, []) };
        if (!r.missing?.length) return out;
        return { ...out, ok: false, error: `Nothing was undone: ${r.missing.join(', ')} ${r.missing.length === 1 ? 'is' : 'are'} not in this edit's checkpoints and differ${r.missing.length === 1 ? 's' : ''} from the state before the edit.` };
      }
      const u = undoText(e);
      return { ok: u.ok, conflicts: u.conflicts, undoId: u.change ? await recordUndo(chat, null, [u.change]) : null };
    },

    /** Undoes an undo (Redo): the changes it made are reversed; the result's undoId undoes this again. */
    async undoUndo(chatId, undoId) {
      const chat = await getChat(chatId);
      const state = await harness.snapshot(ChatDoc, chat.convId, ctx);
      const rec = state?.undos?.[undoId];
      if (!rec) throw new Error(`no undo ${undoId} in chat ${chatId}`);
      const conflicts = [];
      let checkpoint = null;
      if (rec.checkpoint?.from && rec.checkpoint?.to) {
        const r = await checkpoints.undo(rec.checkpoint.from, rec.checkpoint.to);
        conflicts.push(...r.conflicts);
        checkpoint = { from: r.undoId, to: r.redoTo };
      }
      const texts = [];
      for (const c of [...(rec.texts ?? [])].reverse()) {
        const u = undoText({ path: c.path, target: c.target, before: c.was ?? '', after: c.now ?? '', existed: c.was !== null, patch: textPatch(c.path, c.was ?? '', c.now ?? '') });
        conflicts.push(...u.conflicts);
        if (u.change) texts.push(u.change);
      }
      return { ok: conflicts.length === 0, conflicts, undoId: await recordUndo(chat, checkpoint, texts) };
    },

    async undoTurn(chatId, turnId) {
      const chat = await getChat(chatId);
      const state = await harness.snapshot(ChatDoc, chat.convId, ctx);
      const t = state?.turns?.[turnId];
      if (!t) throw new Error(state?.active?.turnId === turnId ? `turn ${turnId} is still running` : `no turn ${turnId} in chat ${chatId}`);
      if (!t.after) throw new Error(`turn ${turnId} did not finish (${t.failed}); undo its edits one by one`);
      // Files the author saved during the turn are undone to that save (t.bases), the rest to the turn's start.
      const bases = t.bases ?? {};
      const conflicts = [];
      let cpFrom = null; // the checkpoint before this undo's first folder write and after its last: Redo reverses those
      let cpTo = null;
      const run = async (from, paths) => {
        const u = await checkpoints.undo(from, t.after, paths);
        conflicts.push(...u.conflicts);
        cpFrom = cpFrom ?? u.undoId;
        cpTo = u.redoTo;
      };
      if (!Object.keys(bases).length) await run(t.before);
      else {
        const rest = (await checkpoints.diff(t.before, t.after)).map((d) => d.path).filter((p) => !(p in bases));
        if (rest.length) await run(t.before, rest);
        for (const [rel, base] of Object.entries(bases)) await run(base, [rel]);
      }
      const texts = [];
      for (const e of [...(t.edits ?? [])].reverse()) {
        if (e.kind !== 'text') continue;
        const u = undoText(e);
        conflicts.push(...u.conflicts);
        if (u.change) texts.push(u.change);
      }
      const undoId = await recordUndo(chat, cpFrom ? { from: cpFrom, to: cpTo } : null, texts);
      return { ok: conflicts.length === 0, conflicts, undoId };
    },

    async resumePending() {
      const map = (await harness.snapshot(ChatsDoc, ctx))?.chats ?? {};
      const pending = [];
      const items = []; // queued inputs left by a quit, as [seq, chatId]
      for (const [chatId, convId] of Object.entries(map)) {
        const state = await harness.snapshot(ChatDoc, convId, ctx);
        if (chats.get(chatId)?.running) continue;
        if (state?.active?.submissionId !== undefined && state.active.submissionId !== null) pending.push(chatId);
        if (!queue.includes(chatId)) for (const f of state?.followUps ?? []) items.push([f.seq ?? 0, chatId]);
      }
      const queuedIds = [...new Set(items.map(([, id]) => id))].filter((id) => !pending.includes(id));
      if (!pending.length && !items.length) return [];
      const err = setupError();
      if (err) {
        for (const chatId of [...pending, ...queuedIds]) emit({ type: 'error', chatId, message: err });
        return [];
      }
      // One turn per host is the rule, so at most one turn can have been running when the process went away.
      for (const chatId of pending) {
        const chat = await getChat(chatId);
        active = chat;
        runWhole(chat, null);
      }
      harness.resume();
      for (const [, chatId] of items.sort((x, y) => x[0] - y[0])) queue.push(chatId);
      pump();
      return [...pending, ...queuedIds];
    },

    /** Resolves when no chat has a turn running (follow-ups included). */
    async idle() {
      for (;;) {
        await new Promise((r) => setTimeout(r, 0));
        const running = [...chats.values()].map((c) => c.running).filter(Boolean);
        if (!running.length && active === null && !queue.length) return;
        if (!running.length) { await new Promise((r) => setTimeout(r, 10)); continue; }
        await Promise.allSettled(running);
      }
    },

    async dispose() {
      if (disposed) return;
      disposed = true;
      for (const chat of chats.values()) killProcesses(chat);
      for (const chat of chats.values()) await chat.watch?.stop().catch(() => {});
      await harness.close(ctx);
      for (const chat of chats.values()) killProcesses(chat);
    },
  };
}
