// Reader window: gives the page two desktop abilities, the native folder picker and the path of a dropped folder.
// Editor window (started with --zapiski-editor): exposes window.zapiskiEditor, the bridge to the main process for
// one opened folder. Each window gets only its own API.
const { contextBridge, ipcRenderer, webUtils } = require("electron");

const editorArg = process.argv.find((a) => a.startsWith("--zapiski-folder="));

if (!process.argv.includes("--zapiski-editor") || !editorArg) {
  contextBridge.exposeInMainWorld("zapiskiDesktop", {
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

    gitStatus: () => call("gitStatus"),
    gitFetch: () => call("gitFetch"),
    commitAndPull: (opts) => call("commitAndPull", opts),
    abortPull: () => call("abortPull"),
    commitAndPush: (opts) => call("commitAndPush", opts),
    defaultCommitMessage: () => call("defaultCommitMessage"),
    agentBusy: () => call("agentBusy"),

    agentSend: (chatId, msg) => call("agentSend", chatId, msg),
    agentSteer: (chatId, text) => call("agentSteer", chatId, text),
    agentFollowUp: (chatId, text, context) => call("agentFollowUp", chatId, text, context),
    agentStop: (chatId) => call("agentStop", chatId),
    agentUndoEdit: (chatId, editId) => call("agentUndoEdit", chatId, editId),
    agentUndoTurn: (chatId, turnId) => call("agentUndoTurn", chatId, turnId),
    agentUndoUndo: (chatId, undoId) => call("agentUndoUndo", chatId, undoId),
    onAgentEvent: (cb) => on("editor:agent-event", cb),
    chats: () => call("chats"),
    loadChat: (id) => call("loadChat", id),

    // Dirty buffers: the page reports them (text, or null once saved/closed) so the agent reads unsaved edits;
    // the agent's edits to a dirty buffer come back through onBufferSet. onOpenFile answers the agent's open_file.
    updateBuffer: (p, text) => call("bufferUpdate", p, text),
    onBufferSet: (cb) => on("editor:buffer-set", cb),
    onOpenFile: (cb) => { requestHandlers.openFile = cb; return () => { if (requestHandlers.openFile === cb) delete requestHandlers.openFile; }; },
    // The agent's docx tools: {op, path, ...args} → the ONLYOFFICE plugin's result (editor/main.js onDocxRequest).
    onDocxRequest: (cb) => { requestHandlers.docx = cb; return () => { if (requestHandlers.docx === cb) delete requestHandlers.docx; }; },

    // Crash recovery: unsaved buffers kept under ~/.cache/zapiski/recovery/<folder hash>/ until saved.
    recoverySave: (p, text) => call("recoverySave", p, text),
    recoveryList: () => call("recoveryList"),
    recoveryClear: (p) => call("recoveryClear", p),

    convert: (p, to) => call("convert", p, to),
    settings: {
      get: () => call("settingsGet"),
      set: (patch) => call("settingsSet", patch),
    },
  });
}
