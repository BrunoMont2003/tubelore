import json
from datetime import UTC, datetime

import pytest
from conftest import seg, uid
from tubelore_brain.answer import PROMPT_VERSION, LLMDelta
from tubelore_evals.dataset import GoldenItem
from tubelore_evals.report import render_markdown, write_report
from tubelore_evals.runner import run_eval

QUOTE = "zulu yankee xray whiskey victor"


def item(id_, question, lang, video, start, end, channel="@Es"):
    return GoldenItem(
        id=id_,
        question=question,
        question_lang=lang,
        source_channel=channel,
        expected_video_id=video,
        expected_start_s=start,
        expected_end_s=end,
        kind="synthetic",
        notes="",
    )


class FakeStreamLLM:
    """Answers with a verifiable citation, unless the question asks for the refusal."""

    async def stream(self, *, model, messages):
        question = messages[-1]["content"]
        if "REFUSE" in question:
            yield LLMDelta(text="I found no information about this.")
        else:
            yield LLMDelta(
                text=f'He says so [[1: "{QUOTE}"]] and also [[1: "not in the chunk at all"]].'
            )


class FakeJudge:
    def __init__(self, reply='{"faithful": true, "reason": "supported"}'):
        self.reply, self.calls = reply, []

    def complete(self, *, model, messages):
        self.calls.append((model, messages))
        return self.reply


@pytest.fixture
def world(seed):
    es_vid, en_vid = uid(), uid()
    ws = seed(
        [
            {
                "ref": "@Es",
                "videos": [
                    {
                        "youtube_id": es_vid,
                        "language": "es",
                        "chunks": [
                            [seg(0.0, "uno dos tres cuatro"), seg(4.0, QUOTE)],
                            [seg(60.0, "cinco seis siete ocho nueve")],
                        ],
                    }
                ],
            },
            {
                "ref": "@En",
                "videos": [
                    {
                        "youtube_id": en_vid,
                        "language": "en",
                        "chunks": [[seg(0.0, "plenty of english words appear here")]],
                    }
                ],
            },
        ]
    )
    return ws, es_vid, en_vid


def dataset(es_vid, en_vid):
    return [
        item("same", QUOTE, "es", es_vid, 0.0, 8.0),
        item("cross", "english words appear", "en", es_vid, 60.0, 64.0),  # es video, en question
        item("miss", "plenty of english words", "en", "missing-video", 0.0, 8.0),
    ]


def test_retrieval_only_report_shape_and_values(world, conn, embedder):
    ws, es_vid, en_vid = world
    report = run_eval(
        conn,
        embedder,
        ws,
        dataset(es_vid, en_vid),
        dataset_name="d",
        embedding_model="fake",
        k=8,
        pool=30,
    )
    assert report["config"]["embedding_model"] == "fake"
    assert report["config"]["k"] == 8 and report["config"]["pool"] == 30
    assert report["config"]["items"] == 3
    assert report["config"]["answers"] is False
    assert report["config"]["workspace_id"] == ws
    assert "answers" not in report["metrics"]
    overall = report["metrics"]["retrieval"]["overall"]
    assert overall["n"] == 3
    # 3 chunks in the workspace, k=8: every chunk retrieved, so es-video items hit at 8
    assert overall["hit@8"] == pytest.approx(2 / 3)
    # unknown expected video language is not counted as cross-lingual
    assert report["metrics"]["retrieval"]["same_language"]["n"] == 2
    assert report["metrics"]["retrieval"]["cross_lingual"]["n"] == 1
    rows = {r["id"]: r for r in report["items"]}
    assert rows["same"]["cross_lingual"] is False
    assert rows["cross"]["cross_lingual"] is True
    assert rows["same"]["chunk_hit@8"] == 1
    assert rows["cross"]["chunk_hit@8"] == 1  # second chunk (60-64 s) is retrieved
    assert rows["same"]["hit@8"] == 1
    assert rows["miss"]["hit@8"] == 0 and rows["miss"]["rr"] == 0
    assert 0 < rows["same"]["rr"] <= 1
    assert rows["same"]["retrieved"][0].keys() >= {"video_id", "start_s", "end_s"}


def test_answer_metrics_with_fake_llms(world, conn, embedder):
    ws, es_vid, _ = world
    items = [
        item("a", QUOTE, "es", es_vid, 0.0, 8.0),
        item("b", "REFUSE please", "es", es_vid, 0.0, 8.0),
    ]
    judge = FakeJudge()
    report = run_eval(
        conn,
        embedder,
        ws,
        items,
        dataset_name="d",
        embedding_model="fake",
        llm=FakeStreamLLM(),
        llm_model="fake/llm",
        judge=judge,
        judge_model="fake/judge",
    )
    assert report["config"]["answers"] is True
    assert report["config"]["llm_model"] == "fake/llm"
    assert report["config"]["judge_model"] == "fake/judge"
    assert report["config"]["prompt_version"] == PROMPT_VERSION
    rows = {r["id"]: r for r in report["items"]}
    a = rows["a"]["answer"]
    assert a["answered"] is True
    assert a["emitted"] == 1 and a["dropped"] == 1
    assert a["citation_hit"] is True
    assert a["faithful"] is True and a["judge_reason"] == "supported"
    assert "[1]" in a["text"] and "[[" not in a["text"]
    b = rows["b"]["answer"]
    assert b["answered"] is False and b["faithful"] is None
    assert len(judge.calls) == 1  # refusals are not judged
    assert all(m == "fake/judge" for m, _ in judge.calls)
    judge_prompt = "\n".join(m["content"] for m in judge.calls[0][1])
    assert QUOTE in judge_prompt  # context
    assert "He says so" in judge_prompt  # answer
    s = report["metrics"]["answers"]
    assert s["n"] == 2
    assert s["answer_rate"] == 0.5
    assert s["citation_validity"] == 0.5
    assert s["citation_hit"] == 0.5
    assert s["faithfulness"] == 1.0


def test_judge_garbage_is_recorded_not_counted(world, conn, embedder):
    ws, es_vid, _ = world
    report = run_eval(
        conn,
        embedder,
        ws,
        [item("a", QUOTE, "es", es_vid, 0.0, 8.0)],
        dataset_name="d",
        embedding_model="fake",
        llm=FakeStreamLLM(),
        llm_model="m",
        judge=FakeJudge(reply="I cannot decide"),
        judge_model="j",
    )
    row = report["items"][0]["answer"]
    assert row["faithful"] is None
    assert "judge" in row["judge_reason"].lower()
    assert report["metrics"]["answers"]["faithfulness"] is None
    assert report["metrics"]["answers"]["judged"] == 0


def test_judge_accepts_fenced_json(world, conn, embedder):
    ws, es_vid, _ = world
    report = run_eval(
        conn,
        embedder,
        ws,
        [item("a", QUOTE, "es", es_vid, 0.0, 8.0)],
        dataset_name="d",
        embedding_model="fake",
        llm=FakeStreamLLM(),
        llm_model="m",
        judge=FakeJudge(reply='```json\n{"faithful": false, "reason": "invented"}\n```'),
        judge_model="j",
    )
    assert report["items"][0]["answer"]["faithful"] is False
    assert report["metrics"]["answers"]["faithfulness"] == 0.0


def test_write_report_and_markdown(world, conn, embedder, tmp_path):
    ws, es_vid, en_vid = world
    report = run_eval(
        conn, embedder, ws, dataset(es_vid, en_vid), dataset_name="d", embedding_model="fake"
    )
    now = datetime(2026, 12, 13, 15, 30, 5, tzinfo=UTC)
    json_path, md_path = write_report(report, tmp_path, now=now)
    assert json_path.name == "d-20261213T153005Z.json"
    assert md_path.name == "d-20261213T153005Z.md"
    saved = json.loads(json_path.read_text(encoding="utf-8"))
    assert saved["metrics"] == report["metrics"]
    assert saved["config"]["date"] == "2026-12-13T15:30:05+00:00"
    md = md_path.read_text(encoding="utf-8")
    assert md == render_markdown(saved)
    assert "| hit@1 |" in md and "| MRR |" in md
    assert "same-language" in md and "cross-lingual" in md
    assert "fake" in md


def test_answer_row_retries_rate_limited_answers():
    from tubelore_brain.llm import RateLimited as BrainRateLimited
    from tubelore_brain.retrieval import RetrievedChunk
    from tubelore_evals.runner import answer_row

    segments = [seg(10.0, "porque es la estrategia más sencilla de todas")]
    chunk = RetrievedChunk(
        id="c1",
        text=segments[0]["text"],
        segments=segments,
        start_s=10.0,
        video_youtube_id="v1",
        title="T",
        published_at=None,
    )
    item = GoldenItem(
        id="q1",
        question="¿Por qué?",
        question_lang="es",
        source_channel="@x",
        expected_video_id="v1",
        expected_start_s=0,
        expected_end_s=60,
        kind="synthetic",
        notes="",
    )

    class FlakyLLM:
        calls = 0

        async def stream(self, **kw):
            FlakyLLM.calls += 1
            if FlakyLLM.calls == 1:
                raise BrainRateLimited("try again in 0.01s")
            yield LLMDelta(text='Es sencilla [[1: "porque es la estrategia más sencilla"]].')

    class Judge:
        def complete(self, **kw):
            return '{"faithful": true, "reason": "ok"}'

    sleeps = []
    row = answer_row(item, [chunk], FlakyLLM(), "m", Judge(), "j", retries=3, sleep=sleeps.append)
    assert row["error"] is None
    assert row["answered"] and row["emitted"] == 1
    assert FlakyLLM.calls == 2 and len(sleeps) == 1


def test_judge_sees_citation_numbers_separately_from_context_excerpts():
    from tubelore_brain.retrieval import RetrievedChunk
    from tubelore_evals.runner import build_judge_messages

    chunks = [
        RetrievedChunk(
            id=f"c{i}",
            text=f"texto del fragmento {i}",
            segments=[],
            start_s=0.0,
            video_youtube_id="v",
            title="T",
            published_at=None,
        )
        for i in range(3)
    ]
    citations = [{"n": 1, "quote": "texto del fragmento 2"}]
    msgs = build_judge_messages("¿Qué?", chunks, "Dice algo [1].", citations)
    user = msgs[-1]["content"]
    # Excerpts are lettered so "[1]" in the answer cannot be confused with an excerpt number.
    assert "Excerpt A" in user and "Excerpt C" in user and "[1]\n" not in user.split("Answer:")[0]
    assert '[1] "texto del fragmento 2"' in user
    assert "citation list" in msgs[0]["content"].lower()


def test_answer_row_records_dropped_markers_for_diagnosis():
    from tubelore_brain.retrieval import RetrievedChunk
    from tubelore_evals.runner import answer_row

    segments = [seg(10.0, "porque es la estrategia más sencilla de todas")]
    chunk = RetrievedChunk(
        id="c1",
        text=segments[0]["text"],
        segments=segments,
        start_s=10.0,
        video_youtube_id="v1",
        title="T",
        published_at=None,
    )
    item = GoldenItem(
        id="q1",
        question="¿Por qué?",
        question_lang="es",
        source_channel="@x",
        expected_video_id="v1",
        expected_start_s=0,
        expected_end_s=60,
        kind="synthetic",
        notes="",
    )

    class LLM:
        async def stream(self, **kw):
            yield LLMDelta(text='Ok [[1: "esto jamás se dijo en el video original"]].')

    class Judge:
        def complete(self, **kw):
            return '{"faithful": false, "reason": "x"}'

    row = answer_row(item, [chunk], LLM(), "m", Judge(), "j", retries=0, sleep=lambda s: None)
    assert row["dropped"] == 1
    assert row["dropped_markers"] == [{"n": 1, "quote": "esto jamás se dijo en el video original"}]
