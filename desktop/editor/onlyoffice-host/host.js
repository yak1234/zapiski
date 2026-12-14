// Zapiski's ONLYOFFICE host page (zapiski-oo://onlyoffice/host/host.html), one per open .docx tab. It loads the
// offline build's DocsAPI, opens the document from bytes the editor page sends, saves by catching the editor's
// own download of the file (AscCommon.DownloadFileFromBytes in the editor frame), and relays the agent's
// commands to Zapiski's plugin. Everything crossing to the editor page (window.parent, file://) is plain data:
//   page → host  {zd: 'open', bytes, title} | {zd: 'save', id} → {bytes, exportId}
//                | {zd: 'markSaved', id, exportId} (after the page wrote the bytes) → {clean} | {zd: 'command', id, name, args}
//   host → page  {zd: 'loaded'} | {zd: 'documentReady'} | {zd: 'state', modified} | {zd: 'error', message}
//                | {zd: 'saveShortcut'} | {zd: 'reply', id, ok, value | error}
// The approach (DocsAPI with a blob: URL, the DownloadFileFromBytes hook) follows zuoanCo/onlyoffice-local.
// Loaded as a module (host.html); the saved-state rules are in save-state.js.
import { exportPoint, markSaved } from './save-state.js';

(function () {
  'use strict';
  window.__zapiskiDocxHost = true;

  var ORIGIN = location.origin; // zapiski-oo://onlyoffice
  var PLUGIN_GUID = 'asc.{6D3C8A41-2F5B-4E9A-B7C1-5A2E9D0F4B17}';
  var PLUGIN_CONFIG = ORIGIN + '/plugin/config.json';
  var API_JS = ORIGIN + '/vendor/web-apps/apps/api/documents/api.js';
  var SAVE_TIMEOUT_MS = 120000;
  var PLUGIN_TIMEOUT_MS = 120000;
  var COMMAND_TIMEOUT_MS = 60000;

  var docEditor = null;
  var blobUrl = null;
  var pluginWin = null;
  var pluginWaiters = [];
  var pluginReplies = {};
  var saving = null; // {resolve, reject, timer}
  var saveChain = Promise.resolve();
  var exports = {}; // exportId → History.Index when that export started
  var nextExport = 1;

  function toPage(msg, transfer) { window.parent.postMessage(msg, '*', transfer || []); }
  function status(text, bad) {
    var s = document.getElementById('oo-status');
    if (!s) return;
    s.textContent = text;
    s.className = bad ? 'bad' : '';
    s.hidden = !text;
  }
  function fail(message) { status(message, true); toPage({ zd: 'error', message: message }); }
  function errText(e) { return String((e && e.message) || e); }

  function loadApi() {
    if (window.DocsAPI) return Promise.resolve();
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = API_JS;
      s.onload = function () { window.DocsAPI ? resolve() : reject(new Error('DocsAPI did not load from ' + API_JS)); };
      s.onerror = function () { reject(new Error('Could not load ' + API_JS + '. Is the ONLYOFFICE offline build in desktop/vendor/onlyoffice/? Run `npm run build` in desktop/.')); };
      document.head.appendChild(s);
    });
  }

  function editorFrame() { return document.querySelector('#oo-mount iframe'); }

  // Wraps the editor frame's DownloadFileFromBytes: during a save the bytes come here and no download happens.
  function hookDownload() {
    var f = editorFrame();
    var w = f && f.contentWindow;
    if (!w || !w.AscCommon || typeof w.AscCommon.DownloadFileFromBytes !== 'function') return false;
    var original = w.AscCommon.DownloadFileFromBytes;
    if (original.__zapiski) return true;
    var hooked = function (data, fileName, mime) {
      if (!saving) return original.call(w.AscCommon, data, fileName, mime);
      var bytes = data instanceof ArrayBuffer ? new Uint8Array(data.slice(0)) : new Uint8Array(data);
      var copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      var s = saving;
      saving = null;
      clearTimeout(s.timer);
      s.resolve(copy.buffer);
    };
    hooked.__zapiski = true;
    w.AscCommon.DownloadFileFromBytes = hooked;
    return true;
  }

  // ⌘S / Ctrl+S inside the editor frame saves the tab (the page decides; ONLYOFFICE alone has nowhere to save).
  function hookShortcut() {
    var f = editorFrame();
    var w = f && f.contentWindow;
    if (!w || w.__zapiskiShortcut) return;
    w.__zapiskiShortcut = true;
    w.addEventListener('keydown', function (e) {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && String(e.key).toLowerCase() === 's') {
        e.preventDefault();
        e.stopPropagation();
        toPage({ zd: 'saveShortcut' });
      }
    }, true);
  }

  function save() {
    if (!docEditor) return Promise.reject(new Error('the document is not open'));
    var run = function () {
      return new Promise(function (resolve, reject) {
        if (!hookDownload()) { reject(new Error('the ONLYOFFICE editor frame is not ready to save (AscCommon.DownloadFileFromBytes missing)')); return; }
        var at;
        try { at = exportPoint(editorFrame().contentWindow); } catch (e) { reject(e); return; }
        var exportId = nextExport++;
        exports[exportId] = at;
        saving = {
          resolve: function (buf) { resolve({ buf: buf, exportId: exportId }); }, reject: reject,
          timer: setTimeout(function () { saving = null; reject(new Error('ONLYOFFICE did not produce the .docx within ' + SAVE_TIMEOUT_MS / 1000 + ' s')); }, SAVE_TIMEOUT_MS),
        };
        try {
          docEditor.downloadAs('docx');
        } catch (e) {
          clearTimeout(saving.timer);
          saving = null;
          reject(e);
        }
      });
    };
    var p = saveChain.then(run, run);
    saveChain = p.then(function () {}, function () {});
    return p;
  }

  function withPlugin() {
    if (pluginWin) return Promise.resolve(pluginWin);
    return new Promise(function (resolve, reject) {
      var t = setTimeout(function () { reject(new Error('the Zapiski plugin did not start in ONLYOFFICE within ' + PLUGIN_TIMEOUT_MS / 1000 + ' s')); }, PLUGIN_TIMEOUT_MS);
      pluginWaiters.push(function (w) { clearTimeout(t); resolve(w); });
    });
  }

  function command(id, name, args) {
    return withPlugin().then(function (w) {
      return new Promise(function (resolve, reject) {
        var timer = setTimeout(function () {
          delete pluginReplies[id];
          reject(new Error('the Zapiski plugin did not answer ' + name + ' within ' + COMMAND_TIMEOUT_MS / 1000 + ' s'));
        }, COMMAND_TIMEOUT_MS);
        pluginReplies[id] = {
          resolve: function (v) { clearTimeout(timer); resolve(v); },
          reject: function (e) { clearTimeout(timer); reject(e); },
        };
        w.postMessage({ zdp: 'command', id: id, name: name, args: args }, ORIGIN);
      });
    });
  }

  function open(bytes, title) {
    status('Loading ONLYOFFICE…');
    if (blobUrl) URL.revokeObjectURL(blobUrl);
    blobUrl = URL.createObjectURL(new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }));
    return loadApi().then(function () {
      if (docEditor) { try { docEditor.destroyEditor(); } catch (e) { /* gone */ } docEditor = null; }
      pluginWin = null;
      var mount = document.getElementById('oo-mount');
      mount.innerHTML = '<div id="oo-editor"></div>';
      docEditor = new window.DocsAPI.DocEditor('oo-editor', {
        documentType: 'word',
        type: 'desktop',
        width: '100%',
        height: '100%',
        document: {
          url: blobUrl,
          title: title,
          fileType: 'docx',
          key: 'zapiski-' + Date.now() + '-' + Math.random().toString(36).slice(2),
          permissions: { edit: true, download: true, print: true, comment: true, review: true },
        },
        editorConfig: {
          mode: 'edit',
          lang: 'en',
          user: { id: 'zapiski-author', name: 'Author' },
          customization: { autosave: false, forcesave: false, compactHeader: true, hideRightMenu: false, feedback: false, help: false },
          plugins: { autostart: [PLUGIN_GUID], pluginsData: [PLUGIN_CONFIG] },
        },
        events: {
          onAppReady: function () { status(''); },
          onDocumentReady: function () {
            status('');
            hookDownload();
            hookShortcut();
            toPage({ zd: 'documentReady' });
          },
          onDocumentStateChange: function (e) { toPage({ zd: 'state', modified: !!(e && e.data) }); },
          onError: function (e) { fail('ONLYOFFICE error: ' + JSON.stringify(e && e.data)); },
          onDownloadAs: function () { /* the bytes arrive through the DownloadFileFromBytes hook */ },
        },
      });
    });
  }

  window.addEventListener('message', function (e) {
    var d = e.data;
    if (!d || typeof d !== 'object') return;
    if (e.source === window.parent && typeof d.zd === 'string') {
      if (d.zd === 'open') {
        open(d.bytes, String(d.title || 'document.docx')).catch(function (err) { fail(errText(err)); });
      } else if (d.zd === 'save') {
        save().then(
          function (r) { toPage({ zd: 'reply', id: d.id, ok: true, value: { bytes: r.buf, exportId: r.exportId } }, [r.buf]); },
          function (err) { toPage({ zd: 'reply', id: d.id, ok: false, error: errText(err) }); }
        );
      } else if (d.zd === 'markSaved') {
        try {
          if (!(d.exportId in exports)) throw new Error('no export ' + d.exportId + ' to mark as saved');
          var at = exports[d.exportId];
          delete exports[d.exportId];
          toPage({ zd: 'reply', id: d.id, ok: true, value: markSaved(editorFrame().contentWindow, at) });
        } catch (err) {
          toPage({ zd: 'reply', id: d.id, ok: false, error: errText(err) });
        }
      } else if (d.zd === 'command') {
        command(d.id, d.name, d.args).then(
          function (v) { toPage({ zd: 'reply', id: d.id, ok: true, value: v }); },
          function (err) { toPage({ zd: 'reply', id: d.id, ok: false, error: errText(err) }); }
        );
      }
      return;
    }
    // From Zapiski's plugin (a frame inside the editor, same origin).
    if (e.origin === ORIGIN && typeof d.zdp === 'string') {
      if (d.zdp === 'pluginReady') {
        pluginWin = e.source;
        var ws = pluginWaiters;
        pluginWaiters = [];
        ws.forEach(function (f) { f(pluginWin); });
      } else if (d.zdp === 'reply' && e.source === pluginWin && pluginReplies[d.id]) {
        var r = pluginReplies[d.id];
        delete pluginReplies[d.id];
        if (d.ok) r.resolve(d.value); else r.reject(new Error(d.error));
      }
    }
  });

  window.addEventListener('error', function (e) { console.error('ONLYOFFICE host:', e.message); });
  toPage({ zd: 'loaded' });
})();
