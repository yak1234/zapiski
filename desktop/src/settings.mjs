// Per-folder editor settings (main file, LaTeX engine, agent model, split direction, autosave) in
// <configDir>/editor-settings.json, keyed by the folder's real path.
import { shellPolicy } from './agent/shell-policy.mjs';
import { readRecent } from './recent.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { configDir, readJsonFile, resolveInside, writeJsonFile } from './paths.mjs';

export const ENGINES = ['pdflatex', 'xelatex', 'lualatex'];
export const SPLITS = ['horizontal', 'vertical'];

const file = () => path.join(configDir(), 'editor-settings.json');

function readAll() {
  const f = file();
  const all = readJsonFile(f, {});
  if (!all || typeof all !== 'object' || Array.isArray(all)) throw new Error(`${f} must be a JSON object`);
  return all;
}

const choice = (...allowed) => v => {
  if (!allowed.includes(v)) throw Error('Invalid preference. Choose ' + allowed.join(', '));
  return v;
};
const integer = (min, max) => v => {
  if (!Number.isInteger(v) || v < min || v > max) throw Error('Choose a whole number from ' + min + ' to ' + max);
  return v;
};
const CHECKS = {
  shellAccess: shellPolicy,
  readingSize: integer(15, 28),
  readingFont: choice('serif','sans'),
  theme: choice('system', 'light', 'dark', 'helix', 'nord'),
  editorFont: choice('jetbrains', 'menlo', 'system'),
  fontSize: integer(10, 28),
  lineHeight: integer(12, 22),
  tabSize: integer(1, 8),
  lineNumbers: choice(true, false),
  wrap: choice(true, false),
  highlight: choice(true, false),
  compileMode: choice('live', 'save', 'manual'),
  searchMode: choice('hybrid', 'keyword', 'meaning'),
  searchLimit: integer(1, 30),
  rerank: choice(true, false),
  mainFile: (v, folder) => {
    if (typeof v !== 'string' || !v) throw new Error('mainFile must be a path in the folder');
    return resolveInside(folder, v).rel;
  },
  engine: (v) => {
    if (!ENGINES.includes(v)) throw new Error(`engine must be one of ${ENGINES.join(', ')}; got ${JSON.stringify(v)}`);
    return v;
  },
  model: (v) => {
    if (typeof v !== 'string' || !v.trim()) throw new Error('model must be a model id (text)');
    return v;
  },
  thinkingLevel: v => {
    if (!['off','minimal','low','medium','high','xhigh','max'].includes(v)) throw Error('Unknown reasoning level');
    return v;
  },
  instructions: v => {
    if (typeof v !== 'string') throw Error('Instructions must be text');
    return v.trim();
  },
  syncPdf: v => {
    if (typeof v !== 'boolean') throw Error('Sync must be on or off');
    return v;
  },
  split: (v) => {
    if (!SPLITS.includes(v)) throw new Error(`split must be one of ${SPLITS.join(', ')}; got ${JSON.stringify(v)}`);
    return v;
  },
  autosave: (v) => {
    if (typeof v !== 'boolean') throw new Error(`autosave must be true or false; got ${JSON.stringify(v)}`);
    return v;
  },
};

// Keep shared values in the same atomic file, outside the per-folder keys.
// Fall back to the most recently used project with an explicit preference on upgrade.
const SHARED = ['theme', 'readingSize', 'readingFont', 'searchMode', 'searchLimit', 'rerank'];
function shared(all) {
  const prefs = {};
  let sources = [all.$app];
  if (!all.$app) {
    let recent = [];
    try { recent = readRecent(); } catch { /* retain access to settings */ }
    sources = [...recent.map(path => all[path]), ...Object.values(all).reverse()];
  }
  for (const key of SHARED) {
    const row = sources.find(p => p?.[key] !== undefined);
    if (row) prefs[key] = CHECKS[key](row[key]);
  }
  return prefs;
}

function scoped(all, key) {
  const project = { ...all[key] };
  for (const field of SHARED) delete project[field];
  return { ...project, ...shared(all) };
}

export function getAppSettings() { return shared(readAll()); }
export function getSettings(folder) { return scoped(readAll(), fs.realpathSync.native(folder)); }
export function setAppSettings(patch) { return save(null, patch); }
export function setSettings(folder, patch) { return save(fs.realpathSync.native(folder), patch); }

function save(key, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw Error('settings must be an object');
  const all = readAll();
  const app = shared(all);
  const project = { ...all[key] };
  for (const [k, v] of Object.entries(patch)) {
    if (!Object.hasOwn(CHECKS,k) || (!key && !SHARED.includes(k))) throw Error(`unknown setting: ${k}`);
    const dest = SHARED.includes(k) ? app : project;
    if (v === null) delete dest[k];
    else dest[k] = CHECKS[k](v, key);
  }
  all.$app = app;
  if (key) {
    for (const field of SHARED) delete project[field];
    all[key] = project;
  }
  writeJsonFile(file(), all);
  return key ? scoped(all, key) : app;
}
