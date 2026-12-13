"""The local HTTP API behind the desktop app: status, collections, search, documents and indexing jobs."""

from __future__ import annotations

import time
from pathlib import Path

import numpy as np
import pytest
from starlette.testclient import TestClient

from qmd_next.config import load_config
from qmd_next.server import build_app


@pytest.fixture
def client(cli_env):
    return TestClient(build_app(load_config()))


def _wait_job(client: TestClient, job_id: str, timeout: float = 20.0) -> dict:
    deadline = time.time() + timeout
    while time.time() < deadline:
        job = client.get(f"/api/jobs/{job_id}").json()
        if job["state"] in ("done", "error"):
            return job
        time.sleep(0.05)
    raise AssertionError(f"job {job_id} did not finish")


def test_status_reports_index_totals(client):
    st = client.get("/api/status").json()
    assert st["documents"] == 2
    assert st["chunks"] >= 2
    assert st["pending"] == st["chunks"]  # nothing embedded in the fixture
    assert st["integrity_ok"] is True
    assert "body" in st["by_kind"]


def test_collections_lists_counts_and_files(client, cli_env):
    (cli_env / "orig.pdf").write_bytes(b"%PDF-1.4")
    cols = client.get("/api/collections").json()
    assert [c["name"] for c in cols] == ["lit"]
    lit = cols[0]
    assert lit["docs"] == 2
    assert lit["path"] == str(cli_env.resolve())
    assert lit["pattern"] == "**/*.md"
    assert lit["files"]["md"] == 2
    assert lit["files"]["pdf"] == 1


def test_documents_of_a_collection(client):
    docs = client.get("/api/collections/lit/documents").json()
    assert sorted(d["rel_path"] for d in docs) == ["long.md", "short.md"]
    assert all(d["docid"].startswith("#") for d in docs)
    assert all(d["chunks"] >= 1 for d in docs)


def test_keyword_search_returns_hits_with_location(client):
    res = client.post("/api/search", json={"mode": "keyword", "query": "Al-Umma founded"}).json()
    hits = res["results"]
    assert hits and hits[0]["rel_path"] == "short.md"
    h = hits[0]
    assert h["docid"].startswith("#")
    assert h["line"] == 3
    assert h["kind"] == "body"
    assert "Al-Umma" in h["snippet"]
    assert "bm25" in h["scores"]


def test_search_kind_filter_excludes_unselected_kinds(client):
    res = client.post("/api/search", json={"mode": "keyword", "query": "Al-Umma", "kinds": ["footnote"]}).json()
    assert res["results"] == []


def test_search_requires_some_text(client):
    r = client.post("/api/search", json={"mode": "keyword"})
    assert r.status_code == 400


def test_document_returns_whole_file_or_a_range(client):
    docid = client.get("/api/collections/lit/documents").json()
    long_id = next(d["docid"] for d in docid if d["rel_path"] == "long.md")
    whole = client.get("/api/document", params={"ref": long_id}).json()
    assert whole["line_start"] == 1 and whole["line_end"] == 300 and whole["total_lines"] == 300
    part = client.get("/api/document", params={"ref": long_id, "from": 100, "count": 5}).json()
    assert (part["line_start"], part["line_end"]) == (100, 104)
    assert part["text"].splitlines()[0] == "Line number 100 about the colonial press."


def test_document_not_found_is_404(client):
    assert client.get("/api/document", params={"ref": "#ffffff"}).status_code == 404


def test_add_collection_then_update_job_indexes_it(client, tmp_path: Path):
    new = tmp_path / "press"
    new.mkdir()
    (new / "a.md").write_text("# A\n\nL'Écho d'Alger reported the strike.\n", encoding="utf-8")
    r = client.post("/api/collections", json={"path": str(new), "name": "press", "context": "Press history"})
    assert r.status_code == 201
    assert load_config().collections["press"].context == {"": "Press history"}

    job = client.post("/api/jobs", json={"action": "update", "collection": "press"}).json()
    done = _wait_job(client, job["id"])
    assert done["state"] == "done", done
    assert done["result"]["sync"][0]["added"] == 1
    names = [c["name"] for c in client.get("/api/collections").json()]
    assert names == ["lit", "press"]


def test_add_collection_rejects_missing_folder_and_duplicate_name(client, tmp_path: Path):
    assert client.post("/api/collections", json={"path": str(tmp_path / "nope")}).status_code == 400
    other = tmp_path / "other"
    other.mkdir()
    assert client.post("/api/collections", json={"path": str(other), "name": "lit"}).status_code == 409


def test_embed_job_reports_progress_and_finishes(client, monkeypatch):
    calls: list[int] = []

    class FakeDaemon:
        def __init__(self, cfg):
            pass

        def format_document(self, text, title):
            return f"{title}\n{text}"

        def embed_texts(self, texts, batch_size=24):
            calls.append(len(texts))
            return np.ones((len(texts), 8), dtype=np.float32)

    monkeypatch.setattr("qmd_next.indexer.LlamaDaemonManager", FakeDaemon)
    job = client.post("/api/jobs", json={"action": "embed"}).json()
    done = _wait_job(client, job["id"])
    assert done["state"] == "done", done
    assert done["done"] == done["total"] == sum(calls)
    assert client.get("/api/status").json()["pending"] == 0


def test_unknown_job_action_is_400(client):
    assert client.post("/api/jobs", json={"action": "explode"}).status_code == 400


def test_index_page_is_served(client):
    r = client.get("/")
    assert r.status_code == 200
    assert "<title>QMD</title>" in r.text
