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

const CITE = /\\[A-Za-z]*cite[A-Za-z]*\*?\s*(?:\[[^\]]*\]\s*)*\{([^}]*)\}/g;

/** Keys used in \cite-style commands (\cite, \parencite, \textcite, \autocite, \citep, \citet, ...) that are not in `keys`. */
export function checkCiteKeys(text, keys) {
  const known = new Set(keys);
  const body = text.replace(/(^|[^\\])%.*$/gm, '$1');
  const unknown = [];
  for (const m of body.matchAll(CITE)) {
    for (const raw of m[1].split(',')) {
      const k = raw.trim();
      if (k && !known.has(k) && !unknown.includes(k)) unknown.push(k);
    }
  }
  return unknown;
}
