// Zapiski's ONLYOFFICE plugin: a background plugin that runs the agent's docx commands (commands.js) with
// Asc.plugin.callCommand and the Office JavaScript API. It talks only to Zapiski's host page (the frame that holds
// the editor, same origin zapiski-oo://onlyoffice) by postMessage, with plain data both ways:
//   plugin → host  {zdp: 'pluginReady'} once initialised; {zdp: 'reply', id, ok, value | error}
//   host → plugin  {zdp: 'command', id, name, args}
import { buildCommand } from './commands.js';

const plugin = window.Asc.plugin;
let host = null;
let chain = Promise.resolve();

function findHost() {
  let w = window.parent;
  for (let i = 0; i < 8 && w; i++) {
    try { if (w.__zapiskiDocxHost === true) return w; } catch { /* another origin: not ours */ }
    if (w === w.parent) break;
    w = w.parent;
  }
  return null;
}

function callCommand(fn, scope) {
  return new Promise((resolve) => {
    for (const k of Object.keys(window.Asc.scope)) delete window.Asc.scope[k];
    Object.assign(window.Asc.scope, scope);
    plugin.callCommand(fn, false, true, (value) => resolve(value));
  });
}

async function run({ id, name, args }) {
  let reply;
  try {
    const { scope, fn } = buildCommand(name, args);
    const value = await callCommand(fn, scope);
    reply = value === undefined
      ? { zdp: 'reply', id, ok: false, error: `ONLYOFFICE returned nothing for ${name} (the command failed inside the editor)` }
      : { zdp: 'reply', id, ok: true, value };
  } catch (e) {
    reply = { zdp: 'reply', id, ok: false, error: String((e && e.message) || e) };
  }
  host.postMessage(reply, location.origin);
}

window.addEventListener('message', (e) => {
  if (!host || e.source !== host || e.origin !== location.origin) return;
  const d = e.data;
  if (!d || typeof d !== 'object' || d.zdp !== 'command') return;
  chain = chain.then(() => run(d)); // one command at a time: Asc.scope is shared
});

plugin.init = function () {
  host = findHost();
  if (!host) { console.error('Zapiski plugin: no Zapiski host page above this frame'); return; }
  host.postMessage({ zdp: 'pluginReady' }, location.origin);
};
plugin.button = function () { /* no buttons */ };
