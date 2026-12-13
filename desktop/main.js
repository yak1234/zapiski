// Zapiski desktop: starts `zapiski serve` on a free local port and shows the app in a window.
const { app, BrowserWindow, dialog, ipcMain, shell } = require("electron");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

let server = null;
let serverUrl = null;
let win = null;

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
    server = spawn(bin, ["serve", "--port", "0"], {
      env: { ...process.env, PATH: `${path.join(os.homedir(), ".local/bin")}:/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || ""}` },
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

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 900,
    minHeight: 600,
    title: "Zapiski",
    titleBarStyle: "hiddenInset",
    backgroundColor: "#F4F3EF",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadURL(serverUrl);
  // Stay on the local app; web links (http/https only) open in the default browser, nothing else is opened.
  const openOutside = (url) => { if (/^https?:\/\//i.test(url)) shell.openExternal(url); };
  win.webContents.on("will-navigate", (e, url) => {
    if (!url.startsWith(serverUrl)) { e.preventDefault(); openOutside(url); return; }
    // Same origin: only the app's own page ("/", hash changes included) may load, never a path such as /docs/x.md.
    let path = "/";
    try { path = new URL(url).pathname; } catch { e.preventDefault(); return; }
    if (path !== "/") e.preventDefault();
  });
  win.webContents.setWindowOpenHandler(({ url }) => { openOutside(url); return { action: "deny" }; });
}

ipcMain.handle("pick-folder", async () => {
  const res = await dialog.showOpenDialog(win, { title: "Add a folder to Zapiski", properties: ["openDirectory"] });
  return res.canceled ? null : res.filePaths[0];
});

app.whenReady().then(async () => {
  try {
    serverUrl = await startServer();
  } catch (err) {
    dialog.showErrorBox("Zapiski could not start", `${err.message}\n\nCheck that zapiski is installed (uv tool install --editable ~/Documents/qmd).`);
    app.quit();
    return;
  }
  createWindow();
  // ZAPISKI_SCREENSHOT=/path.png: save a picture of the window once loaded, then quit (used to check the UI).
  if (process.env.ZAPISKI_SCREENSHOT) {
    win.webContents.once("did-finish-load", async () => {
      const js = process.env.ZAPISKI_SCREENSHOT_JS;
      if (js) await win.webContents.executeJavaScript(js).catch((e) => console.error(e));
      await new Promise((r) => setTimeout(r, Number(process.env.ZAPISKI_SCREENSHOT_WAIT || 2500)));
      const img = await win.webContents.capturePage();
      fs.writeFileSync(process.env.ZAPISKI_SCREENSHOT, img.toPNG());
      app.quit();
    });
  }
  app.on("activate", () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
app.on("before-quit", () => { if (server) server.kill("SIGTERM"); });
