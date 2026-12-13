# qmd-next (v3.1.0)

Chunk-first, BibTeX-aware local literature & Markdown hybrid search CLI backed by SQLite FTS5 (`unicode61 remove_diacritics 2` + `trigram`), BLAS cosine search, and a lazy Metal `llama-server` Unix-socket daemon (`EmbeddingGemma-300M` + `Qwen3-Reranker-0.6B`).

## Key Architectural Upgrades over Upstream QMD

- **Chunk-first relational SQLite schema** (`documents` → `sections` → `chunks` → `chunk_embeddings` with `ON DELETE CASCADE` and FTS5 triggers — 0 orphaned chunks by design).
- **Language-neutral FTS5 + OCR typo fallback**: `unicode61 remove_diacritics 2` (no English Porter stemmer mangling French/Arabic) + `trigram` FTS5 fallback (catches OCR typos like `*UEcho d'Alger*`).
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

- Index: `~/.cache/qmd/index-v2.sqlite`; config: `~/.config/qmd/index.yml` (or a project-local `.qmd/`).
- Changing the chunker means re-parsing: `qmd update -f`. Changing the embedder or the text it sees means `qmd embed -f`. Back up the index first (`sqlite3 index-v2.sqlite ".backup …"`).
- Write the failing test first; one commit per change.

## Desktop app

`desktop/` is an Electron app over the same index. It starts `qmd serve --port 0` (a local API and UI bound to
127.0.0.1) and opens it in a window: Reader, Search (keyword, meaning, hybrid with score breakdown) and
Collections (add a folder by picker or drag and drop, update, embed, with live progress).

```bash
cd desktop && npm install   # once
npm start
```

`qmd serve` alone serves the same UI at http://127.0.0.1:7700 in a browser (no folder picker there).
