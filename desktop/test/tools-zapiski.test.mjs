import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { folderTools } from '../src/agent/tools-folder.mjs';
import { zapiskiTools } from '../src/agent/tools-zapiski.mjs';
import { editorTools } from '../src/agent/tools-editor.mjs';
import { checkCiteKeysInFile } from '../src/agent/tools-editor.mjs';

const LONG = 'First line of the passage, quite long. '.repeat(400);
const PASSAGE = { docid: 'abc123', file: 'zapiski://lit/a.md', title: 'A book', citekey: 'smith2020', line_start: 10, line_end: 12, total_lines: 99,
  text: `Colonial rule was main-\ntained by force.\nThe \u201cquestion\u201d remained open. ${LONG}` };
const requests = [];
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    requests.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : null });
    const u = new URL(req.url, 'http://x');
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (u.pathname === '/api/search' && JSON.parse(body).query === 'hashed') return send(200, { results: [{ docid: '#abc123', collection: 'lit', rel_path: 'a.md', title: 'A book', citekey: 'smith2020', line_start: 10, line_end: 12, score: 0.9 }] });
    if (u.pathname === '/api/document' && u.searchParams.get('ref') === '#hashed') return send(200, { ...PASSAGE, docid: '#abc123' });
    if (u.pathname === '/api/search') return send(200, { results: [{ docid: 'abc123', collection: 'lit', rel_path: 'a.md', title: 'A book', citekey: 'smith2020', snippet: '10: ...ained by force.\n11: The \u201cquestion\u201d remained open. First line of the passage, quite lo...', line_start: 10, line_end: 12, score: 0.9 }] });
    if (u.pathname === '/api/document') return u.searchParams.get('ref') === 'missing' ? send(404, { error: 'No document matches missing' }) : send(200, PASSAGE);
    if (u.pathname === '/api/collections') return send(200, [{ name: 'lit', docs: 3 }]);
    if (u.pathname === '/api/collections/lit/documents') return send(200, [{ docid: 'abc123', title: 'A book' }]);
    if (u.pathname === '/api/bibtex') return send(200, { key: 'smith2020', bibtex: '@book{smith2020,\n title={A book}\n}' });
    send(404, { error: 'nope' });
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const baseUrl = `http://127.0.0.1:${server.address().port}`;
after(() => server.close());

test('search passes the collection filter, maps mode, returns passages whole', async () => {
  const [search] = zapiskiTools({ baseUrl }).filter((t) => t.name === 'search');
  requests.length = 0;
  const r = await search.execute('i', { query: 'colonial', collections: ['lit'], mode: 'query', limit: 5 });
  assert.deepEqual(requests[0].body.collections, ['lit']);
  assert.equal(requests[0].body.limit, 5);
  assert.equal(requests[0].body.mode, 'hybrid');
  assert.ok(r.content[0].text.includes(PASSAGE.text), 'passage whole');
  assert.ok(!r.content[0].text.includes('10: ...ained'), 'server snippet not used');
  assert.match(requests[1].url, /\/api\/document\?.*ref=%23abc123.*from=10.*count=3/);
  requests.length = 0;
  await search.execute('i', { query: 'x', mode: 'search' });
  assert.equal(requests[0].body.mode, 'keyword');
});

test('docids that already start with # (as zapiski serve returns them) are not given a second #', async () => {
  const t = Object.fromEntries(zapiskiTools({ baseUrl }).map((x) => [x.name, x]));
  requests.length = 0;
  const r = await t.search.execute('i', { query: 'hashed' });
  assert.match(requests[1].url, /\/api\/document\?ref=%23abc123&/);
  assert.ok(r.content[0].text.includes(PASSAGE.text), 'passage fetched');
  assert.ok(r.content[0].text.includes('[#abc123, citekey smith2020]'));
  assert.ok(!r.content[0].text.includes('##'));
  const g = await t.get.execute('i', { ref: '#hashed' });
  assert.ok(g.content[0].text.includes('[#abc123, citekey smith2020]'));
  assert.ok(!g.content[0].text.includes('##'));
});

test('get, multi_get, list tools, bibtex_for', async () => {
  const t = Object.fromEntries(zapiskiTools({ baseUrl }).map((x) => [x.name, x]));
  assert.deepEqual(Object.keys(t).sort(), ['bibtex_for', 'get', 'list_collections', 'list_documents', 'multi_get', 'search']);
  requests.length = 0;
  const g = await t.get.execute('i', { ref: '#abc123', fromLine: 10, lines: 3 });
  assert.match(requests[0].url, /ref=%23abc123/);
  assert.match(requests[0].url, /from=10/);
  assert.match(requests[0].url, /count=3/);
  assert.ok(g.content[0].text.includes(PASSAGE.text));
  const m = await t.multi_get.execute('i', { refs: ['#abc123', 'missing'] });
  assert.ok(m.content[0].text.includes(PASSAGE.text));
  assert.match(m.content[0].text, /No document matches missing/);
  assert.match((await t.list_collections.execute('i', {})).content[0].text, /lit/);
  assert.match((await t.list_documents.execute('i', { collection: 'lit' })).content[0].text, /abc123/);
  assert.match((await t.bibtex_for.execute('i', { ref: '#abc123' })).content[0].text, /@book\{smith2020/);
});

test('server errors are shown verbatim', async () => {
  const t = Object.fromEntries(zapiskiTools({ baseUrl }).map((x) => [x.name, x]));
  assert.match((await t.get.execute('i', { ref: 'missing' })).content[0].text, /404.*No document matches missing/s);
  const dead = zapiskiTools({ baseUrl: 'http://127.0.0.1:1' }).find((x) => x.name === 'list_collections');
  assert.match((await dead.execute('i', {})).content[0].text, /^Error/);
});

function editorSetup({ files, getDocument, lock = null, bibs = { 'refs.bib': '@book{smith2020,\n title={A book},\n year={2020}\n}\n' } } = {}) {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zapiski-ed-')));
  for (const [n, c] of Object.entries({ ...bibs, ...files })) fs.writeFileSync(path.join(folder, n), c);
  const opened = [];
  const buffers = new Map();
  const ft = folderTools({ folder, guard: { check: async () => ({ allow: true, reason: 'ok' }) }, contextChars: 1e6,
    buffers: { get: (p) => buffers.get(p), set: (p, t) => buffers.set(p, t) }, getLock: () => lock });
  const compiler = { compile: async (a) => ({ ok: false, cancelled: false, problems: [{ severity: 'error', file: 'main.tex', line: 3, message: 'Undefined control sequence' }], log: 'LOGTEXT', ms: 12, args: a }) };
  const tools = editorTools({ getDocument, folder, compiler, ui: { openFile: (a) => opened.push(a) }, baseUrl,
    getCompileArgs: () => ({ main: 'main.tex', engine: 'xelatex', buffers: {} }), applyEdit: ft.applyEdit });
  return { folder, opened, t: Object.fromEntries(tools.map((x) => [x.name, x])), read: (n) => fs.readFileSync(path.join(folder, n), 'utf8') };
}
const quoteArgs = (o = {}) => ({ path: 'main.tex', afterText: 'Anchor sentence.', quoteText: 'maintained by force', ref: '#abc123', fromLine: 10, toLine: 12, citeKey: 'smith2020', ...o });

test('compile reports status and problems', async () => {
  const { t } = editorSetup({ files: {} });
  const r = (await t.compile.execute('i', {})).content[0].text;
  assert.match(r, /main\.tex:3/);
  assert.match(r, /Undefined control sequence/);
  assert.match(r, /LOGTEXT/);
});

test('open_file and bib_keys', async () => {
  const { t, opened } = editorSetup({ files: {} });
  await t.open_file.execute('i', { path: 'a.tex', line: 4 });
  assert.deepEqual(opened, [{ path: 'a.tex', line: 4 }]);
  assert.match((await t.bib_keys.execute('i', {})).content[0].text, /smith2020/);
  const bad = editorSetup({ files: {}, bibs: { 'bad.bib': '@book{x,\n title={unclosed\n' } });
  assert.match((await bad.t.bib_keys.execute('i', {})).content[0].text, /bad\.bib/);
});

test('insert_quote inserts once for a valid quote (LaTeX)', async () => {
  const { t, read } = editorSetup({ files: { 'main.tex': 'Intro. Anchor sentence. End.' } });
  const r = (await t.insert_quote.execute('i', quoteArgs())).content[0].text;
  assert.equal(read('main.tex'), 'Intro. Anchor sentence. \\enquote{maintained by force}\\parencite{smith2020} End.');
  assert.match(r, /Inserted/);
});

test('insert_quote Markdown format', async () => {
  const { t, read } = editorSetup({ files: { 'n.md': 'Anchor sentence. Rest.' } });
  await t.insert_quote.execute('i', quoteArgs({ path: 'n.md' }));
  assert.equal(read('n.md'), 'Anchor sentence. "maintained by force" [smith2020] Rest.');
});

test('insert_quote adds one space after the anchor unless it ends in whitespace or ( [ { ~; the description says so', async () => {
  for (const [anchor, sep] of [['Anchor sentence.', ' '], ['Anchor sentence. ', ''], ['Anchor sentence\n', ''], ['(see', ' '], ['note (', ''], ['[', ''], ['\\footnote{', ''], ['p.~', '']]) {
    const { t, read } = editorSetup({ files: { 'main.tex': `X ${anchor}Y` } });
    await t.insert_quote.execute('i', quoteArgs({ afterText: `X ${anchor}` }));
    assert.equal(read('main.tex'), `X ${anchor}${sep}\\enquote{maintained by force}\\parencite{smith2020}Y`, JSON.stringify(anchor));
  }
  const { t } = editorSetup({ files: {} });
  assert.match(t.insert_quote.description, /space/i);
});

test('insert_quote refuses a quote not in the passage and says why', async () => {
  const { t, read } = editorSetup({ files: { 'main.tex': 'Anchor sentence.' } });
  const r = (await t.insert_quote.execute('i', quoteArgs({ quoteText: 'maintained by kindness' }))).content[0].text;
  assert.match(r, /not found in the passage/i);
  assert.equal(read('main.tex'), 'Anchor sentence.');
});

test('insert_quote refuses an unknown cite key', async () => {
  const { t, read } = editorSetup({ files: { 'main.tex': 'Anchor sentence.' } });
  const r = (await t.insert_quote.execute('i', quoteArgs({ citeKey: 'ghost1999' }))).content[0].text;
  assert.match(r, /ghost1999/);
  assert.match(r, /not in the folder's \.bib/);
  assert.equal(read('main.tex'), 'Anchor sentence.');
});

test('insert_quote requires afterText exactly once and respects the selection lock', async () => {
  const dup = editorSetup({ files: { 'main.tex': 'Anchor sentence. Anchor sentence.' } });
  assert.match((await dup.t.insert_quote.execute('i', quoteArgs())).content[0].text, /2 times/);
  assert.equal(dup.read('main.tex'), 'Anchor sentence. Anchor sentence.');
  const locked = editorSetup({ files: { 'main.tex': 'Anchor sentence. Other.' }, lock: { path: 'main.tex', text: 'Other.' } });
  assert.match((await locked.t.insert_quote.execute('i', quoteArgs())).content[0].text, /outside the author's selection/);
  assert.equal(locked.read('main.tex'), 'Anchor sentence. Other.');
});

test('checkCiteKeysInFile reports unknown keys, or the bib error', async () => {
  const { folder } = editorSetup({ files: {} });
  const ok = await checkCiteKeysInFile(folder, 'main.tex', 'x \\cite{smith2020}');
  assert.equal(ok, null);
  const bad = await checkCiteKeysInFile(folder, 'main.tex', 'x \\parencite{nope} \\cite{smith2020,nada}');
  assert.match(bad, /nope/);
  assert.match(bad, /nada/);
  assert.equal(await checkCiteKeysInFile(folder, 'notes.md', 'x \\cite{nope}'), null);
});

test('contextChars: get, multi_get and search error with sizes and point to line ranges', async () => {
  const t = Object.fromEntries(zapiskiTools({ baseUrl, contextChars: 1000 }).map((x) => [x.name, x]));
  const g = (await t.get.execute('i', { ref: '#abc123' })).content[0].text;
  assert.match(g, new RegExp(`${PASSAGE.text.length} characters`));
  assert.match(g, /fromLine/);
  assert.ok(!g.includes('Colonial rule'));
  assert.match((await t.multi_get.execute('i', { refs: ['#abc123'] })).content[0].text, /too large/);
  const s = (await t.search.execute('i', { query: 'x' })).content[0].text;
  assert.match(s, /too large/);
  assert.match(s, /#abc123/);
});

test('insert_quote escapes LaTeX specials in .tex after verifying the raw text', async () => {
  PASSAGE.text += '\nA 50% share & more_stuff.';
  const { t, read } = editorSetup({ files: { 'main.tex': 'Anchor sentence.' } });
  await t.insert_quote.execute('i', quoteArgs({ quoteText: 'A 50% share & more_stuff.' }));
  assert.equal(read('main.tex'), 'Anchor sentence. \\enquote{A 50\\% share \\& more\\_stuff.}\\parencite{smith2020}');
});

test('a real passage cannot be inserted under an unrelated, duplicate or reassigned bibliography key', async () => {
  for (const [key, bib, reason] of [
    ['other', '@book{other, title={Other}}', /belongs to smith2020/],
    ['smith2020', '@book{smith2020, title={Other}}', /metadata/],
    ['smith2020', '@book{smith2020, title={A book}}\n@book{smith2020, title={Other}}', /duplicate/],
  ]) {
    const { t, read } = editorSetup({ files: { 'main.tex': 'Anchor sentence.' }, bibs: { 'refs.bib': bib } });
    const r = await t.insert_quote.execute('i', quoteArgs({ citeKey: key }));
    assert.match(r.content[0].text, reason);
    assert.equal(read('main.tex'), 'Anchor sentence.');
  }
});

test('document pin limits retrieval, evidence and BibTeX to the chosen source', async () => {
  const doc = { docid: '#abc123', collection: 'lit', label: 'A book' };
  const tools = Object.fromEntries(zapiskiTools({ baseUrl, getDocument: () => doc }).map(t => [t.name, t]));
  requests.length = 0;
  const r = await tools.search.execute('i', { query: 'colonial', collections: ['other'] });
  assert.equal(requests[0].body.docid, doc.docid);
  assert.deepEqual(requests[0].body.collections, ['lit']);
  assert.equal(r.details.evidence[0].text, PASSAGE.text);
  for (const tool of [tools.get, tools.multi_get, tools.bibtex_for]) {
    const res = await tool.execute('i', { ref: '#abcdef', refs: ['#abcdef'] });
    assert.match(res.content[0].text, /limited to #abc123/);
  }
  assert.equal(requests.length, 2);
  doc.docid = '#aaaaaa';
  const wrong = await tools.search.execute('i', { query: 'colonial' });
  assert.match(wrong.content[0].text, /limited to #aaaaaa/);
  assert.equal(wrong.details.evidence, undefined);
});

test('a matching quotation from a different document cannot be inserted while pinned', async () => {
  const original = 'Intro. Anchor sentence. End.';
  const { t, read } = editorSetup({ files: { 'main.tex': original }, getDocument: () => ({ docid: '#999999' }) });
  const result = await t.insert_quote.execute('i', quoteArgs());
  assert.match(result.content[0].text, /Nothing inserted: use the selected document/);
  assert.equal(read('main.tex'), original);
});

test('retrieval preferences are used when the agent omits mode and limit', async () => {
  const getPreferences = () => ({ searchMode:'meaning', searchLimit:6, rerank:false });
  const search = zapiskiTools({baseUrl, getPreferences}).find(t => t.name === 'search');
  requests.length = 0;
  await search.execute('id', {query:'colonial'});
  assert.deepEqual(requests[0].body, {query:'colonial', mode:'meaning', limit:6, rerank:false});
});
