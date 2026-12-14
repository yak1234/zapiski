# Zapiski LaTeX editor — design

Date: 2026-12-13. Branch: `latex-editor` in `~/Documents/qmd`.

## Intent and why

The user writes academic papers in LaTeX and keeps the literature in Zapiski collections. They want a
Cursor-like desktop editor: write LaTeX with a live PDF preview, and have an agent beside the editor that can
search their Zapiski collections and the open folder, answer questions about the sources, and write and edit
the `.tex` files directly. The first real use is `~/Documents/corpus-presse-nlp/corpus-presse-paper` (an Overleaf
git clone: `main.tex` → `\input{paper_draft.tex}`, `refs.bib`, biblatex + biber), but the editor must open
**any folder**; nothing may be specific to that project.

Overleaf stays in the loop: the user pushes to Overleaf from the editor.

## Goals

- Open any folder; file tree; edit `.tex`, `.bib`, `.sty`, `.cls`, `.md`, plain text.
- Live PDF preview: compile a moment after typing stops, show errors and warnings with line links.
- SyncTeX both ways: click in PDF → source line; command in source → PDF location.
- An agent panel (Cursor-style chat) running on **Pi Durable**, the agent runtime already chosen in the
  Zapiski design (`2026-12-12-qmd-lancedb-and-app-features-design.md`, "Agent runtime: Pi Durable").
- The agent works in **auto mode, like Claude Code's auto mode** (user decision): it reads, edits and writes
  files and runs commands without asking per action. Edits land in the files directly.
- The agent can query Zapiski collections (search, get passage, multi-get, list documents) and the open folder.
- Pull from / push to the folder's git remote (Overleaf) with buttons.

## Non-goals

- Re-implementing an editor, PDF renderer, or LaTeX engine. Use existing packages (user: "don't reinvent the
  wheel"; copying existing open-source editors or packages is welcome).
- Real-time collaboration, Overleaf's own API, or a hosted service. Overleaf is reached through git only.
- Rich-text / WYSIWYG editing.
- Windows/Linux builds (the user is on Apple-silicon macOS; nothing should prevent them later).

## Anti-goals (would make it a failure even if it works)

- Designed around one project: hard-coded file names, the Corpus Presse paper, or a fixed main file.
- The agent silently shortening, truncating, or "cleaning up" text it was not asked to change. The user's rule:
  never reduce or cut text without asking. Auto mode covers carrying out what the user asked, not extra edits.
- Silent fallbacks (user: "no fallbacks"): if compile, search, the model or git fails, show the error.
- Citations to keys that are not in the project's `.bib`, or quotes that do not appear in the cited passage.
- Losing work: an agent edit or a pull must never destroy unsaved or uncommitted text without a way back.

## Constraints

- Lives in the existing Zapiski Electron app (`desktop/`, Electron ^45.7) as a new window type,
  "Open Folder…", alongside the existing reader window. It reuses `zapiski serve`'s local HTTP API on
  127.0.0.1 (`/api/search`, `/api/document`, `/api/documents`, `/api/collections`, `/api/status`).
- Model: DeepSeek on OpenRouter by default (`deepseek/deepseek-v4.1-flash-1017`), key `OPENROUTER_API_KEY`
  from Doppler (already synced into the user's shell environment). The model is a setting; never assume a
  Claude model.
- LaTeX toolchain: the local TeX Live (`/Library/TeX/texbin`: `latexmk`, `pdflatex`, `xelatex`, `lualatex`,
  `biber`). No Docker, no cloud compile.
- Pi Durable's run journal is kept in its own file under `~/.cache/zapiski/` (separate from LanceDB, as the user
  decided for Ask). Chats the user keeps are stored per folder (see "Chats").
- Build output for the packaged app goes to a `.noindex` folder and the app is installed into `~/Applications`
  replacing the old copy (global rule in `~/.claude/CLAUDE.md`).
- Missing packages are installed (`npm install` / `uv add`) and named in the report.
- Tests first; one commit per change; never push the Zapiski repo.

## Approaches considered

1. **Cursor itself + LaTeX Workshop extension + the `zapiski` MCP server.** About an hour of setup. Rejected
   by the user: they want their own Cursor-like editor with their own agent, not Cursor.
2. **A separate new Electron app.** Clean slate, but duplicates the Electron shell, the Zapiski server
   connection and the passage reader the user already has.
3. **A new window type in Zapiski.app, assembled from existing packages (chosen).** Reuses the shell, search,
   reader and the planned Pi Durable runtime; the editor's agent and the later Ask panel become one agent.

## Prior art: ayakaleaf-pi (`~/Documents/ayakaleaf-pi`)

The user's earlier attempt: a self-hosted Overleaf fork (Docker, web, CLSI compile service) with a Pi agent
(`@earendil-works/pi-coding-agent`) in `services/pi-agent` and a panel in `services/web/modules/pi-bridge`. The user
judges it "not that great" and does not want an Overleaf clone. Studied for how it handled editing.

**Take from it:**
- Edit tool shape (`pi/tools.js` `propose_edit`): `path, oldText, newText`; `oldText` must match the current text
  exactly and occur once; a concurrent change returns a conflict and the agent re-reads and retries. Keep this
  exact-match replace as the agent's edit primitive (here applied directly, auto mode).
- Selection lock (`pi/edit-lock.js`): when the user sends a prompt with text selected, the agent may only change
  text inside that selection in that turn, and may not create files; the lock follows the agent's own edits.
  Keep this — it is how "change only this paragraph" stays safe in auto mode.
- Panel features: tool cards with live status and folded input/output; composer with `/` commands and `@` to
  attach files; steering a running turn and follow-up messages; a sessions list; markdown with KaTeX in answers.
- Citation-aware tools: library search/read over the user's sources, bib lookup, citation verification.

**Do not repeat:**
- The Overleaf server stack (Docker, Mongo, CLSI, web service). Here: local files, local latexmk.
- Edits as tracked changes the author must accept — replaced by auto mode with Undo.
- `read_file` cutting files at `MAX_FILE_CHARS` ("[Only the first N characters]"). Reading never truncates; if a
  file does not fit the model's context the tool says so and reads by line range.
- Uploading capped copies of local folders to a server so the agent can see them. Here the agent reads the
  folder in place.

## Packages (decided: use existing ones)

- Editor: **CodeMirror 6** with a LaTeX language package (e.g. `codemirror-lang-latex`) and BibTeX
  highlighting; search/replace, multiple cursors, folding, bracket matching come with CodeMirror.
- PDF: **pdf.js** (`pdfjs-dist`), text layer on so PDF text can be selected and SyncTeX clicks land.
- Compile: **latexmk** run by the Electron main process with `-synctex=1 -interaction=nonstopmode
  -file-line-error`, engine chosen per project (see "Compile").
- SyncTeX: the `synctex` command-line tool shipped with TeX Live (`synctex view` / `synctex edit`).
- Log parsing: an existing LaTeX log parser (e.g. the one LaTeX Workshop or Overleaf use, MIT/AGPL licence
  permitting) rather than a new one; builder picks and records the licence.
- Agent: **Pi Durable** (`@earendil-works/pi-durable`) with pi-ai's OpenRouter provider. Version pinned in
  `desktop/package-lock.json` (it is experimental).
- Git: the `git` command line (the user's credentials for Overleaf are already set up for this clone).

The builder may substitute an equivalent package if one of these does not work, and must say which and why.

## The window

```
┌──────────┬────────────────────────┬──────────────────────┐
│ Files    │ paper_draft.tex  ●     │ Agent                │
│ main.tex★│ \section{Introduction} │ > find what Asseraf  │
│ paper_.. │ The Algerian question… │   says on the 1881   │
│ refs.bib │                        │   press law and add  │
│ figures/ ├────────────────────────┤   a sentence + cite  │
│          │ [ live PDF preview ]   │ searched Zapiski (3) │
│          │                        │ edited paper_draft   │
│          │                        │   .tex +2 −0 [Undo]  │
│ Problems │                        │ compiled ✓           │
└──────────┴────────────────────────┴──────────────────────┘
 ⟳ Pull   ⇪ Push   main ↑2   ● compiled 2s ago · 0 errors 3 warnings
```

- Left: file tree of the opened folder (★ marks the main file), and a Problems list (LaTeX errors/warnings,
  click → line).
- Middle: editor tabs above, PDF preview below or beside (user can switch split direction; remembered).
- Right: agent chat.
- Status bar: Pull, Push, branch and ahead/behind count, compile state.
- Opening: menu "File → Open Folder…" and a recent-folders list; `zapiski edit <folder>` from the terminal opens
  the same window.

## Compile

- Main file: the `.tex` file in the folder root containing `\documentclass`; if several, the user picks once
  and it is remembered for that folder. A `% !TEX root = …` magic comment in a file is honoured.
- Engine: `% !TEX program = xelatex|lualatex|pdflatex` magic comment if present, else a per-folder setting,
  default pdflatex. A `latexmkrc` in the folder is respected (latexmk reads it).
- Trigger: on save, and while typing after 1.5 s idle using the unsaved buffer. Builder's call how unsaved
  buffers reach latexmk (write a shadow copy of the project into a build folder is one way); the user's files
  are only written on save or by the agent.
- Output: in a build folder outside the project (`~/.cache/zapiski/latex-build/<folder hash>/`), so the
  user's folder and the Overleaf repo get no `.aux`/`.log`/`.pdf` clutter.
- A compile already running is cancelled when a newer one starts.
- Errors are shown in Problems and as editor underlines; the last good PDF stays visible with a "compile
  failed" badge. No silent fallback to another engine.

## Agent

Runs on Pi Durable in the Electron main process (Node side). One conversation per chat; several chats per
folder.

**Tools (auto mode — no per-action approval):**
- Pi's built-in coding tools **on**: read, write, edit, bash — working directory = the opened folder.
- Zapiski tools (TypeScript functions over `zapiski serve`'s API): `search` (collection filter, mode
  search/query), `get` (passage by docid/path and line range), `multi_get`, `list_documents`,
  `list_collections`.
- Editor tools: `compile` (returns errors/warnings), `open_file(path, line)` to show the user a place,
  `bib_keys` (keys and titles in the project's `.bib` files).
- Context the agent receives each turn: open folder path, main file, the active file and cursor/selection,
  last compile result.

**Auto-mode behaviour (as in Claude Code's auto mode):**
- Edits and writes are applied to files immediately and appear in the chat as a collapsible diff with an
  **Undo** button per edit and per turn. Open editor tabs update live; if the user has unsaved changes in a
  file the agent edits, the agent edits the buffer, not the disk copy, so nothing is lost.
- A checkpoint is taken at the start of every agent turn (file contents of everything the turn touches), so
  "Undo turn" restores the folder to before that turn. Checkpoints are kept for the life of the chat.
- Like Claude Code's auto mode, a small set of actions is **blocked unless the user explicitly asked for it
  in that turn**: `git push`, `git reset --hard` / force operations, deleting files outside the opened folder,
  writing outside the opened folder, and network calls other than OpenRouter and Zapiski. When blocked, the
  agent says so in the chat; it does not work around it.
- Citations: the agent may only insert `\cite…{key}` for keys present in the project's `.bib`. If the source
  it found has no `.bib` entry, it says so and offers a BibTeX entry built from Zapiski's metadata (title,
  authors, year, DOI); adding it to `refs.bib` is an edit like any other.
- Quotes: any quoted source text it inserts must appear verbatim in the Zapiski passage it cites; the app checks
  this after each edit and marks a failing quote in the chat.
- It never shortens or removes text it was not asked to change (anti-goal above). This goes in its system
  prompt and its edits are diffed; removals in a turn are listed separately in the turn summary.

**Model:** DeepSeek on OpenRouter by default; settable per app. A missing `OPENROUTER_API_KEY` is an error in
the chat panel naming the variable, not a silent switch to another model.

**Chats:** stored per folder in LanceDB (Zapiski's store, table e.g. `editor_chats`, keyed by folder path +
chat id; builder: schema). The Pi Durable run journal stays in its own file, as decided.

## Overleaf (git)

- Pull: `git pull --rebase` on the current branch. Before pulling, unsaved buffers must be saved and any
  uncommitted changes committed (the button offers "Commit & pull" with a message the user can edit, default
  "Edits from Zapiski"). On conflict: stop, show the conflicted files with conflict markers in the editor, and
  a "Abort pull" button. Never auto-resolve.
- Push: commits pending changes (same message box) then `git push`. Errors (rejected, auth) are shown verbatim.
- Ahead/behind count refreshed on window focus and after each pull/push (`git fetch` on focus at most once a
  minute).
- Folders without a git remote: Pull/Push are hidden; everything else works.

## Files and safety

- File watcher: external changes (another editor, a pull) reload open tabs; a tab with unsaved changes gets a
  "changed on disk" bar with Reload / Keep mine.
- Autosave: off by default, setting to turn on. Compile uses the unsaved buffer anyway.
- Encoding UTF-8; line endings preserved as found.

## Testing (what "done" means)

- Unit tests for: main-file detection, magic comments, log parsing, SyncTeX mapping calls, bib-key extraction,
  quote verification, the auto-mode block list, checkpoint/undo.
- An end-to-end run on a throwaway copy of `corpus-presse-paper` (never the real folder during tests): open,
  compile to a PDF with biber, SyncTeX click, agent asked to "add one sentence citing Asseraf on the press law
  of 1881" → edits the file, compiles, cite key exists, quote verified, Undo restores the file byte-for-byte.
- A second end-to-end run on a minimal non-Overleaf folder (one `.tex`, no `.bib`, no git) to prove nothing
  is project-specific.
- Screenshot of the packaged app installed in `~/Applications` with the paper open and the PDF rendered.

## Left to the builder

- Panel layout details, theming (follow the existing Zapiski UI's look), keyboard shortcuts.
- How unsaved buffers reach latexmk.
- Chat table schema; Pi Durable journal format (SQLite via `node:sqlite` if Electron's Node has it, otherwise
  Pi Durable's JSONL storage in the same directory — a format choice, not a behaviour fallback).
- Exact package versions (pinned) and the log-parser choice.

## Decided by the user

- Cursor-like editor of our own, not Cursor (approach 3 above as the build).
- Agent runtime is Pi Durable, the same one in the Zapiski design.
- Auto mode like Claude Code: no per-edit approval.
- Push to Overleaf from the editor.
- Works on any folder; not designed for one project.
- Reuse existing packages and editors rather than writing from scratch.

## Calls made after the builder check (not yet confirmed by the user)

- **Pi packages:** `@earendil-works/pi-durable` (1.10.0) does not include the coding tools; they live in
  `@earendil-works/pi-coding-agent`. Builder uses pi-coding-agent's read/write/edit/bash tool implementations as a
  library on top of Pi Durable if they can be used that way; otherwise writes those four tools as Pi Durable tools
  with the same behaviour. Records which.
- **One runtime, per-mode tool sets:** the agent runtime is built now as the shared one; a "mode" fixes the tool
  set and policy. Editor mode = coding tools + Zapiski tools + editor tools. Ask (later) = Zapiski tools only.
- **Checkpoints:** each turn snapshots the whole opened folder into a private shadow git repository under
  `~/.cache/zapiski/latex-checkpoints/<folder hash>/` (separate git dir, the user's repo is untouched). This catches
  files changed by bash too; git stores only changed content, so the storage cost is small.
- **Undo after later user edits:** Undo applies the reverse of the agent's change as a 3-way merge against the
  current file. If the user's later edits overlap, Undo stops and shows the conflict instead of overwriting. Undo
  is itself undoable (it creates its own checkpoint).
- **Quotes:** the agent inserts quoted source text with an `insert_quote` tool that takes the Zapiski docid and
  line range; that is what the app verifies. The link is kept in the chat's metadata only, never written into the
  `.tex` as a comment (that would change the paper text).
- **Chats in LanceDB:** written through new HTTP routes on `zapiski serve`, so the Python side stays the single
  writer of the store.
- **Restart mid-turn:** chats survive restarts; a turn interrupted by a quit or crash resumes from Pi Durable's
  journal when the folder is reopened. Checkpoints are on disk (shadow git), so they survive too. Edits applied to
  unsaved buffers are written to a recovery file per tab so a crash does not lose them.

## Calls made in this document (not yet confirmed by the user)

- Lives inside Zapiski.app as a new window, not a separate app.
- Auto mode still blocks push / force / outside-folder writes unless asked in that turn, mirroring Claude Code's
  auto-mode block list; the Push button is the normal way to push.
- Per-edit and per-turn Undo with checkpoints.
- Build output outside the project folder.
- Chats stored in LanceDB; agent journal in its own file.
- Pull is `--rebase`; conflicts stop and are shown, never auto-resolved.

## Decided by the user after the builder check

- Auto-mode block list is enforced by a quick DeepSeek check before each command or file write (like Claude
  Code's auto-mode classifier), not by text rules alone.
- Push / Commit & pull: changes to tracked files are committed automatically; new untracked files are listed
  unticked and the user ticks the ones to include.

## Word and Markdown files (user decision, 2026-12-13)

The editor window opens LaTeX, Markdown and Word files.

- **Markdown:** CodeMirror 6 with Markdown mode; preview by Zapiski's existing reader rendering (markdown-it).
- **Word (`.docx`): ONLYOFFICE, running locally inside Zapiski** — the ONLYOFFICE editor's offline build served
  from the app, with the x2t converter as WebAssembly; no Document Server, no Docker, works offline. Community
  wrappers that do this (e.g. `zuoanCo/onlyoffice-local`, `electroluxcode/onlyoffice-web-comp`) are references;
  builder pins an ONLYOFFICE version and records which wrapper, if any, is used. Licence AGPL-3.0 (fine for the
  user's own use).
- **Agent edits in Word files:** through a small Zapiski plugin inside the ONLYOFFICE editor, using the plugin
  `callCommand` + Office JavaScript API (free, part of the open-source editor; the paid Automation API is not
  used). Agent tools: `docx_read` (paragraphs as text with indices), `docx_replace_paragraph`,
  `docx_insert_after`, `docx_add_comment`. Only plain data crosses the plugin boundary. Auto mode as for text
  files; Undo through the checkpoint store (the `.docx` file is checkpointed before each agent turn).
- **Conversion:** pandoc for `.docx` ↔ Markdown/LaTeX on request, and to give the agent a quotable text view.
- docx-editor (eigenpal) was considered and dropped: it re-writes the file through its own model and can lose
  what it does not model; ONLYOFFICE is a full Word engine.
- ONLYOFFICE's equation editor accepts LaTeX math input in Word files; it does not edit or compile `.tex`
  documents — those use the LaTeX editor above.
