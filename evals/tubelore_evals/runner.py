"""Eval pipeline: retrieval metrics (no LLM) and, optionally, answer metrics."""

import asyncio
import json
import re
import time
from collections.abc import Callable
from typing import Any

from tubelore_brain.answer import PROMPT_VERSION, LLMClient, stream_answer
from tubelore_brain.retrieval import RetrievedChunk, hybrid_search

from tubelore_evals.dataset import GoldenItem
from tubelore_evals.llm import Completer, call_with_retries
from tubelore_evals.metrics import (
    citation_hit,
    hit_at_k,
    is_refusal,
    ranges_overlap,
    reciprocal_rank,
    summarize_answers,
    summarize_retrieval,
)

JUDGE_SYSTEM_PROMPT = """\
You check whether an answer is faithful to the context it was given.
The answer is faithful when every factual claim in it is supported by the context excerpts, \
with no outside knowledge and no invented details. Answer relevance does not matter, only support.
Bracketed numbers like [1] in the answer refer to the citation list after the answer (verbatim \
caption quotes), not to the excerpt letters. A claim is supported if any excerpt states it.
Reply with JSON only: {"faithful": true|false, "reason": "<one short sentence>"}"""

JUDGE_USER_PROMPT = """\
Question:
{question}

Context excerpts:
{context}

Answer:
{answer}

Citation list:
{citations}"""


def build_judge_messages(
    question: str, chunks: list[RetrievedChunk], answer: str, citations: list[dict[str, Any]]
) -> list[dict[str, str]]:
    """Judge input. Excerpts are lettered (A, B, ...) so the answer's citation numbers, which
    follow first-appearance order, are never mistaken for excerpt positions."""
    context = "\n\n".join(f"Excerpt {chr(ord('A') + i)}:\n{c.text}" for i, c in enumerate(chunks))
    cited = "\n".join(f'[{c["n"]}] "{c["quote"]}"' for c in citations) or "(none)"
    return [
        {"role": "system", "content": JUDGE_SYSTEM_PROMPT},
        {
            "role": "user",
            "content": JUDGE_USER_PROMPT.format(
                question=question, context=context, answer=answer, citations=cited
            ),
        },
    ]


def chunk_end(chunk: RetrievedChunk) -> float:
    return float(chunk.segments[-1]["end"]) if chunk.segments else chunk.start_s


def video_languages(conn, youtube_ids: list[str]) -> dict[str, str | None]:
    rows = conn.execute(
        "select youtube_id, language from videos where youtube_id = any(%s)", (youtube_ids,)
    ).fetchall()
    return dict(rows)


def retrieval_row(
    item: GoldenItem, chunks: list[RetrievedChunk], video_language: str | None
) -> dict[str, Any]:
    ranked = [c.video_youtube_id for c in chunks]
    expected = item.expected_video_id
    return {
        "id": item.id,
        "question": item.question,
        "question_lang": item.question_lang,
        "source_channel": item.source_channel,
        "expected_video_id": expected,
        "expected_start_s": item.expected_start_s,
        "expected_end_s": item.expected_end_s,
        "cross_lingual": video_language is not None and video_language != item.question_lang,
        "hit@1": int(hit_at_k(ranked, expected, 1)),
        "hit@3": int(hit_at_k(ranked, expected, 3)),
        "hit@8": int(hit_at_k(ranked, expected, 8)),
        "chunk_hit@8": int(
            any(
                c.video_youtube_id == expected
                and ranges_overlap(
                    c.start_s, chunk_end(c), item.expected_start_s, item.expected_end_s
                )
                for c in chunks[:8]
            )
        ),
        "rr": reciprocal_rank(ranked, expected),
        "retrieved": [
            {"video_id": c.video_youtube_id, "start_s": c.start_s, "end_s": chunk_end(c)}
            for c in chunks
        ],
    }


async def _collect_answer(llm: LLMClient, model: str, question: str, chunks):
    text: list[str] = []
    citations: list[dict[str, Any]] = []
    done: dict[str, Any] = {}
    dropped: list[dict[str, Any]] = []
    async for event, data in stream_answer(
        llm,
        model,
        chunks,
        [{"role": "user", "content": question}],
        on_dropped=lambda m: dropped.append({"n": m.n, "quote": m.quote}),
    ):
        if event == "token":
            text.append(data["text"])
        elif event == "citation":
            citations.append(data)
        elif event == "done":
            done = data
    done["dropped_markers"] = dropped
    return "".join(text), citations, done


_JSON_OBJECT = re.compile(r"\{.*\}", re.DOTALL)


def parse_judgement(raw: str) -> tuple[bool | None, str]:
    match = _JSON_OBJECT.search(raw)
    try:
        data = json.loads(match.group(0)) if match else None
    except json.JSONDecodeError:
        data = None
    if not isinstance(data, dict) or not isinstance(data.get("faithful"), bool):
        return None, "judge reply was not valid JSON with a boolean `faithful`"
    return data["faithful"], str(data.get("reason", ""))


def answer_row(
    item: GoldenItem,
    chunks: list[RetrievedChunk],
    llm: LLMClient,
    llm_model: str,
    judge: Completer,
    judge_model: str,
    retries: int,
    sleep: Callable[[float], None],
) -> dict[str, Any]:
    row: dict[str, Any] = {
        "text": "",
        "citations": [],
        "emitted": 0,
        "dropped": 0,
        "dropped_markers": [],
        "answered": False,
        "citation_hit": False,
        "faithful": None,
        "judge_reason": "",
        "error": None,
    }
    if not chunks:
        row["text"] = "(nothing retrieved)"
        return row
    try:
        text, citations, done = call_with_retries(
            lambda: asyncio.run(_collect_answer(llm, llm_model, item.question, chunks)),
            retries=retries,
            base_delay=2.0,
            sleep=sleep,
        )
    except Exception as e:  # one failing item must not lose the whole run
        row["error"] = f"answer failed: {type(e).__name__}: {e}"
        return row
    row.update(
        text=text,
        citations=citations,
        emitted=len(citations),
        dropped=done.get("dropped_citations", 0),
        dropped_markers=done.get("dropped_markers", []),
        answered=not is_refusal(text, len(citations)),
        citation_hit=citation_hit(
            citations, item.expected_video_id, item.expected_start_s, item.expected_end_s
        ),
    )
    if not row["answered"]:
        return row
    messages = build_judge_messages(item.question, chunks, text, citations)
    try:
        raw = call_with_retries(
            lambda: judge.complete(model=judge_model, messages=messages),
            retries=retries,
            base_delay=2.0,
            sleep=sleep,
        )
    except Exception as e:
        row["judge_reason"] = f"judge failed: {type(e).__name__}: {e}"
        return row
    row["faithful"], row["judge_reason"] = parse_judgement(raw)
    return row


def run_eval(
    conn,
    embedder,
    workspace_id: str,
    items: list[GoldenItem],
    *,
    dataset_name: str,
    embedding_model: str,
    k: int = 8,
    pool: int = 30,
    llm: LLMClient | None = None,
    llm_model: str | None = None,
    judge: Completer | None = None,
    judge_model: str | None = None,
    delay: float = 0.0,
    retries: int = 4,
    sleep: Callable[[float], None] = time.sleep,
) -> dict[str, Any]:
    answers = llm is not None
    if answers and (judge is None or llm_model is None):
        raise ValueError("answer evals need llm, llm_model and judge")
    languages = video_languages(conn, sorted({i.expected_video_id for i in items}))

    rows: list[dict[str, Any]] = []
    for item in items:
        chunks = hybrid_search(conn, embedder, workspace_id, item.question, k=k, pool=pool)
        row = retrieval_row(item, chunks, languages.get(item.expected_video_id))
        if answers:
            if delay:
                sleep(delay)
            row["answer"] = answer_row(
                item, chunks, llm, llm_model, judge, judge_model or llm_model, retries, sleep
            )
        rows.append(row)

    metrics: dict[str, Any] = {"retrieval": summarize_retrieval(rows)}
    config: dict[str, Any] = {
        "dataset": dataset_name,
        "workspace_id": workspace_id,
        "items": len(items),
        "embedding_model": embedding_model,
        "k": k,
        "pool": pool,
        "answers": answers,
    }
    if answers:
        metrics["answers"] = summarize_answers([r["answer"] for r in rows])
        config.update(
            llm_model=llm_model, judge_model=judge_model or llm_model, prompt_version=PROMPT_VERSION
        )
    return {"config": config, "metrics": metrics, "items": rows}
