"""MCP server over the qmd-next index, with upstream QMD's tool names, arguments and result shapes.

Tools: `query`, `get`, `multi_get`, `status`. Served over stdio by `qmd mcp`.
"""

from __future__ import annotations

import re
from typing import Literal

from mcp.server.mcpserver import MCPServer
from mcp_types import CallToolResult, EmbeddedResource, TextContent, TextResourceContents, ToolAnnotations
from pydantic import BaseModel, Field

from . import __version__
from .config import QmdConfig
from .daemon import DaemonError, LlamaDaemonManager
from .db import connect, stats
from .query_parser import parse_structured_query
from .search import SearchFilters, get_document_passage, search_hybrid

DEFAULT_MULTI_GET_MAX_BYTES = 65536  # upstream default; documents over it are skipped with a notice
READ_ONLY = ToolAnnotations(read_only_hint=True, open_world_hint=False)


class SubSearch(BaseModel):
    type: Literal["lex", "vec", "hyde"] = Field(
        description='lex = BM25 keywords (supports "phrase" and -negation); vec = semantic question; '
        "hyde = hypothetical answer passage"
    )
    query: str = Field(
        description='The query text. For lex: use keywords, "quoted phrases", and -negation. '
        "For vec: natural language question. For hyde: 50-100 word answer passage."
    )


QUERY_DESCRIPTION = """Search the knowledge base using a query document — one or more typed sub-queries combined for best recall.

Searches chunk-level BM25 (with an OCR-typo trigram fallback), vector similarity and HyDE, fuses them with RRF and reranks with Qwen3-Reranker. Each result includes `line` (absolute 1-indexed line of the best match), `docid`, and when known `citekey`, `page`, `section` and `kind` (body, footnote, bibliography, index, frontmatter). To read more context around a hit, call `get(file, fromLine = max(1, line - 20), maxLines = 80)`.

## Query Types

**lex** — BM25 keyword search. `"exact phrase"`, `-term` to exclude. Diacritics are folded (Écho = Echo).
**vec** — Semantic vector search. Write a natural language question.
**hyde** — Hypothetical document. Write 50-100 words that look like the answer.

Combine types for best results. The first lex and first vec sub-query get extra weight — put your strongest signal first.

A plain `query` string is used as both a lex and a vec sub-query (there is no LLM query expansion); for best results write typed `searches` yourself and pass `intent`."""


def _display_path(collection: str, rel_path: str) -> str:
    return f"{collection}/{rel_path}"


def _error(msg: str) -> CallToolResult:
    return CallToolResult(content=[TextContent(type="text", text=msg)], is_error=True)


def _resource(uri_path: str, text: str) -> EmbeddedResource:
    return EmbeddedResource(
        type="resource",
        resource=TextResourceContents(uri=f"qmd://{uri_path}", mime_type="text/markdown", text=text),
    )


def build_instructions(cfg: QmdConfig) -> str:
    con = connect(cfg.db_path)
    try:
        st = stats(con)
    finally:
        con.close()
    lines = [f"QMD is your local search engine over {st['documents']} markdown documents (qmd-next {__version__})."]
    if cfg.global_context:
        lines.append(f"Context: {cfg.global_context}")
    if cfg.collections:
        lines += [
            "",
            f"Collections (scope with `collections` parameter): {', '.join(sorted(cfg.collections))}",
            "Call the `status` tool for collection descriptions, paths, and per-collection doc counts.",
        ]
    if st["chunks"] and not st["embedded_chunks"]:
        lines += ["", "Note: No vector embeddings yet. Run `qmd embed` to enable semantic search (vec/hyde)."]
    elif st["unembedded_chunks"]:
        lines += ["", f"Note: {st['unembedded_chunks']} chunks need embedding. Run `qmd embed` to update."]
    lines += [
        "",
        "Search: Use `query` with sub-queries (lex/vec/hyde):",
        "  - type:'lex' — BM25 keyword search (exact terms, fast)",
        "  - type:'vec' — semantic vector search (meaning-based)",
        "  - type:'hyde' — hypothetical document (write what the answer looks like)",
        "",
        "  Always provide `intent` on every search call to disambiguate and improve ranking.",
        "",
        "Retrieval:",
        "  - `get` — single document by path, docid (#abc123) or BibTeX citekey. Supports a line-range suffix: "
        "`file.md:100` (from line 100 to the end) or `file.md:100:40` (40 lines from line 100).",
        "  - `multi_get` — batch retrieve by glob (`collection/*.md`), comma-separated list, or docids.",
        "",
        "Tips:",
        "  - File paths in results are `collection/relative-path`.",
        "  - Use `minScore: 0.5` to filter low-confidence results.",
        "  - Results include `kind`; footnote, bibliography and index chunks rank below body text.",
    ]
    return "\n".join(lines)


def _split_line_suffix(file: str) -> tuple[str, int | None, int | None]:
    m = re.search(r":(\d+):(\d+)$", file)
    if m:
        return file[: m.start()], int(m.group(1)), int(m.group(2))
    m = re.search(r":(\d+)$", file)
    if m:
        return file[: m.start()], int(m.group(1)), None
    return file, None, None


def build_server(cfg: QmdConfig) -> MCPServer:
    server = MCPServer(name="qmd", version=__version__, instructions=build_instructions(cfg))
    daemon = LlamaDaemonManager(cfg)

    @server.tool(name="query", title="Query", description=QUERY_DESCRIPTION, annotations=READ_ONLY)
    def query(
        query: str | None = Field(
            default=None,
            description="Plain-text query, used as both a lex and a vec sub-query. Mutually exclusive with 'searches'.",
        ),
        searches: list[SubSearch] | None = Field(
            default=None,
            max_length=10,
            description="Typed sub-queries to execute (lex/vec/hyde). Mutually exclusive with 'query'.",
        ),
        limit: int = Field(default=10, description="Max results (default: 10)"),
        minScore: float = Field(default=0.0, description="Min relevance 0-1 (default: 0)"),
        candidateLimit: int | None = Field(
            default=None, description="Maximum candidates to rerank (default: 24-32 depending on limit)"
        ),
        collections: list[str] | None = Field(default=None, description="Filter to collections (OR match)"),
        intent: str | None = Field(
            default=None,
            description="Background context to disambiguate the query; also given to the reranker. "
            "Does not search on its own.",
        ),
        rerank: bool = Field(default=True, description="Rerank results with Qwen3-Reranker (default: true)."),
    ) -> CallToolResult:
        if not query and not searches:
            return _error("Error: provide either 'query' (plain text) or 'searches' (typed sub-queries)")
        if query and searches:
            return _error("Error: 'query' and 'searches' are mutually exclusive; provide only one")

        if query:
            sq = parse_structured_query(query, intent=intent)
            primary = query
        else:
            by_type = {t: [s.query for s in searches if s.type == t] for t in ("lex", "vec", "hyde")}
            sq = parse_structured_query(None, intent=intent, lex=by_type["lex"], vec=by_type["vec"], hyde=by_type["hyde"])
            primary = (by_type["lex"] or by_type["vec"] or [searches[0].query])[0]

        filters = SearchFilters(collections=collections or None, min_score=minScore, rerank=rerank)
        con = connect(cfg.db_path)
        try:
            hits = search_hybrid(con, cfg, sq, filters, limit=limit, daemon=daemon, candidate_limit=candidateLimit)
        except DaemonError as exc:
            return _error(f"Error: {exc}")
        finally:
            con.close()

        results = []
        for h in hits:
            item = {
                "docid": h.docid,
                "file": _display_path(h.collection, h.rel_path),
                "title": h.title,
                "score": round(h.score, 2),
                "context": h.context,
                "line": h.line,
                "snippet": h.snippet,
                "kind": h.kind,
                "section": h.section,
            }
            if h.citekey:
                item["citekey"] = h.citekey
            if h.page is not None:
                item["page"] = h.page
            results.append(item)

        if results:
            summary = [f'Found {len(results)} result{"" if len(results) == 1 else "s"} for "{primary}":\n']
            for r in results:
                ck = f" [{r['citekey']}]" if r.get("citekey") else ""
                summary.append(f"{r['docid']} {round(r['score'] * 100)}% {r['file']}:{r['line']} - {r['title']}{ck}")
            text = "\n".join(summary)
        else:
            text = f'No results found for "{primary}"'
        return CallToolResult(content=[TextContent(type="text", text=text)], structured_content={"results": results})

    @server.tool(
        name="get",
        title="Get Document",
        description="Retrieve the content of a document by file path, docid (#abc123) or BibTeX citekey. "
        "Without a line range the whole document is returned.",
        annotations=READ_ONLY,
    )
    def get(
        file: str = Field(
            description="File path, docid or citekey from search results. Supports a line-range suffix: "
            "'col/book.md:100' reads from line 100 to the end; 'col/book.md:100:40' (or '#abc123:100:40') "
            "reads 40 lines from line 100."
        ),
        fromLine: int | None = Field(default=None, description="Start from this line number (1-indexed)"),
        maxLines: int | None = Field(default=None, description="Maximum number of lines to return"),
        lineNumbers: bool = Field(default=True, description="Add line numbers to output (format: 'N: content')."),
    ) -> CallToolResult:
        lookup, s_from, s_count = _split_line_suffix(file)
        from_line = max(1, fromLine if fromLine is not None else (s_from or 1))
        max_lines = maxLines if maxLines is not None else s_count
        con = connect(cfg.db_path)
        try:
            res = get_document_passage(con, cfg, lookup, from_line=from_line, max_lines=max_lines)
        finally:
            con.close()
        if res is None:
            return _error(f"Document not found: {file}")

        text = res.text
        if lineNumbers:
            text = "\n".join(f"{res.line_start + i}: {ln}" for i, ln in enumerate(text.split("\n")))
        header = []
        if res.context:
            header.append(f"<!-- Context: {res.context} -->")
        if res.citekey:
            header.append(f"<!-- citekey: {res.citekey} -->")
        if header:
            text = "\n".join(header) + "\n\n" + text
        return CallToolResult(content=[_resource(res.file[len("qmd://") :], text)])

    @server.tool(
        name="multi_get",
        title="Multi-Get Documents",
        description="Retrieve multiple documents by glob pattern (e.g. 'collection/*.md'), comma-separated list, "
        "or docids. Skips files larger than maxBytes, saying so.",
        annotations=READ_ONLY,
    )
    def multi_get(
        pattern: str = Field(description="Glob pattern, docid, or comma-separated list of file paths/docids"),
        maxLines: int | None = Field(default=None, description="Maximum lines per file"),
        maxBytes: int = Field(
            default=DEFAULT_MULTI_GET_MAX_BYTES, description="Skip files larger than this (default: 65536 = 64KB)"
        ),
        lineNumbers: bool = Field(default=True, description="Add line numbers to output (format: 'N: content')."),
    ) -> CallToolResult:
        from .cli import collect_documents

        con = connect(cfg.db_path)
        try:
            docs, errors = collect_documents(
                con, cfg, pattern, max_lines=maxLines, max_bytes=maxBytes, line_numbers=lineNumbers
            )
        finally:
            con.close()
        if not docs and not errors:
            return _error(f"No files matched pattern: {pattern}")
        content: list = []
        if errors:
            content.append(TextContent(type="text", text="Errors:\n" + "\n".join(errors)))
        for d in docs:
            path = d["file"][len("qmd://") :]
            if d["skipped"]:
                content.append(
                    TextContent(
                        type="text",
                        text=f"[SKIPPED: {path} - {d['reason']}. Use 'get' with file=\"{path}\" to retrieve.]",
                    )
                )
                continue
            text = d["text"]
            if d["context"]:
                text = f"<!-- Context: {d['context']} -->\n\n" + text
            content.append(_resource(path, text))
        return CallToolResult(content=content, is_error=not docs)

    @server.tool(
        name="status",
        title="Index Status",
        description="Show the status of the QMD index: collections, document counts, and health information.",
        annotations=READ_ONLY,
    )
    def status() -> CallToolResult:
        con = connect(cfg.db_path)
        try:
            st = stats(con)
        finally:
            con.close()
        per_col = {c["collection"]: c for c in st["collections"]}
        cols = []
        for name, col in sorted(cfg.collections.items()):
            row = per_col.get(name, {})
            cols.append(
                {
                    "name": name,
                    "path": str(col.path),
                    "documents": row.get("docs", 0),
                    "chunks": row.get("chunks", 0),
                    "embedded": row.get("embedded", 0),
                    "bib": str(col.bib_path) if col.bib_path else None,
                    "context": col.context,
                }
            )
        lines = [
            "QMD Index Status:",
            f"  Index: {cfg.db_path}",
            f"  Total documents: {st['documents']}",
            f"  Chunks: {st['chunks']} ({st['embedded_chunks']} embedded, {st['unembedded_chunks']} pending)",
            f"  Vector index: {'yes' if st['embedded_chunks'] else 'no'}",
            f"  Collections: {len(cols)}",
        ]
        for c in cols:
            lines.append(f"    - {c['name']}: {c['path']} ({c['documents']} docs)")
        structured = {
            "totalDocuments": st["documents"],
            "totalChunks": st["chunks"],
            "needsEmbedding": st["unembedded_chunks"],
            "hasVectorIndex": bool(st["embedded_chunks"]),
            "byKind": st["by_kind"],
            "collections": cols,
        }
        return CallToolResult(content=[TextContent(type="text", text="\n".join(lines))], structured_content=structured)

    return server
