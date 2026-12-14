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
