// Commands the Zapiski plugin runs inside the ONLYOFFICE editor with Asc.plugin.callCommand. callCommand sends a
// function to the editor as source text and runs it there with the Office JavaScript API (Api) and a copy of
// Asc.scope, so each function below is self-contained: it uses only Api, Asc.scope and literals. Arguments go in
// through Asc.scope and results come back as plain data (numbers, strings, arrays and objects of them). The one
// shared helper, contentsOf, is put into each command's source text by compose() below.
// Paragraph indices are 1-based positions in Api.GetDocument().GetAllParagraphs() (body, tables, notes included,
// in document order). ApiParagraph.GetText ends each paragraph with its separator "\r\n"; that one separator is
// dropped, so the text is the paragraph's own (line breaks inside it are "\n").
// replaceParagraph uses ApiParagraph.SetText, which keeps only text: it refuses a paragraph that holds anything but
// plain text runs of one formatting (footnote references, fields such as citations, hyperlinks, images, equations,
// comment anchors, bookmarks, content controls, tracked changes, mixed character formatting...), and readParagraphs
// names those things for each paragraph.
// Loaded as an ES module by plugin.js in the editor and by the tests in Node.

export const COMMANDS = ['readParagraphs', 'replaceParagraph', 'insertAfter', 'addComment'];
export const COMMENT_AUTHOR = 'Zapiski agent';

/* global Api, Asc, contentsOf */

// What a paragraph holds besides plain text, by ONLYOFFICE's internal item types (sdkjs word: para_* constants;
// numbers, since the constants are not globals where callCommand runs). [] for plain text runs only.
function contentsOfImpl(p) {
  var impl = p.private_GetImpl ? p.private_GetImpl() : null;
  if (!impl || !impl.Content) return ['unknown content (ONLYOFFICE gave no paragraph internals)'];
  var RUN_OK = { 1: 1, 2: 1, 3: 1, 4: 1, 16: 1, 21: 1 }; // text, space, text properties, paragraph end, line break, tab
  var RUN_KIND = {
    22: 'image or drawing', 24: 'anchored object', 23: 'page number field', 67: 'page count field', 40: 'symbol',
    57: 'footnote reference', 73: 'endnote reference', 69: 'field', 70: 'field', 38: 'equation',
  };
  var ITEM_KIND = {
    48: 'hyperlink', 41: 'comment anchor', 38: 'equation', 54: 'field', 68: 'content control', 71: 'bookmark',
    72: 'tracked move', 75: 'permission range', 76: 'permission range',
  };
  var TEXT_ITEM = { 1: 1, 2: 1, 16: 1, 21: 1 }; // items that are text the author sees (not the paragraph end)
  var seen = {};
  var out = [];
  var textRuns = [];
  function add(k) { if (!seen[k]) { seen[k] = true; out.push(k); } }
  for (var i = 0; i < impl.Content.length; i++) {
    var item = impl.Content[i];
    if (item.Type === 0x27) { // run
      if (item.GetReviewType && item.GetReviewType() !== 0) add('tracked change');
      var c = item.Content || [];
      var hasText = false;
      for (var j = 0; j < c.length; j++) {
        if (!RUN_OK[c[j].Type]) add(RUN_KIND[c[j].Type] || 'other inline element (type ' + c[j].Type + ')');
        if (TEXT_ITEM[c[j].Type]) hasText = true;
      }
      if (hasText) textRuns.push(item);
    } else if (item.Type === 71) { // bookmark start or end: named, so the author can find it
      var name = item.GetBookmarkName ? item.GetBookmarkName() : '';
      add('bookmark' + (name ? ' ' + name : '') + (name === '_GoBack' ? " (Word's hidden last-edit position)" : ''));
    } else {
      add(ITEM_KIND[item.Type] || 'other element (type ' + item.Type + ')');
    }
  }
  // SetText keeps one formatting for the whole paragraph: text runs that differ (italic title, bold word...) would
  // be flattened. Run properties are compared with ONLYOFFICE's CTextPr.IsEqual.
  for (var k = 1; k < textRuns.length; k++) {
    var a = textRuns[0].Pr;
    var b = textRuns[k].Pr;
    if (!a || !b || typeof a.IsEqual !== 'function') { add('unknown character formatting (ONLYOFFICE gave no run properties)'); break; }
    if (!a.IsEqual(b)) { add('mixed character formatting (' + textRuns.length + ' runs)'); break; }
  }
  return out;
}

function readParagraphs() {
  var paras = Api.GetDocument().GetAllParagraphs();
  var out = [];
  for (var i = 0; i < paras.length; i++) {
    var st = paras[i].GetStyle();
    out.push({
      index: i + 1,
      text: paras[i].GetText({ Numbering: false, Math: true, NewLineSeparator: '\n', TabSymbol: '\t' }).replace(/\r\n$/, ''),
      style: st ? st.GetName() : '',
      contains: contentsOf(paras[i]),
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
  var contains = contentsOf(p);
  if (contains.length) return { ok: false, complex: true, contains: contains };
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

// The function callCommand gets: the command with contentsOf defined inside it, so its source text stands alone.
function compose(main) {
  // eslint-disable-next-line no-new-func
  return new Function(`var contentsOf = ${contentsOfImpl.toString()};\nreturn (${main.toString()})();`);
}

const FNS = {
  readParagraphs: compose(readParagraphs), replaceParagraph: compose(replaceParagraph),
  insertAfter: compose(insertAfter), addComment: compose(addComment),
};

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
