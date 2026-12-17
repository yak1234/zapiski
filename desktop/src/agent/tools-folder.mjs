// Folder tools for the editor agent: read, write, edit, bash, grep, ls.
// Own implementation (not pi-coding-agent's): its read/bash tools truncate output
// by default, and the project rule is that nothing is ever cut.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { Type } from 'typebox';
import { NO_NEW_FILES, OUTSIDE, advanceLock, checkEdit } from './edit-lock.mjs';

const DEFAULT_TIMEOUT_MS = 120000;
const text = (value, details = {}) => ({ content: [{ type: 'text', text: value }], details });

function countLines(s) {
  if (s === '') return 0;
  const n = s.split('\n').length;
  return s.endsWith('\n') ? n - 1 : n;
}

// The part of oldText an edit removes or replaces, and what takes its place; null for a pure insertion (oldText kept
// whole, text added before, after or inside it at one place).
export function changedSpan(oldText, newText) {
  const max = Math.min(oldText.length, newText.length);
  let p = 0;
  while (p < max && oldText[p] === newText[p]) p++;
  let s = 0;
  while (s < max - p && oldText[oldText.length - 1 - s] === newText[newText.length - 1 - s]) s++;
  if (p + s >= oldText.length) return null;
  return { removed: oldText.slice(p, oldText.length - s), added: newText.slice(p, newText.length - s) };
}

// processes: optional Set; running bash process-group ids are kept in it so the host can kill them on stop/quit.
export function folderTools({ folder, guard, buffers, reviewEdit, onEdit = () => {}, getLock = () => null, contextChars, getUserMessage = () => '', processes }) {
  const abs = (p) => path.resolve(folder, p === '~' || p.startsWith('~/') ? path.join(os.homedir(), p.slice(1)) : p);
  const rel = (p) => {
    const r = path.relative(folder, abs(p));
    return r.split(path.sep).join('/');
  };
  const bufferKey = (p) => {
    const r = rel(p);
    return r.startsWith('..') ? p : r;
  };

  async function blocked(tool, args) {
    const r = await guard.check({ tool, args, userMessage: getUserMessage() });
    return r.allow ? null : `Blocked: ${r.reason}`;
  }

  function currentText(p) {
    const buf = buffers.get(bufferKey(p));
    if (buf !== undefined) return { text: buf, target: 'buffer' };
    return { text: fs.readFileSync(abs(p), 'utf8'), target: 'disk' };
  }

  function snapshot(p) {
    try { return currentText(p); }
    catch (err) {
      if (err.code === 'ENOENT') return { text: null, target: 'disk' };
      throw err;
    }
  }

  // Never apply an approved patch to a buffer that changed while the dialog was open.
  async function store(p, content, before) {
    const { target } = before;
    if (reviewEdit) {
      const reason = await reviewEdit({ path: rel(p), before: before.text, after: content, target });
      if (reason) return text('Blocked: ' + reason);
      const latest = snapshot(p);
      if (latest.target !== target || latest.text !== before.text) {
        return text('Blocked: The file changed during review. Read it again before proposing a new edit.');
      }
    }
    if (target === 'buffer') buffers.set(bufferKey(p), content);
    else {
      fs.mkdirSync(path.dirname(abs(p)), { recursive: true });
      fs.writeFileSync(abs(p), content, 'utf8');
    }
    onEdit({ path: p, target }, before);
  }

  const read = {
    name: 'read',
    label: 'Read file',
    description: 'Read a file in the folder, whole or by line range (1-based, inclusive). Never shortened; if the file is too large for the context, an error gives its size so you can read by line range.',
    parameters: Type.Object({
      path: Type.String({ description: 'Path relative to the folder' }),
      fromLine: Type.Optional(Type.Number({ description: 'First line (1-based)' })),
      toLine: Type.Optional(Type.Number({ description: 'Last line (inclusive)' })),
    }),
    async execute(_id, { path: p, fromLine, toLine }) {
      let content;
      try {
        content = currentText(p).text;
      } catch (e) {
        return text(`Error: ${e.message}`);
      }
      const ranged = fromLine !== undefined || toLine !== undefined;
      let out = content;
      if (ranged) {
        const lines = content.split('\n');
        const from = Math.max(1, fromLine ?? 1);
        const to = Math.min(lines.length, toLine ?? lines.length);
        out = lines.slice(from - 1, to).join('\n') + (to < lines.length ? '\n' : '');
      }
      if (contextChars !== undefined && out.length > contextChars) {
        return text(
          `Error: ${p}${ranged ? ' range' : ''} is too large to return: ${out.length} characters` +
            (ranged ? '' : `, ${countLines(content)} lines`) +
            ` (file: ${content.length} characters, ${countLines(content)} lines; limit ${contextChars} characters). ` +
            'Read it by line range with fromLine and toLine.',
        );
      }
      return text(out);
    },
  };

  const write = {
    name: 'write',
    label: 'Write file',
    description: 'Create or overwrite a file in the folder with the given content.',
    parameters: Type.Object({ path: Type.String(), content: Type.String() }),
    async execute(_id, { path: p, content }) {
      const lock = getLock();
      if (lock) return text(fs.existsSync(abs(p)) ? OUTSIDE : NO_NEW_FILES);
      const b = await blocked('write', { path: p, content });
      if (b) return text(b);
      const failure = await store(p, content, snapshot(p));
      if (failure) return failure;
      return text(`Wrote ${content.length} characters to ${p}`);
    },
  };

  // Shared with insert_quote: the same lock check, guard and buffer-aware write as the edit tool.
  async function applyEdit(p, oldText, newText) {
    const refusal = checkEdit(getLock(), rel(p), oldText);
    if (refusal) return text(refusal);
    const b = await blocked('edit', { path: p, oldText, newText });
    if (b) return text(b);
    let cur;
    try {
      cur = currentText(p);
    } catch (e) {
      return text(`Error: ${e.message}`);
    }
    let o = oldText;
    let n = newText;
    if (cur.text.includes('\r\n')) {
      o = o.replace(/\r?\n/g, '\r\n');
      n = n.replace(/\r?\n/g, '\r\n');
    }
    if (!o) return text('Error: oldText is empty');
    // CodeMirror offsets count CRLF as one character. Match only inside the
    // approved range, even if the same phrase appears elsewhere in the draft.
    const lock = getLock();
    let start = 0, scope = cur.text;
    if (lock?.start !== undefined) {
      const normalized = cur.text.replace(/\r\n/g, '\n');
      const selected = lock.text.replace(/\r\n/g, '\n');
      if (normalized.slice(lock.start, lock.start + selected.length) !== selected) {
        return text('Refused: the highlighted passage moved or changed. Ask the author to select it again.');
      }
      for (let i = 0; i < lock.start; i++) start += cur.text.startsWith('\r\n', start) ? 2 : 1;
      let end = start;
      for (let i = 0; i < selected.length; i++) end += cur.text.startsWith('\r\n', end) ? 2 : 1;
      scope = cur.text.slice(start, end);
    }
    let count = 0;
    for (let i = scope.indexOf(o); i !== -1; i = scope.indexOf(o, i + 1)) count++;
    if (count !== 1) return text(`Error: oldText occurs ${count} times in ${p}; it must occur exactly once. Make it longer so it is unique.`);
    const idx = start + scope.indexOf(o);
    const failure = await store(p, cur.text.slice(0, idx) + n + cur.text.slice(idx + o.length), cur);
    if (failure) return failure;
    advanceLock(getLock(), oldText, newText);
    const c = changedSpan(oldText, newText);
    const note = c ? `. It changed existing text (not a pure insertion):\nremoved:\n${c.removed}\nput in its place:\n${c.added || '(nothing)'}` : '';
    return text(`Edited ${p} (${cur.target})${note}`, { edited: true });
  }

  const edit = {
    name: 'edit',
    label: 'Edit file',
    description: 'Replace oldText with newText in a file. oldText must occur exactly once.',
    parameters: Type.Object({ path: Type.String(), oldText: Type.String(), newText: Type.String() }),
    execute: (_id, { path: p, oldText, newText }) => applyEdit(p, oldText, newText),
  };

  const bash = {
    name: 'bash',
    label: 'Run command',
    description: `Run a shell command with the folder as working directory. Returns stdout, stderr and exit code in full. Default timeout ${DEFAULT_TIMEOUT_MS / 1000} s.`,
    parameters: Type.Object({ command: Type.String(), timeoutMs: Type.Optional(Type.Number()) }),
    async execute(_id, { command, timeoutMs }, plan = null) {
      if (!plan) {
        const b = await blocked('bash', { command });
        if (b) return text(b);
      }
      const [program, ...args] = plan || ['/bin/bash', '-c', command];
      const limit = timeoutMs ?? DEFAULT_TIMEOUT_MS;
      return new Promise((resolve) => {
        const child = spawn(program, args, { cwd: folder, detached: true });
        if (processes && child.pid) processes.add(child.pid);
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        let out = '';
        let err = '';
        let timedOut = false;
        child.stdout.on('data', (d) => (out += d));
        child.stderr.on('data', (d) => (err += d));
        let done = false;
        const finish = (code, signal) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          if (processes) processes.delete(child.pid);
          let r = '';
          if (out) r += `stdout:\n${out}${out.endsWith('\n') ? '' : '\n'}`;
          if (err) r += `stderr:\n${err}${err.endsWith('\n') ? '' : '\n'}`;
          if (timedOut) r += `timed out after ${limit} ms (process group killed)\n`;
          r += `exit code: ${code === null ? `signal ${signal}` : code}`;
          resolve(text(r, { exitCode: code }));
        };
        const timer = setTimeout(() => {
          timedOut = true;
          try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
          finish(null, 'SIGKILL');
        }, limit);
        child.on('error', (e) => {
          clearTimeout(timer);
          if (processes) processes.delete(child.pid);
          resolve(text(`Error: ${e.message}`));
        });
        child.on('close', (code, signal) => finish(code, signal));
      });
    },
  };

  const grep = {
    name: 'grep',
    label: 'Search files',
    description: 'Search file contents under the folder with an extended regular expression. Output lines are path:line:text. Optional glob filters file names (e.g. *.tex).',
    parameters: Type.Object({ pattern: Type.String(), glob: Type.Optional(Type.String()) }),
    async execute(_id, { pattern, glob }) {
      const args = ['-rnEI', '--exclude-dir=.git'];
      if (glob) args.push(`--include=${glob}`);
      args.push('-e', pattern, '.');
      return new Promise((resolve) => {
        execFile('grep', args, { cwd: folder, maxBuffer: 1024 * 1024 * 1024 }, (e, stdout, stderr) => {
          if (e && e.code === 1) return resolve(text('No matches'));
          if (e) return resolve(text(`Error: ${stderr || e.message}`));
          resolve(text(stdout.replace(/^\.\//gm, '')));
        });
      });
    },
  };

  const ls = {
    name: 'ls',
    label: 'List directory',
    description: 'List a directory in the folder (default: the folder itself). Directories end with /.',
    parameters: Type.Object({ path: Type.Optional(Type.String()) }),
    async execute(_id, { path: p = '.' }) {
      try {
        const entries = fs.readdirSync(abs(p), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
        return text(entries.map((d) => d.name + (d.isDirectory() ? '/' : '')).join('\n'));
      } catch (e) {
        return text(`Error: ${e.message}`);
      }
    },
  };

  const tools = [read, write, edit, bash, grep, ls];
  tools.applyEdit = applyEdit;
  return tools;
}
