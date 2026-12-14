// Quote verification and cite-key checking. Pure functions, no I/O.

// Whitespace, typographic quotes/apostrophes and hyphenation at line breaks are
// normalised; nothing else (case, wording, guillemets) is forgiven.
function normalise(s) {
  return s
    .replace(/-[ \t]*\r?\n[ \t]*/g, '')
    .replace(/[‘’‛ʼ]/g, "'")
    .replace(/[“”„‟]/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

export function verifyQuote(quoteText, passageText) {
  const q = normalise(quoteText ?? '');
  if (!q) return { ok: false, reason: 'The quote is empty.' };
  if (!normalise(passageText ?? '').includes(q)) {
    return { ok: false, reason: 'The quote was not found in the passage (compared after normalising whitespace, typographic quotes/apostrophes and hyphenation at line breaks). Copy the words exactly from the passage.' };
  }
  return { ok: true };
}

// LaTeX escapes undone, as insert_quote writes them (\% → %, \textbackslash{} → \, ...).
const unescapeTex = (q) => q.replace(/\\textbackslash\{\}/g, '\\').replace(/\\textasciitilde\{\}/g, '~')
  .replace(/\\textasciicircum\{\}/g, '^').replace(/\\([%&#_{}$])/g, '$1');

/** Quoted spans in LaTeX or Markdown text: \enquote{…} (one level of braces inside), ``…'' and «…». Comments skipped. */
export function quotesIn(text) {
  const body = String(text ?? '').replace(/(^|[^\\])%.*$/gm, '$1');
  const out = [];
  for (const m of body.matchAll(/\\enquote\*?\{((?:[^{}]|\{[^{}]*\})*)\}/g)) out.push(m[1]);
  for (const m of body.matchAll(/``([^']+?)''/g)) out.push(m[1]);
  for (const m of body.matchAll(/«\s*([^»]+?)\s*»/g)) out.push(m[1]);
  return out.map(unescapeTex);
}

/** Quoted spans of `after` that `before` does not have (as many times as they are new). */
export function newQuotes(before, after) {
  const left = new Map();
  for (const q of quotesIn(before)) left.set(q, (left.get(q) ?? 0) + 1);
  const out = [];
  for (const q of quotesIn(after)) {
    const n = left.get(q) ?? 0;
    if (n > 0) left.set(q, n - 1);
    else out.push(q);
  }
  return out;
}

const CITE_START = /\\([A-Za-z]*[Cc]ite[A-Za-z]*)\*?/g;
const OPT = /\s*\[[^\]]*\]/y;
const GROUP = /\s*\{([^}]*)\}/y;

/** Keys used in \cite-style commands (\cite, \Cite, \parencite, \textcite, \autocite, \citep, \citet, ...) that are not in `keys`.
 * Multi-cite commands (\cites, \parencites, ...) are checked in every brace group; `*` (\nocite{*}) is not a key. */
export function checkCiteKeys(text, keys) {
  const known = new Set(keys);
  const body = text.replace(/(^|[^\\])%.*$/gm, '$1');
  const unknown = [];
  const add = (list) => {
    for (const raw of list.split(',')) {
      const k = raw.trim();
      if (k && k !== '*' && !known.has(k) && !unknown.includes(k)) unknown.push(k);
    }
  };
  for (const m of body.matchAll(CITE_START)) {
    const multi = m[1].endsWith('cites') || m[1].endsWith('Cites');
    let pos = m.index + m[0].length;
    for (;;) {
      OPT.lastIndex = pos;
      while (OPT.test(body)) { pos = OPT.lastIndex; }
      GROUP.lastIndex = pos;
      const g = GROUP.exec(body);
      if (!g) break;
      add(g[1]);
      pos = GROUP.lastIndex;
      if (!multi) break;
    }
  }
  return unknown;
}
