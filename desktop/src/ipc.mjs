// Main-process side of the editor window bridge (window.zapiskiEditor). Everything here is plain async functions
// and one session object per editor window, so it is testable without Electron; main.js only routes IPC channels
// to a window's session. The folder comes from the main process, never from the page, and every path the page
// sends is checked to resolve inside that folder (symlinks followed).
import fs from 'node:fs';
import path from 'node:path';
import { marketplace } from './pi-market.mjs';
import { plugins, configurePlugin } from './agent/mcp.mjs';
import { listSkills, readSkill, saveSkill, withSkill, checkVale } from './skills.mjs';
import { bibKeys } from './bib.mjs';
import * as gitsync from './gitsync.mjs';
import { Compiler } from './latex/compile.mjs';
import { parseMagic } from './latex/magic.mjs';
import { findMainFiles } from './latex/project.mjs';
import * as synctexDefault from './latex/synctex.mjs';
import { resolveInside } from './paths.mjs';
import { clearRecovery, listRecovery, saveRecovery } from './recovery.mjs';
import { ENGINES, getSettings, setSettings } from './settings.mjs';

export { resolveInside };

export const DEFAULT_MODEL = 'deepseek/deepseek-v4.1-flash-1017';
export const DEFAULT_ENGINE = 'pdflatex';
export const CONVERT_TARGETS = ['md', 'tex', 'docx'];
export const DOCX_TIMEOUT_MS = 600000;

// ---- plain handlers -------------------------------------------------------------------------------------------

export async function listTree(folder) {
  const root = fs.realpathSync.native(folder);
  const out = [];
  const walk = (dir, prefix) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (e.name === '.git') continue;
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isSymbolicLink()) {
        // Listed, but never walked into: its target may be outside the folder.
        let isDir = false;
        try { isDir = fs.statSync(path.join(dir, e.name)).isDirectory(); } catch { /* dangling */ }
        out.push({ path: rel, dir: isDir, symlink: true });
      } else if (e.isDirectory()) {
        out.push({ path: rel, dir: true });
        walk(path.join(dir, e.name), rel);
      } else {
        out.push({ path: rel, dir: false });
      }
    }
  };
  walk(root, '');
  return out;
}

export async function readFile(folder, p) {
  return fs.promises.readFile(resolveInside(folder, p).abs, 'utf8');
}

export async function createDocument(folder, name, format) {
  const stem = name.trim().replace(/\.(tex|md|docx)$/i, '').trim();
  if (!stem || /^[.]/.test(stem) || /[\\/:\x00-\x1f]/.test(stem)) throw new Error('Enter a file name without a folder path.');
  if (!['tex', 'md', 'docx'].includes(format)) throw new Error('Unknown document type');
  const filename = stem + '.' + format;
  const data = format === 'docx' ? await fs.promises.readFile(new URL('../assets/blank.docx', import.meta.url))
    : format === 'tex' ? '\\documentclass{article}\n\n\\begin{document}\n\nWrite here.\n\n\\end{document}\n' : '';
  try {
    await fs.promises.writeFile(resolveInside(folder, filename).abs, data, { flag: 'wx' });
  } catch (e) {
    if (e.code === 'EEXIST') throw new Error(filename + ' already exists. Choose another name.');
    throw e;
  }
  return filename;
}

export async function writeFile(folder, p, text) {
  if (typeof text !== 'string') throw new Error(`writeFile needs text, got ${typeof text}`);
  const { abs } = resolveInside(folder, p);
  await fs.promises.mkdir(path.dirname(abs), { recursive: true });
  await fs.promises.writeFile(abs, text, 'utf8');
}

export async function readFileBytes(folder, p) {
  return new Uint8Array(await fs.promises.readFile(resolveInside(folder, p).abs));
}

export async function writeFileBytes(folder, p, bytes) {
  if (!(bytes instanceof Uint8Array) && !(bytes instanceof ArrayBuffer)) throw new Error('writeFileBytes needs bytes (Uint8Array or ArrayBuffer)');
  const { abs } = resolveInside(folder, p);
  await fs.promises.mkdir(path.dirname(abs), { recursive: true });
  await fs.promises.writeFile(abs, bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes);
}

export async function mainFiles(folder) {
  const root = fs.realpathSync.native(folder);
  return findMainFiles(root).map((f) => ({ path: f, magic: parseMagic(fs.readFileSync(path.join(root, f), 'utf8')) }));
}

// `--edit <folder>` or `--edit=<folder>` in an argv (launch or second-instance).
export function editFolderFromArgv(argv) {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--edit=')) return a.slice('--edit='.length) || null;
    if (a === '--edit') return argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : null;
  }
  return null;
}

async function serveJson(fetchFn, url) {
  const res = await fetchFn(url);
  if (!res.ok) throw new Error(`zapiski serve answered HTTP ${res.status} for ${url}: ${await res.text()}`);
  return res.json();
}

const checkInclude = (folder, opts = {}) => {
  for (const p of opts.include ?? []) resolveInside(folder, p);
  return opts;
};

// ---- one session per editor window ----------------------------------------------------------------------------

/**
 * createEditorSession({folder, baseUrl, send}) → session with one method per bridge call.
 * send(channel, payload) pushes to the window: 'editor:agent-event', 'editor:compile', 'editor:watch',
 * 'editor:buffer-set', 'editor:request' ({id, kind, payload}; answered by session.reply(id, {ok, value?, error?})).
 * Injectable for tests: createHost, compiler, synctex, watchFn, fetchFn, convertFn, docxTimeoutMs.
 */
export function createEditorSession({
  folder, baseUrl, send, pdfAction,
  createHost = async (opts) => (await import('./agent/runtime.mjs')).createAgentHost(opts),
  compiler: givenCompiler, synctex = synctexDefault, watchFn = fs.watch, fetchFn = globalThis.fetch,
  docxTimeoutMs = DOCX_TIMEOUT_MS,
  convertFn = async (...a) => {
    let mod;
    try { mod = await import('./convert.mjs'); } catch (e) {
      throw new Error(`Conversion is not available: desktop/src/convert.mjs could not be loaded (${e.message})`);
    }
    return mod.convert(...a);
  },
}) {
  const root = fs.realpathSync.native(folder);
  const compiler = givenCompiler ?? new Compiler(root);
  const buffers = new Map(); // folder-relative path → dirty text, mirrored from the window
  const pending = new Map(); // request id → {resolve, reject}
  let nextId = 1;
  let lastPdf = null, lastGoodPdf = null;
  let watcher = null;
  let closed = false;

  const push = (ch, payload) => { if (!closed) { try { send(ch, payload); } catch { /* window gone */ } } };

  // timeoutMs: reject (naming what was asked) when the window does not answer in time; none by default.
  function request(kind, payload, timeoutMs) {
    if (closed) return Promise.reject(new Error('the editor window is closed'));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      let timer = null;
      const done = (f) => (v) => { clearTimeout(timer); f(v); };
      pending.set(id, { kind, chatId: payload?.chatId, resolve: done(resolve), reject: done(reject) });
      if (timeoutMs) {
        timer = setTimeout(() => {
          if (!pending.delete(id)) return;
          const what = payload?.op ? `${kind} ${payload.op} for ${payload.path}` : kind;
          reject(new Error(`the editor window did not answer ${what} within ${timeoutMs / 1000} s`));
        }, timeoutMs);
      }
      push('editor:request', { id, kind, payload });
    });
  }

  function compileArgsForAgent() {
    const s = getSettings(root);
    let main = s.mainFile;
    if (!main) {
      const found = findMainFiles(root);
      if (found.length === 1) [main] = found;
      else if (!found.length) throw new Error(`No main file: no .tex file at the top of ${root} contains \\documentclass.`);
      else throw new Error(`Several main files (${found.join(', ')}); choose one in the editor first.`);
    }
    const { abs, rel } = resolveInside(root, main);
    const magic = parseMagic(fs.readFileSync(abs, 'utf8'));
    return { main: rel, engine: magic.program ?? s.engine ?? DEFAULT_ENGINE, buffers: Object.fromEntries(buffers) };
  }

  // source: 'editor' (the window asked) or 'agent'; the window shows pushed results only from the agent.
  async function runCompile({ main, engine, buffers: bufs = {} }, source) {
    if (!ENGINES.includes(engine)) throw new Error(`unknown LaTeX engine: ${engine}`);
    const mainRel = resolveInside(root, main).rel;
    const checked = {};
    for (const [k, v] of Object.entries(bufs ?? {})) {
      if (typeof v !== 'string') throw new Error(`buffer ${k} is not text`);
      checked[resolveInside(root, k).rel] = v;
    }
    const r = await compiler.compile({ main: mainRel, engine, buffers: checked });
    if (r.pdfPath) lastPdf = r.pdfPath;
    let pdf = null;
    if (r.pdfPath) { try { pdf = new Uint8Array(fs.readFileSync(r.pdfPath)); } catch (e) { r.log = `${r.log ?? ''}\nCould not read the PDF ${r.pdfPath}: ${e.message}\n`; } }
    if (r.ok && pdf) lastGoodPdf = {file:r.pdfPath, bytes:pdf};
    const result = { ...r, main: mainRel, engine, pdf, source };
    push('editor:compile', result);
    return result;
  }

  // An agent edit of a .docx: the window runs it and saves the file before it answers; that save is the agent's
  // write (checkpointed as its edit), not the author's.
  const agentDocxWrites = new Map(); // rel → open agent docx requests
  async function agentDocx(p, payload) {
    const rel = resolveInside(root, p).rel;
    agentDocxWrites.set(rel, (agentDocxWrites.get(rel) ?? 0) + 1);
    try {
      return await request('docx', { ...payload, path: rel }, docxTimeoutMs);
    } finally {
      const n = agentDocxWrites.get(rel) - 1;
      if (n) agentDocxWrites.set(rel, n); else agentDocxWrites.delete(rel);
    }
  }

  const ui = {
    reviewEdit: change => request('reviewEdit', change),
    cancelReview(chatId) {
      for (const [id, pendingRequest] of pending) {
        if (pendingRequest.kind !== 'reviewEdit' || pendingRequest.chatId !== chatId) continue;
        pending.delete(id);
        pendingRequest.resolve(false);
        push('editor:review-cancel', chatId);
      }
    },
    async openFile({ path: p, line } = {}) {
      const rel = resolveInside(root, p).rel;
      await request('openFile', { path: rel, line });
    },
    buffers: {
      get: (p) => {
        try { return buffers.get(resolveInside(root, p).rel); } catch { return undefined; }
      },
      set: (p, text) => {
        const rel = resolveInside(root, p).rel;
        buffers.set(rel, text);
        push('editor:buffer-set', { path: rel, text });
      },
    },
    compiler: { compile: (args) => runCompile(args, 'agent') },
    getCompileArgs: compileArgsForAgent,
    // Word files: the window opens the .docx in an ONLYOFFICE tab if needed and runs the command through
    // Zapiski's plugin there; edits are saved to disk by the window before the reply (tools-docx.mjs).
    // Opening a large file in ONLYOFFICE can take a while; the window's own limits (open 180 s, command 90 s,
    // save 150 s) come first, this one catches a window that never answers.
    docx: {
      readParagraphs: (p) => request('docx', { op: 'readParagraphs', path: resolveInside(root, p).rel }, docxTimeoutMs),
      saveAuthorChanges: (p) => request('docx', { op: 'saveAuthorChanges', path: resolveInside(root, p).rel }, docxTimeoutMs),
      replaceParagraph: (p, index, text, expected) => agentDocx(p, { op: 'replaceParagraph', index, text, expected }),
      insertAfter: (p, index, text) => agentDocx(p, { op: 'insertAfter', index, text }),
      addComment: (p, index, text) => agentDocx(p, { op: 'addComment', index, text }),
    },
  };

  // The agent host: created now, and resumePending() finishes before any send/steer/... is accepted.
  let host = null;
  const agentReady = (async () => {
    const h = await createHost({
      folder: root, mode: 'editor', model: getSettings(root).model ?? DEFAULT_MODEL, getPreferences: () => getSettings(root), baseUrl, ui,
      onEvent: (e) => push('editor:agent-event', e),
    });
    host = h;
    if (closed) { await h.dispose(); throw new Error('the editor window is closed'); }
    await h.resumePending();
    return h;
  })();
  agentReady.catch((e) => push('editor:agent-event', { type: 'error', chatId: null, message: `The agent could not start: ${e?.message ?? e}` }));

  async function agent() {
    if (closed) throw new Error('the editor window is closed');
    return agentReady;
  }

  // A save from the window during an agent turn is the author's own write: the host checkpoints it so the turn's
  // Undo keeps it. The file is already written; a failed checkpoint is shown, never hidden.
  async function authorWrote(p) {
    if (!host) return; // no host yet: no turn can be running
    const rel = resolveInside(root, p).rel;
    if (agentDocxWrites.has(rel)) return; // the window saving an agent docx edit
    try {
      await host.noteAuthorWrite(rel);
    } catch (e) {
      push('editor:agent-event', { type: 'error', chatId: null, message: `${rel} was saved, but the agent's checkpoint of your save failed, so Undo turn may revert it: ${e?.message ?? e}` });
    }
  }

  // Pull and Push wait for the agent: a pull during a turn would be reverted by Undo turn.
  function gitAllowed(kind) {
    if (host && host.turnActive()) throw new Error(`${kind} is not available while the agent is working on a turn in this folder (Undo turn would revert what git changes). Wait for the turn to end, or stop it.`);
  }

  return {
    folder: root,
    agentReady,
    reviewEdit: ui.reviewEdit,
    docxBridge: ui.docx, // for the e2e test (main.js exposes sessions only under ZAPISKI_E2E=1)
    _setLastPdf(p) { lastPdf = p; },

    listTree: () => listTree(root),
    createDocument: (name, format) => createDocument(root, name, format),
    readFile: (p) => readFile(root, p),
    writeFile: async (p, text) => { await writeFile(root, p, text); await authorWrote(p); },
    readFileBytes: (p) => readFileBytes(root, p),
    writeFileBytes: async (p, bytes) => { await writeFileBytes(root, p, bytes); await authorWrote(p); },
    mainFiles: () => mainFiles(root),
    bibKeys: () => bibKeys(root),
    citationSources: () => serveJson(fetchFn, `${baseUrl}/api/editor/citation-sources`),
    citationText: async (docid) => {
      const doc = await serveJson(fetchFn, `${baseUrl}/api/document?full=true&ref=${encodeURIComponent(docid)}`);
      if (doc.docid !== docid) throw Error('Source changed. Refresh the citation check.');
      return doc.text;
    },

    watch() {
      if (watcher) return;
      watcher = watchFn(root, { recursive: true }, (event, name) => {
        const rel = name == null ? null : String(name).split(path.sep).join('/');
        if (rel !== null && (rel === '.git' || rel.startsWith('.git/'))) return;
        push('editor:watch', { event, path: rel });
      });
      watcher.on?.('error', (e) => push('editor:watch', { event: 'error', path: null, message: e.message }));
    },

    compile: (main, engine, bufs) => runCompile({ main, engine, buffers: bufs }, 'editor'),
    async forward(file, line) {
      const rel = resolveInside(root, file).rel;
      if (!lastPdf) throw new Error('No PDF yet: compile first.');
      return synctex.forward({ pdfPath: lastPdf, buildSrc: compiler.buildSrc, file: rel, line });
    },
    async inverse(page, x, y) {
      if (!lastPdf) throw new Error('No PDF yet: compile first.');
      const r = await synctex.inverse({ pdfPath: lastPdf, buildSrc: compiler.buildSrc, page, x, y });
      if (!r) return null;
      return { file: resolveInside(root, r.file).rel, line: r.line };
    },

    gitStatus: () => gitsync.status(root),
    gitFetch: () => gitsync.fetch(root),
    commitAndPull: async (opts) => { gitAllowed('Pull'); return gitsync.commitAndPull(root, checkInclude(root, opts)); },
    abortPull: () => gitsync.abortPull(root),
    commitAndPush: async (opts) => { gitAllowed('Push'); return gitsync.commitAndPush(root, checkInclude(root, opts)); },
    agentBusy: async () => (host ? host.turnActive() : false),
    defaultCommitMessage: () => gitsync.DEFAULT_COMMIT_MESSAGE,

    plugins: () => plugins(root),
    configurePlugin: (action,config) => configurePlugin(root,action,config),
    market: marketplace(root,()=>listSkills().map(c=>c.name)),
    listSkills: ()=>listSkills(root),
    readSkill: name=>readSkill(name,root),
    saveSkill: data=>{
      if (listSkills(root).some(c=>c.source&&c.name===data.name)) throw Error('This command belongs to a Pi package.');
      saveSkill(data);
      return listSkills(root);
    }, checkVale,
    pdfAction: action => {
      if (!lastGoodPdf) throw Error('Compile a PDF first.');
      return pdfAction(action, lastGoodPdf);
    },
    agentSend: async (chatId, msg) => (await agent()).send(chatId, {...msg, context:withSkill(msg.context,root,msg.text)}),
    agentSteer: async (chatId, text) => (await agent()).steer(chatId, text),
    agentFollowUp: async (chatId, text, context) => (await agent()).followUp(chatId, text, withSkill(context,root,text)),
    agentStop: async (chatId) => (await agent()).stop(chatId),
    agentUndoEdit: async (chatId, editId) => (await agent()).undoEdit(chatId, editId),
    agentUndoTurn: async (chatId, turnId) => (await agent()).undoTurn(chatId, turnId),
    agentUndoUndo: async (chatId, undoId) => (await agent()).undoUndo(chatId, undoId),

    literatureDocuments: async () => {
      const collections = await serveJson(fetchFn, baseUrl + '/api/collections');
      const groups = await Promise.all(collections.map(async ({ name }) => {
        const docs = await serveJson(fetchFn, baseUrl + '/api/collections/' + encodeURIComponent(name) + '/documents');
        return docs.map(({ docid, citekey, label, title }) => ({ docid, collection: name, citekey, label: label || title || docid }));
      }));
      return groups.flat();
    },
    corpora: async () => (await serveJson(fetchFn, `${baseUrl}/api/corpora`))
      .map(({ key, name, papers }) => ({ key, name, papers })),
    chats: () => serveJson(fetchFn, `${baseUrl}/api/editor/chats?folder=${encodeURIComponent(root)}`),
    loadChat: (id) => serveJson(fetchFn, `${baseUrl}/api/editor/chats/${encodeURIComponent(id)}`),

    async convert(p, to) {
      const rel = resolveInside(root, p).rel;
      if (!CONVERT_TARGETS.includes(to)) throw new Error(`convert target must be md, tex or docx; got ${JSON.stringify(to)}`);
      return convertFn(root, rel, to);
    },

    retrievalModels: () => serveJson(fetchFn, baseUrl + '/api/editor/models'),
    retrievalJob: id => serveJson(fetchFn, baseUrl + '/api/jobs/' + encodeURIComponent(id)),
    setRetrievalModels: async patch => {
      const res = await fetchFn(baseUrl + '/api/editor/models', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch),
      });
      const data = await res.json();
      if (!res.ok) throw Error(data.error || 'Could not save retrieval models');
      return data;
    },
    piOptions: async () => (await agent()).preferences(),
    settingsGet: () => getSettings(root),
    settingsSet: (patch) => setSettings(root, patch),

    // The window reports its dirty buffers (text) and their removal (null) so the agent sees unsaved edits.
    bufferUpdate(p, text) {
      const rel = resolveInside(root, p).rel;
      if (text === null || text === undefined) buffers.delete(rel);
      else if (typeof text === 'string') buffers.set(rel, text);
      else throw new Error(`buffer ${p} is not text`);
    },

    // Crash recovery of unsaved buffers (paths checked inside the folder by recovery.mjs).
    recoverySave: (p, text) => saveRecovery(root, p, text),
    recoveryList: () => listRecovery(root),
    recoveryClear: (p) => clearRecovery(root, p),

    reply(id, { ok, value, error } = {}) {
      const r = pending.get(id);
      if (!r) return;
      pending.delete(id);
      if (ok) r.resolve(value); else r.reject(new Error(error ?? 'the editor window refused the request'));
    },

    async dispose() {
      if (closed) return;
      closed = true;
      for (const { reject } of pending.values()) reject(new Error('the editor window is closed'));
      pending.clear();
      try { watcher?.close(); } catch { /* already closed */ }
      try { compiler.cancel?.(); } catch { /* nothing running */ }
      const h = host ?? await agentReady.catch(() => null);
      if (h) await h.dispose();
    },
  };
}

// Names of the session methods the window may call (main.js registers one 'editor:<name>' channel for each).
export const BRIDGE_METHODS = [
  'listTree', 'createDocument', 'readFile', 'writeFile', 'readFileBytes', 'writeFileBytes', 'mainFiles', 'bibKeys', 'citationSources', 'citationText', 'watch',
  'compile', 'forward', 'inverse', 'gitStatus', 'gitFetch', 'commitAndPull', 'abortPull', 'commitAndPush',
  'defaultCommitMessage', 'agentBusy', 'agentSend', 'agentSteer', 'agentFollowUp', 'agentStop', 'agentUndoEdit', 'agentUndoTurn', 'agentUndoUndo',
  'market', 'plugins', 'configurePlugin', 'listSkills', 'readSkill', 'saveSkill', 'checkVale', 'pdfAction',
  'literatureDocuments', 'corpora', 'chats', 'loadChat', 'convert', 'retrievalModels', 'retrievalJob', 'setRetrievalModels', 'piOptions', 'settingsGet', 'settingsSet', 'bufferUpdate', 'recoverySave', 'recoveryList', 'recoveryClear', 'reply',
];
