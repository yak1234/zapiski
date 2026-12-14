// Per-turn checkpoints in a shadow git repository kept outside the user's folder.
// The folder's own .git is never read or written: every git call passes
// --git-dir/--work-tree and sets GIT_DIR/GIT_WORK_TREE explicitly.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cacheDir } from './paths.mjs';

const MAX_BUFFER = 1024 * 1024 * 1024;

export class Checkpoints {
  constructor(folder) {
    this.folder = fs.realpathSync(folder);
    this.gitDir = cacheDir('latex-checkpoints', this.folder);
    this._ready = null;
    this._queue = Promise.resolve();
  }

  _git(args, { input, encoding = 'utf8', allowExit } = {}) {
    const full = [
      '--literal-pathspecs',
      `--git-dir=${this.gitDir}`,
      `--work-tree=${this.folder}`,
      ...args,
    ];
    const env = {
      ...process.env,
      GIT_DIR: this.gitDir,
      GIT_WORK_TREE: this.folder,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    };
    return new Promise((resolve, reject) => {
      const child = execFile('git', full, { cwd: this.folder, env, encoding: 'buffer', maxBuffer: MAX_BUFFER }, (err, stdout, stderr) => {
        const code = err ? (typeof err.code === 'number' ? err.code : -1) : 0;
        if (err && !(allowExit && allowExit.includes(code))) {
          const e = new Error(`git ${args.join(' ')} failed (exit ${err.code}): ${stderr.toString('utf8') || err.message}`);
          e.stderr = stderr.toString('utf8');
          return reject(e);
        }
        resolve({ code, stdout: encoding === 'buffer' ? stdout : stdout.toString('utf8') });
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

  snapshot(label) {
    return this._serial(() => this._snapshot(label));
  }

  async _snapshot(label) {
    await this._git(['add', '-A']);
    await this._git(['commit', '-q', '--allow-empty', '--no-verify', '--no-gpg-sign', '-m', String(label)]);
    const { stdout } = await this._git(['rev-parse', 'HEAD']);
    return stdout.trim();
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
    const { code, stdout } = await this._git(['cat-file', 'blob', `${id}:${p}`], { encoding: 'buffer', allowExit: [128] });
    return code === 0 ? stdout : null;
  }

  undo(beforeId, afterId, paths) {
    return this._serial(async () => {
      const undoId = await this._snapshot(`before undo of ${beforeId.slice(0, 12)}..${afterId.slice(0, 12)}`);
      let changed = await this._changed(beforeId, afterId);
      if (paths) {
        const want = new Set(paths);
        changed = changed.filter((p) => want.has(p));
      }
      const conflicts = [];
      for (const p of changed) {
        const abs = path.join(this.folder, p);
        const before = await this._blob(beforeId, p);
        const after = await this._blob(afterId, p);
        const current = fs.existsSync(abs) && fs.statSync(abs).isFile() ? fs.readFileSync(abs) : null;
        const same = (x, y) => (x === null || y === null ? x === y : x.equals(y));

        if (same(current, before)) continue; // already in the pre-turn state
        if (same(current, after)) { // untouched since the turn
          if (before === null) fs.rmSync(abs, { force: true });
          else { fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, before); }
          continue;
        }
        // The user changed the file after the turn.
        if (before === null || after === null || current === null || [before, after, current].some((b) => b.includes(0))) {
          conflicts.push(p);
          continue;
        }
        const merged = await this._merge(current, after, before);
        if (merged === null) conflicts.push(p);
        else fs.writeFileSync(abs, merged);
      }
      return { ok: conflicts.length === 0, conflicts, undoId };
    });
  }

  // 3-way merge: ours=current, base=after, theirs=before. Null on overlap.
  async _merge(current, after, before) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zapiski-merge-'));
    try {
      const o = path.join(dir, 'ours'), b = path.join(dir, 'base'), t = path.join(dir, 'theirs');
      fs.writeFileSync(o, current); fs.writeFileSync(b, after); fs.writeFileSync(t, before);
      const { code, stdout } = await this._git(['merge-file', '-p', o, b, t], { encoding: 'buffer', allowExit: Array.from({ length: 255 }, (_, i) => i + 1) });
      if (code === 0) return stdout;
      if (code > 0 && code < 128) return null; // number of conflicts
      throw new Error(`git merge-file failed with exit ${code}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}
