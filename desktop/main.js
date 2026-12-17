// Zapiski desktop: starts `zapiski serve` on a free local port and shows the app in a window.
// Each writing folder keeps an isolated renderer in the same window as the library. Its main-process
// side lives in src/ipc.mjs (ESM, loaded with import()).
const { app, BrowserWindow, WebContentsView, Menu, dialog, ipcMain, protocol, session: electronSession, shell } = require("electron");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

let keyStore;
let server = null;
let serverUrl = null;
let win = null;
let library = null;
let lastEditor = null;
let active = null;
const views = new Set();
let preferences;
let ipcMod = null; // src/ipc.mjs
let ooMod = null; // src/onlyoffice.mjs
let recentMod = null; // src/recent.mjs
const editors = new Map(); // folder real path → {page, session}
const editorSessions = new Map(); // webContents id → session
const EDITOR_INDEX = path.join(__dirname, "editor", "index.html");
const EDITOR_INDEX_URL = pathToFileURL(EDITOR_INDEX);
let resolveServerReady;
const serverReady = new Promise((r) => { resolveServerReady = r; });

// Tests (ZAPISKI_USER_DATA): their own profile, so they never hand their folder to a running Zapiski and never
// touch its recent list or storage. Set before the single-instance lock, which is keyed by this directory.
if (process.env.ZAPISKI_USER_DATA) app.setPath("userData", process.env.ZAPISKI_USER_DATA);
// Hidden windows (ZAPISKI_SCREENSHOT, or ZAPISKI_HIDDEN=1 for tests): nothing appears on screen.
const HIDDEN = !!process.env.ZAPISKI_SCREENSHOT || process.env.ZAPISKI_HIDDEN === "1";
// Hidden runs never activate the app either: no Dock icon, no menu bar, no focus taken from what the user is doing.
// Set before the app is ready and before any window; repeated once ready (macOS applies it to the running app).
const stayInBackground = () => {
  if (!HIDDEN || process.platform !== "darwin") return;
  try { app.setActivationPolicy("accessory"); } catch { /* not yet available */ }
  try { app.dock?.hide(); } catch { /* not yet available */ }
};
stayInBackground();

// ONLYOFFICE (Word files) is served from its own origin, zapiski-oo://onlyoffice (src/onlyoffice.mjs; the scheme
// name is repeated here because privileges must be registered before the app is ready, before ESM loads).
protocol.registerSchemesAsPrivileged([{
  scheme: "zapiski-oo",
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, codeCache: true },
}]);

// One app process: `zapiski edit` starts a second one (open -n), which hands its folder over and quits.
const firstEditArg = (() => {
  const i = process.argv.findIndex((a) => a === "--edit" || a.startsWith("--edit="));
  if (i < 0) return null;
  const a = process.argv[i];
  return a.startsWith("--edit=") ? a.slice(7) || null : (process.argv[i + 1] || null);
})();
const gotLock = app.requestSingleInstanceLock({ editFolder: firstEditArg });
if (!gotLock) app.quit();

// GUI apps on macOS don't inherit the shell PATH, so look for zapiski in the usual places.
function findZapiski() {
  const candidates = [
    process.env.ZAPISKI_BIN,
    path.join(os.homedir(), ".local/bin/zapiski"),
    "/opt/homebrew/bin/zapiski",
    "/usr/local/bin/zapiski",
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) || "zapiski";
}

function startServer() {
  return new Promise((resolve, reject) => {
    const bin = findZapiski();
    const env = { ...process.env, PATH: `${path.join(os.homedir(), ".local/bin")}:/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || ""}` };
    // Tests: the app keeps its caches and settings in a temporary folder (ZAPISKI_CACHE_DIR / ZAPISKI_CONFIG_DIR)
    // while `zapiski serve` may still read the user's literature index (ZAPISKI_SERVE_CACHE_DIR / _CONFIG_DIR).
    if (process.env.ZAPISKI_SERVE_CACHE_DIR) env.ZAPISKI_CACHE_DIR = process.env.ZAPISKI_SERVE_CACHE_DIR;
    if (process.env.ZAPISKI_SERVE_CONFIG_DIR) env.ZAPISKI_CONFIG_DIR = process.env.ZAPISKI_SERVE_CONFIG_DIR;
    server = spawn(bin, ["serve", "--port", "0"], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    const timer = setTimeout(() => reject(new Error(`zapiski serve did not start within 30 s.\n${stderr}`)), 30000);
    server.stdout.on("data", (buf) => {
      const m = String(buf).match(/ZAPISKI_SERVE_READY (http:\/\/127\.0\.0\.1:\d+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    server.stderr.on("data", (buf) => { stderr += String(buf); process.stderr.write(buf); });
    server.on("error", (err) => { clearTimeout(timer); reject(new Error(`Could not run ${bin}: ${err.message}`)); });
    server.on("exit", (code) => {
      clearTimeout(timer);
      if (!serverUrl) reject(new Error(`zapiski serve exited (code ${code}).\n${stderr}`));
      server = null;
    });
  });
}

// The first page owns the native window (including direct --edit launches).
// Later pages are sibling surfaces over it with separate preloads and IPC scopes.
function makePage(title, options = {}) {
  let theme = 'system';
  try { theme = preferences.getAppSettings().theme || 'system'; }
  catch (err) { console.error(err.message); }
  const background = {helix:'#19203a', nord:'#2e3440', dark:'#1b1b1a'}[theme] || '#F4F3EF';
  const webPreferences = {
    preload: path.join(__dirname, "preload.js"),
    contextIsolation: true, nodeIntegration: false, sandbox: true,
    ...options,
    additionalArguments: [...(options.additionalArguments || []), '--zapiski-theme=' + theme],
  };
  let view = null;
  if (!win) {
    win = new BrowserWindow({
      show: !HIDDEN, width: 1440, height: 920, minWidth: 900, minHeight: 600,
      title, titleBarStyle: "hiddenInset", backgroundColor: background, webPreferences,
    });
    win.on("resize", () => { if (active?.view) sizeView(active.view); });
    win.on("page-title-updated", event => event.preventDefault());
    win.on("close", () => {
      for (const child of views) child.webContents.close({ waitForBeforeUnload: true });
    });
    win.on("closed", () => {
      views.clear();
      win = library = active = lastEditor = null;
    });
  } else {
    view = new WebContentsView({ webPreferences });
    view.setBackgroundColor(background);
    views.add(view);
    view.setVisible(false);
    sizeView(view);
  }
  const webContents = (view || win).webContents;
  return { title, view, webContents };
}

function sizeView(view) {
  const [width, height] = win.getContentSize();
  view.setBounds({ x: 0, y: 0, width, height });
}

function display(page) {
  if (active && active !== page) {
    active.webContents.send("workspace-visible", false);
    if (active.view) win.contentView.removeChildView(active.view);
  }
  if (page.view && active !== page) win.contentView.addChildView(page.view);
  if (page.webContents.getURL()) page.webContents.send("workspace-visible", true);
  active = page;
  if (page.view) {
    sizeView(page.view);
    page.view.setVisible(true);
  }
  win.setTitle(page.title);
  if (!HIDDEN) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
  page.webContents.focus();
}

function createWindow() {
  if (!library) {
    library = makePage("Zapiski");
    configureLibrary(library.webContents);
    screenshotOnce(library);
    library.webContents.loadURL(serverUrl);
  }
  display(library);
}

function configureLibrary(contents) {
  // Stay on the local app; web links (http/https only) open in the default browser, nothing else is opened.
  const openOutside = (url) => { if (/^https?:\/\//i.test(url)) shell.openExternal(url); };
  contents.on("will-navigate", (e, url) => {
    if (!url.startsWith(serverUrl)) { e.preventDefault(); openOutside(url); return; }
    // Same origin: only the app's own page ("/", hash changes included) may load, never a path such as /docs/x.md.
    let path = "/";
    try { path = new URL(url).pathname; } catch { e.preventDefault(); return; }
    if (path !== "/") e.preventDefault();
  });
  contents.setWindowOpenHandler(({ url }) => { openOutside(url); return { action: "deny" }; });
}

// Web links (http/https only) open in the default browser; nothing else is opened.
function openOutside(url) { if (/^https?:\/\//i.test(url)) shell.openExternal(url); }

async function openEditor(folder) {
  await serverReady;
  let real;
  try {
    real = fs.realpathSync.native(path.resolve(folder));
    if (!fs.statSync(real).isDirectory()) throw new Error("This is not a folder.");
  } catch (err) {
    dialog.showErrorBox("Zapiski could not open the folder", `${folder}\n\n${err.message}`);
    return;
  }
  const open = editors.get(real);
  if (open) { lastEditor = open.page; display(lastEditor); return; }
  try { recentMod.addRecent(real); } catch (err) { dialog.showErrorBox("Zapiski could not update recent folders", err.message); }
  const page = makePage(`${path.basename(real)} — Zapiski`, {
    backgroundThrottling: !HIDDEN,
    additionalArguments: ["--zapiski-editor", `--zapiski-folder=${real}`, ...(process.env.ZAPISKI_SCREENSHOT ? ["--zapiski-screenshot"] : [])],
  });
  const contents = page.webContents;
  const wcId = contents.id;
  // Target this editor even when it is a child view over the library.
  contents.on("context-menu", (_event, { selectionText, isEditable, editFlags }) => {
    if (!selectionText && !isEditable) return;
    const items = [];
    if (isEditable) items.push({ label: "Cut", enabled: editFlags.canCut, click: () => contents.cut() });
    items.push({ label: "Copy", enabled: editFlags.canCopy, click: () => contents.copy() });
    if (isEditable) items.push({ label: "Paste", enabled: editFlags.canPaste, click: () => contents.paste() });
    Menu.buildFromTemplate(items).popup({ window: win });
  });
  const session = ipcMod.createEditorSession({
    folder: real,
    baseUrl: serverUrl,
    async pdfAction(action, {file, bytes}) {
      if (action === "open") {
        const err = await shell.openPath(file);
        if (err) throw Error(err);
      } else if (action === "save") {
        const result = await dialog.showSaveDialog(win, { defaultPath:path.basename(file), filters:[{name:"PDF",extensions:["pdf"]}] });
        if (!result.canceled && result.filePath) await fs.promises.writeFile(result.filePath, bytes);
      }
    },
    send: (channel, payload) => { if (!contents.isDestroyed()) contents.send(channel, payload); },
  });
  editors.set(real, { page, session });
  buildMenu();
  editorSessions.set(wcId, session);
  contents.on("destroyed", () => {
    editorSessions.delete(wcId);
    if (editors.get(real)?.page === page) editors.delete(real);
    if (win && !win.isDestroyed()) buildMenu();
    session.dispose().catch((err) => console.error(`Closing the editor for ${real}: ${err.message}`));
  });

  // The editor window only ever shows editor/index.html; every other navigation is refused.
  const isEditorPage = (url) => {
    try { const u = new URL(url); return u.protocol === "file:" && u.pathname === EDITOR_INDEX_URL.pathname; } catch { return false; }
  };
  const guard = (e, url) => { if (!isEditorPage(url)) { e.preventDefault(); openOutside(url); } };
  contents.on("will-navigate", guard);
  contents.on("will-redirect", guard);
  contents.on("will-attach-webview", (e) => e.preventDefault());
  contents.setWindowOpenHandler(({ url }) => { openOutside(url); return { action: "deny" }; });
  lastEditor = page;
  display(page);
  screenshotOnce(page);
  contents.loadFile(EDITOR_INDEX, { query: { folder: real } });
}

// ZAPISKI_SCREENSHOT=/path.png: save a picture of the first window (reader, or editor with --edit) once loaded,
// then quit (used to check the UI). The window stays hidden while it is taken.
let screenshotTaken = false;
function screenshotOnce(w) {
  if (!process.env.ZAPISKI_SCREENSHOT || screenshotTaken) return;
  screenshotTaken = true;
  // Never left running: quit after 60 s even if the page or the capture hangs.
  setTimeout(() => { console.error("ZAPISKI_SCREENSHOT: timed out after 60 s"); app.exit(1); }, 60000).unref?.();
  w.webContents.on("console-message", (e) => console.log(`[page] ${e.message}`));
  w.webContents.once("did-finish-load", async () => {
    const js = process.env.ZAPISKI_SCREENSHOT_JS;
    if (js) await w.webContents.executeJavaScript(js).catch((e) => console.error(e));
    await new Promise((r) => setTimeout(r, Number(process.env.ZAPISKI_SCREENSHOT_WAIT || 2500)));
    const img = await w.webContents.capturePage();
    fs.writeFileSync(process.env.ZAPISKI_SCREENSHOT, img.toPNG());
    app.quit();
  });
}

async function pickAndOpenFolder() {
  const res = await dialog.showOpenDialog(BrowserWindow.getFocusedWindow() || undefined, {
    title: "Open a folder in the Zapiski editor",
    message: "Choose or create a folder for your LaTeX, Markdown or Word documents.",
    prompt: "Open in Editor",
    properties: ["openDirectory", "createDirectory"],
  });
  if (!res.canceled && res.filePaths[0]) await openEditor(res.filePaths[0]);
}

function publishSettings(sender) {
  const prefs = preferences.getAppSettings();
  for (const page of [library, ...Array.from(editors.values(), e => e.page)]) {
    const wc = page?.webContents;
    if (wc && wc !== sender && !wc.isDestroyed()) wc.send("app-settings", prefs);
  }
}

ipcMain.handle("openrouter-key", (event, action, value) => {
  const frame = event.senderFrame;
  if (!frame || frame !== event.sender.mainFrame) throw Error("Unknown settings frame");
  const url = new URL(frame.url);
  const editorPage = editorSessions.has(event.sender.id) && url.protocol === "file:" && url.pathname === EDITOR_INDEX_URL.pathname;
  const libraryPage = event.sender === library?.webContents && url.origin === serverUrl && url.pathname === "/";
  if (!editorPage && !libraryPage) throw Error("Unknown settings page");
  return keyStore.keySettings(action, value);
});

ipcMain.handle("library-settings", (event, patch) => {
  if (!library || event.sender !== library.webContents ||
      event.senderFrame !== event.sender.mainFrame || new URL(event.senderFrame.url).origin !== serverUrl)
    throw Error("Unknown library page");
  if (patch === undefined) return preferences.getAppSettings();
  const saved = preferences.setAppSettings(patch);
  publishSettings(event.sender);
  return saved;
});

ipcMain.handle("open-editor", (event, choose, recent) => {
  if (!library || event.sender !== library.webContents ||
      event.senderFrame !== library.webContents.mainFrame || new URL(event.senderFrame.url).origin !== serverUrl)
    throw new Error("Only the library can open the folder picker");
  if (choose === "recent") {
    const paths = recentMod.readRecent();
    if (recent === undefined) return paths.slice(0, 5);
    if (!paths.includes(recent)) throw new Error("This project is no longer in Open Recent.");
    return openEditor(recent).then(() => undefined);
  }
  if (!choose && lastEditor) return display(lastEditor);
  return pickAndOpenFolder();
});

ipcMain.handle("show-library", (event, tab) => {
  if (!editorSessions.has(event.sender.id) || event.senderFrame !== event.sender.mainFrame ||
      !event.senderFrame.url.startsWith(EDITOR_INDEX_URL.href)) throw new Error("Unknown editor");
  if (!["reader","search","nlp","collections"].includes(tab)) throw new Error("Unknown tab");
  createWindow();
  const contents = library.webContents;
  const navigate = () => contents.send("library-tab", tab);
  if (contents.isLoadingMainFrame()) contents.once("did-finish-load", navigate);
  else navigate();
});

function buildMenu() {
  let recentItems;
  try {
    const list = recentMod.readRecent();
    recentItems = list.length
      ? list.map((f) => ({ label: f, click: () => openEditor(f) }))
      : [{ label: "No Recent Folders", enabled: false }];
    recentItems.push({ type: "separator" }, {
      label: "Clear Menu",
      enabled: list.length > 0,
      click: () => { recentMod.clearRecent(); buildMenu(); },
    });
  } catch (err) {
    recentItems = [{ label: `Could not read recent folders: ${err.message}`, enabled: false }];
  }
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { role: "appMenu" },
    {
      label: "File",
      submenu: [
        { label: "Open Folder…", accelerator: "CmdOrCtrl+O", click: () => pickAndOpenFolder() },
        { label: "Open Recent", submenu: recentItems },
        ...(editors.size > 1 ? [{
          label: "Open Writing Folders",
          submenu: [...editors.keys()].map(folder => ({ label: folder, click: () => openEditor(folder) })),
        }] : []),
        { type: "separator" },
        { role: "close" },
      ],
    },
    { role: "editMenu" },
    { role: "viewMenu" },
    { role: "windowMenu" },
  ]));
}

// window.zapiskiEditor calls: one channel per bridge method, routed to the calling window's session.
function registerEditorIpc() {
  for (const name of ipcMod.BRIDGE_METHODS) {
    ipcMain.handle(`editor:${name}`, (event, ...args) => {
      const session = editorSessions.get(event.sender.id);
      const frameUrl = event.senderFrame ? event.senderFrame.url : "";
      if (!session || !frameUrl.startsWith(EDITOR_INDEX_URL.href)) throw new Error("not an editor window");
      const value = session[name](...args);
      if (name === "settingsSet") publishSettings(event.sender);
      return value;
    });
  }
}

app.on("second-instance", (_event, argv, _cwd, additionalData) => {
  const folder = (additionalData && additionalData.editFolder) || (ipcMod && ipcMod.editFolderFromArgv(argv));
  if (folder) { openEditor(folder); return; }
  const any = BrowserWindow.getAllWindows()[0];
  if (any && !HIDDEN) { if (any.isMinimized()) any.restore(); any.focus(); }
});

ipcMain.handle("pick-folder", async () => {
  const res = await dialog.showOpenDialog(win, { title: "Add a folder to Zapiski", properties: ["openDirectory"] });
  return res.canceled ? null : res.filePaths[0];
});

app.whenReady().then(async () => {
  stayInBackground();
  if (!gotLock) return;
  try {
    // Launched from Finder the inherited PATH is minimal; git, latexmk, synctex and the agent's shell commands all
    // use this PATH. Set before ipc.mjs loads, since gitsync takes its environment when it is imported.
    const { buildPath } = await import(pathToFileURL(path.join(__dirname, "src", "latex", "compile.mjs")).href);
    process.env.PATH = buildPath();
    keyStore = await import(pathToFileURL(path.join(__dirname, "src", "openrouter-key.mjs")).href);
    keyStore.initializeKeyStore(require("electron").safeStorage, app.getPath("userData"));
    ipcMod = await import(pathToFileURL(path.join(__dirname, "src", "ipc.mjs")).href);
    preferences = await import(pathToFileURL(path.join(__dirname, "src", "settings.mjs")).href);
    recentMod = await import(pathToFileURL(path.join(__dirname, "src", "recent.mjs")).href);
    ooMod = await import(pathToFileURL(path.join(__dirname, "src", "onlyoffice.mjs")).href);
  } catch (err) {
    dialog.showErrorBox("Zapiski could not start", `Loading the editor modules failed:\n${err.stack || err.message}`);
    app.quit();
    return;
  }
  registerEditorIpc();
  protocol.handle(ooMod.ONLYOFFICE_SCHEME, (req) => ooMod.serveOnlyoffice(req.url));
  // Fully offline: any request leaving the machine from an ONLYOFFICE frame is cancelled (its CSP already allows
  // no network; this catches anything that slips past it) and reported on stderr.
  electronSession.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    let frameUrl = "";
    try { frameUrl = details.frame ? details.frame.url : ""; } catch { /* frame gone */ }
    const cancel = ooMod.isBlockedRequest({ url: details.url, frameUrl, referrer: details.referrer });
    if (cancel) console.error(`Blocked a network request from ONLYOFFICE: ${details.url}`);
    callback({ cancel });
  });
  // E2E tests only: the editor sessions by folder, so a test can call the agent's tools directly.
  if (process.env.ZAPISKI_E2E === "1") {
    globalThis.__zapiskiE2E = {
      session: (folder) => editors.get(fs.realpathSync.native(folder))?.session,
      import: (url) => import(url), // Playwright's evaluate cannot import() itself
      serverUrl: () => serverUrl, // the local zapiski serve (a test removes the chats it saved)
    };
  }
  try {
    serverUrl = await startServer();
  } catch (err) {
    dialog.showErrorBox("Zapiski could not start", `${err.message}\n\nTo install the Zapiski command-line tool, run “uv tool install --editable .” from the repository root. If already installed, set ZAPISKI_BIN to its executable path and retry.`);
    app.quit();
    return;
  }
  resolveServerReady();
  buildMenu();
  const editFolder = ipcMod.editFolderFromArgv(process.argv);
  if (editFolder) openEditor(editFolder);
  else createWindow();
  app.on("activate", () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
app.on("before-quit", () => {
  // Editor sessions are disposed without holding up the quit: dispose() stops the agent's running commands and
  // latexmk synchronously before its first await; the agent journal is crash-safe and resumes on the next open.
  for (const { session } of editors.values()) {
    session.dispose().catch((err) => console.error(`Closing an editor session: ${err.message}`));
  }
  if (server) server.kill("SIGTERM");
});
