// Pandoc tools for the editor agent: text_view (Markdown text of a .docx, for quoting) and convert (md/tex/docx
// next to the source, never overwriting; docx to md also writes embedded images to <name>_media/). convert goes through the guard as a write of the new file.
import { Type } from 'typebox';
import { NO_NEW_FILES } from './edit-lock.mjs';
import { convert, targetFor, textView } from '../convert.mjs';

const text = (value, details = {}) => ({ content: [{ type: 'text', text: value }], details });

export function convertTools({ folder, guard, onEdit = () => {}, getLock = () => null, getUserMessage = () => '', contextChars }) {
  const text_view = {
    name: 'text_view',
    label: 'View Word file as text',
    description: 'Read a .docx file as Markdown text (via pandoc), whole, for reading and quoting. Tracked changes and comments are shown in the text. Embedded images are listed in a final line (they cannot be shown). Does not need the editor. To change a .docx use the docx_ tools. If the text is too large for the context an error gives its size.',
    parameters: Type.Object({ path: Type.String({ description: 'Path of the .docx file relative to the folder' }) }),
    async execute(_id, { path: p }) {
      let out;
      try { out = await textView(folder, p); } catch (e) { return text(`Error: ${e?.message ?? e}`); }
      if (contextChars !== undefined && out.length > contextChars) {
        return text(`Error: ${p} as text is too large to return: ${out.length} characters (limit ${contextChars} characters). Use docx_read with fromIndex and toIndex to read it by paragraph range.`);
      }
      return text(out, { characters: out.length });
    },
  };

  const convert_tool = {
    name: 'convert',
    label: 'Convert file with pandoc',
    description: 'Convert a .md, .tex or .docx file to another of md, tex or docx with pandoc. The new file is written next to the source with the new extension; an existing file is never overwritten (error).',
    parameters: Type.Object({
      path: Type.String({ description: 'Source file relative to the folder' }),
      to: Type.Union([Type.Literal('md'), Type.Literal('tex'), Type.Literal('docx')]),
    }),
    async execute(_id, { path: p, to }) {
      let outPath;
      try { outPath = targetFor(p, to); } catch (e) { return text(`Error: ${e?.message ?? e}`); }
      if (getLock()) return text(NO_NEW_FILES);
      const r = await guard.check({ tool: 'write', args: { path: outPath, content: `(pandoc conversion of ${p})` }, userMessage: getUserMessage() });
      if (!r.allow) return text(`Blocked: ${r.reason}`);
      let res;
      try { res = await convert(folder, p, to); } catch (e) { return text(`Error: ${e?.message ?? e}`); }
      onEdit({ path: outPath, target: 'disk' });
      const w = res.warnings?.length ? `\nPandoc warnings:\n${res.warnings.join('\n')}` : '';
      return text(`Converted ${p} to ${outPath}.${w}`, { edited: true, warnings: res.warnings ?? [] });
    },
  };
  return [text_view, convert_tool];
}
