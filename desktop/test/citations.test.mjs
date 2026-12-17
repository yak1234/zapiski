import { test } from 'node:test';
import assert from 'node:assert/strict';
import { references, inspectReferences } from '../editor/citations.js';

test('highlights exact offsets across comments, Arabic text and multiple citations', () => {
  const text = String.raw`الصحافة % \cite{skip}
\parencites[4]{one, two}[5]{three}
\begin{verbatim}\cite{ignored}\end{verbatim}`;
  const { refs } = references(text, false);
  assert.deepEqual(refs.map(r => text.slice(r.from, r.to)), ['one', 'two', 'three']);
});

test('only a unique source with a matching quotation gets a green mark', async () => {
  const source = { key: 'one', docid: '#test', title: 'Test' };
  const parsed = references('“some words” [@one, p. 4] and `[@skip]`', true);
  const inspect = (docs, body) => inspectReferences(parsed, [source], docs, async () => body);
  assert.deepEqual((await inspect([source], 'some words')).map(m => m.level), ['match', 'match']);
  for (const docs of [[], [source, source], null]) {
    assert.equal((await inspect(docs, 'some words'))[0].level, 'review');
  }
  assert.equal((await inspect([source], 'other words'))[0].level, 'review');
  assert.equal((await inspect([{ ...source, title: 'Other' }], 'some words'))[0].level, 'bad');
});
