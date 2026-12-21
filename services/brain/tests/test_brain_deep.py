import json

import httpx
import pytest
from conftest import seg, uid
from test_brain_answer import FakeLLM
from test_brain_app import AUTH, QUOTE, TOKEN, body_for, make_client, parse_sse
from tubelore_brain import app as brain_app
from tubelore_brain.agent import DEEP_MAX_STEPS
from tubelore_brain.answer import NO_ANSWER_TEXT, LLMDelta
from tubelore_brain.llm import ToolCall, ToolTurn
from tubelore_core.config import Settings
from tubelore_core.db import make_pool

USAGE = {"prompt_tokens": 10, "completion_tokens": 2, "total_tokens": 12}
FINAL_USAGE = {"prompt_tokens": 100, "completion_tokens": 20, "total_tokens": 120}
SPANISH = "No encontré información sobre esto en este workspace."


@pytest.fixture
def pool(db_url):
    p = make_pool(db_url, min_size=1, max_size=2)
    yield p
    p.close()


def call(name, **arguments):
    return ToolCall(id=f"call-{name}", name=name, arguments=arguments)


def turn(*calls):
    return ToolTurn(text="", tool_calls=list(calls), usage=USAGE)


class FakeToolLLM(FakeLLM):
    """FakeLLM plus `complete_with_tools`: replays `turns` (an Exception is raised)."""

    def __init__(self, turns, parts=("ok",), error=None):
        super().__init__(list(parts), error)
        self.turns = list(turns)
        self.tool_calls = []  # (model, messages snapshot, tools, max_tokens)

    async def complete_with_tools(self, *, model, messages, tools, max_tokens=None):
        self.tool_calls.append((model, json.loads(json.dumps(messages)), tools, max_tokens))
        step = self.turns.pop(0) if len(self.turns) > 1 else self.turns[0]
        if isinstance(step, Exception):
            raise step
        return step


def deep_body(ws, text="¿Por qué indexada?"):
    return {**body_for(ws, text), "mode": "deep"}


def video(title, texts, language="es", yt=None):
    return {
        "youtube_id": yt or uid(),
        "title": title,
        "language": language,
        "chunks": [[seg(10.0 * i, t)] for i, t in enumerate(texts)],
    }


def full_deep_client(pool, embedder, llm):
    """A deployment whose paid route can pay for deep answers (a paid model, no per-user cap), so
    the full deep path runs, not the reduced one."""
    settings = Settings(
        _env_file=None,
        brain_internal_token=TOKEN,
        paid_llm_model="openai/paid-model",
        owner_llm_user_daily_paid_answers=0,
    )
    app = brain_app.create_app(pool=pool, embedder=embedder, llm=llm, settings=settings)
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t")


async def post(pool, embedder, llm, body):
    async with full_deep_client(pool, embedder, llm) as client:
        r = await client.post("/v1/answer", json=body, headers=AUTH)
    assert r.status_code == 200
    return parse_sse(r.text)


def tool_message(snapshot, index=-1):
    return [m for m in snapshot if m["role"] == "tool"][index]["content"]


async def test_unknown_mode_is_422(pool, embedder):
    async with make_client(pool, embedder, FakeLLM(["x"])) as client:
        r = await client.post("/v1/answer", json={**body_for("w"), "mode": "turbo"}, headers=AUTH)
    assert r.status_code == 422


async def test_standard_mode_explicit_equals_default(pool, embedder, seed):
    ws = seed([video("A", ["hoy hablamos de fondos", QUOTE])])
    parts = ["Porque es simple ", f'[[1: "{QUOTE}"]]', "."]
    default = await post(pool, embedder, FakeLLM(parts), body_for(ws))
    explicit = await post(pool, embedder, FakeLLM(parts), {**body_for(ws), "mode": "standard"})
    assert default == explicit
    assert default[-1][0] == "done"
    assert not any(e == "step" for e, _ in default)


async def test_deep_events_numbering_and_verified_citations(pool, embedder, seed):
    first = video("Primero", ["alfa uno", "beta dos"])
    second = video("Segundo", [QUOTE])
    ws = seed([first, second])
    llm = FakeToolLLM(
        [
            turn(call("read_video", youtube_id=first["youtube_id"])),
            turn(call("read_video", youtube_id=second["youtube_id"])),
            ToolTurn(text="listo", tool_calls=[], usage=USAGE),
        ],
        parts=[
            "Es simple ",
            f'[[3: "{QUOTE}"]]',
            ' y [[1: "inventado total"]]fin.',
            LLMDelta(usage=FINAL_USAGE),
        ],
    )
    events = await post(pool, embedder, llm, deep_body(ws))
    kinds = [e for e, _ in events]
    assert kinds[:2] == ["step", "step"]
    assert "error" not in kinds
    assert events[0][1] == {"tool": "read_video", "input": first["youtube_id"]}
    assert events[1][1] == {"tool": "read_video", "input": second["youtube_id"]}
    # global numbering across tools, seen by the model in tool results
    assert tool_message(llm.tool_calls[1][1], 0).count("[1] (video: Primero, date unknown)") == 1
    assert "[2] (video: Primero, date unknown) beta dos" in tool_message(llm.tool_calls[1][1], 0)
    assert f"[3] (video: Segundo, date unknown) {QUOTE}" in tool_message(llm.tool_calls[2][1], 1)
    citations = [d for e, d in events if e == "citation"]
    assert [c["video_youtube_id"] for c in citations] == [second["youtube_id"]]
    assert citations[0]["n"] == 1  # display numbering restarts, as in standard mode
    text = "".join(d["text"] for e, d in events if e == "token")
    assert text == "Es simple [1] y fin."
    done = events[-1][1]
    assert done["dropped_citations"] == 1
    assert done["retrieved"] == 3
    assert done["usage"] == {"prompt_tokens": 130, "completion_tokens": 26, "total_tokens": 156}
    # final answer: the original history over cumulative chunks
    _, final_messages = llm.calls[0]
    assert "Primero" in final_messages[0]["content"]
    assert final_messages[-1] == {"role": "user", "content": "¿Por qué indexada?"}
    # tool steps are capped and offer exactly the three tools
    model, _, tools, max_tokens = llm.tool_calls[0]
    assert max_tokens == 300
    assert {t["function"]["name"] for t in tools} == {"search", "list_videos", "read_video"}


async def test_deep_search_and_list_are_scoped_to_workspace(pool, embedder, seed):
    mine = video("Mio", ["el gato duerme"], yt="mine" + uid())
    theirs = video("Ajeno", ["el gato duerme"], yt="theirs" + uid())
    ws = seed([mine])
    seed([theirs])
    llm = FakeToolLLM(
        [
            turn(call("search", query="el gato duerme")),
            turn(call("list_videos")),
            turn(call("read_video", youtube_id=theirs["youtube_id"])),
            ToolTurn(text="", tool_calls=[], usage=None),
        ]
    )
    events = await post(pool, embedder, llm, deep_body(ws))
    assert [d["tool"] for e, d in events if e == "step"] == ["search", "list_videos", "read_video"]
    assert [d["input"] for e, d in events if e == "step"][:2] == [
        "el gato duerme",
        "newest",
    ]
    snapshot = llm.tool_calls[3][1]
    searched, listed, read = (tool_message(snapshot, i) for i in range(3))
    assert "Mio" in searched and "Ajeno" not in searched
    assert mine["youtube_id"] in listed and theirs["youtube_id"] not in listed
    assert "Ajeno" not in read and "not found" in read.lower()
    assert events[-1][1]["retrieved"] == 1


async def test_deep_list_videos_newest_first_and_read_video_from_start_s(
    pool, embedder, seed, conn
):
    old = video("Viejo", ["uno", "dos", "tres"])
    new = video("Nuevo", ["cuatro"])
    undated = video("Sin fecha", ["cinco"])
    ws = seed([old, new, undated])
    conn.execute(
        "update videos set published_at = '2020-01-02', duration_s = 60 where youtube_id = %s",
        (old["youtube_id"],),
    )
    conn.execute(
        "update videos set published_at = '2024-05-06' where youtube_id = %s", (new["youtube_id"],)
    )
    llm = FakeToolLLM(
        [
            turn(call("list_videos")),
            turn(call("read_video", youtube_id=old["youtube_id"], start_s=10)),
            ToolTurn(text="", tool_calls=[], usage=None),
        ]
    )
    await post(pool, embedder, llm, deep_body(ws))
    listed = tool_message(llm.tool_calls[1][1])
    assert listed.index("Nuevo") < listed.index("Viejo") < listed.index("Sin fecha")
    assert "2024-05-06" in listed and "2020-01-02" in listed
    read = tool_message(llm.tool_calls[2][1], 1)
    assert "uno" not in read and "dos" in read and "tres" in read
    assert "(video: Viejo, 2020-01-02)" in read


def listed_ids(text):
    return [line.split(" | ")[0] for line in text.splitlines()]


async def test_deep_list_videos_order_and_line_format(pool, embedder, seed, conn):
    old = video("Viejo", ["uno"])
    mid = video("Medio", ["dos"])
    new = video("Nuevo", ["tres"])
    undated = video("Sin fecha", ["cuatro"])
    ws = seed([old, mid, new, undated])
    for v, day in ((old, "2020-01-02"), (mid, "2022-03-04"), (new, "2024-05-06")):
        conn.execute(
            "update videos set published_at = %s, duration_s = 60 where youtube_id = %s",
            (day, v["youtube_id"]),
        )
    llm = FakeToolLLM(
        [
            turn(
                call("list_videos", order="oldest"),
                call("list_videos", order="newest"),
                call("list_videos"),
                call("list_videos", order="sideways"),
            ),
            ToolTurn(text="", tool_calls=[], usage=None),
        ]
    )
    events = await post(pool, embedder, llm, deep_body(ws))
    assert [d["input"] for e, d in events if e == "step"] == [
        "oldest",
        "newest",
        "newest",
        "newest",
    ]
    snapshot = llm.tool_calls[1][1]
    oldest, newest, default, invalid = (tool_message(snapshot, i) for i in range(4))
    ids = [v["youtube_id"] for v in (old, mid, new, undated)]
    assert listed_ids(oldest) == [ids[0], ids[1], ids[2], ids[3]]
    assert listed_ids(newest) == [ids[2], ids[1], ids[0], ids[3]]
    assert default == newest == invalid
    assert oldest.splitlines()[0] == f"{ids[0]} | Viejo | 2020-01-02"
    assert oldest.splitlines()[3] == f"{ids[3]} | Sin fecha | date unknown"


async def test_deep_list_videos_returns_at_most_40(pool, embedder, seed, conn):
    videos = [video(f"V{i}", ["texto"]) for i in range(45)]
    ws = seed(videos)
    for i, v in enumerate(videos):
        conn.execute(
            "update videos set published_at = '2020-01-01'::date + %s where youtube_id = %s",
            (i, v["youtube_id"]),
        )
    llm = FakeToolLLM(
        [
            turn(call("list_videos", order="oldest")),
            turn(call("list_videos")),
            ToolTurn(text="", tool_calls=[], usage=None),
        ]
    )
    await post(pool, embedder, llm, deep_body(ws))
    oldest, newest = tool_message(llm.tool_calls[2][1], 0), tool_message(llm.tool_calls[2][1], 1)
    assert listed_ids(oldest) == [v["youtube_id"] for v in videos[:40]]
    assert listed_ids(newest) == [v["youtube_id"] for v in reversed(videos[5:])]


async def test_list_videos_schema_has_order_enum(pool, embedder, seed):
    from tubelore_brain.agent import TOOLS

    (tool,) = (t for t in TOOLS if t["function"]["name"] == "list_videos")
    order = tool["function"]["parameters"]["properties"]["order"]
    assert order["enum"] == ["newest", "oldest"]
    assert "order newest and order oldest to compare periods" in tool["function"]["description"]


async def test_deep_step_limit(pool, embedder, seed):
    ws = seed([video("A", ["hola mundo"])])
    llm = FakeToolLLM([turn(call("search", query="hola"))])  # asks for a tool forever
    events = await post(pool, embedder, llm, deep_body(ws))
    assert DEEP_MAX_STEPS == 4
    assert len(llm.tool_calls) == 4
    assert [e for e, _ in events].count("step") == 4
    assert events[-1][0] == "done"
    assert len(llm.calls) == 1  # one streamed final answer


async def test_deep_fallback_when_client_cannot_call_tools(pool, embedder, seed):
    ws = seed([video("A", ["hoy hablamos de fondos", QUOTE])])
    parts = ["Porque es simple ", f'[[1: "{QUOTE}"]]', "."]
    standard = await post(pool, embedder, FakeLLM(parts), body_for(ws))
    deep = await post(pool, embedder, FakeLLM(parts), deep_body(ws))
    assert deep == standard


async def test_deep_fallback_when_first_tool_call_raises(pool, embedder, seed):
    ws = seed([video("A", ["hoy hablamos de fondos", QUOTE])])
    parts = ["Porque es simple ", f'[[1: "{QUOTE}"]]', "."]
    standard = await post(pool, embedder, FakeLLM(parts), body_for(ws))
    llm = FakeToolLLM([RuntimeError("tools unsupported")], parts=parts)
    deep = await post(pool, embedder, llm, deep_body(ws))
    assert deep == standard
    assert len(llm.tool_calls) == 1


async def test_deep_later_failure_answers_with_gathered_chunks(pool, embedder, seed):
    ws = seed([video("A", [QUOTE])])
    llm = FakeToolLLM(
        [turn(call("search", query="fondos")), RuntimeError("boom")],
        parts=["Es ", f'[[1: "{QUOTE}"]]'],
    )
    events = await post(pool, embedder, llm, deep_body(ws))
    kinds = [e for e, _ in events]
    assert "error" not in kinds and kinds[0] == "step" and "citation" in kinds


async def test_deep_without_tool_calls_answers_through_standard_retrieval(pool, embedder, seed):
    ws = seed([video("A", [QUOTE])])
    parts = ["Porque es simple ", f'[[1: "{QUOTE}"]]', ".", LLMDelta(usage=FINAL_USAGE)]
    standard = await post(pool, embedder, FakeLLM(parts), body_for(ws))
    llm = FakeToolLLM([ToolTurn(text="no hace falta", tool_calls=[], usage=USAGE)], parts=parts)
    events = await post(pool, embedder, llm, deep_body(ws))
    kinds = [e for e, _ in events]
    assert "step" not in kinds and "error" not in kinds and "citation" in kinds
    text = "".join(d["text"] for e, d in events if e == "token")
    assert NO_ANSWER_TEXT not in text and SPANISH not in text
    done = events[-1][1]
    assert done["retrieved"] > 0
    assert done["usage"] == {"prompt_tokens": 110, "completion_tokens": 22, "total_tokens": 132}
    assert events[:-1] == standard[:-1]
    assert len(llm.tool_calls) == 1


async def test_deep_tools_finding_nothing_fall_back_to_standard_retrieval(pool, embedder, seed):
    ws = seed([video("A", [QUOTE])])
    llm = FakeToolLLM(
        [
            turn(call("read_video", youtube_id="nope")),
            ToolTurn(text="", tool_calls=[], usage=USAGE),
        ],
        parts=["Porque ", f'[[1: "{QUOTE}"]]'],
    )
    events = await post(pool, embedder, llm, deep_body(ws))
    assert events[0][0] == "step"
    assert events[-1][1]["retrieved"] > 0
    assert any(e == "citation" for e, _ in events)
    assert events[-1][1]["usage"] is None or events[-1][1]["usage"]["total_tokens"] >= 24


@pytest.mark.parametrize(
    "start_s", ["abc", float("nan"), float("inf"), "nan", 10**400, [1], {"a": 1}, None]
)
async def test_deep_read_video_bad_start_s_reads_from_the_start(pool, embedder, seed, start_s):
    vid = video("A", ["uno", "dos", "tres"])
    ws = seed([vid])
    llm = FakeToolLLM(
        [
            turn(call("read_video", youtube_id=vid["youtube_id"], start_s=start_s)),
            ToolTurn(text="", tool_calls=[], usage=None),
        ]
    )
    events = await post(pool, embedder, llm, deep_body(ws))
    assert "error" not in [e for e, _ in events]
    read = tool_message(llm.tool_calls[1][1])
    assert "uno" in read and "dos" in read and "tres" in read


@pytest.mark.parametrize("query", [None, 5, ["a"], {"q": 1}, "", "   "])
async def test_deep_search_needs_a_non_empty_string_query(pool, embedder, seed, query):
    ws = seed([video("A", ["uno"])])
    llm = FakeToolLLM(
        [turn(call("search", query=query)), ToolTurn(text="", tool_calls=[], usage=None)]
    )
    await post(pool, embedder, llm, deep_body(ws))
    assert tool_message(llm.tool_calls[1][1]) == "search needs a non-empty query."


async def test_deep_unknown_tool_gets_a_result_but_no_step_event(pool, embedder, seed):
    ws = seed([video("A", ["uno"])])
    llm = FakeToolLLM([turn(call("frobnicate", x=1)), ToolTurn(text="", tool_calls=[], usage=None)])
    events = await post(pool, embedder, llm, deep_body(ws))
    assert "step" not in [e for e, _ in events]
    assert tool_message(llm.tool_calls[1][1]) == "Unknown tool 'frobnicate'."


async def test_deep_list_valued_youtube_id_is_not_found(pool, embedder, seed):
    vid = video("A", ["uno"])
    ws = seed([vid])
    llm = FakeToolLLM(
        [
            turn(call("read_video", youtube_id=[vid["youtube_id"]])),
            ToolTurn(text="", tool_calls=[], usage=None),
        ]
    )
    await post(pool, embedder, llm, deep_body(ws))
    assert "not found" in tool_message(llm.tool_calls[1][1]).lower()


@pytest.mark.parametrize(
    ("question", "expected"),
    [("¿Qué dijo de los fondos?", SPANISH), ("what did he say about funds?", NO_ANSWER_TEXT)],
)
async def test_deep_with_no_chunks_gives_localized_no_answer(
    pool, embedder, seed, question, expected
):
    ws = seed([])
    llm = FakeToolLLM(
        [turn(call("search", query="x")), ToolTurn(text="", tool_calls=[], usage=USAGE)]
    )
    events = await post(pool, embedder, llm, deep_body(ws, question))
    assert [e for e, _ in events] == ["step", "token", "done"]
    assert events[1][1] == {"text": expected}
    assert events[2][1]["retrieved"] == 0
    assert llm.calls == []


async def test_standard_no_chunks_is_localized(pool, embedder, seed):
    ws = seed([])
    es = await post(pool, embedder, FakeLLM(["x"]), body_for(ws, "porque putin es poderoso?"))
    en = await post(pool, embedder, FakeLLM(["x"]), body_for(ws, "why is putin powerful?"))
    assert es[0] == ("token", {"text": SPANISH})
    assert en[0] == ("token", {"text": NO_ANSWER_TEXT})
    assert es[1] == ("done", {"dropped_citations": 0, "retrieved": 0, "usage": None})


async def test_litellm_complete_with_tools_parses_calls_and_usage(monkeypatch):
    from types import SimpleNamespace

    import litellm
    from tubelore_brain.llm import LiteLLMClient

    seen = {}

    def tc(id_, name, args):
        return SimpleNamespace(id=id_, function=SimpleNamespace(name=name, arguments=args))

    async def acompletion(**kwargs):
        seen.update(kwargs)
        message = SimpleNamespace(
            content=None,
            tool_calls=[tc("a", "search", '{"query": "x"}'), tc("b", "search", "{bad")],
        )
        return SimpleNamespace(
            choices=[SimpleNamespace(message=message)],
            usage={"prompt_tokens": 3, "completion_tokens": 1, "total_tokens": 4, "x": {}},
        )

    monkeypatch.setattr(litellm, "acompletion", acompletion)
    result = await LiteLLMClient(api_key="k").complete_with_tools(
        model="m", messages=[], tools=[{"t": 1}], max_tokens=300
    )
    assert result.tool_calls == [
        ToolCall("a", "search", {"query": "x"}),
        ToolCall("b", "search", {}),
    ]
    assert result.usage == {"prompt_tokens": 3, "completion_tokens": 1, "total_tokens": 4}
    assert (seen["tools"], seen["max_tokens"], seen["api_key"], "stream" in seen) == (
        [{"t": 1}],
        300,
        "k",
        False,
    )
    assert seen["num_retries"] == 2


@pytest.mark.parametrize("mode", ["standard", "deep"])
async def test_final_answer_context_has_publication_dates(pool, embedder, seed, conn, mode):
    old = video("Viejo", [QUOTE])
    undated = video("Sin fecha", ["otra cosa distinta"])
    ws = seed([old, undated])
    conn.execute(
        "update videos set published_at = '2020-01-02' where youtube_id = %s", (old["youtube_id"],)
    )
    parts = ["Es ", f'[[1: "{QUOTE}"]]']
    if mode == "deep":
        llm = FakeToolLLM(
            [
                turn(call("read_video", youtube_id=old["youtube_id"])),
                turn(call("read_video", youtube_id=undated["youtube_id"])),
                ToolTurn(text="", tool_calls=[], usage=USAGE),
            ],
            parts=parts,
        )
        body = deep_body(ws)
    else:
        llm, body = FakeLLM(parts), body_for(ws)
    await post(pool, embedder, llm, body)
    ((_, messages),) = llm.calls
    system = messages[0]["content"]
    assert "(video: Viejo, 2020-01-02)" in system
    assert "(video: Sin fecha, date unknown)" in system


async def test_deep_citation_carries_channel_and_published_at(pool, embedder, seed, conn):
    vid = video("Titulado", [QUOTE])
    ws = seed([vid])
    conn.execute(
        "update videos set published_at = '2024-03-05T12:30:00+00:00' where youtube_id = %s",
        (vid["youtube_id"],),
    )
    conn.execute("update sources set title = 'Canal Uno' where workspace_id = %s", (ws,))
    llm = FakeToolLLM(
        [
            turn(call("read_video", youtube_id=vid["youtube_id"])),
            ToolTurn(text="listo", tool_calls=[], usage=USAGE),
        ],
        parts=[f'[[1: "{QUOTE}"]]'],
    )
    events = await post(pool, embedder, llm, deep_body(ws))
    (citation,) = [d for e, d in events if e == "citation"]
    assert citation["channel"] == "Canal Uno"
    assert citation["published_at"] == "2024-03-05T12:30:00+00:00"
