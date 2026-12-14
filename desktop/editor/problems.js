// Problems pane of the editor window: errors and warnings from the last compile, each shown whole. A row that
// names a file opens it at the line on click. Problems: [{severity: 'error'|'warning', file, line, message}].

const RANK = { error: 0, warning: 1 };

export function renderProblems(container, problems, { onOpen }) {
  const doc = container.ownerDocument;
  const sorted = problems
    .map((p, i) => ({ p, i }))
    .sort((a, b) => (RANK[a.p.severity] ?? 2) - (RANK[b.p.severity] ?? 2) || a.i - b.i)
    .map((x) => x.p);
  container.replaceChildren(...sorted.map((p) => {
    const row = doc.createElement('div');
    row.className = `problem ${p.severity}` + (p.file ? ' link' : '');
    row.dataset.severity = p.severity;
    const icon = doc.createElement('span');
    icon.className = 'problem-icon';
    icon.textContent = p.severity === 'error' ? '●' : '▲';
    icon.title = p.severity;
    const loc = doc.createElement('span');
    loc.className = 'problem-loc mono';
    loc.textContent = p.file ? (p.line ? `${p.file}:${p.line}` : p.file) : '';
    const text = doc.createElement('span');
    text.className = 'problem-msg';
    text.textContent = p.message;
    row.append(icon, loc, text);
    if (p.file) {
      row.title = p.line ? `Open ${p.file} at line ${p.line}` : `Open ${p.file}`;
      row.addEventListener('click', () => onOpen(p.file, p.line ?? null));
    }
    return row;
  }));
}

// file → its problems (problems without a file are left out).
export function problemsByFile(problems) {
  const m = new Map();
  for (const p of problems) {
    if (!p.file) continue;
    if (!m.has(p.file)) m.set(p.file, []);
    m.get(p.file).push(p);
  }
  return m;
}
