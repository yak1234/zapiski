"""LanceDB Store: tables, stable doc ids, writes, reads, filters and versions."""

from __future__ import annotations

import hashlib
import multiprocessing
from pathlib import Path

import pytest

from zapiski.filters import SearchFilters
from zapiski.store import Store, docid_for, stable_doc_key


def _doc(collection: str, rel_path: str, *, citekey: str | None = None, title: str = "A Title") -> dict:
    return {
        "doc_key": stable_doc_key(collection, rel_path),
        "docid": docid_for(collection, rel_path),
        "collection": collection,
        "rel_path": rel_path,
        "abs_path": f"/abs/{collection}/{rel_path}",
        "source_type": "md",
        "sha256": hashlib.sha256(rel_path.encode()).hexdigest(),
        "mtime_ns": 1,
        "size_bytes": 10,
        "title": title,
        "citekey": citekey,
        "authors": "Doe, J.",
        "year": "2020",
        "page_count": None,
        "line_count": 3,
        "raw_text": "line one\nline two\nline three",
        "updated_at": 1.0,
    }


def _sections(n: int) -> list[dict]:
    return [
        {
            "section_seq": i,
            "parent_seq": None,
            "level": 1,
            "heading": f"H{i}",
            "heading_path": f"H{i}",
            "line_start": i + 1,
            "line_end": i + 1,
            "page_start": None,
            "page_end": None,
        }
        for i in range(n)
    ]


def _chunks(n: int, kind: str = "body") -> list[dict]:
    return [
        {
            "seq": i,
            "kind": kind,
            "title": "",
            "heading_path": "H0",
            "text": f"chunk text {i}",
            "line_start": 1,
            "line_end": 1,
            "page_num": None,
            "char_start": 0,
            "char_end": 12,
        }
        for i in range(n)
    ]


def _add(store: Store, collection: str, rel_path: str, n_chunks: int = 3, **kw) -> dict:
    doc = _doc(collection, rel_path, **kw)
    store.replace_document(doc, _sections(2), _chunks(n_chunks))
    return doc


def test_docid_is_stable_across_content_and_extension():
    a = docid_for("lit", "a/x.md")
    assert a == docid_for("lit", "a/x.pdf")
    assert a.startswith("#")
    assert len(a) == 7
    assert stable_doc_key("lit", "a/x.md") == "lit/a/x"
    assert a == "#" + hashlib.sha256(b"lit/a/x").hexdigest()[:6]


def test_replace_document_roundtrip(tmp_path):
    store = Store.open(tmp_path / "zapiski.lancedb")
    doc = _add(store, "lit", "x.md", n_chunks=3)
    assert store.stats()["chunks"] == 3
    assert store.stats()["documents"] == 1
    ids = [c["chunk_id"] for c in store._chunks_for(doc["doc_key"])]
    rows = store.chunks_by_ids(ids)
    assert set(rows) == set(ids)
    for row in rows.values():
        assert row["collection"] == "lit"
        assert row["docid"] == doc["docid"]
        assert row["kind"] == "body"
        assert row["doc_title"] == "A Title"
    store.replace_document(doc, _sections(1), _chunks(2))
    st = store.stats()
    assert st["chunks"] == 2
    assert st["documents"] == 1
    assert st["unembedded_chunks"] == 2
    assert store.document_by_key(doc["doc_key"])["raw_text"] == doc["raw_text"]
    assert store.integrity()["ok"] is True
    # new chunk ids never reuse ids below the current max
    assert min(store.next_chunk_ids(2)) > max(c["chunk_id"] for c in store._chunks_for(doc["doc_key"])) - 1
    store.close()


def test_find_document_precedence(tmp_path):
    store = Store.open(tmp_path / "zapiski.lancedb")
    doc = _add(store, "lit", "x.md", citekey="smith2020", title="On Things")
    other = _add(store, "lit", "deep/folder/other_paper.md", title="Something Else")

    assert store.find_document(doc["docid"])["doc_key"] == doc["doc_key"]
    store.add_alias("#abc123", doc["doc_key"])
    assert store.find_document("#abc123")["doc_key"] == doc["doc_key"]
    assert store.find_document("zapiski://lit/x.md")["doc_key"] == doc["doc_key"]
    assert store.find_document("Smith2020")["doc_key"] == doc["doc_key"]
    assert store.find_document("other_pap")["doc_key"] == other["doc_key"]
    assert store.find_document("lit/deep/folder/other_paper.md")["doc_key"] == other["doc_key"]
    assert store.find_document("x.md", collections=["nope"]) is None
    assert store.find_document("#ffffff") is None
    store.close()


def test_delete_collection_leaves_nothing(tmp_path):
    store = Store.open(tmp_path / "zapiski.lancedb")
    _add(store, "a", "one.md")
    _add(store, "a", "two.md")
    _add(store, "b", "three.md")
    store.add_bib_entries([{"collection": "a", "citekey": "k1", "title": "T", "authors": "", "year": "", "entry_type": "misc"}])
    from zapiski import lexical
    from zapiski.store import EMBED_DIM

    ids = sorted(store._column("chunks", "chunk_id"))
    store.set_vectors(ids, [[1.0] * EMBED_DIM] * len(ids), "m")
    lexical.ensure_indexes(store)
    assert lexical.bm25_candidates(store, "chunk text", SearchFilters(collections=["a"]))[0]
    assert store.delete_collection("a") == 2
    assert lexical.bm25_candidates(store, "chunk text", SearchFilters(collections=["a"]))[0] == []
    bm25_all = lexical.bm25_candidates(store, "chunk text", SearchFilters())[0]
    assert {store.chunks_by_ids([c for c, _ in bm25_all])[c]["collection"] for c, _ in bm25_all} == {"b"}
    vec_hits = store._table("chunks").search([1.0] * EMBED_DIM).limit(100).to_arrow().to_pylist()
    assert len(vec_hits) == 3 and {h["collection"] for h in vec_hits} == {"b"}
    assert store.stats(["a"])["chunks"] == 0
    assert store.stats(["a"])["documents"] == 0
    assert store.stats(["b"])["chunks"] == 3
    chunks = store.db.open_table("chunks")
    assert chunks.count_rows("collection = 'a'") == 0
    assert store.db.open_table("sections").count_rows() == 2
    assert store.db.open_table("bib_entries").count_rows("collection = 'a'") == 0
    assert store.integrity()["ok"] is True
    store.close()


def test_filter_sql_quotes_values(tmp_path):
    store = Store.open(tmp_path / "zapiski.lancedb")
    _add(store, "lit", "x.md", citekey="o'brien")
    _add(store, "lit", "y.md")
    chunks = store.db.open_table("chunks")

    where = store.filter_sql(SearchFilters(doc_filter="o'brien"))
    assert chunks.count_rows(where) == 3

    where = store.filter_sql(SearchFilters(collections=["lit", "it's"], exclude_kinds={"index"}))
    assert chunks.count_rows(where) == 6

    doc = store.find_document("x.md")
    assert chunks.count_rows(store.filter_sql(SearchFilters(doc_filter=doc["docid"]))) == 3
    store.add_alias("#00aa11", doc["doc_key"])
    assert chunks.count_rows(store.filter_sql(SearchFilters(doc_filter="#00aa11"))) == 3
    assert chunks.count_rows(store.filter_sql(SearchFilters(doc_filter="zapiski://lit/y.md"))) == 3
    assert chunks.count_rows(store.filter_sql(SearchFilters(include_kinds={"footnote"}))) == 0
    assert store.filter_sql(SearchFilters()) == ""
    store.close()


def test_versions_tag_and_restore(tmp_path):
    store = Store.open(tmp_path / "zapiski.lancedb")
    _add(store, "lit", "x.md", n_chunks=3)
    store.tag("t1")
    v1 = next(v["version"] for v in store.list_versions() if "t1" in v["tags"])
    _add(store, "lit", "y.md", n_chunks=4)
    assert store.stats()["chunks"] == 7
    assert store.version() > v1
    store.restore(v1)
    assert store.stats()["chunks"] == 3
    assert store.stats()["documents"] == 1
    store.optimize()
    assert store.stats()["chunks"] == 3
    store.close()


def test_failed_replace_leaves_previous_document_intact(tmp_path):
    store = Store.open(tmp_path / "zapiski.lancedb")
    doc = _add(store, "lit", "x.md", n_chunks=3)
    old_ids = sorted(c["chunk_id"] for c in store._chunks_for(doc["doc_key"]))
    bad = _chunks(3)
    del bad[1]["text"]
    with pytest.raises(ValueError, match="text"):
        store.replace_document(dict(doc, sha256="NEW"), _sections(2), bad)
    assert store.document_by_key(doc["doc_key"])["sha256"] == doc["sha256"]
    assert sorted(c["chunk_id"] for c in store._chunks_for(doc["doc_key"])) == old_ids
    assert store.db.open_table("sections").count_rows() == 2
    with pytest.raises(ValueError, match="chunk_id"):
        store.replace_document(doc, _sections(1), [dict(_chunks(1)[0], chunk_id=999)])
    assert store.stats()["chunks"] == 3
    store.close()


def test_integrity_reports_documents_without_chunks(tmp_path):
    store = Store.open(tmp_path / "zapiski.lancedb")
    doc = _add(store, "lit", "x.md", n_chunks=2)
    store.db.open_table("chunks").delete(f"doc_key = '{doc['doc_key']}'")
    report = store.integrity()
    assert report["docs_without_chunks"] == 1
    assert report["docs_without_chunks_keys"] == [doc["doc_key"]]
    store.close()


def _replace_many(path: str, collection: str, n_docs: int) -> None:
    store = Store.open(Path(path))
    for i in range(n_docs):
        doc = _doc(collection, f"doc{i}.md")
        store.replace_document(doc, _sections(1), _chunks(3))
    store.close()


def test_concurrent_writers_allocate_unique_chunk_ids(tmp_path):
    path = tmp_path / "zapiski.lancedb"
    Store.open(path).close()
    ctx = multiprocessing.get_context("spawn")
    procs = [ctx.Process(target=_replace_many, args=(str(path), col, 15)) for col in ("a", "b")]
    for p in procs:
        p.start()
    for p in procs:
        p.join(timeout=300)
        assert p.exitcode == 0
    store = Store.open(path)
    ids = store._column("chunks", "chunk_id")
    assert len(ids) == 2 * 15 * 3
    assert len(set(ids)) == len(ids)
    versions = [v["version"] for v in store.list_versions()]
    assert len(set(versions)) == len(versions)
    store.close()


_OTHER_PROCESS = """
import sys
from pathlib import Path
sys.path.insert(0, {tests_dir!r})
from test_store import _add, _doc, _sections, _chunks
from zapiski.store import Store

store = Store.open(Path({path!r}))
action = sys.argv[1]
if action == "add":
    _add(store, "lit", "new.md", n_chunks=2)
elif action == "replace":
    new_chunks = [{{**c, "text": f"fresh text {{c['seq']}}"}} for c in _chunks(2)]
    store.replace_document(_doc("lit", "replaced.md", title="Second Title"), _sections(1), new_chunks)
elif action == "delete":
    store.delete_document("lit/gone")
else:
    raise SystemExit(f"unknown action {{action}}")
store.close()
"""


def test_long_lived_store_sees_other_process_writes(tmp_path):
    """The app server keeps one Store open; a separate `zapiski update` process must show up without reopening."""
    import subprocess
    import sys

    path = tmp_path / "store"
    a = Store.open(path)
    _add(a, "lit", "gone.md", n_chunks=1)
    _add(a, "lit", "replaced.md", n_chunks=3, title="First Title")
    assert a.stats()["documents"] == 2 and a.stats()["chunks"] == 4
    assert a.document_by_key("lit/replaced")["title"] == "First Title"
    old_ids = [c["chunk_id"] for c in a._chunks_for("lit/replaced")]
    assert len(old_ids) == 3
    assert set(a.chunks_by_ids(old_ids)) == set(old_ids)

    code = _OTHER_PROCESS.format(tests_dir=str(Path(__file__).parent), path=str(path))

    def run_other(action: str) -> None:
        subprocess.run([sys.executable, "-c", code, action], check=True, capture_output=True, text=True)

    run_other("add")
    stats = a.stats()
    assert stats["documents"] == 3 and stats["chunks"] == 6
    assert a.document_by_key("lit/new") is not None

    run_other("replace")
    assert a.document_by_key("lit/replaced")["title"] == "Second Title"
    assert a.chunks_by_ids(old_ids) == {}  # old chunk rows are gone
    new_rows = a._chunks_for("lit/replaced")
    assert [r["text"] for r in new_rows] == ["fresh text 0", "fresh text 1"]
    new_ids = [r["chunk_id"] for r in new_rows]
    assert not set(new_ids) & set(old_ids)
    assert {i: r["text"] for i, r in a.chunks_by_ids(new_ids).items()} == dict(zip(new_ids, ["fresh text 0", "fresh text 1"]))
    assert a.chunks_by_ids(new_ids)[new_ids[0]]["doc_title"] == "Second Title"
    assert a.stats()["chunks"] == 5  # 1 gone + 2 new + 2 new.md

    run_other("delete")
    assert a.document_by_key("lit/gone") is None
    assert a._chunks_for("lit/gone") == []
    stats = a.stats()
    assert stats["documents"] == 2 and stats["chunks"] == 4
    b = Store.open(path)
    assert a.version() == b.version()
    b.close()
    a.close()


def test_set_vectors_writes_only_unchanged_existing_chunks(tmp_path: Path):
    from zapiski.store import EMBED_DIM

    store = Store.open(tmp_path / "s.lancedb")
    _add(store, "lit", "a.md", 3)
    rows = sorted(store._rows("chunks"), key=lambda r: r["chunk_id"])
    ids = [r["chunk_id"] for r in rows]
    expected = [(r["title"], r["heading_path"], r["text"]) for r in rows]
    expected[1] = (expected[1][0], expected[1][1], "text that changed meanwhile")
    written = store.set_vectors([*ids, 999], [[0.5] * EMBED_DIM] * 4, "m", expected=[*expected, ("", "", "")])
    assert written == 2
    after = store.chunks_by_ids(ids)
    assert [after[i]["embed_model"] for i in ids] == ["m", None, "m"]
    assert after[ids[0]]["vector"] == [0.5] * EMBED_DIM

    with pytest.raises(ValueError, match="dimensions"):
        store.set_vectors([ids[0]], [[0.5] * 3], "m")


def test_update_document_fields_copies_title_to_chunk_doc_title(tmp_path: Path):
    store = Store.open(tmp_path / "s.lancedb")
    doc = _add(store, "lit", "a.md", title="Old Title")
    key = stable_doc_key("lit", "a.md")
    store.update_document_fields(key, {"title": "New Title", "citekey": "doe2020"})
    assert store.document_by_key(key)["title"] == "New Title"
    rows = store.document_chunks(key)
    assert rows and all(r["doc_title"] == "New Title" and r["citekey"] == "doe2020" for r in rows)
    assert all(r["title"] == "" for r in rows)  # the chunk's own section title is untouched
    assert doc["title"] == "Old Title"


def test_open_repairs_an_empty_store_log(tmp_path):
    """A crash between creating the tables and writing the first log row leaves store_log empty;
    the next open writes the `create` row so version() and every write work."""
    path = tmp_path / "zapiski.lancedb"
    Store.open(path).close()
    store = Store.open(path)
    store._log_table().delete("true")
    assert store._log_table().count_rows() == 0
    store.close()

    store = Store.open(path)
    try:
        assert store.version() == 1
        assert store.list_versions()[-1]["op"] == "create"
        _add(store, "lit", "x.md", n_chunks=2)
        assert store.version() == 2
    finally:
        store.close()


_HOLDER_WAITER = """
import sys
from pathlib import Path
sys.path.insert(0, {tests_dir!r})
from test_store import _add
from zapiski.store import Store

store = Store.open(Path({path!r}))
_add(store, "lit", "second.md", n_chunks=1)
store.close()
print("done", flush=True)
"""


def test_second_writer_says_it_is_waiting_for_the_lock(tmp_path):
    """A writer that finds the lock held prints one line to stderr, then waits for it."""
    import fcntl
    import os
    import subprocess
    import sys
    import time

    path = tmp_path / "zapiski.lancedb"
    Store.open(path).close()
    fd = os.open(path / ".zapiski-write.lock", os.O_RDWR | os.O_CREAT, 0o644)
    fcntl.flock(fd, fcntl.LOCK_EX)
    code = _HOLDER_WAITER.format(tests_dir=str(Path(__file__).parent), path=str(path))
    proc = subprocess.Popen([sys.executable, "-c", code], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    try:
        import selectors

        sel = selectors.DefaultSelector()
        sel.register(proc.stderr, selectors.EVENT_READ)
        ready = sel.select(timeout=60)
        sel.close()
        assert ready, "the waiting writer printed nothing to stderr"
        first = proc.stderr.readline()
        assert first.strip() == "waiting for another zapiski write to finish…"
        time.sleep(0.5)
        assert proc.poll() is None  # still blocked while the lock is held
    finally:
        fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)
    out, err = proc.communicate(timeout=120)
    assert proc.returncode == 0, err
    assert out.strip() == "done"
    assert "waiting for another zapiski write" not in err  # printed once only
    store = Store.open(path)
    try:
        assert store.stats()["documents"] == 1
    finally:
        store.close()


def test_uncontended_writer_prints_nothing(tmp_path, capsys):
    store = Store.open(tmp_path / "zapiski.lancedb")
    _add(store, "lit", "x.md", n_chunks=1)
    store.close()
    assert "waiting" not in capsys.readouterr().err
