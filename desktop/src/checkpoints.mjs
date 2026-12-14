// Per-turn checkpoints in a shadow git repository kept outside the user's folder.
// The folder's own .git is never read or written: every git call passes
// --git-dir/--work-tree and sets GIT_DIR/GIT_WORK_TREE explicitly.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cacheDir } from './paths.mjs';

const isLink = (p) => { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } };
const MAX_BUFFER = 1024 * 1024 * 1024;

export class Checkpoints {
  constructor(folder) {
    this.folder = fs.realpathSync(folder);
    this.gitDir = cacheDir('latex-checkpoints', this.folder);
    this._ready = null;
    this._queue = Promise.resolve();
  }

  _git(args, { input, encoding = 'utf8', allowExit } = {}) {
    return this._run(['--literal-pathspecs', `--git-dir=${this.gitDir}`, `--work-tree=${this.folder}`, ...args], { input, encoding, allowExit, shadow: true });
  }

  _run(full, { input, encoding = 'utf8', allowExit, shadow, cwd } = {}) {
    const args = full;
    const env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    };
    if (shadow) { env.GIT_DIR = this.gitDir; env.GIT_WORK_TREE = this.folder; }
    else { delete env.GIT_DIR; delete env.GIT_WORK_TREE; delete env.GIT_INDEX_FILE; }
    return new Promise((resolve, reject) => {
      const child = execFile('git', full, { cwd: cwd || this.folder, env, encoding: 'buffer', maxBuffer: MAX_BUFFER }, (err, stdout, stderr) => {
        const code = err ? (typeof err.code === 'number' ? err.code : -1) : 0;
        if (err && !(allowExit && allowExit.includes(code))) {
          const e = new Error(`git ${args.join(' ')} failed (exit ${err.code}): ${stderr.toString('utf8') || err.message}`);
          e.stderr = stderr.toString('utf8');
          return reject(e);
        }
        resolve({ code, stderr: stderr.toString('utf8'), stdout: encoding === 'buffer' ? stdout : stdout.toString('utf8') });
      });
      if (input !== undefined) child.stdin.end(input); else child.stdin.end();
    });
  }

  async _init() {
    if (!this._ready) {
      this._ready = (async () => {
        if (!fs.existsSync(path.join(this.gitDir, 'HEAD'))) {
          await this._git(['init', '-q']);
        }
        const cfg = {
          'user.name': 'Zapiski Checkpoints',
          'user.email': 'checkpoints@zapiski.invalid',
          'core.hooksPath': '/dev/null',
          'commit.gpgsign': 'false',
          'tag.gpgsign': 'false',
          'core.autocrlf': 'false',
          'core.safecrlf': 'false',
          'core.quotepath': 'off',
          'core.fsmonitor': 'false',
          'gc.auto': '0',
        };
        for (const [k, v] of Object.entries(cfg)) await this._git(['config', k, v]);
        fs.mkdirSync(path.join(this.gitDir, 'info'), { recursive: true });
        fs.writeFileSync(path.join(this.gitDir, 'info', 'exclude'), '.git\n');
      })();
      this._ready.catch(() => { this._ready = null; });
    }
    return this._ready;
  }

  _serial(fn) {
    const run = this._queue.then(() => this._init()).then(fn);
    this._queue = run.catch(() => {});
    return run;
  }

  // force: folder-relative paths added even when .gitignore ignores them (files the agent or the author writes in a
  // turn). Once in the shadow index they stay tracked, so later snapshots (`add -A`) keep following them.
  snapshot(label, { force = [] } = {}) {
    return this._serial(() => this._snapshot(label, force));
  }

  // True when .gitignore (or the nested-repo excludes) ignores rel and the shadow index does not track it yet.
  isIgnored(rel) {
    return this._serial(async () => {
      // Through stdin: check-ignore does not take --literal-pathspecs.
      const { code, stdout } = await this._run([`--git-dir=${this.gitDir}`, `--work-tree=${this.folder}`, 'check-ignore', '-z', '--stdin'], { shadow: true, input: `${rel}\0`, allowExit: [1] });
      return code === 0 && stdout.length > 0;
    });
  }

  async _snapshot(label, force = []) {
    const nested = await this._nestedRepos();
    const esc = (r) => '/' + r.replace(/[\\*?[\]!#]/g, '\\$&').replace(/^ /, '\\ ');
    fs.writeFileSync(path.join(this.gitDir, 'info', 'exclude'), ['.git', ...nested.map(esc)].join('\n') + '\n');
    await this._git(['add', '-A']);
    const files = [];
    for (const rel of nested) {
      const { stdout } = await this._run(['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: path.join(this.folder, rel) });
      for (const f of stdout.split('\0').filter(Boolean)) {
        if (f.endsWith('/')) continue; // deeper nested repo, handled on its own
        const full = path.join(rel, f);
        let st;
        try { st = fs.lstatSync(path.join(this.folder, full)); } catch { continue; }
        if (st.isDirectory()) continue; // gitlink of a deeper nested repo
        files.push(full);
      }
    }
    if (files.length) await this._git(['update-index', '--add', '-z', '--stdin'], { input: files.join('\0') + '\0' });
    if (force.length) await this._git(['update-index', '--add', '--remove', '-z', '--stdin'], { input: force.join('\0') + '\0' });
    await this._git(['commit', '-q', '--allow-empty', '--no-verify', '--no-gpg-sign', '-m', String(label)]);
    const { stdout } = await this._git(['rev-parse', 'HEAD']);
    return stdout.trim();
  }

  // Directories (below the root) that contain their own .git entry, outside .gitignore.
  async _nestedRepos() {
    const found = [];
    const walk = (rel) => {
      for (const e of fs.readdirSync(path.join(this.folder, rel), { withFileTypes: true })) {
        if (!e.isDirectory() || e.name === '.git') continue;
        const sub = path.join(rel, e.name);
        if (fs.existsSync(path.join(this.folder, sub, '.git'))) found.push(sub);
        walk(sub);
      }
    };
    walk('');
    if (!found.length) return [];
    // Paths are given without a trailing slash: git stats them, and with a slash it would read the nested repo's own .gitignore.
    // Evaluate ignores without the previous snapshot's nested-path excludes.
    fs.writeFileSync(path.join(this.gitDir, 'info', 'exclude'), '.git\n');
    const { code, stdout } = await this._run([`--git-dir=${this.gitDir}`, `--work-tree=${this.folder}`, 'check-ignore', '--no-index', '-z', '--stdin'], { shadow: true, input: found.join('\0'), allowExit: [1] });
    const ignored = new Set(code === 0 ? stdout.split('\0').filter(Boolean).map((r) => r.replace(/\/$/, '')) : []);
    return found.filter((r) => !ignored.has(r));
  }

  async _changed(fromId, toId) {
    const { stdout } = await this._git(['diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', fromId, toId]);
    return stdout.split('\0').filter(Boolean);
  }

  diff(fromId, toId) {
    return this._serial(async () => {
      const paths = await this._changed(fromId, toId);
      const { stdout: num } = await this._git(['diff', '--numstat', '-z', '--no-renames', '--no-ext-diff', fromId, toId]);
      const counts = new Map();
      for (const rec of num.split('\0').filter(Boolean)) {
        const [a, r, ...rest] = rec.split('\t');
        counts.set(rest.join('\t'), { added: a === '-' ? 0 : Number(a), removed: r === '-' ? 0 : Number(r) });
      }
      const out = [];
      for (const p of paths) {
        const { stdout: patch } = await this._git(['diff', '--no-renames', '--no-ext-diff', '--no-textconv', fromId, toId, '--', p]);
        const c = counts.get(p) || { added: 0, removed: 0 };
        out.push({ path: p, added: c.added, removed: c.removed, patch });
      }
      return out;
    });
  }

  async _blob(id, p) {
    const { stdout: tree } = await this._git(['ls-tree', '-z', id, '--', p]);
    if (!tree) return null;
    const mode = tree.split(' ')[0];
    const sha = tree.split('\t')[0].split(' ')[2];
    const { stdout } = await this._git(['cat-file', 'blob', sha], { encoding: 'buffer' });
    return { link: mode === '120000', data: stdout };
  }

  undo(beforeId, afterId, paths) {
    return this._serial(async () => {
      const undoId = await this._snapshot(`before undo of ${beforeId.slice(0, 12)}..${afterId.slice(0, 12)}`);
      let changed = await this._changed(beforeId, afterId);
      const conflicts = [];
      // Asked-for paths with no change between the two checkpoints: nothing to restore. When such a file differs
      // from its state at beforeId (e.g. .gitignore kept it out of the checkpoints), the undo did not happen.
      const missing = [];
      if (paths) {
        const want = new Set(paths);
        const inDiff = new Set(changed);
        changed = changed.filter((p) => want.has(p));
        for (const p of paths) {
          if (inDiff.has(p)) continue;
          const before = await this._blob(beforeId, p);
          const current = this._current(path.join(this.folder, p));
          const same = before === null || current === null ? before === current : before.link === current.link && before.data.equals(current.data);
          if (!same) missing.push(p);
        }
      }
      for (const p of changed) {
        const abs = path.join(this.folder, p);
        const before = await this._blob(beforeId, p);
        const after = await this._blob(afterId, p);
        const current = this._current(abs);
        const same = (x, y) => (x === null || y === null ? x === y : x.link === y.link && x.data.equals(y.data));

        if (same(current, before)) continue; // already in the pre-turn state
        if (same(current, after)) { // untouched since the turn
          if (!this._insideFolder(abs)) { conflicts.push(p); continue; }
          if (before === null) fs.rmSync(abs, { force: true });
          else this._write(abs, before);
          continue;
        }
        // The user changed the file after the turn.
        if (before === null || after === null || current === null || [before, after, current].some((b) => b.link || b.data.includes(0))) {
          conflicts.push(p);
          continue;
        }
        if (!this._insideFolder(abs)) { conflicts.push(p); continue; }
        const merged = await this._merge(current.data, after.data, before.data);
        if (merged === null) conflicts.push(p);
        else this._write(abs, { link: false, data: merged });
      }
      // The state right after the undo: undo(undoId, redoTo) reverses this undo (an undo is itself undoable).
      const redoTo = await this._snapshot(`after undo of ${beforeId.slice(0, 12)}..${afterId.slice(0, 12)}`);
      return { ok: conflicts.length === 0 && missing.length === 0, conflicts, missing, undoId, redoTo };
    });
  }

  _current(abs) {
    let st;
    try { st = fs.lstatSync(abs); } catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null; throw e; }
    if (st.isSymbolicLink()) return { link: true, data: Buffer.from(fs.readlinkSync(abs)) };
    if (st.isFile()) return { link: false, data: fs.readFileSync(abs) };
    return null;
  }

  // True when the deepest existing ancestor of abs resolves inside the folder (no symlinked parent escapes).
  _insideFolder(abs) {
    let dir = path.dirname(abs);
    while (!fs.existsSync(dir) && !isLink(dir)) dir = path.dirname(dir);
    const real = fs.realpathSync(dir);
    return real === this.folder || real.startsWith(this.folder + path.sep);
  }

  // Replace the entry at abs; never writes through an existing symlink.
  _write(abs, entry) {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.rmSync(abs, { force: true });
    if (entry.link) fs.symlinkSync(entry.data.toString(), abs);
    else fs.writeFileSync(abs, entry.data);
  }

  // 3-way merge: ours=current, base=after, theirs=before. Null on overlap.
  async _merge(current, after, before) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zapiski-merge-'));
    try {
      const o = path.join(dir, 'ours'), b = path.join(dir, 'base'), t = path.join(dir, 'theirs');
      fs.writeFileSync(o, current); fs.writeFileSync(b, after); fs.writeFileSync(t, before);
      const { code, stdout, stderr } = await this._git(['merge-file', '-p', o, b, t], { encoding: 'buffer', allowExit: Array.from({ length: 255 }, (_, i) => i + 1) });
      if (code === 0) return stdout;
      if (code > 0 && code < 128) return null; // number of conflicts
      throw new Error(`git merge-file failed with exit ${code}: ${stderr}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}
