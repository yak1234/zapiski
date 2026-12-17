import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkCitationSources, verifyQuote, checkCiteKeys, quotesIn, newQuotes } from '../src/quotes.mjs';

test('verbatim quote passes; non-quote fails with a reason', () => {
  assert.deepEqual(verifyQuote('the cat sat', 'Once the cat sat down.'), { ok: true });
  const r = verifyQuote('the dog sat', 'Once the cat sat down.');
  assert.equal(r.ok, false);
  assert.match(r.reason, /not found/i);
});

test('whitespace and line breaks are normalised', () => {
  assert.equal(verifyQuote('the  cat\nsat', 'the cat   sat\n down').ok, true);
});

test('curly vs straight quotes and apostrophes', () => {
  assert.equal(verifyQuote("l'homme dit \"non\"", 'l\u2019homme dit \u201cnon\u201d').ok, true);
  assert.equal(verifyQuote('l\u2019homme', "l'homme").ok, true);
});

test('hyphenation at a line break', () => {
  assert.equal(verifyQuote('the international order', 'the inter-\nnational order').ok, true);
  assert.equal(verifyQuote('inter-\nnational', 'international').ok, true);
});

test('nothing else is forgiven: case, words, empty', () => {
  assert.equal(verifyQuote('The cat', 'the cat').ok, false);
  assert.equal(verifyQuote('cat sat', 'cat the sat').ok, false);
  assert.equal(verifyQuote('   ', 'abc').ok, false);
});

test('checkCiteKeys finds unknown keys in all cite commands', () => {
  const tex = String.raw`A \cite{a,x1} B \parencite[12]{b} C \textcite[see][p.~3]{ghost} D \autocite{a} E \citep{y2} F \citet*{a, z3}`;
  assert.deepEqual(checkCiteKeys(tex, ['a', 'b']), ['x1', 'ghost', 'y2', 'z3']);
});

test('checkCiteKeys ignores comments and other commands', () => {
  assert.deepEqual(checkCiteKeys('% \\cite{zzz}\n\\ref{q}', ['a']), []);
  assert.deepEqual(checkCiteKeys('ok \\cite{a}', ['a']), []);
});

test('checkCiteKeys: capitalised commands, \\nocite{*}, multi-cite groups', () => {
  assert.deepEqual(checkCiteKeys('\\Cite{u1} \\Citeauthor{a} \\nocite{*}', ['a']), ['u1']);
  assert.deepEqual(checkCiteKeys('\\parencites[p.~1]{a}[2]{u2}{u3,a}', ['a']), ['u2', 'u3']);
  assert.deepEqual(checkCiteKeys('\\cite{a}{not a key}', ['a']), []);
});

test('quotesIn finds enquote, double-backtick and guillemet spans, LaTeX escapes undone, comments skipped', () => {
  const t = 'A \\enquote{first {nested} quote} and ``second one\'\' and « troisième » and \\enquote*{a 50\\% share \\& more}.\n' +
    '% \\enquote{commented out}\nNot "straight" quotes.';
  assert.deepEqual(quotesIn(t), ['first {nested} quote', 'a 50% share & more', 'second one', 'troisième']);
});

test('newQuotes: the spans in the new text that the old text did not have (counted, so a repeat is new)', () => {
  const before = String.raw`x \enquote{kept}`;
  const after = String.raw`x \enquote{kept} y \enquote{added} z \enquote{kept}`;
  assert.deepEqual(newQuotes(before, after), ['added', 'kept']);
  assert.deepEqual(newQuotes(after, after), []);
});

test('evidence for a quote must come from the cited document, including key-only edits', () => {
  const sources = [{ citekey: 'one', text: 'First work' }, { citekey: 'two', text: 'Second work' }];
  const correct = String.raw`\enquote{First work}\parencite{one}`;
  assert.equal(checkCitationSources('', correct, sources), null);
  assert.match(checkCitationSources(correct, correct.replace('one', 'two'), sources), /two/);
  assert.match(checkCitationSources('', '"First work" [two]', sources), /two/);
  assert.match(checkCitationSources(correct, correct + ' \\cite{one}', []), /one/);
  assert.equal(checkCitationSources(correct, correct + ' other prose', []), null);
});
