"""`zapiski mcp` serves the zapiski index with the same tool names and arguments as upstream QMD."""

from __future__ import annotations

import asyncio
import os
import sys

import pytest

from zapiski.config import load_config
from zapiski.mcp_server import build_server


def _call(server, name, args):
    return asyncio.run(server.call_tool(name, args))


def _text(result) -> str:
    out = []
    for c in result.content:
        if getattr(c, "type", None) == "text":
            out.append(c.text)
        elif getattr(c, "type", None) == "resource":
            out.append(c.resource.text)
    return "\n".join(out)


@pytest.fixture
def server(cli_env):
    return build_server(load_config())


def test_tools_match_upstream_names_and_arguments(server):
    tools = {t.name: t for t in asyncio.run(server.list_tools())}
    assert set(tools) == {"query", "get", "multi_get", "status"}
    q = tools["query"].input_schema["properties"]
    assert {"query", "searches", "intent", "collections", "limit", "minScore", "candidateLimit", "rerank"} <= set(q)
    g = tools["get"].input_schema["properties"]
    assert {"file", "fromLine", "maxLines", "lineNumbers"} <= set(g)
    m = tools["multi_get"].input_schema["properties"]
    assert {"pattern", "maxLines", "maxBytes", "lineNumbers"} <= set(m)


def test_instructions_describe_this_index(server):
    assert "2 markdown documents" in server.instructions
    assert "lit" in server.instructions


def test_query_with_typed_searches_returns_structured_hits(server):
    res = _call(server, "query", {"searches": [{"type": "lex", "query": "Al-Umma"}], "rerank": False})
    assert not res.is_error
    hits = res.structured_content["results"]
    assert hits[0]["file"] == "lit/short.md"
    assert hits[0]["docid"].startswith("#")
    assert hits[0]["line"] >= 1
    assert "Al-Umma" in hits[0]["snippet"]
    assert 'for "Al-Umma"' in _text(res)


def test_query_requires_exactly_one_of_query_or_searches(server):
    assert _call(server, "query", {}).is_error
    both = _call(server, "query", {"query": "x", "searches": [{"type": "lex", "query": "x"}]})
    assert both.is_error


def test_get_reads_to_end_from_line_suffix(server):
    res = _call(server, "get", {"file": "lit/long.md:100"})
    lines = _text(res).strip().split("\n")
    assert lines[0].startswith("100: ")
    assert lines[-1].startswith("300: ")


def test_get_accepts_docid_and_range(server):
    hit = _call(server, "query", {"searches": [{"type": "lex", "query": "Al-Umma"}], "rerank": False})
    docid = hit.structured_content["results"][0]["docid"]
    res = _call(server, "get", {"file": f"{docid}:3:1"})
    assert _text(res).strip() == "3: Al-Umma was founded in 1930."


def test_get_unknown_document_is_error(server):
    res = _call(server, "get", {"file": "lit/nope.md"})
    assert res.is_error
    assert "Document not found" in _text(res)


def test_multi_get_glob_and_max_bytes_notice(server):
    res = _call(server, "multi_get", {"pattern": "lit/*.md"})
    text = _text(res)
    assert "1: # Short" in text and "300: Line number 300" in text

    res = _call(server, "multi_get", {"pattern": "lit/*.md", "maxBytes": 200})
    assert "[SKIPPED: lit/long.md" in _text(res)


def test_status_reports_counts(server):
    text = _text(_call(server, "status", {}))
    assert "Total documents: 2" in text
    assert "lit:" in text


def test_zapiski_mcp_speaks_stdio(cli_env):
    from mcp.client.session import ClientSession
    from mcp.client.stdio import StdioServerParameters, stdio_client

    params = StdioServerParameters(
        command=sys.executable, args=["-m", "zapiski.cli", "mcp"], env=dict(os.environ), cwd=str(cli_env.parent)
    )

    async def run():
        async with stdio_client(params) as (read, write):
            async with ClientSession(read, write) as session:
                await session.initialize()
                tools = await session.list_tools()
                return {t.name for t in tools.tools}

    assert asyncio.run(run()) == {"query", "get", "multi_get", "status"}


def test_query_text_and_structured_results_show_the_label(server, cli_env):
    from zapiski.store import Store, stable_doc_key

    store = Store.open(load_config().store_path)
    try:
        store.set_metadata(stable_doc_key("lit", "short.md"), {"meta_source": "manual", "label": "Beta 1999 — Short"})
    finally:
        store.close()
    res = _call(server, "query", {"searches": [{"type": "lex", "query": "Al-Umma"}], "rerank": False})
    assert "Beta 1999 — Short" in _text(res)
    assert res.structured_content["results"][0]["label"] == "Beta 1999 — Short"
    assert res.structured_content["results"][0]["title"]  # existing key kept
