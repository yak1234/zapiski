import { Type } from 'typebox';
import { bibKeys } from '../bib.mjs';
import { zapiskiFetch } from './tools-zapiski.mjs';

const doi = s => s.trim().replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/i, '').toLowerCase();
const isbn = s => s.replace(/^isbn(?:-1[03])?:?/i, '').replace(/[\s-]/g, '').toUpperCase();
const title = s => (s || '').normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

// The library index can lag behind an accepted bibliography edit. Match the
// current project (including open buffers) before exposing a usable key.
export function projectSource(rows, doc) {
  const meta = doc.meta || {};
  const name = title(meta.meta_title || doc.title);
  const id = doi(meta.meta_doi || '');
  const year = meta.meta_year;
  const matches = rows.filter(r => {
    if (!name || name !== title(r.title)) return false;
    if (year && r.year && String(year) !== String(r.year)) return false;
    if (id && r.doi) return id === doi(r.doi);
    return doc.citekey && r.key === doc.citekey;
  });
  if (matches.length > 1 || (matches.length && rows.filter(r => r.key === matches[0].key).length > 1))
    throw Error('Ambiguous project bibliography match. Check bib_keys before citing.');
  return matches[0];
}

async function currentSource(baseUrl, ref) {
  const doc = await zapiskiFetch(baseUrl, '/api/document?count=1&ref=' + encodeURIComponent(ref));
  if (doc.docid !== ref) throw Error('Document identifier mismatch.');
  if (!doc.citekey) {
    const suggestion = await zapiskiFetch(baseUrl, '/api/bibtex?docid=' + encodeURIComponent(ref));
    doc.citekey = suggestion.key;
  }
  return doc;
}

export async function pinnedContext(pin, {folder, buffers, baseUrl}) {
  const {docid, collection, label} = pin;
  const scope = {docid, collection, label};
  try {
    const doc = await currentSource(baseUrl, docid);
    scope.label = doc.label || label;
    const rows = await bibKeys(folder, {includeEntries:true, buffers});
    const match = projectSource(rows, doc);
    if (match) return {...scope, citekey:match.key, bibliography:match.file};
    if (rows.some(r => r.key === doc.citekey || title(r.title) === title(doc.meta?.meta_title || doc.title)))
      return {...scope, citationStatus:'Check possible duplicate or conflicting project metadata with bib_keys.'};
    return {...scope, proposedKey:doc.citekey, citationStatus:'Needs a project entry before insertion.'};
  } catch (err) {
    return {...scope, citationStatus:'Check with bib_keys and format_citation. ' + err.message};
  }
}

export function citationTool({folder, buffers, getDocument, baseUrl}) {
  return {
    name: 'format_citation', label: 'Format citation',
    description: 'Preview citation, bibliography and BibLaTeX from @projectKey, #libraryDocid, DOI (Crossref) or ISBN (Open Library). No edits. Use the pinned #docid when selected.',
    parameters: Type.Object({
      source: Type.String(),
      style: Type.Optional(Type.String({description:'chicago, chicago-notes, apa, mla, ieee, apsa or nature'})),
      page: Type.Optional(Type.String({description:'Known page or page range'})),
    }),
    async execute(_id, {source, style, page}) {
      source = source.trim();
      const pin = getDocument?.();
      if (pin && source !== pin.docid) throw Error('Use only the selected document ' + pin.docid);
      const rows = await bibKeys(folder, {includeEntries:true, buffers});
      const matches = rows.filter(r => source.startsWith('@') ? r.key === source.slice(1)
        : (r.doi && doi(r.doi) === doi(source)) || (r.isbn && isbn(r.isbn) === isbn(source)));
      if (matches.length > 1) throw Error('Multiple bibliography entries match. Resolve duplicates first.');
      let existing = matches[0];
      if (source.startsWith('#')) {
        const doc = await currentSource(baseUrl, source);
        existing = projectSource(rows, doc);
      }
      if (!existing && source.startsWith('@')) throw Error('Unknown project key. Check bib_keys.');
      const render = entry => zapiskiFetch(baseUrl, '/api/citation', {method:'POST',
        body:{source:entry ? '@'+entry.key : source, entry:entry?.entry, style, page}});
      let result = await render(existing);
      const sameKey = rows.filter(r => r.key === result.key);
      if (sameKey.length > 1) throw Error('Duplicate project key. Resolve duplicates first.');
      if (existing) result.existingFile = existing.file;
      else if (sameKey.length) {
        if (title(sameKey[0].title) !== title(result.title))
          throw Error('Key conflict for ' + result.key + '. Check the bibliography before citing.');
        result.existingFile = sameKey[0].file;
        if (source.startsWith('#')) throw Error('Project key matches but source metadata needs review. Check title, DOI and year.');
        result = {...await render(sameKey[0]), existingFile: sameKey[0].file};
        result.warnings.push('Matched by title and key. Confirm the edition before citing.');
      } else if (rows.some(r => title(r.title) === title(result.title))) {
        result.warnings.push('This title already appears in the bibliography. Check bib_keys before adding.');
      }
      return {content:[{type:'text',text:JSON.stringify(result,null,2)}], details:{key:result.key}};
    },
  };
}
