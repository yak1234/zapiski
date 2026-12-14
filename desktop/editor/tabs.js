// Pure state of the editor's open tabs: the text on disk, the text in the editor, and any pending conflict.
// No DOM and no bridge calls, so it is tested in Node (test/tabs.test.mjs).
//
// Two forms of text:
// - editor text: what CodeMirror holds. Every '\r\n' becomes '\n'; a lone '\r' stays a character (CodeMirror is
//   set to split lines on '\n' only), so nothing else changes (text(path), edit(path, text));
// - disk text: what the file holds (open, diskChanged, save, buffers, buffer, applyAgentEdit).
// Disk text is produced by splicing: the part of the editor text that changed since the disk text was read replaces
// the matching span of the original disk string, so every byte outside the edit, line ends included (also in a file
// that mixes CRLF and LF), stays as it was. Inserted line ends take the ending of the line they are inserted into.

export function detectEol(text) {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

const toEditor = (text) => text.replace(/\r\n/g, '\n');

// Offset in the raw disk string of editor offset `pos` (each raw '\r\n' is one editor '\n').
function rawOffset(raw, pos) {
  let e = 0;
  let r = 0;
  while (e < pos && r < raw.length) {
    r += raw[r] === '\r' && raw[r + 1] === '\n' ? 2 : 1;
    e++;
  }
  return r;
}

// The ending of the raw line containing raw offset r: the next line break after r, else the one before, else `fallback`.
function eolAt(raw, r, fallback) {
  const next = raw.indexOf('\n', r);
  if (next >= 0) return next > 0 && raw[next - 1] === '\r' ? '\r\n' : '\n';
  const prev = raw.lastIndexOf('\n', r - 1);
  if (prev >= 0) return prev > 0 && raw[prev - 1] === '\r' ? '\r\n' : '\n';
  return fallback;
}

// Disk form of editor text `text`, given the raw disk string and its editor form `base`.
export function splice(raw, base, text, fallbackEol = '\n') {
  if (text === base) return raw;
  let a = 0;
  const max = Math.min(base.length, text.length);
  while (a < max && base.charCodeAt(a) === text.charCodeAt(a)) a++;
  let b = 0;
  while (b < max - a && base.charCodeAt(base.length - 1 - b) === text.charCodeAt(text.length - 1 - b)) b++;
  const rStart = rawOffset(raw, a);
  const rEnd = rawOffset(raw, base.length - b);
  const eol = eolAt(raw, rStart, fallbackEol);
  const middle = text.slice(a, text.length - b);
  return raw.slice(0, rStart) + (eol === '\n' ? middle : middle.replace(/\n/g, eol)) + raw.slice(rEnd);
}

export class TabState {
  constructor() {
    this.tabs = new Map(); // path → {eol, raw, disk, text, conflict, prev}
  }

  get(path) {
    const t = this.tabs.get(path);
    if (!t) throw new Error(`not open: ${path}`);
    return t;
  }

  has(path) { return this.tabs.has(path); }
  paths() { return [...this.tabs.keys()]; }

  open(path, diskText) {
    const text = toEditor(diskText);
    this.tabs.set(path, { eol: detectEol(diskText), raw: diskText, disk: text, text, conflict: null, prev: null });
  }

  close(path) { this.tabs.delete(path); }

  text(path) { return this.get(path).text; }
  eol(path) { return this.get(path).eol; }
  diskText(path) { return this.get(path).raw; }
  isDirty(path) { const t = this.get(path); return t.text !== t.disk; }
  conflict(path) { return this.get(path).conflict; }

  // `text` is CodeMirror's document as it is (line breaks are '\n'; any '\r' is a character from the file).
  edit(path, text) {
    this.get(path).text = text;
  }

  // Same, from disk-form text (a recovery copy): '\r\n' becomes '\n'.
  editDisk(path, diskText) {
    this.get(path).text = toEditor(diskText);
  }

  // The file changed on disk. A clean tab takes the new text; a dirty one keeps the buffer and records a conflict
  // for the user to settle (reload / keepMine). The same text as already on disk (our own save) is 'unchanged'.
  diskChanged(path, newDiskText) {
    const t = this.get(path);
    const fresh = toEditor(newDiskText);
    if (fresh === t.disk) return 'unchanged';
    if (t.text === t.disk || t.text === fresh) {
      t.raw = newDiskText;
      t.disk = fresh;
      t.text = fresh;
      t.eol = detectEol(newDiskText);
      t.conflict = null;
      return 'reloaded';
    }
    t.conflict = { kind: 'disk', text: fresh, raw: newDiskText };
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
    if (c.kind === 'disk') { t.raw = c.raw; t.disk = c.text; t.text = c.text; t.eol = detectEol(c.raw); } else t.text = c.text;
    t.conflict = null;
  }

  // Settle a conflict by keeping the buffer. After a disk conflict the buffer stays dirty against the new disk
  // text, so saving overwrites the file.
  keepMine(path) {
    const t = this.get(path);
    const c = t.conflict;
    if (!c) return;
    if (c.kind === 'disk') { t.raw = c.raw; t.disk = c.text; t.eol = detectEol(c.raw); }
    t.conflict = null;
  }

  // Mark the buffer as written and return it in disk form. If the write then fails, call revertSave.
  save(path) {
    const t = this.get(path);
    const out = splice(t.raw, t.disk, t.text, t.eol);
    t.prev = { raw: t.raw, disk: t.disk };
    t.raw = out;
    t.disk = t.text;
    t.conflict = null;
    return out;
  }

  revertSave(path) {
    const t = this.get(path);
    if (t.prev) { t.raw = t.prev.raw; t.disk = t.prev.disk; }
    t.prev = null;
  }

  // Unsaved buffers, disk form: what the agent and the compiler see.
  buffers() {
    const out = {};
    for (const [p, t] of this.tabs) if (t.text !== t.disk) out[p] = splice(t.raw, t.disk, t.text, t.eol);
    return out;
  }

  buffer(path) {
    const t = this.get(path);
    return splice(t.raw, t.disk, t.text, t.eol);
  }

  // Disk-form text of the buffer between editor offsets `from` and `to` (a selection as the file holds it).
  bufferSlice(path, from, to) {
    const raw = this.buffer(path);
    return raw.slice(rawOffset(raw, from), rawOffset(raw, to));
  }
}
