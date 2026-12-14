// Per-folder editor settings (main file, LaTeX engine, agent model, split direction, autosave) in
// <configDir>/editor-settings.json, keyed by the folder's real path.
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

const CHECKS = {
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
  split: (v) => {
    if (!SPLITS.includes(v)) throw new Error(`split must be one of ${SPLITS.join(', ')}; got ${JSON.stringify(v)}`);
    return v;
  },
  autosave: (v) => {
    if (typeof v !== 'boolean') throw new Error(`autosave must be true or false; got ${JSON.stringify(v)}`);
    return v;
  },
};

export function getSettings(folder) {
  return { ...(readAll()[fs.realpathSync.native(folder)] ?? {}) };
}

// Merge `patch` into the folder's settings; a null value removes that setting. Unknown keys are refused.
export function setSettings(folder, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('settings must be an object');
  const key = fs.realpathSync.native(folder);
  const all = readAll();
  const cur = { ...(all[key] ?? {}) };
  for (const [k, v] of Object.entries(patch)) {
    if (!(k in CHECKS)) throw new Error(`unknown setting: ${k} (known: ${Object.keys(CHECKS).join(', ')})`);
    if (v === null) delete cur[k];
    else cur[k] = CHECKS[k](v, key);
  }
  all[key] = cur;
  writeJsonFile(file(), all);
  return { ...cur };
}
