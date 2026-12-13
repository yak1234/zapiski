"""Shared fixtures: an isolated Zapiski config/cache and a small indexed collection in a LanceDB store."""

from __future__ import annotations

from pathlib import Path

import pytest

from zapiski import metadata
from zapiski.cli import main as cli_main
from zapiski.config import load_config
from zapiski.indexer import sync_all
from zapiski.store import Store


class _NoMatchHttp:
    """Metadata lookups in tests: every service answers "nothing found"; nothing goes on the network."""

    def get_json(self, url: str, timeout: float) -> dict:
        if "openalex" in url:
            return {"results": []}
        raise metadata.NotFound(url)

    def get_text(self, url: str, timeout: float) -> str:
        return '<feed xmlns="http://www.w3.org/2005/Atom"></feed>'


@pytest.fixture(autouse=True)
def _no_network_metadata(monkeypatch):
    """No test reaches Crossref/arXiv/OpenAlex: the default client finds nothing, and urllib refuses."""
    monkeypatch.setattr(metadata, "default_http", lambda: _NoMatchHttp())

    def _refuse(*args, **kwargs):
        raise AssertionError("tests must not open network connections for metadata")

    monkeypatch.setattr(metadata.urllib.request, "urlopen", _refuse)


@pytest.fixture
def cli_env(tmp_path: Path, monkeypatch, capsys):
    """Isolated config + cache dirs with one collection `lit` holding a 300-line document.

    The collection is indexed into `<cache>/zapiski.lancedb` (the default store for the global index).
    """
    col_dir = tmp_path / "docs"
    col_dir.mkdir()
    lines = ["# Long Document", ""] + [f"Line number {i} about the colonial press." for i in range(3, 301)]
    (col_dir / "long.md").write_text("\n".join(lines), encoding="utf-8")
    (col_dir / "short.md").write_text("# Short\n\nAl-Umma was founded in 1930.\n", encoding="utf-8")

    monkeypatch.setenv("ZAPISKI_CONFIG_DIR", str(tmp_path / "cfg"))
    monkeypatch.setenv("ZAPISKI_CACHE_DIR", str(tmp_path / "cache"))
    monkeypatch.setenv("ZAPISKI_DB_PATH", str(tmp_path / "cache" / "index-v2.sqlite"))
    monkeypatch.chdir(tmp_path)

    assert cli_main(["collection", "add", str(col_dir), "--name", "lit"]) == 0
    cfg = load_config()
    store = Store.open(cfg.store_path)
    try:
        reports = sync_all(store, cfg, quiet=True)
    finally:
        store.close()
    assert [r.errors for r in reports] == [[]]
    assert cfg.store_path == tmp_path / "cache" / "zapiski.lancedb"
    capsys.readouterr()
    return col_dir
