// When the author sends a prompt with text selected in the editor, Pi may
// change only that passage during the turn: every tracked change must replace
// text inside the selection (as it stands after Pi's earlier edits in the same
// turn), and no new files are created.
export const OUTSIDE = "Refused: this edit is outside the author's selection. The author selected a passage and asked " +
  'for changes only there; ask before editing elsewhere.'
export const NO_NEW_FILES = "Refused: the author's selection limits this turn to editing the selected passage; ask before creating files."

/** {path, text, lines?} or null */
export function lockFromContext(context) {
  if (!context || typeof context.selection !== 'string' || (!context.selection.trim() && !Number.isSafeInteger(context.selectionStart)) || !context.selection || !context.path) return null
  const lines = Array.isArray(context.selectionLines) && context.selectionLines.length === 2 ? context.selectionLines : undefined
  const start = context.selectionStart
  return { path: context.path, text: context.selection, ...(Number.isSafeInteger(start) && start >= 0 ? { start } : {}), ...(lines ? { lines } : {}) }
}

// Line breaks in one form: the selection comes from the editor as the file has them (CRLF in a CRLF file), the
// model's oldText usually with LF; the edit tool matches either way.
const lf = (s) => s.replace(/\r\n/g, '\n')

/** null when allowed, else the refusal text for the model */
export function checkEdit(lock, path, oldText) {
  if (!lock) return null
  if (path !== lock.path || typeof oldText !== 'string' || !oldText || !lf(lock.text).includes(lf(oldText))) return OUTSIDE
  return null
}

/** Keeps the lock on the selection as Pi's accepted proposals change it. */
export function advanceLock(lock, oldText, newText) {
  if (!lock) return
  const text = lf(lock.text)
  if (text.includes(lf(oldText))) lock.text = text.replace(lf(oldText), () => lf(newText))
}
