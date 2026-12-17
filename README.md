# zapiski (v3.1.0)

Chunk-first, BibTeX-aware local literature & Markdown hybrid search CLI backed by one LanceDB store (BM25 full-text search on diacritic-folded text + a 3-gram index for OCR typos, cosine vector search), and a lazy Metal `llama-server` Unix-socket daemon (`EmbeddingGemma-300M` + `Qwen3-Reranker-0.6B`).

## Key Architectural Upgrades over Upstream QMD

- **Chunk-first LanceDB store** (`documents` → `sections` → `chunks`, each chunk row carrying its text, metadata and 768-dim vector; `zapiski status` reports orphans, expected 0).
- **Language-neutral BM25 + OCR typo fallback**: word indexes on diacritic-folded copies of title, heading path and text (no English stemmer mangling French/Arabic; Arabic shadda/harakat removed) + a 3-gram index on the raw text (catches OCR typos like `*UEcho d'Alger*`).
- **Structure & provenance**: recovers Readwise empty ATX & Setext headings, classifies chunks into `body`, `footnote`, `bibliography`, `index`, and `frontmatter`, tracks PDF page numbers, and auto-links `refs.bib` citekeys.
- **Warm Metal Unix-socket daemon**: auto-spawns local `llama-server` instances on `~/.cache/zapiski/run/{embed,rerank}.sock` with `flock` concurrency safety (safe under `citation-verify`'s 4-way `ThreadPoolExecutor`) and idle sleep.
- **QMD-compatible CLI**: the upstream QMD 2.8.3 commands and flags agents rely on (`search`, `vsearch`, `query`, `get`, `multi-get`, `--format cli|json|csv|md|xml|files`, `--full-path`, `--explain`, line-range suffixes) and the `citation-verify` JSON/passage contracts, plus typed flags (`--intent`, `--lex`, `--vec`, `--hyde`, `--no-footnotes`, `--no-bib`, `--doc`, `--per-doc`, `--fuzzy`). Not implemented: upstream's LLM query expansion, `--filter` / `collection metadata` (from QMD releases after 2.8.3), and `mcp --http`.
- **MCP server on the same index**: `zapiski mcp` (stdio) exposes `query`, `get`, `multi_get`, `status` with upstream's argument names, adding `citekey`, `page`, `kind` and `section` to each hit.
- **Nothing is silently shortened**: chunks are capped at 2,200 chars by splitting (never cutting) over-long lines, so every chunk fits EmbeddingGemma's 2,048-token window; text sent to the embedder and reranker is never clipped. An input the model rejects fails loudly with its chunk id. `get` without a count reads to the end of the file; `multi-get -l` and `--max-bytes` state what they left out.

## Common Commands

```bash
# Sync .md + standalone .pdf files and link refs.bib citekeys
zapiski update --embed

# Fast chunk-level BM25 with OCR trigram fallback
zapiski search "L'Écho d'Alger" --fuzzy --no-footnotes

# Hybrid search with typed flags (warm Metal embedder + Qwen3 reranker)
zapiski query "founding and ownership of Al-Umma newspaper" \
  --intent "Colonial Algerian Arabic press history" \
  --lex "Al-Umma Abu al-Yaqdhan" \
  --no-footnotes --no-bib --per-doc 2

# Filter to a single source by BibTeX citekey
zapiski query "circulation of L'Echo d'Alger" --doc gosnell2002politics

# Retrieve exact passage by #docid, citekey, or zapiski:// URI (the old qmd:// form still resolves)
zapiski get "gosnell2002politics:4130-4146"

# Health, stats, and daemon control
zapiski status
zapiski doctor
zapiski daemon status
zapiski daemon stop
```

## Navigating Write

Open a folder from Reader or choose a recent project. Write remembers open tabs and line positions for each folder.

| Action | Control |
| --- | --- |
| Open recent files or filter by name | ⌘P |
| Search project text | ⌘⇧F |
| Find a command | ⌘⇧P |
| Jump to a heading or LaTeX caption in the active file | Outline |
| Search project bibliographies by title, year or key | Cite |
| Reveal generated and hidden files | Files → Hidden & build files |
| Hide the preview and sidebars | Focus, then Escape to restore |

The word count estimates prose in the active file or selection. It does not expand TeX macros.
Live compilation follows edits from the agent and other apps. In manual mode, click **Preview outdated** to compile.

## Development

Run these commands from the root of your checkout. The desktop app needs the Python CLI installed separately.
Set `ZAPISKI_BIN` to its executable path if it is outside the usual installation directories.

```bash
uv tool install --editable .
uv run --with pytest pytest -q        # test suite (no models needed)
uv add <package>                      # new dependency, then:
uv tool install --editable . --force  # refresh the installed `zapiski` tool env
```

- Config: `~/.config/zapiski/index.yml` (or a project-local `.zapiski/`).
- Changing the chunker means re-parsing: `zapiski update -f`. Changing the embedder or the text it sees means `zapiski embed -f`. No manual backup is needed first (see Storage).
- Write the failing test first; one commit per change.

## Storage

- The index is one LanceDB store: `~/.cache/zapiski/zapiski.lancedb` (or `.zapiski/zapiski.lancedb` for a project-local index). The CLI, MCP server and desktop app all read and write it.
- **Versions.** Every write is recorded as a numbered store version. `zapiski versions` lists them (version, time, operation, tags); `zapiski versions --restore <N>` puts every table back to version `N` and records that as a new version. Forced rebuilds (`update -f`, `embed -f`, `migrate --force`) and collection renames tag the state before they write (`rebuild-…`, `pre-rename-…`), and tagged versions are never pruned. `zapiski cleanup` compacts the store and prunes untagged versions older than 30 days. Because of this, no manual backups are needed.
- **Migrating from the SQLite index.** `zapiski migrate` copies the old `~/.cache/qmd/index-v2.sqlite` (or `--from <path>`) into the store without re-parsing or re-embedding: documents, sections, chunks, vectors and BibTeX entries as stored, and each document's old `#docid` kept as an alias, so old links still resolve. It refuses a store that already has documents unless `--force` (which tags the store first and says how many documents it removed). If a write fails, the error names the exact recovery command (`zapiski versions --restore <N>` or `zapiski migrate --force`).
- The SQLite file is only read (opened with `mode=ro`), never written or deleted. For a database in WAL mode, SQLite may create `-shm` / `-wal` sidecar files next to it even on a read-only open; the main database file is never written. Delete the SQLite file yourself once you no longer need it.

## Desktop app

**Reader** lists indexed books and papers under **Literature** and LanceDB sources under **Corpora**. Use **Contents** for sections, **Find** (⌘F) for text,
and **Source lines** for line numbers and import metadata. **Focus** hides the sidebar.

Use **Connect LanceDB** to choose a local database folder, table, text column, optional title and unique
ID. Connections are saved in `corpora.json` in the Zapiski config directory. **Collections** lets you
disconnect a table. These sources are read in place with the DuckDB CLI and Lance extension installed.
Automatic IDs use a hash of the title and text. Choose a unique ID column for stable citations across edits.
**Search** defaults to keyword results grouped by source. Choose **Literature** for semantic and hybrid search.

**Corpus Presse** is optional. Set `ZAPISKI_PRESS_PATH` or put its LanceDB folder path
in `~/.config/zapiski/press-path.txt`. Other LanceDB sources can be connected in Reader. Filter by paper, language,
year or keyword, then use **Browse issue** to see neighboring records. Mixed-text rejections are
hidden by default. **Original OCR and source ID** preserves the stored line breaks for comparison.

Select **Write** to choose or create a working folder. In the editor, open an existing file or choose
**New document** for LaTeX, Markdown or Word. Right-click a supported file to convert it with Pandoc.
Switch between **Write**, **Reader**, **Search**, **NLP** and **Collections** in the same window. Write resumes the open project with its tabs and chat intact. Use **⌘O** to open another folder and **File → Open Recent** to switch back. **Add folder** indexes Markdown files for search.

`desktop/` is an Electron app over the same index. It starts `zapiski serve --port 0` (a local API and UI bound to
127.0.0.1) and opens it in a window: Reader, Search (keyword, meaning, hybrid with score breakdown) and
Collections (add a folder by picker or drag and drop, update, embed, with live progress).

```bash
cd desktop && npm install   # once
npm run build && npm start
npm run package   # builds in desktop/out.noindex and installs ~/Applications/Zapiski.app
```

`zapiski serve` alone serves the same UI at http://127.0.0.1:7700 in a browser (the writing editor and folder picker require the desktop app).

### Import from Readwise

Under **Literature → Import from Readwise**, browse Reader by location, optionally filter
by exact tag, or use **Search content** for up to 20 matches from the signed-in
`readwise reader-search-documents` CLI. **Highlights & notes** lists notebooks by
source. Choose up to three items and a literature folder, then open them in Reader
after indexing. Imports are local snapshots. Repeating an import preserves local edits.

The server reads `READWISE_TOKEN` or `READWISE` from the environment or Doppler
(`secrets/dev`). Keep the CLI signed into the same account. Browsing and imports use
the [Reader API](https://readwise.io/reader_api) and [Readwise API](https://readwise.io/api_deets).
Pandoc converts available Reader HTML to Markdown. Text availability and completeness
depend on Reader’s extraction. Highlight notebooks contain excerpts and notes only.
Nothing is written back to Readwise.

### Import from Consensus

Under **Literature**, choose **Import from Consensus**. Search by title or question,
browse your saved Consensus collections, or paste a DOI. Select up to three papers from
one page, choose a literature folder and click **Import full text**. Open a saved paper
in Reader after indexing. Each accessible paper becomes a Markdown file with its Consensus
ID and source link. Original LanceDB corpora and remote collections stay unchanged.

Zapiski reads `CONSENSUS` or `CONSENSUS_API_KEY` in the server process, falling back to
the Doppler secret `CONSENSUS` in `secrets/dev`. The key stays out of the renderer.
Structured search uses the Consensus REST API. The [Consensus MCP server](https://docs.consensus.app/mcp-clients/other-mcp-clients)
provides saved collections and [open-access full text](https://docs.consensus.app/mcp-tools/get-full-text).
Search and retrieval consume plan credits. The importer stops before a continuation
flagged for an additional charge and never substitutes an abstract for a full paper.

### Writing with the PDF and Pi

LaTeX opens beside its PDF preview. Press **Compile** for the first preview. **Sync on** follows
source navigation and PDF scrolling using the last successful SyncTeX map. Double-click a PDF
passage to jump to its source, including other files. Press **⌘J** for the reverse jump. Drag the
divider, hide **Files** or **Agent** for more room, or click **Side by side** to stack the panes.

Use the PDF toolbar to enter a page number, zoom, fit a page or its width, or
**Find** text by matching page. **Read** expands the preview. Escape closes search
and then exits reading mode. **File** saves a copy or opens the PDF for printing.

In the agent panel, choose **Skills → New skill** to create a reusable slash command.
Enter a name such as `review-methods`, a description and instructions. Save and type
`/review-methods Check this paragraph` in chat. The chosen model receives the
instructions and Markdown files directly inside the skill’s `references/` folder
when invoked. Skills live in `~/.config/zapiski/skills/<name>/SKILL.md` across projects.

### Pi marketplace

Open **Write → Assistant → Plugins → Marketplace** to browse npm releases tagged
`pi-package`, the discovery keyword used by the [Pi gallery](https://docs.pi.dev/latest/packages).
Search terms and requests for package information go to npm. The resource labels
come from package manifests. **Review** checks the release archive against its
registry SHA-512 digest and shows the available commands. Expand descriptions to
read the instructions. Review third-party text carefully, especially in Auto mode.

Select commands and choose **This project** (default) or **All projects**. Installed
commands appear in Skills and the chat’s `/` menu. **Plugins → Installed** lets you
insert a command, disable a package, review the latest release or remove a package.
Replacing a release installs only the checked commands. Versions stay pinned until
you explicitly replace them. Settings and imported text live in the local configuration
directory’s `pi-market.json`. A project installation is tied to the folder path on this computer.

Zapiski imports Markdown `SKILL.md` instructions, Markdown references in the skill's
`references/` folder and Markdown prompt templates. Commands with the same name
cannot be enabled together in one project. Executable extensions, terminal themes,
dependency installation, binaries and lifecycle scripts are skipped. Packages that
rely on those features may only work in part. Archive limits are 10 MiB compressed,
32 MiB expanded and 256 KiB per imported file.

### Built-in tools and MCP

**Assistant → Plugins → Built-in & MCP** shows the link reader, writing skills and MCP connections.
Paste a public HTTP or HTTPS link in the current message to read a static page, README,
text file or PDF in Ask, Agent or Auto. Links use standard ports, no browser cookies,
and an 8 MiB download limit. PDF text extraction needs `pdftotext`. Paste the link again
to fetch it in a later turn. Pages that need JavaScript or a login may be unreadable.

To have Pi draft a skill, switch to Agent and ask “Create a skill called review-methods
that checks each method against its stated research question.” Review the instructions
before saving. Type `/review-methods` to run it. Existing skills can be edited in Skills.

For MCP, choose **Review** beside a project server from `.mcp.json`, or enter a server
name and a local executable with one argument per line, or a Streamable HTTP endpoint.
**Connect & enable** starts the program or contacts the endpoint to discover its tools.
Only connect trusted servers. Local commands run in your project with your account’s
permissions. Connection details and tool schemas are saved per folder under the user
configuration directory. Do not put credentials in these fields. OAuth, custom headers
and environment mappings are unsupported. Edit and reconnect to refresh tool discovery.

Ask can list cached tools. Agent and Auto request approval for each MCP call, showing
the server and arguments. A new connection is made per call. External actions are outside
the editor’s Undo history. Disconnect removes the saved connection and leaves the project
configuration file unchanged.

With the local Vale CLI and a `vale` skill containing a `.vale.ini` and styles,
`/vale` checks selected source text or the active draft locally. Click a finding
to go to its line. Personal skills and rules are separate from the app bundle.

Open **Settings** with **⌘,** in any desktop view. **Appearance** shares your theme
across Reader, Write, Search, NLP and Collections. Choose a reading font and size
for articles, literature, search excerpts and NLP passages. Reader’s A− and A+
also save the shared size. **Retrieval** sets the default literature search mode,
result count and hybrid reranking for Search and the Write agent.

Write adds settings for the current folder. **Editor** controls the source font, size,
spacing, wrapping, tab width, line numbers and syntax highlighting. CodeMirror supports
LaTeX, Markdown, BibTeX, JSON, YAML, Python and SQL. **LaTeX & PDF** controls the
engine, compilation trigger, layout, synchronization and autosave. Pi agent and
shell permissions stay with their writing folder.

**Library models** applies to the whole literature index. Add compatible local GGUF
files to the displayed models directory and reopen the section. Environment overrides
take precedence. Applying models runs a compatibility check first. Changing the
embedding model requires confirmation and re-embeds the library in the background.
The current index requires 768-dimensional embeddings. Reranker changes alone do
not require re-embedding.

**Pi agent** lists the bundled Pi OpenRouter models and their supported reasoning levels.
Project instructions, model and reasoning choices apply to the next turn in this folder. The
action guard uses its own fixed model. Pi Durable keeps the conversation journal in local SQLite.

### Selected text in Write

Highlight text and press **⌘L** to focus the assistant. A card above the message
shows the primary selection, location and word count. Expand it to read the full text
or use **×** to clear the selection. The selection is sent with your message. When
a turn is in progress, sending selected text queues a separate follow-up so it has
its own editing range. Source edits are restricted to the selected passage. PDF
selections are for Ask only. Select the LaTeX source to request changes.

Use **Copy reply** for the original Markdown and LaTeX or **Copy code** for a
single code block. Messages and expanded tool outputs have their own copy buttons.
For part of a reply, select text and press **⌘C** or right-click and choose **Copy**.

### Review agent edits

Use the mode selector next to the model name in Write. Click the model name to change
the OpenRouter model or reasoning level. Each new chat starts in **Agent**.

- **Ask** reads project text and researches the selected sources without making edits.
- **Agent** shows proposed text changes before applying them. Red lines are removals and
  green lines are additions. Accept the proposal, reject it, or press Esc to reject.
  The choice covers the displayed change, including all its hunks. A changed file needs
  a fresh proposal. Accepted edits retain the usual Undo controls.
- **Auto** allows direct edits, compilation, conversions and Word editing.

### Shell permissions

Use **Settings → Shell** to set command access for this writing folder. Default
keeps guarded commands in Auto only. Off disables shell commands. Ask always
stays read-only. Clear any highlighted passage to use the shell.

**Listed commands** allows matching programs in Agent and Auto without a prompt.
Add a row for each command. For example, `git status *` allows any trailing arguments,
and `vale *.tex` accepts one matching argument. Listed commands run directly with
literal arguments. A permitted program may itself execute other commands.
Use the preview to check a command without executing it.

**Full access** or a single `*` row allows arbitrary Bash commands in Agent and Auto
without the action guard or edit review. The folder is the starting directory.
Commands run with your account's permissions, including network access and writes
outside the folder. Undo cannot reverse all command effects. Changes apply to new
turns. A running command must be stopped separately.

Open **Settings → API keys** in any desktop view to save, replace or remove
your OpenRouter key. It is encrypted on this device using Electron safeStorage.
Pi and its command guard use the saved key on their next request. If no key
is saved, they use `OPENROUTER_API_KEY` from the launch environment when available.

All three Write modes can inspect SQLite files inside the writing folder with
`sqlite_query`. For example, ask “List the titles in .repowise/wiki.db”.
The tool supports `.tables`, `.schema`, schema inspection and single read-only
queries. Each query has a 10-second deadline and a 2 MiB result limit.
The agent can request smaller pages if a result is too large.

### Research in Write

In the agent panel, keep **Research in** set to **Literature**. Choose one source
under **Document**, or type `@` followed by part of a title, author, citation key
or document ID and select a literature result. The selection stays in that open
chat until you choose **All literature** or another source. Project files in the
same menu still attach as files.

Keyword and hybrid searches run within the selected document. Ask for exact
wording with source line numbers, or ask the agent to insert a verified quotation.
The quote tool checks the retrieved passage and bibliography key before insertion.
The pin scopes literature retrieval. The agent can still access the writing folder
and earlier messages in your conversation.

The agent’s **Research in** picker defaults to Literature. Choose a connected LanceDB table for
corpus questions. This choice applies to new tool requests in the next turn. Earlier messages remain in
the chat. Start a fresh chat for independent work. Switching sources never copies or embeds articles
in the literature index.

For example, select **Corpus Presse** and ask “By year, how many retained French articles in L’Écho
d’Alger mention Algérie? Show the denominator.” Counts cover the full filtered set. Matches count each
record once when the title or body contains the phrase, ignoring case and accents. The denominator
uses the same publication, language and date filters before the phrase. Exact dates exclude undated
articles. Other connected tables support keyword counts and retrieval by ID. Individual examples use
`corpus:<source>:<record ID>`, the same reference as Reader’s **Copy reference**.

**Open in NLP** carries Reader’s applied keyword, publication, year and language filters to NLP.
Choose records or select all matches before running analysis.

For literature, the agent’s quotation tool checks the source passage and bibliography key, including
title and year conflicts. Ordinary text edits can raise warnings for missing evidence. These checks
cannot establish whether a source supports an interpretation.

In the active LaTeX or Markdown tab, **Review next** selects each citation problem.
Red flags a missing or duplicate project key or conflicting metadata. Amber asks for manual review.
Blue links a key to a source without judging the claim. Green means the quotation matches the indexed
text after whitespace, line-break hyphenation and typographic punctuation normalization. Click a green
highlight for the matching passage. Save bibliography changes and use **Recheck** after reindexing.
For automatic quotation checks, place a single citation directly after the quote, for example
`\enquote{quoted words}\parencite{key}` or `"quoted words" [@key]`.

## NLP and BERTopic

In **NLP**, choose a paper sample, or check documents in a single collection or LanceDB corpus.
Changing filters clears the selection. **Select all** includes every matching record across pages.
**Preview text** shows a sample before language normalization. New fits run locally without writing
to the source. **Export JSON** includes the selection, model output and example excerpts.

Topic modeling defaults to the app’s Python interpreter. To supply another worker, point
`~/.config/zapiski/topic-python.txt` (one executable path) or
`ZAPISKI_TOPIC_PYTHON` to a Python 3.10 environment with `requirements-topics.txt` installed.
Saved results come from the original `outputs/stance/decision-models/topic_exploration_*` JSON files
beside the LanceDB directory. They are labeled separately from new fits.

- **Table 1** reconstructs the 11,581 selected articles, preserving the prediction table order and
  excluding the later 1940–44 Al-Saada supplement. The fit uses separate French and Arabic models.
- **Vichy period** groups the 1940–44 sample by publication. Both presets check publication counts
  against the saved analysis before fitting.
- Corpus Presse fits use stored Qwen3 Embedding 8B vectors, UMAP, HDBSCAN, BM25-weighted class TF-IDF,
  and centroid reassignment. BERTopic 0.17.4 skips the configured MMR step without a word embedding model.
- For literature and other text tables, choose a language. The worker extracts prose, embeds nonoverlapping
  180-word passages with Zapiski’s local model, and applies BERTopic. Small selection mode lowers the
  clustering and keyword thresholds. Those results are exploratory.

## Paper names (`zapiski meta`)

Each document gets a clean label (`Family 2022 — Title`) from, in order: its BibTeX entry, a DOI or arXiv id (Crossref, arXiv), a title search on OpenAlex (accepted only at high title similarity), and finally what parsing found. `zapiski update` resolves new or changed documents; offline it keeps the parsed name and reports what is unresolved.

```bash
zapiski meta                       # resolve documents not yet resolved
zapiski meta --refresh             # resolve every document again (manual overrides are kept)
zapiski meta --set REF title="…" creators="A; B" year=2022 doi=10.1017/…   # record a manual override
```

Looked-up titles are stripped of HTML markup; BibTeX TeX quotes become typographic quotes.

## Reader

The Reader renders each document's Markdown (footnotes, tables, links) with its source line numbers kept, so `#docid:line` opens at that line. Web links open in the system browser; relative links never navigate the app window.

## Environment

- `ZAPISKI_BIN`: path to the `zapiski` executable the desktop app starts (default: found on PATH / the usual tool locations).
