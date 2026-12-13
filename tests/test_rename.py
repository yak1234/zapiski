"""The qmd-next -> Zapiski rename: names, env vars, scheme, and old references that must keep resolving."""

from __future__ import annotations

import asyncio
import json
import os
import subprocess
import sys
import tomllib
from pathlib import Path

import pytest
from starlette.testclient import TestClient

from zapiski.cli import main as cli_main
from zapiski.config import load_config
from zapiski.mcp_server import build_server
from zapiski.server import build_app
from zapiski.store import Store, parse_uri, uri_for

ROOT = Path(__file__).resolve().parent.parent


def test_env_vars_are_zapiski(tmp_path: Path, monkeypatch):
    for var in ("ZAPISKI_CONFIG_DIR", "ZAPISKI_CACHE_DIR", "ZAPISKI_DB_PATH"):
        monkeypatch.delenv(var, raising=False)
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("QMD_CACHE_DIR", str(tmp_path / "old-cache"))
    monkeypatch.setenv("QMD_CONFIG_DIR", str(tmp_path / "old-cfg"))
    cfg = load_config()
    assert cfg.store_path.name == "zapiski.lancedb"
    assert "old-cache" not in str(cfg.store_path) and "old-cfg" not in str(cfg.config_path)
    assert cfg.store_path.parent == Path("~/.cache/zapiski").expanduser()
    assert cfg.config_path.parent == Path("~/.config/zapiski").expanduser()

    monkeypatch.setenv("ZAPISKI_CACHE_DIR", str(tmp_path / "cache"))
    monkeypatch.setenv("ZAPISKI_CONFIG_DIR", str(tmp_path / "cfg"))
    cfg = load_config()
    assert cfg.store_path == tmp_path / "cache" / "zapiski.lancedb"
    assert cfg.config_path.parent == tmp_path / "cfg"


def test_legacy_sqlite_default_stays_where_the_old_tool_put_it(tmp_path: Path, monkeypatch):
    monkeypatch.delenv("ZAPISKI_DB_PATH", raising=False)
    monkeypatch.setenv("ZAPISKI_CACHE_DIR", str(tmp_path / "cache"))
    monkeypatch.setenv("ZAPISKI_CONFIG_DIR", str(tmp_path / "cfg"))
    monkeypatch.chdir(tmp_path)
    assert load_config().db_path == Path("~/.cache/qmd/index-v2.sqlite").expanduser()
    monkeypatch.setenv("ZAPISKI_DB_PATH", str(tmp_path / "x.sqlite"))
    assert load_config().db_path == tmp_path / "x.sqlite"


def test_init_creates_dot_zapiski(tmp_path: Path, monkeypatch, capsys):
    monkeypatch.setenv("ZAPISKI_CONFIG_DIR", str(tmp_path / "cfg"))
    monkeypatch.setenv("ZAPISKI_CACHE_DIR", str(tmp_path / "cache"))
    proj = tmp_path / "proj"
    proj.mkdir()
    (proj / "a.md").write_text("# A\n\nHello.\n", encoding="utf-8")
    monkeypatch.chdir(proj)
    assert cli_main(["init"]) == 0
    assert (proj / ".zapiski" / "zapiski.lancedb").is_dir()
    assert not (proj / ".qmd").exists()
    assert "Zapiski" in capsys.readouterr().out


def test_output_uses_zapiski_scheme(cli_env, capsys):
    assert cli_main(["search", "colonial", "-c", "lit", "--format", "json"]) == 0
    hits = json.loads(capsys.readouterr().out)
    assert hits and all(h["file"].startswith("zapiski://") for h in hits)
    assert uri_for("lit", "a/b.md") == "zapiski://lit/a/b.md"


def test_parse_uri_accepts_both_schemes():
    assert parse_uri("zapiski://lit/x.md") == ("lit", "x.md")
    assert parse_uri("qmd://lit/sub/x.md") == ("lit", "sub/x.md")
    assert parse_uri("lit/x.md") is None
    assert parse_uri("zapiski://lit") is None


# Review Focus 1: old references keep resolving everywhere a document reference is accepted.

def test_qmd_scheme_still_resolves_in_get(cli_env, capsys):
    assert cli_main(["get", "qmd://lit/long.md:100:5", "--no-line-numbers"]) == 0
    old = capsys.readouterr().out
    assert cli_main(["get", "zapiski://lit/long.md:100:5", "--no-line-numbers"]) == 0
    assert capsys.readouterr().out == old
    assert "Line number 100 about the colonial press." in old


def test_qmd_scheme_still_resolves_in_doc_filter(cli_env, capsys):
    argv = ["search", "colonial", "--format", "json"]
    assert cli_main([*argv, "--doc", "qmd://lit/long.md"]) == 0
    old = json.loads(capsys.readouterr().out)
    assert old and {h["file"] for h in old} == {"zapiski://lit/long.md"}
    assert cli_main([*argv, "--doc", "zapiski://lit/long.md"]) == 0
    assert json.loads(capsys.readouterr().out) == old


def test_qmd_scheme_still_resolves_in_multi_get_and_context(cli_env, capsys):
    assert cli_main(["multi-get", "qmd://lit/short.md", "--no-line-numbers"]) == 0
    assert "Al-Umma was founded in 1930." in capsys.readouterr().out
    assert cli_main(["context", "add", "qmd://lit/", "Old-style target"]) == 0
    capsys.readouterr()
    assert cli_main(["context", "list"]) == 0
    assert "zapiski://lit/" in capsys.readouterr().out


def test_qmd_scheme_still_resolves_in_mcp_get(cli_env):
    server = build_server(load_config())
    res = asyncio.run(server.call_tool("get", {"file": "qmd://lit/long.md:100:5", "lineNumbers": False}))
    assert not res.is_error
    text = "\n".join(c.resource.text for c in res.content if getattr(c, "type", None) == "resource")
    assert "Line number 100 about the colonial press." in text
    assert res.content[0].resource.uri.startswith("zapiski://lit/long.md")
    multi = asyncio.run(server.call_tool("multi_get", {"pattern": "qmd://lit/short.md"}))
    assert not multi.is_error


def test_qmd_scheme_still_resolves_in_api_document(cli_env):
    client = TestClient(build_app(load_config()))
    old = client.get("/api/document", params={"ref": "qmd://lit/long.md", "from": 100, "count": 5})
    new = client.get("/api/document", params={"ref": "zapiski://lit/long.md", "from": 100, "count": 5})
    assert old.status_code == 200 and old.json() == new.json()
    assert old.json()["file"] == "zapiski://lit/long.md"


def test_old_docid_alias_resolves(cli_env, capsys):
    cfg = load_config()
    store = Store.open(cfg.store_path)
    try:
        doc = store.find_document("zapiski://lit/long.md")
        store.add_alias("#55cb55", doc["doc_key"])
    finally:
        store.close()
    assert cli_main(["get", "#55cb55:100:2", "--no-line-numbers"]) == 0
    assert "Line number 100 about the colonial press." in capsys.readouterr().out
    server = build_server(cfg)
    res = asyncio.run(server.call_tool("get", {"file": "#55cb55:100:2", "lineNumbers": False}))
    assert not res.is_error
    client = TestClient(build_app(cfg))
    r = client.get("/api/document", params={"ref": "#55cb55", "from": 100, "count": 2})
    assert r.status_code == 200 and r.json()["file"] == "zapiski://lit/long.md"
    assert cli_main(["search", "colonial", "--format", "json", "--doc", "#55cb55"]) == 0
    assert {h["file"] for h in json.loads(capsys.readouterr().out)} == {"zapiski://lit/long.md"}


def test_mcp_server_name_is_zapiski(cli_env):
    server = build_server(load_config())
    assert server.name == "zapiski"
    assert "Zapiski" in server.instructions and "QMD" not in server.instructions


def test_serve_prints_zapiski_ready(cli_env):
    proc = subprocess.Popen(
        [sys.executable, "-m", "zapiski.cli", "serve", "--port", "0"],
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, env=dict(os.environ), cwd=str(cli_env.parent),
    )
    try:
        line = proc.stdout.readline()
    finally:
        proc.kill()
        proc.wait(timeout=10)
    assert line.startswith("ZAPISKI_SERVE_READY http://127.0.0.1:")


def test_console_script_is_zapiski():
    data = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))
    assert data["project"]["name"] == "zapiski"
    assert data["project"]["scripts"] == {"zapiski": "zapiski.cli:main"}
    assert data["tool"]["hatch"]["build"]["targets"]["wheel"]["packages"] == ["src/zapiski"]
