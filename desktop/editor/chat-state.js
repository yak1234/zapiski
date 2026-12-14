// Pure state of one agent chat for the editor's agent panel: agent events (src/agent/runtime.mjs) and the panel's own
// actions folded into a list of items. No DOM. chatReducer never mutates: a changed item is a new object, an
// unchanged one keeps its identity (the panel re-renders only items whose object changed). Nothing is shortened.
//
// Items:
//   {kind:'user', id, text, context, mode: 'send'|'steer'|'followUp'}
//   {kind:'assistant', id, text}                          streamed deltas appended
//   {kind:'tool', id: toolId, name, input, output, status: 'running'|'done'|'failed'}
//   {kind:'edit', id: editId, turnId, path, target, patch, added, removed, citeWarning, quoteWarning, undone, undoConflicts, undoError, redoId}
//   {kind:'turn', id: turnId, summary: {files, added, removed, removedLines}, undone, undoConflicts, undoError, redoId}
//   redoId: the undoId an undo returned; undoing it (Redo) puts the change back.
//   {kind:'blocked', id, reason}
//   {kind:'error', id, message}
//
// Panel actions (not from the runtime): {type:'user', text, context, mode}, {type:'settled', result} (the send call
// returned), {type:'stopped'}, {type:'undo_edit_result', editId, result|error}, {type:'undo_turn_result', turnId,
// result|error}, {type:'redo_result', kind: 'edit'|'turn', id, result|error}, {type:'load', messages} (a chat stored by
// zapiski serve).
//
// Running bookkeeping (the runtime sends no "turn started" event, and a send can itself be queued):
//   inFlight  calls (send, steer, follow-up) whose fate is not known yet: +1 on the panel's 'user', -1 when the call
//             turns out queued ('queued' moves it to `queued`), when it steered, when its turn ended (turn_end or a
//             "The turn could not finish" error), or when it settled without a turn (setup error, cancel, rejection);
//   queued    inputs of this chat waiting in the runtime's queue; -1 when one ends (turn_end / failure with no call
//             in flight); 0 on stop (the runtime cancels them);
//   live      a turn's events are arriving (text, tools, edits); false at its end.
//   running = inFlight > 0 || queued > 0 || live.

/** The agent's default model; the same value as DEFAULT_MODEL in src/agent/runtime.mjs (a test checks). */
export const DEFAULT_MODEL = 'deepseek/deepseek-v4.1-flash-1017';

export function createChatState(chatId) {
  return { chatId, items: [], running: false, inFlight: 0, queued: 0, live: false, failures: [], seq: 0 };
}

const failedOutput = (out) => typeof out === 'string' && (out.startsWith('Error:') || out.startsWith('Blocked:'));

function push(s, item) {
  return { ...s, seq: s.seq + 1, items: [...s.items, { id: `i${s.seq + 1}`, ...item }] };
}

function update(s, pred, fn) {
  let hit = false;
  const items = s.items.map((it) => {
    if (!pred(it)) return it;
    hit = true;
    return fn(it);
  });
  return hit ? { ...s, items } : s;
}

function appendText(s, delta) {
  const last = s.items.at(-1);
  if (last && last.kind === 'assistant') {
    return { ...s, items: [...s.items.slice(0, -1), { ...last, text: last.text + delta }] };
  }
  return push(s, { kind: 'assistant', text: delta });
}

function editItem(e) {
  return {
    kind: 'edit', id: e.editId, turnId: e.turnId, path: e.path, target: e.target, patch: e.patch ?? '',
    added: e.added ?? 0, removed: e.removed ?? 0, citeWarning: e.citeWarning ?? null, quoteWarning: e.quoteWarning ?? null,
    undone: false, undoConflicts: null, undoError: null, redoId: null,
  };
}

function turnItem(turnId, summary) {
  return {
    kind: 'turn', id: turnId,
    summary: { files: summary?.files ?? [], added: summary?.added ?? 0, removed: summary?.removed ?? 0, removedLines: summary?.removedLines ?? [] },
    undone: false, undoConflicts: null, undoError: null, redoId: null,
  };
}

const FAILED_TURN = 'The turn could not finish: ';

// A turn ended (turn_end or a failure): it belonged to a call in flight if there is one, else to a queued input.
function endTurn(s, failure = null) {
  if (s.inFlight > 0) {
    // the call of a turn that failed settles later with the same error: remember it so it is not counted twice
    return { ...s, live: false, inFlight: s.inFlight - 1, failures: failure === null ? s.failures : [...s.failures, failure] };
  }
  return { ...s, live: false, queued: Math.max(0, s.queued - 1) };
}

const settleOne = (s) => ({ ...s, inFlight: Math.max(0, s.inFlight - 1) });

function settled(s, r) {
  if (r && r.queued) return s; // 'queued' already moved it
  if (r && r.steered) return settleOne(s);
  if (r && r.turnId && s.items.some((it) => it.kind === 'turn' && it.id === r.turnId)) return s; // turn_end counted it
  if (r && typeof r.error === 'string') {
    const i = s.failures.indexOf(r.error);
    if (i >= 0) return { ...s, failures: [...s.failures.slice(0, i), ...s.failures.slice(i + 1)] };
  }
  return settleOne(s); // ended with no turn: setup error, cancelled, interrupted, or the call rejected
}

const withRunning = (s) => {
  const running = s.inFlight > 0 || s.queued > 0 || s.live;
  return running === s.running ? s : { ...s, running };
};

function undoResult(it, ev) {
  if (ev.error !== undefined) return { ...it, undoError: String(ev.error) };
  if (typeof ev.result?.error === 'string' && ev.result.ok === false) return { ...it, undoError: ev.result.error, undoConflicts: null };
  const conflicts = ev.result?.conflicts ?? [];
  const ok = ev.result?.ok !== false && conflicts.length === 0;
  return { ...it, undone: ok || it.undone, undoConflicts: ok ? null : conflicts, undoError: null, redoId: ok ? (ev.result?.undoId ?? null) : it.redoId };
}

// Redo (undo of the undo): back to not undone, so Undo can be used again.
function redoResult(it, ev) {
  if (ev.error !== undefined) return { ...it, undoError: String(ev.error) };
  if (typeof ev.result?.error === 'string' && ev.result.ok === false) return { ...it, undoError: ev.result.error, undoConflicts: null };
  const conflicts = ev.result?.conflicts ?? [];
  if (ev.result?.ok === false || conflicts.length) return { ...it, undoConflicts: conflicts, undoError: null };
  return { ...it, undone: false, redoId: null, undoConflicts: null, undoError: null };
}

const textOf = (content) => (Array.isArray(content) ? content : [])
  .filter((c) => c && c.type === 'text').map((c) => c.text).join('');

function load(chatId, messages) {
  let s = createChatState(chatId);
  for (const m of messages ?? []) {
    const d = m.data ?? {};
    const msg = Array.isArray(m.model) ? m.model[0] : null;
    if (m.kind === 'zapiski.user') {
      s = push(s, { kind: 'user', text: d.text ?? '', context: d.context ?? null, mode: d.steer ? 'steer' : 'send' });
    } else if (m.kind === 'pi.assistant' && msg) {
      for (const c of msg.content ?? []) {
        if (c.type === 'text' && c.text) s = appendText(s, c.text);
        else if (c.type === 'toolCall') {
          s = { ...s, items: [...s.items, { kind: 'tool', id: c.id, name: c.name, input: c.arguments ?? {}, output: null, status: 'done' }] };
        }
      }
    } else if (m.kind === 'pi.tool-result' && msg) {
      const out = textOf(msg.content);
      s = update(s, (it) => it.kind === 'tool' && it.id === msg.toolCallId,
        (it) => ({ ...it, output: out, status: msg.isError || failedOutput(out) ? 'failed' : 'done' }));
    } else if (m.kind === 'zapiski.edit') {
      s = { ...s, items: [...s.items, editItem(d)] };
    } else if (m.kind === 'zapiski.turn_end') {
      s = { ...s, items: [...s.items, turnItem(d.turnId, d.summary)] };
    }
  }
  return s;
}

/** Folds one event or panel action into the chat. Events of another chat leave it unchanged. */
export function chatReducer(s, ev) {
  if (!ev || typeof ev.type !== 'string') return s;
  if (ev.chatId !== undefined && ev.chatId !== null && ev.chatId !== s.chatId) return s;
  const n = step(s, ev);
  return n === s ? s : withRunning(n);
}

const LIVE = new Set(['text', 'tool_start', 'tool_end', 'edit', 'blocked']);

function step(s0, ev) {
  const s = LIVE.has(ev.type) && !s0.live ? { ...s0, live: true } : s0;
  switch (ev.type) {
    case 'user': {
      const mode = ev.mode ?? 'send';
      const n = push(s, { kind: 'user', text: ev.text ?? '', context: ev.context ?? null, mode });
      return { ...n, inFlight: n.inFlight + 1 };
    }
    case 'text':
      return ev.delta ? appendText(s, ev.delta) : s;
    case 'tool_start':
      return { ...s, items: [...s.items, { kind: 'tool', id: ev.toolId, name: ev.name, input: ev.input ?? {}, output: null, status: 'running' }] };
    case 'tool_end': {
      const status = failedOutput(ev.output) ? 'failed' : 'done';
      const n = update(s, (it) => it.kind === 'tool' && it.id === ev.toolId, (it) => ({ ...it, output: ev.output ?? '', status }));
      if (n !== s) return n;
      return { ...s, items: [...s.items, { kind: 'tool', id: ev.toolId, name: ev.name, input: ev.input ?? {}, output: ev.output ?? '', status }] };
    }
    case 'edit':
      return { ...s, items: [...s.items, editItem(ev)] };
    case 'turn_end':
      return endTurn({ ...s, items: [...s.items, turnItem(ev.turnId, ev.summary)] });
    case 'blocked':
      return push(s, { kind: 'blocked', reason: ev.reason ?? '' });
    case 'error': {
      const message = String(ev.message ?? '');
      const n = push(s, { kind: 'error', message });
      return message.startsWith(FAILED_TURN) ? endTurn(n, message.slice(FAILED_TURN.length)) : n;
    }
    case 'queued':
      return { ...s, queued: s.queued + 1, inFlight: Math.max(0, s.inFlight - 1) };
    case 'settled':
      return settled(s, ev.result);
    case 'stopped':
      return { ...s, queued: 0 };
    case 'undo_edit_result':
      return update(s, (it) => it.kind === 'edit' && it.id === ev.editId, (it) => undoResult(it, ev));
    case 'undo_turn_result': {
      let n = update(s, (it) => it.kind === 'turn' && it.id === ev.turnId, (it) => undoResult(it, ev));
      const t = n.items.find((it) => it.kind === 'turn' && it.id === ev.turnId);
      if (t && t.undone) n = update(n, (it) => it.kind === 'edit' && it.turnId === ev.turnId && !it.undone, (it) => ({ ...it, undone: true, undoConflicts: null }));
      return n;
    }
    case 'redo_result': {
      let n = update(s, (it) => it.kind === ev.kind && it.id === ev.id, (it) => redoResult(it, ev));
      const t = ev.kind === 'turn' ? n.items.find((it) => it.kind === 'turn' && it.id === ev.id) : null;
      if (t && !t.undone) n = update(n, (it) => it.kind === 'edit' && it.turnId === ev.id && it.undone && !it.redoId, (it) => ({ ...it, undone: false }));
      return n;
    }
    case 'load':
      return load(s.chatId, ev.messages);
    default:
      return s;
  }
}

/** turnId of the newest finished turn not yet undone, or null. */
export function lastUndoableTurn(s) {
  for (let i = s.items.length - 1; i >= 0; i--) {
    const it = s.items[i];
    if (it.kind === 'turn' && !it.undone) return it.id;
  }
  return null;
}
