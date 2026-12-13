"""Unit tests for the keyword query plan and DSL parsing."""

from __future__ import annotations

from qmd_next.query_parser import parse_structured_query


def test_parse_legacy_dsl_and_typed_flags():
    dsl = "intent: Find founding date\nvec: When was L'Echo d'Alger founded?\nlex: Echo Alger Duroux"
    sq = parse_structured_query(dsl, lex=["1912"])
    assert sq.intent == "Find founding date"
    assert sq.vec_queries == ["When was L'Echo d'Alger founded?"]
    assert sq.lex_queries == ["Echo Alger Duroux", "1912"]


# ---------------------------------------------------------------- neutral plan API (LanceDB)

from qmd_next.query_parser import QueryPlan, build_query_plan, fold_text  # noqa: E402


def test_plan_elision_and_folding():
    plan = build_query_plan("L'Écho d'Alger")
    assert plan.terms == ["echo", "alger"]
    assert plan.phrases == []
    assert plan.highlight_terms == ["echo", "alger"]
    assert plan.fuzzy_terms == ["echo", "alger"]


def test_plan_hyphenated_compound_is_phrase_not_negation():
    plan = build_query_plan("Al-Umma")
    assert plan.phrases == ["al umma"]
    assert plan.excluded == []
    assert plan.relaxed_terms == ["umma", "al umma"]


def test_plan_negation_phrase_prefix_and_keywords():
    plan = build_query_plan('Radio AND "war of the waves" -Bari OR propag* NOT')
    assert plan.terms == ["radio"]
    assert plan.phrases == ["war of the waves"]
    assert plan.excluded == ["bari"]
    assert plan.prefixes == ["propag"]
    assert plan.highlight_terms == ["radio", "war", "of", "the", "waves", "propag"]


def test_plan_relaxed_and_fuzzy_have_no_caps():
    words = [f"term{chr(97 + i)}{'x' * i}" for i in range(15)]
    plan = build_query_plan(" ".join(words))
    assert sorted(plan.relaxed_terms) == sorted(words)
    assert plan.fuzzy_terms == words


def test_plan_empty_for_junk():
    for q in ['"', "-press", "the", "", "  ", "AND OR NOT", "?!", "the and -press", '""']:
        plan = build_query_plan(q)
        assert plan == QueryPlan([], [], [], [], []), q
        assert plan.is_empty


def test_fold_text_strips_arabic_marks():
    assert fold_text("الصّحافة") == "الصحافة"
    marks = "".join(chr(c) for c in range(0x064B, 0x0660)) + "ٰ"
    assert fold_text("ب" + marks + "ت") == "بت"
