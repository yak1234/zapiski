# QMD on LanceDB, Part 1: Storage, Migration, Parity — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace qmd-next's SQLite index with one LanceDB store, keeping every command, flag, JSON shape and search result quality, and move the existing index over without re-embedding.

**Architecture:** A new `store.py` owns the LanceDB database (tables, writes, reads, versions). LanceDB has no joins, so chunk rows carry the document fields search filters on (collection, docid, rel_path, citekey, title). Keyword search moves to `lexical.py` on LanceDB full-text indexes; vector search reads the `vector` column of `chunks`. `search.py`, `indexer.py`, `cli.py`, `mcp_server.py` and `server.py` switch from `sqlite3.Connection` to `Store`. `db.py` is deleted; the old schema lives on only inside `migrate.py`, which reads `index-v2.sqlite`.

**Tech Stack:** Python 3.13, uv, lancedb (0.39.x line, as in the corpus project), pyarrow, numpy, pytest.

**Spec:** `docs/superpowers/specs/2026-12-12-qmd-lancedb-and-app-features-design.md` (section 1, and "Review answers and proposals").

## Global Constraints

- Never shorten text: chunks, embedding inputs, rerank inputs, snippets source text. A chunk that can't be embedded is reported by id, not cut.
- No silent fallbacks: a failure raises or prints an error the user sees.
- CLI command names, flags and output shapes unchanged; `qmd search|query … --format json` and `qmd get "<docid>:<from>:<n>" --no-line-numbers` stay shape-compatible (citation-verify depends on them).
- Store path: `$QMD_CACHE_DIR/qmd.lancedb` (default `~/.cache/qmd/qmd.lancedb`); project-local `.qmd/qmd.lancedb` after `qmd init`.
- Stable document id: `doc_key = f"{collection}/{rel_path without extension}"`; `docid_short = "#" + sha256(doc_key)[:6]`; content `sha256` kept as a separate column for change detection.
- Kind weights unchanged: body 1.0, footnote 0.72, frontmatter 0.55, bibliography 0.45, index 0.35. Rerank blend 0.76·rerank + 0.24·rrf. Field weights title 4.0, heading_path 2.0, text 1.0.
- Word FTS index settings: `base_tokenizer="simple"`, `stem=False`, `remove_stop_words=False`, `ascii_folding=True`, `lower_case=True`, `with_position=True`. N-gram index: `base_tokenizer="ngram"`, `ngram_min_length=3`, `ngram_max_length=3`, `ascii_folding=True`, named `text_ng_idx`.
- Fuzzy queries: lowercase and fold query terms in qmd before building `MatchQuery(..., fuzziness=…)` (LanceDB fuzzy is case-sensitive on the query).
- Version retention: `optimize(cleanup_older_than=timedelta(days=30))`; tag `rebuild-<UTC timestamp>` before `update -f`, `embed -f` and migration.
- Read freshness: open with `read_consistency_interval=timedelta(0)` so the app server sees CLI writes.
- Missing packages: `uv add <pkg>`, then `uv tool install --editable . --force`; say what was installed.
- Test first; one commit per task; never push.
- Run tests with: `uv run --with pytest pytest -q`.

## Review Focus

1. A query that is only punctuation, quotes, stop words or `-negations` (e.g. `"`, `-press`, `the`) returns an empty result, never an exception. Test in Task 3.
2. The app server (long-lived `Store`) sees documents a separate `qmd update` process added, without restart. Test in Task 2.
3. Editing a file's content keeps its `docid_short`; reconverting `x.pdf` in place of `x.md` keeps it too. Test in Task 4.
4. Arabic text: a query without shadda/harakat (`الصحافة`) finds text written with them (`الصّحافة`), as FTS5 `remove_diacritics 2` did. Test in Task 3.
5. `collection remove` leaves no chunk, vector or search hit of that collection. Test in Task 4.

---

### Task 0: Record the parity baseline from today's SQLite qmd (before any code change)

**Files:**
- Create: `tests/parity/record_baseline.py`, `tests/parity/baseline.json`, `tests/parity/test_parity.py`

**Interfaces:**
- Produces: `tests/parity/baseline.json`: `{"queries": [{"name", "argv", "top": [{"docid","line","rel_path"}…3]}], "get": {"argv", "text"}, "shapes": {"search": [keys], "query": [keys]}}`.

- [ ] **Step 1:** Write `record_baseline.py` that runs the installed `qmd` (today's SQLite version) as a subprocess against the real index and writes `baseline.json`. Queries (argv exactly):
  - `["search","L'Écho d'Alger","-n","3","--format","json"]`
  - `["search","Al-Umma","-n","3","--format","json"]`
  - `["search","Ben Badis Shihab","-n","3","--format","json"]`
  - `["search","UEcho d'Alger","-n","3","--format","json"]` (OCR-typo path)
  - `["query","--intent","How Algerian listeners received the 1939 radio propaganda war","--lex","Radio-Bari Radio-Algiers war of the waves","--vec","Algerians were not persuaded by competing French and Italian radio propaganda","-n","3","--format","json"]`
  - get: `["get","#55cb55:8274:22","--no-line-numbers"]` (store full text)
  - shapes: sorted key list of one result object from a `search` and a `query` JSON result.
- [ ] **Step 2:** Run it: `uv run python tests/parity/record_baseline.py`. Expected: `baseline.json` written with 5 queries × 3 hits and the get text. Inspect that each top list is non-empty.
- [ ] **Step 3:** Write `test_parity.py`, skipped unless env `QMD_PARITY=1`: for each query, run the CLI in-process (`qmd_next.cli.main`) with stdout captured; assert first hit `(docid, line)` equals baseline's first, and the set of top-3 `(rel_path, line)` equals baseline's (compare `rel_path`+`line`, since docids change to stable ids after migration; the migration keeps old docids resolvable but output shows new ones). Assert get text identical. Assert result key sets equal `shapes`.
- [ ] **Step 4:** Commit: `git add tests/parity && git commit -m "parity: record SQLite baseline for the LanceDB move"`.

### Task 1: `Store`: LanceDB tables, writes and reads

**Files:**
- Create: `src/qmd_next/store.py`, `tests/test_store.py`
- Modify: `pyproject.toml` (`uv add lancedb pyarrow`), `src/qmd_next/config.py` (add `store_path: Path` to `QmdConfig`; keep `db_path` as the legacy SQLite path used only by migration)

**Interfaces:**
- Produces (all in `store.py`):
  - `stable_doc_key(collection: str, rel_path: str) -> str` and `docid_for(collection: str, rel_path: str) -> str` (returns `"#xxxxxx"`).
  - `class Store` with `Store.open(path: Path) -> Store`, `close()`.
  - Tables (pyarrow schemas defined in `store.py`): `documents` (doc_key, docid, collection, rel_path, abs_path, source_type, sha256, mtime_ns, size_bytes, title, citekey, authors, year, page_count, line_count, raw_text, updated_at), `sections` (doc_key, section_seq, parent_seq, level, heading, heading_path, line_start, line_end, page_start, page_end), `chunks` (chunk_id int64, doc_key, docid, collection, rel_path, abs_path, doc_title, citekey, authors, year, seq, kind, title, heading_path, text, line_start, line_end, page_num, char_start, char_end, vector fixed_size_list<float32>[768] nullable, embed_model nullable), `bib_entries` (collection, citekey, title, authors, year, entry_type), `doc_aliases` (old_docid, doc_key).
  - `replace_document(doc: dict, sections: list[dict], chunks: list[dict]) -> None`: deletes the doc_key's rows in all three tables, then adds the new ones; chunk ids from `next_chunk_ids(n) -> list[int]` (max(chunk_id)+1…).
  - `delete_document(doc_key: str) -> None`, `delete_collection(collection: str) -> int`.
  - `find_document(ref: str, collections: list[str] | None = None) -> dict | None` resolving `#docid` (including `doc_aliases`), `qmd://col/path`, citekey (case-insensitive), or path substring, same precedence as today's `get_document_passage`.
  - `documents(collection: str | None = None) -> list[dict]`, `document_by_key(doc_key) -> dict | None`.
  - `chunks_by_ids(ids: Sequence[int]) -> dict[int, dict]`.
  - `stats(collections: list[str] | None = None) -> dict` with the exact keys today's `db.stats` returns (`documents`, `chunks`, `embedded_chunks`, `unembedded_chunks`, `linked_citekeys`, `by_kind`, `collections` list of `{collection, docs, chunks, embedded, docs_with_citekey_chunks}`).
  - `integrity() -> dict` with keys `ok`, `orphan_chunks`, `orphan_embeddings` (always 0: vectors live in chunk rows), `orphan_sections`.
  - `filter_sql(filters: SearchFilters) -> str`: a LanceDB `where` string over chunk columns equivalent to today's `_build_where_clause` (collections, doc_filter incl. `#docid`/alias, `qmd://`, citekey/path/title LIKE; include/exclude kinds). Quote values safely (escape `'`).
  - `version() -> int`, `tag(name: str) -> None`, `list_versions() -> list[dict]`, `restore(version: int) -> None`, `optimize() -> None` (30-day cleanup).
- Consumes: `SearchFilters` from `search.py` (import only the dataclass; move it to `qmd_next/filters.py` to avoid a cycle, re-exported from `search.py`).

- [ ] **Step 1: Write failing tests** in `tests/test_store.py`:
  - `test_docid_is_stable_across_content_and_extension`: `docid_for("lit","a/x.md") == docid_for("lit","a/x.pdf")`, starts with `#`, length 7.
  - `test_replace_document_roundtrip`: replace a doc with 2 sections, 3 chunks; `stats()["chunks"] == 3`; `chunks_by_ids` returns rows with `collection`, `docid`, `kind`; replacing again with 2 chunks leaves 2.
  - `test_find_document_precedence`: by `#docid`, by alias added to `doc_aliases`, by `qmd://lit/x.md`, by citekey `"Smith2020"` matching stored `smith2020`, by path substring.
  - `test_delete_collection_leaves_nothing` (Review Focus 5): two collections; `delete_collection("a")` returns its doc count; `stats(["a"])["chunks"] == 0`; no chunk row with `collection='a'`.
  - `test_filter_sql_quotes_values`: citekey `"o'brien"` produces a valid filter (a query with it runs without error).
  - `test_versions_tag_and_restore`: after a write, `tag("t1")`; another write; `restore(<version at t1>)` brings back the earlier chunk count.
- [ ] **Step 2:** Run `uv run --with pytest pytest -q tests/test_store.py`. Expected: FAIL (no module `qmd_next.store`).
- [ ] **Step 3:** `uv add lancedb pyarrow`; implement `store.py` and the `config.py` field. `Store.open` connects with `read_consistency_interval=timedelta(0)` and creates missing tables with the schemas above.
- [ ] **Step 4:** Run the store tests. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(store): LanceDB tables, stable doc ids, versions`.

### Task 2: Store freshness across processes

**Files:**
- Test: `tests/test_store.py` (add)

**Interfaces:**
- Consumes: `Store` from Task 1.

- [ ] **Step 1:** Add `test_long_lived_store_sees_other_process_writes` (Review Focus 2): open `Store` A; in a `subprocess` (`python -c`), open Store B at the same path and `replace_document` a new doc; then `A.stats()["documents"]` includes it, without reopening A.
- [ ] **Step 2:** Run it. Expected: PASS if Task 1 set `read_consistency_interval`; if FAIL, fix `Store.open`/table handle caching (reopen table handles per call or call `checkout_latest()`), rerun to PASS.
- [ ] **Step 3:** Commit: `test(store): cross-process freshness`.

### Task 3: Keyword search on LanceDB (`lexical.py`)

**Files:**
- Create: `src/qmd_next/lexical.py`, `tests/test_lexical.py`
- Modify: `src/qmd_next/query_parser.py` (keep `fold_text`, `parse_structured_query`, `StructuredQuery`; replace FTS5 string builders with a neutral plan), `tests/test_query_parser.py` (assert the new plan instead of FTS5 strings)

**Interfaces:**
- Produces:
  - `query_parser.build_query_plan(raw: str) -> QueryPlan` with `QueryPlan(terms: list[str], phrases: list[str], excluded: list[str], highlight_terms: list[str], fuzzy_terms: list[str])`; all terms folded and lowercased; empty plan for punctuation/stop-word-only/negation-only input.
  - `lexical.ensure_indexes(store: Store) -> None`: creates (replace=True) `text_idx`, `text_ng_idx` on `text`, `title_idx`, `heading_path_idx` with the Global Constraints settings.
  - `lexical.bm25_candidates(store, raw_query: str, filters: SearchFilters, limit: int = 80) -> tuple[list[tuple[int, float]], list[str]]` and `lexical.fuzzy_candidates(store, raw_query, filters, limit=40) -> list[tuple[int, float]]`, same return shapes as today's `_bm25_candidates` / `_trigram_candidates` in `search.py`.
- Consumes: `Store.filter_sql`, `Store` table handle for `chunks`.

Approach: strict pass = every term must match (`MatchQuery(term, col, operator="AND")` combined with `&`, phrases as `PhraseQuery`, across title/heading_path/text with boosts 4/2/1 via `MultiMatchQuery` where a single-term query allows it), discount 1.0; relaxed pass = any term, discount 0.72, only if strict found fewer than `limit`; excluded terms filter results out after retrieval. Normalise `_score` as today: `s / (s + 4.0)` × discount × kind weight. Typo pass = `MatchQuery(term, "text", fuzziness=1 if len(term) <= 5 else 2)` per folded term plus the n-gram index, scored by term coverage as today's `_trigram_candidates`.

- [ ] **Step 1: Write failing tests** in `tests/test_lexical.py` (fixture: a Store with ~6 small docs incl. French accents, an Arabic doc with shadda, a doc whose title contains "Al-Umma"):
  - `test_folding_ecrit_equals_ecrit`: `"Écho d'Alger"` and `"Echo d Alger"` return the same top chunk.
  - `test_all_terms_rank_above_any_term`: chunk with both "radio" and "Bari" ranks above chunk with only "radio".
  - `test_title_match_boosted`: query "Al-Umma" ranks the doc whose title has it above a doc mentioning it once in body.
  - `test_phrase`: `'"war of the waves"'` matches only the chunk with the exact phrase.
  - `test_negation_excludes`: `"radio -Bari"` returns no chunk containing "Bari".
  - `test_typo_found_by_fuzzy`: `"Badls"` (capital B) finds the "Badis" chunk via `fuzzy_candidates`.
  - `test_arabic_without_shadda_matches` (Review Focus 4): `"الصحافة"` finds the chunk containing `"الصّحافة"`. If LanceDB folding doesn't strip Arabic marks, fold both sides in qmd: store a folded copy column `text_folded` (fold_text: NFKD, drop combining marks incl. U+064B–U+065F, U+0670) and index that; the test decides.
  - `test_junk_queries_return_empty` (Review Focus 1): `'"'`, `"-press"`, `"the"`, `""` → `([], …)` and no exception.
  - `test_kind_filter_and_collection_filter` respected.
- [ ] **Step 2:** Run. Expected: FAIL (no module).
- [ ] **Step 3:** Implement `build_query_plan`, `ensure_indexes`, `bm25_candidates`, `fuzzy_candidates`; update `tests/test_query_parser.py` to the plan API.
- [ ] **Step 4:** Run `tests/test_lexical.py tests/test_query_parser.py`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(lexical): keyword, phrase and typo search on LanceDB FTS`.

### Task 4: Indexer and embedding on `Store`

**Files:**
- Modify: `src/qmd_next/indexer.py`, `tests/test_db_and_sync.py` (rename to `tests/test_sync.py`), `tests/test_no_truncation.py`, `tests/conftest.py`

**Interfaces:**
- Produces: `sync_collection(store: Store, col: CollectionConfig, *, force=False, quiet=False) -> SyncReport`, `sync_all(store, cfg, *, collections=None, force=False, quiet=False) -> list[SyncReport]`, `embed_missing(store, cfg, *, collections=None, force=False, quiet=False, batch_size=48, progress=None) -> EmbedReport` (same report dataclasses and fields as today). After writes, call `lexical.ensure_indexes` once if indexes are missing, else `store.optimize()`.
- Consumes: `Store.replace_document`, `Store.delete_document`, `docid_for`, `lexical.ensure_indexes`.

Embedding writes vectors with `merge_insert("chunk_id").when_matched_update_all()` (or `update` by chunk_id batch) setting `vector` and `embed_model`; "missing" = `vector IS NULL OR embed_model != cfg.embed_model`. The DaemonError-with-chunk-id behaviour stays exactly as today.

- [ ] **Step 1: Failing tests** (adapt existing sync tests to `Store`, plus):
  - `test_content_edit_keeps_docid` (Review Focus 3): sync, record docid of `short.md`, edit its text, sync again → same docid, new sha256, updated chunk text.
  - `test_removed_file_removed_from_store`.
  - `test_embed_missing_fills_vectors_and_reports_chunk_on_failure` (existing no-truncation test, on Store).
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Port `indexer.py`.
- [ ] **Step 4:** Run those tests. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(indexer): sync and embed into LanceDB`.

### Task 5: Search pipeline on `Store`

**Files:**
- Modify: `src/qmd_next/search.py`, `tests/test_backmatter_and_dedup.py`, `tests/test_get.py`

**Interfaces:**
- Produces: unchanged public signatures except the first parameter: `search_bm25(store, cfg, query, filters, limit)`, `search_vector(store, cfg, query, filters, limit, daemon=None)`, `search_hybrid(store, cfg, sq, filters, limit, daemon=None, candidate_limit=None)`, `get_document_passage(store, cfg, target, *, from_line=None, max_lines=None, full=False, collections=None) -> PassageResult | None`. `SearchHit` and `PassageResult` fields unchanged.
- Consumes: `lexical.bm25_candidates`, `lexical.fuzzy_candidates`, `Store.chunks_by_ids`, `Store.find_document`, `Store.filter_sql`.

Vector candidates: LanceDB `search(query_vec).distance_type("cosine").where(filter_sql, prefilter=True).limit(limit*?)` on `chunks` (only rows with `embed_model = cfg.embed_model`); similarity = `1 - _distance`, clipped to [0,1], × kind weight. RRF, rerank, blend, dedup, snippet centring: keep today's code.

- [ ] **Step 1:** Adapt the existing search/get/dedup tests to build a `Store` (through `cli_env`, which now creates `qmd.lancedb`). Expected to FAIL first.
- [ ] **Step 2:** Port `search.py`.
- [ ] **Step 3:** Run `tests/test_backmatter_and_dedup.py tests/test_get.py tests/test_lexical.py`. Expected: PASS.
- [ ] **Step 4:** Commit: `feat(search): hybrid search over LanceDB`.

### Task 6: CLI, MCP and app server on `Store`; delete `db.py`

**Files:**
- Modify: `src/qmd_next/cli.py`, `src/qmd_next/mcp_server.py`, `src/qmd_next/server.py`, all remaining tests
- Delete: `src/qmd_next/db.py`

**Interfaces:**
- Consumes: everything above. `qmd status` prints and returns (`--json`) today's keys plus `"store_path"` and `"version"`; `"db_path"` key is kept and set to the store path (shape stays). `qmd cleanup` runs `store.optimize()`. `qmd doctor` checks the store opens, the four FTS indexes exist, and vectors' dim matches the embed model.
- Produces: `qmd versions [--restore N]` (list: version, timestamp, tags).

- [ ] **Step 1:** Run the full suite: expected failures where modules still import `db`.
- [ ] **Step 2:** Port the modules; `update -f` / `embed -f` call `store.tag(f"rebuild-{utc}")` first; delete `db.py`; `grep -rn "sqlite3\|from .db\|import db" src` returns only `migrate.py` (Task 7).
- [ ] **Step 3:** Run `uv run --with pytest pytest -q`. Expected: all tests PASS (66 existing, adapted, + new).
- [ ] **Step 4:** Commit: `feat: CLI, MCP and app server on LanceDB; remove SQLite layer`.

### Task 7: `qmd migrate` from `index-v2.sqlite`

**Files:**
- Create: `src/qmd_next/migrate.py`, `tests/test_migrate.py`
- Modify: `src/qmd_next/cli.py` (subcommand `migrate [--from PATH]`, default `cfg.db_path`)

**Interfaces:**
- Produces: `migrate_sqlite(sqlite_path: Path, store: Store, cfg: QmdConfig) -> MigrateReport(documents: int, chunks: int, vectors: int, aliases: int)`. Reads with `sqlite3` read-only (`mode=ro` URI). For each document: new `doc_key`/`docid` from collection+rel_path; old `docid_short` → `doc_aliases`; chunks keep text, kinds, lines, pages; vectors copied from `chunk_embeddings` (float16 blob → float32) with their `model_id`. Tags `rebuild-<utc>` before writing. Refuses (error, exit 2) if the store already has documents, unless `--force`.
- Consumes: `Store`, `lexical.ensure_indexes`. Contains the legacy schema SQL (copied from today's `db.py`) only to build test fixtures.

- [ ] **Step 1: Failing test** `test_migrate_copies_everything_without_reembedding`: build a legacy SQLite with the legacy schema (2 docs, 4 chunks, 4 vectors of dim 768), run `migrate_sqlite`; assert report counts (2, 4, 4, 2); `store.find_document(old_docid)` resolves via alias; chunk vectors equal the originals within float16 precision; a `search_vector` call returns the expected top chunk without any daemon embed call for documents (stub the query embedding).
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS. Commit: `feat(migrate): move index-v2.sqlite into LanceDB without re-embedding`.

### Task 8: Migrate the real index and pass parity

**Files:**
- Modify: `README.md` (storage section: LanceDB, versions, `qmd migrate`, no manual backups), `tests/parity/test_parity.py` only if a comparison bug (not a result difference) is found

- [ ] **Step 1:** `uv tool install --editable . --force`.
- [ ] **Step 2:** `qmd migrate`. Expected output: 32 documents, 5792 chunks, 5792 vectors, 32 aliases.
- [ ] **Step 3:** `qmd status`. Expected: 32 docs, 5792 chunks, 5792 embedded, 0 pending, kinds `{'bibliography': 304, 'body': 5355, 'footnote': 92, 'frontmatter': 20, 'index': 21}`, health OK.
- [ ] **Step 4:** `QMD_PARITY=1 uv run --with pytest pytest -q tests/parity`. Expected: PASS. If a query's first hit or top-3 set differs, stop and report the difference with both result lists to the controller (it goes to the user); do not tune weights silently.
- [ ] **Step 5:** Run citation-verify's three calls by hand (`qmd search "<a bib title>" -c algerian_literature -n 3 --format json`, a `query`, a `get "<docid>:<from>:<n>" --no-line-numbers`) and confirm the JSON keys match `baseline.json["shapes"]`.
- [ ] **Step 6:** Rebuild and check the desktop app still works: `cd desktop && QMD_SCREENSHOT=/tmp/qmd-after.png npx electron .`, then confirm the screenshot shows "32 documents · index OK".
- [ ] **Step 7:** Commit README: `docs: storage is LanceDB`.

---

## Later parts (each gets its own plan when Part 1 is merged)

2. **PDF conversion** (spec §2): `convert.py` with Indra pages + Surya table crops (setup in spec), `pages` and `page_blocks` tables, PDF/twin pairing by stable `doc_key`, reconvert the 12 PDFs, then re-record the parity baseline for those documents.
3. **Agent runtime + Ask** (spec "Agent runtime", §4): Pi Durable in `desktop/` (pinned), tools over `qmd serve` endpoints, journal in its own SQLite (or JSONL if `node:sqlite` is missing in Electron's Node), answers/notes in LanceDB, citation verification of quotes, 8 whole passages, overflow error.
4. **Citation check screen** (§5): run `verify_citations.py` via `doppler run --`, read `citations.json`, verdict notes in LanceDB.
5. **Cards + Anki** (§7): drafts, review queue, AnkiConnect export, `.apkg`.
6. **Lasso** (§6): page view, region → blocks, text-only where no images.
7. **Newspapers** (§3): `qmd newspapers import`, per-language FTS, `--source newspapers` in CLI/MCP, app source.
