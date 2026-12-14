// ONLYOFFICE's "modified" state around a save, for the host page. ONLYOFFICE does not clear it when it exports
// the file (downloadAs), so the host does, but only when it is true:
//   exportPoint(w) is taken when the export starts: the undo history's position (AscCommon.History.Index).
//   markSaved(w, at) runs only after the editor page confirmed the bytes were written to disk. If nothing was
//   edited since `at`, the document is marked saved (History.Reset_SavedIndex + editor.SetUnchangedDocument, which
//   also sends onDocumentStateChange(false)). If something was (typed during the export), the saved point is set
//   to the exported state (History.Set_SavedIndex(at)) and editor.CheckChangedDocument() keeps it modified.
// w is the ONLYOFFICE editor frame's window. Missing functions are errors, never a silently clean tab.

function history(w) {
  const h = w && w.AscCommon && w.AscCommon.History;
  if (!h || typeof h.Index !== 'number') throw new Error('ONLYOFFICE has no AscCommon.History to track the saved state');
  return h;
}

export function exportPoint(w) {
  return history(w).Index;
}

export function markSaved(w, at) {
  const h = history(w);
  const ed = w.editor;
  const need = (o, name) => { if (!o || typeof o[name] !== 'function') throw new Error(`the file was written, but ONLYOFFICE has no ${name} to update its saved state`); };
  if (h.Index === at) {
    need(h, 'Reset_SavedIndex');
    need(ed, 'SetUnchangedDocument');
    h.Reset_SavedIndex();
    ed.SetUnchangedDocument();
    return { clean: true };
  }
  need(h, 'Set_SavedIndex');
  need(ed, 'CheckChangedDocument');
  h.Set_SavedIndex(at);
  ed.CheckChangedDocument();
  return { clean: false };
}
