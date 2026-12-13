"""Shared fixtures: an isolated QMD config/cache and a small indexed collection in a LanceDB store."""

from __future__ import annotations

from pathlib import Path

import pytest

from qmd_next.cli import main as cli_main
from qmd_next.config import load_config
from qmd_next.indexer import sync_all
from qmd_next.store import Store


@pytest.fixture
def cli_env(tmp_path: Path, monkeypatch, capsys):
    """Isolated config + cache dirs with one collection `lit` holding a 300-line document.

    The collection is indexed into `<cache>/qmd.lancedb` (the default store for the global index).
    """
    col_dir = tmp_path / "docs"
    col_dir.mkdir()
    lines = ["# Long Document", ""] + [f"Line number {i} about the colonial press." for i in range(3, 301)]
    (col_dir / "long.md").write_text("\n".join(lines), encoding="utf-8")
    (col_dir / "short.md").write_text("# Short\n\nAl-Umma was founded in 1930.\n", encoding="utf-8")

    monkeypatch.setenv("QMD_CONFIG_DIR", str(tmp_path / "cfg"))
    monkeypatch.setenv("QMD_CACHE_DIR", str(tmp_path / "cache"))
    monkeypatch.delenv("QMD_DB_PATH", raising=False)
    monkeypatch.chdir(tmp_path)

    assert cli_main(["collection", "add", str(col_dir), "--name", "lit"]) == 0
    cfg = load_config()
    store = Store.open(cfg.store_path)
    try:
        reports = sync_all(store, cfg, quiet=True)
    finally:
        store.close()
    assert [r.errors for r in reports] == [[]]
    assert cfg.store_path == tmp_path / "cache" / "qmd.lancedb"
    capsys.readouterr()
    return col_dir
