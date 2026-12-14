// Pure state of the editor's open tabs: the text on disk, the text in the editor, and any pending conflict.
// No DOM and no bridge calls, so it is tested in Node (test/tabs.test.mjs).
//
// Two forms of text:
// - editor text: what CodeMirror holds, line ends always '\n' (text(path), edit(path, text));
// - disk text: what the file holds, with the line ends it was found with (open, diskChanged, save, buffers,
//   applyAgentEdit). The line end is detected on open and restored whenever disk-form text is produced.

export function detectEol(text) {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

const toEditor = (text) => text.replace(/\r\n/g, '\n');
const toDisk = (text, eol) => (eol === '\n' ? text : text.replace(/\n/g, eol));

export class TabState {
  constructor() {
    this.tabs = new Map(); // path → {eol, disk, text, conflict, prevDisk}
  }

  get(path) {
    const t = this.tabs.get(path);
    if (!t) throw new Error(`not open: ${path}`);
    return t;
  }

  has(path) { return this.tabs.has(path); }
  paths() { return [...this.tabs.keys()]; }

  open(path, diskText) {
    const eol = detectEol(diskText);
    const text = toEditor(diskText);
    this.tabs.set(path, { eol, disk: text, text, conflict: null, prevDisk: null });
  }

  close(path) { this.tabs.delete(path); }

  text(path) { return this.get(path).text; }
  eol(path) { return this.get(path).eol; }
  diskText(path) { const t = this.get(path); return toDisk(t.disk, t.eol); }
  isDirty(path) { const t = this.get(path); return t.text !== t.disk; }
  conflict(path) { return this.get(path).conflict; }

  edit(path, text) {
    this.get(path).text = toEditor(text);
  }

  // The file changed on disk. A clean tab takes the new text; a dirty one keeps the buffer and records a conflict
  // for the user to settle (reload / keepMine). The same text as already on disk (our own save) is 'unchanged'.
  diskChanged(path, newDiskText) {
    const t = this.get(path);
    const fresh = toEditor(newDiskText);
    if (fresh === t.disk) return 'unchanged';
    if (t.text === t.disk || t.text === fresh) {
      t.disk = fresh;
      t.text = fresh;
      t.eol = detectEol(newDiskText);
      t.conflict = null;
      return 'reloaded';
    }
    t.conflict = { kind: 'disk', text: fresh, eol: detectEol(newDiskText) };
    return 'conflict';
  }

  // The agent edited this tab's unsaved buffer: oldText is the buffer it read, newText what it wrote (disk form).
  // Only the buffer changes. If the user typed since the agent read it, nothing is overwritten: a conflict is kept.
  applyAgentEdit(path, oldText, newText) {
    const t = this.tabs.get(path);
    if (!t) return 'not-open';
    if (toEditor(oldText) !== t.text) {
      t.conflict = { kind: 'agent', text: toEditor(newText) };
      return 'conflict';
    }
    t.text = toEditor(newText);
    return 'applied';
  }

  // Settle a conflict by taking the other version (disk: the file's text, clean; agent: the agent's text, dirty).
  reload(path) {
    const t = this.get(path);
    const c = t.conflict;
    if (!c) return;
    if (c.kind === 'disk') { t.disk = c.text; t.text = c.text; t.eol = c.eol; } else t.text = c.text;
    t.conflict = null;
  }

  // Settle a conflict by keeping the buffer. After a disk conflict the buffer stays dirty against the new disk
  // text, so saving overwrites the file.
  keepMine(path) {
    const t = this.get(path);
    const c = t.conflict;
    if (!c) return;
    if (c.kind === 'disk') { t.disk = c.text; t.eol = c.eol; }
    t.conflict = null;
  }

  // Mark the buffer as written and return it in disk form. If the write then fails, call revertSave.
  save(path) {
    const t = this.get(path);
    t.prevDisk = t.disk;
    t.disk = t.text;
    t.conflict = null;
    return toDisk(t.text, t.eol);
  }

  revertSave(path) {
    const t = this.get(path);
    if (t.prevDisk !== null) t.disk = t.prevDisk;
    t.prevDisk = null;
  }

  // Unsaved buffers, disk form: what the agent and the compiler see.
  buffers() {
    const out = {};
    for (const [p, t] of this.tabs) if (t.text !== t.disk) out[p] = toDisk(t.text, t.eol);
    return out;
  }

  buffer(path) {
    const t = this.get(path);
    return toDisk(t.text, t.eol);
  }
}
