"""Pure metric math; no I/O."""

import re
from typing import Any

CITATION_TOLERANCE_S = 30.0
RETRIEVAL_KEYS = ("hit@1", "hit@3", "hit@8", "chunk_hit@8")


def mean(values) -> float | None:
    values = list(values)
    return sum(values) / len(values) if values else None


def hit_at_k(ranked_video_ids: list[str], expected: str, k: int) -> bool:
    return expected in ranked_video_ids[:k]


def reciprocal_rank(ranked_video_ids: list[str], expected: str) -> float:
    for rank, video_id in enumerate(ranked_video_ids, start=1):
        if video_id == expected:
            return 1.0 / rank
    return 0.0


def ranges_overlap(a_start: float, a_end: float, b_start: float, b_end: float) -> bool:
    """Closed intervals: touching ranges overlap."""
    return a_start <= b_end and b_start <= a_end


def _group_summary(rows: list[dict[str, Any]]) -> dict[str, Any]:
    summary: dict[str, Any] = {"n": len(rows)}
    for key in RETRIEVAL_KEYS:
        summary[key] = mean(r[key] for r in rows)
    summary["mrr"] = mean(r["rr"] for r in rows)
    return summary


def summarize_retrieval(rows: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    return {
        "overall": _group_summary(rows),
        "same_language": _group_summary([r for r in rows if not r["cross_lingual"]]),
        "cross_lingual": _group_summary([r for r in rows if r["cross_lingual"]]),
    }


def citation_validity(emitted: int, dropped: int) -> float | None:
    total = emitted + dropped
    return emitted / total if total else None


def citation_hit(
    citations: list[dict[str, Any]],
    expected_video: str,
    expected_start_s: float,
    expected_end_s: float,
    tolerance: float = CITATION_TOLERANCE_S,
) -> bool:
    """Any citation on the expected video whose start is within `tolerance` s of the range."""
    for c in citations:
        if c["video_youtube_id"] != expected_video:
            continue
        start = c["start_s"]
        distance = max(expected_start_s - start, start - expected_end_s, 0.0)
        if distance <= tolerance:
            return True
    return False


_REFUSAL = re.compile(
    r"no information|no relevant information|not contain|does not (?:mention|include)"
    r"|doesn't (?:mention|contain|include)|not mentioned|no encuentro|no contiene"
    r"|no se menciona|no (?:hay|tengo|existe) informaci|no (?:aparece|se encontr)",
    re.IGNORECASE,
)


def is_refusal(text: str, citations: int) -> bool:
    """The answer says the context has no answer: no verified citation and refusal wording."""
    if citations:
        return False
    return not text.strip() or bool(_REFUSAL.search(text))


def summarize_answers(rows: list[dict[str, Any]]) -> dict[str, Any]:
    # Items whose answer call failed (e.g. provider rate limit) say nothing about quality:
    # they are counted as errors and left out of every rate.
    measured = [r for r in rows if not r.get("error")]
    emitted = sum(r["emitted"] for r in measured)
    dropped = sum(r["dropped"] for r in measured)
    judged = [r["faithful"] for r in measured if r["faithful"] is not None]
    return {
        "n": len(rows),
        "errors": len(rows) - len(measured),
        "answer_rate": mean(1 if r["answered"] else 0 for r in measured),
        "citation_validity": citation_validity(emitted, dropped),
        "citation_hit": mean(1 if r["citation_hit"] else 0 for r in measured),
        "faithfulness": mean(1 if f else 0 for f in judged),
        "judged": len(judged),
    }
