# qmd-next (v3.0.0)

Chunk-first, BibTeX-aware local literature & Markdown hybrid search CLI backed by SQLite FTS5 (`unicode61 remove_diacritics 2` + `trigram`), BLAS cosine search, and a lazy Metal `llama-server` Unix-socket daemon (`EmbeddingGemma-300M` + `Qwen3-Reranker-0.6B`).

## Key Architectural Upgrades over Upstream QMD

- **Chunk-first relational SQLite schema** (`documents` → `sections` → `chunks` → `chunk_embeddings` with `ON DELETE CASCADE` and FTS5 triggers — 0 orphaned chunks by design).
- **Language-neutral FTS5 + OCR typo fallback**: `unicode61 remove_diacritics 2` (no English Porter stemmer mangling French/Arabic) + `trigram` FTS5 fallback (catches OCR typos like `*UEcho d'Alger*`).
- **Structure & provenance**: recovers Readwise empty ATX & Setext headings, classifies chunks into `body`, `footnote`, `bibliography`, `index`, and `frontmatter`, tracks PDF page numbers, and auto-links `refs.bib` citekeys.
- **Warm Metal Unix-socket daemon**: auto-spawns local `llama-server` instances on `~/.cache/qmd/run/{embed,rerank}.sock` with `flock` concurrency safety (safe under `citation-verify`'s 4-way `ThreadPoolExecutor`) and idle sleep.
- **Ergonomic, 100% backward-compatible CLI**: supports all legacy QMD commands and `citation-verify` JSON/passage contracts alongside clean typed flags (`--intent`, `--lex`, `--vec`, `--no-footnotes`, `--no-bib`, `--doc`, `--per-doc`, `--fuzzy`, `--json`, `--jsonl`).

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
