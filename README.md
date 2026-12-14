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

## Development

Source lives in `~/Documents/zapiski` (git). `zapiski` on PATH is an editable `uv tool` install of this folder, so code edits take effect immediately.

```bash
cd ~/Documents/zapiski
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

`desktop/` is an Electron app over the same index. It starts `zapiski serve --port 0` (a local API and UI bound to
127.0.0.1) and opens it in a window: Reader, Search (keyword, meaning, hybrid with score breakdown) and
Collections (add a folder by picker or drag and drop, update, embed, with live progress).

```bash
cd desktop && npm install   # once
npm start
npm run package   # builds desktop/out/Zapiski-darwin-arm64/Zapiski.app (git-ignored)
```

`zapiski serve` alone serves the same UI at http://127.0.0.1:7700 in a browser (no folder picker there).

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
