// QMD desktop: starts `qmd serve` on a free local port and shows the app in a window.
const { app, BrowserWindow, dialog, ipcMain, shell } = require("electron");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

let server = null;
let serverUrl = null;
let win = null;

// GUI apps on macOS don't inherit the shell PATH, so look for qmd in the usual places.
function findQmd() {
  const candidates = [
    process.env.QMD_BIN,
    path.join(os.homedir(), ".local/bin/qmd"),
    "/opt/homebrew/bin/qmd-next",
    "/usr/local/bin/qmd",
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) || "qmd";
}

function startServer() {
  return new Promise((resolve, reject) => {
    const bin = findQmd();
    server = spawn(bin, ["serve", "--port", "0"], {
      env: { ...process.env, PATH: `${path.join(os.homedir(), ".local/bin")}:/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || ""}` },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    const timer = setTimeout(() => reject(new Error(`qmd serve did not start within 30 s.\n${stderr}`)), 30000);
    server.stdout.on("data", (buf) => {
      const m = String(buf).match(/QMD_SERVE_READY (http:\/\/127\.0\.0\.1:\d+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    server.stderr.on("data", (buf) => { stderr += String(buf); process.stderr.write(buf); });
    server.on("error", (err) => { clearTimeout(timer); reject(new Error(`Could not run ${bin}: ${err.message}`)); });
    server.on("exit", (code) => {
      clearTimeout(timer);
      if (!serverUrl) reject(new Error(`qmd serve exited (code ${code}).\n${stderr}`));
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
    title: "QMD",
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
  // Stay on the local app; open anything else in the default browser.
  win.webContents.on("will-navigate", (e, url) => {
    if (!url.startsWith(serverUrl)) { e.preventDefault(); shell.openExternal(url); }
  });
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: "deny" }; });
}

ipcMain.handle("pick-folder", async () => {
  const res = await dialog.showOpenDialog(win, { title: "Add a folder to QMD", properties: ["openDirectory"] });
  return res.canceled ? null : res.filePaths[0];
});

app.whenReady().then(async () => {
  try {
    serverUrl = await startServer();
  } catch (err) {
    dialog.showErrorBox("QMD could not start", `${err.message}\n\nCheck that qmd is installed (uv tool install --editable ~/Documents/qmd).`);
    app.quit();
    return;
  }
  createWindow();
  // QMD_SCREENSHOT=/path.png: save a picture of the window once loaded, then quit (used to check the UI).
  if (process.env.QMD_SCREENSHOT) {
    win.webContents.once("did-finish-load", async () => {
      const js = process.env.QMD_SCREENSHOT_JS;
      if (js) await win.webContents.executeJavaScript(js).catch((e) => console.error(e));
      await new Promise((r) => setTimeout(r, Number(process.env.QMD_SCREENSHOT_WAIT || 2500)));
      const img = await win.webContents.capturePage();
      fs.writeFileSync(process.env.QMD_SCREENSHOT, img.toPNG());
      app.quit();
    });
  }
  app.on("activate", () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
app.on("before-quit", () => { if (server) server.kill("SIGTERM"); });
