// Recently opened editor folders, most recent first, in <configDir>/recent-folders.json.
import fs from 'node:fs';
import path from 'node:path';
import { configDir, readJsonFile, writeJsonFile } from './paths.mjs';

export const MAX_RECENT = 15;

const file = () => path.join(configDir(), 'recent-folders.json');
const real = (p) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };

export function readRecent() {
  const f = file();
  const list = readJsonFile(f, []);
  if (!Array.isArray(list) || list.some((p) => typeof p !== 'string')) throw new Error(`${f} must be a JSON list of folder paths`);
  return list;
}

export function addRecent(folder) {
  const p = real(folder);
  const list = [p, ...readRecent().filter((q) => q !== p && real(q) !== p)].slice(0, MAX_RECENT);
  writeJsonFile(file(), list);
  return list;
}

export function removeRecent(folder) {
  const p = real(folder);
  const list = readRecent().filter((q) => q !== p && q !== folder);
  writeJsonFile(file(), list);
  return list;
}

export function clearRecent() {
  writeJsonFile(file(), []);
}
