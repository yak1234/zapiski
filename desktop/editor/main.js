import {countWords, format} from './writing.js';
import { navigation } from './navigation.js';
import { outline } from './outline.js';
// Editor window renderer. Sandboxed (no Node): every file, setting and agent call goes through
// window.zapiskiEditor (preload.js). This file wires the file tree, the tabs (TabState + CodeMirror), saving,
// the disk watcher, the agent's buffer edits, crash recovery, and the live LaTeX compile (PDF pane, Problems,
// SyncTeX both ways), and the agent panel (agent-panel.js) with the editor context it sends. The Markdown preview
// (Task 15) and git bar (Task 18) get their own empty containers here.
import { valeReport } from './skills.js';
import { citationReview } from './citations.js';
import { applyAppearance, piSettings } from './pi-settings.js';
import { createAgentPanel } from './agent-panel.js';
import { bytesEqual, createDocxView } from './docx.js';
import { BIB_EXT, LATEX_EXT, MARKDOWN_EXT, createEditor, extOf } from './codemirror.js';
import { chooseTarget, createCompileLoop, engineFor } from './compile-loop.js';
import { createGitBar } from './gitbar.js';
import { createMdPreview } from './md-preview.js';
import { createPdfView } from './pdf.js';
import { pdfjs } from './pdfjs.js';
import { problemsByFile, renderProblems } from './problems.js';
import { TabState } from './tabs.js';
import { FileTree } from './tree.js';

const api = window.zapiskiEditor;

// Files that are not text (opened elsewhere or not at all); everything else is read as UTF-8 text.
const BINARY_EXT = new Set([
  'pdf', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'tif', 'tiff', 'ico', 'eps', 'svgz',
  'docx', 'doc', 'odt', 'xlsx', 'xls', 'pptx', 'ppt', 'zip', 'gz', 'tgz', 'bz2', 'xz', '7z',
  'dvi', 'xdv', 'synctex', 'woff', 'woff2', 'ttf', 'otf', 'mp3', 'mp4', 'mov', 'wav', 'sqlite', 'db',
]);

const BUFFER_DELAY_MS = 300; // dirty text → main process (agent, compile)
const RECOVERY_EVERY_MS = 5000;
const AUTOSAVE_DELAY_MS = 1000;
const RECHECK_DELAY_MS = 150;

const $ = (sel) => document.querySelector(sel);
const el = (tag, props = {}, ...children) => {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...children);
  return n;
};
const basename = (p) => p.split('/').pop();
const msg = (e) => String((e && e.message) || e);

// ---- layout ---------------------------------------------------------------------------------------------------

function buildLayout(folderName) {
  document.body.innerHTML = `
    <header class="top">
      <div class="brand">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M4 5.5C4 4.7 4.7 4 5.5 4H11v16H5.5C4.7 20 4 19.3 4 18.5z"/><path d="M13 4h5.5c.8 0 1.5.7 1.5 1.5v13c0 .8-.7 1.5-1.5 1.5H13z"/></svg>
        Zapiski
      </div>
      <nav class="views" aria-label="Views">
        <button data-view="reader">Reader</button>
        <button class="on" aria-current="page">Write</button>
        <button data-view="search">Search</button>
        <button data-view="nlp">NLP</button>
        <button data-view="collections">Collections</button>
      </nav>
      <span class="folder" id="folder-name"></span>
      <span class="grow"></span>
      <button class="btn small" id="toggle-files" aria-pressed="true">Files</button>
      <button class="btn small" id="split-layout" title="Switch between side by side and stacked panes">Side by side</button>
      <button class="btn small" id="sync-pdf" title="Follow the cursor and scroll both panes with SyncTeX">Sync</button>
      <button class="btn small" id="toggle-agent" aria-pressed="true">Agent</button>
      <button class="btn small" id="pi-settings" title="Settings (⌘,)">Settings</button>
      <button class="btn small dark" id="new-document">New document</button>
    </header>
    <dialog id="create-dialog" aria-labelledby="create-title">
      <form id="create-form">
        <strong id="create-title">New document</strong>
        <label>Name<input id="create-name" required autofocus placeholder="Untitled"></label>
        <label>Format<select id="create-format"><option value="tex">LaTeX (.tex)</option>
          <option value="md">Markdown (.md)</option><option value="docx">Word (.docx)</option></select></label>
        <span role="alert" id="create-error"></span>
        <div><button type="button" class="btn" id="create-cancel">Cancel</button>
        <button class="btn dark" type="submit">Create</button></div>
      </form>
    </dialog>
    <div class="body">
      <aside class="side" id="side">
        <nav class="side-nav" aria-label="Project navigation">
          <button data-side="tree" aria-pressed="true">Files</button>
          <button data-side="outline" aria-pressed="false">Outline</button>
          <button data-side="references" aria-pressed="false">Cite</button>
        </nav>
        <div id="references" class="side-list" hidden>
          <input id="ref-filter" type="search" aria-label="Search references" placeholder="Title, key or year">
          <div id="ref-list"></div>
        </div>
        <div id="outline" class="side-list" aria-label="Document outline" hidden></div>
        <div id="file-controls"><button id="quick-open" class="btn small">Open recent or find…　⌘P</button>
          <label><input type="checkbox" id="show-build"> Hidden &amp; build files</label></div>
        <dialog id="quick"><div><input id="quick-query" aria-label="Find file or command" placeholder="Find files · > commands · ? project text"><button class="btn small" id="quick-close">Close</button></div>
          <div id="quick-list" class="side-list"></div><small>↑ ↓ Select　 Enter Open　 Esc Close</small></dialog>
        <div class="tree" id="tree" role="tree"></div>
        <div class="label">PROBLEMS</div>
        <div class="problems" id="problems-pane" data-empty="Problems from the last compile appear here."></div>
      </aside>
      <section class="middle" id="middle" data-split="horizontal">
        <div class="editor-col" id="editor-col">
          <div class="tabbar" id="tabbar" role="tablist"></div>
          <div id="writing-tools" role="toolbar" aria-label="Writing tools" hidden>
            <button data-format="bold" title="Bold"><b>B</b></button>
            <button data-format="italic" title="Emphasis"><i>I</i></button>
            <button data-format="section">Heading</button>
            <button data-format="math" title="Inline math">∑</button>
            <button data-format="table">Table</button>
            <button id="insert-cite">Cite</button>
            <button id="writing-focus" aria-pressed="false" title="Hide other panes until Escape">Focus</button>
          </div>
          <div class="tab-notice" id="tab-notice" hidden></div>
          <section id="citation-review" aria-label="Citation checks" hidden>
            <div class="cite-row"><strong>Citations</strong><span class="cite-summary" role="status"></span>
              <button class="btn small cite-next" type="button">Review next</button>
              <button class="btn small cite-refresh" type="button" title="Recheck against the local library">Recheck</button>
            </div>
            <div class="cite-detail" hidden></div>
          </section>
          <div class="editor-area">
            <div class="editor-host" id="editor-host"></div>
            <div class="docx-host" id="docx-host" hidden></div>
            <div class="editor-empty" id="editor-empty"><strong>Start writing</strong>
              <span>Open a file on the left or create a document.</span>
              <div><button class="btn" data-new="tex">LaTeX</button>
                <button class="btn" data-new="md">Markdown</button>
                <button class="btn" data-new="docx">Word</button></div>
              <small>Right-click a file to convert it to another format.</small></div>
          </div>
        </div>
        <div id="splitter" role="separator" tabindex="0" aria-label="Resize source and preview" aria-valuemin="30" aria-valuemax="70" aria-valuenow="50"></div>
        <div class="pdf-pane" id="pdf-pane" data-empty="PDF preview"></div>
        <div class="md-preview" id="md-preview" hidden></div>
      </section>
      <aside class="agent-panel" id="agent-panel" data-empty="Agent"></aside>
    </div>
    <footer class="status">
      <div class="git-bar" id="git-bar"></div>
      <span class="status-msg" id="status-msg"></span>
      <span class="grow"></span>
      <button type="button" class="bib-status" id="bib-status" hidden></button>
      <label class="autosave"><input type="checkbox" id="autosave"> Autosave</label>
      <span id="words" title="Approximate prose count in this file or selection"></span>
      <span class="cursor-pos mono" id="cursor-pos"></span>
    </footer>
    <div class="notices" id="notices" aria-live="polite"></div>`;
  $('#folder-name').textContent = folderName;
  document.title = `${folderName} — Zapiski`;
}

// ---- notices: errors and offers, shown whole, dismissed by the user -------------------------------------------

function notice({ title, body = '', kind = 'info', actions = [] }) {
  const box = el('div', { className: `notice ${kind}` });
  const close = () => box.remove();
  const head = el('div', { className: 'notice-head' }, el('strong', { textContent: title }));
  head.append(el('button', { type: 'button', className: 'x', title: 'Dismiss', textContent: '×', onclick: close }));
  box.append(head);
  if (body) box.append(el('pre', { className: 'notice-body', textContent: body }));
  if (actions.length) {
    const row = el('div', { className: 'notice-actions' });
    for (const a of actions) {
      row.append(el('button', {
        type: 'button', className: 'btn small' + (a.primary ? ' dark' : ''), textContent: a.label,
        // An action that returns false was cancelled: the notice stays.
        onclick: async () => { try { if ((await a.run()) !== false) close(); } catch (e) { showError(`${a.label} failed`, e); } },
      }));
    }
    box.append(row);
  }
  $('#notices').append(box);
  return { close };
}

function showError(title, e) {
  console.error(title, e);
  return notice({ title, body: msg(e), kind: 'bad' });
}

let statusTimer = null;
function status(text) {
  const s = $('#status-msg');
  s.textContent = text;
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => { if (s.textContent === text) s.textContent = ''; }, 4000);
}

// ---- state ----------------------------------------------------------------------------------------------------

const tabs = new TabState();
const order = []; // open tab paths in tab-bar order
const deleted = new Set(); // open tabs whose file disappeared from disk
const lastSent = new Map(); // path → disk-form text main holds for the agent (absent: none)
const lastRecovered = new Map(); // path → text last written to the recovery file
// .docx tabs (ONLYOFFICE, editor/docx.js): path → {view, dirty, disk (bytes last read or saved), changedOnDisk}.
// They share the tab bar (order) with the text tabs but not TabState, the buffers or the recovery copies.
const docxTabs = new Map();
const isDocx = (p) => !!p && extOf(p) === 'docx';
const tabDirty = (p) => (docxTabs.has(p) ? docxTabs.get(p).dirty : tabs.isDirty(p));
let active = null;
let settings = {};
let bibKeys = [];
let bibError = false;
let review;
let tree;
let editor, nav;
let pdfView;
let compileLoop;
let fileProblems = new Map(); // file → problems of the last compile shown
let mainCandidates = []; // root-level .tex files with \documentclass
let treeEntries = []; // the folder's entries as listTree gave them
let agentPanel = null;
let pdfSelection = null;
let mdPreview = null;
let gitBar = null;
let previewTimer = null;

const bufferTimers = new Map();
const recheckTimers = new Map();
let autosaveTimer = null;
let treeTimer = null;
let bibTimer = null;

// ---- reading files --------------------------------------------------------------------------------------------

// UTF-8 only, checked: a file that is not valid UTF-8 is refused rather than opened (saving would damage it).
// The byte-order mark, if any, is kept in the text so it is written back.
async function readText(p) {
  const bytes = await api.readFileBytes(p);
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (e) {
    throw new Error(`${p} is not valid UTF-8 text (${msg(e)}). It was not opened, so saving cannot damage it.`);
  }
}

const isMissing = (e) => /ENOENT|no such file/i.test(msg(e));

// ---- buffers for the agent and recovery -----------------------------------------------------------------------

function sendBuffer(p) {
  clearTimeout(bufferTimers.get(p));
  bufferTimers.delete(p);
  const text = tabs.has(p) && tabs.isDirty(p) ? tabs.buffer(p) : null;
  if (text === null && !lastSent.has(p)) return;
  if (text !== null && lastSent.get(p) === text) return;
  if (text === null) lastSent.delete(p); else lastSent.set(p, text);
  api.updateBuffer(p, text).catch((e) => showError(`Could not pass the unsaved text of ${p} to the agent`, e));
}

function scheduleBuffer(p) {
  clearTimeout(bufferTimers.get(p));
  bufferTimers.set(p, setTimeout(() => sendBuffer(p), BUFFER_DELAY_MS));
}

function flushBuffers() { for (const p of [...bufferTimers.keys()]) sendBuffer(p); }

function writeRecovery(p) {
  const text = tabs.buffer(p);
  if (lastRecovered.get(p) === text) return;
  lastRecovered.set(p, text);
  api.recoverySave(p, text).catch((e) => {
    lastRecovered.delete(p);
    showError(`Could not write the recovery copy of ${p}`, e);
  });
}

function clearRecoveryFor(p) {
  if (!lastRecovered.has(p)) return;
  lastRecovered.delete(p);
  api.recoveryClear(p).catch((e) => showError(`Could not remove the recovery copy of ${p}`, e));
}

function recoveryTick() {
  for (const p of tabs.paths()) {
    if (tabs.isDirty(p)) writeRecovery(p); else clearRecoveryFor(p);
  }
}

// A tab became clean (saved, reloaded, closed): main and the recovery file forget its buffer.
function forgetBuffer(p) {
  sendBuffer(p);
  clearRecoveryFor(p);
}

// ---- rendering ------------------------------------------------------------------------------------------------

let panel='tree', outlineTimer;
function choosePanel(name) {
  panel=name;
  $('#file-controls').hidden=name!=='tree';
  for (const button of document.querySelectorAll('[data-side]')) {
    const show=button.dataset.side===name;
    button.setAttribute('aria-pressed', String(show));
    $('#'+button.dataset.side).hidden=!show;
  }
  refreshSidebar();
}
function markHeading(line) {
  if (panel!=='outline') return;
  const rows=[...$('#outline').children];
  const current=rows.filter(b=>Number(b.dataset.line)<=line).at(-1);
  for (const b of rows) b.setAttribute('aria-current',String(b===current));
}
function openReferences() {
  if ($('#side').hidden) $('#toggle-files').click();
  setFocusMode(false);
  choosePanel('references');
  $('#ref-filter').focus();
}

function renderReferences() {
  const q = $('#ref-filter').value.trim().toLowerCase();
  const list = $('#ref-list');
  const writable = active && tabs.has(active) && (isMarkdown(active) || LATEX_EXT.includes(extOf(active)));
  list.replaceChildren();
  for (const {key,title,year,file} of bibKeys) {
    if (![key,title,year,file].join(' ').toLowerCase().includes(q)) continue;
    const insert = el('button', {textContent: 'Insert', disabled: !writable, onclick: () => {
      const view = editor.view;
      const cmd = /\\(?:parencite|textcite|addbibresource)\b|\{biblatex\}/.test(tabs.text(active)) ? 'parencite' : 'cite';
      const cite = isMarkdown(active) ? '[@'+key+']' : '\\'+cmd+'{'+key+'}';
      view.dispatch(view.state.replaceSelection(cite));
      editor.focus();
    }});
    const open = el('button', {textContent: 'Open', title: file, onclick: async () => {
      try {
        const lines = (await sourceText(file)).split('\n');
        const idx = lines.findIndex(line => line.match(/@\w+\s*[{(]\s*([^,]+)/)?.[1].trim() === key);
        await jumpTo(file, Math.max(idx+1,1));
      } catch (err) { showError('Could not open bibliography',err); }
    }});
    list.append(el('article',{},el('strong',{textContent:key}),el('div',{textContent:[title,year].filter(Boolean).join(' · ')}),insert,open));
  }
  if (!list.children.length) list.textContent = bibError ? 'Check the BibTeX error below.' : bibKeys.length ? 'No matching references.' : 'Add a .bib file to this project.';
}
function refreshSidebar(){
  if (panel==='references') return renderReferences();
  if (panel!=='outline') return;
  const file=active;
  const rows=file && tabs.has(file) ? outline(tabs.text(file),isMarkdown(file)) : [];
  const min=Math.min(...rows.map(r=>r.level));
  const list=$('#outline');
  list.replaceChildren(...rows.map(({title,level,line})=>{
    const b=el('button',{textContent:title,title:'Line '+line,onclick:async()=>{
      await jumpTo(file,line);
      if(active===file && pdfView?.hasPdf && !isMarkdown(file)) await showInPdf();
    }});
    b.dataset.line=line;
    b.style.paddingLeft=(9+Math.min(4,level-min)*12)+'px';
    return b;
  }));
  if(!rows.length) list.append(el('p',{textContent:'Open a document with LaTeX sections or Markdown headings.'}));
  else markHeading(editor.cursorLine());
}
let countTimer;
function updateWords() {
  clearTimeout(countTimer);
  countTimer = setTimeout(() => {
    if (!active || !tabs.has(active) || $('#writing-tools').hidden) return;
    const sel = editor.selection();
    const text = sel.empty ? tabs.text(active) : editor.view.state.sliceDoc(sel.from,sel.to);
    const n = countWords(text,isMarkdown(active));
    $('#words').textContent = n.toLocaleString() + (n===1 ? ' word':' words') + (sel.empty ? '' : ' selected');
  }, 160);
}
function setFocusMode(enabled) {
  document.body.classList.toggle('writing-focus', enabled);
  $('#writing-focus').setAttribute('aria-pressed',String(enabled));
  $('#writing-focus').textContent = enabled ? 'Exit focus' : 'Focus';
}
function renderTabs() {
  const writing = active && tabs.has(active) && (isMarkdown(active) || LATEX_EXT.includes(extOf(active)));
  $('#writing-tools').hidden = !writing;
  if (writing) updateWords();
  else { setFocusMode(false); $('#words').textContent = ''; }
  nav?.remember(order,active);
  refreshSidebar();
  const bar = $('#tabbar');
  bar.replaceChildren(...order.map((p) => {
    const dirty = tabDirty(p);
    const t = el('div', { className: 'tab' + (p === active ? ' on' : '') + (dirty ? ' dirty' : ''), title: p, role: 'tab' });
    t.dataset.path = p;
    t.append(el('span', { className: 'tab-name', textContent: basename(p) }));
    t.append(el('button', {
      type: 'button', className: 'tab-close', title: dirty ? 'Unsaved changes — close' : 'Close',
      textContent: dirty ? '●' : '×',
      onclick: (e) => { e.stopPropagation(); closeTab(p); },
    }));
    t.addEventListener('click', () => activate(p));
    t.addEventListener('auxclick', (e) => { if (e.button === 1) closeTab(p); });
    return t;
  }));
  tree.setDirty([...tabs.paths().filter((p) => tabs.isDirty(p)), ...[...docxTabs].filter(([, d]) => d.dirty).map(([p]) => p)]);
  const docxActive = docxTabs.has(active);
  $('#editor-empty').hidden = !!active;
  $('#editor-host').hidden = !active || docxActive;
  $('#docx-host').hidden = !docxActive;
  for (const [p, d] of docxTabs) d.view.show(p === active);
  if (docxActive) $('#middle').dataset.docx = '1'; else delete $('#middle').dataset.docx;
}

function renderNotice() {
  const bar = $('#tab-notice');
  bar.replaceChildren();
  bar.hidden = true;
  if (!active) return;
  const p = active;
  const button = (label, run, primary) => el('button', {
    type: 'button', className: 'btn small' + (primary ? ' dark' : ''), textContent: label,
    onclick: () => { try { run(); } catch (e) { showError(`${label} failed`, e); } },
  });
  if (docxTabs.has(p)) {
    const d = docxTabs.get(p);
    if (d.deleted) {
      bar.append(
        el('span', { className: 'grow', textContent: `${p} was deleted on disk. The document is still open here.` }),
        button('Save to recreate it', () => save(p), true),
        button('Close tab', () => closeTab(p, { force: true })),
      );
      bar.hidden = false;
    } else if (d.changedOnDisk) {
      bar.append(
        el('span', { className: 'grow', textContent: `${p} changed on disk while you had unsaved changes.` }),
        button('Reload', () => reloadDocx(p), true),
        button('Keep mine', () => { d.changedOnDisk = null; renderNotice(); }),
      );
      bar.hidden = false;
    }
    return;
  }
  if (deleted.has(p)) {
    bar.append(
      el('span', { className: 'grow', textContent: `${p} was deleted on disk. The text is still here.` }),
      button('Save to recreate it', () => save(p), true),
      button('Close tab', () => closeTab(p, { force: true })),
    );
    bar.hidden = false;
    return;
  }
  const c = tabs.conflict(p);
  if (!c) return;
  if (c.kind === 'disk') {
    bar.append(
      el('span', { className: 'grow', textContent: `${p} changed on disk while you had unsaved changes.` }),
      button('Reload', () => resolveConflict(p, 'reload'), true),
      button('Keep mine', () => resolveConflict(p, 'mine')),
    );
  } else {
    bar.append(
      el('span', { className: 'grow', textContent: `The agent edited ${p} while you were typing; your text is unchanged.` }),
      button("Use the agent's version", () => resolveConflict(p, 'reload'), true),
      button('Keep mine', () => resolveConflict(p, 'mine')),
    );
  }
  bar.hidden = false;
}

function resolveConflict(p, how) {
  const kind = tabs.conflict(p)?.kind;
  if (how === 'reload') tabs.reload(p); else tabs.keepMine(p);
  editor.setText(p, tabs.text(p));
  if (!tabs.isDirty(p)) forgetBuffer(p);
  else {
    // After an agent conflict main may hold the agent's text; make it match what the tab now shows.
    if (kind === 'agent') lastSent.delete(p);
    sendBuffer(p);
    writeRecovery(p);
  }
  renderTabs();
  renderNotice();
}

// ---- tabs -----------------------------------------------------------------------------------------------------

async function openFile(p) {
  if (tabs.has(p) || docxTabs.has(p)) { activate(p); return; }
  const ext = extOf(p);
  if (ext === 'docx') { await openDocx(p); return; }
  if (BINARY_EXT.has(ext)) {
    notice({ title: `${basename(p)} is not a text file`, body: `${p}\nThe editor window has no viewer for .${ext} files yet.` });
    return;
  }
  const text = await readText(p);
  if (tabs.has(p)) { activate(p); return; } // opened meanwhile
  tabs.open(p, text);
  editor.open(p, tabs.text(p));
  if (fileProblems.has(p)) editor.setProblems(p, fileProblems.get(p));
  order.push(p);
  activate(p);
}

function openFileShowingErrors(p) {
  return openFile(p).catch((e) => showError(`Could not open ${p}`, e));
}

function activate(p) {
  pdfSelection = null;
  active = p;
  if (!docxTabs.has(p)) editor.show(p);
  review(active);
  tree.setActive(p);
  renderTabs();
  renderNotice();
  syncPreview();
  agentPanel?.refreshSelection();
  if (docxTabs.has(p)) { $('#cursor-pos').textContent = ''; docxTabs.get(p).view.frame.focus(); } else editor.focus();
}

// ---- Word files (ONLYOFFICE) ----------------------------------------------------------------------------------

async function openDocx(p) {
  const bytes = await api.readFileBytes(p);
  if (tabs.has(p) || docxTabs.has(p)) { activate(p); return; } // opened meanwhile
  const d = { dirty: false, disk: bytes, changedOnDisk: null, deleted: false, saving: null, autosaveTimer: null };
  d.view = createDocxView({
    container: $('#docx-host'),
    title: basename(p),
    onState: (modified) => {
      if (!docxTabs.has(p) || d.dirty === modified) return;
      d.dirty = modified;
      renderTabs();
      if (modified && settings.autosave) {
        clearTimeout(d.autosaveTimer);
        d.autosaveTimer = setTimeout(() => { if (d.dirty && !d.changedOnDisk && !d.deleted) save(p); }, AUTOSAVE_DELAY_MS);
      }
    },
    onError: (m) => showError(`ONLYOFFICE: ${p}`, m),
    onSaveShortcut: () => save(p),
  });
  docxTabs.set(p, d);
  order.push(p);
  d.view.open(bytes).catch((e) => showError(`ONLYOFFICE could not open ${p}`, e));
  activate(p);
}

// Writes the document as ONLYOFFICE holds it to disk. One save per tab at a time.
function saveDocx(p) {
  const d = docxTabs.get(p);
  if (!d) return Promise.reject(new Error(`${p} is not open`));
  // Marked saved in ONLYOFFICE only after the write succeeded, and only if nothing was edited during the export
  // (save-state.js); a failed write leaves the tab dirty.
  const run = async () => {
    const { bytes, exportId } = await d.view.save();
    await api.writeFileBytes(p, bytes);
    d.disk = bytes;
    const { clean } = await d.view.markSaved(exportId);
    d.dirty = !clean;
    d.deleted = false;
    d.changedOnDisk = null;
    renderTabs();
    renderNotice();
    return bytes;
  };
  const next = (d.saving ?? Promise.resolve()).then(run, run);
  d.saving = next.catch(() => {});
  return next;
}

async function reloadDocx(p) {
  const d = docxTabs.get(p);
  if (!d) return;
  const bytes = d.changedOnDisk ?? await api.readFileBytes(p);
  d.disk = bytes;
  d.changedOnDisk = null;
  d.dirty = false;
  renderTabs();
  renderNotice();
  await d.view.open(bytes);
  status(`Reloaded ${p}`);
}

async function recheckDocx(p) {
  const d = docxTabs.get(p);
  if (!d) return;
  await d.saving; // our own save's watcher event: compare after it finished
  let bytes;
  try {
    bytes = await api.readFileBytes(p);
  } catch (e) {
    if (isMissing(e)) { d.deleted = true; renderNotice(); return; }
    showError(`Could not re-read ${p} after it changed on disk`, e);
    return;
  }
  if (!docxTabs.has(p)) return;
  d.deleted = false;
  if (bytesEqual(bytes, d.disk)) { renderNotice(); return; }
  if (d.dirty) { d.changedOnDisk = bytes; renderNotice(); return; }
  d.changedOnDisk = bytes;
  reloadDocx(p).catch((e) => showError(`Could not reload ${p}`, e));
}

// The agent's docx tools (main → this window): open the file in a tab if needed, run the command through the
// plugin, and save to disk after a change so the edit lands in the folder (checkpointed by the agent host).
// saveAuthorChanges comes first for edits: it saves the author's unsaved changes as a separate write.
const DOCX_EDITS = new Set(['replaceParagraph', 'insertAfter', 'addComment']);
async function onDocxRequest({ op, path: p, ...args }) {
  if (!isDocx(p)) throw new Error(`${p} is not a .docx file`);
  // Before an agent edit: the author's unsaved changes are written as their own save (the host checkpoints it),
  // so the agent's edit and its Undo never carry them.
  if (op === 'saveAuthorChanges') {
    const d = docxTabs.get(p);
    if (!d || !d.dirty) return { saved: false };
    await d.view.ready;
    await saveDocx(p);
    return { saved: true };
  }
  if (!docxTabs.has(p)) await openDocx(p);
  const d = docxTabs.get(p);
  if (!d) throw new Error(`${p} could not be opened`);
  await d.view.ready;
  const value = await d.view.command(op, args);
  if (DOCX_EDITS.has(op) && value && value.ok) await saveDocx(p);
  return value;
}

// ---- Markdown preview -------------------------------------------------------------------------------------------
// A .md tab shows the preview where the PDF sits; any other tab shows the PDF. The preview renders the whole text.
const isMarkdown = (p) => !!p && MARKDOWN_EXT.includes(extOf(p));

function syncPreview() {
  const md = isMarkdown(active) && editor.current === active;
  $('#md-preview').hidden = !md;
  $('#pdf-pane').hidden = md;
  clearTimeout(previewTimer);
  if (!md) return;
  mdPreview.update(editor.text(active));
  mdPreview.scrollToLine(editor.topLine());
}

function schedulePreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(() => {
    if (!isMarkdown(active) || editor.current !== active) return;
    mdPreview.update(editor.text(active));
  }, 100);
}

function closeTab(p, { force = false } = {}) {
  if (docxTabs.has(p)) {
    const d = docxTabs.get(p);
    if (!force && d.dirty && !window.confirm(`${p} has unsaved changes. Close it and discard them?`)) return;
    clearTimeout(d.autosaveTimer);
    d.view.destroy();
    docxTabs.delete(p);
    order.splice(order.indexOf(p), 1);
    if (active === p) {
      active = null;
      const next = order.at(-1);
      if (next) activate(next);
      else { tree.setActive(null); syncPreview(); }
    }
    renderTabs();
    renderNotice();
    return;
  }
  if (!tabs.has(p)) return;
  if (!force && tabs.isDirty(p) && !window.confirm(`${p} has unsaved changes. Close it and discard them?`)) return;
  tabs.close(p);
  editor.close(p);
  deleted.delete(p);
  order.splice(order.indexOf(p), 1);
  forgetBuffer(p);
  if (active === p) {
    active = null;
    pdfSelection = null;
    agentPanel?.refreshSelection();
    review(null);
    const next = order.at(-1);
    if (next) activate(next);
    else { tree.setActive(null); $('#cursor-pos').textContent = ''; syncPreview(); }
  }
  renderTabs();
  renderNotice();
}

function onEditorChange(p, text) {
  if (!tabs.has(p)) return;
  const wasDirty = tabs.isDirty(p);
  tabs.edit(p, text);
  const dirty = tabs.isDirty(p);
  if (dirty !== wasDirty) renderTabs();
  // The first edit reaches main at once (an agent edit right after it must go to the buffer, not the file);
  // later keystrokes are debounced.
  if (dirty && !wasDirty) sendBuffer(p); else scheduleBuffer(p);
  if (!dirty) clearRecoveryFor(p);
  sourceChanged(p);
  if (settings.autosave) {
    clearTimeout(autosaveTimer);
    autosaveTimer = setTimeout(autosaveAll, AUTOSAVE_DELAY_MS);
  }
}

// ---- saving ---------------------------------------------------------------------------------------------------

async function save(p) {
  if (p && docxTabs.has(p)) {
    const d = docxTabs.get(p);
    if (d.changedOnDisk) {
      notice({ title: `${p} was not saved`, body: 'Choose an option in the bar above the document first (Reload or Keep mine), then save.', kind: 'warn' });
      return;
    }
    try {
      await saveDocx(p);
      status(`Saved ${p}`);
    } catch (e) {
      showError(`Could not save ${p}`, e);
    }
    return;
  }
  if (!p || !tabs.has(p)) return;
  if (!tabs.isDirty(p) && !deleted.has(p)) { status(`${basename(p)}: no changes to save`); return; }
  if (tabs.conflict(p)) {
    // Saving now would overwrite the other version without the user choosing; the bar above the text decides.
    notice({ title: `${p} was not saved`, body: 'Choose an option in the bar above the text first (Reload or Keep mine), then save.', kind: 'warn' });
    return;
  }
  const text = tabs.save(p);
  renderTabs();
  try {
    await api.writeFile(p, text);
  } catch (e) {
    tabs.revertSave(p);
    renderTabs();
    showError(`Could not save ${p}`, e);
    return;
  }
  deleted.delete(p);
  forgetBuffer(p);
  renderTabs();
  renderNotice();
  status(`Saved ${p}`);
  if (isLatexSource(p) && settings.compileMode !== 'manual') compileLoop.saved();
}

function autosaveAll() {
  for (const [p, d] of docxTabs) if (d.dirty && !d.changedOnDisk && !d.deleted) save(p);
  for (const p of tabs.paths()) {
    // A tab waiting on a conflict or deleted on disk is left for the user to decide.
    if (tabs.isDirty(p) && !tabs.conflict(p) && !deleted.has(p)) save(p);
  }
}

// Every dirty tab to disk, awaited (git needs the files as the user sees them). A tab that cannot be saved
// (conflict bar, deleted file) stays dirty and the caller sees that.
async function saveAllDirty() {
  const todo = [...docxTabs].filter(([, d]) => d.dirty && !d.changedOnDisk && !d.deleted).map(([p]) => p);
  for (const p of tabs.paths()) if (tabs.isDirty(p) && !tabs.conflict(p) && !deleted.has(p)) todo.push(p);
  await Promise.all(todo.map((p) => save(p)));
}

function setupGit() {
  gitBar = createGitBar({
    container: $('#git-bar'),
    api,
    dirtyPaths: () => order.filter((p) => tabDirty(p)),
    saveAll: saveAllDirty,
    openFile: openFile,
    notice,
    showError,
    status,
    // After a pull the files changed on disk: open tabs reload through the same path as a watcher event.
    afterGit: async () => { await loadTree(); for (const q of [...tabs.paths(), ...docxTabs.keys()]) scheduleRecheck(q); },
  });
  window.addEventListener('focus', () => gitBar.focus());
  // Pull/Push wait while an agent turn holds the folder.
  api.onAgentEvent(() => gitBar.checkAgent());
  gitBar.refresh();
}

// ---- disk watcher ---------------------------------------------------------------------------------------------

async function recheck(p) {
  if (docxTabs.has(p)) { await recheckDocx(p); return; }
  if (!tabs.has(p)) return;
  let text;
  try {
    text = await readText(p);
  } catch (e) {
    if (isMissing(e)) { deleted.add(p); renderNotice(); return; }
    showError(`Could not re-read ${p} after it changed on disk`, e);
    return;
  }
  if (!tabs.has(p)) return;
  deleted.delete(p);
  const r = tabs.diskChanged(p, text);
  if (r === 'reloaded') {
    editor.setText(p, tabs.text(p));
    sourceChanged(p, true);
    forgetBuffer(p);
    status(`Reloaded ${p} (changed on disk)`);
  }
  renderTabs();
  renderNotice();
}

function scheduleRecheck(p) {
  clearTimeout(recheckTimers.get(p));
  recheckTimers.set(p, setTimeout(() => { recheckTimers.delete(p); recheck(p); }, RECHECK_DELAY_MS));
}

function onWatch(ev) {
  if (ev.event === 'error') { showError('The folder watcher stopped working', ev.message ?? 'unknown error'); return; }
  const p = ev.path;
  if (p === null) {
    for (const q of [...tabs.paths(), ...docxTabs.keys()]) scheduleRecheck(q);
    scheduleTree();
    scheduleBib();
    return;
  }
  if (tabs.has(p)) scheduleRecheck(p);
  else if (pdfView?.hasPdf) sourceChanged(p, true);
  if (docxTabs.has(p)) scheduleRecheck(p);
  if (BIB_EXT.includes(extOf(p))) scheduleBib();
  if (ev.event === 'rename') scheduleTree();
}

// ---- agent ----------------------------------------------------------------------------------------------------

// The agent edited a dirty buffer: main already holds `text`; the tab takes it unless the user typed since main
// last got the buffer (then the tab keeps the user's text and shows a bar to choose).
function onBufferSet({ path: p, text }) {
  if (!tabs.has(p)) {
    showError(`The agent edited the unsaved text of ${p}, which is not open`, 'Open the file to see its saved version; the agent holds its edit.');
    return;
  }
  const oldText = lastSent.has(p) ? lastSent.get(p) : tabs.buffer(p);
  const r = tabs.applyAgentEdit(p, oldText, text);
  lastSent.set(p, text);
  if (r === 'applied') {
    clearTimeout(bufferTimers.get(p));
    bufferTimers.delete(p);
    editor.setText(p, tabs.text(p));
    sourceChanged(p);
    if (tabs.isDirty(p)) writeRecovery(p); else forgetBuffer(p);
  }
  renderTabs();
  renderNotice();
}

async function onOpenFile({ path: p, line }) {
  await openFile(p);
  if (line) editor.gotoLine(p, line);
}

// ---- live compile, PDF, Problems, SyncTeX ---------------------------------------------------------------------

const isLatexSource = (p) => LATEX_EXT.includes(extOf(p)) || BIB_EXT.includes(extOf(p));

// Text of a file as the compile sees it: the unsaved buffer when open, else the file on disk.
async function sourceText(p) {
  return tabs.has(p) ? tabs.buffer(p) : api.readFile(p);
}

let picking = null; // the open main-file picker (one at a time; idle compiles wait on the same one)

function pickMainFile(candidates) {
  if (picking) return picking;
  picking = new Promise((resolve, reject) => {
    const box = el('div', { className: 'pdf-picker', role: 'dialog' });
    box.append(
      el('strong', { textContent: 'Which file is the main document?' }),
      el('p', { textContent: 'Several .tex files at the top of this folder contain \\documentclass. The choice is saved for this folder; a % !TEX root line in the open file still wins.' }),
    );
    const done = (fn) => { box.remove(); picking = null; fn(); };
    for (const c of candidates) {
      const b = el('button', { type: 'button', className: 'btn small', textContent: c });
      b.dataset.main = c;
      b.addEventListener('click', () => done(() => resolve(c)));
      box.append(b);
    }
    box.append(el('button', {
      type: 'button', className: 'btn small ghost', textContent: 'Cancel',
      onclick: () => done(() => reject(new Error('No main file chosen: the compile did not run.'))),
    }));
    $('#pdf-pane').append(box);
  });
  return picking;
}

async function chooseMainFile(candidates) {
  const main = await pickMainFile(candidates);
  settings = await api.settings.set({ mainFile: main });
  tree.setMainFile(main);
  renderMainButton();
  return main;
}

// Main file and engine for a compile now (see chooseTarget / engineFor in compile-loop.js).
async function compileTarget() {
  const activeSrc = active && isLatexSource(active) ? { path: active, text: tabs.buffer(active) } : null;
  let t = chooseTarget({ active: activeSrc, settings, candidates: [] });
  if (!t.main) {
    mainCandidates = (await api.mainFiles()).map((f) => f.path);
    renderMainButton();
    t = chooseTarget({ active: activeSrc, settings, candidates: mainCandidates });
  }
  if (t.error) throw new Error(t.error);
  const main = t.pick ? await chooseMainFile(t.pick) : t.main;
  const mainText = await sourceText(main);
  return { main, engine: engineFor({ mainText, activeText: activeSrc?.text ?? '', settings }) };
}

function showLog(r) {
  notice({ title: r.error ? 'The compile could not run' : `Compile failed (${r.engine ?? 'latexmk'}, ${r.main ?? ''})`, body: r.error ?? r.log ?? '', kind: 'bad' });
}

let outdated = false;
function markOutdated() {
  pdfView.setStatus({ kind: 'busy', text: 'Preview outdated', title: 'Compile latest changes', onClick: () => compileLoop.run() });
}
function sourceChanged(p, saved = false) {
  if (!isLatexSource(p) || !compileLoop) return;
  outdated = true;
  if (pdfView.hasPdf) markOutdated();
  const mode = settings.compileMode || 'live';
  if (mode === 'live' || (saved && mode === 'save')) compileLoop.edited();
}

function badgeFor(r) {
  if (r.ok) pdfView.setStatus({ kind: 'ok', text: `Compiled in ${(r.ms / 1000).toFixed(1)} s`, title: 'Click to see the latexmk output', onClick: () => notice({ title: 'latexmk output', body: r.log ?? '' }) });
  else pdfView.setStatus({ kind: 'bad', text: 'Compile failed', title: 'The last good PDF stays. Click to see the whole log.', onClick: () => showLog(r) });
}

// r: null while compiling; {restored: true}: the editor's compile was cancelled, show the earlier state again.
function onCompileChange(r, { restored = false } = {}) {
  cancelSync();
  if (restored) { if (r) badgeFor(r); else pdfView.setStatus(null); return; }
  if (!r) { outdated = false; pdfView.setStatus({ kind: 'busy', text: 'Compiling…' }); return; }
  const problems = [...(r.problems ?? [])];
  if (r.error) problems.unshift({ severity: 'error', file: '', line: null, message: r.error });
  setProblems(problems);
  if (outdated && r.ok) markOutdated(); else badgeFor(r);
  if (r.ok) {
    if (r.pdf) showPdf(r.pdf);
    else pdfView.setEmptyText('The compile succeeded but made no PDF.');
  } else {
    if (r.error) pdfView.setEmptyText(r.error);
    // Nothing shown yet (window just opened): the PDF the compiler kept is the last good one.
    else if (!pdfView.hasPdf && r.pdf) showPdf(r.pdf);
    else if (!pdfView.hasPdf) pdfView.setEmptyText('The compile failed and there is no earlier PDF. See Problems, or click the badge for the log.');
  }
}

function showPdf(bytes) {
  pdfView.show(bytes).then(shown => { if (shown) followCursor(); }).catch((e) => showError('The PDF could not be shown', e));
}

function setProblems(problems) {
  renderProblems($('#problems-pane'), problems, { onOpen: (file, line) => jumpTo(file, line) });
  $('#problems-pane').dataset.empty = 'No problems in the last compile.';
  const next = problemsByFile(problems);
  for (const p of new Set([...fileProblems.keys(), ...next.keys()])) {
    if (tabs.has(p)) editor.setProblems(p, next.get(p) ?? []);
  }
  fileProblems = next;
}

async function jumpTo(file, line) {
  try {
    await openFile(file);
    if (line) { editor.gotoLine(file, line); editor.flashLine(file, line); }
  } catch (e) {
    showError(`Could not open ${file}`, e);
  }
}

// Ignore late results when the user navigates again or a new compile starts.
let syncTimer, syncVersion = 0;
function cancelSync() {
  clearTimeout(syncTimer);
  return ++syncVersion;
}
function scheduleSync(request, apply) {
  const id = cancelSync(), file = active;
  const enabled = () => id === syncVersion && file === active && settings.syncPdf !== false &&
    /\.(tex|ltx)$/i.test(file || '') && pdfView?.hasPdf && compileLoop?.state === 'ok';
  if (!enabled()) return;
  syncTimer = setTimeout(async () => {
    if (!enabled()) return;
    try {
      const hit = await request(file);
      if (hit && enabled()) await apply(hit);
    } catch {
      // A partial build or an unmapped line is normal. Explicit jumps report the error.
    }
  }, 175);
}
function followCursor(line) {
  scheduleSync(file => api.forward(file, line || editor.cursorLine()), box => pdfView.reveal(box, false));
}
function followPdf(page, x, y) {
  scheduleSync(() => api.inverse(page, x, y), hit => {
    // Passive scrolling must never move the insertion point or change tabs.
    if (hit.file === active) editor.scrollToLine(active, hit.line, 1 / 3);
  });
}

// ⌘-click in the PDF → the source line.
async function inverseSearch(page, x, y) {
  cancelSync();
  try {
    const r = await api.inverse(page, x, y);
    if (!r) { status('SyncTeX found no source line for that spot.'); return; }
    await jumpTo(r.file, r.line);
  } catch (e) {
    showError('SyncTeX could not find the source line', e);
  }
}

// ⌘J → the PDF at the cursor line.
async function showInPdf() {
  cancelSync();
  if (!active) { status('Open a .tex file first.'); return; }
  const line = editor.cursorLine();
  try {
    const box = await api.forward(active, line);
    if (!box) { status(`SyncTeX found no place in the PDF for ${active} line ${line}.`); return; }
    await pdfView.reveal(box);
  } catch (e) {
    showError('Show in PDF failed', e);
  }
}

function renderMainButton() {
  const b = $('#pdf-main');
  if (!b) return;
  b.hidden = mainCandidates.length < 2;
  b.textContent = `Main: ${settings.mainFile ?? 'choose…'}`;
}

function setupCompile() {
  pdfView = createPdfView({ container: $('#pdf-pane'), pdfjs, onInverse: inverseSearch, onBrowse: followPdf,
    onFile: action => api.pdfAction(action).catch(err => showError('PDF action failed', err)) });
  const tools = pdfView.toolbar;
  const button = (id, label, title, onclick) => {
    const b = el('button', { type: 'button', className: 'btn small', textContent: label, title, onclick });
    b.id = id;
    tools.append(b);
    return b;
  };
  button('pdf-main', 'Main: choose…', 'Choose the main .tex file of this folder', async () => {
    try {
      mainCandidates = (await api.mainFiles()).map((f) => f.path);
      await chooseMainFile(mainCandidates);
      compileLoop.run();
    } catch (e) { showError('Could not choose the main file', e); }
  }).hidden = true;
  button('pdf-forward', 'Show in PDF', 'Show the cursor line in the PDF (⌘J)', showInPdf);
  button('pdf-compile', 'Compile', 'Compile now. Configure automatic compilation in Settings.', () => compileLoop.run());
  compileLoop = createCompileLoop({
    target: compileTarget,
    compile: (buffers, { main, engine }) => api.compile(main, engine, buffers),
    buffers: () => tabs.buffers(),
    onChange: onCompileChange,
  });
  // The agent's compiles are pushed; the window's own come back as the call's result.
  api.onCompile((r) => { if (r && r.source !== 'editor') compileLoop.external(r); });
}

let paintWorkspace;
function setupWorkspace() {
  const middle = $('#middle'), bar = $('#splitter');
  const layout = $('#split-layout'), sync = $('#sync-pdf');
  const horizontal = () => middle.dataset.split === 'horizontal';
  function paint() {
    middle.dataset.split = settings.split || 'horizontal';
    layout.textContent = horizontal() ? 'Side by side' : 'Stacked';
    bar.setAttribute('aria-orientation', horizontal() ? 'vertical' : 'horizontal');
    sync.setAttribute('aria-pressed', String(settings.syncPdf !== false));
    sync.textContent = settings.syncPdf === false ? 'Sync off' : 'Sync on';
  }
  async function change(patch) {
    try { settings = await api.settings.set(patch); paint(); }
    catch (e) { showError('Could not save layout', e); }
  }
  paintWorkspace = paint;
  paint();
  layout.onclick = () => change({ split: horizontal() ? 'vertical' : 'horizontal' });
  sync.onclick = async () => {
    await change({ syncPdf: settings.syncPdf === false });
    followCursor();
  };
  for (const [button, panel] of [['#toggle-files', '#side'], ['#toggle-agent', '#agent-panel']]) {
    $(button).onclick = () => {
      $(panel).hidden = !$(panel).hidden;
      $(button).setAttribute('aria-pressed', String(!$(panel).hidden));
    };
  }
  function resize(percent) {
    const size = Math.round(Math.min(70, Math.max(30, percent)));
    middle.style.setProperty('--source-size', size + '%');
    bar.setAttribute('aria-valuenow', String(size));
  }
  bar.onpointerdown = e => { e.preventDefault(); bar.setPointerCapture(e.pointerId); };
  bar.onpointermove = e => {
    if (!bar.hasPointerCapture(e.pointerId)) return;
    const r = middle.getBoundingClientRect();
    resize(100 * (horizontal() ? (e.clientX - r.left) / r.width : (e.clientY - r.top) / r.height));
  };
  bar.ondblclick = () => resize(50);
  bar.onkeydown = e => {
    if (!e.key.startsWith('Arrow')) return;
    e.preventDefault();
    resize(Number(bar.getAttribute('aria-valuenow')) + (['ArrowUp', 'ArrowLeft'].includes(e.key) ? -5 : 5));
  };
}

// ---- agent panel ----------------------------------------------------------------------------------------------

// What the agent gets with each message: main file, active file, cursor, the selection whole (as the file holds
// it, with its lines) and the last compile's result and problems.
function agentContext(preview = false) {
  if (!preview) flushBuffers();
  const c = {};
  const main = settings.mainFile ?? (mainCandidates.length === 1 ? mainCandidates[0] : null);
  if (main) c.mainFile = main;
  if (active && docxTabs.has(active)) c.activeFile = active;
  if (active && tabs.has(active) && editor.current === active) {
    c.activeFile = active;
    const sel = editor.selection();
    c.cursor = { line: sel.line, column: sel.column };
    if (pdfSelection) c.pdfSelection = pdfSelection;
    else if (!sel.empty) {
      c.selectionStart = sel.from;
      if (sel.multiple) c.multiple = true;
      c.selection = preview ? editor.view.state.sliceDoc(sel.from, sel.to) : tabs.bufferSlice(active, sel.from, sel.to);
      c.selectionLines = [sel.fromLine, sel.toLine];
    }
  }
  if (preview) return c;
  const last = compileLoop?.last;
  if (last) {
    c.lastCompile = { ok: !!last.ok, ms: last.ms, problems: last.problems ?? [] };
    if (last.error) c.lastCompile.error = last.error;
    if (last.main) c.lastCompile.main = last.main;
    if (last.engine) c.lastCompile.engine = last.engine;
  }
  return c;
}

function previewSettings(prefs) {
  applyAppearance(prefs);
  editor.configure(prefs);
}

function setupAgent() {
  const openSettings = piSettings(api, prefs => {
    const before = settings;
    settings = prefs;
    agentPanel?.setModel(prefs.model);
    agentPanel?.setShell(prefs.shellAccess);
    previewSettings(settings);
    paintWorkspace?.();
    if (before.compileMode !== settings.compileMode) compileLoop.cancelIdle();
    $('#autosave').checked = !!settings.autosave;
    if (settings.autosave && !before.autosave) autosaveAll();
    if (!settings.autosave) {
      clearTimeout(autosaveTimer);
      for (const d of docxTabs.values()) clearTimeout(d.autosaveTimer);
    }
    status('Settings saved for this folder.');
  }, showError, previewSettings);
  $('#pi-settings').onclick = () => openSettings('appearance');
  window.addEventListener('keydown', e => {
    if ((e.metaKey || e.ctrlKey) && e.key === ',' && !document.querySelector('dialog[open]')) {
      e.preventDefault();
      openSettings('appearance');
    }
  });
  agentPanel = createAgentPanel({
    openSettings,
    container: $('#agent-panel'),
    api,
    getContext: agentContext,
    runVale: () => {
      const file = active;
      if (!file || !tabs.has(file) || editor.current !== file || pdfSelection) {
        showError('Vale needs source text', 'Open a text file or select a passage in the source editor.');
        return;
      }
      const sel = editor.selection();
      const text = sel.empty ? tabs.text(file) : editor.view.state.sliceDoc(sel.from, sel.to);
      return valeReport(api, file, text, sel.empty ? 1 : sel.fromLine, line => {
        if (file === active) { editor.gotoLine(file, line); editor.flashLine(file, line); }
      });
    },
    clearSelection: () => {
      pdfSelection = null;
      window.getSelection()?.removeAllRanges();
      if (editor.current) editor.clearSelection();
      agentPanel.refreshSelection();
    },
    getFiles: () => treeEntries.filter((e) => !e.dir).map((e) => e.path),
    onCompile: () => compileLoop.run(),
    onOpenFile: openFileShowingErrors,
    notice,
    showError,
  });
  // Retain a PDF selection when focus moves into the composer. Rendered text
  // is reference material only and has no reliable editable source range.
  const pdf = $('#pdf-pane');
  pdf.addEventListener('pointerdown', () => {
    pdfSelection = null;
    agentPanel.refreshSelection();
  });
  document.addEventListener('selectionchange', () => {
    const selected = window.getSelection();
    if (!active || !selected?.rangeCount || selected.isCollapsed) return;
    const range = selected.getRangeAt(0);
    const page = node => (node.nodeType === 1 ? node : node.parentElement)?.closest('.pdf-page');
    const first = page(range.startContainer), last = page(range.endContainer);
    if (!first || !last || !pdf.contains(first) || !pdf.contains(last)) return;
    const text = selected.toString().trim();
    if (!text) return;
    pdfSelection = { text, pages: first === last ? first.dataset.page : first.dataset.page + '–' + last.dataset.page };
    agentPanel.refreshSelection();
  });
  $('#editor-host').addEventListener('pointerdown', () => {
    if (pdfSelection) { pdfSelection = null; agentPanel.refreshSelection(); }
  });
  window.addEventListener('keydown', event => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'l' && !document.querySelector('dialog[open]')) {
      event.preventDefault();
      $('#agent-panel').hidden = false;
      $('#toggle-agent').setAttribute('aria-pressed', 'true');
      $('#agent-input').focus();
    }
  });
  // A picture of the panel for checking the UI (ZAPISKI_SCREENSHOT only): events can be fed in from outside.
  if (api.screenshot === true) window.__zapiskiAgentDebug = { emit: (e) => agentPanel.onEvent(e), chatId: () => agentPanel.chatId };
}

// ---- tree, main file, bib keys --------------------------------------------------------------------------------

function refreshTree(){
  tree.setEntries(treeEntries.filter(e=>nav.visible(e.path)));
}
async function loadTree() {
  try {
    treeEntries = await api.listTree();
    refreshTree();
  } catch (e) {
    showError('Could not list the folder', e);
  }
}

// Tree context menu: pandoc conversion next to the file; errors shown as pandoc/the bridge worded them.
async function convertFile(p, to) {
  status(`Converting ${p} to ${to}...`);
  try {
    const { outPath, warnings } = await api.convert(p, to);
    await loadTree();
    await openFile(outPath);
    status(`Converted ${p} to ${outPath}`);
    if (warnings?.length) notice({ title: `Pandoc warnings converting ${p}`, body: warnings.join('\n'), kind: 'bad' });
  } catch (e) {
    showError(`Could not convert ${p} to ${to}`, e);
  }
}

function scheduleTree() { clearTimeout(treeTimer); treeTimer = setTimeout(loadTree, 300); }

async function loadMainFile() {
  try {
    const found = await api.mainFiles();
    mainCandidates = found.map((f) => f.path);
    tree.setMainFile(settings.mainFile ?? (found.length === 1 ? found[0].path : null));
  } catch (e) {
    if (settings.mainFile) tree.setMainFile(settings.mainFile);
    showError('Could not look for the main .tex file', e);
  }
  renderMainButton();
}

async function loadBib() {
  const b = $('#bib-status');
  try {
    bibKeys = await api.bibKeys();
    bibError = false;
    b.hidden = !bibKeys.length;
    b.className = 'bib-status';
    b.textContent = `${bibKeys.length} cite key${bibKeys.length === 1 ? '' : 's'}`;
    b.title = 'Keys from the folder\'s .bib files, offered after \\cite{';
    b.onclick = openReferences;
  } catch (e) {
    // A malformed .bib: no keys for completion, and the error stays visible in the status bar.
    bibKeys = [];
    bibError = true;
    const text = msg(e);
    b.hidden = false;
    b.className = 'bib-status bad';
    b.textContent = 'BibTeX error — no cite keys';
    b.title = text;
    b.onclick = () => notice({ title: 'The .bib files could not be read', body: text, kind: 'bad' });
    notice({ title: 'The .bib files could not be read', body: text, kind: 'bad' });
  }
  if (panel === "references") renderReferences();
  review(active, true);
}

function scheduleBib() { clearTimeout(bibTimer); bibTimer = setTimeout(loadBib, 500); }

// ---- recovery offered on reopen -------------------------------------------------------------------------------

async function offerRecovery() {
  let list;
  try { list = await api.recoveryList(); } catch (e) { showError('Could not read the recovery copies of unsaved changes', e); return; }
  for (const r of list) {
    let disk = null;
    try { disk = await readText(r.path); } catch (e) {
      if (!isMissing(e)) { showError(`Could not read ${r.path} to compare it with its recovery copy`, e); continue; }
    }
    if (disk === r.text) { api.recoveryClear(r.path).catch((e) => showError(`Could not remove the recovery copy of ${r.path}`, e)); continue; }
    const when = r.savedAt ? new Date(r.savedAt).toLocaleString() : 'an earlier session';
    notice({
      title: `Unsaved changes to ${r.path} were recovered`,
      body: `From ${when}.${disk === null ? ' The file no longer exists on disk.' : ''} Restore opens them as unsaved changes; nothing is written until you save.`,
      kind: 'warn',
      actions: [
        { label: 'Restore', primary: true, run: () => restoreRecovery(r, disk) },
        { label: 'Discard', run: () => api.recoveryClear(r.path) },
      ],
    });
  }
}

async function restoreRecovery(r, disk) {
  // The tab may have been edited since it opened: the recovered copy would replace that text.
  if (tabs.has(r.path) && tabs.isDirty(r.path) && !window.confirm(`${r.path} has unsaved changes. Replace them with the recovered copy from the earlier session?`)) return false;
  if (disk === null) {
    if (!tabs.has(r.path)) {
      tabs.open(r.path, '');
      editor.open(r.path, '');
      order.push(r.path);
    }
    deleted.add(r.path);
  } else {
    await openFile(r.path);
  }
  tabs.editDisk(r.path, r.text);
  editor.setText(r.path, tabs.text(r.path));
  lastRecovered.set(r.path, r.text);
  activate(r.path);
  sendBuffer(r.path);
}

// ---- start ----------------------------------------------------------------------------------------------------

async function start() {
  if (!api) {
    document.body.textContent = 'This page runs inside a Zapiski editor window (window.zapiskiEditor is missing).';
    return;
  }
  const folderName = api.folder.split('/').filter(Boolean).pop() || api.folder;
  buildLayout(folderName);
  // Quick Open must stay accessible when the sidebar is hidden.
  document.body.append($('#quick'));
  for (const button of document.querySelectorAll('[data-format]')) {
    button.onclick = () => format(editor.view,button.dataset.format,isMarkdown(active));
  }
  $('#insert-cite').onclick = openReferences;
  $('#writing-focus').onclick = () => setFocusMode(!document.body.classList.contains('writing-focus'));
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !document.querySelector('dialog[open]')) setFocusMode(false);
  });
  $('#ref-filter').oninput = renderReferences;
  for(const b of document.querySelectorAll('[data-side]')) b.onclick=()=>choosePanel(b.dataset.side);
  const dialog = $('#create-dialog');
  for (const button of document.querySelectorAll('.views [data-view]')) {
    button.onclick = () => api.showLibrary(button.dataset.view).catch(e => showError('Could not switch tab', e));
  }
  function startDocument(format) {
    $('#create-error').textContent = '';
    $('#create-name').value = '';
    $('#create-format').value = format;
    dialog.showModal();
  }
  $('#new-document').onclick = () => startDocument('tex');
  document.querySelectorAll('[data-new]').forEach(b => b.onclick = () => startDocument(b.dataset.new));
  $('#create-cancel').onclick = () => dialog.close();
  $('#create-form').onsubmit = async (event) => {
    event.preventDefault();
    const submit = $('#create-form button[type=submit]');
    if (submit.disabled) return;
    submit.disabled = true;
    try {
      const p = await api.createDocument($('#create-name').value, $('#create-format').value);
      dialog.close();
      await loadTree();
      if (p.endsWith('.tex')) await loadMainFile();
      await openFileShowingErrors(p);
    } catch (e) {
      $('#create-error').textContent = msg(e);
    } finally {
      submit.disabled = false;
    }
  };
  $('#folder-name').title = api.folder;

  tree = new FileTree($('#tree'), { onOpen: openFileShowingErrors, onConvert: convertFile });
  editor = createEditor({
    parent: $('#editor-host'),
    onChange: onEditorChange,
    onSave: () => save(active),
    onCursor: ({ line, col }) => {
      pdfSelection = null;
      updateWords();
      nav?.line(active,line);
      markHeading(line);
      followCursor(line);
      const sel = editor.selection();
      const count = sel.empty ? '' : ' · ' + (sel.to - sel.from).toLocaleString() + ' selected';
      $('#cursor-pos').textContent = `Ln ${line}, Col ${col}` + count;
      agentPanel?.refreshSelection();
    },
    getBibKeys: () => bibKeys,
    onShowInPdf: showInPdf,
    onScroll: (path, line) => {
      if (path !== active) return;
      if (isMarkdown(path)) mdPreview.scrollToLine(line);
      else followCursor(editor.visibleLine(1 / 3));
    },
    onDocUpdate: (path) => {
      if (path === active) {
        clearTimeout(outlineTimer); outlineTimer=setTimeout(refreshSidebar,180);
        review(path);
        if (isMarkdown(path)) schedulePreview();
      }
    },
  });
  review = citationReview(api, editor, $('#citation-review'), () => bibError ? null : bibKeys);
  mdPreview = createMdPreview({
    container: $('#md-preview'),
    onScrollLine: (line) => { if (isMarkdown(active)) editor.scrollToLine(active, line); },
  });
  nav=navigation({
    folder:api.folder, open:openFileShowingErrors, jump:jumpTo, read:sourceText, refresh:refreshTree,
    files:()=>treeEntries.filter(e=>!e.dir && !e.symlink && nav.visible(e.path) && (extOf(e.path)==='docx'||!BINARY_EXT.has(extOf(e.path)))).map(e=>e.path),
    actions:{
      'Insert citation':openReferences,
      'Show outline':()=>{setFocusMode(false); if($('#side').hidden) $('#toggle-files').click(); choosePanel('outline');},
      'Find in project  ⌘⇧F':()=>nav.show('? '),
      'New document':()=>startDocument('tex'),
      'Settings  ⌘,':()=>$('#pi-settings').click(),
      'Compile PDF':()=>compileLoop.run(),
      'Show in PDF  ⌘J':showInPdf,
      'Toggle agent':()=>$('#toggle-agent').click(),
      'Toggle files':()=>$('#toggle-files').click(),
    },
  });
  setupCompile();
  setupGit();
  renderTabs();
  try { setupAgent(); } catch (e) { showError('The agent panel could not start', e); }

  try { settings = await api.settings.get(); } catch (e) { showError('Could not read the editor settings', e); }
  api.onSettings?.(prefs => {
    settings = { ...settings, theme: 'system', readingSize:19, readingFont:'serif',
      searchMode:'hybrid', searchLimit:10, rerank:true, ...prefs };
    applyAppearance(settings);
  });
  agentPanel?.setModel(settings.model);
  agentPanel?.setShell(settings.shellAccess);
  previewSettings(settings);
  setupWorkspace();
  const auto = $('#autosave');
  auto.checked = settings.autosave === true;
  auto.addEventListener('change', async () => {
    try {
      settings = await api.settings.set({ autosave: auto.checked });
      if (settings.autosave) autosaveAll();
    } catch (e) {
      auto.checked = !auto.checked;
      showError('Could not change the autosave setting', e);
    }
  });

  // ⌘S outside the text area (tab bar, tree) saves the active tab too.
  window.addEventListener('keydown', (e) => {
    if (e.defaultPrevented) return;
    if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 's') { e.preventDefault(); save(active); }
    if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'j') { e.preventDefault(); showInPdf(); }
  });
  // Closing the window keeps unsaved changes as recovery copies, offered back on the next open.
  window.addEventListener('beforeunload', () => {
    nav.persist();
    flushBuffers();
    for (const p of tabs.paths()) if (tabs.isDirty(p)) writeRecovery(p);
  });

  api.watch(onWatch);
  api.onBufferSet(onBufferSet);
  api.onOpenFile(onOpenFile);
  api.onDocxRequest(onDocxRequest);
  setInterval(recoveryTick, RECOVERY_EVERY_MS);

  await Promise.all([loadTree(), loadMainFile(), loadBib()]);
  await offerRecovery();
  await nav.restore(order);
  nav.remember(order,active);
}

start().catch((e) => showError('The editor window could not start', e));

