# QMD on LanceDB, and the rest of the app

Date: 2026-12-12. Repo: `~/Documents/qmd` (qmd-next 3.1.0, Python, editable `uv tool` install).

## Why

QMD is the user's own research tool: a place to read, search, reference and run tests on their literature
(and, later, newspapers), separate from the Corpus Presse project's data. It already works as a CLI, an MCP
server and a desktop app (`QMD.app`, Electron over `qmd serve`). The user wants:

1. One store for everything, and that store is **LanceDB**. No SQLite, no second engine.
2. PDFs converted well enough that tables are right and pages can be circled (Lasso).
3. The features designed on the canvas (https://claude.ai/artifact/ESBTfJecwsjzHDw8SLd1zY): Ask, Citation
   check, Lasso, Cards with Anki export. Kindle export is **out** for now.

Implementation is done by subagents, one part at a time, each part tested before the next starts.

## Goals

- Every existing qmd behaviour keeps working on LanceDB: `search`, `vsearch`, `query` (with lex/vec/hyde,
  intent, explain, per-doc, min-score, kind filters and weights, OCR-typo matching, diacritic folding), `get`
  with `:from:count`, `multi-get` in all formats, `ls`, `status`, `update`, `embed`, `collection
  add/remove/rename/show/list`, `context`, `mcp`, `serve`. Same command names, flags and JSON output shapes.
- The existing index is moved over once **without re-embedding** (5,792 chunks, EmbeddingGemma-300M vectors).
- PDFs enter QMD through one conversion step (Indra for pages, Surya for tables) that produces the indexed
  Markdown and a page map (page images, every line and block with its box).
- Newspapers can be added as a source inside QMD's own LanceDB.
- The app gains Ask, Citation check, Lasso and Cards/Anki screens.

## Non-goals

- Kindle export.
- Changing the Corpus Presse project's `corpus.lancedb`. QMD never writes to it.
- An HTTP MCP transport, LLM query expansion, metadata `--filter` (upstream qmd 2.8.3 ignores it too).

## Anti-goals (would make this a failure even if it runs)

- **Shortening or dropping text** anywhere: chunks, embedding inputs, rerank inputs, OCR output, Ask context.
  The no-truncation guarantees in the README stay true. A chunk that cannot be embedded is reported by id,
  never cut. (User rule: no reductions without asking.)
- **Silent fallbacks.** No "if model X fails use Y" paths. A failure is an error the user sees.
- **Inventing requirements** the user did not ask for (e.g. "nothing leaves this computer"). Remote APIs
  (OpenRouter, TypeSafe) are fine.
- Breaking `citation-verify`: `~/.claude/skills/citation-verify/verify_citations.py` shells out to
  `qmd search … --format json`, `qmd query … --format json` and `qmd get "<docid>:<from>:<n>" --no-line-numbers`.
  Those outputs must stay byte-compatible in shape.
- Search quality getting worse. The current results on the real index are the baseline.

## Constraints

- Python, uv. Missing packages are installed with `uv add` (then `uv tool install --editable . --force`),
  and what was installed is said. Never a reason to substitute a method.
- LanceDB is the store. The machine already uses `lancedb 0.39.0` / `pylance 14.0.2` in the corpus project;
  use a current release of the same line.
- Local models stay as they are: EmbeddingGemma-300M (embed) and Qwen3-Reranker-0.6B (rerank) in
  `llama-server` daemons on Unix sockets (`daemon.py`). Chunker limits stay (TARGET 1400, MAX 2200,
  OVERLAP 220 chars).
- LLM for Ask and card drafting: **DeepSeek on OpenRouter** (`deepseek/deepseek-v4.1-flash-1017`, the user's
  default), key from Doppler. Never assume Claude models.
- Jev for Citation check: TypeSafe (`typesafe-sdk`), `TYPESAFE_API_KEY` from Doppler.
- Test first, one commit per change, nothing pushed unless asked.
- The Electron app keeps launching `qmd serve --port 0` and reading `QMD_SERVE_READY <url>`.

## Approaches considered

| | What | Trade-off |
|---|---|---|
| **A. Everything in one LanceDB (chosen)** | Literature, page maps, newspapers, cards in one LanceDB dataset under QMD's cache dir | One engine, built-in version history (replaces manual backups), real vector indexes for large tables, columnar filters. Cost: rewrite the storage layer and rebuild keyword search on LanceDB's full-text index. |
| B. SQLite for literature + LanceDB for newspapers | Keep today's index, add LanceDB beside it | Less rewrite now, but every search merges two engines and there is no single history. User rejected: "no need for two engines". |
| C. Stay on SQLite, add sqlite-vec | | Doesn't match the user's choice of LanceDB. Dropped. |

PDF conversion: Surya alone takes 63 s/page on this Mac (7 h for a 400-page book). Indra alone takes ~1 s/page
but splits wrapped table cells into extra rows (measured on TypedBench Table 1; line spacing is uniform, so
geometry cannot repair it). **Chosen: Indra for every page, Surya re-reads only the table areas Indra finds**
(3.9 s for that table, output exactly right). Not a fallback: each model does a different job, every time.

## Design

### 1. Storage: LanceDB (replaces `db.py` and all SQL)

One LanceDB database at `$QMD_CACHE_DIR/qmd.lancedb` (default `~/.cache/qmd/qmd.lancedb`; project-local
`.qmd/qmd.lancedb` when `qmd init` was used). Tables:

- `documents`: one row per file. Today's columns (collection, rel_path, abs_path, docid_short, source_type,
  sha256, mtime_ns, size_bytes, title, citekey, authors, year, page_count, line_count, raw_text, updated_at).
- `sections`: heading tree per document (today's `sections` columns).
- `chunks`: one row per chunk: chunk_id, doc_id, collection, section path, kind, line_start, line_end,
  char_start, char_end, page, text, title, heading_path, plus `vector` (float32, 768 for EmbeddingGemma) and
  `embed_model`. Vectors live in the chunk row, so a document delete removes them with it (no orphans).
- `bib_entries`: as today.
- `pages` (new, part 2): doc_id, page number, image (PNG bytes or a path to a cached PNG; builder's call),
  width, height, dpi.
- `page_blocks` (new, part 2): doc_id, page, block id, label (Text, Table, Caption, SectionHeader, Equation,
  …), bbox, reading order, text/HTML, the Markdown line range it became.
- `articles` (new, part 3): newspaper articles, see below.
- `cards` (new, part 6).

Documents get a **stable id** that does not change when the file's bytes change or a PDF is reconverted:
derived from collection + relative path (without extension, so `x.pdf` replacing its twin `x.md` keeps the
id). `docid_short` (`#abc123`, shown everywhere today) becomes a hash of that stable id; the content sha256
stays as a separate column for change detection. Saved references (cards, Ask answers, citation verdicts)
store docid + line **and** the quoted text, so a reference can be re-found after line numbers shift.
`qmd migrate` keeps today's docids resolvable as aliases. (User approved stable ids: proposal, see end.)

Keyword search on LanceDB full-text indexes, built to reproduce today's behaviour, including today's column
weights (FTS5 indexes title 4.0, heading_path 2.0, text 1.0: `db.py:78`, `search.py:235`):
- a word index with accent/diacritic folding and lowercasing, **no English stemming or stop words**
  (the corpus is French, Arabic and English);
- an n-gram (trigram) index for the OCR-typo fallback that FTS5 trigram gives today;
- phrase queries and `-negation` as `query_parser.py` supports today.
Verified on lancedb 0.39.0 against a copy of the real 5,792 chunks (probe scripts in the session scratchpad,
results summarised here):
- several FTS indexes on one column work (a word index `text_idx` and an n-gram index `text_ng_idx`, named
  explicitly), plus separate indexes on `title` and `heading_path`; `MultiMatchQuery(q, [title, heading_path,
  text], boosts=[4, 2, 1])` gives the weighted match;
- word index settings that work: `base_tokenizer="simple"`, `stem=False`, `remove_stop_words=False`,
  `ascii_folding=True`, `lower_case=True`, `with_position=True` (needed for phrases). "Écho d'Alger" and
  "Echo d Alger" return identical results; Arabic words are found;
- a plain multi-word query is OR. Strict AND needs `MatchQuery(q, col, operator="AND")`;
- `PhraseQuery` works ("war of the waves");
- fuzzy matching (`MatchQuery(..., fuzziness=1|2)`) is **case-sensitive on the query**: "Badls" finds
  nothing, "badls" finds Badis. qmd must lowercase (and fold) query terms itself. Fuzzy matching is the
  better OCR-typo path; the n-gram index on its own returned unrelated chunks for "Badls" (today's FTS5
  trigram also finds nothing for it). Use both and measure;
- `where(..., prefilter=True)` works with FTS; latency ~1.2 ms per keyword query;
- rows added after an index build are still searched (unindexed scan) until `optimize()` folds them in;
- every write is a new version; score columns differ: `_score` (FTS), `_distance` (vector),
  `_relevance_score` (hybrid).
Strict-AND then relaxed-OR then trigram/fuzzy, BM25 scoring, RRF fusion, kind weights (body 1.0, footnote 0.72,
frontmatter 0.55, bibliography 0.45, index 0.35), rerank blend 0.76·rerank + 0.24·rrf, overlap dedup: all as
in `search.py` today. Vector search: LanceDB vector search (flat is fine at 5,792 chunks; create an index when
a table is large). Writes create LanceDB versions; `update -f` / `embed -f` no longer need manual backups,
and `qmd status` shows the current version. Version retention: keep 30 days, and tag a version before every
full rebuild or newspaper re-import (tagged versions are never pruned); `qmd versions` lists and restores.
`optimize()` runs after each update/embed/import (compaction + folding new rows into indexes). (Proposal.)

**Migration:** `qmd migrate` reads `index-v2.sqlite` and writes the LanceDB tables, copying vectors as they
are. After migration, every command uses LanceDB only; the SQLite code and file are no longer used (the file
is left on disk for the user to delete).

**Parity check (acceptance):** the existing 66 tests pass on LanceDB (adapted only where they read SQLite
directly), and a recorded set of real queries returns **the same first result and the same top-3 set**
(order within the top 3 may differ, since LanceDB's BM25 differs from FTS5's) before and after migration:
"L'Écho d'Alger", "Al-Umma", "Ben Badis Shihab", the radio-war structured query, an OCR-typo query, and a
`get` of `#55cb55:8274:22`. citation-verify's three calls return the same JSON shape.

### 2. PDF conversion: Indra + Surya tables

`qmd convert <pdf…>` and, automatically, `qmd update` for PDFs in a collection:
1. Indra (`indra-ocr==1.2.0`, `mode="ocr"`, math on) reads every page: lines with boxes, blocks with labels,
   reading order, Markdown, inline LaTeX.
2. For each block Indra labels as a table, Surya (`surya-ocr`, `RecognitionPredictor`) re-reads the table
   crop at the same DPI; Surya's HTML table replaces Indra's in the Markdown and in `page_blocks`.
3. Output: the Markdown that gets chunked and indexed (with `<!-- page N -->` markers as today), plus `pages`
   and `page_blocks` rows.

The 12 PDFs in `algerian_literature` each already have a Markdown twin. Conversion **replaces** those twins'
role: the PDF becomes the source and the old `.md` twin is no longer indexed (builder: decide how to pair
and skip twins; do not delete the user's files). Markdown-only documents (20) are unchanged.

Speed measured on this Mac: Indra ~1 s/page (30 pages in 12.7 s), Surya 3.9 s per table crop.

Exact setup that produced the correct table (TypedBench, page 4, Table 1): page rendered with pypdfium2 at
200 dpi (`render(scale=200/72)`, the DPI Indra's boxes are in), cropped to Indra's table block box padded by
~20 px, then `RecognitionPredictor(SuryaInferenceManager())([crop])`; the result's block labelled `Table`
carries the HTML table (`block.html`), math as `<math>…</math>`. Indra: `indra_ocr.load(mode="ocr")`
(math on), JSON per page has `lines` (box, text, conf), `blocks` (label, bbox, text) and `markdown`.

### 3. Newspapers in QMD's own LanceDB

`qmd newspapers import --from <lancedb path> --table articles` copies articles (text, metadata, newspaper,
language, dates, pages, block boxes, and the existing Qwen3-Embedding-8B 4,096-dim vectors) into QMD's
`articles` table. Re-runnable; it never writes to the source. Newspapers are also searchable from the CLI
and MCP through a separate `--source newspapers` flag / `source` argument; without it, every command's output
is unchanged (citation-verify depends on that). In the app, "Newspapers" sits next to the
collections: search by meaning (query embedded with `qwen/qwen3-embedding-8b` on OpenRouter, same model as
the stored vectors), by keyword (per-language full-text index; the corpus's own FTS index covers 0 of 267,505
rows and uses English stemming, so it is not reused), filtered by newspaper, language and date. The reader
shows the article (Arabic right to left) with newspaper, date and page. Page images for articles: see Open
questions.

### Agent runtime: Pi Durable

Ask, Lasso questions and card drafting run as agents on **Pi Durable** (`@earendil-works/pi-durable`,
TypeScript, experimental: pin the version in `desktop/package-lock.json`), in the Electron app's Node side.
- Model: DeepSeek through pi-ai's OpenRouter provider (key from Doppler, passed to the app's environment).
- Tools are TypeScript functions that call `qmd serve`'s local API: search (literature and newspapers), get a
  passage, multi-get, list documents, page blocks for a region, verify a quote against a passage. Pi's
  built-in coding tools (read/write/edit/bash) are **off**.
- Pi Durable keeps its own run journal (crash checkpoints) in **its own SQLite file** under QMD's cache dir.
  This was the user's decision: keep them separate. Everything the user reads or reuses (final answers with
  citations, notes, card drafts, lasso questions, citation verdicts) is written by QMD's code into LanceDB
  when a run finishes. No LanceDB storage adapter for Pi Durable.
- Builder must verify Electron's bundled Node provides `node:sqlite` (Pi Durable's SQLite storage needs it);
  if not, use Pi Durable's JSONL storage in the same directory. This is a storage format choice for the
  journal, not a behaviour fallback.

### 4. Ask

A right-hand panel in the Reader (as on the canvas). Scope: this document, a collection, newspapers, or all.
Flow: the agent searches (qmd hybrid search for the question, plus the selected passage, if any) and opens
passages; the top passages (8 by default, a setting), **whole**, go to DeepSeek. If they don't fit the
model's context, Ask stops with an error naming the sizes; nothing is cut (proposal). The "all" scope
merges literature and newspaper results with RRF, since their scores are on different scales; each side is
reranked by the local reranker only where the passage fits its context, and a passage that doesn't fit is
an error, never cut (proposal). Answers go to DeepSeek with an instruction to answer only from them and cite each claim as `[docid:line]` (or
`[article id]`) → the app checks every citation exists and every quoted span appears verbatim in the cited
passage, and marks any that don't. Answers stream. Buttons: Make card, Copy with citation
(`\parencite{citekey}` when there is one). Conversations are kept per document in LanceDB (builder: table
shape).

### 5. Citation check

A screen that runs the existing pipeline: pick a `.tex` and its `.bib`, a collection, top-N (default 4).
The app runs `verify_citations.py` (through `doppler run --`, as the skill does) with `--out` in QMD's cache
and reads `citations.json`. Screen as on the canvas: the source table first (bib key → file, with "map by
hand" writing `--map`), verdict filters, per citation the passages with Jev's `is_relevant` and `relation`
probabilities, thresholds 0.45 / 0.80 shown, "Open at line" into the Reader, and buttons to record "paper is
wrong" / "Jev is wrong" (stored in LanceDB). The script itself is not rewritten in this project.

### 6. Lasso

On a converted PDF page, the Reader can show the page image. Drawing a closed loop selects the `page_blocks`
(and lines) whose boxes fall inside; the question goes to Ask with the crop image and the exact block text
(tables as HTML, math as LaTeX). Actions: Explain notation, Explain table/figure, Translate in context, Where
is this defined. A notation table per document collects explained symbols. On Markdown-only documents and
newspaper articles without page images, Lasso is a text selection.
The vision-capable model for crops: DeepSeek flash is text-only as far as known; builder must confirm and
the choice comes back to the user (see Open questions).

### 7. Cards and Anki

Cards are drafted from highlights, Ask answers and Lasso regions (DeepSeek drafts front/back; the source
quote, citekey, docid and line are attached by code, not by the model). Card types: Basic, Cloze, Notation.
Review queue as on the canvas: drafts → accept/edit/discard; nothing goes to Anki until accepted. Duplicate
warning against cards already in Anki. Export through **AnkiConnect** (the Anki add-on, `localhost:8765`):
deck = collection name, note type "QMD Research card" (front, back, quote, citekey, location, link back to
QMD), update existing notes instead of duplicating. `.apkg` export as well.

### Build order (each a separate, tested piece of work done by a subagent)

1. LanceDB storage + migration + parity (everything else depends on it).
2. PDF conversion (Indra + Surya tables), page maps, reconvert the 12 PDFs.
3. Ask.
4. Citation check screen.
5. Cards + Anki.
6. Lasso (needs 2 and 3).
7. Newspapers (needs the per-language FTS from 1).

## Left to the builder

Table schemas in detail, LanceDB index parameters, how page images are stored, streaming mechanism for Ask,
module layout, test fixtures, how conversion caches results so a re-run skips unchanged PDFs.

## Review answers and proposals awaiting the user's confirmation

- Pi Durable journal kept separate from LanceDB: **user decided**.
- Stable document ids (collection + path stem), references stored with quote text: proposal.
- Ask sends 8 whole passages by default; overflow is an error: proposal.
- Versions kept 30 days, tagged before full rebuilds and re-imports: proposal.
- Newspapers reachable from CLI/MCP behind `--source newspapers`: proposal.
- Lasso and newspapers built now text-only where images are missing; images added when the vision model and
  scan location are known: proposal.
- Parity bar (first result identical, same top-3 set, title/heading boosts kept): builder's call, made here.

## Open questions (for the user)

- Where the newspaper page scans live (block boxes are in LanceDB; images were not found yet). Without them,
  articles get text-only Lasso.
- Which vision model reads Lasso crops.
- How the user uses Citation check day to day (asked; unanswered).
