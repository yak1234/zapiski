"""Read-only Readwise Reader documents and separate highlight notebooks."""
import asyncio
import json
import os
import re
import shutil
import subprocess
from pathlib import Path

import httpx

from .literature_import import ImportFailure, make_endpoint as import_endpoint, publish
from .store import docid_for


def credential():
    for name in ("READWISE_TOKEN", "READWISE"):
        if key := os.getenv(name, "").strip():
            return key
    for name in ("READWISE_TOKEN", "READWISE"):
        try:
            key = subprocess.check_output(
                ["doppler", "secrets", "get", name, "-p", "secrets", "-c", "dev", "--plain"],
                text=True, stderr=subprocess.DEVNULL, timeout=10).strip()
            if key:
                return key
        except (OSError, subprocess.SubprocessError):
            continue
    raise ImportFailure("Set READWISE_TOKEN or connect Doppler to secrets/dev.")


async def get(key, path, **params):
    async with httpx.AsyncClient(timeout=35) as client:
        r = await client.get("https://readwise.io/api/" + path, params=params,
                             headers={"Authorization": "Token " + key})
    if r.status_code == 429:
        raise ImportFailure("Readwise rate limit reached. Try again in a minute.")
    if r.status_code in (401, 403):
        raise ImportFailure("Readwise rejected the token. Check READWISE_TOKEN in Doppler.")
    if not r.is_success:
        raise ImportFailure(f"Readwise returned HTTP {r.status_code}. Try again later.")
    return r.json()


def search(query):
    # Finder launches do not always inherit the shell's Node installation.
    cli = shutil.which("readwise") or next((Path.home() / ".local/share/pi-node").glob("*/bin/readwise"), None)
    if not cli:
        raise ImportFailure("Content search requires the Readwise CLI. Browse Reader or Highlights instead.")
    env = dict(os.environ, PATH=str(Path(cli).parent) + os.pathsep + os.environ.get("PATH", ""))
    try:
        return json.loads(subprocess.check_output(
            [str(cli), "--json", "reader-search-documents", "--query=" + query, "--limit", "20"],
            env=env, stderr=subprocess.DEVNULL, text=True, timeout=40))
    except (OSError, ValueError, subprocess.SubprocessError):
        raise ImportFailure("Content search failed. Check your connection and run readwise login.") from None


async def discover(key, action, body):
    query = (body.get("query") or "").strip()
    cursor = body.get("cursor") or ""
    more = False
    highlights = action == "highlights"
    if action == "search":
        if not query:
            raise ImportFailure("Enter a search term.")
        rows = await asyncio.to_thread(search, query)
    elif highlights:
        data = await get(key, "v2/books/", page_size=20, page=int(body.get("page", 1)))
        rows, more = data["results"], bool(data.get("next"))
    else:
        params = {"limit": 20}
        if cursor:
            params["pageCursor"] = cursor
        if query:
            params["tag"] = query
        if action != "reader":
            params["location"] = action
        data = await get(key, "v3/list/", **params)
        rows, cursor = data["results"], data.get("nextPageCursor")
        more = bool(cursor)
    items = []
    for row in rows:
        if not highlights and (row.get("parent_id") or row.get("category") in ("note", "highlight")):
            continue
        uid = str(row.get("document_id") or row["id"])
        if not re.fullmatch(r"[a-zA-Z0-9_-]{1,100}", uid):
            continue
        kind = "highlights" if highlights else "reader"
        detail = (f'{row["num_highlights"]} highlights' if highlights else
                  " · ".join(filter(None, (row.get("category"), row.get("location"), *(list(row.get("tags") or {})[:4])))))
        preview = row.get("summary") or (row.get("matches") or [{}])[0].get("plaintext")
        items.append(dict(id=kind + "-" + uid, title=row.get("title") or uid,
                          authors=[row["author"]] if row.get("author") else [], journal=detail,
                          abstract=(preview or "")[:1500], available=False if highlights and not row["num_highlights"] else None))
    return dict(papers=items, more=more, cursor=cursor)


def markdown(html):
    if not html:
        raise ImportFailure("Reader has no extracted text for this document.")
    try:
        text = subprocess.check_output(
            ["pandoc", "--sandbox", "-f", "html", "-t", "gfm-raw_html", "--wrap=none"],
            input=html, text=True, timeout=30, stderr=subprocess.DEVNULL).strip()
    except (subprocess.SubprocessError, OSError):
        raise ImportFailure("Could not convert Reader text. Check that Pandoc is installed.") from None
    if not re.search(r"\w", re.sub(r"!\[.*?\]\(.*?\)", "", text)):
        raise ImportFailure("Reader returned no readable text.")
    return text


async def content(key, item):
    kind, uid = item["id"].split("-", 1)
    if kind == "reader":
        data = await get(key, "v3/list/", id=uid, withHtmlContent="true")
        doc = next((d for d in data["results"] if str(d["id"]) == uid), None)
        if not doc:
            raise ImportFailure("Document unavailable. Check that the CLI and Doppler use the same account.")
        text = await asyncio.to_thread(markdown, doc.get("html_content"))
    else:
        data = await get(key, "v2/export/", ids=uid)
        doc = next((d for d in data["results"] if str(d["user_book_id"]) == uid and not d.get("is_deleted")), None)
        if not doc or data.get("nextPageCursor"):
            raise ImportFailure("Readwise did not return a complete highlight notebook.")
        parts = []
        for h in doc["highlights"]:
            if h.get("is_deleted") or not h.get("text"):
                continue
            block = "> " + h["text"].replace("\n", "\n> ")
            if h.get("location_type") == "page" and h.get("location"):
                block += f'\n\nPage {h["location"]}'
            if h.get("note"):
                block += "\n\n**Note** " + h["note"]
            parts.append(block)
        if not parts:
            raise ImportFailure("No highlights available.")
        text = "# Readwise highlights\n\n" + "\n\n---\n\n".join(parts)
    title = doc.get("title") or item["title"]
    meta = dict(title=title if kind == "reader" else "Highlights — " + title,
                readwise_id=uid, readwise_kind=kind)
    if doc.get("author"):
        meta["authors"] = [doc["author"]]
    if url := doc.get("source_url") or doc.get("url") or doc.get("readwise_url"):
        meta["source"] = url
    return meta, text


def filename(pid):
    return "readwise-" + pid + ".md"


async def retrieve(key, col, items, store):
    results = []
    for item in items:
        row = {"title": item["title"]}
        results.append(row)
        name = filename(item["id"])
        try:
            added = False
            if not (col.path / name).exists():
                meta, text = await content(key, item)
                added = await asyncio.to_thread(publish, col, name, meta, text)
            row.update(docid=docid_for(col.name, name), status="Saved" if added else "Already saved")
        except ImportFailure as exc:
            row["error"] = str(exc)
        except (httpx.HTTPError, OSError, ValueError, KeyError, TypeError):
            row["error"] = "Could not retrieve or save this item. Check your connection and folder permissions."
    return results


def make_endpoint(current_cfg, stores, runner):
    return import_endpoint(current_cfg, stores, runner, provider="Readwise",
                           actions=("reader", "new", "later", "shortlist", "archive", "feed", "search", "highlights", "import"),
                           credential=credential, discover=discover, retrieve=retrieve, filename=filename)
