// Live compile for the editor window, without DOM: compile on save and after an idle pause, show only the newest
// result, keep the last good PDF when a compile fails. Also the pure choice of main file and engine.
import { parseMagic } from '../src/latex/magic.mjs';

export const IDLE_MS = 1500;
export const DEFAULT_ENGINE = 'pdflatex';

const msg = (e) => String((e && e.message) || e);

/**
 * createCompileLoop({compile, buffers, idleMs = 1500, onChange}) → loop.
 * compile(buffers) → Promise<CompileResult>; buffers() → the dirty buffers at the moment the compile starts.
 * Main kills a running compile when a new one starts, so a new trigger is sent at once; results of older
 * triggers (cancelled or late) are dropped. onChange(result|null) runs on every state change.
 * loop.state: 'idle' | 'compiling' | 'ok' | 'failed'; loop.last: newest result; loop.lastGood: newest ok result.
 */
export function createCompileLoop({ compile, buffers, idleMs = IDLE_MS, onChange = () => {} }) {
  let timer = null;
  let seq = 0;
  let pending = 0; // own compiles sent and not yet answered, newest only
  let disposed = false;

  const loop = {
    idleMs,
    state: 'idle',
    last: null,
    lastGood: null,

    // Text changed: compile once typing pauses for idleMs.
    edited() {
      if (disposed) return;
      clearTimeout(timer);
      timer = setTimeout(() => { timer = null; loop.run(); }, idleMs);
    },

    // A file was saved: compile now.
    saved() {
      clearTimeout(timer);
      timer = null;
      return loop.run();
    },

    async run() {
      if (disposed) return null;
      const mine = ++seq;
      pending = mine;
      loop.state = 'compiling';
      onChange(null);
      let r;
      try {
        r = await compile(buffers());
      } catch (e) {
        r = { ok: false, cancelled: false, error: msg(e), problems: [], log: '', pdfPath: null, pdf: null };
      }
      if (mine !== seq || disposed) return null; // a newer compile was started: its result is the one shown
      pending = 0;
      if (r.cancelled) return null; // killed by a compile the agent started; that result arrives via external()
      apply(r);
      return r;
    },

    // A result the editor did not ask for (the agent compiled). Shown unless the editor's own newer compile runs.
    external(r) {
      if (disposed || !r || r.cancelled || pending) return;
      apply(r);
    },

    dispose() {
      disposed = true;
      clearTimeout(timer);
      timer = null;
      seq++;
    },
  };

  function apply(r) {
    loop.last = r;
    if (r.ok) { loop.lastGood = r; loop.state = 'ok'; } else loop.state = 'failed';
    onChange(r);
  }

  return loop;
}

// Folder-relative path of `rel` taken relative to the directory of `fromFile`; null when it leaves the folder.
export function resolveRelative(fromFile, rel) {
  const parts = fromFile.split('/').slice(0, -1);
  for (const seg of rel.replace(/\\/g, '/').split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') { if (!parts.length) return null; parts.pop(); } else parts.push(seg);
  }
  return parts.join('/') || null;
}

/**
 * chooseTarget({active: {path, text}|null, settings, candidates}) → {main, from} | {pick: [...]} | {error}.
 * `% !TEX root` in the open file wins, then the main file saved for the folder, then the only candidate
 * (root-level .tex files with \documentclass). Several candidates and no choice: the user picks.
 */
export function chooseTarget({ active, settings = {}, candidates = [] }) {
  if (active && active.text != null) {
    const root = parseMagic(active.text).root;
    if (root) {
      if (root.startsWith('/')) return { error: `% !TEX root = ${root} in ${active.path} is an absolute path; it must be relative to that file.` };
      const main = resolveRelative(active.path, root);
      if (!main) return { error: `% !TEX root = ${root} in ${active.path} points outside the folder.` };
      return { main, from: 'magic' };
    }
  }
  if (settings.mainFile) return { main: settings.mainFile, from: 'settings' };
  if (candidates.length === 1) return { main: candidates[0], from: 'only' };
  if (!candidates.length) {
    return { error: 'No main file: no .tex file at the top of the folder contains \\documentclass, and the open file has no % !TEX root line.' };
  }
  return { pick: [...candidates] };
}

// Engine: % !TEX program in the main file, then in the open file, then the folder setting, then pdflatex.
export function engineFor({ mainText = '', activeText = '', settings = {} }) {
  return parseMagic(mainText).program ?? parseMagic(activeText).program ?? settings.engine ?? DEFAULT_ENGINE;
}
