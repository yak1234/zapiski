import test from 'node:test';
import assert from 'node:assert/strict';
import {outline} from '../editor/outline.js';
test('outline preserves line numbers, skips comments and examples, handles nested headings',()=>{
  const rows=outline(String.raw`% \section{Hidden}
\section*[Short]{The \emph{whole}
thing}
\begin{verbatim}
\section{example}
\end{verbatim}
\subsection{Second}
\caption{Counts}`);
  assert.deepEqual(rows.map(r=>[r.line,r.title]),[[2,'The whole thing'],[7,'Second'],[8,'Caption · Counts']]);
});
test('markdown headings outside code',()=>{
  assert.deepEqual(outline('Title\n=====\n~~~\n# ignore\n~~~\n## Two',true).map(r=>r.line),[1,6]);
});
import {auxiliary} from '../editor/navigation.js';
test('filter build and hidden paths, preserve sources',()=>{
  for(const p of ['.gitignore','a/.meta/a.tex','main.bcf-SAVE-ERROR','main.run.xml','a.synctex.gz']) assert.ok(auxiliary(p));
  for(const p of ['main.tex','images/a.pdf','my.bib','v.2/notes.md']) assert.ok(!auxiliary(p));
});
