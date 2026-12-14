// Pure (no Node modules), so the editor window's renderer bundle can use it too.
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
