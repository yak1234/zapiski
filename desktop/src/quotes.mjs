// Quote verification and cite-key checking. Pure functions, no I/O.

// Whitespace, typographic quotes/apostrophes and hyphenation at line breaks are
// normalised; nothing else (case, wording, guillemets) is forgiven.
export function normalise(s) {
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
export const unescapeTex = (q) => q.replace(/\\textbackslash\{\}/g, '\\').replace(/\\textasciitilde\{\}/g, '~')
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
export function citationRanges(text) {
  const body = text.replace(/(^|[^\\])%.*$/gm, m => m[0] === '%' ? ' '.repeat(m.length) : m[0] + ' '.repeat(m.length - 1));
  const cited = [];
  const add = (list, offset, command) => {
    for (const raw of list.split(',')) {
      const k = raw.trim();
      const from = offset + raw.indexOf(k);
      if (k && k !== '*') cited.push({ key: k, from, to: from + k.length, command });
      offset += raw.length + 1;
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
      add(g[1], GROUP.lastIndex - 1 - g[1].length, m.index);
      pos = GROUP.lastIndex;
      if (!multi) break;
    }
  }
  return cited;
}

function citedKeys(text) { return citationRanges(text).map(r => r.key); }

export function checkCiteKeys(text, keys) {
  const known = new Set(keys);
  return [...new Set(citedKeys(text).filter(k => !known.has(k)))];
}

// Check newly introduced links, including a changed key on an existing quote.
// A retrieved source establishes provenance only. It cannot prove a paraphrase.
export function checkCitationSources(before, after, evidence) {
  const missing = new Set();
  const counts = new Map();
  for (const key of citedKeys(before)) counts.set(key, (counts.get(key) || 0) + 1);
  for (const key of citedKeys(after)) {
    const n = counts.get(key) || 0;
    if (n) { counts.set(key, n - 1); continue; }
    if (!evidence.some(p => p.citekey === key)) missing.add(key);
  }
  const pairs = /(?:\\enquote\*?\{((?:[^{}]|\{[^{}]*\})*)\}|“([^”]+)”|"([^"\n]+)"|«([^»]+)»|\x60\x60(.+?)'')\s*(?:\\[a-zA-Z]*[Cc]ite[a-zA-Z]*\*?(?:\[[^\]]*\])*\{([^}]+)\}|\[([^\]]+)\])/gs;
  const old = [...before.matchAll(pairs)].map(m => m[0]);
  for (const m of after.matchAll(pairs)) {
    const index = old.indexOf(m[0]);
    if (index >= 0) { old.splice(index, 1); continue; }
    const quote = unescapeTex(m.slice(1, 6).find(Boolean) || '');
    for (const key of (m[6] || m[7]).split(',').map(k => k.trim())) {
      if (!evidence.some(p => p.citekey === key && verifyQuote(quote, p.text).ok)) missing.add(key);
    }
  }
  return missing.size ? 'Unverified source for citation or quotation: ' + [...missing].join(', ') +
    '. Check the corresponding passage before relying on this edit.' : null;
}
