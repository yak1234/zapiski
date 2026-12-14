// Own implementation. No MIT-licensed LaTeX log parser exists on the npm registry
// (checked: latex-log-parser, @overleaf/latex-log-parser, tex-log-parser and others: 404),
// so this is a small parser written for the `-file-line-error` output latexmk produces.
import path from 'node:path';

const EXT = '(?:tex|sty|cls|clo|def|cfg|ltx|bbx|cbx|lbx|bib|dtx|fd)';
const FILE_LINE_ERROR = new RegExp(`^(.+?\\.${EXT}):(\\d+): (.*)$`);
const WARNING = /^(?:LaTeX|Package \S+|Class \S+|LaTeX Font|Module \S+) (?:Font )?Warning: (.*)$/;

function relativize(file, folder) {
  let f = file.trim();
  if (f.startsWith('./')) f = f.slice(2);
  if (path.isAbsolute(f)) {
    const rel = path.relative(folder, f);
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) return rel;
  }
  return f;
}

export function parseLog(log, folder) {
  const problems = [];
  const lines = String(log).split(/\r?\n/);
  const stack = [];
  const current = () => {
    for (let i = stack.length - 1; i >= 0; i--) if (stack[i]) return stack[i];
    return '';
  };
  const rel = (f) => (f ? relativize(f, folder) : '');

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    let m = FILE_LINE_ERROR.exec(line);
    if (m) {
      problems.push({ severity: 'error', file: rel(m[1]), line: Number(m[2]), message: m[3] });
      continue;
    }

    m = /^! (.*)$/.exec(line);
    if (m) {
      let ln = null;
      for (let j = i + 1; j < Math.min(lines.length, i + 8); j++) {
        const l = /^l\.(\d+)/.exec(lines[j]);
        if (l) { ln = Number(l[1]); break; }
      }
      problems.push({ severity: 'error', file: rel(current()), line: ln, message: m[1] });
      continue;
    }

    m = WARNING.exec(line);
    if (m) {
      let message = m[1];
      let j = i + 1;
      while (j < lines.length && /^\(\S+\)\s/.test(lines[j])) {
        message += ' ' + lines[j].replace(/^\(\S+\)\s+/, '');
        j++;
      }
      const ln = /on input line (\d+)/.exec(message);
      problems.push({ severity: 'warning', file: rel(current()), line: ln ? Number(ln[1]) : null, message });
      continue;
    }

    m = /^(Over|Under)full \\[hv]box .* (?:at lines? (\d+)|in alignment at lines (\d+))/.exec(line);
    if (m) {
      problems.push({ severity: 'warning', file: rel(current()), line: Number(m[2] || m[3]), message: line });
      continue;
    }

    m = /^(ERROR|WARN) - (.*)$/.exec(line);
    if (m) {
      problems.push({ severity: m[1] === 'ERROR' ? 'error' : 'warning', file: '', line: null, message: m[2] });
      continue;
    }

    // track the file stack from "(file" ... ")" pairs
    const re = /\(([^\s()]*)|\)/g;
    let t;
    while ((t = re.exec(line))) {
      if (t[0] === ')') stack.pop();
      else stack.push(new RegExp(`\\.${EXT}$`).test(t[1]) ? t[1] : null);
    }
  }
  return problems;
}
