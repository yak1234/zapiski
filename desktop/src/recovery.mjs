// Crash recovery for unsaved editor buffers: one JSON file per dirty tab under
// cacheDir('recovery', folder)/<folder-relative path>.json, written every few seconds and on agent edits, offered
// back when the folder is reopened, removed when the tab is saved or its changes are dropped.
import fs from 'node:fs';
import path from 'node:path';
import { cacheDir, readJsonFile, resolveInside, writeJsonFile } from './paths.mjs';

const SUFFIX = '.json';

function fileFor(folder, p) {
  const { rel } = resolveInside(folder, p);
  if (!rel) throw new Error('a recovery file needs a file path, not the folder itself');
  return { rel, file: path.join(cacheDir('recovery', folder), ...rel.split('/')) + SUFFIX };
}

export function saveRecovery(folder, p, text) {
  if (typeof text !== 'string') throw new Error(`recovery for ${p} needs text, got ${typeof text}`);
  const { rel, file } = fileFor(folder, p);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeJsonFile(file, { path: rel, text, savedAt: new Date().toISOString() });
}

export function clearRecovery(folder, p) {
  const { file } = fileFor(folder, p);
  fs.rmSync(file, { force: true });
  // Remove directories left empty, up to the folder's recovery directory.
  const top = cacheDir('recovery', folder);
  for (let dir = path.dirname(file); dir.startsWith(top + path.sep); dir = path.dirname(dir)) {
    try { fs.rmdirSync(dir); } catch { break; }
  }
}

// Every recovery file of the folder: [{path, text, savedAt}], sorted by path. A malformed file is an error naming it.
export function listRecovery(folder) {
  const top = cacheDir('recovery', folder);
  const out = [];
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) { walk(abs); continue; }
      if (!e.isFile() || !e.name.endsWith(SUFFIX)) continue;
      const v = readJsonFile(abs, null);
      if (!v || typeof v.path !== 'string' || typeof v.text !== 'string') {
        throw new Error(`${abs} is not a recovery file (needs "path" and "text")`);
      }
      out.push({ path: v.path, text: v.text, savedAt: v.savedAt ?? null });
    }
  })(top);
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
