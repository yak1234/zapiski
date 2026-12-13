"""CLI commands on the LanceDB store: status, versions, doctor, cleanup, init, collection remove/rename."""

from __future__ import annotations

import json
import struct
from pathlib import Path

import numpy as np
import pytest

from zapiski import cli as cli_mod
from zapiski.cli import main as cli_main
from zapiski.config import load_config
from zapiski.daemon import gguf_embedding_length
from zapiski.store import EMBED_DIM, Store, docid_for


def _open() -> Store:
    return Store.open(load_config().store_path)


def _embed_all(store: Store, model: str) -> None:
    rows = store.chunks_to_embed(model)
    store.set_vectors([r["chunk_id"] for r in rows], [[0.1] * EMBED_DIM for _ in rows], model)


def _rebuild_tags(store: Store) -> set[str]:
    return {t for v in store.list_versions() for t in v["tags"] if t.startswith("rebuild-")}


class FakeDaemon:
    def __init__(self, cfg):
        pass

    def format_document(self, text, title):
        return f"{title}\n{text}"

    def embed_texts(self, texts, batch_size=24):
        return np.ones((len(texts), EMBED_DIM), dtype=np.float32)


# ---------------------------------------------------------------- collection remove / rename


def test_collection_remove_deletes_every_row_of_the_collection(cli_env, tmp_path: Path, capsys):
    cfg = load_config()
    bib = cli_env / "refs.bib"
    bib.write_text("@book{umma1930,\n  title = {Al-Umma},\n  author = {X},\n  year = {1930}\n}\n", encoding="utf-8")
    store = _open()
    try:
        _embed_all(store, cfg.embed_model)
        assert store.stats()["embedded_chunks"] > 0
    finally:
        store.close()
    assert cli_main(["search", "Al-Umma", "--json"]) == 0
    assert json.loads(capsys.readouterr().out)

    assert cli_main(["collection", "remove", "lit"]) == 0
    assert "Removed collection 'lit' and 2 indexed documents." in capsys.readouterr().out
    assert "lit" not in load_config().collections

    store = _open()
    try:
        assert store.documents() == []
        assert store.chunk_count() == 0
        st = store.stats()
        assert (st["documents"], st["chunks"], st["embedded_chunks"]) == (0, 0, 0)
        for table in ("sections", "doc_aliases", "bib_entries"):
            assert store._rows(table) == []
    finally:
        store.close()
    assert cli_main(["search", "Al-Umma", "--json", "--all-kinds"]) == 0
    assert json.loads(capsys.readouterr().out) == []
    assert cli_main(["get", "zapiski://lit/short.md"]) == 1


def test_collection_rename_keeps_vectors_and_old_docid(cli_env, capsys):
    cfg = load_config()
    store = _open()
    try:
        _embed_all(store, cfg.embed_model)
        embedded = store.stats()["embedded_chunks"]
    finally:
        store.close()
    old_docid = docid_for("lit", "short.md")

    assert cli_main(["collection", "rename", "lit", "press"]) == 0
    assert "Renamed collection 'lit' -> 'press'." in capsys.readouterr().out
    store = _open()
    try:
        assert [d["collection"] for d in store.documents()] == ["press", "press"]
        assert store.stats()["embedded_chunks"] == embedded
        assert store.integrity()["ok"] is True
    finally:
        store.close()

    assert cli_main(["search", "Al-Umma", "--json"]) == 0
    hits = json.loads(capsys.readouterr().out)
    assert hits[0]["file"] == "zapiski://press/short.md"
    assert hits[0]["docid"] == docid_for("press", "short.md")
    assert cli_main(["get", f"{old_docid}:3:1", "--no-line-numbers"]) == 0
    assert capsys.readouterr().out.rstrip("\n").endswith("Al-Umma was founded in 1930.")


# ---------------------------------------------------------------- forced rebuilds tag once


def test_update_force_tags_exactly_once(cli_env, capsys):
    store = _open()
    try:
        before = _rebuild_tags(store)
    finally:
        store.close()
    assert cli_main(["update", "-f"]) == 0
    store = _open()
    try:
        assert len(_rebuild_tags(store) - before) == 1
    finally:
        store.close()


def test_embed_force_tags_exactly_once(cli_env, capsys, monkeypatch):
    monkeypatch.setattr("zapiski.indexer.LlamaDaemonManager", FakeDaemon)
    store = _open()
    try:
        before = _rebuild_tags(store)
    finally:
        store.close()
    assert cli_main(["embed", "-f", "--json"]) == 0
    assert json.loads(capsys.readouterr().out)["embedded"] > 0
    store = _open()
    try:
        assert len(_rebuild_tags(store) - before) == 1
    finally:
        store.close()


def test_update_without_force_does_not_tag(cli_env, capsys):
    store = _open()
    try:
        before = _rebuild_tags(store)
    finally:
        store.close()
    assert cli_main(["update"]) == 0
    store = _open()
    try:
        assert _rebuild_tags(store) == before
    finally:
        store.close()


# ---------------------------------------------------------------- status


def test_status_json_keeps_keys_and_adds_store_fields(cli_env, capsys):
    assert cli_main(["status", "--json"]) == 0
    out = json.loads(capsys.readouterr().out)
    cfg = load_config()
    for key in ("version", "scope", "config_path", "db_path", "db_size_mb", "stats", "integrity_ok", "orphans", "daemons"):
        assert key in out
    assert out["db_path"] == out["store_path"] == str(cfg.store_path)
    assert isinstance(out["version"], str)  # the zapiski version, as before
    store = _open()
    try:
        assert out["store_version"] == store.version()
    finally:
        store.close()
    assert out["stats"]["documents"] == 2
    assert out["db_size_mb"] > 0
    assert out["integrity_ok"] is True
    assert set(out["orphans"]) == {"chunks", "embeddings", "sections"}


def test_status_text_names_the_store(cli_env, capsys):
    assert cli_main(["status"]) == 0
    out = capsys.readouterr().out
    assert str(load_config().store_path) in out
    assert "Version" in out


# ---------------------------------------------------------------- versions


def test_versions_lists_and_restore_brings_back_removed_collection(cli_env, capsys):
    store = _open()
    try:
        good = store.version()
    finally:
        store.close()
    assert cli_main(["collection", "remove", "lit"]) == 0
    capsys.readouterr()

    assert cli_main(["versions"]) == 0
    listing = capsys.readouterr().out
    assert "delete_collection" in listing
    assert any(line.split()[0] == str(good) for line in listing.splitlines() if line.strip())

    assert cli_main(["versions", "--json"]) == 0
    rows = json.loads(capsys.readouterr().out)
    assert {"version", "timestamp", "op", "tags"} <= set(rows[0])

    assert cli_main(["versions", "--restore", str(good)]) == 0
    out = capsys.readouterr().out
    assert f"Restored the store to version {good}" in out
    store = _open()
    try:
        assert len(store.documents()) == 2
        assert store.list_versions()[-1]["op"] == f"restore:{good}"
    finally:
        store.close()


def test_versions_restore_unknown_version_fails(cli_env, capsys):
    assert cli_main(["versions", "--restore", "99999"]) == 1
    assert "no store version 99999" in capsys.readouterr().err


# ---------------------------------------------------------------- cleanup / init


def test_cleanup_optimizes_the_store(cli_env, capsys):
    assert cli_main(["cleanup"]) == 0
    assert "Optimized" in capsys.readouterr().out
    store = _open()
    try:
        assert store.list_versions()[-1]["op"] == "optimize"
    finally:
        store.close()


def test_init_creates_local_lancedb_store(tmp_path: Path, monkeypatch, capsys):
    monkeypatch.setenv("ZAPISKI_CONFIG_DIR", str(tmp_path / "cfg"))
    monkeypatch.setenv("ZAPISKI_CACHE_DIR", str(tmp_path / "cache"))
    proj = tmp_path / "proj"
    proj.mkdir()
    (proj / "a.md").write_text("# A\n\nLocal text.\n", encoding="utf-8")
    monkeypatch.chdir(proj)
    assert cli_main(["init"]) == 0
    capsys.readouterr()
    assert (proj / ".zapiski" / "zapiski.lancedb").is_dir()
    assert not (proj / ".zapiski" / "index.sqlite").exists()
    cfg = load_config()
    assert cfg.is_project_local and cfg.store_path == proj / ".zapiski" / "zapiski.lancedb"
    assert cli_main(["update"]) == 0
    capsys.readouterr()
    assert cli_main(["search", "Local", "--json"]) == 0
    assert json.loads(capsys.readouterr().out)[0]["file"] == "zapiski://proj/a.md"


# ---------------------------------------------------------------- doctor


def _write_gguf(path: Path, dim: int) -> Path:
    def s(text: str) -> bytes:
        b = text.encode()
        return struct.pack("<Q", len(b)) + b

    kv = [
        s("general.architecture") + struct.pack("<I", 8) + s("gemma3"),
        s("tokenizer.ggml.tokens") + struct.pack("<I", 9) + struct.pack("<IQ", 8, 2) + s("a") + s("b"),
        s("tokenizer.ggml.scores") + struct.pack("<I", 9) + struct.pack("<IQ", 6, 2) + struct.pack("<ff", 0.0, 1.0),
        s("gemma3.embedding_length") + struct.pack("<I", 4) + struct.pack("<I", dim),
    ]
    path.write_bytes(b"GGUF" + struct.pack("<IQQ", 3, 0, len(kv)) + b"".join(kv))
    return path


def test_gguf_embedding_length_reads_header(tmp_path: Path):
    assert gguf_embedding_length(_write_gguf(tmp_path / "m.gguf", 768)) == 768
    (tmp_path / "bad.gguf").write_bytes(b"NOPE")
    with pytest.raises(ValueError, match="not a GGUF file"):
        gguf_embedding_length(tmp_path / "bad.gguf")


@pytest.fixture
def healthy_models(tmp_path: Path, monkeypatch):
    """Doctor sees llama-server and both GGUFs; the embed GGUF reports `dims[0]` dimensions."""
    dims = [EMBED_DIM]

    def fake_resolve(spec, models_dir):
        return _write_gguf(tmp_path / "embed.gguf", dims[0]) if spec == load_config().embed_model else _write_gguf(
            tmp_path / "rerank.gguf", 1024
        )

    monkeypatch.setattr(cli_mod, "resolve_gguf_path", fake_resolve)
    monkeypatch.setattr(cli_mod.shutil, "which", lambda name: "/usr/bin/llama-server")
    return dims


def test_doctor_ok_when_store_indexes_and_dims_are_good(cli_env, healthy_models, capsys):
    assert cli_main(["doctor", "--json"]) == 0
    rep = json.loads(capsys.readouterr().out)
    assert rep["ok"] is True
    assert rep["store"]["opens"] is True
    assert rep["store"]["fts_missing"] == []
    assert rep["store"]["vector_dim"] == rep["store"]["model_dim"] == EMBED_DIM
    assert rep["db_path"] == rep["store_path"] == str(load_config().store_path)


def test_doctor_fails_on_dim_mismatch(cli_env, healthy_models, capsys):
    healthy_models[0] = 1024
    assert cli_main(["doctor"]) == 1
    out = capsys.readouterr().out
    assert "1024" in out and "768" in out and "MISMATCH" in out


def test_doctor_fails_on_missing_fts_index_and_fix_rebuilds(cli_env, healthy_models, capsys):
    store = _open()
    try:
        store._table("chunks").drop_index("title_idx")
    finally:
        store.close()
    assert cli_main(["doctor"]) == 1
    assert "title_idx" in capsys.readouterr().out
    assert cli_main(["doctor", "--fix", "--json"]) == 0
    assert json.loads(capsys.readouterr().out)["store"]["fts_missing"] == []


def test_doctor_fails_when_store_is_missing(tmp_path: Path, monkeypatch, healthy_models, capsys):
    monkeypatch.setenv("ZAPISKI_CONFIG_DIR", str(tmp_path / "cfg"))
    monkeypatch.setenv("ZAPISKI_CACHE_DIR", str(tmp_path / "cache"))
    monkeypatch.chdir(tmp_path)
    assert cli_main(["doctor"]) == 1
    assert "does not exist" in capsys.readouterr().out
    assert not load_config().store_path.exists()  # doctor does not create a store


# ---------------------------------------------------------------- fix round 1


def _data_versions(store: Store) -> dict[str, int]:
    from zapiski.store import DATA_TABLES

    return {t: int(store._table(t).version) for t in DATA_TABLES}


def test_rename_writes_each_table_at_most_once(cli_env, tmp_path: Path):
    for i in range(20):
        (cli_env / f"d{i}.md").write_text(f"# Doc {i}\n\nText about press number {i}.\n", encoding="utf-8")
    cfg = load_config()
    store = _open()
    try:
        from zapiski.indexer import sync_all

        sync_all(store, cfg, quiet=True)
        before, log_before = _data_versions(store), len(store.list_versions())
        assert store.rename_collection("lit", "press") == 22
        after = _data_versions(store)
        assert all(after[t] - before[t] <= 1 for t in before), (before, after)
        assert len(store.list_versions()) == log_before + 1
        assert store.list_versions()[-1]["op"] == "rename_collection"
        assert {d["collection"] for d in store.documents()} == {"press"}
        assert store.integrity()["ok"] is True
    finally:
        store.close()


def test_rename_failure_midway_rolls_every_table_back(cli_env):
    store = _open()
    try:
        before_docs = store.documents()
        before_chunks = store.chunk_count()
        aliases = store._table("doc_aliases")

        def boom(*a, **k):
            raise RuntimeError("disk full")

        aliases.merge_insert = boom
        with pytest.raises(RuntimeError, match="disk full"):
            store.rename_collection("lit", "press")
        assert store.documents() == before_docs
        assert store.chunk_count() == before_chunks
        assert {r["collection"] for r in store._rows("chunks", None, ["collection"])} == {"lit"}
        assert store.list_versions()[-1]["op"] == "rename_collection_rolled_back"
        assert store.integrity()["ok"] is True
    finally:
        store.close()


def test_rename_restores_store_when_config_cannot_be_saved(cli_env, capsys, monkeypatch):
    def fail(cfg):
        raise OSError("read-only file system")

    monkeypatch.setattr(cli_mod, "save_config", fail)
    assert cli_main(["collection", "rename", "lit", "press"]) == 1
    err = capsys.readouterr().err
    assert "could not save the config" in err and "read-only file system" in err and "pre-rename-lit-" in err
    assert list(load_config().collections) == ["lit"]
    store = _open()
    try:
        assert {d["collection"] for d in store.documents()} == {"lit"}
        tags = {t for v in store.list_versions() for t in v["tags"]}
        assert any(t.startswith("pre-rename-lit-") for t in tags)
    finally:
        store.close()
    assert cli_main(["get", "zapiski://lit/short.md"]) == 0


def test_gguf_huge_string_length_is_a_value_error(tmp_path: Path):
    p = tmp_path / "huge.gguf"
    p.write_bytes(b"GGUF" + struct.pack("<IQQ", 3, 0, 1) + struct.pack("<Q", 2**64 - 1))
    with pytest.raises(ValueError, match="past the end"):
        gguf_embedding_length(p)


def test_doctor_reports_a_failing_check_after_open(cli_env, healthy_models, capsys, monkeypatch):
    def broken(self):
        raise OSError("corrupt manifest")

    monkeypatch.setattr(Store, "vector_dim", broken)
    assert cli_main(["doctor"]) == 1
    out = capsys.readouterr().out
    assert "FAILED" in out and "corrupt manifest" in out


def test_doctor_json_integrity_keeps_old_keys(cli_env, healthy_models, capsys):
    assert cli_main(["doctor", "--json"]) == 0
    integ = json.loads(capsys.readouterr().out)["integrity"]
    assert {"ok", "fk_errors", "orphan_chunks", "orphan_embeddings", "orphan_sections", "fts_ok", "fts_error"} <= set(integ)
    assert integ["fk_errors"] == [] and integ["fts_ok"] is True and integ["fts_error"] is None


def test_versions_restore_of_pruned_version_is_a_clear_error(cli_env, capsys, monkeypatch):
    from datetime import timedelta

    store = _open()
    try:
        old = store.list_versions()[0]["version"]
    finally:
        store.close()
    (cli_env / "new.md").write_text("# New\n\nMore.\n", encoding="utf-8")
    assert cli_main(["update"]) == 0
    monkeypatch.setattr("zapiski.store.RETENTION", timedelta(0))
    assert cli_main(["cleanup"]) == 0
    capsys.readouterr()
    assert cli_main(["versions", "--restore", str(old)]) == 1
    err = capsys.readouterr().err
    assert f"store version {old} can no longer be restored" in err and "Traceback" not in err


# ---------------------------------------------------------------- fix round 2


def test_rename_holds_the_write_lock_while_saving_config(cli_env, capsys, monkeypatch):
    import fcntl
    import os

    from zapiski.config import save_config as real_save
    from zapiski.store import LOCK_FILE

    seen: list[bool] = []

    def checking_save(cfg):
        fd = os.open(cfg.store_path / LOCK_FILE, os.O_RDWR)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            fcntl.flock(fd, fcntl.LOCK_UN)
            seen.append(False)
        except BlockingIOError:
            seen.append(True)
        finally:
            os.close(fd)
        real_save(cfg)

    monkeypatch.setattr(cli_mod, "save_config", checking_save)
    assert cli_main(["collection", "rename", "lit", "press"]) == 0
    assert seen == [True]


def test_rename_reports_recovery_when_restore_also_fails(cli_env, capsys, monkeypatch):
    def fail_save(cfg):
        raise OSError("read-only file system")

    def fail_restore(self, version):
        raise RuntimeError("manifest unreadable")

    monkeypatch.setattr(cli_mod, "save_config", fail_save)
    monkeypatch.setattr(Store, "restore", fail_restore)
    assert cli_main(["collection", "rename", "lit", "press"]) == 1
    err = capsys.readouterr().err
    assert "restoring the store also failed" in err and "manifest unreadable" in err
    assert "zapiski versions --restore " in err and "pre-rename-lit-" in err
    assert "Traceback" not in err


def test_rename_rollback_names_tables_it_could_not_restore(cli_env):
    from zapiski.store import RollbackError

    store = _open()
    try:
        def boom(*a, **k):
            raise RuntimeError("disk full")

        def no_restore(v):
            raise OSError("cannot restore")

        store._table("doc_aliases").merge_insert = boom
        store._table("documents").restore = no_restore
        with pytest.raises(RollbackError) as info:
            store.rename_collection("lit", "press")
        msg = str(info.value)
        assert "disk full" in msg and "documents (to version" in msg and "cannot restore" in msg
        assert "chunks" not in msg.split("could not be restored:")[1]
        assert isinstance(info.value.__cause__, RuntimeError)
        # the tables that could be restored were: chunks are back on `lit`
        assert {r["collection"] for r in store._rows("chunks", None, ["collection"])} == {"lit"}
    finally:
        store.close()


# ---------------------------------------------------------------- final review fixes


def test_versions_restore_to_before_indexes_rebuilds_them(cli_env, capsys):
    from zapiski import lexical

    store = _open()
    try:
        rows = store.list_versions()
        first_idx = next(i for i, r in enumerate(rows) if r["op"] == "ensure_indexes")
        before = rows[first_idx - 1]["version"]
        assert store.stats()["documents"] == 2
    finally:
        store.close()
    assert cli_main(["versions", "--restore", str(before)]) == 0
    capsys.readouterr()
    store = _open()
    try:
        assert set(lexical.INDEX_NAMES) <= set(store.index_names())
        assert store.list_versions()[-1]["op"] == "ensure_indexes"
        assert store.list_versions()[-2]["op"] == f"restore:{before}"
    finally:
        store.close()


def test_versions_restore_with_indexes_present_does_not_rebuild(cli_env, capsys):
    store = _open()
    try:
        good = store.version()
    finally:
        store.close()
    assert cli_main(["collection", "remove", "lit"]) == 0
    assert cli_main(["versions", "--restore", str(good)]) == 0
    capsys.readouterr()
    store = _open()
    try:
        assert store.list_versions()[-1]["op"] == f"restore:{good}"
    finally:
        store.close()


def _empty_store_with_legacy_index() -> None:
    cfg = load_config()
    store = _open()
    try:
        store.delete_collection("lit")
        assert store.stats()["documents"] == 0
    finally:
        store.close()
    cfg.db_path.parent.mkdir(parents=True, exist_ok=True)
    cfg.db_path.write_bytes(b"SQLite format 3\x00")


def test_status_suggests_migrate_when_store_is_empty_and_legacy_index_exists(cli_env, capsys):
    _empty_store_with_legacy_index()
    assert cli_main(["status"]) == 0
    out = capsys.readouterr().out
    lines = [ln for ln in out.splitlines() if "zapiski migrate" in ln]
    assert len(lines) == 1 and str(load_config().db_path) in lines[0]

    assert cli_main(["status", "--json"]) == 0
    data = json.loads(capsys.readouterr().out)
    for key in ("version", "scope", "config_path", "db_path", "store_path", "store_version", "db_size_mb",
                "stats", "integrity_ok", "orphans", "daemons"):
        assert key in data
    assert "zapiski migrate" in data["migrate_notice"]


def test_status_has_no_migrate_notice_when_store_has_documents(cli_env, capsys):
    cfg = load_config()
    cfg.db_path.parent.mkdir(parents=True, exist_ok=True)
    cfg.db_path.write_bytes(b"SQLite format 3\x00")
    assert cli_main(["status"]) == 0
    assert "zapiski migrate" not in capsys.readouterr().out
    assert cli_main(["status", "--json"]) == 0
    assert json.loads(capsys.readouterr().out)["migrate_notice"] is None


def test_status_has_no_migrate_notice_without_legacy_index(cli_env, capsys):
    store = _open()
    try:
        store.delete_collection("lit")
    finally:
        store.close()
    assert not load_config().db_path.exists()
    assert cli_main(["status"]) == 0
    assert "zapiski migrate" not in capsys.readouterr().out


def test_doctor_suggests_migrate_when_store_is_empty_and_legacy_index_exists(cli_env, healthy_models, capsys):
    _empty_store_with_legacy_index()
    cli_main(["doctor"])
    out = capsys.readouterr().out
    lines = [ln for ln in out.splitlines() if "zapiski migrate" in ln]
    assert len(lines) == 1 and str(load_config().db_path) in lines[0]
    cli_main(["doctor", "--json"])
    rep = json.loads(capsys.readouterr().out)
    for key in ("ok", "db_path", "store_path", "store", "integrity", "llama_server", "embed_model_gguf",
                "rerank_model_gguf", "daemons"):
        assert key in rep
    assert "zapiski migrate" in rep["migrate_notice"]
