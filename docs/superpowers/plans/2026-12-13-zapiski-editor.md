# Zapiski Editor Window Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Cursor-like editor window inside Zapiski.app that opens any folder, edits LaTeX (live PDF), Markdown
and Word files, pushes to the folder's git remote, and has a Pi Durable agent in auto mode that can use Zapiski
search and the open folder.

**Architecture:** New ESM modules under `desktop/src/` run in Electron's main process: LaTeX compile/SyncTeX,
checkpoints (a private shadow git), git sync, the agent runtime and its tools. The renderer (`desktop/editor/`,
bundled with esbuild) holds the file tree, CodeMirror editors, pdf.js preview, ONLYOFFICE for `.docx`, and the
agent panel; it talks to main only through a preload IPC bridge. Zapiski's Python server gains chat storage and a
BibTeX route; the Python side stays the only writer of LanceDB.

**Tech Stack:** Electron 45.7 (Node 22 in Electron, Node 24.22 on the shell), plain ESM JavaScript with JSDoc
types, `node --test` for unit tests, esbuild, CodeMirror 6, pdfjs-dist, latexmk/biber/synctex (TeX Live),
`@earendil-works/pi-durable` 1.10.0 + `@earendil-works/pi-coding-agent` 1.10.0 + pi-ai OpenRouter provider,
`@retorquere/bibtex-parser`, ONLYOFFICE offline build (AGPL) with x2t WebAssembly, pandoc, Playwright
(`_electron`) for end-to-end tests. Python side: Starlette + LanceDB (existing).

**Spec:** `docs/superpowers/specs/2026-12-13-zapiski-latex-editor-design.md` — read it; it is the authority.

## Global Constraints

- Works on **any folder**. No file names, project names or paths from `corpus-presse-paper` in code or defaults.
- **Never truncate or shorten text** anywhere: file reads, tool results, search passages, chat history, logs
  shown to the user. Too big for the model → error naming sizes, or read by line range. (User rule.)
- **No silent fallbacks.** Compile, model, search, git, ONLYOFFICE failures are shown verbatim.
- Model default `deepseek/deepseek-v4.1-flash-1017` via OpenRouter, key `OPENROUTER_API_KEY` from the
  environment (Doppler). Missing key → error naming the variable. Never default to a Claude model.
- Agent in **auto mode**: edits apply directly; per-edit and per-turn Undo; blocked actions (git push, force/
  `reset --hard`, writes or deletes outside the opened folder, network other than OpenRouter and Zapiski) are
  judged by a DeepSeek check before each bash command or file write, unless the user asked for that action in
  the same turn.
- Citations: only keys present in the folder's `.bib` files. Quotes: verbatim in the cited Zapiski passage.
- Build outputs and caches outside the user's folder: `~/.cache/zapiski/latex-build/<hash>/`,
  `~/.cache/zapiski/latex-checkpoints/<hash>/`, `~/.cache/zapiski/agent/` (Pi Durable journal),
  `~/.cache/zapiski/recovery/`. `<hash>` = first 16 hex chars of sha256 of the folder's real path.
- Chats stored in LanceDB table `editor_chats` through `zapiski serve` routes only.
- Pinned versions recorded in `desktop/package-lock.json`; ONLYOFFICE version pinned in
  `desktop/vendor/onlyoffice/VERSION`.
- Packaging writes to `desktop/out.noindex/`, installs to `~/Applications/Zapiski.app` replacing the old copy,
  then `mdfind 'kMDItemFSName == "Zapiski*.app"c'` must list exactly one app.
- Missing packages: install (`npm install` in `desktop/`, `uv add` for Python) and name them in the report.
- Tests first. One commit per task (or per fix). Never push the Zapiski repo. Tests never touch the user's real
  folders: e2e uses a temporary copy.

## Review Focus

1. Agent edits a file whose editor tab has unsaved changes → the buffer is edited, the disk copy is not
   overwritten, nothing the user typed is lost. (Test in Task 12.)
2. CRLF line endings and non-ASCII text (Arabic, accented French) survive read → edit → save byte-for-byte except
   the edited span. (Tests in Tasks 8 and 12.)
3. A very large file (> model context) → `read` returns an error with sizes and the agent reads by line range;
   never a cut file. (Test in Task 8.)
4. A new compile starts while one is running → the old latexmk process is killed, only the newest result is
   shown, the last good PDF stays visible on failure. (Test in Task 2.)
5. A file changed on disk (another editor, a pull) while its tab is dirty → "changed on disk" bar with Reload /
   Keep mine; clean tabs reload silently. (Test in Task 12.)

---

### Task 1: Desktop module layout, test runner, bundler

**Files:**
- Modify: `desktop/package.json` (type stays CommonJS for `main.js`; new code is `.mjs`)
- Create: `desktop/src/paths.mjs`, `desktop/test/paths.test.mjs`, `desktop/build.mjs`
- Modify: `.gitignore` (add `desktop/out.noindex/`, `desktop/editor/dist/`)

**Interfaces:**
- Produces: `folderHash(folder: string): string` (16 hex, from `fs.realpathSync`), `cacheDir(kind:
  'latex-build'|'latex-checkpoints'|'agent'|'recovery', folder?: string): string` (creates it).
  `npm test` = `node --test test/`; `npm run build` = esbuild bundles `editor/main.js` → `editor/dist/editor.js`.

- [ ] Step 1: test `folderHash` is stable for a path and its symlink, 16 hex chars; `cacheDir('latex-build', f)`
  ends with `/.cache/zapiski/latex-build/<hash>` (use `ZAPISKI_CACHE_DIR` env override for tests).
- [ ] Step 2: run `cd desktop && npm test` → FAIL (module missing).
- [ ] Step 3: implement; add scripts `test`, `build`; `npm install --save-dev esbuild`.
- [ ] Step 4: `npm test` → PASS.
- [ ] Step 5: commit `desktop: ESM module layout, node --test runner, esbuild`.

### Task 2: LaTeX project detection and compile

**Files:**
- Create: `desktop/src/latex/project.mjs`, `desktop/src/latex/compile.mjs`, `desktop/src/latex/logparse.mjs`
- Test: `desktop/test/latex-project.test.mjs`, `desktop/test/latex-compile.test.mjs`,
  `desktop/test/fixtures/latex/` (tiny projects: one with `.bib` + biblatex/biber, one with an error)

**Interfaces:**
- Produces:
  - `parseMagic(text: string): {root?: string, program?: 'pdflatex'|'xelatex'|'lualatex'}` (`% !TEX root = …`,
    `% !TEX program = …`, case-insensitive, first 20 lines).
  - `findMainFiles(folder: string): string[]` — root-level `.tex` files containing `\documentclass`, relative paths.
  - `class Compiler { constructor(folder: string); compile({main, engine, buffers}: {main: string, engine:
    string, buffers: Record<string,string>}): Promise<CompileResult>; cancel(): void }`
  - `CompileResult = {ok: boolean, cancelled: boolean, pdfPath: string|null, synctexPath: string|null,
    problems: Problem[], log: string, ms: number}`;
    `Problem = {severity: 'error'|'warning', file: string, line: number|null, message: string}`.
  - `parseLog(log: string, folder: string): Problem[]`.
- Compile: copy the folder (skip `.git`) into `cacheDir('latex-build', folder)/src`, overlay `buffers` (unsaved
  text by relative path), run `latexmk -<engine-flag> -synctex=1 -interaction=nonstopmode -file-line-error
  -outdir=<build>/out <main>` with cwd `src` and PATH including `/Library/TeX/texbin`. Respect a `latexmkrc` in
  the folder. A new `compile()` kills the running process group and resolves the old call with `cancelled:true`.
  `ok:false` keeps the previous `pdfPath` untouched on disk (output dir is not cleaned on failure).
- Log parser: use an existing MIT-licensed LaTeX log parser if one is on npm and works (record which); otherwise
  port a known one with its licence header. Problems' `file` paths are relative to the user's folder.

- [ ] Step 1: tests — `parseMagic` cases; `findMainFiles` returns only files with `\documentclass`; compile of the
  biber fixture → `ok`, PDF exists, `.synctex.gz` exists, no files written into the fixture folder; compile of the
  error fixture → `ok:false`, a Problem with `file` = `main.tex`, the right line, severity error; two back-to-back
  compiles → first `cancelled:true`, second `ok`; an unsaved buffer overrides the file on disk (text appears in
  the PDF text via `pdftotext` if available, else in the `.aux`/log).
- [ ] Step 2: run → FAIL.
- [ ] Step 3: implement.
- [ ] Step 4: `npm test` → PASS.
- [ ] Step 5: commit `editor: LaTeX main-file detection, magic comments, latexmk compile with cancel`.

### Task 3: SyncTeX and BibTeX keys

**Files:**
- Create: `desktop/src/latex/synctex.mjs`, `desktop/src/bib.mjs`
- Test: `desktop/test/synctex.test.mjs`, `desktop/test/bib.test.mjs`

**Interfaces:**
- Consumes: `Compiler` (Task 2).
- Produces:
  - `forward({pdfPath, buildSrc, file, line}): Promise<{page: number, x: number, y: number, w: number, h:
    number}|null>` (wraps `synctex view -i line:0:file -o pdf`).
  - `inverse({pdfPath, page, x, y}): Promise<{file: string, line: number}|null>` (`synctex edit`), `file`
    mapped back from the build copy to the user's folder (relative path).
  - `bibKeys(folder: string): Promise<{key: string, title: string, year: string, file: string}[]>` from all
    `.bib` files under the folder (skip `.git`, `node_modules`), using `@retorquere/bibtex-parser`.
- [ ] Step 1: tests — forward then inverse on the compiled fixture returns the same file and a line within ±1;
  `bibKeys` on a fixture with two `.bib` files returns all keys with titles; a malformed entry is reported as an
  error naming file and line (not skipped silently).
- [ ] Step 2: FAIL. Step 3: implement (`npm install @retorquere/bibtex-parser`). Step 4: PASS.
- [ ] Step 5: commit `editor: SyncTeX forward/inverse and .bib key listing`.

### Task 4: Checkpoints and Undo (shadow git)

**Files:**
- Create: `desktop/src/checkpoints.mjs`
- Test: `desktop/test/checkpoints.test.mjs`

**Interfaces:**
- Produces: `class Checkpoints { constructor(folder: string); snapshot(label: string): Promise<string /*id*/>;
  diff(fromId: string, toId: string): Promise<{path: string, added: number, removed: number, patch: string}[]>;
  undo(beforeId: string, afterId: string, paths?: string[]): Promise<{ok: boolean, conflicts: string[],
  undoId: string}> }`.
- Shadow repo: `git --git-dir=<cacheDir('latex-checkpoints', folder)> --work-tree=<folder>`; honours the folder's
  `.gitignore`; never touches the folder's own `.git`. `snapshot` = add -A + commit (allow empty) → commit id.
- `undo`: for each path changed between `beforeId` and `afterId`, 3-way merge with `git merge-file` (current file
  as ours, `afterId` version as base, `beforeId` version as theirs). Overlap with later user edits → that path is
  left unchanged and listed in `conflicts`. Files created in the turn and unchanged since are deleted; files
  deleted in the turn are restored. Undo itself takes a snapshot first and returns its id as `undoId`, so it can
  be undone.
- [ ] Step 1: tests — edit then undo restores bytes exactly (including CRLF and Arabic text); user edit on other
  lines after the turn survives undo; user edit on the same lines → `ok:false`, file unchanged, path in
  `conflicts`; undo of the undo re-applies the edit; folder's own `.git` HEAD unchanged after everything.
- [ ] Step 2: FAIL. Step 3: implement. Step 4: PASS.
- [ ] Step 5: commit `editor: per-turn checkpoints in a shadow git with 3-way undo`.

### Task 5: Git sync for the folder (Pull / Push)

**Files:**
- Create: `desktop/src/gitsync.mjs`
- Test: `desktop/test/gitsync.test.mjs` (temp repo + local bare remote)

**Interfaces:**
- Produces:
  - `status(folder): Promise<{isRepo: boolean, hasRemote: boolean, branch: string|null, ahead: number, behind:
    number, changed: string[] /*tracked*/, untracked: string[], conflicted: string[]}>`
  - `fetch(folder): Promise<void>`
  - `commitAndPull(folder, {message, include}: {message: string, include: string[] /*untracked to add*/}):
    Promise<{ok: boolean, conflicted: string[], output: string}>` — commits tracked changes (`git add -u`) plus
    `include`, then `git pull --rebase`. On conflict: stops, returns the conflicted paths.
  - `abortPull(folder): Promise<void>` (`git rebase --abort`).
  - `commitAndPush(folder, {message, include}): Promise<{ok: boolean, output: string}>`.
  - Default message constant `DEFAULT_COMMIT_MESSAGE = "Edits from Zapiski"`.
- Errors from git are returned verbatim in `output`; nothing is auto-resolved.
- [ ] Step 1: tests — status counts ahead/behind; untracked file not committed unless in `include`; pull with a
  conflicting remote change → `ok:false`, `conflicted` lists the file, `abortPull` restores the pre-pull state;
  push to the bare remote → remote has the commit; folder without remote → `hasRemote:false`.
- [ ] Step 2: FAIL. Step 3: implement. Step 4: PASS.
- [ ] Step 5: commit `editor: git status, commit & pull --rebase, push, abort`.

### Task 6: Zapiski server — chat storage and BibTeX for a document

**Files:**
- Modify: `src/zapiski/server.py` (routes), `src/zapiski/store.py` (table `editor_chats`)
- Create: `src/zapiski/bibtex.py`
- Test: `tests/test_editor_routes.py`

**Interfaces:**
- Produces HTTP routes on `zapiski serve`:
  - `GET /api/editor/chats?folder=<abs path>` → `[{chat_id, title, updated}]` newest first.
  - `GET /api/editor/chats/{chat_id}` → `{chat_id, folder, title, messages: [...], updated}` (messages are
    stored as JSON text, whole).
  - `PUT /api/editor/chats/{chat_id}` body `{folder, title, messages}` → upsert.
  - `DELETE /api/editor/chats/{chat_id}`.
  - `GET /api/bibtex?docid=<#xxxxxx or path>` → `{key, bibtex}` built from the document's resolved metadata
    (title, creators, year, container, DOI, url); `key` is the doc's citekey if it has one, else
    `<firstauthor-lowercase><year><firstword-of-title>`; error 404 if unknown, 422 if the doc has no metadata.
- Table `editor_chats`: `chat_id` (str), `folder` (str), `title` (str), `messages_json` (str), `updated` (float);
  writes under `store.writing()`.
- [ ] Step 1: pytest — put/get round-trip keeps a 200 000-character message whole; list filters by folder and
  sorts newest first; delete; bibtex for a fixture doc with metadata has `title`, `author`, `year`, `doi`; unknown
  docid → 404.
- [ ] Step 2: `uv run pytest tests/test_editor_routes.py` → FAIL. Step 3: implement. Step 4: full `uv run pytest`
  → all pass.
- [ ] Step 5: commit `server: editor chat storage and BibTeX for a document`.

### Task 7: Auto-mode guard

**Files:**
- Create: `desktop/src/agent/guard.mjs`
- Test: `desktop/test/guard.test.mjs`

**Interfaces:**
- Produces: `createGuard({folder, judge}: {folder: string, judge: (prompt: string) => Promise<string>}):
  {check(action: {tool: 'bash'|'write'|'edit'|'delete', args: object, userMessage: string}): Promise<{allow:
  boolean, reason: string}>}`.
  - Path rules first (no model call): write/edit/delete whose resolved real path is outside `folder` → blocked
    unless `userMessage` names that path.
  - Every `bash` command, and path-rule-passing writes, go to `judge` with a fixed prompt listing the block list
    (git push; force operations / `reset --hard` / `clean -f`; deleting or writing outside the folder; network
    access other than openrouter.ai and 127.0.0.1) and the user's message; the judge must answer JSON
    `{"allow": bool, "reason": str}`. Unparseable answer → blocked with reason "guard answer unreadable" (shown
    to the user; not a silent allow).
  - `judge` in production = one DeepSeek call via pi-ai OpenRouter (Task 10 wires it).
- [ ] Step 1: tests with a fake `judge` — outside-folder write blocked without a model call; `git push` allowed only
  when the fake judge sees "push" in the user's message; malformed judge output → blocked with that reason;
  `latexmk main.tex` allowed.
- [ ] Step 2: FAIL. Step 3: implement. Step 4: PASS.
- [ ] Step 5: commit `agent: auto-mode guard (path rules + DeepSeek judge)`.

### Task 8: Folder tools (read, write, edit, bash) and selection lock

**Files:**
- Create: `desktop/src/agent/tools-folder.mjs`, `desktop/src/agent/edit-lock.mjs`
- Test: `desktop/test/tools-folder.test.mjs`, `desktop/test/edit-lock.test.mjs`

**Interfaces:**
- Consumes: guard (Task 7).
- Produces: `folderTools({folder, guard, buffers, onEdit, getLock, contextChars}): Tool[]` with tools:
  - `read(path, fromLine?, toLine?)` — whole file or range, never cut; if the result exceeds `contextChars` →
    error text with the file's character and line counts telling the agent to read by line range.
  - `write(path, content)`, `edit(path, oldText, newText)` — `oldText` must occur exactly once (else error with
    the count); line endings preserved (CRLF files edited in CRLF); if the path has an open dirty buffer
    (`buffers.get(path)`), the edit applies to the buffer and `onEdit` reports `{path, target: 'buffer'}`,
    otherwise to disk with `target: 'disk'`.
  - `bash(command, timeoutMs?)` — cwd = folder; output returned whole; default timeout 120 s, shown if hit.
  - `grep(pattern, glob?)`, `ls(path?)`.
  - Every write/edit/bash passes `guard.check` first; a block returns the reason as the tool result.
  - Use pi-coding-agent's tool implementations if they can be imported as a library and meet the above
    (no truncation); otherwise implement. Record which in the commit message.
- `edit-lock.mjs`: `lockFromContext(ctx)`, `checkEdit(lock, path, oldText): string|null`,
  `advanceLock(lock, oldText, newText)` — same behaviour as ayakaleaf-pi `services/pi-agent/pi/edit-lock.js`
  (selection lock: edits only inside the selection, no new files during a locked turn).
- [ ] Step 1: tests — read of a 3 MB file with `contextChars` 100 000 → error containing both sizes, range read
  works; edit with two matches → error "occurs 2 times"; CRLF file edit keeps CRLF; Arabic text round-trip; dirty
  buffer edited instead of disk; locked turn refuses edit outside selection and refuses `write` of a new file.
- [ ] Step 2: FAIL. Step 3: implement (`npm install @earendil-works/pi-coding-agent@1.10.0` if used). Step 4: PASS.
- [ ] Step 5: commit `agent: folder tools without truncation, buffer-aware edit, selection lock`.

### Task 9: Zapiski, citation and editor tools

**Files:**
- Create: `desktop/src/agent/tools-zapiski.mjs`, `desktop/src/agent/tools-editor.mjs`, `desktop/src/quotes.mjs`
- Test: `desktop/test/tools-zapiski.test.mjs`, `desktop/test/quotes.test.mjs`

**Interfaces:**
- Consumes: `bibKeys` (Task 3), `Compiler` (Task 2), server routes (Task 6), existing `/api/search`,
  `/api/document`, `/api/documents`, `/api/collections`.
- Produces:
  - `zapiskiTools({baseUrl}): Tool[]` — `search(query, collections?, mode: 'search'|'query', limit?)`,
    `get(ref, fromLine?, lines?)`, `multi_get(refs)`, `list_documents(collection)`, `list_collections()`,
    `bibtex_for(ref)`. Results whole.
  - `editorTools({folder, compiler, ui}): Tool[]` — `compile()` → status + problems; `open_file(path, line)` →
    asks the UI to show it; `bib_keys()`; `insert_quote(path, afterText, quoteText, ref, fromLine, toLine,
    citeKey)` — inserts `\enquote{quoteText}\parencite{citeKey}` (LaTeX) or `"quoteText" [citeKey]` (Markdown)
    after `afterText` (exactly once), only if `citeKey` is in `bib_keys()` and `quoteText` passes
    `verifyQuote`; else returns the reason and inserts nothing.
  - `verifyQuote(quoteText: string, passageText: string): {ok: boolean, reason?: string}` — match after
    normalising whitespace, typographic quotes/apostrophes and hyphenation at line breaks; nothing else.
  - Every `\cite…{key}` the agent writes through `edit`/`write` is checked after the edit; unknown keys are
    reported in the tool result and flagged in the UI (the edit stays; the agent is told to fix it).
- [ ] Step 1: tests (fake HTTP server) — search passes collection filter and returns passages whole; `insert_quote`
  with a quote not in the passage inserts nothing and says why; with unknown cite key inserts nothing; valid case
  inserts exactly once; `verifyQuote` handles curly vs straight quotes and a line-break hyphen.
- [ ] Step 2: FAIL. Step 3: implement. Step 4: PASS.
- [ ] Step 5: commit `agent: Zapiski search tools, compile/open/bib tools, verified quote insertion`.

### Task 10: Agent runtime on Pi Durable

**Files:**
- Create: `desktop/src/agent/runtime.mjs`, `desktop/src/agent/prompts.mjs`, `desktop/src/agent/modes.mjs`
- Test: `desktop/test/agent-runtime.test.mjs`

**Interfaces:**
- Consumes: Tasks 4, 7, 8, 9.
- Produces:
  - `modes.mjs`: `MODES = {editor: {...tool factories}, ask: {zapiski tools only}}`.
  - `createAgentHost({folder, mode, model, baseUrl, ui, onEvent}): Promise<AgentHost>`;
    `AgentHost.send(chatId, {text, context: {activeFile, selection, selectionLines, cursor, lastCompile}})`,
    `.steer(chatId, text)`, `.followUp(chatId, text)`, `.stop(chatId)`, `.undoEdit(chatId, editId)`,
    `.undoTurn(chatId, turnId)`, `.resumePending(): Promise<string[] /*chatIds resumed*/>`.
  - Events to `onEvent`: `{type:'text', chatId, delta}`, `{type:'tool_start'|'tool_end', chatId, toolId, name,
    input, output}`, `{type:'edit', chatId, turnId, editId, path, target, patch, added, removed}`,
    `{type:'turn_end', chatId, turnId, summary: {files, added, removed, removedLines: string[]}}`,
    `{type:'blocked', chatId, reason}`, `{type:'error', chatId, message}`.
- Per turn: `Checkpoints.snapshot('before turn <id>')` first, `snapshot('after turn <id>')` at end; per edit, the
  diff is computed against the previous snapshot of that path. Selection lock from `context`. Chat saved through
  `PUT /api/editor/chats/{id}` after each turn. Pi Durable journal in `cacheDir('agent')` (`node:sqlite` if
  Electron's Node has it, else Pi Durable's JSONL storage). `resumePending` continues turns interrupted by a
  quit/crash.
- System prompt (`prompts.mjs`): auto mode; never shorten or remove text not asked about; only cite keys from
  `bib_keys()`; use `insert_quote` for quoted source text; prefer `edit` over `write`; read before editing.
- Missing `OPENROUTER_API_KEY` → `error` event naming the variable; no other model is tried.
- Use pi-ai's fake/faux provider for tests if it has one; otherwise inject a scripted `streamFn`.
- [ ] Step 1: tests — scripted model calls `edit` → `edit` event + file changed + `turn_end` summary; `undoTurn`
  restores; a blocked bash produces `blocked`; missing key → `error` naming `OPENROUTER_API_KEY`; simulated crash
  mid-turn then `resumePending` finishes the turn; mode `ask` exposes no folder tools.
- [ ] Step 2: FAIL. Step 3: implement (`npm install @earendil-works/pi-durable@1.10.0` and pi-ai). Step 4: PASS.
- [ ] Step 5: commit `agent: Pi Durable runtime with modes, checkpoints, resume`.

### Task 11: Main process window + IPC bridge, `zapiski edit`

**Files:**
- Modify: `desktop/main.js`, `desktop/preload.js`
- Create: `desktop/src/ipc.mjs`, `desktop/src/recent.mjs`, `desktop/editor/index.html`
- Modify: `src/zapiski/cli.py` (new `edit` command)
- Test: `desktop/test/ipc.test.mjs`, `tests/test_cli_edit.py`

**Interfaces:**
- Consumes: Tasks 2–5, 10.
- Produces:
  - Menu "File → Open Folder…" (⌘O) and "Open Recent"; each opens an editor window loading
    `editor/index.html` with `?folder=<abs>`. Recent list in `~/.config/zapiski/recent-folders.json` (max is the
    builder's call, at least 10).
  - App argument `--edit <folder>` opens that folder on launch or in the running app (single-instance lock).
  - `zapiski edit <folder>` (Python CLI) runs `open -a Zapiski --args --edit <abs folder>`; errors if the app is
    not installed, naming the path looked for.
  - Preload exposes `window.zapiskiEditor` = `{folder, listTree(), readFile(p), writeFile(p, text),
    watch(cb), compile(main, engine, buffers), onCompile(cb), forward(...), inverse(...), mainFiles(),
    gitStatus(), commitAndPull(opts), abortPull(), commitAndPush(opts), agentSend(...), agentSteer(...),
    agentStop(...), agentUndoEdit(...), agentUndoTurn(...), onAgentEvent(cb), chats(), loadChat(id),
    convert(path, to), settings.get/set}`. All handlers validate that paths resolve inside the folder.
  - `ipc.mjs` exports the handler functions as plain async functions so they are unit-testable without Electron.
  - The existing reader window and its navigation guard are unchanged.
- [ ] Step 1: tests — handlers reject `../` and symlink escapes; recent list dedupes and orders; `zapiski edit`
  builds the right `open` command (subprocess mocked).
- [ ] Step 2: FAIL. Step 3: implement. Step 4: `npm test` and `uv run pytest` PASS.
- [ ] Step 5: commit `desktop: editor windows, IPC bridge, recent folders, zapiski edit`.

### Task 12: Renderer — file tree, tabs, CodeMirror, save, watch, recovery

**Files:**
- Create: `desktop/editor/main.js`, `desktop/editor/tree.js`, `desktop/editor/tabs.js`,
  `desktop/editor/codemirror.js`, `desktop/editor/editor.css`, `desktop/src/recovery.mjs`
- Test: `desktop/test/tabs.test.mjs` (pure tab/buffer state logic), `desktop/test/recovery.test.mjs`

**Interfaces:**
- Consumes: `window.zapiskiEditor` (Task 11).
- Produces: `TabState` (pure module): `open(path, diskText)`, `edit(path, text)`, `isDirty(path)`,
  `diskChanged(path, newDiskText) → 'reloaded'|'conflict'`, `applyAgentEdit(path, oldText, newText)`,
  `save(path) → text`, `buffers() → Record<path,text>` (dirty only). Line endings detected on open and restored
  on save.
- CodeMirror 6 with LaTeX (`codemirror-lang-latex` or equivalent), Markdown, BibTeX highlighting; `\cite`
  completion from `bibKeys`; search/replace; ⌘S save; autosave setting (off by default).
- Recovery: dirty buffers written to `cacheDir('recovery', folder)/<path>.json` every 5 s and on agent edits;
  offered back on reopen; cleared on save.
- Layout and look follow the existing Zapiski UI (`src/zapiski/ui/app.css`).
- [ ] Step 1: tests — dirty tab + disk change → `conflict`, clean tab → `reloaded`; agent edit on dirty tab changes
  buffer only; CRLF preserved on save; recovery file round-trip and cleared on save.
- [ ] Step 2: FAIL. Step 3: implement (`npm install` CodeMirror packages). Step 4: PASS; `npm run build` succeeds.
- [ ] Step 5: commit `editor: file tree, tabs, CodeMirror, save, disk watch, crash recovery`.

### Task 13: PDF preview, live compile, Problems, SyncTeX clicks

**Files:**
- Create: `desktop/editor/pdf.js`, `desktop/editor/problems.js`, `desktop/editor/compile-loop.js`
- Test: `desktop/test/compile-loop.test.mjs`

**Interfaces:**
- Consumes: Tasks 2, 3, 11, 12.
- Produces: `createCompileLoop({compile, idleMs: 1500})` — compiles on save and after 1.5 s idle with
  `buffers()`; exposes `state: 'idle'|'compiling'|'ok'|'failed'`. pdf.js view with text layer; keeps scroll
  position across recompiles; the last good PDF stays with a "compile failed" badge. Problems list (click →
  line) and editor underlines. ⌘-click in PDF → `inverse` → open file at line; command "Show in PDF" (⌘J) →
  `forward` → scroll and flash. Main-file picker when `mainFiles()` returns several; choice saved per folder.
  Engine from magic comment else per-folder setting (default pdflatex).
- [ ] Step 1: tests with a fake `compile` — idle debounce triggers once after rapid typing; save triggers
  immediately; failed result keeps last good PDF path.
- [ ] Step 2: FAIL. Step 3: implement (`npm install pdfjs-dist`). Step 4: PASS.
- [ ] Step 5: commit `editor: live PDF preview, Problems, SyncTeX both ways`.

### Task 14: Agent panel

**Files:**
- Create: `desktop/editor/agent-panel.js`, `desktop/editor/chat-state.js`, `desktop/editor/markdown.js`
- Test: `desktop/test/chat-state.test.mjs`

**Interfaces:**
- Consumes: agent events (Task 10) via `onAgentEvent`; `chats()`, `loadChat()`.
- Produces: `chatReducer(state, event)` (pure). Panel: streaming text rendered as sanitised Markdown with KaTeX;
  tool cards with live status and folded input/output; edit cards with diff, `+added −removed`, **Undo**; turn
  summary with **Undo turn** and a separate list of removed lines; blocked notices; errors verbatim. Composer:
  `/` commands (`/new`, `/compile`, `/undo`), `@` attaches a file from the tree; Enter sends; while a turn runs,
  Enter steers and ⌥Enter queues a follow-up; Stop button. Sessions list per folder. Sends `context` (active
  file, selection + lines, cursor, last compile) with each message. Model shown in the header; settable.
- [ ] Step 1: tests — reducer folds a stream of events into messages, tool cards, edit cards and a turn summary;
  undo marks the edit as undone.
- [ ] Step 2: FAIL. Step 3: implement (`npm install markdown-it katex dompurify` or reuse vendored markdown-it).
  Step 4: PASS.
- [ ] Step 5: commit `editor: agent panel with tool cards, diffs, undo, steering, sessions`.

### Task 15: Markdown preview

**Files:**
- Create: `desktop/editor/md-preview.js`
- Test: `desktop/test/md-preview.test.mjs`

**Interfaces:**
- Consumes: Zapiski's vendored markdown-it (`src/zapiski/ui/vendor/`), Task 12 tabs.
- Produces: `.md` tabs get a live preview pane (same rendering rules as the Zapiski reader: `html:false`,
  footnotes, `dir=auto`); scroll sync by source line (`data-ls`/`data-le` as in `reader.js`).
- [ ] Step 1: test — rendering a fixture with Arabic and a footnote produces `dir="auto"` blocks and the footnote;
  raw HTML is escaped.
- [ ] Step 2: FAIL. Step 3: implement. Step 4: PASS.
- [ ] Step 5: commit `editor: Markdown live preview`.

### Task 16: Word files with ONLYOFFICE (offline) and docx agent tools

**Files:**
- Create: `desktop/vendor/onlyoffice/` (offline build + x2t wasm, `VERSION`, `LICENSE`), `desktop/editor/docx.js`,
  `desktop/editor/onlyoffice-plugin/` (plugin `config.json`, `index.html`, `plugin.js`),
  `desktop/src/agent/tools-docx.mjs`, `desktop/scripts/fetch-onlyoffice.mjs`
- Test: `desktop/test/tools-docx.test.mjs`, `desktop/test/e2e/docx.spec.mjs`

**Interfaces:**
- Consumes: Tasks 10, 11, 12.
- Produces:
  - `fetch-onlyoffice.mjs` downloads the pinned ONLYOFFICE offline build into `vendor/onlyoffice/` (checksummed);
    large binaries are not committed — `.gitignore` them and fetch in `npm run build`. Use a community offline
    wrapper (e.g. `zuoanCo/onlyoffice-local`) as reference or dependency; record which.
  - `.docx` tabs open in ONLYOFFICE inside the editor window, fully offline; save writes the `.docx` back to disk
    through IPC (`writeFileBytes`).
  - Plugin bridge (postMessage) exposing `readParagraphs() → {index, text, style}[]`,
    `replaceParagraph(index, text)`, `insertAfter(index, text)`, `addComment(index, text)`, implemented with the
    plugin `callCommand` + Office JavaScript API (`Api.GetDocument().GetAllParagraphs()` …). Plain data only.
  - `docxTools({bridge, guard}): Tool[]` — `docx_read(path)`, `docx_replace_paragraph(path, index, oldText,
    newText)` (refuses if the paragraph's current text ≠ `oldText`), `docx_insert_after(path, index, text)`,
    `docx_add_comment(path, index, text)`. The file is checkpointed before each agent turn (Task 4 covers it).
- [ ] Step 1: unit test with a fake bridge — replace refuses on stale `oldText`; e2e (Playwright `_electron`):
  open a fixture `.docx` in a temp folder, agent tool replaces paragraph 2, save, re-read with pandoc → new text
  present, other paragraphs byte-identical in text.
- [ ] Step 2: FAIL. Step 3: implement (`npm install --save-dev @playwright/test`). Step 4: PASS.
- [ ] Step 5: commit `editor: Word files in offline ONLYOFFICE with agent paragraph tools`.

### Task 17: Pandoc conversion

**Files:**
- Create: `desktop/src/convert.mjs`
- Test: `desktop/test/convert.test.mjs`

**Interfaces:**
- Produces: `convert(folder, path, to: 'md'|'tex'|'docx'): Promise<{outPath: string}>` — writes next to the
  source with the new extension; refuses to overwrite an existing file (error naming it). `textView(path)` →
  plain Markdown of a `.docx` for the agent (`docx_read` uses ONLYOFFICE; `textView` is for quoting). Missing
  pandoc → error saying `brew install pandoc`.
- [ ] Step 1: tests — docx→md→docx round-trip text equal; existing target → error. Step 2: FAIL. Step 3: implement.
  Step 4: PASS.
- [ ] Step 5: commit `editor: pandoc conversion between docx, md and tex`.

### Task 18: Git bar in the window

**Files:**
- Create: `desktop/editor/gitbar.js`
- Test: `desktop/test/gitbar.test.mjs` (pure state)

**Interfaces:**
- Consumes: Task 5 via IPC.
- Produces: status bar with Pull, Push, branch, ↑ahead ↓behind, compile state. Pull/Push open a dialog: message
  (default "Edits from Zapiski"), tracked changes listed (committed), untracked files listed **unticked**. Conflict
  → conflicted files opened in tabs with markers + "Abort pull". Git output shown verbatim on error. Hidden when
  `hasRemote` is false. `fetch` on window focus at most once a minute.
- [ ] Step 1: test — dialog state starts with untracked unticked; focus throttle. Step 2: FAIL. Step 3: implement.
  Step 4: PASS.
- [ ] Step 5: commit `editor: Pull/Push bar with untracked-file choice`.

### Task 19: Packaging, install, end-to-end runs

**Files:**
- Modify: `desktop/package.json` (`package` script → `--out=out.noindex`, then `scripts/install-app.mjs`)
- Create: `desktop/scripts/install-app.mjs`, `desktop/test/e2e/latex.spec.mjs`, `desktop/test/e2e/plain.spec.mjs`

**Interfaces:**
- Consumes: everything.
- Produces:
  - `install-app.mjs`: replaces `~/Applications/Zapiski.app` with the new build, then runs
    `mdfind 'kMDItemFSName == "Zapiski*.app"c'` and fails unless exactly one result.
  - e2e LaTeX (real DeepSeek, `doppler run --` or env): copy `~/Documents/corpus-presse-nlp/corpus-presse-paper` to a
    temp dir (never touch the original); open it; compile with biber → PDF; SyncTeX click lands on the right
    line; agent: "add one sentence citing Asseraf on the press law of 1881" → file edited, compiles, the cite key
    exists in `refs.bib`, any quote verified; Undo turn → file byte-identical to before.
  - e2e plain: a temp folder with one `.tex`, no `.bib`, no git → compiles, Pull/Push hidden, agent can edit.
  - Screenshot of the installed app with the paper copy open and the PDF rendered, saved to the scratchpad.
- [ ] Step 1: write the e2e specs. Step 2: run → FAIL until wiring is complete; fix wiring bugs as found.
- [ ] Step 3: `npm test`, `uv run pytest`, e2e specs → all PASS. `npm run package` → one app in `mdfind`.
- [ ] Step 4: commit `desktop: package to out.noindex, install script, end-to-end tests`.
