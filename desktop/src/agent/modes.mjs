// A mode fixes the agent's tool set: editor = folder + Zapiski + editor + Word (.docx) tools + pandoc tools; ask = Zapiski tools only.
import { folderTools } from './tools-folder.mjs';
import { zapiskiTools } from './tools-zapiski.mjs';
import { editorTools } from './tools-editor.mjs';
import { docxTools } from './tools-docx.mjs';
import { convertTools } from './tools-convert.mjs';

export const MODES = {
  editor: { folderTools, zapiskiTools, editorTools, docxTools, convertTools },
  ask: { zapiskiTools },
};

/**
 * Builds a mode's tools. deps: {folder, guard, buffers, onEdit, getLock, contextChars, getUserMessage, processes,
 * baseUrl, compiler, ui, getCompileArgs, bibKeysFn?}. The editor tools share the folder tools' applyEdit. The docx tools
 * reach the window's ONLYOFFICE editor through ui.docx.
 */
export function buildModeTools(mode, deps) {
  const m = MODES[mode];
  if (!m) throw new Error(`unknown agent mode: ${mode} (known: ${Object.keys(MODES).join(', ')})`);
  const tools = [];
  let applyEdit;
  if (m.folderTools) {
    const f = m.folderTools(deps);
    applyEdit = f.applyEdit;
    tools.push(...f);
  }
  if (m.zapiskiTools) tools.push(...m.zapiskiTools({ baseUrl: deps.baseUrl, contextChars: deps.contextChars }));
  if (m.editorTools) {
    const opts = { folder: deps.folder, compiler: deps.compiler, ui: deps.ui, baseUrl: deps.baseUrl, getCompileArgs: deps.getCompileArgs, applyEdit };
    if (deps.bibKeysFn) opts.bibKeysFn = deps.bibKeysFn;
    tools.push(...m.editorTools(opts));
  }
  if (m.docxTools) {
    tools.push(...m.docxTools({
      bridge: deps.ui?.docx, guard: deps.guard, onEdit: deps.onEdit, onAuthorSave: deps.onAuthorSave, getLock: deps.getLock,
      getUserMessage: deps.getUserMessage, contextChars: deps.contextChars,
    }));
  }
  if (m.convertTools) {
    tools.push(...m.convertTools({
      folder: deps.folder, guard: deps.guard, onEdit: deps.onEdit, getLock: deps.getLock, getUserMessage: deps.getUserMessage,
      contextChars: deps.contextChars,
    }));
  }
  return tools;
}
