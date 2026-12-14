"""`zapiski edit <folder>` opens the folder in the Zapiski desktop app's editor."""

from __future__ import annotations

import subprocess

import pytest

from zapiski import cli
from zapiski.cli import main as cli_main


@pytest.fixture
def app(tmp_path, monkeypatch):
    bundle = tmp_path / "Applications" / "Zapiski.app"
    bundle.mkdir(parents=True)
    monkeypatch.setattr(cli, "_zapiski_app_candidates", lambda: [bundle, tmp_path / "System" / "Zapiski.app"])
    monkeypatch.setattr(cli.sys, "platform", "darwin")
    calls = []

    def fake_run(cmd, **kw):
        calls.append(cmd)
        return subprocess.CompletedProcess(cmd, 0, "", "")

    monkeypatch.setattr(cli.subprocess, "run", fake_run)
    return calls


def test_edit_runs_open_with_absolute_folder(app, tmp_path, monkeypatch):
    folder = tmp_path / "paper"
    folder.mkdir()
    monkeypatch.chdir(tmp_path)
    assert cli_main(["edit", "paper"]) == 0
    assert app == [["open", "-n", "-a", "Zapiski", "--args", "--edit", str(folder.resolve())]]


def test_edit_default_is_current_directory(app, tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    assert cli_main(["edit"]) == 0
    assert app[0][-1] == str(tmp_path.resolve())


def test_edit_errors_when_app_missing_and_names_paths(tmp_path, monkeypatch, capsys):
    a, b = tmp_path / "A" / "Zapiski.app", tmp_path / "B" / "Zapiski.app"
    monkeypatch.setattr(cli, "_zapiski_app_candidates", lambda: [a, b])
    monkeypatch.setattr(cli.sys, "platform", "darwin")
    ran = []
    monkeypatch.setattr(cli.subprocess, "run", lambda *a, **k: ran.append(a))
    assert cli_main(["edit", str(tmp_path)]) == 1
    err = capsys.readouterr().err
    assert str(a) in err and str(b) in err
    assert ran == []


def test_edit_errors_on_missing_folder(app, tmp_path, capsys):
    assert cli_main(["edit", str(tmp_path / "nope")]) == 1
    assert str(tmp_path / "nope") in capsys.readouterr().err
    assert app == []


def test_edit_reports_open_failure_verbatim(tmp_path, monkeypatch, capsys):
    bundle = tmp_path / "Zapiski.app"
    bundle.mkdir()
    monkeypatch.setattr(cli, "_zapiski_app_candidates", lambda: [bundle])
    monkeypatch.setattr(cli.sys, "platform", "darwin")
    monkeypatch.setattr(
        cli.subprocess, "run", lambda cmd, **k: subprocess.CompletedProcess(cmd, 1, "", "LSOpenURLsWithRole() failed\n")
    )
    assert cli_main(["edit", str(tmp_path)]) == 1
    assert "LSOpenURLsWithRole() failed" in capsys.readouterr().err


def test_default_candidates_look_in_user_and_system_applications(monkeypatch, tmp_path):
    monkeypatch.setenv("HOME", str(tmp_path))
    cands = cli._zapiski_app_candidates()
    assert cands[0] == tmp_path / "Applications" / "Zapiski.app"
    assert cli.Path("/Applications/Zapiski.app") in cands
