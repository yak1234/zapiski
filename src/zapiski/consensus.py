"""Consensus discovery and explicitly selected open-access full texts for local literature."""
from __future__ import annotations

import asyncio
import hashlib
import os
import re
import subprocess
from contextlib import asynccontextmanager

from mcp import ClientSession
from mcp.client.streamable_http import create_mcp_http_client, streamable_http_client

from .store import docid_for
from .literature_import import ImportFailure as ConsensusError, make_endpoint as import_endpoint, publish


def credential():
    for name in ("CONSENSUS", "CONSENSUS_API_KEY"):
        if value := os.getenv(name, "").strip():
            return value
    try:
        value = subprocess.check_output(
            ["doppler", "secrets", "get", "CONSENSUS", "--project", "secrets", "--config", "dev", "--plain"],
            stderr=subprocess.DEVNULL, timeout=10, text=True).strip()
        if value:
            return value
    except (OSError, subprocess.SubprocessError):
        pass
    raise ConsensusError("Set CONSENSUS_API_KEY or sign in to Doppler for secrets/dev and reopen Zapiski.")


@asynccontextmanager
async def session(key):
    async with create_mcp_http_client(headers={"Authorization": "Bearer " + key}) as client:
        async with streamable_http_client("https://mcp.consensus.app/mcp", http_client=client,
                                          terminate_on_close=False) as streams:
            async with ClientSession(streams[0], streams[1]) as remote:
                await remote.initialize()
                yield remote


def paper(row):
    return dict(id=row["paper_id"], title=row.get("title") or "", authors=row.get("authors") or [],
                year=row.get("publish_year") or row.get("year"), doi=row.get("doi"),
                journal=row.get("journal_name") or row.get("journal"), abstract=row.get("abstract"),
                available=row.get("full_text_available"), citations=row.get("citation_count"))


async def discover(key, action, body):
    if action == "collections":
        async with session(key) as remote:
            result = await remote.call_tool("list_collections", {})
            rows = result.structured_content["collections"]
            return {"collections": [dict(id=r["id"], name=r["name"], count=r["paper_count"]) for r in rows]}
    page = max(1, int(body.get("page", 1)))
    size = 10
    if action == "saved":
        async with session(key) as remote:
            result = await remote.call_tool("list_papers_in_collection", {
                "collection_id": body["folder"], "limit": size, "offset": (page - 1) * size})
            data = result.structured_content
            return {"papers": [paper(r) for r in data["papers"]], "more": data["has_more"]}
    query = body.get("query", "").strip()
    if not query or len(query) > 1000:
        raise ConsensusError("Enter a title or research question of up to 1,000 characters.")
    # REST provides structured author and DOI fields. Excerpts are never used for imports.
    async with create_mcp_http_client(headers={"x-api-key": key}) as client:
        res = await client.get("https://api.consensus.app/v1/search", params={
            "query": query, "open_access": "true", "include_full_text_chunks": "false",
            "page_size": size, "page": page})
        if res.status_code in (401, 403):
            raise ConsensusError("Consensus denied access. Check your API key and plan.")
        if res.status_code == 429:
            raise ConsensusError("Consensus usage limit reached. Try again later.")
        res.raise_for_status()
        data = res.json()
        return {"papers": [paper(r) for r in data["results"]], "more": not data["is_end"]}


HEADER = re.compile(r"^([\w:-]+).*?· chars ([\d,]+) to ([\d,]+) of ([\d,]+)\r?\n")
CONTINUE = re.compile(r'(?m)^Continue: get_full_text\(cursor="([^"]+)"\)([^\n]*)')
DOI = re.compile(r"10\.\d{4,9}/[^\s]+", re.I)


async def full_text(remote, item):
    pid = item.get("id")
    args = {"paper_ids": [pid]} if pid else {"dois": [item["doi"]]}
    parts, offset, total = [], 0, None
    while True:
        result = await remote.call_tool("get_full_text", args)
        raw = "".join(c.text for c in result.content if c.type == "text")
        header = HEADER.match(raw)
        if result.is_error or not header:
            reason = raw.lower()
            if "blocked:" in reason or "no full text:" in reason:
                raise ConsensusError("Consensus has no accessible open copy of this paper.")
            if "not found:" in reason:
                raise ConsensusError("Paper not found. Check the DOI.")
            raise ConsensusError("Full text unavailable. Check your Consensus plan and remaining credits.")
        source, *counts = header.groups()
        start, end, length = (int(x.replace(",", "")) for x in counts)
        if (pid and source != pid) or start != offset or not start < end <= length or total not in (None, length):
            raise ConsensusError("Inconsistent paper or page range. Nothing was saved.")
        pid, offset, total = source, end, length
        body = raw[header.end():]
        more = CONTINUE.search(body)
        # Use the range to separate real trailing newlines from protocol delimiters.
        chunk = body[:more.start()] if more else body
        expected = end - start
        if len(chunk) < expected or not re.fullmatch(r"\s*(?:Charged [\d,]+ credits?\.\s*)?", chunk[expected:]):
            raise ConsensusError("Incomplete full text. No partial copy saved.")
        parts.append(chunk[:expected])
        if end == length:
            break
        if not more or "may cost" in more[2].lower():
            raise ConsensusError("Continuation missing or may cost another credit. No partial copy saved.")
        args = {"cursor": more[1]}
    text = "".join(parts)
    if not text.strip():
        raise ConsensusError("Consensus returned an empty paper.")
    return pid, text


def filename(pid):
    return "consensus-" + hashlib.sha256(pid.encode()).hexdigest()[:24] + ".md"


def save(col, item, pid, text):
    heading = re.search(r"^#{1,6}\s+(.+)", text, re.M)
    meta = {k: item[k] for k in ("title", "authors", "year", "doi", "journal") if item.get(k)}
    meta.setdefault("title", heading[1] if heading else item.get("doi") or pid)
    meta.update(consensus_id=pid, source="https://consensus.app/papers/details/" + pid + "/")
    return publish(col, filename(pid), meta, text)


async def retrieve(key, col, items, store):
    docs = store.documents(col.name, columns=["rel_path", "docid", "meta_doi"])
    by_doi = {d["meta_doi"].casefold(): d for d in docs if d["meta_doi"]}
    by_name = {d["rel_path"]: d for d in docs}
    outcomes = []
    async with session(key) as remote:
        for item in items:
            row = {"title": item.get("title") or item.get("doi")}
            outcomes.append(row)
            existing = by_doi.get((item.get("doi") or "").casefold()) or by_name.get(filename(item.get("id", "")))
            if existing and (col.path / existing["rel_path"]).is_file():
                row.update(docid=existing["docid"], status="Already in library")
                continue
            try:
                pid, text = await full_text(remote, item)
                added = await asyncio.to_thread(save, col, item, pid, text)
                row.update(docid=docid_for(col.name, filename(pid)), status="Saved" if added else "Already saved")
            except ConsensusError as exc:
                row["error"] = str(exc)
            except OSError:
                row["error"] = "Could not save the Markdown file. Check folder permissions."
            except Exception:
                row["error"] = "Consensus could not deliver this paper. Try again later."
    return outcomes


def parse_doi(doi):
    doi = re.sub(r"^https?://(?:dx\.)?doi\.org/", "", doi.strip(), flags=re.I)
    if len(doi) > 500 or not DOI.fullmatch(doi):
        raise ConsensusError("Enter a DOI or doi.org link.")
    return doi


def make_endpoint(current_cfg, stores, runner):
    return import_endpoint(current_cfg, stores, runner, provider="Consensus",
                           actions=("search", "collections", "saved", "import"), credential=credential,
                           discover=discover, retrieve=retrieve, filename=filename, parse_doi=parse_doi)
