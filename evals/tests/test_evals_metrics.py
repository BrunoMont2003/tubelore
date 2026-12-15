import pytest
from tubelore_evals.metrics import (
    citation_hit,
    citation_validity,
    hit_at_k,
    is_refusal,
    mean,
    ranges_overlap,
    reciprocal_rank,
    summarize_answers,
    summarize_retrieval,
)


def test_hit_at_k_boundaries():
    ranked = ["a", "b", "c", "d"]
    assert hit_at_k(ranked, "a", 1)
    assert not hit_at_k(ranked, "c", 2)
    assert hit_at_k(ranked, "c", 3)
    assert not hit_at_k(ranked, "zzz", 8)
    assert not hit_at_k([], "a", 8)


def test_reciprocal_rank_uses_first_occurrence():
    assert reciprocal_rank(["x", "a", "a"], "a") == 0.5
    assert reciprocal_rank(["a"], "a") == 1.0
    assert reciprocal_rank(["x", "y"], "a") == 0.0
    assert reciprocal_rank([], "a") == 0.0


def test_ranges_overlap():
    assert ranges_overlap(0, 60, 30, 90)
    assert ranges_overlap(0, 60, 10, 20)
    assert ranges_overlap(0, 60, 60, 70)  # touching counts
    assert not ranges_overlap(0, 60, 61, 70)
    assert not ranges_overlap(100, 160, 0, 99.9)


def test_mean_empty_is_none():
    assert mean([]) is None
    assert mean([1, 0, 1, 1]) == 0.75


def test_summarize_retrieval_overall_and_split():
    rows = [
        {"cross_lingual": False, "hit@1": 1, "hit@3": 1, "hit@8": 1, "chunk_hit@8": 1, "rr": 1.0},
        {"cross_lingual": False, "hit@1": 0, "hit@3": 1, "hit@8": 1, "chunk_hit@8": 0, "rr": 0.5},
        {"cross_lingual": True, "hit@1": 0, "hit@3": 0, "hit@8": 0, "chunk_hit@8": 0, "rr": 0.0},
        {"cross_lingual": True, "hit@1": 0, "hit@3": 0, "hit@8": 1, "chunk_hit@8": 1, "rr": 0.25},
    ]
    s = summarize_retrieval(rows)
    assert s["overall"] == {
        "n": 4,
        "hit@1": 0.25,
        "hit@3": 0.5,
        "hit@8": 0.75,
        "chunk_hit@8": 0.5,
        "mrr": pytest.approx(0.4375),
    }
    assert s["same_language"]["n"] == 2
    assert s["same_language"]["hit@3"] == 1.0
    assert s["same_language"]["mrr"] == 0.75
    assert s["cross_lingual"]["n"] == 2
    assert s["cross_lingual"]["hit@8"] == 0.5


def test_summarize_retrieval_empty_group_is_none_metrics():
    s = summarize_retrieval(
        [{"cross_lingual": False, "hit@1": 1, "hit@3": 1, "hit@8": 1, "chunk_hit@8": 1, "rr": 1.0}]
    )
    assert s["cross_lingual"] == {
        "n": 0,
        "hit@1": None,
        "hit@3": None,
        "hit@8": None,
        "chunk_hit@8": None,
        "mrr": None,
    }


def test_citation_validity():
    assert citation_validity(3, 1) == 0.75
    assert citation_validity(2, 0) == 1.0
    assert citation_validity(0, 0) is None


def citation(video, start):
    return {"video_youtube_id": video, "start_s": start}


def test_citation_hit_within_tolerance_of_range():
    c = [citation("v1", 100)]
    assert citation_hit(c, "v1", 130, 190)  # 30 s before the range
    assert not citation_hit(c, "v1", 131, 190)  # 31 s before
    assert citation_hit([citation("v1", 220)], "v1", 130, 190)  # 30 s after
    assert not citation_hit([citation("v1", 221)], "v1", 130, 190)
    assert citation_hit([citation("v1", 150)], "v1", 130, 190)  # inside


def test_citation_hit_requires_expected_video_and_any_match():
    assert not citation_hit([citation("other", 150)], "v1", 130, 190)
    assert citation_hit([citation("other", 0), citation("v1", 150)], "v1", 130, 190)
    assert not citation_hit([], "v1", 130, 190)


@pytest.mark.parametrize(
    ("text", "citations", "expected"),
    [
        ("I found no information about this in this workspace.", 0, True),
        ("El contexto no contiene información sobre eso.", 0, True),
        ("No encuentro nada sobre eso en los videos.", 0, True),
        ("The context does not contain the answer.", 0, True),
        ("He explains the strategy [1].", 1, False),
        ("The context does not contain X, but he says Y [1].", 1, False),
        ("He explains the strategy.", 0, False),
        ("", 0, True),
    ],
)
def test_is_refusal(text, citations, expected):
    assert is_refusal(text, citations) is expected


def test_summarize_answers():
    rows = [
        {"answered": True, "emitted": 2, "dropped": 0, "citation_hit": True, "faithful": True},
        {"answered": True, "emitted": 1, "dropped": 1, "citation_hit": False, "faithful": False},
        {"answered": False, "emitted": 0, "dropped": 0, "citation_hit": False, "faithful": None},
        {"answered": True, "emitted": 1, "dropped": 0, "citation_hit": True, "faithful": None},
    ]
    s = summarize_answers(rows)
    assert s["n"] == 4
    assert s["answer_rate"] == 0.75
    assert s["citation_validity"] == pytest.approx(4 / 5)  # pooled: 4 emitted / 5 total
    assert s["citation_hit"] == 0.5  # over all items
    assert s["faithfulness"] == 0.5  # over judged items (2)
    assert s["judged"] == 2


def test_summarize_answers_excludes_errored_items_from_rates():
    ok = {
        "emitted": 2,
        "dropped": 0,
        "answered": True,
        "citation_hit": True,
        "faithful": True,
        "error": None,
    }
    refused = {
        "emitted": 0,
        "dropped": 0,
        "answered": False,
        "citation_hit": False,
        "faithful": None,
        "error": None,
    }
    errored = {
        "emitted": 0,
        "dropped": 0,
        "answered": False,
        "citation_hit": False,
        "faithful": None,
        "error": "answer failed: RateLimited",
    }
    s = summarize_answers([ok, refused, errored, errored])
    assert s["n"] == 4
    assert s["errors"] == 2
    assert s["answer_rate"] == 0.5
    assert s["citation_hit"] == 0.5
