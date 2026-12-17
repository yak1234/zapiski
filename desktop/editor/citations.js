import { citationRanges, normalise, unescapeTex } from '../src/quotes.mjs';

const titleKey = s => (s || '').normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const spaces = s => ' '.repeat(s.length);

// Preserve UTF-16 offsets for CodeMirror, including comments, code and multilingual text.
export function references(text, markdown) {
  const body = markdown
    ? text.replace(/^```[^]*?^```.*$|^~~~[^]*?^~~~.*$|`[^`\n]*`/gm, spaces)
    : text.replace(/\\begin\{(verbatim|lstlisting|minted)\}[^]*?\\end\{\1\}|\\%|%[^\n]*/g,
        m => m === '\\%' ? m : spaces(m));
  const refs = citationRanges(body);
  if (markdown) {
    for (const m of body.matchAll(/\[([^\]\n]+)\](?![([])/g)) {
      for (const key of m[1].matchAll(/(?:^|[;\s])-?@([\w:./+-]+)/gu)) {
        const from = m.index + 1 + key.index + key[0].indexOf('@') + 1;
        refs.push({ command: m.index, key: key[1], from, to: from + key[1].length });
      }
    }
  }
  const quotes = /\\enquote\*?\{((?:[^{}]|\{[^{}]*\})*)\}|“([^”]+)”|«([^»]+)»|\x60\x60(.+?)''|"([^"\n]+)"/gs;
  const unmatched = [];
  const byCommand = new Map();
  for (const ref of refs) {
    if (!byCommand.has(ref.command)) byCommand.set(ref.command, []);
    byCommand.get(ref.command).push(ref);
  }
  for (const m of body.matchAll(quotes)) {
    const from = m.index, to = from + m[0].length;
    const quote = { from, to, value: unescapeTex(m.slice(1).find(Boolean) || '') };
    const command = to + /^[\s~.,:;]*/.exec(body.slice(to))[0].length;
    const links = byCommand.get(command) || [];
    if (markdown) {
      const plain = /^\[([\w:./+-]+)\](?!\()/.exec(body.slice(command));
      if (plain) {
        const ref = { command, key: plain[1], from: command + 1, to: command + 1 + plain[1].length };
        refs.push(ref);
        links.push(ref);
      }
    }
    if (links.length === 1) links[0].quote = quote;
    else if (links.length || m[5] === undefined || markdown) unmatched.push({ ...quote, level: 'review',
      message: links.length ? 'Multiple sources follow this quotation. Check the attribution.' : 'No citation immediately follows this quotation.' });
  }
  return { refs, unmatched };
}

export async function inspectReferences(parsed, bib, sources, read) {
  const marks = [...parsed.unmatched];
  for (const ref of parsed.refs) {
    const { key, quote } = ref;
    const entries = bib?.filter(b => b.key === key);
    const docs = sources?.filter(s => s.key === key);
    const entry = entries?.[0], doc = docs?.[0];
    const add = (level, message, excerpt) => {
      const info = { level, message: key + ' · ' + message, excerpt };
      marks.push({ ...ref, ...info });
      if (quote) marks.push({ ...quote, ...info, companion: true });
    };
    if (!entries) add('review', 'Fix the BibTeX error to check this reference.');
    else if (!entry) add('bad', 'Missing from the project’s .bib files.');
    else if (entries.length > 1) add('bad', 'Duplicate bibliography key.');
    else if (!sources) add('review', 'Library unavailable. Retry the check.');
    else if (!doc) add('review', 'Bibliography entry found, but no indexed source with this key.');
    else if (docs.length > 1) add('review', 'Multiple indexed sources use this key.');
    else if ((doc.title && titleKey(doc.title) !== titleKey(entry.title)) ||
             (doc.year && entry.year && String(doc.year) !== String(entry.year))) {
      add('bad', 'Title or year differs from the library record for ' + doc.title);
    } else if (!quote) add('linked', 'Source linked to ' + doc.title + '. Claim not checked.');
    else {
      try {
        const body = await read(doc.docid);
        const needle = normalise(quote.value);
        const at = needle ? body.indexOf(needle) : -1;
        if (at < 0) add('review', 'Quotation not found in the indexed text of ' + doc.title + '. Check wording or OCR.');
        else add('match', 'Quotation matches ' + doc.title + ' (' + doc.docid + ')',
          [body.slice(Math.max(0, at - 100), at), body.slice(at, at + needle.length), body.slice(at + needle.length, at + needle.length + 100)]);
      } catch { add('review', 'Could not load the indexed text. Retry the check.'); }
    }
  }
  return marks.sort((a, b) => a.from - b.from);
}

export function citationReview(api, editor, root, getBib) {
  const summary = root.querySelector('.cite-summary'), detail = root.querySelector('.cite-detail');
  const next = root.querySelector('.cite-next');
  let timer, version = 0, marks = [], sources, current, previous;
  const texts = new Map();
  const read = id => {
    if (!texts.has(id)) texts.set(id, api.citationText(id).then(normalise));
    return texts.get(id);
  };
  function show(mark) {
    detail.replaceChildren(mark.message);
    if (mark.excerpt) {
      const [before, quote, after] = mark.excerpt;
      const highlight = document.createElement('mark');
      highlight.textContent = quote;
      const sample = document.createElement('blockquote');
      sample.dir = 'auto';
      sample.append(before, highlight, after);
      detail.append(sample);
    }
    detail.hidden = false;
  }
  editor.view.dom.addEventListener('click', event => {
    const el = event.target.closest('[data-citation]');
    if (el && marks[el.dataset.citation]) show(marks[el.dataset.citation]);
    else detail.hidden = true;
  });
  function schedule(path, refresh = false) {
    const token = ++version;
    clearTimeout(timer);
    if (current !== path || refresh) {
      texts.clear();
      sources = null;
      previous = null;
      root.hidden = true;
    }
    current = path;
    detail.hidden = true;
    next.disabled = true;
    marks = [];
    if (!path || !/\.(tex|ltx|md|markdown|mdown|mkd)$/i.test(path)) return;
    timer = setTimeout(async () => {
      if (editor.current !== path) return;
      const parsed = references(editor.text(path), !/\.(tex|ltx)$/i.test(path));
      if (!parsed.refs.length && !parsed.unmatched.length) { root.hidden = true; editor.markCitations([]); return; }
      if (parsed.refs.length && !sources) sources = api.citationSources().catch(() => null);
      const catalogue = await sources;
      if (version !== token) return;
      const result = await inspectReferences(parsed, getBib(), catalogue, read);
      if (version !== token || editor.current !== path) return;
      marks = result;
      editor.markCitations(marks);
      const items = marks.filter(m => !m.companion);
      const issues = items.filter(m => ['bad', 'review'].includes(m.level));
      const matches = items.filter(m => m.level === 'match').length;
      const linked = items.length - issues.length - matches;
      root.hidden = false;
      next.disabled = false;
      summary.textContent = [issues.length && issues.length + ' to review', matches && matches + (matches === 1 ? ' quote matched' : ' quotes matched'),
        linked && linked + (linked === 1 ? ' source linked' : ' sources linked')].filter(Boolean).join(' · ');
      next.textContent = issues.length ? 'Review next' : 'Inspect';
      const list = issues.length ? issues : items;
      next.onclick = () => {
        const mark = list.find(m => m.from > (previous ?? -1)) || list[0];
        previous = mark.from;
        editor.revealCitation(mark);
        show(mark);
      };
    }, 280);
  }
  root.querySelector('.cite-refresh').onclick = () => schedule(current, true);
  return schedule;
}
