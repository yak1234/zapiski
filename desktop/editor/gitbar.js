// Git bar of the editor window: branch, ↑ahead ↓behind, Pull and Push for the folder's git remote.
// Pure state first (dialog state, focus throttle, bar text; tested without a DOM), then the DOM controller.

const FETCH_EVERY_MS = 60_000;

// Pull/Push dialog state. Tracked changes are always committed; untracked files start UNTICKED and only the
// ticked ones are included.
export function createDialogState({ kind, status, defaultMessage }) {
  const untracked = status.untracked.map((path) => ({ path, ticked: false }));
  return {
    kind,
    message: defaultMessage,
    tracked: [...status.changed],
    untracked,
    toggle(path) {
      const u = untracked.find((x) => x.path === path);
      if (!u) throw new Error(`${path} is not an untracked file`);
      u.ticked = !u.ticked;
    },
    include: () => untracked.filter((u) => u.ticked).map((u) => u.path),
  };
}

// Window focus → a fetch at most once a minute, never two at once. `run` may be async; the clock starts when a
// run starts, so a failing fetch is not retried on every focus.
export function createFocusThrottle({ run, now = Date.now, everyMs = FETCH_EVERY_MS }) {
  let last = -Infinity;
  let running = false;
  return {
    focus() {
      if (running || now() - last < everyMs) return false;
      last = now();
      running = true;
      let p;
      try { p = Promise.resolve(run()); } catch (e) { p = Promise.reject(e); }
      p.catch(() => {}).finally(() => { running = false; });
      return true;
    },
  };
}

export function barText(s) {
  let t = s.branch ?? 'detached HEAD';
  if (s.ahead) t += ` ↑${s.ahead}`;
  if (s.behind) t += ` ↓${s.behind}`;
  return t;
}

const MID_OPERATION = /(rebase|merge) is in progress|Unmerged paths/i;
const AGENT_BUSY = 'The agent is working on a turn in this folder: Pull and Push wait until it ends (Undo turn would revert what git changes).';
const AGENT_RECHECK_MS = 1000;

// deps: {container, api (window.zapiskiEditor), dirtyPaths(), saveAll(), openFile(p), notice(), showError(), status(), afterGit()}
// api.agentBusy() tells whether an agent turn holds the folder; checkAgent() asks again (on every agent event, and
// every second while busy, since a turn ends with the chat save after its last event).
export function createGitBar(deps) {
  const { container, api } = deps;
  const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids); return n; };
  let st = null;
  let fetchError = null;
  let busy = false;
  let agentBusy = false;
  let agentTimer = null;

  const label = el('span', { className: 'git-branch mono' });
  const PULL_TITLE = 'Commit tracked changes, then pull --rebase';
  const PUSH_TITLE = 'Commit tracked changes, then push';
  const pull = el('button', { type: 'button', className: 'btn small git-pull', textContent: 'Pull', title: PULL_TITLE });
  const push = el('button', { type: 'button', className: 'btn small git-push', textContent: 'Push', title: PUSH_TITLE });
  const warn = el('button', { type: 'button', className: 'git-warn', textContent: 'fetch failed', hidden: true, title: 'Show the git output' });
  container.replaceChildren(label, pull, push, warn);
  container.hidden = true;
  pull.onclick = () => run('pull');
  push.onclick = () => run('push');
  warn.onclick = () => deps.notice({ title: 'git fetch failed', body: fetchError ?? '', kind: 'bad' });

  function render() {
    const show = !!(st && st.isRepo && st.hasRemote);
    container.hidden = !show;
    if (!show) return;
    label.textContent = barText(st);
    warn.hidden = !fetchError;
    pull.disabled = push.disabled = busy || agentBusy;
    pull.title = agentBusy ? AGENT_BUSY : PULL_TITLE;
    push.title = agentBusy ? AGENT_BUSY : PUSH_TITLE;
  }

  async function checkAgent() {
    clearTimeout(agentTimer);
    agentTimer = null;
    try { agentBusy = !!(await api.agentBusy()); } catch (e) { deps.showError('Could not ask whether the agent is working', e); return agentBusy; }
    render();
    if (agentBusy) agentTimer = setTimeout(checkAgent, AGENT_RECHECK_MS);
    return agentBusy;
  }

  async function refresh() {
    try { st = await api.gitStatus(); } catch (e) { deps.showError('Could not read the git status', e); return null; }
    render();
    return st;
  }

  async function fetchAndRefresh() {
    try { await api.gitFetch(); fetchError = null; } catch (e) { fetchError = String((e && e.message) || e); }
    await refresh();
  }
  const throttle = createFocusThrottle({ run: fetchAndRefresh });

  // Unsaved tabs go to disk first, never silently skipped.
  function confirmSave(paths) {
    return new Promise((resolve) => {
      const done = (v) => { ov.remove(); resolve(v); };
      const ov = overlay('Unsaved changes', [
        el('p', { textContent: 'These files have unsaved changes. They must be saved before git can include them:' }),
        el('pre', { className: 'git-list', textContent: paths.join('\n') }),
      ], [
        el('button', { type: 'button', className: 'btn small', textContent: 'Cancel', onclick: () => done(false) }),
        el('button', { type: 'button', className: 'btn small dark git-save-all', textContent: 'Save all and continue', onclick: () => done(true) }),
      ]);
    });
  }

  function overlay(title, body, buttons) {
    const box = el('div', { className: 'git-dialog', role: 'dialog' }, el('h3', { textContent: title }), ...body, el('div', { className: 'git-actions' }, ...buttons));
    const ov = el('div', { className: 'git-overlay' }, box);
    document.body.append(ov);
    return ov;
  }

  async function run(kind) {
    if (busy) return;
    busy = true; render();
    try {
      if (await checkAgent()) { deps.notice({ title: `Not ${kind === 'pull' ? 'pulled' : 'pushed'}`, body: AGENT_BUSY, kind: 'warn' }); return; }
      const dirty = deps.dirtyPaths();
      if (dirty.length) {
        if (!(await confirmSave(dirty))) return;
        await deps.saveAll();
        const left = deps.dirtyPaths();
        if (left.length) { deps.notice({ title: `Not ${kind === 'pull' ? 'pulled' : 'pushed'}: some files could not be saved`, body: left.join('\n'), kind: 'bad' }); return; }
      }
      const s = await refresh();
      if (!s) return;
      if (s.conflicted.length) { await showConflict(s.conflicted, 'A pull is waiting for conflicts to be resolved.'); return; }
      const message = await api.defaultCommitMessage();
      await commitDialog(kind, createDialogState({ kind, status: s, defaultMessage: message }));
    } catch (e) {
      deps.showError(`${kind === 'pull' ? 'Pull' : 'Push'} failed`, e);
    } finally {
      busy = false; render();
    }
  }

  function commitDialog(kind, d) {
    return new Promise((resolve) => {
      const input = el('input', { type: 'text', className: 'git-message', value: d.message });
      input.oninput = () => { d.message = input.value; };
      const trackedList = el('pre', { className: 'git-list git-tracked', textContent: d.tracked.length ? d.tracked.join('\n') : 'No tracked changes.' });
      const untracked = el('div', { className: 'git-untracked' });
      for (const u of d.untracked) {
        const cb = el('input', { type: 'checkbox', checked: u.ticked });
        cb.dataset.path = u.path;
        cb.onchange = () => d.toggle(u.path);
        untracked.append(el('label', { className: 'git-untracked-row' }, cb, el('span', { className: 'mono', textContent: u.path })));
      }
      const word = kind === 'pull' ? 'Pull' : 'Push';
      const go = el('button', { type: 'button', className: 'btn small dark git-go', textContent: word });
      const cancel = el('button', { type: 'button', className: 'btn small', textContent: 'Cancel' });
      const body = [
        el('label', { className: 'git-field', textContent: 'Commit message' }, input),
        el('div', { className: 'git-sub', textContent: 'Changes (changes to tracked files are committed; a file staged as new and not changed since stays staged, uncommitted):' }), trackedList,
      ];
      if (d.untracked.length) body.push(el('div', { className: 'git-sub', textContent: 'New files (not included unless ticked):' }), untracked);
      body.push(el('div', { className: 'git-sub', textContent: st.branch ? `Branch ${st.branch}` : 'Detached HEAD' }));
      const ov = overlay(`${word} ${kind === 'pull' ? 'from' : 'to'} the remote`, body, [cancel, go]);
      cancel.onclick = () => { ov.remove(); resolve(); };
      go.onclick = async () => {
        go.disabled = cancel.disabled = true;
        go.textContent = `${word}ing…`;
        const opts = { message: d.message, include: d.include() };
        try {
          const r = kind === 'pull' ? await api.commitAndPull(opts) : await api.commitAndPush(opts);
          ov.remove();
          await finish(kind, r);
        } catch (e) {
          ov.remove();
          deps.showError(`${word} failed`, e);
        }
        resolve();
      };
    });
  }

  async function finish(kind, r) {
    await refresh();
    await deps.afterGit();
    if (r.ok) { deps.status(kind === 'pull' ? 'Pulled' : 'Pushed'); if (r.output.trim()) console.log(r.output); return; }
    const conflicted = kind === 'pull' && r.conflicted?.length ? r.conflicted : (st?.conflicted ?? []);
    if (kind === 'pull' && (conflicted.length || MID_OPERATION.test(r.output))) { await showConflict(conflicted, r.output); return; }
    deps.notice({ title: `${kind === 'pull' ? 'Pull' : 'Push'} failed`, body: r.output, kind: 'bad' });
  }

  // Conflicted files open in tabs (markers visible); Abort pull gives the folder back as it was.
  async function showConflict(files, output) {
    for (const p of files) { try { await deps.openFile(p); } catch (e) { deps.showError(`Could not open ${p}`, e); } }
    deps.notice({
      title: files.length ? `Pull stopped on conflicts in ${files.length} file${files.length === 1 ? '' : 's'}` : 'A pull is in progress',
      body: `${files.join('\n')}${files.length ? '\n\n' : ''}${output}`,
      kind: 'bad',
      actions: [{
        label: 'Abort pull',
        run: async () => { await api.abortPull(); await refresh(); await deps.afterGit(); deps.status('Pull aborted'); },
      }],
    });
  }

  return { refresh, focus: () => throttle.focus(), render, checkAgent, get state() { return st; }, get agentBusy() { return agentBusy; } };
}
