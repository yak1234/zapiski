import fs from 'node:fs';
import path from 'node:path';

const PROGRAMS = ['pdflatex', 'xelatex', 'lualatex'];

// `% !TEX root = ...` and `% !TEX program = ...` in the first 20 lines.
export function parseMagic(text) {
  const out = {};
  const lines = String(text).split(/\r?\n/).slice(0, 20);
  for (const line of lines) {
    const m = /^\s*%\s*!\s*tex\s+(root|program)\s*=\s*(.+?)\s*$/i.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    if (key === 'root' && out.root === undefined) out.root = m[2];
    if (key === 'program') {
      const prog = m[2].toLowerCase();
      if (PROGRAMS.includes(prog) && out.program === undefined) out.program = prog;
    }
  }
  return out;
}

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
