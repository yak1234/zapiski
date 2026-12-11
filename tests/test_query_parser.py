"""Unit tests for safe FTS5 sanitization, OCR trigram queries, and DSL parsing."""

from __future__ import annotations

import sqlite3

from qmd_next.query_parser import build_fts_query, build_trigram_match, parse_structured_query


def test_fts_sanitization_never_breaks_sqlite():
    con = sqlite3.connect(":memory:")
    con.execute("CREATE VIRTUAL TABLE t USING fts5(body, tokenize='unicode61 remove_diacritics 2')")
    con.execute("INSERT INTO t(body) VALUES (?)", ("L'Écho d'Alger and Al-Umma and l'Humanité (1936)",))

    tricky_queries = [
        "L'Écho d'Alger",
        "Al-Umma",
        "Al-Saada -Emmanuelle",
        '"unclosed quote',
        "foo:bar (baz) *AND* OR NOT",
        "d'Alger: 1930–1954?",
        "الجزائر الأمة السعادة",
    ]
    for q in tricky_queries:
        plan = build_fts_query(q)
        if plan.strict_match:
            con.execute("SELECT rowid FROM t WHERE t MATCH ?", (plan.strict_match,)).fetchall()
        if plan.relaxed_match:
            con.execute("SELECT rowid FROM t WHERE t MATCH ?", (plan.relaxed_match,)).fetchall()

    # Verify hyphenated Al-Umma is NOT turned into `al NOT umma`
    plan_hyphen = build_fts_query("Al-Umma")
    assert plan_hyphen.strict_match is not None
    assert "NOT" not in plan_hyphen.strict_match
    rows = con.execute("SELECT rowid FROM t WHERE t MATCH ?", (plan_hyphen.strict_match,)).fetchall()
    assert len(rows) == 1

    # Verify French diacritic & elision matching
    plan_echo = build_fts_query("L'Echo d'Alger")
    rows = con.execute("SELECT rowid FROM t WHERE t MATCH ?", (plan_echo.strict_match,)).fetchall()
    assert len(rows) == 1


def test_trigram_catches_ocr_typo():
    con = sqlite3.connect(":memory:")
    con.execute("CREATE VIRTUAL TABLE tri USING fts5(text, tokenize='trigram')")
    con.execute("INSERT INTO tri(text) VALUES (?)", ("Readers began buying *UEcho d'Alger* after 1945.",))

    plan = build_fts_query("L'Echo d'Alger")
    tri_q = build_trigram_match(plan.trigram_terms)
    assert tri_q is not None
    rows = con.execute("SELECT rowid FROM tri WHERE tri MATCH ?", (tri_q,)).fetchall()
    assert len(rows) == 1


def test_parse_legacy_dsl_and_typed_flags():
    dsl = "intent: Find founding date\nvec: When was L'Echo d'Alger founded?\nlex: Echo Alger Duroux"
    sq = parse_structured_query(dsl, lex=["1912"])
    assert sq.intent == "Find founding date"
    assert sq.vec_queries == ["When was L'Echo d'Alger founded?"]
    assert sq.lex_queries == ["Echo Alger Duroux", "1912"]
