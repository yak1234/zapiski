import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseMagic, findMainFiles } from '../src/latex/project.mjs';

const fx = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'latex');

test('parseMagic reads root and program, case-insensitive', () => {
  assert.deepEqual(parseMagic('% !TEX root = ../main.tex\n% !tex PROGRAM = XeLaTeX\n'),
    { root: '../main.tex', program: 'xelatex' });
  assert.deepEqual(parseMagic('%!TEX program=lualatex'), { program: 'lualatex' });
});

test('parseMagic ignores unknown programs and lines after 20', () => {
  assert.deepEqual(parseMagic('% !TEX program = context\n'), {});
  const text = '\n'.repeat(20) + '% !TEX root = late.tex\n';
  assert.deepEqual(parseMagic(text), {});
  const in20 = '\n'.repeat(19) + '% !TEX root = ok.tex\n';
  assert.deepEqual(parseMagic(in20), { root: 'ok.tex' });
});

test('findMainFiles returns only root-level files with \\documentclass', () => {
  assert.deepEqual(findMainFiles(path.join(fx, 'multi')), ['paper.tex', 'thesis.tex']);
  assert.deepEqual(findMainFiles(path.join(fx, 'biber')), ['main.tex']);
});
