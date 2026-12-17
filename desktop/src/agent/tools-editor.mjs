// Editor tools: compile, open a file in the UI, list bib keys, insert a verified quote with citation.
import path from 'node:path';
import { Type } from 'typebox';
import { citationTool, projectSource } from './tools-citation.mjs';
import { bibKeys } from '../bib.mjs';
import { checkCiteKeys, newQuotes, verifyQuote } from '../quotes.mjs';
import { zapiskiFetch } from './tools-zapiski.mjs';

export { checkCiteKeys, verifyQuote };

/**
 * After each .tex/.md edit: the quoted spans the edit added (\enquote{}, ``…'', «…») must be verbatim in a passage
 * fetched in this turn (search, get, multi_get, insert_quote). null when fine, else the message for the agent.
 */
export function checkNewQuotes(filePath, beforeText, afterText, passages) {
  if (!/\.(tex|md|markdown)$/i.test(filePath)) return null;
  const bad = newQuotes(beforeText ?? '', afterText ?? '').filter((q) => !passages.some((p) => verifyQuote(q, p).ok));
  if (!bad.length) return null;
  return `Unverified quote${bad.length === 1 ? '' : 's'} in ${filePath}: ${bad.map((q) => `«${q}»`).join(', ')}. ` +
    'Not found verbatim in any passage fetched in this turn (search, get, multi_get, insert_quote). The edit stays; ' +
    'insert source quotes with insert_quote, or take the quotation marks off text that is not a quotation.';
}

const text = (value, details = {}) => ({ content: [{ type: 'text', text: value }], details });

/**
 * Wrapper the runtime calls after each edit/write: null when fine, else the message for the agent.
 * Only .tex files are checked. A malformed .bib is reported verbatim.
 */
export async function checkCiteKeysInFile(folder, filePath, content, bibKeysFn = bibKeys) {
  if (!filePath.toLowerCase().endsWith('.tex')) return null;
  let keys;
  try {
    keys = (await bibKeysFn(folder)).map((k) => k.key);
  } catch (e) {
    return `Could not check cite keys: ${e.message}`;
  }
  const unknown = checkCiteKeys(content, keys);
  if (!unknown.length) return null;
  return `Unknown cite keys in ${filePath}: ${unknown.join(', ')}. They are not in the folder's .bib files. The edit stays; fix the keys or add the entries (bibtex_for gives BibTeX for a Zapiski document).`;
}

const TEX_ESC = { '\\': '\\textbackslash{}', '~': '\\textasciitilde{}', '^': '\\textasciicircum{}' };
const texEscape = (s) => s.replace(/[\\%&#_{}$~^]/g, (c) => TEX_ESC[c] ?? `\\${c}`);

const fmtProblem = (p) => `${p.severity} ${p.file ?? ''}${p.line ? `:${p.line}` : ''} ${p.message}`;

export function editorTools({ buffers, getDocument, folder, compiler, ui, baseUrl, getCompileArgs, applyEdit, bibKeysFn = bibKeys }) {
  const compile = {
    name: 'compile',
    label: 'Compile',
    description: 'Compile the document and report status and problems (file:line). On failure the full log follows.',
    parameters: Type.Object({}),
    async execute() {
      let r;
      try {
        r = await compiler.compile(getCompileArgs());
      } catch (e) {
        return text(`Error: ${e.message}`);
      }
      if (r.cancelled) return text('Compile cancelled', r);
      const head = `${r.ok ? 'Compile succeeded' : 'Compile failed'} in ${r.ms} ms`;
      const problems = (r.problems ?? []).map(fmtProblem).join('\n');
      return text([head, problems, r.ok ? '' : `Log:\n${r.log ?? ''}`].filter(Boolean).join('\n'), r);
    },
  };

  const open_file = {
    name: 'open_file',
    label: 'Open file',
    description: 'Show a file at a line in the editor window.',
    parameters: Type.Object({ path: Type.String(), line: Type.Optional(Type.Number()) }),
    async execute(_id, { path: p, line }) {
      await ui.openFile({ path: p, line });
      return text(`Opened ${p}${line ? ` at line ${line}` : ''}`);
    },
  };

  const bib_keys = {
    name: 'bib_keys',
    label: 'Bibliography keys',
    description: "List the cite keys in the folder's .bib files (key, year, title, file). Only these keys may be cited.",
    parameters: Type.Object({}),
    async execute() {
      try {
        const rows = await bibKeysFn(folder, {buffers});
        return text(rows.map((r) => `${r.key}\t${r.year ?? ''}\t${r.title ?? ''}\t${r.file ?? ''}`).join('\n') || 'No bib entries', { rows });
      } catch (e) {
        return text(`Error: ${e.message}`);
      }
    },
  };

  const insert_quote = {
    name: 'insert_quote',
    label: 'Insert verified quote',
    description: 'Insert a quotation with its citation after afterText (which must occur exactly once). One space is put between afterText and the quotation unless afterText ends in whitespace or one of ( [ { ~. LaTeX: \\enquote{quote}\\parencite{key}; Markdown: "quote" [key]. Only if citeKey uniquely identifies the fetched source in bib_keys and quoteText occurs verbatim in lines fromLine-toLine of the Zapiski document ref; otherwise nothing is inserted and the reason is returned.',
    parameters: Type.Object({
      path: Type.String(), afterText: Type.String(), quoteText: Type.String(),
      ref: Type.String({ description: 'Zapiski document ref (#docid, citekey, path)' }),
      fromLine: Type.Number(), toLine: Type.Number(), citeKey: Type.String(),
    }),
    async execute(_id, { path: p, afterText, quoteText, ref, fromLine, toLine, citeKey }) {
      const ext = path.extname(p).toLowerCase();
      const markdown = ext === '.md' || ext === '.markdown';
      if (ext !== '.tex' && !markdown) return text(`Nothing inserted: ${p} is neither LaTeX (.tex) nor Markdown (.md).`);
      if (!Number.isInteger(fromLine) || !Number.isInteger(toLine) || fromLine < 1 || toLine < fromLine)
        return text('Nothing inserted: invalid line range.');
      let entries, bibliography;
      try {
        bibliography = await bibKeysFn(folder, {buffers, includeEntries:true});
        entries = bibliography.filter(k => k.key === citeKey);
      } catch (e) {
        return text(`Nothing inserted: ${e.message}`);
      }
      if (entries.length > 1) return text('Nothing inserted: duplicate bibliography key ' + citeKey);
      if (!entries.length) return text(`Nothing inserted: cite key ${citeKey} is not in the folder's .bib files. Add the entry first (bibtex_for), then insert.`);
      let passage;
      try {
        passage = await zapiskiFetch(baseUrl, `/api/document?${new URLSearchParams({ ref, from: String(fromLine), count: String(toLine - fromLine + 1) })}`);
      } catch (e) {
        return text(`Nothing inserted: ${e.message}`);
      }
      const pinned = getDocument?.();
      if (pinned && passage.docid !== pinned.docid) return text('Nothing inserted: use the selected document.');
      let expected = passage.citekey;
      if (passage.meta?.meta_doi) {
        try {
          const verified = projectSource(bibliography, passage);
          if (verified) expected = verified.key;
          else if (entries[0].doi) return text('Nothing inserted: check the source DOI, title and year.');
        } catch (err) {
          return text('Nothing inserted: ' + err.message);
        }
      }
      if (!expected) {
        try {
          expected = (await zapiskiFetch(baseUrl, '/api/bibtex?docid=' + encodeURIComponent(passage.docid))).key;
        } catch {
          return text('Nothing inserted: this document has no verifiable bibliography key.');
        }
      }
      if (expected !== citeKey) return text('Nothing inserted: this passage belongs to ' + expected + ', not ' + citeKey);
      const entry = entries[0];
      const normalize = title => title.normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
      const title = passage.meta?.meta_title || passage.title;
      if ((title && normalize(title) !== normalize(entry.title || '')) ||
          (passage.meta?.meta_year && entry.year && String(passage.meta.meta_year) !== String(entry.year))) {
        return text('Nothing inserted: the bibliography metadata for ' + citeKey + ' disagrees with the source. Check its title and year.');
      }
      const v = verifyQuote(quoteText, passage.text);
      if (!v.ok) return text(`Nothing inserted: ${v.reason}`);
      const insertion = markdown ? `"${quoteText}" [${citeKey}]` : `\\enquote{${texEscape(quoteText)}}\\parencite{${citeKey}}`;
      const sep = /[\s([{~]$/.test(afterText) ? '' : ' ';
      const r = await applyEdit(p, afterText, afterText + sep + insertion);
      if (!r.details?.edited) return r;
      return text(`Inserted verified quote with citation ${citeKey} in ${p} (lines ${passage.line_start}-${passage.line_end} of ${passage.file})`, { inserted: true, passageText: passage.text, evidence: [{ citekey: citeKey, text: passage.text }] });
    },
  };

  return [compile, open_file, bib_keys, insert_quote, citationTool({folder, buffers, getDocument, baseUrl})];
}
