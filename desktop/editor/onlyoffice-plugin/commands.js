// Commands the Zapiski plugin runs inside the ONLYOFFICE editor with Asc.plugin.callCommand. callCommand sends a
// function to the editor as source text and runs it there with the Office JavaScript API (Api) and a copy of
// Asc.scope, so each function below is self-contained: it uses only Api, Asc.scope and literals. Arguments go in
// through Asc.scope and results come back as plain data (numbers, strings, arrays and objects of them).
// Paragraph indices are 1-based positions in Api.GetDocument().GetAllParagraphs() (body, tables, notes included,
// in document order). ApiParagraph.GetText ends each paragraph with its separator "\r\n"; that one separator is
// dropped, so the text is the paragraph's own (line breaks inside it are "\n"). Loaded as an ES module by plugin.js in the editor and by the tests in Node.

export const COMMANDS = ['readParagraphs', 'replaceParagraph', 'insertAfter', 'addComment'];
export const COMMENT_AUTHOR = 'Zapiski agent';

/* global Api, Asc */

function readParagraphs() {
  var paras = Api.GetDocument().GetAllParagraphs();
  var out = [];
  for (var i = 0; i < paras.length; i++) {
    var st = paras[i].GetStyle();
    out.push({
      index: i + 1,
      text: paras[i].GetText({ Numbering: false, Math: true, NewLineSeparator: '\n', TabSymbol: '\t' }).replace(/\r\n$/, ''),
      style: st ? st.GetName() : '',
    });
  }
  return out;
}

function replaceParagraph() {
  var s = Asc.scope;
  var paras = Api.GetDocument().GetAllParagraphs();
  var p = paras[s.index - 1];
  if (!p) return { ok: false, error: 'no paragraph ' + s.index + ' (the document has ' + paras.length + ' paragraphs)' };
  var current = p.GetText({ Numbering: false, Math: true, NewLineSeparator: '\n', TabSymbol: '\t' }).replace(/\r\n$/, '');
  if (s.expected !== null && s.expected !== undefined && current !== s.expected) return { ok: false, stale: true, current: current };
  p.SetText(s.text);
  return { ok: true };
}

function insertAfter() {
  var s = Asc.scope;
  var paras = Api.GetDocument().GetAllParagraphs();
  var p = paras[s.index - 1];
  if (!p) return { ok: false, error: 'no paragraph ' + s.index + ' (the document has ' + paras.length + ' paragraphs)' };
  var np = p.InsertParagraph(s.text, 'after', true);
  if (!np) return { ok: false, error: 'ONLYOFFICE did not insert the paragraph' };
  var st = p.GetStyle();
  if (st) np.SetStyle(st);
  return { ok: true, index: s.index + 1 };
}

function addComment() {
  var s = Asc.scope;
  var paras = Api.GetDocument().GetAllParagraphs();
  var p = paras[s.index - 1];
  if (!p) return { ok: false, error: 'no paragraph ' + s.index + ' (the document has ' + paras.length + ' paragraphs)' };
  var c = p.AddComment(s.text, s.author);
  if (!c) return { ok: false, error: 'ONLYOFFICE did not add the comment (empty text, or the paragraph is not in the document body)' };
  return { ok: true };
}

const FNS = { readParagraphs, replaceParagraph, insertAfter, addComment };

function checkIndex(index) {
  if (!Number.isInteger(index) || index < 1) throw new Error(`index must be a whole number from 1, got ${JSON.stringify(index)}`);
}
function checkText(text) {
  if (typeof text !== 'string') throw new Error(`text must be a string, got ${typeof text}`);
}

/** {scope, fn} for a command; throws on unknown names and bad arguments. scope is plain data only. */
export function buildCommand(name, args = {}) {
  if (!Object.hasOwn(FNS, name)) throw new Error(`unknown docx command: ${name}`);
  let scope = {};
  if (name === 'replaceParagraph') {
    checkIndex(args.index);
    checkText(args.text);
    if (args.expected !== undefined && args.expected !== null) checkText(args.expected);
    scope = { index: args.index, text: args.text, expected: args.expected ?? null };
  } else if (name === 'insertAfter') {
    checkIndex(args.index);
    checkText(args.text);
    scope = { index: args.index, text: args.text };
  } else if (name === 'addComment') {
    checkIndex(args.index);
    checkText(args.text);
    scope = { index: args.index, text: args.text, author: COMMENT_AUTHOR };
  }
  return { scope, fn: FNS[name] };
}

/**
 * Runs a built command the way callCommand does (source text, fresh Asc.scope copy) against a given Api.
 * Used by the tests; in the editor, plugin.js hands fn and scope to Asc.plugin.callCommand instead.
 */
export function runCommand({ scope, fn }, api) {
  const run = new Function('Api', 'Asc', `return (${fn.toString()})();`); // eslint-disable-line no-new-func
  return run(api, { scope: JSON.parse(JSON.stringify(scope)) });
}
