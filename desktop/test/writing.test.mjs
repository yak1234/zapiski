import test from 'node:test';
import assert from 'node:assert/strict';
import {countWords} from '../editor/writing.js';
test('word count omits markup and includes multilingual prose',()=>{
  assert.equal(countWords(String.raw`\documentclass{article}\begin{document}
\section{Résumé} One \textit{two} الجزائر \parencite{abc} % ignore this
\end{document}`),4);
  assert.equal(countWords('## Hello [world](https://example.org) [@key]',true),2);
});
