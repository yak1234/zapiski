# Zapiski: rename qmd-next, clean paper names, rendered Markdown

Date: 2026-12-13. Branch `zapiski` (from `lancedb` at 187d7b8). Status: approved by the user ("1 … do it asap … work independently … go").

## Why

There are three `qmd`s on the Mac: the user's tool (`~/.local/bin/qmd`, qmd-next), the original npm QMD 2.8.3 (`/opt/homebrew/bin/qmd`, plus a copy in the citation-verify skill's `package.json`, plus the Claude QMD plugin whose skill documents the original's features). They share `~/.config/qmd` and `~/.cache/qmd`. It is never obvious which one runs. The user's tool gets its own name, **Zapiski**, everywhere. While doing it, the app must be usable day to day: papers listed with clean names like Zotero shows them, and documents rendered as Markdown, not raw lines.

## Goals

1. **Rename (approach 1, chosen by the user).** Python package `zapiski` (was `qmd_next`), distribution `zapiski`, command `zapiski`, MCP server name `zapiski`, desktop app `Zapiski.app`, env vars `ZAPISKI_*` (was `QMD_*`), folders `~/.config/zapiski`, `~/.cache/zapiski`, project-local `.zapiski/`, store `zapiski.lancedb`, URI scheme `zapiski://` in output. The user's tool no longer answers to `qmd`.
2. **Stable.** Every subcommand, flag and JSON key stays as it is (only the scheme in `file`/path values changes from `qmd://` to `zapiski://`). Input still accepts `qmd://…` links and old `#docid`s, so notes and reports that already contain them keep resolving. citation-verify keeps working (its calls switch to `zapiski`). The search parity test still passes (scheme-normalised comparison).
3. **Clean paper names like Zotero.** Each document gets clean metadata: title (proper case as published, no file artefacts like `2406.12480`, `∗`, all-caps), creators (family names), year, container (journal/venue/publisher), DOI/arXiv id when known. Shown everywhere a person reads a document name: app library list, reader header, search results, CLI human-readable output. Label format: `Asseraf 2019 — Electric News in Colonial Algeria`; two creators `Rao & Callison-Burch 2026 — …`; three or more `Mets et al. 2024 — …`; no year `Abitbol n.d. — Histoire du Maroc`.
4. **Rendered Markdown in the reader.** Headings, paragraphs, emphasis, lists, block quotes, tables, footnotes, links, code, Arabic right-to-left — rendered properly, while keeping line numbers in the gutter, `#docid:line` jumps and the highlighted target line.

## Non-goals

- Removing the original npm QMD, its Claude plugin or its copy in citation-verify's `package.json` (the user hasn't decided; asked separately).
- Changing the Markdown source files. Metadata is stored in the index, never written into the user's files.
- Merging or pushing; Part 2+ features (PDF conversion, Ask, Lasso, Cards, newspapers).

## Anti-goals

- Breaking citation-verify, old `qmd://` links, old docids, or the migrated index.
- A `qmd` alias for the new tool (it would keep the confusion alive).
- Guessing metadata silently: every resolved field records where it came from; low-confidence lookups are not applied.
- Truncating text or adding fallbacks the user can't see.

## Constraints

- Global constraints from Part 1 still bind (never shorten text, no silent fallbacks, test first, one commit per task, never push, `uv add` for packages and say so).
- Remote APIs are fine (user, 2026-12-12). Paper titles/DOIs sent to public metadata services are not personal data; no user details go in requests (generic User-Agent, no email).

## Approaches considered (rename)

1. **Full rename with a one-time data move** — chosen.
2. Rename plus a forwarding `qmd` alias — rejected: `qmd` would still mean two tools.
3. Rename names only, keep `~/.cache/qmd` — rejected: still shares folders and files with the original.

## Design

### Rename
- `git mv src/qmd_next src/zapiski`; all imports, `pyproject.toml` (`name = "zapiski"`, script `zapiski = "zapiski.cli:main"`), tests, README, desktop.
- Config: `ZAPISKI_CONFIG_DIR` (default `~/.config/zapiski`), `ZAPISKI_CACHE_DIR` (default `~/.cache/zapiski`), `ZAPISKI_DB_PATH` (legacy SQLite path for `migrate --from` default), `ZAPISKI_EMBED_MODEL`, `ZAPISKI_RERANK_MODEL`, `ZAPISKI_DAEMON_IDLE_SECS`. `QMD_*` env vars are not read (they belong to the other tool).
- Store file `zapiski.lancedb` (named index `<name>.lancedb` unchanged). Project-local `.zapiski/`.
- Output scheme `zapiski://col/path`. `find_document`, `filter_sql` doc filters, `get`, MCP `get`/`multi_get`, server `/api/document` accept both `zapiski://` and `qmd://`.
- Server ready marker `ZAPISKI_SERVE_READY`. MCP server advertises name `zapiski`, instructions say "Zapiski".
- `zapiski migrate --from PATH` unchanged; default `--from` is `ZAPISKI_DB_PATH` or `~/.cache/qmd/index-v2.sqlite` (the legacy file stays where the old tool wrote it).
- Parity test: compare `file` values with the scheme stripped (`qmd://x` ≡ `zapiski://x`); baseline unchanged.

### Home move and switch-over (done by the controller after tests pass, every step reversible)
1. `~/.config/zapiski/index.yml` ← copy of `~/.config/qmd/index.yml` (original left for the npm tool).
2. `~/.cache/zapiski/zapiski.lancedb` ← `mv ~/.cache/qmd/qmd.lancedb` (the npm tool never used it).
3. `~/.cache/zapiski/models/` ← hard links (same disk, no extra space) of the embedding and reranker GGUFs and their `.etag` files, so both tools keep working.
4. `uv tool uninstall qmd-next`; `uv tool install --editable <repo>` → `~/.local/bin/zapiski`.
5. Claude: add user-scope MCP server `zapiski` → `~/.local/bin/zapiski mcp`. citation-verify (`~/.claude/skills/citation-verify`): `verify_citations.py` calls `zapiski`, skill text says Zapiski. Memory file updated.
6. Rebuild Zapiski.app with @electron/packager into `~/Applications/Zapiski.app`; remove `~/Applications/QMD.app`. Screenshot check: "32 documents · index OK", clean names, rendered Markdown.

### Clean paper metadata
- New `metadata.py`. For each document, resolve in this order, recording `meta_source` per document:
  1. Linked BibTeX entry (already in `bib_entries`): title, authors, year, venue/publisher, DOI. Source `bib`.
  2. Identifier lookups when the file or its front matter/first page carries a DOI or arXiv id: Crossref (`api.crossref.org/works/{doi}`), arXiv (`export.arxiv.org/api/query?id_list=`). Source `crossref` / `arxiv`.
  3. Title search on OpenAlex (`api.openalex.org/works?search=`) using the current title + first author; applied only when the normalised title similarity ≥ 0.9 and, if a year/author is known, they agree. Source `openalex`.
  4. Otherwise keep what parsing found, cleaned (strip `∗`, trailing ids, file-name artefacts; all-caps → title case). Source `parsed`.
- Store in `documents`: `meta_title`, `meta_creators` (list of family names, in order), `meta_year`, `meta_container`, `meta_doi`, `meta_arxiv`, `meta_source`, `meta_checked_at`, plus `label` (formatted per Goal 3). Original `title`/`authors`/`year` columns stay as parsed (search still indexes the original title; `meta_title` is added to the title search field so either finds the paper).
- `zapiski meta [--refresh] [--doc REF]` resolves missing metadata (or all with `--refresh`), printing each document's label and source; `zapiski meta --set REF title=… creators="A; B" year=…` records a manual override (source `manual`, never overwritten by lookups). `zapiski update` resolves metadata for new/changed documents; network failure prints a warning naming the documents left unresolved (not silent) and the document keeps its parsed label.
- API: `/api/collections/{name}/documents`, `/api/document`, search hits gain `label` and `meta` (added keys only). CLI `--format json` keys unchanged (citation-verify); human-readable CLI output shows the label.

### Rendered Markdown in the reader
- Vendor `markdown-it` (pinned version, plus `markdown-it-footnote`) into `src/zapiski/ui/vendor/`, no CDN (the app works offline).
- Render from the full document text; use markdown-it token `map` to put `data-line-start`/`data-line-end` on every block; gutter shows the starting line number per block; `#docid:line` scrolls to the block containing the line and highlights it; search-hit "Open" does the same. Raw HTML in Markdown disabled (escaped). Blocks with Arabic get `dir="auto"`.
- Copy reference uses the label + `#docid:line`.

## Left to the builder
- Exact title-case rules for all-caps titles; exact text cleaning patterns (tested on the 32 real titles).
- Request pacing/timeouts for the metadata APIs (polite, sequential, with clear errors).

## Testing
- Unit tests for each rename surface (env vars, paths, scheme in/out, MCP name, ready marker).
- Metadata: label formatting table, cleaning cases from the real titles (`2406.12480`, `LABEL SUPERVISED LLAMA FINETUNING∗`, `AndysiMac`), resolver order with HTTP stubbed, similarity gate, manual override wins, network failure is reported.
- Reader: JS rendering checked via the desktop screenshot hook plus a server test that serves the vendored files.
- Full suite + parity (scheme-normalised) pass; real store migrated/moved and checked with `zapiski status`.
