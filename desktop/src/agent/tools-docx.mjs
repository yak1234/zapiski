// Word (.docx) tools for the editor agent. The document is edited inside the ONLYOFFICE editor of the editor
// window, through Zapiski's ONLYOFFICE plugin (callCommand + the Office JavaScript API); the bridge carries the
// request there and back as plain data (ipc.mjs: ui.docx). The window opens the file in a tab if it is not open,
// runs the command, and saves the .docx to disk after each change, so the edit is recorded like any file edit
// (checkpoint, diff entry, per-edit and per-turn Undo).
import { Type } from 'typebox';
import { OUTSIDE } from './edit-lock.mjs';

const text = (value, details = {}) => ({ content: [{ type: 'text', text: value }], details });
const isDocx = (p) => typeof p === 'string' && p.toLowerCase().endsWith('.docx');
// One paragraph per line: a backslash shows as \\ and a line break inside the paragraph as \n, so a paragraph can
// never look like two. Paragraphs holding more than plain text say what (they cannot be replaced, only added to).
export const escapeText = (t) => t.replace(/\\/g, '\\\\').replace(/\r\n|\r|\n/g, '\\n');
// The reverse, for text the agent sends (newText, insert text): \\ → \ and \n → line break (then refused);
// any other backslash stays as typed.
export const unescapeText = (t) => t.replace(/\\(\\|n)/g, (_, c) => (c === 'n' ? '\n' : '\\'));
const line = (p) => `[${p.index}] (${p.style || 'no style'}) ${p.contains?.length ? `[contains: ${p.contains.join(', ')}] ` : ''}${escapeText(p.text)}`;

/**
 * docxTools({bridge, guard, onEdit?, getLock?, getUserMessage?, contextChars?}) → Tool[].
 * bridge: {readParagraphs(path) → [{index, text, style, contains}], saveAuthorChanges(path) → {saved},
 * replaceParagraph(path, index, text, expected) → {ok, stale?, current?, complex?, contains?, error?},
 * insertAfter(path, index, text) → {ok, index?, error?}, addComment(path, index, text) → {ok, error?}}.
 * onAuthorSave(path): the host checkpoints the author's own save, taken before an agent edit.
 */
export function docxTools({
  bridge, guard, onEdit = () => {}, onAuthorSave = async () => {}, getLock = () => null, getUserMessage = () => '', contextChars,
}) {
  async function refusal(tool, args) {
    if (!isDocx(args.path)) return `Error: ${args.path} is not a .docx file; use read/edit for text files.`;
    if (!Number.isInteger(args.index) || args.index < 1) return `Error: index must be a paragraph number from docx_read (1 or more), got ${JSON.stringify(args.index)}.`;
    if (getLock()) return OUTSIDE;
    const r = await guard.check({ tool, args, userMessage: getUserMessage() });
    return r.allow ? null : `Blocked: ${r.reason}`;
  }

  // The author's unsaved changes in that tab are saved first, as their own write with its own checkpoint, so the
  // agent's edit (and its Undo) covers only the agent's change.
  async function saveAuthorChanges(p) {
    const r = await bridge.saveAuthorChanges(p);
    if (r?.saved) await onAuthorSave(p);
  }

  async function paragraphs(p) {
    if (!bridge) throw new Error('no ONLYOFFICE editor attached to this window');
    return bridge.readParagraphs(p);
  }

  const notPlain = (p, index, contains) => `Not replaced: paragraph ${index} of ${p} contains ${contains.join(', ')}. ` +
    'Replacing its text would delete that. Change it by hand in the editor, or add a comment (docx_add_comment) or a new paragraph (docx_insert_after).';
  const failed = (r) => `Error: ${r?.error ?? 'the ONLYOFFICE editor gave no result'}`;

  const docx_read = {
    name: 'docx_read',
    label: 'Read Word file',
    description: 'Read the paragraphs of a .docx file as "[index] (style) text", one per line, whole. Inside a paragraph a line break shows as \\n and a backslash as \\\\. A paragraph that holds more than plain text shows "[contains: ...]" (footnote reference, field, hyperlink, image, equation, comment anchor, ...) before its text; such a paragraph cannot be replaced. Indices (from 1) are what the other docx_ tools take. Opens the file in the editor window if needed. Optional fromIndex/toIndex read a range.',
    parameters: Type.Object({
      path: Type.String({ description: 'Path of the .docx file relative to the folder' }),
      fromIndex: Type.Optional(Type.Number({ description: 'First paragraph (from 1)' })),
      toIndex: Type.Optional(Type.Number({ description: 'Last paragraph (inclusive)' })),
    }),
    async execute(_id, { path: p, fromIndex, toIndex }) {
      if (!isDocx(p)) return text(`Error: ${p} is not a .docx file; use read for text files.`);
      let all;
      try {
        all = await paragraphs(p);
      } catch (e) {
        return text(`Error: ${e?.message ?? e}`);
      }
      const ranged = fromIndex !== undefined || toIndex !== undefined;
      const from = Math.max(1, fromIndex ?? 1);
      const to = Math.min(all.length, toIndex ?? all.length);
      const out = all.filter((x) => x.index >= from && x.index <= to).map(line).join('\n');
      if (contextChars !== undefined && out.length > contextChars) {
        const whole = all.map(line).join('\n').length;
        return text(
          `Error: ${p}${ranged ? ` paragraphs ${from}-${to}` : ''} is too large to return: ${out.length} characters` +
            ` (document: ${all.length} paragraphs, ${whole} characters; limit ${contextChars} characters). ` +
            'Read it by paragraph range with fromIndex and toIndex.',
        );
      }
      if (!all.length) return text(`${p} has no paragraphs.`);
      return text(out, { paragraphs: to - from + 1 });
    },
  };

  const docx_replace_paragraph = {
    name: 'docx_replace_paragraph',
    label: 'Replace Word paragraph',
    description: "Replace the whole text of one paragraph of a .docx file. oldText must be the paragraph's current text exactly (copy it from docx_read, as shown or with real line breaks); if it differs, nothing is changed and the current text is returned. Refused for a paragraph marked [contains: ...]: replacing it would delete those things. newText is written as docx_read shows text: \\\\ for a backslash; \\n (a line break) is refused. newText is one paragraph (no line breaks; use docx_insert_after for new paragraphs). The paragraph keeps its style and the first run's character formatting. The file is saved.",
    parameters: Type.Object({ path: Type.String(), index: Type.Number(), oldText: Type.String(), newText: Type.String() }),
    async execute(_id, { path: p, index, oldText, newText: shownNew }) {
      const newText = typeof shownNew === 'string' ? unescapeText(shownNew) : shownNew;
      if (typeof newText === 'string' && /[\r\n]/.test(newText)) {
        return text('Error: newText has a line break. Replace one paragraph with one paragraph, and add new paragraphs with docx_insert_after.');
      }
      const r0 = await refusal('docx_replace_paragraph', { path: p, index, oldText, newText });
      if (r0) return text(r0);
      try {
        const all = await paragraphs(p);
        const cur = all.find((x) => x.index === index);
        if (!cur) return text(`Error: no paragraph ${index}; ${p} has ${all.length} paragraphs.`);
        if (cur.text !== oldText && escapeText(cur.text) !== oldText) {
          return text(`Not replaced: paragraph ${index} of ${p} no longer has that text. Its current text is:\n${escapeText(cur.text)}`);
        }
        if (cur.contains?.length) return text(notPlain(p, index, cur.contains));
        await saveAuthorChanges(p);
        const r = await bridge.replaceParagraph(p, index, newText, cur.text);
        if (r?.stale) return text(`Not replaced: paragraph ${index} of ${p} changed meanwhile. Its current text is:\n${escapeText(r.current)}`);
        if (r?.complex) return text(notPlain(p, index, r.contains ?? []));
        if (!r?.ok) return text(failed(r));
      } catch (e) {
        return text(`Error: ${e?.message ?? e}`);
      }
      onEdit({ path: p, target: 'disk' });
      return text(`Replaced paragraph ${index} of ${p} (saved).\nBefore:\n${oldText}\nAfter:\n${newText}`, { edited: true });
    },
  };

  const docx_insert_after = {
    name: 'docx_insert_after',
    label: 'Insert Word paragraph',
    description: 'Insert a new paragraph after paragraph index of a .docx file, in the same style. The paragraphs after it move down by one. text is one paragraph, written as docx_read shows text (\\\\ for a backslash; no line breaks). The file is saved.',
    parameters: Type.Object({ path: Type.String(), index: Type.Number(), text: Type.String() }),
    async execute(_id, { path: p, index, text: shown }) {
      const t = typeof shown === 'string' ? unescapeText(shown) : shown;
      if (typeof t === 'string' && /[\r\n]/.test(t)) {
        return text('Error: text has a line break. Insert one paragraph per call (call docx_insert_after again for the next one).');
      }
      const r0 = await refusal('docx_insert_after', { path: p, index, text: t });
      if (r0) return text(r0);
      let r;
      try {
        await saveAuthorChanges(p);
        r = await bridge.insertAfter(p, index, t);
      } catch (e) {
        return text(`Error: ${e?.message ?? e}`);
      }
      if (!r?.ok) return text(failed(r));
      onEdit({ path: p, target: 'disk' });
      return text(`Inserted paragraph ${r.index ?? index + 1} after paragraph ${index} of ${p} (saved).`, { edited: true });
    },
  };

  const docx_add_comment = {
    name: 'docx_add_comment',
    label: 'Comment on Word paragraph',
    description: 'Add a Word comment (author "Zapiski agent") to paragraph index of a .docx file. The text of the document is not changed. The file is saved.',
    parameters: Type.Object({ path: Type.String(), index: Type.Number(), text: Type.String() }),
    async execute(_id, { path: p, index, text: t }) {
      const r0 = await refusal('docx_add_comment', { path: p, index, text: t });
      if (r0) return text(r0);
      let r;
      try {
        await saveAuthorChanges(p);
        r = await bridge.addComment(p, index, t);
      } catch (e) {
        return text(`Error: ${e?.message ?? e}`);
      }
      if (!r?.ok) return text(failed(r));
      onEdit({ path: p, target: 'disk' });
      return text(`Added a comment to paragraph ${index} of ${p} (saved).`, { edited: true });
    },
  };

  return [docx_read, docx_replace_paragraph, docx_insert_after, docx_add_comment];
}
