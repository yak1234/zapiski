// docx agent tools (fake bridge), the ONLYOFFICE plugin's command builders (run against a fake Office JS API),
// and the zapiski-oo:// origin (URL mapping, CSP, request blocking).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { docxTools } from '../src/agent/tools-docx.mjs';
import { buildModeTools } from '../src/agent/modes.mjs';
import { COMMANDS, buildCommand, runCommand } from '../editor/onlyoffice-plugin/commands.js';
import {
  HOST_PAGE_URL, ONLYOFFICE_CSP, PLUGIN_CONFIG_URL, isBlockedRequest, resolveOnlyofficeUrl, serveOnlyoffice,
} from '../src/onlyoffice.mjs';

// ---- fake bridge: an in-memory document of paragraphs ------------------------------------------------------------

function fakeBridge(paras) {
  const doc = paras.map((text) => ({ text, style: 'Normal', contains: [] }));
  const calls = [];
  const list = () => doc.map((p, i) => ({ index: i + 1, text: p.text, style: p.style, contains: p.contains }));
  const at = (index) => doc[index - 1];
  return {
    doc, calls,
    dirty: false,
    async readParagraphs(p) { calls.push(['readParagraphs', p]); return list(); },
    async saveAuthorChanges(p) { calls.push(['saveAuthorChanges', p]); const saved = this.dirty; this.dirty = false; return { saved }; },
    async replaceParagraph(p, index, text, expected) {
      calls.push(['replaceParagraph', p, index, text, expected]);
      if (!at(index)) return { ok: false, error: `no paragraph ${index}` };
      if (expected !== undefined && expected !== null && at(index).text !== expected) return { ok: false, stale: true, current: at(index).text };
      at(index).text = text;
      return { ok: true };
    },
    async insertAfter(p, index, text) {
      calls.push(['insertAfter', p, index, text]);
      if (!at(index)) return { ok: false, error: `no paragraph ${index}` };
      doc.splice(index, 0, { text, style: at(index).style });
      return { ok: true, index: index + 1 };
    },
    async addComment(p, index, text) {
      calls.push(['addComment', p, index, text]);
      if (!at(index)) return { ok: false, error: `no paragraph ${index}` };
      at(index).comment = text;
      return { ok: true };
    },
  };
}

function setup({ paras = ['Title', 'Second paragraph.', 'Third.'], guard, lock = null, contextChars } = {}) {
  const bridge = fakeBridge(paras);
  const edits = [];
  const authorSaves = [];
  const checks = [];
  const g = guard ?? { check: async (c) => { checks.push(c); return { allow: true, reason: 'ok' }; } };
  const tools = docxTools({
    bridge, guard: g, onEdit: (e) => edits.push(e), getLock: () => lock, getUserMessage: () => 'fix it', contextChars,
    onAuthorSave: async (p) => { authorSaves.push(p); bridge.calls.push(['onAuthorSave', p]); },
  });
  const t = Object.fromEntries(tools.map((x) => [x.name, x]));
  const run = async (name, args) => (await t[name].execute('id', args)).content[0].text;
  return { bridge, edits, checks, t, run, authorSaves };
}

test('docx tools: names, labels, parameters', () => {
  const { t } = setup();
  for (const n of ['docx_read', 'docx_replace_paragraph', 'docx_insert_after', 'docx_add_comment']) {
    assert.ok(t[n], n);
    assert.ok(t[n].label && t[n].description && t[n].parameters, n);
  }
});

test('docx_read lists every paragraph with index and style, whole', async () => {
  const long = 'word '.repeat(5000).trim();
  const { run } = setup({ paras: ['Title', long, 'العربية'] });
  const out = await run('docx_read', { path: 'paper.docx' });
  assert.match(out, /^\[1\] \(Normal\) Title$/m);
  assert.ok(out.includes(`[2] (Normal) ${long}`));
  assert.match(out, /^\[3\] \(Normal\) العربية$/m);
});

test('docx_read too large for the context errors with sizes and offers a range', async () => {
  const { run } = setup({ paras: ['a'.repeat(500), 'b'.repeat(500)], contextChars: 600 });
  const out = await run('docx_read', { path: 'paper.docx' });
  assert.match(out, /^Error: /);
  assert.match(out, /2 paragraphs/);
  assert.match(out, /limit 600 characters/);
  assert.match(out, /fromIndex/);
  const part = await run('docx_read', { path: 'paper.docx', fromIndex: 2, toIndex: 2 });
  assert.equal(part, `[2] (Normal) ${'b'.repeat(500)}`);
});

test('docx_replace_paragraph refuses a stale oldText and changes nothing', async () => {
  const { run, bridge, edits } = setup();
  const out = await run('docx_replace_paragraph', { path: 'paper.docx', index: 2, oldText: 'Second paragraph (old).', newText: 'New.' });
  assert.match(out, /^Not replaced/);
  assert.ok(out.includes('Second paragraph.'), 'the current text is given whole');
  assert.equal(bridge.doc[1].text, 'Second paragraph.');
  assert.equal(edits.length, 0);
  assert.equal(bridge.calls.filter((c) => c[0] === 'replaceParagraph').length, 0);
});

test('docx_replace_paragraph replaces when oldText matches, passes it on, records the edit', async () => {
  const { run, bridge, edits, checks } = setup();
  const out = await run('docx_replace_paragraph', { path: 'paper.docx', index: 2, oldText: 'Second paragraph.', newText: 'A better second paragraph.' });
  assert.match(out, /^Replaced paragraph 2 of paper\.docx/);
  assert.deepEqual(bridge.doc.map((p) => p.text), ['Title', 'A better second paragraph.', 'Third.']);
  const call = bridge.calls.find((c) => c[0] === 'replaceParagraph');
  assert.deepEqual(call, ['replaceParagraph', 'paper.docx', 2, 'A better second paragraph.', 'Second paragraph.']);
  assert.deepEqual(edits, [{ path: 'paper.docx', target: 'disk' }]);
  assert.equal(checks.length, 1);
  assert.equal(checks[0].tool, 'docx_replace_paragraph');
  assert.deepEqual(checks[0].args, { path: 'paper.docx', index: 2, oldText: 'Second paragraph.', newText: 'A better second paragraph.' });
  assert.equal(checks[0].userMessage, 'fix it');
});

test('docx_replace_paragraph: the plugin finding the text changed meanwhile is a refusal too', async () => {
  const { run, bridge, edits } = setup();
  const orig = bridge.replaceParagraph;
  bridge.replaceParagraph = async (...a) => { bridge.doc[1].text = 'typed by the author'; return orig(...a); };
  const out = await run('docx_replace_paragraph', { path: 'paper.docx', index: 2, oldText: 'Second paragraph.', newText: 'X' });
  assert.match(out, /^Not replaced/);
  assert.ok(out.includes('typed by the author'));
  assert.equal(edits.length, 0);
});

test('docx_replace_paragraph refuses newlines, a missing index, non-.docx paths', async () => {
  const { run, edits } = setup();
  assert.match(await run('docx_replace_paragraph', { path: 'paper.docx', index: 2, oldText: 'Second paragraph.', newText: 'a\nb' }), /docx_insert_after/);
  assert.match(await run('docx_replace_paragraph', { path: 'paper.docx', index: 9, oldText: 'x', newText: 'y' }), /no paragraph 9.*3 paragraphs/s);
  assert.match(await run('docx_replace_paragraph', { path: 'notes.md', index: 1, oldText: 'x', newText: 'y' }), /not a \.docx/);
  assert.match(await run('docx_replace_paragraph', { path: 'paper.docx', index: 0, oldText: 'x', newText: 'y' }), /index/);
  assert.equal(edits.length, 0);
});

test('docx edits are blocked when the guard blocks, and refused under a selection lock', async () => {
  const blocked = setup({ guard: { check: async () => ({ allow: false, reason: 'not asked' }) } });
  assert.equal(await blocked.run('docx_insert_after', { path: 'paper.docx', index: 1, text: 'x' }), 'Blocked: not asked');
  assert.equal(blocked.bridge.doc.length, 3);
  const locked = setup({ lock: { path: 'main.tex', text: 'sel' } });
  assert.match(await locked.run('docx_add_comment', { path: 'paper.docx', index: 1, text: 'x' }), /^Refused/);
  assert.equal(locked.bridge.calls.length, 0);
});

test('docx_insert_after and docx_add_comment', async () => {
  const { run, bridge, edits } = setup();
  assert.match(await run('docx_insert_after', { path: 'paper.docx', index: 1, text: 'Inserted.' }), /^Inserted paragraph 2 after paragraph 1 of paper\.docx/);
  assert.deepEqual(bridge.doc.map((p) => p.text), ['Title', 'Inserted.', 'Second paragraph.', 'Third.']);
  assert.match(await run('docx_add_comment', { path: 'paper.docx', index: 3, text: 'Source?' }), /^Added a comment to paragraph 3 of paper\.docx/);
  assert.equal(bridge.doc[2].comment, 'Source?');
  assert.equal(edits.length, 2);
});

test('a bridge failure is shown verbatim', async () => {
  const { run, bridge } = setup();
  bridge.readParagraphs = async () => { throw new Error('ONLYOFFICE: x2t failed with code 89'); };
  assert.equal(await run('docx_read', { path: 'paper.docx' }), 'Error: ONLYOFFICE: x2t failed with code 89');
});

test('docx_read marks paragraphs that hold more than plain text; replace refuses them, naming what they hold', async () => {
  const { run, bridge, edits } = setup();
  bridge.doc[1].contains = ['footnote reference', 'field'];
  const out = await run('docx_read', { path: 'paper.docx' });
  assert.match(out, /^\[2\] \(Normal\) \[contains: footnote reference, field\] Second paragraph\.$/m);
  assert.match(out, /^\[3\] \(Normal\) Third\.$/m);
  const r = await run('docx_replace_paragraph', { path: 'paper.docx', index: 2, oldText: 'Second paragraph.', newText: 'X' });
  assert.match(r, /^Not replaced/);
  assert.match(r, /footnote reference, field/);
  assert.equal(bridge.doc[1].text, 'Second paragraph.');
  assert.ok(!bridge.calls.some((c) => c[0] === 'replaceParagraph'));
  assert.equal(edits.length, 0);
  // Inserting after it or commenting on it is still fine.
  assert.match(await run('docx_insert_after', { path: 'paper.docx', index: 2, text: 'New.' }), /^Inserted/);
});

test('docx_read escapes line breaks and backslashes inside a paragraph; replace takes oldText raw or escaped', async () => {
  const { run, bridge } = setup({ paras: ['one\nline two', 'back\\slash', 'x'] });
  const out = await run('docx_read', { path: 'paper.docx' });
  assert.deepEqual(out.split('\n'), ['[1] (Normal) one\\nline two', '[2] (Normal) back\\\\slash', '[3] (Normal) x']);
  assert.match(await run('docx_replace_paragraph', { path: 'paper.docx', index: 1, oldText: 'one\\nline two', newText: 'joined' }), /^Replaced/);
  assert.deepEqual(bridge.calls.find((c) => c[0] === 'replaceParagraph'), ['replaceParagraph', 'paper.docx', 1, 'joined', 'one\nline two']);
  assert.match(await run('docx_replace_paragraph', { path: 'paper.docx', index: 2, oldText: 'back\\slash', newText: 'b' }), /^Replaced/);
});

test('newText and insert text are unescaped like docx_read shows them (\\\\ → \\; \\n is a line break, refused)', async () => {
  const { run, bridge } = setup();
  assert.match(await run('docx_replace_paragraph', { path: 'paper.docx', index: 2, oldText: 'Second paragraph.', newText: 'C:\\\\dir and \\cite' }), /^Replaced/);
  assert.equal(bridge.doc[1].text, 'C:\\dir and \\cite');
  assert.match(await run('docx_replace_paragraph', { path: 'paper.docx', index: 3, oldText: 'Third.', newText: 'a\\nb' }), /line break/);
  assert.match(await run('docx_insert_after', { path: 'paper.docx', index: 1, text: 'x\\ny' }), /line break/);
  assert.match(await run('docx_insert_after', { path: 'paper.docx', index: 1, text: 'back\\\\slash' }), /^Inserted/);
  assert.equal(bridge.doc[1].text, 'back\\slash');
});

test('docx_insert_after refuses line breaks', async () => {
  const { run, bridge, edits } = setup();
  assert.match(await run('docx_insert_after', { path: 'paper.docx', index: 1, text: 'a\nb' }), /line break/);
  assert.equal(bridge.doc.length, 3);
  assert.equal(edits.length, 0);
});

test('unsaved author changes are saved and checkpointed before the agent edit, as a separate write', async () => {
  const { run, bridge, authorSaves } = setup();
  bridge.dirty = true;
  assert.match(await run('docx_replace_paragraph', { path: 'paper.docx', index: 2, oldText: 'Second paragraph.', newText: 'New.' }), /^Replaced/);
  const order = bridge.calls.map((c) => c[0]);
  assert.ok(order.indexOf('saveAuthorChanges') < order.indexOf('onAuthorSave'));
  assert.ok(order.indexOf('onAuthorSave') < order.indexOf('replaceParagraph'));
  assert.deepEqual(authorSaves, ['paper.docx']);
  // A clean tab: nothing to save, no extra checkpoint.
  assert.match(await run('docx_add_comment', { path: 'paper.docx', index: 1, text: 'c' }), /^Added/);
  assert.deepEqual(authorSaves, ['paper.docx']);
});

test('editor mode includes the docx tools, ask mode does not', () => {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zapiski-docx-mode-')));
  const deps = {
    folder, guard: { check: async () => ({ allow: true }) }, buffers: { get: () => undefined, set: () => {} },
    baseUrl: 'http://127.0.0.1:1', ui: { docx: fakeBridge([]) }, compiler: {}, getCompileArgs: () => ({}),
  };
  const names = buildModeTools('editor', deps).map((t) => t.name);
  for (const n of ['docx_read', 'docx_replace_paragraph', 'docx_insert_after', 'docx_add_comment']) assert.ok(names.includes(n), n);
  assert.ok(!buildModeTools('ask', deps).some((t) => t.name.startsWith('docx_')));
});

// ---- plugin command builders against a fake Office JS API --------------------------------------------------------

function fakeApi(texts) {
  const made = [];
  const style = (name) => ({ GetName: () => name });
  const para = (text, styleName = 'Normal') => {
    const p = {
      text, styleName, comments: [],
      // ONLYOFFICE internals: a run (0x27) of text items (0x01) and the paragraph end (0x04), unless a test adds more.
      content: [{ Type: 0x27, GetReviewType: () => 0, Content: [{ Type: 0x01 }, { Type: 0x02 }, { Type: 0x04 }] }],
      private_GetImpl: () => ({ Content: p.content }),
      GetText: (opts) => { p.lastOpts = opts; return `${p.text}\r\n`; }, // ONLYOFFICE appends the paragraph separator
      GetStyle: () => style(p.styleName),
      SetStyle: (s) => { p.styleName = s.GetName(); return true; },
      SetText: (t) => { p.text = t; return {}; },
      AddComment: (t, author) => { p.comments.push({ t, author }); return {}; },
      InsertParagraph: (t, pos, ret) => {
        const np = para(t, 'Normal');
        np.pos = pos;
        made.push(np);
        list.splice(list.indexOf(p) + 1, 0, np);
        return ret ? np : p;
      },
    };
    return p;
  };
  const list = texts.map((t, i) => para(t, i === 0 ? 'Heading 1' : 'Normal'));
  return { list, made, Api: { GetDocument: () => ({ GetAllParagraphs: () => list.slice() }) } };
}

test('commands: names', () => {
  assert.deepEqual(COMMANDS, ['readParagraphs', 'replaceParagraph', 'insertAfter', 'addComment']);
});

test('command builders give plain scope data and self-contained functions', () => {
  const c = buildCommand('replaceParagraph', { index: 2, text: 'new', expected: 'old' });
  assert.deepEqual(c.scope, { index: 2, text: 'new', expected: 'old' });
  assert.equal(typeof c.fn, 'function');
  // callCommand sends the function as source text: it must not close over anything but Api and Asc.scope.
  const src = c.fn.toString();
  assert.doesNotMatch(src, /\bimport\b|\brequire\(/);
  assert.throws(() => buildCommand('replaceParagraph', { index: 0, text: 'x' }), /index/);
  assert.throws(() => buildCommand('replaceParagraph', { index: 1.5, text: 'x' }), /index/);
  assert.throws(() => buildCommand('insertAfter', { index: 1, text: 3 }), /text/);
  assert.throws(() => buildCommand('nope', {}), /unknown/);
});

test('readParagraphs: 1-based indices, text without numbering, style names', () => {
  const { Api, list } = fakeApi(['Title', 'Body one', 'Body two']);
  const r = runCommand(buildCommand('readParagraphs', {}), Api);
  assert.deepEqual(r, [
    { index: 1, text: 'Title', style: 'Heading 1', contains: [] },
    { index: 2, text: 'Body one', style: 'Normal', contains: [] },
    { index: 3, text: 'Body two', style: 'Normal', contains: [] },
  ]);
  assert.equal(list[0].lastOpts.Numbering, false);
});

test('readParagraphs names what a paragraph holds besides plain text runs', () => {
  const { Api, list } = fakeApi(['Title', 'Body one', 'Body two']);
  list[1].content = [
    { Type: 0x27, GetReviewType: () => 0, Content: [{ Type: 0x01 }, { Type: 0x39 }, { Type: 0x45 }, { Type: 0x46 }, { Type: 0x16 }] },
    { Type: 0x30, Content: [] }, { Type: 0x29 }, { Type: 0x26 }, { Type: 0x47 }, { Type: 0x44 },
  ];
  list[2].content = [{ Type: 0x27, GetReviewType: () => 1, Content: [{ Type: 0x01 }, { Type: 0x15 }, { Type: 0x10 }] }, { Type: 0x99 }];
  const r = runCommand(buildCommand('readParagraphs', {}), Api);
  assert.deepEqual(r[0].contains, []);
  assert.deepEqual(r[1].contains, ['footnote reference', 'field', 'image or drawing', 'hyperlink', 'comment anchor', 'equation', 'bookmark', 'content control']);
  assert.deepEqual(r[2].contains, ['tracked change', 'other element (type 153)']);
});

test('bookmarks are named; _GoBack is explained', () => {
  const { Api, list } = fakeApi(['Title', 'Body']);
  list[1].content = [
    { Type: 0x47, GetBookmarkName: () => '_GoBack' }, { Type: 0x27, GetReviewType: () => 0, Content: [{ Type: 0x01 }] },
    { Type: 0x47, GetBookmarkName: () => '_GoBack' }, { Type: 0x47, GetBookmarkName: () => 'sec:intro' },
  ];
  const r = runCommand(buildCommand('readParagraphs', {}), Api);
  assert.deepEqual(r[1].contains, ["bookmark _GoBack (Word's hidden last-edit position)", 'bookmark sec:intro']);
});

test('replaceParagraph refuses a paragraph that holds more than plain text runs; nothing changes', () => {
  const { Api, list } = fakeApi(['Title', 'Body one']);
  list[1].content = [{ Type: 0x27, GetReviewType: () => 0, Content: [{ Type: 0x01 }, { Type: 0x39 }] }];
  assert.deepEqual(runCommand(buildCommand('replaceParagraph', { index: 2, text: 'X', expected: 'Body one' }), Api), { ok: false, complex: true, contains: ['footnote reference'] });
  assert.equal(list[1].text, 'Body one');
});

test('replaceParagraph: replaces when expected matches; refuses stale with the current text', () => {
  const { Api, list } = fakeApi(['Title', 'Body one']);
  assert.deepEqual(runCommand(buildCommand('replaceParagraph', { index: 2, text: 'X', expected: 'stale' }), Api), { ok: false, stale: true, current: 'Body one' });
  assert.equal(list[1].text, 'Body one');
  assert.deepEqual(runCommand(buildCommand('replaceParagraph', { index: 2, text: 'X', expected: 'Body one' }), Api), { ok: true });
  assert.equal(list[1].text, 'X');
  const missing = runCommand(buildCommand('replaceParagraph', { index: 5, text: 'X', expected: 'a' }), Api);
  assert.equal(missing.ok, false);
  assert.match(missing.error, /no paragraph 5.*2 paragraphs/);
});

test('insertAfter: new paragraph after, with the same style', () => {
  const { Api, list } = fakeApi(['Title', 'Body one']);
  assert.deepEqual(runCommand(buildCommand('insertAfter', { index: 1, text: 'New' }), Api), { ok: true, index: 2 });
  assert.deepEqual(list.map((p) => p.text), ['Title', 'New', 'Body one']);
  assert.equal(list[1].pos, 'after');
  assert.equal(list[1].styleName, 'Heading 1');
});

test('addComment: on the paragraph, author Zapiski agent', () => {
  const { Api, list } = fakeApi(['Title', 'Body one']);
  assert.deepEqual(runCommand(buildCommand('addComment', { index: 2, text: 'Check this' }), Api), { ok: true });
  assert.deepEqual(list[1].comments, [{ t: 'Check this', author: 'Zapiski agent' }]);
});

// ---- zapiski-oo:// origin -----------------------------------------------------------------------------------------

test('zapiski-oo URLs map to their roots; traversal and other hosts are refused', () => {
  const roots = { vendor: '/v', host: '/h', plugin: '/p' };
  assert.equal(resolveOnlyofficeUrl('zapiski-oo://onlyoffice/vendor/web-apps/apps/api/documents/api.js', roots), '/v/web-apps/apps/api/documents/api.js');
  assert.equal(resolveOnlyofficeUrl(HOST_PAGE_URL + '?id=1', roots), '/h/host.html');
  assert.equal(resolveOnlyofficeUrl(PLUGIN_CONFIG_URL, roots), '/p/config.json');
  assert.equal(resolveOnlyofficeUrl('zapiski-oo://onlyoffice/vendor/%2e%2e/%2e%2e/etc/passwd', roots), null);
  assert.equal(resolveOnlyofficeUrl('zapiski-oo://onlyoffice/vendor/a%5c..%5c..%5cx', roots), null);
  assert.equal(resolveOnlyofficeUrl('zapiski-oo://other/vendor/x', roots), null);
  assert.equal(resolveOnlyofficeUrl('zapiski-oo://onlyoffice/secret/x', roots), null);
  assert.equal(resolveOnlyofficeUrl('file:///etc/passwd', roots), null);
});

test('served files carry the CSP and their type; missing build says how to fetch it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zapiski-oo-'));
  const roots = { vendor: path.join(dir, 'v'), host: path.join(dir, 'h'), plugin: path.join(dir, 'p') };
  fs.mkdirSync(roots.host);
  fs.writeFileSync(path.join(roots.host, 'host.html'), '<p>hi</p>');
  const ok = await serveOnlyoffice(HOST_PAGE_URL, roots);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('content-security-policy'), ONLYOFFICE_CSP);
  assert.match(ok.headers.get('content-type'), /text\/html/);
  const miss = await serveOnlyoffice('zapiski-oo://onlyoffice/vendor/web-apps/apps/api/documents/api.js', roots);
  assert.equal(miss.status, 404);
  assert.match(await miss.text(), /npm run build/);
  assert.equal((await serveOnlyoffice('zapiski-oo://onlyoffice/vendor/../x', roots)).status, 403);
});

test('CSP: no network origins, wasm and eval only on this origin', () => {
  assert.match(ONLYOFFICE_CSP, /'wasm-unsafe-eval'/);
  assert.doesNotMatch(ONLYOFFICE_CSP, /https?:|\*|wss?:/);
  assert.match(ONLYOFFICE_CSP, /connect-src zapiski-oo:\/\/onlyoffice blob: data:/);
});

test('remote requests from ONLYOFFICE frames are blocked; the app’s own are not', () => {
  assert.equal(isBlockedRequest({ url: 'https://api.onlyoffice.com/x', frameUrl: 'zapiski-oo://onlyoffice/vendor/web-apps/apps/documenteditor/main/index.html' }), true);
  assert.equal(isBlockedRequest({ url: 'wss://x/doc', referrer: 'zapiski-oo://onlyoffice/host/host.html' }), true);
  assert.equal(isBlockedRequest({ url: 'https://x/y', referrer: 'blob:zapiski-oo://onlyoffice/5f1c' }), true);
  assert.equal(isBlockedRequest({ url: 'https://x/y', frameUrl: 'blob:zapiski-oo://onlyoffice/5f1c' }), true);
  assert.equal(isBlockedRequest({ url: 'file:///etc/passwd', frameUrl: 'zapiski-oo://onlyoffice/host/host.html' }), true);
  assert.equal(isBlockedRequest({ url: 'blob:zapiski-oo://onlyoffice/123', frameUrl: 'zapiski-oo://onlyoffice/host/host.html' }), false);
  assert.equal(isBlockedRequest({ url: 'zapiski-oo://onlyoffice/vendor/sdkjs/word/sdk-all.js', frameUrl: 'zapiski-oo://onlyoffice/host/host.html' }), false);
  assert.equal(isBlockedRequest({ url: 'http://127.0.0.1:5000/api', frameUrl: 'http://127.0.0.1:5000/' }), false);
});

test('mixed character formatting: text runs whose properties differ are named, and replace refuses; same formatting is plain', () => {
  const { Api, list } = fakeApi(['Title', 'Body one', 'Body two']);
  const pr = (k) => ({ k, IsEqual: (o) => !!o && o.k === k });
  const run = (k, items = [{ Type: 0x01 }, { Type: 0x02 }]) => ({ Type: 0x27, GetReviewType: () => 0, Pr: pr(k), Content: items });
  list[1].content = [run('plain'), run('italic'), run('plain'), run('end-only', [{ Type: 0x04 }])];
  list[2].content = [run('plain'), run('plain', [{ Type: 0x01 }, { Type: 0x15 }]), run('bold', [{ Type: 0x04 }])];
  const r = runCommand(buildCommand('readParagraphs', {}), Api);
  assert.deepEqual(r[1].contains, ['mixed character formatting (3 runs)']);
  assert.deepEqual(r[2].contains, [], 'same formatting in every text run; the paragraph-end run does not count');
  assert.deepEqual(runCommand(buildCommand('replaceParagraph', { index: 2, text: 'X', expected: 'Body one' }), Api), { ok: false, complex: true, contains: ['mixed character formatting (3 runs)'] });
  assert.equal(list[1].text, 'Body one');
  assert.deepEqual(runCommand(buildCommand('replaceParagraph', { index: 3, text: 'Y', expected: 'Body two' }), Api), { ok: true });
});
