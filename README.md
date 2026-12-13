# qmd-next (v3.1.0)

Chunk-first, BibTeX-aware local literature & Markdown hybrid search CLI backed by one LanceDB store (BM25 full-text search on diacritic-folded text + a 3-gram index for OCR typos, cosine vector search), and a lazy Metal `llama-server` Unix-socket daemon (`EmbeddingGemma-300M` + `Qwen3-Reranker-0.6B`).

## Key Architectural Upgrades over Upstream QMD

- **Chunk-first LanceDB store** (`documents` → `sections` → `chunks`, each chunk row carrying its text, metadata and 768-dim vector; `qmd status` reports orphans, expected 0).
- **Language-neutral BM25 + OCR typo fallback**: word indexes on diacritic-folded copies of title, heading path and text (no English stemmer mangling French/Arabic; Arabic shadda/harakat removed) + a 3-gram index on the raw text (catches OCR typos like `*UEcho d'Alger*`).
- **Structure & provenance**: recovers Readwise empty ATX & Setext headings, classifies chunks into `body`, `footnote`, `bibliography`, `index`, and `frontmatter`, tracks PDF page numbers, and auto-links `refs.bib` citekeys.
- **Warm Metal Unix-socket daemon**: auto-spawns local `llama-server` instances on `~/.cache/qmd/run/{embed,rerank}.sock` with `flock` concurrency safety (safe under `citation-verify`'s 4-way `ThreadPoolExecutor`) and idle sleep.
- **QMD-compatible CLI**: the upstream QMD 2.8.3 commands and flags agents rely on (`search`, `vsearch`, `query`, `get`, `multi-get`, `--format cli|json|csv|md|xml|files`, `--full-path`, `--explain`, line-range suffixes) and the `citation-verify` JSON/passage contracts, plus typed flags (`--intent`, `--lex`, `--vec`, `--hyde`, `--no-footnotes`, `--no-bib`, `--doc`, `--per-doc`, `--fuzzy`). Not implemented: upstream's LLM query expansion, `--filter` / `collection metadata` (from QMD releases after 2.8.3), and `mcp --http`.
- **MCP server on the same index**: `qmd mcp` (stdio) exposes `query`, `get`, `multi_get`, `status` with upstream's argument names, adding `citekey`, `page`, `kind` and `section` to each hit.
- **Nothing is silently shortened**: chunks are capped at 2,200 chars by splitting (never cutting) over-long lines, so every chunk fits EmbeddingGemma's 2,048-token window; text sent to the embedder and reranker is never clipped. An input the model rejects fails loudly with its chunk id. `get` without a count reads to the end of the file; `multi-get -l` and `--max-bytes` state what they left out.

## Common Commands

```bash
# Sync .md + standalone .pdf files and link refs.bib citekeys
qmd update --embed

# Fast chunk-level BM25 with OCR trigram fallback
qmd search "L'Écho d'Alger" --fuzzy --no-footnotes

# Hybrid search with typed flags (warm Metal embedder + Qwen3 reranker)
qmd query "founding and ownership of Al-Umma newspaper" \
  --intent "Colonial Algerian Arabic press history" \
  --lex "Al-Umma Abu al-Yaqdhan" \
  --no-footnotes --no-bib --per-doc 2

# Filter to a single source by BibTeX citekey
qmd query "circulation of L'Echo d'Alger" --doc gosnell2002politics

# Retrieve exact passage by #docid, citekey, or qmd:// URI
qmd get "gosnell2002politics:4130-4146"

# Health, stats, and daemon control
qmd status
qmd doctor
qmd daemon status
qmd daemon stop
```

## Development

Source lives in `~/Documents/qmd` (git). `qmd` on PATH is an editable `uv tool` install of this folder, so code edits take effect immediately.

```bash
cd ~/Documents/qmd
uv run --with pytest pytest -q        # test suite (no models needed)
uv add <package>                      # new dependency, then:
uv tool install --editable . --force  # refresh the installed `qmd` tool env
```

- Config: `~/.config/qmd/index.yml` (or a project-local `.qmd/`).
- Changing the chunker means re-parsing: `qmd update -f`. Changing the embedder or the text it sees means `qmd embed -f`. No manual backup is needed first (see Storage).
- Write the failing test first; one commit per change.

## Storage

- The index is one LanceDB store: `~/.cache/qmd/qmd.lancedb` (or `.qmd/qmd.lancedb` for a project-local index). The CLI, MCP server and desktop app all read and write it.
- **Versions.** Every write is recorded as a numbered store version. `qmd versions` lists them (version, time, operation, tags); `qmd versions --restore <N>` puts every table back to version `N` and records that as a new version. Forced rebuilds (`update -f`, `embed -f`, `migrate --force`) and collection renames tag the state before they write (`rebuild-…`, `pre-rename-…`), and tagged versions are never pruned. `qmd cleanup` compacts the store and prunes untagged versions older than 30 days. Because of this, no manual backups are needed.
- **Migrating from the SQLite index.** `qmd migrate` copies the old `~/.cache/qmd/index-v2.sqlite` (or `--from <path>`) into the store without re-parsing or re-embedding: documents, sections, chunks, vectors and BibTeX entries as stored, and each document's old `#docid` kept as an alias, so old links still resolve. It refuses a store that already has documents unless `--force` (which tags the store first and says how many documents it removed). If a write fails, the error names the exact recovery command (`qmd versions --restore <N>` or `qmd migrate --force`).
- The SQLite file is only read (opened with `mode=ro`), never written or deleted. For a database in WAL mode, SQLite may create `-shm` / `-wal` sidecar files next to it even on a read-only open; the main database file is never written. Delete the SQLite file yourself once you no longer need it.

## Desktop app

`desktop/` is an Electron app over the same index. It starts `qmd serve --port 0` (a local API and UI bound to
127.0.0.1) and opens it in a window: Reader, Search (keyword, meaning, hybrid with score breakdown) and
Collections (add a folder by picker or drag and drop, update, embed, with live progress).

```bash
cd desktop && npm install   # once
npm start
```

`qmd serve` alone serves the same UI at http://127.0.0.1:7700 in a browser (no folder picker there).
