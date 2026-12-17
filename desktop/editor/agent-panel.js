// The agent panel on the right of the editor window: one chat at a time (several per folder, listed from zapiski
// serve), streamed replies as sanitised Markdown with KaTeX, tool cards with live status and folded input/output,
// edit cards with the diff and Undo, a turn summary with Undo turn and the removed lines listed apart, blocked
// notices and errors shown whole. Composer: `/` commands, `@` attaches a file from the tree, Enter sends; while a
// turn runs Enter steers and ⌥Enter queues a follow-up; Stop. State lives in chat-state.js (pure); this file is
// the DOM and the calls to window.zapiskiEditor. Nothing shown here is ever shortened: long text is folded.
import { DEFAULT_MODEL, chatReducer, createChatState, lastUndoableTurn } from './chat-state.js';
import { createPlugins } from './plugins.js';
import { createSkills } from './skills.js';
import { diffWordsWithSpace } from 'diff';
import { renderMarkdown } from './markdown.js';

export const COMMANDS = [
  { value: '/new', label: 'Start a new chat' },
  { value: '/compile', label: 'Compile the document now' },
  { value: '/undo', label: 'Undo the last turn of this chat' },
];

const el = (tag, props = {}, ...children) => {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...children.filter((c) => c !== null && c !== undefined && c !== false));
  return n;
};
const msg = (e) => String((e && e.message) || e);
const lineCount = (s) => (s ? s.split('\n').length : 0);
const newChatId = () => (crypto.randomUUID ? crypto.randomUUID() : `chat-${Date.now()}-${Math.random().toString(36).slice(2)}`);

// Paths named with @ in the text that are files of the folder.
export function mentionedFiles(text, files) {
  const known = new Set(files);
  const out = [];
  for (const [, raw] of text.matchAll(/(?:^|\s)@([^\s@]+)/g)) {
    const p = raw.replace(/[.,;:!?)\]]+$/, '');
    if ((known.has(p) || known.has(raw)) && !out.includes(known.has(p) ? p : raw)) out.push(known.has(p) ? p : raw);
  }
  return out;
}

// What a tool card names in its header: the path, command or query of the call.
function toolLabel(input) {
  if (!input || typeof input !== 'object') return '';
  for (const k of ['path', 'command', 'query', 'file', 'docid', 'collection', 'key']) {
    if (typeof input[k] === 'string' && input[k]) return input[k];
  }
  return '';
}

function diffView(patch) {
  const pre = el('pre', { className: 'diff mono' });
  const lines = String(patch ?? '').split('\n');
  if (lines.at(-1) === '') lines.pop(); // the patch's final line break
  let header = true; // file header lines come only before the first hunk; after it '--- x' is a removed line
  for (const line of lines) {
    if (line.startsWith('@@')) header = false;
    if (header && (line.startsWith('===') || line.startsWith('--- ') || line.startsWith('+++ ') || line.startsWith('Index:'))) continue;
    let cls = 'ctx';
    if (line.startsWith('@@')) cls = 'hunk';
    else if (line.startsWith('+')) cls = 'add';
    else if (line.startsWith('-')) cls = 'del';
    else if (line.startsWith('\\')) cls = 'meta';
    pre.append(el('span', { className: cls, textContent: line }));
  }
  // Keep +/- markers for color-independent reading. Emphasize only the changed
  // words when an entire paragraph has been replaced on one source line.
  for (const old of pre.querySelectorAll('.del')) {
    const next = old.nextElementSibling;
    if (!next?.classList.contains('add') || old.previousElementSibling?.classList.contains('del') ||
        next.nextElementSibling?.classList.contains('add')) continue;
    const changes = diffWordsWithSpace(old.textContent.slice(1), next.textContent.slice(1), { maxEditLength: 400 });
    if (!changes) continue;
    old.textContent = '-';
    next.textContent = '+';
    for (const part of changes) {
      if (!part.added) old.append(part.removed ? el('mark', { textContent: part.value }) : part.value);
      if (!part.removed) next.append(part.added ? el('mark', { textContent: part.value }) : part.value);
    }
  }
  return pre;
}

function installReview(api) {
  const dialog = el('dialog', { id: 'agent-review' });
  dialog.setAttribute('aria-labelledby', 'review-title');
  document.body.append(dialog);
  let pending;
  function finish(approved) {
    if (!pending) return;
    const { resolve } = pending;
    pending = null;
    dialog.close();
    dialog.replaceChildren();
    resolve(approved);
  }
  window.addEventListener('pagehide', () => finish(false));
  dialog.oncancel = e => { e.preventDefault(); finish(false); };
  api.onReviewCancel?.(id => { if (pending?.chatId === id) finish(false); });
  api.onReviewEdit?.(({ chatId, path, create, target, added, removed, patch }) => {
    if (pending) return false;
    const action = {
      skill: ['Review new skill', 'Create skill', 'Shared across projects. Run with /name.'],
      mcp: ['Review MCP request', 'Allow once', 'This sends the displayed arguments to the server. External changes cannot be undone here.'],
    }[target];
    const reject = el('button', { type: 'button', className: 'btn', id: 'review-reject', textContent: 'Reject', onclick: () => finish(false) });
    const accept = el('button', { type: 'button', className: 'btn', id: 'review-accept', textContent: action?.[1] ?? (create ? 'Create file' : 'Accept change'), onclick: () => finish(true) });
    const diff = diffView(patch);
    diff.tabIndex = 0;
    dialog.replaceChildren(
      el('div', { className: 'review-head' },
        el('h2', { id: 'review-title', textContent: action?.[0] ?? (create ? 'Review new file' : 'Review proposed change') }),
        el('span', { className: 'grow' }), ...counts(added, removed)),
      el('div', { className: 'review-path mono', textContent: path }),
      diff,
      el('div', { className: 'review-actions' },
        el('small', { className: 'grow', textContent: action?.[2] ?? (target === 'buffer' ? 'Applies to your open draft. Esc rejects.' : 'Accepting writes to disk. Esc rejects.') }),
        reject, accept));
    dialog.showModal();
    diff.focus();
    return new Promise(resolve => { pending = { chatId, resolve }; });
  });
}

function counts(added, removed) {
  return [el('span', { className: 'count-add', textContent: `+${added}` }), el('span', { className: 'count-del', textContent: `−${removed}` })];
}

function undoStatus(it) {
  if (it.undoError) return el('div', { className: 'undo-error' }, el('strong', { textContent: 'Undo failed: ' }), el('pre', { textContent: it.undoError }));
  if (it.undoConflicts && it.undoConflicts.length) {
    return el('div', { className: 'undo-conflicts' },
      el('strong', { textContent: 'Not undone: these files changed since and the change could not be reversed cleanly:' }),
      el('ul', {}, ...it.undoConflicts.map((p) => el('li', { className: 'mono', textContent: p }))));
  }
  if (it.undone) return el('div', { className: 'undone-note', textContent: 'Undone.' });
  return null;
}

/**
 * createAgentPanel({container, api, getContext, getFiles, onCompile, onOpenFile, notice, showError}) → panel.
 * getContext() → {activeFile, mainFile, cursor, selection, selectionLines, lastCompile} of the editor now;
 * getFiles() → file paths of the folder (for @). onCompile() runs /compile; onOpenFile(path) shows a file.
 */
export function createAgentPanel({ container, api, openSettings, getContext, clearSelection, runVale, getFiles, onCompile, onOpenFile, notice, showError }) {
  const states = new Map();
  let chatId = newChatId();
  states.set(chatId, createChatState(chatId));
  let model = DEFAULT_MODEL;
  const rendered = new Map(); // item id → {item, node} of the shown chat
  let menu = { kind: null, items: [], index: 0 };

  container.replaceChildren();
  container.removeAttribute('data-empty');
  const modelBtn = el('button', { type: 'button', className: 'agent-model mono', id: 'agent-model', title: 'Model of the agent (click to change)', textContent: model });
  installReview(api);
  const modes = new Map();
  const mode = el('select', { id: 'agent-mode', title: 'Choose how the agent can work' },
    new Option('Ask', 'ask'), new Option('Agent', 'agent'), new Option('Auto', 'auto'));
  mode.setAttribute('aria-label', 'Agent mode');
  const modeHint = el('div', { className: 'agent-mode-hint' });
  let shellMode = 'default', selectedContext = null;
  function paintMode() {
    mode.value = modes.get(chatId) || 'agent';
    modeHint.textContent = {
      ask: 'Read-only · Ask about your draft or sources.',
      agent: 'Review each text change before it applies.',
      auto: 'Direct edits and commands · No approval prompt.',
    }[mode.value];
    modeHint.dataset.mode = mode.value;
    if (mode.value !== 'ask' && (shellMode !== 'default' || selectedContext)) {
      const shell = selectedContext ? 'Selection only · Shell off' : {
        full:'Full shell access (*)', list:'Listed commands only', off:'Shell off',
      }[shellMode];
      modeHint.textContent = (mode.value === 'agent' ? 'Review edits · ' : 'Direct edits · ') + shell;
      if (shellMode === 'full' && !selectedContext) modeHint.dataset.mode = 'auto';
    }
  }
  mode.onchange = () => { modes.set(chatId, mode.value); paintMode(); };
  paintMode();
  const head = el('div', { className: 'agent-head' },
    el('span', { className: 'agent-title', textContent: 'Assistant' }),
    el('span', { className: 'grow' }),
    el('button', { type: 'button', className: 'btn small ghost', id: 'agent-sessions', textContent: 'Chats', title: 'Chats of this folder' }),
    el('button', { type: 'button', className: 'btn small ghost', id: 'agent-new', textContent: 'New', title: 'New chat (/new)' }));
  const sessionList = el('div', { className: 'agent-sessions', id: 'agent-session-list', hidden: true });
  const log = el('div', { className: 'agent-log', id: 'agent-log' });
  const empty = el('div', { className: 'agent-empty', textContent: 'Use Ask for questions or Agent to review proposed edits. Type @ to choose a project file or a library source. Click the model name to change it.' });
  const working = el('div', { className: 'agent-working', textContent: 'Working…', hidden: true });
  const menuBox = el('div', { className: 'agent-menu', id: 'agent-menu', hidden: true, role: 'listbox' });
  const input = el('textarea', { id: 'agent-input', className: 'agent-input', rows: 3, placeholder: 'Message the agent' });
  const skills = api.listSkills ? createSkills({api, input, head, runVale, showError, closeMenu}) : null;
  if (api.plugins) createPlugins({api,head,input,showError,skills});
  const stopBtn = el('button', { type: 'button', className: 'btn small', id: 'agent-stop', textContent: 'Stop', hidden: true });
  const sendBtn = el('button', { type: 'button', className: 'btn small dark', id: 'agent-send', textContent: 'Send' });
  const hint = el('span', { className: 'agent-hint' });
  const composer = el('div', { className: 'agent-composer' }, menuBox, input, el('div', { className: 'composer-row' }, hint, el('span', { className: 'grow' }), stopBtn, sendBtn));
  const label = el('span', { className: 'selection-label' });
  const snippet = el('span', { className: 'selection-snippet', dir: 'auto' });
  const expand = el('button', { type: 'button', className: 'selection-expand', title: 'Show or collapse the full selection' }, label, snippet);
  const clear = el('button', { type: 'button', className: 'selection-clear', title: 'Clear selection', textContent: '×' });
  clear.setAttribute('aria-label', 'Clear selection');
  const selection = el('div', { id: 'agent-selection', hidden: true }, expand, clear);
  composer.insertBefore(selection, input);
  expand.setAttribute('aria-expanded', 'false');
  expand.onclick = () => expand.setAttribute('aria-expanded', String(expand.getAttribute('aria-expanded') !== 'true'));
  clear.onclick = () => { clearSelection(); input.focus(); };
  function refreshSelection() {
    const c = getContext(true);
    const pdf = c.pdfSelection;
    const text = pdf?.text || c.selection;
    const wasPdf = selectedContext?.pdfSelection;
    selectedContext = text ? c : null;
    if (pdf || wasPdf || shellMode !== 'default') {
      paintMode();
      if (pdf) {
        mode.value = 'ask';
        modeHint.textContent = 'PDF excerpt · Select LaTeX to request an edit.';
      }
      mode.disabled = !!pdf || state().running;
    }
    if (state()?.running) hint.textContent = text ? 'Enter queues the selected text for the next turn' : 'Enter steers this turn · ⌥Enter queues a follow-up';
    selection.hidden = !text;
    if (!text) {
      expand.setAttribute('aria-expanded', 'false');
      snippet.textContent = '';
      return;
    }
    const [from, to] = c.selectionLines || [];
    const location = pdf ? 'PDF p. ' + pdf.pages : c.activeFile + (from === to ? ' · L' + from : ' · L' + from + '–' + to);
    const words = text.trim().split(/\s+/u).filter(Boolean).length;
    const count = words ? words.toLocaleString() + (words === 1 ? ' word' : ' words') : 'Whitespace';
    const kind = pdf ? 'Ask only' : c.multiple ? 'Primary selection' : 'Selected';
    label.textContent = kind + ' · ' + location + ' · ' + count;
    snippet.textContent = text;
    expand.title = label.textContent + ' · Click to expand';
  }
  const source = el('select', { id: 'agent-source', title: 'Research source for the next message' },
    el('option', { value: '', textContent: 'Literature' }));
  const picker = el('select', { id: 'agent-document', title: 'Limit literature searches and quotations to one document' });
  const documentRow = el('label', { className: 'agent-source' }, 'Document', picker);
  const pins = new Map();
  let documents = [];
  const selectedDocument = () => documents.find(d => d.docid === pins.get(chatId));
  function displayPin() {
    const id = pins.get(chatId);
    documentRow.hidden = !!source.value;
    picker.replaceChildren(el('option', { value: '', textContent: 'All literature' }),
      ...documents.map(d => el('option', { value: d.docid, textContent: d.label + ' · ' + (d.citekey || d.docid) })));
    if (id && !selectedDocument()) picker.append(el('option', { value: id, textContent: 'Unavailable — choose a document', disabled: true }));
    picker.value = id || '';
    picker.title = selectedDocument()?.label || 'Limit literature searches and quotations to one document';
  }
  picker.onchange = () => {
    if (picker.value) pins.set(chatId, picker.value);
    else pins.delete(chatId);
    displayPin();
    closeMenu();
  };
  source.onchange = () => { displayPin(); closeMenu(); };
  async function refreshDocuments() {
    try {
      documents = await api.literatureDocuments();
      displayPin();
      if (document.activeElement === input && input.value.includes('@')) updateMenu();
    } catch (e) { showError('Could not load literature documents', e); }
  }
  if (api.literatureDocuments) {
    composer.prepend(documentRow);
    displayPin();
    refreshDocuments();
    window.addEventListener('focus', refreshDocuments);
  }
  let corpora = [];
  async function refreshSources() {
    try {
      const rows = await api.corpora();
      const selected = source.value;
      corpora = rows;
      source.replaceChildren(source.firstElementChild, ...rows.map(r => el('option', { value: r.key, textContent: r.name })));
      if (selected && !rows.some(r => r.key === selected)) {
        source.append(el('option', { value: selected, textContent: 'Disconnected — choose a source', disabled: true }));
      }
      source.value = selected;
    } catch (e) { showError('Could not load connected corpora', e); }
  }
  if (api.corpora) {
    composer.prepend(el('label', { className: 'agent-source' }, 'Research in', source));
    refreshSources();
    window.addEventListener('focus', refreshSources);
  }
  composer.prepend(el('div', { className: 'agent-controls' }, mode, modelBtn), modeHint);
  container.append(head, sessionList, log, composer);

  const state = () => states.get(chatId);

  // Redo on an undone card: undoes the undo (its undoId), so the change is back and Undo works again.
  function redoButton(it) {
    if (!it.undone || !it.redoId) return null;
    return el('button', { type: 'button', className: 'btn small redo', textContent: 'Redo', title: 'Undo the undo: put the change back', onclick: () => redo(it) });
  }

  // ---- rendering ----------------------------------------------------------------------------------------------

  function copyButton(label, text) {
    const button = el('button', { type:'button', className:'chat-copy', textContent:label });
    button.onclick = async () => {
      try {
        await navigator.clipboard.writeText(text);
        button.textContent = 'Copied';
        window.setTimeout(() => { button.textContent = label; }, 1400);
      } catch (err) { showError('Could not copy text', err); }
    };
    return button;
  }

  function renderItem(it) {
    switch (it.kind) {
      case 'user': {
        const n = el('div', { className: `chat-item user ${it.mode}` });
        if (it.context?.agentMode) n.append(el('span', { className: 'tag', textContent: it.context.agentMode }));
        if (it.mode === 'steer') n.append(el('span', { className: 'tag', textContent: 'steer' }));
        if (it.mode === 'followUp') n.append(el('span', { className: 'tag', textContent: 'follow-up' }));
        n.append(el('div', { className: 'user-text', textContent: it.text }));
        const c = it.context;
        if (c && (c.literatureDocument || c.activeFile || c.selection || (c.files && c.files.length))) {
          const chips = el('div', { className: 'chips' });
          if (c.literatureDocument) chips.append(el('span', { className: 'chip', textContent: '@' + c.literatureDocument.label }));
          if (c.activeFile) chips.append(el('span', { className: 'chip mono', textContent: c.activeFile }));
          if (c.pdfSelection) chips.append(el('span', { className: 'chip', textContent: 'PDF p. ' + c.pdfSelection.pages }));
          if (c.selection) chips.append(el('span', { className: 'chip', textContent: c.selectionLines ? `selection, lines ${c.selectionLines[0]}–${c.selectionLines[1]}` : 'selection' }));
          for (const f of c.files ?? []) chips.append(el('span', { className: 'chip mono', textContent: `@${f}` }));
          n.append(chips);
        }
        n.append(copyButton('Copy message', it.text));
        return n;
      }
      case 'assistant': {
        const body = el('div', { className: 'md' });
        body.append(renderMarkdown(it.text));
        for (const pre of body.querySelectorAll('pre')) {
          pre.before(copyButton('Copy code', pre.textContent));
        }
        const reply = copyButton('Copy reply', it.text);
        reply.title = 'Copy the original reply with Markdown and LaTeX';
        return el('div', { className: 'chat-item assistant' }, body, reply);
      }
      case 'tool': {
        const n = el('div', { className: `chat-item tool ${it.status}` });
        const icon = it.status === 'running' ? '…' : it.status === 'failed' ? '✕' : '✓';
        n.append(el('div', { className: 'card-head' },
          el('span', { className: 'status-icon', textContent: icon }),
          el('span', { className: 'tool-name', textContent: it.name }),
          el('span', { className: 'tool-label mono', textContent: toolLabel(it.input) })));
        const inputText = JSON.stringify(it.input ?? {}, null, 2);
        n.append(el('details', { className: 'tool-input' }, el('summary', { textContent: 'Input' }), el('pre', { className: 'mono', textContent: inputText })));
        if (it.output !== null && it.output !== undefined) {
          const out = el('details', { className: 'tool-output', open: it.status === 'failed' },
            el('summary', { textContent: `Output (${lineCount(it.output)} line${lineCount(it.output) === 1 ? '' : 's'}, ${it.output.length} characters)` }),
            el('pre', { className: 'mono', textContent: it.output }));
          out.append(copyButton('Copy output', it.output));
          n.append(out);
        }
        return n;
      }
      case 'edit': {
        const n = el('div', { className: 'chat-item edit' + (it.undone ? ' undone' : '') });
        const pathBtn = el('button', { type: 'button', className: 'link mono path', textContent: it.path, title: `Open ${it.path}`, onclick: () => onOpenFile(it.path) });
        const undo = el('button', { type: 'button', className: 'btn small undo', textContent: it.undone ? 'Undone' : 'Undo', disabled: it.undone, onclick: () => undoEdit(it.id) });
        n.append(el('div', { className: 'card-head' },
          el('span', { className: 'edit-label', textContent: 'Edited' }), pathBtn, ...counts(it.added, it.removed),
          it.target === 'buffer' ? el('span', { className: 'target', textContent: 'unsaved text' }) : null,
          el('span', { className: 'grow' }), undo, redoButton(it)));
        if (it.citeWarning) n.append(el('pre', { className: 'cite-warning', textContent: it.citeWarning }));
        if (it.quoteWarning) n.append(el('pre', { className: 'cite-warning quote-warning', textContent: it.quoteWarning }));
        n.append(el('details', { className: 'diff-box', open: true }, el('summary', { textContent: 'Diff' }), diffView(it.patch)));
        n.append(undoStatus(it) ?? '');
        return n;
      }
      case 'turn': {
        const s = it.summary;
        const n = el('div', { className: 'chat-item turn' + (it.undone ? ' undone' : '') });
        const undo = el('button', { type: 'button', className: 'btn small undo', textContent: it.undone ? 'Turn undone' : 'Undo turn', disabled: it.undone, onclick: () => undoTurn(it.id) });
        n.append(el('div', { className: 'card-head' },
          el('span', { textContent: s.files.length ? `Turn finished: ${s.files.length} file${s.files.length === 1 ? '' : 's'} changed` : 'Turn finished: no files changed' }),
          ...(s.files.length ? counts(s.added, s.removed) : []),
          el('span', { className: 'grow' }), s.files.length ? undo : null, redoButton(it)));
        if (s.files.length) {
          n.append(el('ul', { className: 'files' }, ...s.files.map((p) => el('li', {}, el('button', { type: 'button', className: 'link mono', textContent: p, onclick: () => onOpenFile(p) })))));
        }
        if (s.removedLines.length) {
          n.append(el('details', { className: 'removed', open: true },
            el('summary', { textContent: `Removed in this turn (${s.removedLines.length} line${s.removedLines.length === 1 ? '' : 's'})` }),
            el('ul', { className: 'removed-lines mono' }, ...s.removedLines.map((l) => el('li', { textContent: l })))));
        }
        n.append(undoStatus(it) ?? '');
        return n;
      }
      case 'blocked':
        return el('div', { className: 'chat-item blocked' }, el('strong', { textContent: 'Blocked: ' }), el('span', { className: 'reason', textContent: it.reason }));
      case 'error':
        return el('div', { className: 'chat-item error' }, el('strong', { textContent: 'Error' }), el('pre', { textContent: it.message }));
      default:
        return el('div', { className: 'chat-item', textContent: JSON.stringify(it) });
    }
  }

  // Streaming deltas replace Markdown nodes. Defer replacing a selected card
  // until the user finishes copying, while the reducer keeps recording deltas.
  let deferred = false;
  document.addEventListener('selectionchange', () => {
    if (deferred) render();
  });
  function render() {
    const selection = window.getSelection();
    const range = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : null;
    const selecting = range?.intersectsNode(log);
    deferred = false;
    const s = state();
    container.dataset.chatId = chatId;
    const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
    const keep = new Set(s.items.map((it) => it.id));
    for (const [id, r] of rendered) if (!keep.has(id)) { r.node.remove(); rendered.delete(id); }
    let prev = null;
    for (const it of s.items) {
      let r = rendered.get(it.id);
      if (r && r.item !== it && selecting && range.intersectsNode(r.node)) {
        deferred = true;
      } else if (!r || r.item !== it) {
        const node = renderItem(it);
        node.dataset.id = it.id;
        if (r) {
          // keep the reader's folds when a card is redrawn
          const was = [...r.node.querySelectorAll('details')].map((d) => d.open);
          [...node.querySelectorAll('details')].forEach((d, i) => { if (i < was.length) d.open = was[i]; });
          r.node.replaceWith(node);
        }
        r = { item: it, node };
        rendered.set(it.id, r);
      }
      const want = prev ? prev.nextSibling : log.firstChild;
      if (want !== r.node) log.insertBefore(r.node, want);
      prev = r.node;
    }
    if (!s.items.length) log.append(empty); else empty.remove();
    log.append(working);
    mode.disabled = !!selectedContext?.pdfSelection || s.running;
    source.disabled = picker.disabled = s.running;
    working.hidden = !s.running;
    stopBtn.hidden = !s.running;
    hint.textContent = s.running
      ? `Enter steers this turn · ⌥Enter queues a follow-up${s.queued ? ` (${s.queued} queued)` : ''}`
      : 'Enter sends · ⇧Enter new line · / commands · @ file or source';
    if (s.running && selectedContext) hint.textContent = 'Enter queues the selected text for the next turn';
    if (nearBottom && !selecting) log.scrollTop = log.scrollHeight;
  }

  function apply(id, ev) {
    if (!states.has(id)) states.set(id, createChatState(id));
    states.set(id, chatReducer(states.get(id), ev));
    if (id === chatId) render();
  }

  function onEvent(ev) {
    if (!ev || typeof ev !== 'object') return;
    if (ev.type === 'tool_end' && ev.name === 'create_skill') skills?.refresh();
    apply(ev.chatId ?? chatId, ev);
  }

  function show(id) {
    chatId = id;
    paintMode();
    refreshSelection();
    closeMenu();
    displayPin();
    for (const r of rendered.values()) r.node.remove();
    rendered.clear();
    render();
  }

  // ---- actions ------------------------------------------------------------------------------------------------

  function newChat() {
    const id = newChatId();
    states.set(id, createChatState(id));
    show(id);
    input.focus();
  }

  async function undoEdit(editId) {
    const id = chatId;
    try {
      apply(id, { type: 'undo_edit_result', editId, result: await api.agentUndoEdit(id, editId) });
    } catch (e) {
      apply(id, { type: 'undo_edit_result', editId, error: msg(e) });
    }
  }

  async function undoTurn(turnId) {
    const id = chatId;
    try {
      apply(id, { type: 'undo_turn_result', turnId, result: await api.agentUndoTurn(id, turnId) });
    } catch (e) {
      apply(id, { type: 'undo_turn_result', turnId, error: msg(e) });
    }
  }

  async function redo(it) {
    const id = chatId;
    try {
      apply(id, { type: 'redo_result', kind: it.kind, id: it.id, result: await api.agentUndoUndo(id, it.redoId) });
    } catch (e) {
      apply(id, { type: 'redo_result', kind: it.kind, id: it.id, error: msg(e) });
    }
  }

  function contextFor(text) {
    let c = {};
    try { c = getContext() ?? {}; } catch (e) { showError('Could not read the editor state for the agent', e); return null; }
    const out = { agentMode: mode.value };
    for (const [k, v] of Object.entries(c)) if (v !== null && v !== undefined && v !== '') out[k] = v;
    if (c.pdfSelection) out.agentMode = 'ask';
    if (api.corpora) {
      out.researchSource = source.value || 'literature';
      if (source.value) out.corpus = corpora.find(row => row.key === source.value);
    }
    if (!source.value && selectedDocument()) out.literatureDocument = selectedDocument();
    const files = mentionedFiles(text, getFiles());
    if (files.length) out.files = files;
    return out;
  }

  async function submit({ followUp = false } = {}) {
    const text = input.value;
    if (!text.trim()) return;
    const command = text.trim().split(/\s+/)[0];
    const skill = skills?.commands().find(item => item.value === command);
    if (skill && ['/skills','/vale'].includes(command)) {
      input.value = '';
      closeMenu();
      skills.invoke(command);
      return;
    }
    if (skills && command.startsWith('/') && !skill && !COMMANDS.some(c => c.value === command)) {
      showError('Unknown skill', 'Type / to choose a command.');
      return;
    }
    if (!source.value && pins.has(chatId) && !selectedDocument()) {
      showError('Source unavailable', 'Select another document or choose All literature.');
      return;
    }
    if (source.value && !corpora.some(row => row.key === source.value)) {
      showError('Corpus disconnected', 'Choose another research source.');
      return;
    }
    const id = chatId;
    const s = state();
    // Steering keeps the existing turn's edit lock. A fresh selection needs a
    // separate turn with its own source range.
    if (s.running && (selectedContext || skill)) followUp = true;
    const context = !s.running || followUp ? contextFor(text) : null;
    if ((!s.running || followUp) && !context) return;
    if (skill) context.skillName = command.slice(1);
    input.value = '';
    closeMenu();
    if (!s.running) {
      apply(id, { type: 'user', text, context, mode: 'send' });
      try {
        const r = await api.agentSend(id, { text, context });
        // A setup error happens before Pi accepts the message.
        if (r?.turnId === null && r.error && chatId === id && !input.value) input.value = text;
        apply(id, { type: 'settled', result: r });
      } catch (e) {
        apply(id, { type: 'error', chatId: id, message: msg(e) });
        apply(id, { type: 'settled', result: null });
      }
    } else if (followUp) {
      apply(id, { type: 'user', text, context, mode: 'followUp' });
      try {
        apply(id, { type: 'settled', result: await api.agentFollowUp(id, text, context) });
      } catch (e) {
        apply(id, { type: 'error', chatId: id, message: msg(e) });
        apply(id, { type: 'settled', result: null });
      }
    } else {
      apply(id, { type: 'user', text, context: null, mode: 'steer' });
      try {
        apply(id, { type: 'settled', result: await api.agentSteer(id, text) });
      } catch (e) {
        apply(id, { type: 'error', chatId: id, message: msg(e) });
        apply(id, { type: 'settled', result: null });
      }
    }
  }

  async function stop() {
    const id = chatId;
    apply(id, { type: 'stopped' });
    try { await api.agentStop(id); } catch (e) { apply(id, { type: 'error', chatId: id, message: `Stop failed: ${msg(e)}` }); }
  }

  function runCommand(cmd) {
    input.value = '';
    closeMenu();
    if (skills?.commands().some(item => item.value === cmd)) return skills.invoke(cmd);
    if (cmd === '/new') newChat();
    else if (cmd === '/compile') {
      try { onCompile(); } catch (e) { showError('Compile failed', e); }
    } else if (cmd === '/undo') {
      const t = lastUndoableTurn(state());
      if (t) undoTurn(t);
      else notice({ title: 'Nothing to undo', body: 'This chat has no finished turn that is not undone yet.' });
    }
  }

  // ---- / and @ menu -------------------------------------------------------------------------------------------

  function closeMenu() {
    menu = { kind: null, items: [], index: 0 };
    menuBox.hidden = true;
    menuBox.replaceChildren();
  }

  function renderMenu() {
    menuBox.replaceChildren(...menu.items.map((m, i) => {
      const row = el('div', { className: 'menu-item' + (i === menu.index ? ' on' : ''), role: 'option' },
        el('span', { className: 'mono', textContent: m.value }), m.label ? el('span', { className: 'menu-label', textContent: m.label }) : null);
      if (m.skill) {
        row.classList.add('skill-option');
        row.title = m.label;
      }
      if (m.doc) {
        row.classList.add('library-option');
        row.title = m.doc.label;
      }
      row.dataset.value = m.value;
      row.addEventListener('mousedown', (e) => { e.preventDefault(); menu.index = i; pick(); });
      return row;
    }));
    menuBox.hidden = menu.items.length === 0;
    menuBox.querySelector('.on')?.scrollIntoView({ block: 'nearest' });
  }

  function updateMenu() {
    const v = input.value;
    const cur = input.selectionStart ?? v.length;
    if (/^\/\S*$/.test(v)) {
      const items = [...COMMANDS, ...(skills?.commands() || [])].filter((c) => c.value.startsWith(v));
      menu = { kind: 'command', items, index: 0 };
      renderMenu();
      return;
    }
    const m = /(?:^|\s)@([^\s@]*)$/.exec(v.slice(0, cur));
    if (m) {
      const q = m[1].toLowerCase();
      const items = getFiles().filter((p) => p.toLowerCase().includes(q)).map((p) => ({ value: p }));
      if (!source.value && !picker.disabled) {
        const matches = documents.filter(d => [d.label, d.citekey, d.docid].some(x => x?.toLowerCase().includes(q)));
        const options = matches.map(doc => ({ doc, value: doc.label, label: 'Literature · ' + (doc.citekey || doc.docid) }));
        items.splice(q ? 0 : Math.min(3, items.length), 0, ...options);
      }
      menu = { kind: 'file', items, index: 0, start: cur - m[1].length - 1, end: cur };
      renderMenu();
      return;
    }
    closeMenu();
  }

  function pick() {
    const m = menu.items[menu.index];
    if (!m) return;
    if (menu.kind === 'command') { runCommand(m.value); return; }
    const v = input.value;
    if (m.doc) {
      pins.set(chatId, m.doc.docid);
      displayPin();
    }
    const inserted = m.doc ? '' : `@${m.value} `;
    input.value = v.slice(0, menu.start) + inserted + v.slice(menu.end);
    const pos = menu.start + inserted.length;
    input.selectionStart = input.selectionEnd = pos;
    closeMenu();
    input.focus();
  }

  input.addEventListener('input', updateMenu);
  input.addEventListener('blur', () => setTimeout(closeMenu, 150));
  input.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (menu.items.length) {
      if (e.key === 'ArrowDown') { e.preventDefault(); menu.index = (menu.index + 1) % menu.items.length; renderMenu(); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); menu.index = (menu.index - 1 + menu.items.length) % menu.items.length; renderMenu(); return; }
      if (e.key === 'Escape') { e.preventDefault(); closeMenu(); return; }
      if ((e.key === 'Enter' && !e.shiftKey && !e.altKey) || e.key === 'Tab') { e.preventDefault(); pick(); return; }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submit({ followUp: e.altKey });
    }
  });
  sendBtn.addEventListener('click', () => submit());
  stopBtn.addEventListener('click', stop);
  head.querySelector('#agent-new').addEventListener('click', newChat);

  // ---- sessions -----------------------------------------------------------------------------------------------

  async function openChat(id) {
    sessionList.hidden = true;
    const live = states.get(id);
    if (live && (live.running || live.items.length)) { show(id); return; }
    try {
      const stored = await api.loadChat(id);
      states.set(id, chatReducer(createChatState(id), { type: 'load', messages: stored?.messages ?? [] }));
      show(id);
    } catch (e) {
      showError(`Could not load the chat ${id}`, e);
    }
  }

  async function toggleSessions() {
    if (!sessionList.hidden) { sessionList.hidden = true; return; }
    sessionList.hidden = false;
    sessionList.replaceChildren(el('div', { className: 'session-note', textContent: 'Loading the chats of this folder…' }));
    let list;
    try {
      list = await api.chats();
    } catch (e) {
      sessionList.replaceChildren(el('div', { className: 'session-error' }, el('strong', { textContent: 'Could not list the chats: ' }), el('pre', { textContent: msg(e) })));
      return;
    }
    const rows = (list ?? []).map((c) => {
      const when = typeof c.updated === 'number' ? new Date(c.updated * 1000).toLocaleString() : '';
      const row = el('button', { type: 'button', className: 'session' + (c.chat_id === chatId ? ' on' : '') },
        el('span', { className: 'session-title', textContent: c.title || '(no title)' }), el('span', { className: 'session-when', textContent: when }));
      row.dataset.chatId = c.chat_id;
      row.addEventListener('click', () => openChat(c.chat_id));
      return row;
    });
    sessionList.replaceChildren(...(rows.length ? rows : [el('div', { className: 'session-note', textContent: 'No saved chats for this folder yet.' })]));
  }
  head.querySelector('#agent-sessions').addEventListener('click', toggleSessions);

  // ---- model --------------------------------------------------------------------------------------------------

  function setModel(m) {
    model = m || DEFAULT_MODEL;
    modelBtn.textContent = model;
    modelBtn.title = model + ' · Change model and reasoning';
  }

  modelBtn.addEventListener('click', openSettings);

  // ---- start --------------------------------------------------------------------------------------------------

  api.onAgentEvent(onEvent);
  refreshSelection();
  render();

  return {
    get chatId() { return chatId; },
    setModel,
    setShell(policy) { shellMode = policy?.mode || 'default'; paintMode(); refreshSelection(); },
    refreshSelection,
    onEvent,
    state,
  };
}
