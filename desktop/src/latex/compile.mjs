import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { cacheDir } from '../paths.mjs';
import { parseLog } from './logparse.mjs';

const ENGINE_FLAGS = { pdflatex: '-pdf', xelatex: '-xelatex', lualatex: '-lualatex' };
const TEXBIN = '/Library/TeX/texbin';

// Mirror `from` into `to` without writing into `from`. Copies changed files (size or mtime
// differ), removes anything in `to` that no longer exists in `from`. `.git` is skipped.
function syncTree(from, to) {
  fs.mkdirSync(to, { recursive: true });
  const wanted = new Set();
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (entry.name === '.git') continue;
    wanted.add(entry.name);
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    const st = fs.statSync(src);
    if (st.isDirectory()) {
      if (fs.existsSync(dst) && !fs.statSync(dst).isDirectory()) fs.rmSync(dst, { force: true });
      syncTree(src, dst);
    } else {
      let cur = null;
      try { cur = fs.statSync(dst); } catch { /* absent */ }
      if (cur && cur.isDirectory()) { fs.rmSync(dst, { recursive: true, force: true }); cur = null; }
      if (!cur || cur.size !== st.size || cur.mtimeMs !== st.mtimeMs) {
        fs.copyFileSync(src, dst);
        fs.utimesSync(dst, st.atime, st.mtime);
      }
    }
  }
  for (const entry of fs.readdirSync(to)) {
    if (!wanted.has(entry)) fs.rmSync(path.join(to, entry), { recursive: true, force: true });
  }
}

function mirrorDirs(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (entry.isDirectory()) mirrorDirs(path.join(from, entry.name), path.join(to, entry.name));
  }
}

function safeRel(p) {
  const n = path.normalize(p);
  if (path.isAbsolute(n) || n === '..' || n.startsWith('..' + path.sep)) {
    throw new Error(`path escapes the project folder: ${p}`);
  }
  return n;
}

// PATH for latexmk: works when the app is launched from Finder (minimal inherited PATH).
export function buildPath(inherited = process.env.PATH) {
  return [
    path.join(os.homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', inherited, TEXBIN,
  ].filter(Boolean).join(path.delimiter);
}

export class Compiler {
  constructor(folder) {
    this.folder = fs.realpathSync(folder);
    this.build = cacheDir('latex-build', this.folder);
    this.running = null;
    this.seq = 0;
  }

  get buildSrc() { return path.join(this.build, 'src'); }
  get buildOut() { return path.join(this.build, 'out'); }

  cancel() {
    const r = this.running;
    if (!r || r.cancelled) return;
    r.cancelled = true;
    try { process.kill(-r.proc.pid, 'SIGKILL'); } catch { /* already gone */ }
  }

  // Everything up to spawn is synchronous, so a second compile() always sees the first.
  compile({ main, engine, buffers = {} }) {
    const flag = ENGINE_FLAGS[engine];
    if (!flag) return Promise.reject(new Error(`unknown LaTeX engine: ${engine}`));
    const prev = this.running;
    if (prev) this.cancel();
    const started = Date.now();
    const mainRel = safeRel(main);

    const launch = () => {
      syncTree(this.folder, this.buildSrc);
      for (const [rel, text] of Object.entries(buffers)) {
        const dst = path.join(this.buildSrc, safeRel(rel));
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.writeFileSync(dst, text);
      }
      mirrorDirs(this.buildSrc, this.buildOut);
      // pdflatex -interaction=nonstopmode rewrites the PDF even when the run fails; keep the
      // last good PDF and synctex so a failed or cancelled compile leaves them as they were.
      const base = path.basename(mainRel).replace(/\.[^.]*$/, '');
      const pdf = path.join(this.buildOut, base + '.pdf');
      const stx = path.join(this.buildOut, base + '.synctex.gz');
      const readOrNull = (f) => { try { return fs.readFileSync(f); } catch { return null; } };
      const prevPdf = readOrNull(pdf);
      const prevStx = readOrNull(stx);
      const proc = spawn('latexmk', [
        flag, '-synctex=1', '-interaction=nonstopmode', '-file-line-error',
        `-outdir=${this.buildOut}`, mainRel,
      ], {
        cwd: this.buildSrc,
        detached: true,
        env: { ...process.env, PATH: buildPath() },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const run = { proc, cancelled: false };
      this.running = run;
      let log = '';
      proc.stdout.on('data', (d) => { log += d; });
      proc.stderr.on('data', (d) => { log += d; });
      run.done = new Promise((resolve) => {
        let settled = false;
        const finish = (code, spawnError) => {
          if (settled) return;
          settled = true;
          if (this.running === run) this.running = null;
          if (spawnError) log += `\nFailed to start latexmk: ${spawnError.message}\n`;
          const ok = !run.cancelled && code === 0;
          if (!ok) {
            for (const [f, bytes] of [[pdf, prevPdf], [stx, prevStx]]) {
              if (bytes) fs.writeFileSync(f, bytes); else fs.rmSync(f, { force: true });
            }
          }
          resolve({
            ok,
            cancelled: run.cancelled,
            pdfPath: fs.existsSync(pdf) ? pdf : null,
            synctexPath: fs.existsSync(stx) ? stx : null,
            problems: run.cancelled ? [] : this._problems(log, base, started),
            log,
            ms: Date.now() - started,
          });
        };
        proc.on('error', (e) => finish(null, e));
        proc.on('close', (code) => finish(code));
      });
      return run.done;
    };

    const mySeq = ++this.seq;
    if (!prev) return launch();
    return prev.done.then(() => {
      if (this.seq !== mySeq) {
        return { ok: false, cancelled: true, pdfPath: null, synctexPath: null, problems: [], log: '', ms: Date.now() - started };
      }
      return launch();
    });
  }

  // Only the final pass: the last <base>.log, biber's .blg, and latexmk's own error lines.
  _problems(log, base, started) {
    const read = (f) => {
      try {
        if (fs.statSync(f).mtimeMs < started - 1000) return '';
        return fs.readFileSync(f, 'utf8');
      } catch { return ''; }
    };
    const out = parseLog(read(path.join(this.buildOut, base + '.log')), this.buildSrc);
    out.push(...parseLog(read(path.join(this.buildOut, base + '.blg')), this.buildSrc)
      .filter((p) => !p.file));
    for (const line of log.split(/\r?\n/)) {
      if (/^Latexmk: (Error|Could not|Failed)/.test(line)) {
        out.push({ severity: 'error', file: '', line: null, message: line });
      }
    }
    return out;
  }
}
