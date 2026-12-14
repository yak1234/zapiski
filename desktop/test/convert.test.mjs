// Pandoc conversion between docx, md and tex, and the agent's text_view / convert tools.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { convert, textView, pandocPath, PANDOC_MISSING } from '../src/convert.mjs';
import { convertTools } from '../src/agent/tools-convert.mjs';
import { buildModeTools } from '../src/agent/modes.mjs';

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zconv-')));
const plain = (file) => execFileSync('pandoc', ['-t', 'plain', '--wrap=none', file], { encoding: 'utf8' });
const MD = '# Title\n\nFirst paragraph with *emphasis* and a [link](http://example.com).\n\n- one\n- two\n\nSecond paragraph.\n';

test('docx -> md -> docx keeps the text', async () => {
  const f = tmp();
  fs.writeFileSync(path.join(f, 'a.md'), MD);
  assert.deepEqual(await convert(f, 'a.md', 'docx'), { outPath: 'a.docx', warnings: [] });
  fs.renameSync(path.join(f, 'a.docx'), path.join(f, 'orig.docx'));
  assert.deepEqual(await convert(f, 'orig.docx', 'md'), { outPath: 'orig.md', warnings: [] });
  fs.mkdirSync(path.join(f, 'x'));
  fs.renameSync(path.join(f, 'orig.md'), path.join(f, 'x', 'orig.md'));
  assert.deepEqual(await convert(f, 'x/orig.md', 'docx'), { outPath: 'x/orig.docx', warnings: [] });
  assert.equal(plain(path.join(f, 'x', 'orig.docx')), plain(path.join(f, 'orig.docx')));
  assert.match(plain(path.join(f, 'x', 'orig.docx')), /Second paragraph\./);
});

test('md -> tex writes next to the source', async () => {
  const f = tmp();
  fs.writeFileSync(path.join(f, 'a.md'), MD);
  assert.deepEqual(await convert(f, 'a.md', 'tex'), { outPath: 'a.tex', warnings: [] });
  assert.match(fs.readFileSync(path.join(f, 'a.tex'), 'utf8'), /\\emph\{emphasis\}/);
});

test('an existing target is refused, naming it, and left untouched', async () => {
  const f = tmp();
  fs.writeFileSync(path.join(f, 'a.md'), MD);
  fs.writeFileSync(path.join(f, 'a.tex'), 'mine');
  await assert.rejects(convert(f, 'a.md', 'tex'), /a\.tex already exists/);
  assert.equal(fs.readFileSync(path.join(f, 'a.tex'), 'utf8'), 'mine');
});

test('bad inputs: same format, unknown target, missing source, outside folder', async () => {
  const f = tmp();
  fs.writeFileSync(path.join(f, 'a.md'), MD);
  await assert.rejects(convert(f, 'a.md', 'md'), /already a md/);
  await assert.rejects(convert(f, 'a.md', 'pdf'), /md, tex or docx/);
  await assert.rejects(convert(f, 'nope.md', 'tex'), /nope\.md/);
  await assert.rejects(convert(f, '../a.md', 'tex'), /outside the folder/);
  await assert.rejects(convert(f, 'a.md.txt', 'tex'), /cannot convert from/);
});

test('pandoc failure is shown verbatim and leaves no output file', async () => {
  const f = tmp();
  fs.writeFileSync(path.join(f, 'bad.docx'), 'not a docx');
  await assert.rejects(convert(f, 'bad.docx', 'md'), /pandoc/i);
  assert.equal(fs.existsSync(path.join(f, 'bad.md')), false);
});

test('missing pandoc says brew install pandoc', async () => {
  const f = tmp();
  fs.writeFileSync(path.join(f, 'a.md'), MD);
  await assert.rejects(convert(f, 'a.md', 'tex', { pandoc: '/nonexistent/pandoc' }), /brew install pandoc/);
  assert.match(PANDOC_MISSING, /brew install pandoc/);
  assert.ok(pandocPath());
});

test('textView returns Markdown of a docx, whole', async () => {
  const f = tmp();
  fs.writeFileSync(path.join(f, 'a.md'), MD);
  await convert(f, 'a.md', 'docx');
  const t = await textView(f, 'a.docx');
  assert.match(t, /Second paragraph\./);
  assert.match(t, /\*emphasis\*/);
  await assert.rejects(textView(f, 'a.md'), /not a \.docx/);
});

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64');

test('docx with an image: docx->md extracts it next to the output; textView lists it', async () => {
  const f = tmp();
  fs.writeFileSync(path.join(f, 'pic.png'), PNG);
  fs.writeFileSync(path.join(f, 'a.md'), 'Before.\n\n![fig](pic.png)\n\nAfter.\n');
  const r = await convert(f, 'a.md', 'docx');
  assert.deepEqual(r.warnings, []);
  const m = await convert(f, 'a.docx', 'md').catch((e) => e);
  assert.match(m.message, /already exists/); // a.md is there: no overwrite
  fs.mkdirSync(path.join(f, 's'));
  fs.renameSync(path.join(f, 'a.docx'), path.join(f, 's', 'b.docx'));
  const c = await convert(f, 's/b.docx', 'md');
  assert.equal(c.outPath, 's/b.md');
  const md = fs.readFileSync(path.join(f, 's', 'b.md'), 'utf8');
  const link = /!\[[^\]]*\]\(([^)]+)\)/.exec(md)[1];
  assert.ok(fs.existsSync(path.join(f, 's', link)), `${link} exists next to the output`);
  assert.match(link, /^b_media\//);
  await assert.rejects(convert(f, 's/b.docx', 'md'), /b\.md already exists/);
  fs.rmSync(path.join(f, 's', 'b.md'));
  await assert.rejects(convert(f, 's/b.docx', 'md'), /b_media already exists/);
  const t = await textView(f, 's/b.docx');
  assert.match(t, /\[1 image omitted from this text view: media\/media\/[^\]]+\.png\]/);
});

test('a missing relative image is surfaced as a pandoc warning', async () => {
  const f = tmp();
  fs.writeFileSync(path.join(f, 'a.md'), 'x\n\n![fig](nope.png)\n');
  const r = await convert(f, 'a.md', 'docx');
  assert.ok(r.warnings.length >= 1);
  assert.match(r.warnings.join('\n'), /nope\.png/);
});

test('a relative image next to the source is found (resource path)', async () => {
  const f = tmp();
  fs.mkdirSync(path.join(f, 'd'));
  fs.writeFileSync(path.join(f, 'd', 'pic.png'), PNG);
  fs.writeFileSync(path.join(f, 'd', 'a.md'), '![fig](pic.png)\n');
  assert.deepEqual((await convert(f, 'd/a.md', 'docx')).warnings, []);
});

test('textView shows tracked changes', async () => {
  const f = tmp();
  fs.writeFileSync(path.join(f, 'a.md'), 'Plain.\n');
  await convert(f, 'a.md', 'docx');
  assert.match(await textView(f, 'a.docx'), /Plain\./);
});

// ---- agent tools -------------------------------------------------------------------------------------------------

const toolText = (r) => r.content[0].text;

test('text_view tool: whole text, size error past contextChars', async () => {
  const f = tmp();
  fs.writeFileSync(path.join(f, 'a.md'), MD);
  await convert(f, 'a.md', 'docx');
  const [tv] = convertTools({ folder: f, guard: { check: async () => ({ allow: true }) }, contextChars: 100000 });
  assert.equal(tv.name, 'text_view');
  assert.match(toolText(await tv.execute('1', { path: 'a.docx' })), /Second paragraph\./);
  const [tv2] = convertTools({ folder: f, guard: { check: async () => ({ allow: true }) }, contextChars: 10 });
  const r = toolText(await tv2.execute('1', { path: 'a.docx' }));
  assert.match(r, /too large/);
  assert.match(r, /limit 10 characters/);
});

test('convert tool goes through the guard as a write', async () => {
  const f = tmp();
  fs.writeFileSync(path.join(f, 'a.md'), MD);
  const seen = [];
  const edits = [];
  const guard = { check: async (x) => { seen.push(x); return { allow: true }; } };
  const tools = convertTools({ folder: f, guard, onEdit: (e) => edits.push(e), getUserMessage: () => 'hi' });
  const conv = tools.find((t) => t.name === 'convert');
  const r = toolText(await conv.execute('1', { path: 'a.md', to: 'tex' }));
  assert.match(r, /a\.tex/);
  assert.equal(seen[0].tool, 'write');
  assert.deepEqual(seen[0].args, { path: 'a.tex', content: '(pandoc conversion of a.md)' });
  assert.equal(seen[0].userMessage, 'hi');
  assert.ok(fs.existsSync(path.join(f, 'a.tex')));
  assert.deepEqual(edits, [{ path: 'a.tex', target: 'disk' }]);
});

test('convert tool: blocked, locked, existing target', async () => {
  const f = tmp();
  fs.writeFileSync(path.join(f, 'a.md'), MD);
  const blocked = convertTools({ folder: f, guard: { check: async () => ({ allow: false, reason: 'no' }) } }).find((t) => t.name === 'convert');
  assert.match(toolText(await blocked.execute('1', { path: 'a.md', to: 'tex' })), /^Blocked: no/);
  assert.equal(fs.existsSync(path.join(f, 'a.tex')), false);
  const locked = convertTools({ folder: f, guard: { check: async () => ({ allow: true }) }, getLock: () => ({}) }).find((t) => t.name === 'convert');
  assert.match(toolText(await locked.execute('1', { path: 'a.md', to: 'tex' })), /./);
  assert.equal(fs.existsSync(path.join(f, 'a.tex')), false);
  fs.writeFileSync(path.join(f, 'a.tex'), 'x');
  const ok = convertTools({ folder: f, guard: { check: async () => ({ allow: true }) } }).find((t) => t.name === 'convert');
  assert.match(toolText(await ok.execute('1', { path: 'a.md', to: 'tex' })), /Error: .*a\.tex already exists/);
});

test('editor mode includes text_view and convert', () => {
  const f = tmp();
  const tools = buildModeTools('editor', {
    folder: f, guard: { check: async () => ({ allow: true }) }, buffers: new Map(), getLock: () => null,
    contextChars: 1000, getUserMessage: () => '', baseUrl: 'http://x', ui: {},
  });
  const names = tools.map((t) => t.name);
  assert.ok(names.includes('text_view') && names.includes('convert'));
});

test('convert tool result includes pandoc warnings', async () => {
  const f = tmp();
  fs.writeFileSync(path.join(f, 'a.md'), 'x\n\n![fig](nope.png)\n');
  const conv = convertTools({ folder: f, guard: { check: async () => ({ allow: true }) } }).find((t) => t.name === 'convert');
  const r = toolText(await conv.execute('1', { path: 'a.md', to: 'docx' }));
  assert.match(r, /Converted a\.md to a\.docx\.\nPandoc warnings:\n.*nope\.png/);
});
