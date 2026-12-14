import fs from 'node:fs';
import path from 'node:path';

export { parseMagic } from './magic.mjs';

// Root-level .tex files of `folder` that contain \documentclass (not commented out).
export function findMainFiles(folder) {
  const found = [];
  for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
    if (!entry.isFile() || path.extname(entry.name).toLowerCase() !== '.tex') continue;
    const text = fs.readFileSync(path.join(folder, entry.name), 'utf8');
    if (text.split(/\r?\n/).some((l) => /^[^%]*\\documentclass\b/.test(l))) found.push(entry.name);
  }
  return found.sort();
}
