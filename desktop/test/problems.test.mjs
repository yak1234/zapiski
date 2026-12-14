// Problems list (editor/problems.js) in jsdom: every problem shown whole, click → file and line.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { problemsByFile, renderProblems } from '../editor/problems.js';

const PROBLEMS = [
  { severity: 'error', file: 'sec/intro.tex', line: 4, message: 'Undefined control sequence. '.repeat(20).trim() },
  { severity: 'warning', file: 'main.tex', line: 12, message: 'Citation `x\' undefined on input line 12.' },
  { severity: 'warning', file: 'main.tex', line: null, message: 'There were undefined references.' },
  { severity: 'error', file: '', line: null, message: 'Latexmk: Errors, so I did not complete making targets' },
];

test('renderProblems: one row per problem, message in full, errors first; click opens file and line', () => {
  const { window } = new JSDOM('<div id="p"></div>');
  const box = window.document.getElementById('p');
  const opened = [];
  renderProblems(box, PROBLEMS, { onOpen: (file, line) => opened.push([file, line]) });
  const rows = [...box.querySelectorAll('.problem')];
  assert.equal(rows.length, 4);
  assert.deepEqual(rows.map((r) => r.dataset.severity), ['error', 'error', 'warning', 'warning']);
  assert.equal(rows[0].querySelector('.problem-msg').textContent, PROBLEMS[0].message);
  assert.equal(rows[0].querySelector('.problem-loc').textContent, 'sec/intro.tex:4');
  assert.equal(rows[1].querySelector('.problem-loc').textContent, '');
  rows[0].dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  rows[3].dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  rows[1].dispatchEvent(new window.MouseEvent('click', { bubbles: true })); // no file: nothing to open
  assert.deepEqual(opened, [['sec/intro.tex', 4], ['main.tex', null]]);
  renderProblems(box, [], { onOpen: () => {} });
  assert.equal(box.children.length, 0);
});

test('problemsByFile groups problems that name a file', () => {
  const m = problemsByFile(PROBLEMS);
  assert.deepEqual([...m.keys()].sort(), ['main.tex', 'sec/intro.tex']);
  assert.equal(m.get('main.tex').length, 2);
});
