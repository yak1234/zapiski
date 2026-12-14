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
