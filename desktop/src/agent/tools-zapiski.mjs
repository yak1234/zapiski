// Tools that search the user's literature collections through the local `zapiski serve` HTTP API.
// Passages and documents are returned whole.
import { Type } from 'typebox';

const text = (value, details = {}) => ({ content: [{ type: 'text', text: value }], details });

export async function zapiskiFetch(baseUrl, route, { method = 'GET', body } = {}) {
  let res;
  try {
    res = await fetch(baseUrl + route, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    throw new Error(`Zapiski server at ${baseUrl} is not reachable (${route}): ${e.message}`);
  }
  const raw = await res.text();
  let data;
  try { data = JSON.parse(raw); } catch { data = raw; }
  if (!res.ok) throw new Error(`Zapiski ${method} ${route} failed with HTTP ${res.status}: ${data && data.error ? data.error : raw}`);
  return data;
}

// zapiski serve returns docids with their leading # ("#70c7e0"); a bare one gets it added.
const docRef = (docid) => (String(docid).startsWith('#') ? String(docid) : `#${docid}`);

const fmtPassage = (p) =>
  `${p.label || p.title || p.docid} [${docRef(p.docid)}${p.citekey ? `, citekey ${p.citekey}` : ''}] ${p.file ?? ''} lines ${p.line_start}-${p.line_end} of ${p.total_lines}\n${p.text}`;

const countLines = (s) => (s === '' ? 0 : s.split('\n').length - (s.endsWith('\n') ? 1 : 0));

export function zapiskiTools({ baseUrl, contextChars, getPreferences, getDocument = () => null }) {
  function checkRef(ref) {
    const doc = getDocument();
    if (doc && docRef(ref) !== doc.docid) throw Error('Research is limited to ' + doc.docid + '. Use that #docid.');
  }
  const tooLarge = (p, ref) =>
    contextChars !== undefined && p.text.length > contextChars
      ? `Error: ${ref} lines ${p.line_start}-${p.line_end} is too large to return: ${p.text.length} characters, ${countLines(p.text)} lines ` +
        `(document: ${p.total_lines} lines; limit ${contextChars} characters). Get it by range with fromLine and lines.`
      : null;
  const guarded = (fn) => async (id, args) => {
    try { return await fn(args); } catch (e) { return text(`Error: ${e.message}`); }
  };
  const getPassage = async (ref, fromLine, lines) => {
    checkRef(ref);
    const q = new URLSearchParams({ ref });
    if (fromLine !== undefined) q.set('from', String(fromLine));
    if (lines !== undefined) q.set('count', String(lines));
    const passage = await zapiskiFetch(baseUrl, `/api/document?${q}`);
    checkRef(passage.docid);
    const pin = getDocument();
    if (pin?.bibliography && pin.citekey) passage.citekey = pin.citekey;
    return passage;
  };

  const search = {
    name: 'search',
    label: 'Search literature',
    description: "Search the user's literature collections (Zapiski). mode 'search' is keyword (BM25); 'query' is hybrid keyword + meaning. Omit mode and limit to use the author's search settings. Returns whole passages with docid, citekey and line range; quote them only from these.",
    parameters: Type.Object({
      query: Type.String(),
      collections: Type.Optional(Type.Array(Type.String(), { description: 'Restrict to these collection names' })),
      mode: Type.Optional(Type.Union([Type.Literal('search'), Type.Literal('query')])),
      limit: Type.Optional(Type.Number()),
    }),
    execute: guarded(async ({ query, collections, mode, limit }) => {
      const prefs = getPreferences?.() || {};
      const body = { query, mode: mode === 'search' ? 'keyword' : mode === 'query' ? 'hybrid' : prefs.searchMode || 'hybrid' };
      if (prefs.rerank === false) body.rerank = false;
      limit ??= prefs.searchLimit;
      const doc = getDocument();
      if (doc) {
        body.docid = doc.docid;
        body.collections = [doc.collection];
      } else if (collections && collections.length) body.collections = collections;
      if (limit !== undefined) body.limit = limit;
      const { results } = await zapiskiFetch(baseUrl, '/api/search', { method: 'POST', body });
      for (const hit of results) {
        checkRef(hit.docid);
        if (doc?.bibliography && doc.citekey) hit.citekey = doc.citekey;
      }
      if (!results.length) return text('No results', { results });
      // The server's snippet is a short excerpt; the whole passage comes from /api/document.
      const out = [];
      const evidence = [];
      for (const [i, h] of results.entries()) {
        const ref = docRef(h.docid);
        const head = `[${i + 1}] ${h.label || h.title || h.docid} [${ref}${h.citekey ? `, citekey ${h.citekey}` : ''}] ${h.collection}/${h.rel_path} lines ${h.line_start}-${h.line_end} score ${h.score}`;
        try {
          const p = await getPassage(ref, h.line_start, h.line_end - h.line_start + 1);
          if (!tooLarge(p, ref)) evidence.push({ citekey: p.citekey, text: p.text });
          out.push(`${head}\n${tooLarge(p, ref) ?? p.text}`);
        } catch (e) {
          out.push(`${head}\nError: ${e.message}`);
        }
      }
      return text(out.join('\n\n'), { results, evidence });
    }),
  };

  const get = {
    name: 'get',
    label: 'Get document',
    description: 'Fetch a document (or a line range of it) by #docid, zapiski:// path or citekey. Whole text of the requested range.',
    parameters: Type.Object({ ref: Type.String(), fromLine: Type.Optional(Type.Number()), lines: Type.Optional(Type.Number()) }),
    execute: guarded(async ({ ref, fromLine, lines }) => {
      const p = await getPassage(ref, fromLine, lines);
      return text(tooLarge(p, ref) ?? fmtPassage(p), { passage: p, evidence: tooLarge(p, ref) ? [] : [{ citekey: p.citekey, text: p.text }] });
    }),
  };

  const multi_get = {
    name: 'multi_get',
    label: 'Get several documents',
    description: 'Fetch several documents by ref. A ref that cannot be fetched is reported in place; the others are still returned whole.',
    parameters: Type.Object({ refs: Type.Array(Type.String()) }),
    execute: guarded(async ({ refs }) => {
      const parts = [];
      const evidence = [];
      for (const ref of refs) {
        try {
          const p = await getPassage(ref);
          if (!tooLarge(p, ref)) evidence.push({ citekey: p.citekey, text: p.text });
          parts.push(tooLarge(p, ref) ?? fmtPassage(p));
        } catch (e) { parts.push(`Error for ${ref}: ${e.message}`); }
      }
      return text(parts.join('\n\n====\n\n'), { evidence });
    }),
  };

  const list_documents = {
    name: 'list_documents',
    label: 'List documents',
    description: 'List the documents of a collection (docid, title, citekey, authors, year).',
    parameters: Type.Object({ collection: Type.String() }),
    execute: guarded(async ({ collection }) => {
      const doc = getDocument();
      if (doc) return text(doc.docid + ' ' + doc.label, { rows: [doc] });
      const rows = await zapiskiFetch(baseUrl, `/api/collections/${encodeURIComponent(collection)}/documents`);
      return text(rows.map((r) => `${docRef(r.docid)}\t${r.citekey ?? ''}\t${r.year ?? ''}\t${r.authors ?? ''}\t${r.title ?? r.label ?? ''}\t${r.rel_path ?? ''}`).join('\n') || 'No documents', { rows });
    }),
  };

  const list_collections = {
    name: 'list_collections',
    label: 'List collections',
    description: "List the user's literature collections.",
    parameters: Type.Object({}),
    execute: guarded(async () => {
      if (getDocument()) return text(getDocument().collection);
      const rows = await zapiskiFetch(baseUrl, '/api/collections');
      return text(rows.map((c) => `${c.name}\t${c.docs} documents\t${c.with_citekey ?? 0} with citekey\t${c.path ?? ''}`).join('\n') || 'No collections', { rows });
    }),
  };

  const bibtex_for = {
    name: 'bibtex_for',
    label: 'BibTeX for a document',
    description: 'BibTeX entry (and key) for a document in a collection, by #docid. The entry still has to be added to the folder .bib file before it can be cited.',
    parameters: Type.Object({ ref: Type.String() }),
    execute: guarded(async ({ ref }) => {
      checkRef(ref);
      const r = await zapiskiFetch(baseUrl, `/api/bibtex?docid=${encodeURIComponent(ref)}`);
      return text(`${r.key}\n${r.bibtex}`, r);
    }),
  };

  return [search, get, multi_get, list_documents, list_collections, bibtex_for];
}
