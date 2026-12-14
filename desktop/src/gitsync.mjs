// Git sync for the opened folder (Pull / Push). Runs git with the user's normal
// configuration against the folder's own repository. Git output is returned
// verbatim; nothing is auto-resolved.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_COMMIT_MESSAGE = 'Edits from Zapiski';
const MAX_BUFFER = 1024 * 1024 * 1024;

// Never open an editor; never prompt for credentials (fail with a message instead).
const ENV = { ...process.env, GIT_EDITOR: 'true', GIT_TERMINAL_PROMPT: '0' };
// ssh must fail with a message rather than wait for a password prompt (no TTY).
if (!process.env.GIT_SSH_COMMAND) ENV.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes';

function run(folder, args) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd: folder, env: ENV, maxBuffer: MAX_BUFFER, encoding: 'utf8' }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : -1) : 0;
      const spawnError = err && typeof err.code !== 'number' ? `${err.message}\n` : '';
      resolve({ code, stdout, stderr, output: `${stdout}${stderr}${spawnError}` });
    });
  });
}

const lines = (s) => s.split('\n').filter(Boolean);

function realOrResolved(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

// Every include path must resolve inside the folder.
function checkedInclude(folder, include = []) {
  const root = fs.realpathSync(folder);
  return include.map((p) => {
    const abs = path.resolve(root, p);
    // resolve symlinks of the deepest existing ancestor
    let probe = abs; const tail = [];
    while (!fs.existsSync(probe) && path.dirname(probe) !== probe) { tail.unshift(path.basename(probe)); probe = path.dirname(probe); }
    const real = path.join(realOrResolved(probe), ...tail);
    const rel = path.relative(root, real);
    if (rel === '' || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
      throw new Error(`include path is outside the folder: ${p}`);
    }
    return rel;
  });
}

async function conflictedPaths(folder) {
  const r = await run(folder, ['diff', '--name-only', '--diff-filter=U', '-z']);
  return r.stdout.split('\0').filter(Boolean);
}

export async function status(folder) {
  const out = { isRepo: false, hasRemote: false, branch: null, ahead: 0, behind: 0, changed: [], untracked: [], conflicted: [] };
  const inside = await run(folder, ['rev-parse', '--is-inside-work-tree']);
  if (inside.code !== 0 || inside.stdout.trim() !== 'true') return out;
  out.isRepo = true;
  out.hasRemote = lines((await run(folder, ['remote'])).stdout).length > 0;
  const br = await run(folder, ['symbolic-ref', '--short', '-q', 'HEAD']);
  out.branch = br.code === 0 ? br.stdout.trim() : null;
  const cnt = await run(folder, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}']);
  if (cnt.code === 0) {
    const [ahead, behind] = cnt.stdout.trim().split(/\s+/).map(Number);
    out.ahead = ahead; out.behind = behind;
  }
  const st = await run(folder, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const parts = st.stdout.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (e.length < 4) continue;
    const xy = e.slice(0, 2); const p = e.slice(3);
    if (xy[0] === 'R' || xy[0] === 'C') i++; // next entry is the rename source
    if (xy === '??') out.untracked.push(p);
    else if (xy === '!!') continue;
    else if (xy === 'DD' || xy === 'AA' || xy.includes('U')) out.conflicted.push(p);
    else out.changed.push(p);
  }
  return out;
}

export async function fetch(folder) {
  const r = await run(folder, ['fetch']);
  if (r.code !== 0) throw new Error(r.output);
}

// True when a rebase/merge is in progress or unmerged paths exist.
async function unfinishedState(folder) {
  const unmerged = await conflictedPaths(folder);
  if (unmerged.length) return `Unmerged paths exist, resolve or abort first: ${unmerged.join(', ')}\n`;
  for (const name of ['rebase-merge', 'rebase-apply', 'MERGE_HEAD']) {
    const r = await run(folder, ['rev-parse', '--git-path', name]);
    const p = path.resolve(folder, r.stdout.trim());
    if (r.code === 0 && fs.existsSync(p)) return `A ${name === 'MERGE_HEAD' ? 'merge' : 'rebase'} is in progress, resolve or abort it first.\n`;
  }
  return null;
}

// Commit tracked changes (worktree vs index) plus include, by explicit pathspec.
// Anything else the user staged stays staged and uncommitted.
async function stageAndCommit(folder, { message, include }) {
  const rels = checkedInclude(folder, include);
  const busy = await unfinishedState(folder);
  if (busy) return { ok: false, output: busy };
  // All paths are relative to the folder (cwd). Tracked changes = worktree vs index
  // (ls-files -m -d) plus index vs HEAD for modified/deleted/type-changed entries
  // (staged edits, staged `git rm`). Newly staged files (A) are not tracked changes.
  const nz = (r) => r.stdout.split('\0').filter(Boolean);
  const tracked = nz(await run(folder, ['ls-files', '-m', '-d', '-z', '--', '.']));
  const hasHead = (await run(folder, ['rev-parse', '--verify', '-q', 'HEAD'])).code === 0;
  const staged0 = hasHead
    ? nz(await run(folder, ['diff', '--name-only', '-z', '--no-renames', '--relative', '--diff-filter=MDT', 'HEAD', '--', '.']))
    : [];
  const paths = [...new Set([...tracked, ...staged0, ...rels])];
  let output = '';
  if (!paths.length) return { ok: true, output };
  // `git add` rejects a path that is gone from both worktree and index (staged `git rm`);
  // commit with a pathspec still records that deletion.
  const inIndex = new Set(nz(await run(folder, ['ls-files', '-z', '--', '.'])));
  const addable = paths.filter((p) => inIndex.has(p) || fs.existsSync(path.join(folder, p)));
  if (addable.length) {
    const add = await run(folder, ['--literal-pathspecs', 'add', '--', ...addable]);
    output += add.output;
    if (add.code !== 0) return { ok: false, output };
  }
  const staged = await run(folder, ['--literal-pathspecs', 'diff', '--cached', '--quiet', '--', ...paths]);
  if (staged.code === 1) {
    const c = await run(folder, ['--literal-pathspecs', 'commit', '-m', message || DEFAULT_COMMIT_MESSAGE, '--', ...paths]);
    output += c.output;
    if (c.code !== 0) return { ok: false, output };
  } else if (staged.code !== 0) {
    return { ok: false, output: output + staged.output };
  }
  return { ok: true, output };
}

export async function commitAndPull(folder, { message, include = [] } = {}) {
  const c = await stageAndCommit(folder, { message, include });
  if (!c.ok) return { ok: false, conflicted: [], output: c.output };
  const p = await run(folder, ['pull', '--rebase']);
  const output = c.output + p.output;
  if (p.code === 0) return { ok: true, conflicted: [], output };
  return { ok: false, conflicted: await conflictedPaths(folder), output };
}

export async function abortPull(folder) {
  const r = await run(folder, ['rebase', '--abort']);
  if (r.code !== 0) throw new Error(r.output);
}

export async function commitAndPush(folder, { message, include = [] } = {}) {
  const c = await stageAndCommit(folder, { message, include });
  if (!c.ok) return { ok: false, output: c.output };
  const p = await run(folder, ['push']);
  return { ok: p.code === 0, output: c.output + p.output };
}
