"""The local HTTP API behind the desktop app: status, collections, search, documents and indexing jobs."""

from __future__ import annotations

import subprocess
import time
from pathlib import Path

import numpy as np
import pytest
from starlette.testclient import TestClient

from zapiski.config import load_config
from zapiski.cli import main as cli_main
from zapiski.server import build_app
from zapiski.store import EMBED_DIM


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
            return np.ones((len(texts), EMBED_DIM), dtype=np.float32)

    monkeypatch.setattr("zapiski.indexer.LlamaDaemonManager", FakeDaemon)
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
    assert "<title>Zapiski</title>" in r.text


def test_server_sees_cli_writes_through_its_long_lived_store(client, cli_env, capsys):
    assert client.get("/api/status").json()["documents"] == 2
    (cli_env / "third.md").write_text("# Third\n\nLa Dépêche algérienne.\n", encoding="utf-8")
    assert cli_main(["update"]) == 0
    capsys.readouterr()
    assert client.get("/api/status").json()["documents"] == 3
    docs = client.get("/api/collections/lit/documents").json()
    assert [d["title"] for d in docs] == ["Long Document", "Short", "Third"]
    assert set(docs[0]) == {
        "docid", "rel_path", "title", "citekey", "authors", "year", "source_type", "line_count", "chunks",
        "label", "meta",
    }
    assert cli_main(["collection", "remove", "lit"]) == 0
    capsys.readouterr()
    assert client.get("/api/status").json()["documents"] == 0


def test_status_shape_is_unchanged(client):
    st = client.get("/api/status").json()
    assert set(st) == {
        "version", "db_path", "db_size_mb", "documents", "chunks", "embedded", "pending", "linked_citekeys",
        "by_kind", "integrity_ok", "orphans", "embed_model", "rerank_model", "daemons", "job",
    }
    assert st["db_path"] == str(load_config().store_path)


def test_index_page_is_titled_zapiski(client):
    assert "<title>Zapiski</title>" in client.get("/").text


def test_desktop_files_use_zapiski_names_only():
    import json
    root = Path(__file__).resolve().parent.parent / "desktop"
    main = (root / "main.js").read_text()
    assert "zapiski serve" in main or '"serve", "--port", "0"' in main
    assert "ZAPISKI_SERVE_READY" in main
    pkg = json.loads((root / "package.json").read_text())
    assert pkg["name"] == "zapiski-desktop" and pkg["productName"] == "Zapiski"
    for name in ("main.js", "preload.js", "package.json"):
        assert "qmd" not in (root / name).read_text().lower().replace("~/documents/qmd", ""), name
    assert "qmd" not in (root.parent / "src/zapiski/ui/app.js").read_text().lower().replace("qmd://", "")


def _set_label(cli_env, rel: str, label: str, **meta):
    from zapiski.store import Store, stable_doc_key

    store = Store.open(load_config().store_path)
    try:
        store.set_metadata(stable_doc_key("lit", rel), {"meta_source": "manual", "label": label, **meta})
    finally:
        store.close()


def test_documents_list_has_label_and_meta_sorted_by_label(client, cli_env):
    _set_label(cli_env, "long.md", "zeta 2001 — Long", meta_title="Long", meta_year=2001)
    _set_label(cli_env, "short.md", "Beta 1999 — Short", meta_title="Short", meta_year=1999)
    docs = client.get("/api/collections/lit/documents").json()
    assert [d["label"] for d in docs] == ["Beta 1999 — Short", "zeta 2001 — Long"]  # casefold order
    assert docs[0]["meta"]["meta_year"] == 1999 and docs[0]["meta"]["meta_title"] == "Short"
    assert {"title", "rel_path", "docid", "chunks"} <= set(docs[0])


def test_unresolved_documents_get_a_computed_label(client):
    docs = client.get("/api/collections/lit/documents").json()
    assert all(d["label"] for d in docs)


def test_search_hits_and_document_carry_label(client, cli_env):
    _set_label(cli_env, "short.md", "Beta 1999 — Short", meta_year=1999)
    h = client.post("/api/search", json={"mode": "keyword", "query": "Al-Umma founded"}).json()["results"][0]
    assert h["label"] == "Beta 1999 — Short"
    assert h["meta"]["meta_year"] == 1999
    doc = client.get("/api/document", params={"ref": h["docid"]}).json()
    assert doc["label"] == "Beta 1999 — Short"
    assert doc["meta"]["meta_year"] == 1999
    assert "title" in doc and "text" in doc


def test_vendored_markdown_files_are_served_as_javascript(client):
    for name in ("markdown-it.min.js", "markdown-it-footnote.min.js"):
        r = client.get(f"/ui/vendor/{name}")
        assert r.status_code == 200, name
        assert "javascript" in r.headers["content-type"], r.headers["content-type"]
        assert "@license MIT" in r.text[:200]
    r = client.get("/ui/reader.js")
    assert r.status_code == 200 and "javascript" in r.headers["content-type"]
    page = client.get("/").text
    assert page.index("/ui/vendor/markdown-it.min.js") < page.index("/ui/reader.js") < page.index("/ui/app.js")


def test_wheel_includes_the_vendored_ui_files():
    import tomllib

    root = Path(__file__).resolve().parent.parent
    cfg = tomllib.loads((root / "pyproject.toml").read_text())
    assert cfg["tool"]["hatch"]["build"]["targets"]["wheel"]["packages"] == ["src/zapiski"]
    for name in ("markdown-it.min.js", "markdown-it-footnote.min.js", "LICENSES.md"):
        assert (root / "src/zapiski/ui/vendor" / name).is_file(), name


def test_document_full_returns_every_line(client, cli_env):
    # A book-sized document (~1.4 MB, 20,000 lines), opened at a line: full=1 still returns all of it.
    lines = [f"Ligne {i} — " + "texte du livre " * 4 for i in range(1, 20001)]
    text = "\n".join(lines)
    assert len(text.encode()) > 1_400_000
    (cli_env / "book.md").write_text(text, encoding="utf-8")
    assert cli_main(["update"]) == 0
    docs = client.get("/api/collections/lit/documents").json()
    book = next(d["docid"] for d in docs if d["rel_path"] == "book.md")
    for ref in (book, f"{book}:8274", f"{book}:8274:5"):
        doc = client.get("/api/document", params={"ref": ref, "full": 1}).json()
        assert (doc["line_start"], doc["line_end"], doc["total_lines"]) == (1, 20000, 20000), ref
        assert doc["text"] == text
    # existing params behave as before
    part = client.get("/api/document", params={"ref": f"{book}:8274:5"}).json()
    assert (part["line_start"], part["line_end"]) == (8274, 8278)


def test_desktop_opens_only_web_links_outside():
    main = (Path(__file__).resolve().parent.parent / "desktop" / "main.js").read_text()
    assert "setWindowOpenHandler" in main
    assert "https?:" in main  # only http/https go to shell.openExternal
    assert "shell.openExternal(url); return" not in main


def test_reader_asks_for_the_whole_document():
    app = (Path(__file__).resolve().parent.parent / "src/zapiski/ui/app.js").read_text()
    assert "&full=1" in app


def test_newspaper_filters_and_article_lookup(client, monkeypatch):
    from zapiski import newspapers

    queries = []
    def fake_select(sql):
        queries.append(sql)
        return [{"id": "paper:1", "total": 1, "text": "خبر"}]

    monkeypatch.setattr(newspapers, "select", fake_select)
    params = {"q": "L'Écho", "language": "ar", "from": 1930, "to": 1940, "offset": 40}
    page = client.get("/api/newspapers", params=params).json()
    assert page["total"] == 1 and "al_umma" in page["papers"]
    assert "status = 'retained'" in queries[0] and "OFFSET 40" in queries[0]
    assert "issue_year >= 1930" in queries[0] and "issue_year <= 1940" in queries[0]
    assert newspapers.literal("L'Écho") in queries[0]
    assert client.get("/api/newspapers", params={"id": "paper:1"}).json()["text"] == "خبر"
    assert newspapers.literal("paper:1") in queries[-1]
    assert client.get("/api/newspapers?from=oops").status_code == 400


def test_missing_newspapers_does_not_block_literature(client, monkeypatch, tmp_path):
    monkeypatch.setenv("ZAPISKI_PRESS_PATH", str(tmp_path))
    assert client.get("/api/newspapers").status_code == 503
    assert client.get("/api/collections").status_code == 200


def test_connect_lance_table_and_read_by_source(client, tmp_path, monkeypatch):
    from zapiski import corpora
    import lancedb

    path = tmp_path / "letters.lancedb"
    lancedb.connect(path).create_table("letters", data=[
        {"number": 7, "name": "Alger", "body": "Été à Alger"},
        {"number": 8, "name": "Rabat", "body": "الرباط"},
    ])
    monkeypatch.setenv("ZAPISKI_PRESS_PATH", str(tmp_path / "absent"))
    body = {"path": str(path), "table": "letters", "text": "body", "title": "name", "id": "number"}
    try:
        schema = corpora.inspect_folder(str(path))[1]
    except (RuntimeError, subprocess.CalledProcessError):
        pytest.skip("requires DuckDB CLI with Lance")
    assert schema["letters"]["body"] == "VARCHAR"
    api = "/api/corpora"
    assert client.post(api, json={**body, "text": "invalid"}).status_code == 400
    key = client.post(api, json=body).json()["key"]
    assert client.get(api).json()[0]["count"] == 2
    url = f"{api}/{key}"
    assert client.get(url, params={"summary": 1, "q": "ete"}).json() == {"records": 2, "matches": 1}
    assert client.get(url, params={"summary": 1, "group": "year"}).status_code == 400
    result = client.get(url, params={"q": "ete"}).json()
    assert result["items"][0]["id"] == "7"
    assert client.get(url, params={"id": "8"}).json()["text"] == "الرباط"
    client.post(api, json={**body, "id": ""}).raise_for_status()
    auto_id = client.get(url, params={"q": "الرباط"}).json()["items"][0]["id"]
    assert client.get(url, params={"id": auto_id}).json()["title"] == "Rabat"
    client.post(api, json={"remove": key}).raise_for_status()
    assert client.get(api).json() == []
    assert (path / "letters.lance").exists()


def test_press_summary_uses_same_filtered_population(client, tmp_path, monkeypatch):
    import datetime
    import lancedb

    path = tmp_path / "press.lancedb"
    monkeypatch.setenv("ZAPISKI_PRESS_PATH", str(path))
    base = dict(newspaper="echo_alger", language="fr", issue_date=datetime.date(1935, 3, 5),
                issue_year=1935, title="Journal", text="Algérie", status="retained")
    lancedb.connect(path).create_table("articles", data=[
        base, dict(base, text="France"), dict(base, language="ar"), dict(base, status="rejected"),
        dict(base, newspaper="figaro"), dict(base, issue_date=datetime.date(1935, 3, 6))])
    params = dict(q="Algerie", newspaper="echo_alger", language="fr", summary=1, group="year",
                  start="1935-03-05", end="1935-03-05")
    url = "/api/corpora/press"
    r = client.get(url, params=params)
    if r.status_code == 503:
        pytest.skip("requires DuckDB CLI with Lance")
    assert r.json() == {"matches": 1, "records": 2, "groups": [{"bucket": 1935, "matches": 1, "records": 2}]}
    assert client.get(url, params={**params, "group": "invalid"}).status_code == 400
    assert client.get(url, params={**params, "end": "1935-02-30"}).status_code == 400


def test_search_scoped_to_document(client):
    docs = client.get("/api/collections/lit/documents").json()
    short = next(d["docid"] for d in docs if d["rel_path"] == "short.md")
    query = dict(mode="keyword", query="Al-Umma founded", docid=short)
    results = client.post("/api/search", json=query).json()["results"]
    assert results and {h["docid"] for h in results} == {short}
    assert not client.post("/api/search", json=dict(query, docid="#ffffff")).json()["results"]
    assert client.post("/api/search", json=dict(query, docid="")).status_code == 400


def test_library_models_validate_before_persisting(client, monkeypatch):
    from zapiski import model_settings as m
    cfg = load_config()
    cfg.models_dir.mkdir(exist_ok=True, parents=True)
    model = cfg.models_dir / 'example.gguf'
    model.touch()
    url = '/api/editor/models'
    opts = client.get(url).json()
    assert opts['dimensions'] == EMBED_DIM
    assert str(model) in opts['embed']['choices']
    assert client.post(url, json={'embed': '/bad.gguf', 'rebuild': True}).status_code == 400
    assert client.post(url, json={'embed': str(model)}).status_code == 400
    patch = {'embed': str(model), 'rebuild': True}
    assert client.post(url, json=patch, headers={'origin': 'https://example.org'}).status_code == 400
    monkeypatch.setattr(m.LlamaDaemonManager, 'embed_query', lambda *args: [0.1] * 512)
    assert '512' in client.post(url, json=patch).json()['error']
    assert load_config().embed_model == cfg.embed_model
    monkeypatch.setattr(m.LlamaDaemonManager, 'embed_query', lambda *args: [0.1] * EMBED_DIM)
    monkeypatch.setattr('zapiski.server.JobRunner.start', lambda *args: type('Job', (), {'id': 'test'}))
    assert client.post(url, json=patch).json()['job'] == 'test'
    assert load_config().embed_model == str(model)
    assert load_config().collections == cfg.collections


def test_archive_requires_explicit_configuration(monkeypatch, tmp_path):
    from zapiski import newspapers, corpora
    monkeypatch.delenv("ZAPISKI_PRESS_PATH", raising=False)
    monkeypatch.setenv("ZAPISKI_CONFIG_DIR", str(tmp_path))
    monkeypatch.setenv("HOME", str(tmp_path))
    archive = tmp_path / "Documents/corpus-presse-nlp/corpus.lancedb"
    (archive / "articles.lance").mkdir(parents=True)
    assert newspapers.press_path() is None
    assert corpora.sources() == []
    (tmp_path / "press-path.txt").write_text(str(archive))
    assert newspapers.press_path() == archive
