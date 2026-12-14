import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const KINDS = ['latex-build', 'latex-checkpoints', 'agent', 'recovery'];

export function cacheRoot() {
  return process.env.ZAPISKI_CACHE_DIR || path.join(os.homedir(), '.cache', 'zapiski');
}

export function folderHash(folder) {
  const real = fs.realpathSync(folder);
  return crypto.createHash('sha256').update(real).digest('hex').slice(0, 16);
}

export function cacheDir(kind, folder) {
  if (!KINDS.includes(kind)) throw new Error(`unknown cache kind: ${kind}`);
  const dir = folder
    ? path.join(cacheRoot(), kind, folderHash(folder))
    : path.join(cacheRoot(), kind);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// User settings (recent folders, per-folder editor settings). ZAPISKI_CONFIG_DIR overrides it (tests).
export function configDir() {
  const dir = process.env.ZAPISKI_CONFIG_DIR || path.join(os.homedir(), '.config', 'zapiski');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// Read a JSON settings file; absent → `empty`; unreadable or malformed → an error naming the file.
export function readJsonFile(file, empty) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return empty;
    throw new Error(`Could not read ${file}: ${e.message}`);
  }
  try { return JSON.parse(text); } catch (e) { throw new Error(`${file} is not valid JSON: ${e.message}`); }
}

// Write JSON through a temporary file and rename, so a crash never leaves half a file.
export function writeJsonFile(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

// Resolve `p` (relative to `folder`, or absolute) and require that it stays inside the folder once every symlink
// on the way is followed. Paths that do not exist yet are checked through their deepest existing ancestor; a
// dangling symlink is refused (writing through it could land anywhere). Returns {abs, rel}: the real absolute path
// and the folder-relative path with '/' separators ('' for the folder itself).
export function resolveInside(folder, p) {
  if (typeof p !== 'string') throw new Error(`path must be text, got ${typeof p}`);
  const root = fs.realpathSync.native(folder);
  const abs = path.resolve(root, p);
  let probe = abs;
  const tail = [];
  for (;;) {
    let st = null;
    try { st = fs.lstatSync(probe); } catch { /* does not exist (yet) */ }
    if (st) break;
    const parent = path.dirname(probe);
    if (parent === probe) break;
    tail.unshift(path.basename(probe));
    probe = parent;
  }
  let realProbe;
  try { realProbe = fs.realpathSync.native(probe); } catch {
    throw new Error(`path goes through a dangling symlink: ${p}`);
  }
  const real = path.join(realProbe, ...tail);
  const rel = path.relative(root, real);
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    throw new Error(`path is outside the folder: ${p}`);
  }
  return { abs: real, rel: rel.split(path.sep).join('/') };
}
