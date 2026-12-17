// CodeMirror 6 for the editor window: one EditorView, one EditorState per open tab (so each tab keeps its own
// undo history, selection and scroll), language chosen from the file extension.
// basicSetup brings search/replace (⌘F, ⌘⌥F), multiple cursors, folding, bracket matching, history, completion.
import { indentWithTab } from '@codemirror/commands';
import { json } from '@codemirror/lang-json';
import { yaml } from '@codemirror/lang-yaml';
import { python } from '@codemirror/lang-python';
import { sql } from '@codemirror/lang-sql';
import { markdown } from '@codemirror/lang-markdown';
import { HighlightStyle, StreamLanguage, syntaxHighlighting } from '@codemirror/language';
import { lintGutter, setDiagnostics } from '@codemirror/lint';
import { Compartment, EditorSelection, EditorState, Prec, StateEffect, StateField } from '@codemirror/state';
import { Decoration, EditorView, keymap } from '@codemirror/view';
import { tags as t } from '@lezer/highlight';
import { basicSetup } from 'codemirror';
import { latex } from 'codemirror-lang-latex';

export const LATEX_EXT = ['tex', 'sty', 'cls', 'ltx', 'dtx', 'bbx', 'cbx', 'lbx'];
export const MARKDOWN_EXT = ['md', 'markdown', 'mdown', 'mkd'];
export const BIB_EXT = ['bib'];

// Lines split on '\n' only: a lone '\r' in a file stays a character instead of becoming a line break that would be
// written back as '\n' (TabState turns '\r\n' into '\n' and back).
const LINES = [
  EditorState.lineSeparator.of('\n'),
  // Text the user brings in (paste and drop both go through this filter) has its line breaks made '\n', so no
  // hidden '\r' is added; TabState then writes the file's own line ending. A lone '\r' read from the file is kept.
  EditorView.clipboardInputFilter.of((text) => text.replace(/\r\n?/g, '\n')),
];

export function extOf(path) {
  const base = path.split('/').pop();
  const i = base.lastIndexOf('.');
  return i > 0 ? base.slice(i + 1).toLowerCase() : '';
}

// BibTeX highlighting: no maintained CodeMirror 6 BibTeX package exists (codemirror-lang-bibtex was unpublished),
// so this is a small stream tokenizer: @type, the cite key, field names, braced/quoted values, numbers.
const bibtex = StreamLanguage.define({
  name: 'bibtex',
  startState: () => ({ depth: 0, key: false, quote: false }),
  copyState: (s) => ({ ...s }),
  token(stream, st) {
    if (st.quote) {
      while (!stream.eol()) {
        const ch = stream.next();
        if (ch === '\\') stream.next();
        else if (ch === '"') { st.quote = false; break; }
      }
      return 'string';
    }
    if (stream.eatSpace()) return null;
    if (st.depth === 0) {
      if (stream.match(/^@[A-Za-z]+/)) return 'keyword';
      if (stream.eat('{') || stream.eat('(')) { st.depth = 1; st.key = true; return 'bracket'; }
      stream.next();
      if (!stream.skipTo('@')) stream.skipToEnd();
      return 'comment'; // text between entries is ignored by BibTeX
    }
    if (st.depth >= 2) {
      if (stream.eat('{')) { st.depth++; return 'string'; }
      if (stream.eat('}')) { st.depth--; return st.depth >= 2 ? 'string' : 'bracket'; }
      stream.match(/^[^{}]+/);
      return 'string';
    }
    // depth 1: inside an entry, outside any value
    if (st.key) {
      st.key = false;
      if (stream.match(/^[^,\s{}()]+/)) return 'labelName';
    }
    if (stream.eat('{')) { st.depth = 2; return 'bracket'; }
    if (stream.eat('}') || stream.eat(')')) { st.depth = 0; return 'bracket'; }
    if (stream.eat('"')) { st.quote = true; return 'string'; }
    if (stream.match(/^[A-Za-z][\w:.+-]*(?=\s*=)/)) return 'propertyName';
    if (stream.match(/^\d+/)) return 'number';
    if (stream.match(/^[A-Za-z][\w:.+-]*/)) return 'variableName';
    stream.next();
    return 'punctuation';
  },
});

// Colours come from the Zapiski tokens (editor.css), so light and dark follow the system.
const highlight = HighlightStyle.define([
  { tag: [t.keyword, t.controlKeyword, t.definitionKeyword, t.moduleKeyword, t.tagName], color: 'var(--syntax-command, var(--accent-ink))', fontWeight: '500' },
  { tag: [t.comment, t.lineComment, t.blockComment], color: 'var(--faint)', fontStyle: 'italic' },
  { tag: [t.string, t.special(t.string), t.monospace], color: 'var(--ok)' },
  { tag: [t.number, t.bool, t.atom], color: 'var(--warn)' },
  { tag: [t.labelName, t.attributeName, t.propertyName], color: 'var(--accent)' },
  { tag: [t.function(t.variableName), t.macroName, t.typeName, t.className], color: 'var(--accent-ink)' },
  { tag: [t.bracket, t.brace, t.squareBracket, t.paren], color: 'var(--muted)' },
  { tag: t.heading, fontWeight: '650', color: 'var(--syntax-heading, var(--accent-ink))' },
  { tag: [t.operator, t.processingInstruction], color: 'var(--syntax-op, var(--warn))' },
  { tag: t.variableName, color: 'var(--syntax-var, var(--ink2))' },
  { tag: t.heading1, fontSize: '1.15em' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: t.strong, fontWeight: '650' },
  { tag: t.link, color: 'var(--accent)', textDecoration: 'underline' },
  { tag: t.url, color: 'var(--accent)' },
  { tag: [t.quote], color: 'var(--ink2)' },
  { tag: t.invalid, color: 'var(--bad)' },
  { tag: t.meta, color: 'var(--muted)' },
]);

const theme = EditorView.theme({
  '&': { height: '100%', color: 'var(--ink)', backgroundColor: 'var(--panel)', fontSize: 'var(--editor-size, 13px)' },
  '.cm-scroller': { fontFamily: 'var(--editor-font, var(--mono))', lineHeight: 'var(--editor-height, 1.6)' },
  '.cm-content': { caretColor: 'var(--ink)', padding: '10px 0' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--ink)' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': { backgroundColor: 'var(--accent-soft) !important' },
  '.cm-activeLine': { backgroundColor: 'color-mix(in srgb, var(--sel) 45%, transparent)' },
  '.cm-gutters': { backgroundColor: 'var(--panel)', color: 'var(--faint)', borderRight: '1px solid var(--line)' },
  '.cm-activeLineGutter': { backgroundColor: 'var(--sel)', color: 'var(--ink2)' },
  '.cm-foldPlaceholder': { backgroundColor: 'var(--sunk)', border: '1px solid var(--line2)', color: 'var(--muted)' },
  '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': { backgroundColor: 'var(--accent-soft)', outline: '1px solid var(--line2)' },
  '.cm-searchMatch': { backgroundColor: 'var(--hl)' },
  '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: 'var(--hl)', outline: '1px solid var(--warn)' },
  '.cm-selectionMatch': { backgroundColor: 'var(--sel)' },
  '.cm-panels': { backgroundColor: 'var(--ground)', color: 'var(--ink)' },
  '.cm-panels.cm-panels-top': { borderBottom: '1px solid var(--line)' },
  '.cm-panels.cm-panels-bottom': { borderTop: '1px solid var(--line)' },
  '.cm-panel.cm-search': { padding: '6px 10px', fontFamily: 'var(--sans)', fontSize: '12px' },
  '.cm-panel.cm-search input, .cm-panel.cm-search button, .cm-textfield, .cm-button': {
    font: 'inherit', color: 'var(--ink)', background: 'var(--panel)', border: '1px solid var(--line2)', borderRadius: '6px', padding: '3px 8px',
  },
  '.cm-button': { backgroundImage: 'none' },
  '.cm-tooltip': { backgroundColor: 'var(--panel)', color: 'var(--ink)', border: '1px solid var(--line2)', borderRadius: '6px' },
  '.cm-tooltip-autocomplete > ul > li[aria-selected]': { backgroundColor: 'var(--accent-soft)', color: 'var(--ink)' },
  '.cm-completionDetail': { color: 'var(--muted)', fontStyle: 'normal', marginLeft: '8px' },
  '.cm-completionInfo': { maxWidth: '420px', whiteSpace: 'normal', fontFamily: 'var(--sans)' },
});

// \cite{…} completion from the folder's .bib keys. Matches \cite, \parencite, \textcite, \autocite, \footcite,
// \citep/\citet, starred forms, optional [..] arguments, multi-cite groups ({a}{b}) and comma lists ({a, b}).
const CITE_RE = /\\(?:[A-Za-z]*cite[A-Za-z]*|nocite)\*?(?:\s*\[[^\]]*\]|\s*\{[^{}]*\})*\s*\{([^{}]*)$/;

export function citeContext(before) {
  const m = CITE_RE.exec(before);
  if (!m) return null;
  const inside = m[1];
  const word = inside.slice(inside.lastIndexOf(',') + 1).replace(/^\s+/, '');
  return { word };
}

function citeSource(getKeys) {
  return (ctx) => {
    const line = ctx.state.doc.lineAt(ctx.pos);
    const c = citeContext(line.text.slice(0, ctx.pos - line.from));
    if (!c) return null;
    const keys = getKeys();
    if (!keys.length) return null;
    return {
      from: ctx.pos - c.word.length,
      options: keys.map((k) => ({
        label: k.key,
        type: 'constant',
        detail: k.year || undefined,
        info: [k.title, k.file].filter(Boolean).join(' — ') || undefined,
      })),
      validFor: /^[^,\s{}]*$/,
    };
  };
}

function languageFor(path, getKeys) {
  const ext = extOf(path);
  if (LATEX_EXT.includes(ext)) {
    return [
      latex({ enableLinting: false }),
      EditorState.languageData.of(() => [{ autocomplete: citeSource(getKeys) }]),
    ];
  }
  if (ext === 'json') return json();
  if (['yml', 'yaml'].includes(ext)) return yaml();
  if (ext === 'py') return python();
  if (ext === 'sql') return sql();
  if (MARKDOWN_EXT.includes(ext)) return markdown();
  if (BIB_EXT.includes(ext)) return bibtex;
  return [];
}

// A line flashed briefly after a jump (SyncTeX, Problems).
const flashEffect = StateEffect.define();
const flashDeco = Decoration.line({ class: 'cm-flash-line' });
const flashField = StateField.define({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) if (e.is(flashEffect)) deco = e.value === null ? Decoration.none : Decoration.set([flashDeco.range(e.value)]);
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});
const FLASH_MS = 1600;

// Keep source checks independent of compiler diagnostics and undo history.
const citationEffect = StateEffect.define();
const citationField = StateField.define({
  create: () => Decoration.none,
  update(deco, tr) {
    if (tr.docChanged) return deco.map(tr.changes);
    for (const e of tr.effects) if (e.is(citationEffect)) return e.value;
    return deco;
  },
  provide: f => EditorView.decorations.from(f),
});

/**
 * Problems of one file as CodeMirror diagnostics: the whole line underlined, a gutter mark, the message on hover.
 * problems: [{severity, line, message}]; lines outside the document are clamped, problems without a line skipped.
 */
export function diagnosticsFor(doc, problems) {
  const out = [];
  for (const p of problems) {
    if (!p.line) continue;
    const line = doc.line(Math.max(1, Math.min(doc.lines, p.line)));
    out.push({ from: line.from, to: line.to, severity: p.severity === 'error' ? 'error' : 'warning', message: p.message, source: 'LaTeX' });
  }
  return out;
}

/**
 * createEditor({parent, onChange(path, text), onSave(), onCursor({line, col}), getBibKeys(), onShowInPdf()}) → editor.
 * Text given to and taken from the editor uses '\n' line ends (TabState converts).
 */
export function createEditor({ parent, onChange, onSave, onCursor, getBibKeys, onShowInPdf = () => {}, onScroll = () => {}, onDocUpdate = () => {} }) {
  const states = new Map();
  let current = null;
  let quiet = false; // set while the program (not the user) replaces a document
  let setTop = null; // scrollTop the program last set: the scroll event it causes is not the user's

  const view = new EditorView({ parent, state: EditorState.create({ doc: '', extensions: LINES }) });

  const appearance = new Compartment();
  let preferences = {};
  function appearanceExtensions() {
    return [
      EditorState.tabSize.of(preferences.tabSize ?? 4),
      preferences.wrap === false ? [] : EditorView.lineWrapping,
      syntaxHighlighting(preferences.highlight === false ? HighlightStyle.define([]) : highlight),
    ];
  }

  function extensionsFor(path) {
    return [
      LINES,
      Prec.high(keymap.of([
        { key: 'Mod-s', preventDefault: true, run: () => { onSave(); return true; } },
        { key: 'Mod-j', preventDefault: true, run: () => { onShowInPdf(); return true; } },
      ])),
      basicSetup,
      keymap.of([indentWithTab]),
      languageFor(path, getBibKeys),
      appearance.of(appearanceExtensions()),
      theme,
      EditorView.domEventHandlers({
        scroll: () => {
          if (setTop !== null && Math.abs(view.scrollDOM.scrollTop - setTop) <= 1) return;
          setTop = null;
          onScroll(current, topLineOf());
        },
      }),
      lintGutter(),
      flashField, citationField,
      EditorView.updateListener.of((u) => {
        if (u.docChanged) onDocUpdate(path); // also for changes the program makes (reload, agent edit)
        if (u.docChanged && !quiet) onChange(path, u.state.doc.toString());
        if (u.selectionSet || u.docChanged) {
          const head = u.state.selection.main.head;
          const line = u.state.doc.lineAt(head);
          onCursor?.({ line: line.number, col: head - line.from + 1 });
        }
      }),
    ];
  }

  // 1-based line at the top of the visible text.
  function topLineOf() {
    return view.state.doc.lineAt(view.lineBlockAtHeight(view.scrollDOM.scrollTop).from).number;
  }

  function stash() { if (current) states.set(current, view.state); }

  // Smallest single change turning `from` into `to`, so the cursor and undo history stay sensible.
  function minimalChange(from, to) {
    let a = 0;
    const max = Math.min(from.length, to.length);
    while (a < max && from.charCodeAt(a) === to.charCodeAt(a)) a++;
    let b = 0;
    while (b < max - a && from.charCodeAt(from.length - 1 - b) === to.charCodeAt(to.length - 1 - b)) b++;
    return { from: a, to: from.length - b, insert: to.slice(a, to.length - b) };
  }

  return {
    view,
    configure(prefs) {
      preferences = prefs;
      stash();
      for (const [path, state] of states) {
        const effects = appearance.reconfigure(appearanceExtensions());
        if (path === current) view.dispatch({ effects });
        else states.set(path, state.update({ effects }).state);
      }
      view.requestMeasure();
    },
    get current() { return current; },
    has: (path) => states.has(path),

    open(path, text) {
      states.set(path, EditorState.create({ doc: text, extensions: extensionsFor(path) }));
    },

    show(path) {
      if (current === path) return;
      stash();
      const st = states.get(path);
      if (!st) throw new Error(`no editor state for ${path}`);
      current = path;
      view.setState(st);
      const head = st.selection.main.head;
      const line = st.doc.lineAt(head);
      onCursor?.({ line: line.number, col: head - line.from + 1 });
    },

    close(path) {
      states.delete(path);
      if (current === path) {
        current = null;
        view.setState(EditorState.create({ doc: '', extensions: LINES }));
      }
    },

    text(path) {
      if (path === current) return view.state.doc.toString();
      const st = states.get(path);
      if (!st) throw new Error(`no editor state for ${path}`);
      return st.doc.toString();
    },

    // Replace a tab's text from outside (reload from disk, agent edit, recovery). Undoable with ⌘Z.
    setText(path, text) {
      const old = this.text(path);
      if (old === text) return;
      const changes = minimalChange(old, text);
      quiet = true;
      try {
        if (path === current) view.dispatch({ changes });
        else states.set(path, states.get(path).update({ changes }).state);
      } finally { quiet = false; }
    },

    gotoLine(path, line) {
      if (path !== current) this.show(path);
      const doc = view.state.doc;
      const n = Math.max(1, Math.min(doc.lines, Number(line) || 1));
      const pos = doc.line(n).from;
      view.dispatch({ selection: EditorSelection.cursor(pos), effects: EditorView.scrollIntoView(pos, { y: 'center' }) });
      view.focus();
    },

    clearSelection() {
      view.dispatch({ selection: EditorSelection.cursor(view.state.selection.main.head) });
    },

    // Main selection of the shown tab: editor offsets, 1-based lines, and the cursor (head) line and column.
    selection() {
      const st = view.state;
      const r = st.selection.main;
      const head = st.doc.lineAt(r.head);
      return {
        from: r.from, to: r.to, empty: r.empty,
        fromLine: st.doc.lineAt(r.from).number, toLine: st.doc.lineAt(Math.max(r.from, r.to - 1)).number,
        multiple: st.selection.ranges.length > 1,
        line: head.number, column: r.head - head.from + 1,
      };
    },

    // Line (1-based) of the cursor in the shown tab.
    cursorLine() {
      const st = view.state;
      return st.doc.lineAt(st.selection.main.head).number;
    },

    // Replace the compile problems shown in a tab (underline + gutter mark).
    setProblems(path, problems) {
      const st = path === current ? view.state : states.get(path);
      if (!st) return;
      const spec = setDiagnostics(st, diagnosticsFor(st.doc, problems));
      if (path === current) view.dispatch(spec);
      else states.set(path, st.update(spec).state);
    },

    markCitations(marks) {
      const ranges = marks.map((m, i) => Decoration.mark({
        class: 'cm-citation cite-' + m.level, attributes: { title: m.message, 'data-citation': String(i) },
      }).range(m.from, m.to));
      view.dispatch({ effects: citationEffect.of(Decoration.set(ranges, true)) });
    },

    revealCitation({ from, to }) {
      view.focus();
      view.dispatch({ selection: { anchor: from, head: to }, effects: EditorView.scrollIntoView(from, { y: 'center' }) });
    },

    // Highlight a line of the shown tab for a moment.
    flashLine(path, line) {
      if (path !== current) return;
      const doc = view.state.doc;
      const pos = doc.line(Math.max(1, Math.min(doc.lines, Number(line) || 1))).from;
      view.dispatch({ effects: flashEffect.of(pos) });
      setTimeout(() => { if (current === path) view.dispatch({ effects: flashEffect.of(null) }); }, FLASH_MS);
    },

    // Line (1-based) at the top of the shown tab's text, and scrolling so a line is at the top (no cursor change).
    topLine: topLineOf,
    visibleLine(fraction) {
      const y = view.scrollDOM.scrollTop + fraction * view.scrollDOM.clientHeight;
      return view.state.doc.lineAt(view.lineBlockAtHeight(y).from).number;
    },
    scrollToLine(path, line, fraction = 0) {
      if (path !== current) return;
      const doc = view.state.doc;
      const n = Math.max(1, Math.min(doc.lines, Number(line) || 1));
      view.scrollDOM.scrollTop = Math.round(view.lineBlockAt(doc.line(n).from).top - fraction * view.scrollDOM.clientHeight);
      setTop = view.scrollDOM.scrollTop;
    },

    focus() { view.focus(); },
  };
}
