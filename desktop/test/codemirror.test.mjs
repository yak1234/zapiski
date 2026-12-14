import { test } from 'node:test';
import assert from 'node:assert/strict';
import { citeContext, extOf } from '../editor/codemirror.js';

test('citeContext finds the key being typed inside \\cite-like commands', () => {
  assert.deepEqual(citeContext('see \\cite{sm'), { word: 'sm' });
  assert.deepEqual(citeContext('\\parencite[p.~3]{'), { word: '' });
  assert.deepEqual(citeContext('\\textcite[see][12]{a, b,  sm'), { word: 'sm' });
  assert.deepEqual(citeContext('\\autocites{a}{jo'), { word: 'jo' });
  assert.deepEqual(citeContext('\\citep*{x'), { word: 'x' });
  assert.deepEqual(citeContext('\\nocite{'), { word: '' });
  assert.equal(citeContext('\\cite{done} and more'), null);
  assert.equal(citeContext('\\section{Intro'), null);
});

test('extOf picks the lower-cased extension', () => {
  assert.equal(extOf('a/b/Paper.TEX'), 'tex');
  assert.equal(extOf('.gitignore'), '');
  assert.equal(extOf('refs.bib'), 'bib');
});

test('diagnosticsFor underlines whole lines, clamps past-the-end lines, skips problems without a line', async () => {
  const { diagnosticsFor } = await import('../editor/codemirror.js');
  const { Text } = await import('@codemirror/state');
  const doc = Text.of(['\\documentclass{article}', '\\begin{document}', '\\foo', '\\end{document}']);
  assert.deepEqual(diagnosticsFor(doc, [
    { severity: 'error', file: 'main.tex', line: 3, message: 'Undefined control sequence.' },
    { severity: 'warning', file: 'main.tex', line: 99, message: 'past the end' },
    { severity: 'warning', file: 'main.tex', line: null, message: 'no line' },
  ]), [
    { from: 41, to: 45, severity: 'error', message: 'Undefined control sequence.', source: 'LaTeX' },
    { from: 46, to: 60, severity: 'warning', message: 'past the end', source: 'LaTeX' },
  ]);
});
