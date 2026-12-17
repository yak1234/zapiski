// Reader window: opens the editor, picks library folders and resolves dropped files.
// Editor window (started with --zapiski-editor): exposes window.zapiskiEditor, the bridge to the main process for
// one opened folder. Each window gets only its own API.
const { contextBridge, ipcRenderer, webUtils } = require("electron");

// A covered native view can still appear in macOS accessibility navigation.
// Keep its DOM and scroll offsets intact while excluding it from focus and VoiceOver.
if (process.isMainFrame) {
  const initialTheme = process.argv.find(arg => arg.startsWith('--zapiski-theme='));
  if (initialTheme) {
    const apply = () => { document.documentElement.dataset.theme = initialTheme.split('=')[1]; };
    if (document.documentElement) apply();
    else {
      const observer = new MutationObserver(() => {
        if (document.documentElement) { observer.disconnect(); apply(); }
      });
      observer.observe(document, {childList:true});
    }
  }
  let visible = true;
  const update = () => {
    if (document.documentElement) document.documentElement.inert = !visible;
  };
  ipcRenderer.on("workspace-visible", (_event, value) => { visible = value; update(); });
  window.addEventListener("DOMContentLoaded", update, { once: true });
}

const onSettings = cb => {
  ipcRenderer.on("app-settings", (_event, prefs) => cb(prefs));
};
const editorArg = process.argv.find((a) => a.startsWith("--zapiski-folder="));

if (!process.argv.includes("--zapiski-editor") || !editorArg) {
  contextBridge.exposeInMainWorld("zapiskiDesktop", {
    onSettings,
    settings: {
      openRouter: (action, value) => ipcRenderer.invoke("openrouter-key", action, value),
      get: () => ipcRenderer.invoke("library-settings"),
      set: patch => ipcRenderer.invoke("library-settings", patch),
    },
    recentProjects: () => ipcRenderer.invoke("open-editor", "recent"),
    openRecent: folder => ipcRenderer.invoke("open-editor", "recent", folder),
    openEditor: (choose = false) => ipcRenderer.invoke("open-editor", choose),
    onTab: cb => ipcRenderer.on("library-tab", (_event, tab) => cb(tab)),
    pickFolder: () => ipcRenderer.invoke("pick-folder"),
    pathForFile: (file) => webUtils.getPathForFile(file),
  });
} else {
  const call = (name, ...args) => ipcRenderer.invoke(`editor:${name}`, ...args);
  // Subscribe to a main-process push; returns a function that unsubscribes. The IPC event never reaches the page.
  const on = (channel, cb) => {
    const listener = (_event, payload) => cb(payload);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  };

  // Requests from the main process that the page answers (the agent's open_file tool).
  const requestHandlers = {};
  ipcRenderer.on("editor:request", async (_event, { id, kind, payload }) => {
    const handler = requestHandlers[kind];
    if (!handler) {
      call("reply", id, { ok: false, error: `the editor window has no handler for ${kind}` });
      return;
    }
    try {
      call("reply", id, { ok: true, value: await handler(payload) });
    } catch (e) {
      call("reply", id, { ok: false, error: String((e && e.message) || e) });
    }
  });

  contextBridge.exposeInMainWorld("zapiskiEditor", {
    folder: editorArg.slice("--zapiski-folder=".length),
    // true only in a ZAPISKI_SCREENSHOT run (main.js): the page then exposes a debug hook for the agent panel.
    screenshot: process.argv.includes("--zapiski-screenshot"),

    showLibrary: tab => ipcRenderer.invoke("show-library", tab),
    createDocument: (name, format) => call("createDocument", name, format),
    listTree: () => call("listTree"),
    readFile: (p) => call("readFile", p),
    writeFile: (p, text) => call("writeFile", p, text),
    readFileBytes: (p) => call("readFileBytes", p),
    writeFileBytes: (p, bytes) => call("writeFileBytes", p, bytes),
    watch: (cb) => { const off = on("editor:watch", cb); call("watch"); return off; },

    compile: (main, engine, buffers) => call("compile", main, engine, buffers),
    onCompile: (cb) => on("editor:compile", cb),
    forward: (file, line) => call("forward", file, line),
    inverse: (page, x, y) => call("inverse", page, x, y),
    mainFiles: () => call("mainFiles"),
    bibKeys: () => call("bibKeys"),
    citationSources: () => call("citationSources"),
    citationText: (id) => call("citationText", id),

    gitStatus: () => call("gitStatus"),
    gitFetch: () => call("gitFetch"),
    commitAndPull: (opts) => call("commitAndPull", opts),
    abortPull: () => call("abortPull"),
    commitAndPush: (opts) => call("commitAndPush", opts),
    defaultCommitMessage: () => call("defaultCommitMessage"),
    agentBusy: () => call("agentBusy"),

    market: (action,args) => call("market",action,args),
    plugins: () => call("plugins"),
    configurePlugin: (action,config) => call("configurePlugin",action,config),
    listSkills: () => call("listSkills"),
    readSkill: name => call("readSkill", name),
    saveSkill: skill => call("saveSkill", skill),
    checkVale: args => call("checkVale", args),
    pdfAction: action => call("pdfAction", action),
    agentSend: (chatId, msg) => call("agentSend", chatId, msg),
    agentSteer: (chatId, text) => call("agentSteer", chatId, text),
    agentFollowUp: (chatId, text, context) => call("agentFollowUp", chatId, text, context),
    agentStop: (chatId) => call("agentStop", chatId),
    agentUndoEdit: (chatId, editId) => call("agentUndoEdit", chatId, editId),
    agentUndoTurn: (chatId, turnId) => call("agentUndoTurn", chatId, turnId),
    agentUndoUndo: (chatId, undoId) => call("agentUndoUndo", chatId, undoId),
    onAgentEvent: (cb) => on("editor:agent-event", cb),
    literatureDocuments: () => call("literatureDocuments"),
    corpora: () => call("corpora"),
    chats: () => call("chats"),
    loadChat: (id) => call("loadChat", id),

    // Dirty buffers: the page reports them (text, or null once saved/closed) so the agent reads unsaved edits;
    // the agent's edits to a dirty buffer come back through onBufferSet. onOpenFile answers the agent's open_file.
    updateBuffer: (p, text) => call("bufferUpdate", p, text),
    onBufferSet: (cb) => on("editor:buffer-set", cb),
    onReviewEdit: (cb) => { requestHandlers.reviewEdit = cb; },
    onReviewCancel: (cb) => on("editor:review-cancel", cb),
    onOpenFile: (cb) => { requestHandlers.openFile = cb; return () => { if (requestHandlers.openFile === cb) delete requestHandlers.openFile; }; },
    // The agent's docx tools: {op, path, ...args} → the ONLYOFFICE plugin's result (editor/main.js onDocxRequest).
    onDocxRequest: (cb) => { requestHandlers.docx = cb; return () => { if (requestHandlers.docx === cb) delete requestHandlers.docx; }; },

    // Crash recovery: unsaved buffers kept under ~/.cache/zapiski/recovery/<folder hash>/ until saved.
    recoverySave: (p, text) => call("recoverySave", p, text),
    recoveryList: () => call("recoveryList"),
    recoveryClear: (p) => call("recoveryClear", p),

    convert: (p, to) => call("convert", p, to),
    retrievalModels: () => call("retrievalModels"),
    retrievalJob: id => call("retrievalJob", id),
    setRetrievalModels: patch => call("setRetrievalModels", patch),
    piOptions: () => call("piOptions"),
    onSettings,
    settings: {
      openRouter: (action, value) => ipcRenderer.invoke("openrouter-key", action, value),
      get: () => call("settingsGet"),
      set: (patch) => call("settingsSet", patch),
    },
  });
}
