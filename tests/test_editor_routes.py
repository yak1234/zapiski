"""Editor routes: chat storage in the `editor_chats` table and BibTeX for a document."""

from __future__ import annotations

import json
import time

import pytest
from starlette.testclient import TestClient

from zapiski.config import load_config
from zapiski.server import build_app
from zapiski.store import Store


@pytest.fixture
def client(cli_env):
    return TestClient(build_app(load_config()))


def _put(client, chat_id, folder, title, messages):
    return client.put(f"/api/editor/chats/{chat_id}", json={"folder": folder, "title": title, "messages": messages})


def test_put_get_round_trip_keeps_a_huge_message_whole(client):
    big = "é" * 200_000
    msgs = [{"role": "user", "content": big}, {"role": "assistant", "content": "ok"}]
    assert _put(client, "c1", "/a/b", "First", msgs).status_code == 200
    got = client.get("/api/editor/chats/c1").json()
    assert got["chat_id"] == "c1" and got["folder"] == "/a/b" and got["title"] == "First"
    assert got["messages"] == msgs
    assert len(got["messages"][0]["content"]) == 200_000
    assert isinstance(got["updated"], float)


def test_put_again_replaces_the_chat(client):
    _put(client, "c1", "/a", "One", [{"n": 1}])
    _put(client, "c1", "/a", "Two", [{"n": 1}, {"n": 2}])
    got = client.get("/api/editor/chats/c1").json()
    assert got["title"] == "Two" and len(got["messages"]) == 2
    assert len(client.get("/api/editor/chats", params={"folder": "/a"}).json()) == 1


def test_list_filters_by_folder_and_sorts_newest_first(client):
    _put(client, "old", "/a", "Old", [])
    time.sleep(0.01)
    _put(client, "other", "/b", "Other", [])
    time.sleep(0.01)
    _put(client, "new", "/a", "New", [])
    rows = client.get("/api/editor/chats", params={"folder": "/a"}).json()
    assert [r["chat_id"] for r in rows] == ["new", "old"]
    assert set(rows[0]) == {"chat_id", "title", "updated"}


def test_folder_with_a_quote_is_matched_literally(client):
    _put(client, "q", "/it's", "Q", [])
    assert [r["chat_id"] for r in client.get("/api/editor/chats", params={"folder": "/it's"}).json()] == ["q"]


def test_delete_and_missing(client):
    _put(client, "c1", "/a", "One", [])
    assert client.delete("/api/editor/chats/c1").status_code == 200
    assert client.get("/api/editor/chats/c1").status_code == 404
    assert client.delete("/api/editor/chats/c1").status_code == 404
    assert client.get("/api/editor/chats", params={"folder": "/a"}).json() == []


def test_list_needs_folder_and_put_needs_a_body(client):
    assert client.get("/api/editor/chats").status_code == 400
    assert client.put("/api/editor/chats/x", json={"folder": "/a"}).status_code == 400


def _set_meta(cli_env, ref, **assign):
    cfg = load_config()
    store = Store.open(cfg.store_path)
    try:
        row = store.find_document(ref)
        from zapiski import metadata

        store.set_metadata(row["doc_key"], metadata.manual_meta(row, assign).row())
        return row["docid"]
    finally:
        store.close()


def test_bibtex_for_a_document_with_metadata(client, cli_env):
    docid = _set_meta(cli_env, "short.md", title="Al-Umma and the Press", creators="Ahmed Boucherf; Sara Lin",
                      year="1930", container="Revue Africaine", doi="10.1234/abc.5")
    for ref in (docid, "short.md", f"zapiski://lit/short.md", f"qmd://lit/short.md"):
        res = client.get("/api/bibtex", params={"docid": ref})
        assert res.status_code == 200, (ref, res.text)
        body = res.json()
        assert body["key"] == "boucherf1930al"
        bib = body["bibtex"]
        assert bib.startswith("@article{boucherf1930al,")
        assert "title = {Al-Umma and the Press}" in bib
        assert "author = {Boucherf, Ahmed and Lin, Sara}" in bib
        assert "year = {1930}" in bib
        assert "doi = {10.1234/abc.5}" in bib
        assert "journal = {Revue Africaine}" in bib


def test_bibtex_uses_the_citekey_when_the_doc_has_one(client, cli_env):
    docid = _set_meta(cli_env, "short.md", title="T", creators="A B", year="2001")
    cfg = load_config()
    store = Store.open(cfg.store_path)
    try:
        row = store.find_document(docid)
        with store.writing():
            store._table("documents").update(where=f"doc_key = '{row['doc_key']}'", values={"citekey": "umma30"})
    finally:
        store.close()
    body = client.get("/api/bibtex", params={"docid": docid}).json()
    assert body["key"] == "umma30"
    assert body["bibtex"].startswith("@misc{umma30,")


def test_bibtex_unknown_is_404_and_unresolved_is_422(client, cli_env):
    store = Store.open(load_config().store_path)
    try:
        with store.writing():
            store._table("documents").update(where="rel_path = 'short.md'", values={"meta_title": None, "meta_source": None})
    finally:
        store.close()
    assert client.get("/api/bibtex", params={"docid": "#zzzzzz"}).status_code == 404
    assert client.get("/api/bibtex").status_code == 400
    res = client.get("/api/bibtex", params={"docid": "short.md"})
    assert res.status_code == 422
    assert "metadata" in res.json()["error"]


def test_bibtex_escapes_special_characters(client, cli_env):
    docid = _set_meta(cli_env, "short.md", title="R&D 50% of a_b #1 $5", creators="A B", year="2001")
    bib = client.get("/api/bibtex", params={"docid": docid}).json()["bibtex"]
    assert r"title = {R\&D 50\% of a\_b \#1 \$5}" in bib


def test_optimize_keeps_chats_whole(cli_env):
    store = Store.open(load_config().store_path)
    try:
        for i in range(4):
            store.put_chat("c", "/a", f"t{i}", json.dumps(["x" * 100_000, i]), float(i))
        store.optimize()
        row = store.get_chat("c")
        assert row["title"] == "t3" and json.loads(row["messages_json"]) == ["x" * 100_000, 3]
    finally:
        store.close()


def test_citation_sources_include_generated_keys(client, cli_env):
    docid = _set_meta(cli_env, "short.md", title="Al-Umma and the Press", creators="Ahmed Boucherf", year="1930")
    rows = client.get("/api/editor/citation-sources").json()
    assert any(r["key"] == "boucherf1930al" and r["docid"] == docid for r in rows)
    assert all("raw_text" not in r for r in rows)
