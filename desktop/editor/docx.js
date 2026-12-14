// A .docx tab: ONLYOFFICE in an iframe of its own origin (zapiski-oo://onlyoffice/host/host.html; see
// src/onlyoffice.mjs and editor/onlyoffice-host/host.js). This page and that frame exchange plain data by
// postMessage only; the frame has no access to window.zapiskiEditor. Bytes in (open), bytes out (save), and the
// agent's paragraph commands (run by Zapiski's plugin inside ONLYOFFICE).

export const HOST_URL = 'zapiski-oo://onlyoffice/host/host.html';
const HOST_ORIGIN = 'zapiski-oo://onlyoffice';
const READY_TIMEOUT_MS = 180000;
const SAVE_TIMEOUT_MS = 150000; // the host page gives ONLYOFFICE 120 s to export
const COMMAND_TIMEOUT_MS = 90000; // the host page gives the plugin 60 s

/**
 * createDocxView({container, title, onState(modified), onError(message), onSaveShortcut()}) → view.
 * view.open(bytes) loads a document (again, on reload); view.ready resolves when the current one is interactive.
 * view.save() → {bytes: Uint8Array of the .docx, exportId}; after writing them, view.markSaved(exportId) → {clean}
 * (clean false: edited during the export, stays modified). view.command(name, args) → the plugin's result.
 */
export function createDocxView({ container, title, onState = () => {}, onError = () => {}, onSaveShortcut = () => {} }) {
  const frame = document.createElement('iframe');
  frame.className = 'docx-frame';
  frame.title = `${title} (ONLYOFFICE)`;
  // Sandboxed against top navigation and downloads; ONLYOFFICE needs scripts and its own same-origin frames.
  frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups allow-modals');
  container.append(frame);

  let nextId = 1;
  const pending = new Map();
  let loaded;
  const loadedP = new Promise((r) => { loaded = r; });
  let readyWait = null; // {resolve, reject, timer}
  let destroyed = false;
  let error = null;

  const post = (msg, transfer = []) => frame.contentWindow.postMessage(msg, HOST_ORIGIN, transfer);

  function onMessage(e) {
    if (e.source !== frame.contentWindow || e.origin !== HOST_ORIGIN) return;
    const d = e.data;
    if (!d || typeof d !== 'object' || typeof d.zd !== 'string') return;
    if (d.zd === 'loaded') loaded();
    else if (d.zd === 'documentReady') { error = null; if (readyWait) { clearTimeout(readyWait.timer); readyWait.resolve(); readyWait = null; } }
    else if (d.zd === 'state') onState(!!d.modified);
    else if (d.zd === 'saveShortcut') onSaveShortcut();
    else if (d.zd === 'error') {
      error = String(d.message);
      if (readyWait) { clearTimeout(readyWait.timer); readyWait.reject(new Error(error)); readyWait = null; }
      onError(error);
    } else if (d.zd === 'reply' && pending.has(d.id)) {
      const r = pending.get(d.id);
      pending.delete(d.id);
      if (d.ok) r.resolve(d.value); else r.reject(new Error(d.error));
    }
  }
  window.addEventListener('message', onMessage);
  frame.src = HOST_URL; // after the listener: the host says 'loaded' once

  function request(msg, timeoutMs, what) {
    if (destroyed) return Promise.reject(new Error(`${title} is closed`));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!pending.delete(id)) return;
        reject(new Error(`ONLYOFFICE did not answer ${what} for ${title} within ${timeoutMs / 1000} s`));
      }, timeoutMs);
      pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      post({ ...msg, id });
    });
  }

  const view = {
    frame,
    ready: Promise.resolve(),
    open(bytes) {
      const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      view.ready = new Promise((resolve, reject) => {
        if (readyWait) { clearTimeout(readyWait.timer); readyWait.reject(new Error('reopened')); }
        readyWait = {
          resolve, reject,
          timer: setTimeout(() => { readyWait = null; reject(new Error(`ONLYOFFICE did not open ${title} within ${READY_TIMEOUT_MS / 1000} s`)); }, READY_TIMEOUT_MS),
        };
      });
      view.ready.catch(() => {}); // callers that await it see the error; nobody else must
      loadedP.then(() => { if (!destroyed) post({ zd: 'open', bytes: buf, title }, [buf]); });
      return view.ready;
    },
    get error() { return error; },
    async save() {
      await view.ready;
      const r = await request({ zd: 'save' }, SAVE_TIMEOUT_MS, 'save');
      return { bytes: new Uint8Array(r.bytes), exportId: r.exportId };
    },
    async markSaved(exportId) {
      return request({ zd: 'markSaved', exportId }, COMMAND_TIMEOUT_MS, 'markSaved');
    },
    async command(name, args) {
      await view.ready;
      return request({ zd: 'command', name, args }, COMMAND_TIMEOUT_MS, name);
    },
    show(on) { frame.hidden = !on; },
    destroy() {
      destroyed = true;
      window.removeEventListener('message', onMessage);
      for (const r of pending.values()) r.reject(new Error(`${title} is closed`));
      pending.clear();
      if (readyWait) { clearTimeout(readyWait.timer); readyWait.reject(new Error(`${title} is closed`)); readyWait = null; }
      frame.remove();
    },
  };
  return view;
}

export const bytesEqual = (a, b) => {
  if (!a || !b || a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
};
