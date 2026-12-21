"""The router in the answer endpoint: paid/free per call, own key untouched, reduced deep mode."""

import httpx
import pytest
from conftest import uid
from test_brain_answer import FakeLLM
from test_brain_app import AUTH, QUOTE, TOKEN, body_for, parse_sse
from test_brain_deep import USAGE, FakeToolLLM, call, deep_body, tool_message, turn, video
from tubelore_brain import app as brain_app
from tubelore_brain.agent import REDUCED_CHUNKS
from tubelore_brain.llm import ToolTurn
from tubelore_core.config import Settings

PARTS = ["Porque es simple ", f'[[1: "{QUOTE}"]]', "."]
PAID = "openai/gpt-paid"
FREE = "groq/free-model"
NOTICE = {
    "code": "reduced",
    "message": (
        "Deep answers are shorter right now. Add your own API key in Settings for fuller answers."
    ),
}


def settings(**cfg):
    cfg = {"paid_llm_model": PAID, "owner_llm_user_daily_paid_answers": 0, **cfg}
    return Settings(_env_file=None, brain_internal_token=TOKEN, llm_model=FREE, **cfg)


def client_for(pool, embedder, llm, cfg=None, **kw):
    app = brain_app.create_app(
        pool=pool, embedder=embedder, llm=llm, settings=cfg or settings(), **kw
    )
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t")


async def run(client, body):
    r = await client.post("/v1/answer", json=body, headers=AUTH)
    assert r.status_code == 200
    return parse_sse(r.text)


def searching_llm(turns=None, parts=PARTS):
    turns = turns or [turn(call("search", query="fondos")), ToolTurn(text="", usage=USAGE)]
    return FakeToolLLM(turns, parts=parts)


@pytest.fixture
def pool(db_url):
    from tubelore_core.db import make_pool

    p = make_pool(db_url, min_size=1, max_size=4)
    yield p
    p.close()


THIS_MONTH = "month = date_trunc('month', now() at time zone 'utc')"


@pytest.fixture
def spend(conn):
    """Reads this month's LLM spend; restores it on teardown so tests leave the table as found."""
    before = conn.execute(f"select usd from llm_spend where {THIS_MONTH}").fetchone()

    def read() -> float:
        got = conn.execute(f"select usd from llm_spend where {THIS_MONTH}").fetchone()
        return float(got[0]) if got else 0.0

    yield read
    if before is None:
        conn.execute(f"delete from llm_spend where {THIS_MONTH}")
    else:
        conn.execute(f"update llm_spend set usd = %s where {THIS_MONTH}", before)


@pytest.fixture
def owned(conn):
    """Factory: make a workspace owned by a fresh user; cleaned up on teardown."""
    users = []

    def make(ws: str) -> str:
        user = conn.execute(
            "insert into users (name, email) values ('o', %s) returning id", (f"{uid()}@x.test",)
        ).fetchone()[0]
        users.append(user)
        conn.execute("update workspaces set owner_id = %s where id = %s", (user, ws))
        return str(user)

    yield make
    conn.execute("delete from users where id = any(%s)", (users,))


# --- config alias -------------------------------------------------------------------------------


async def test_deep_llm_model_alias_is_the_paid_model(pool, embedder, seed):
    ws = seed([video("A", ["hoy hablamos de fondos", QUOTE])])
    cfg = Settings(
        _env_file=None,
        brain_internal_token=TOKEN,
        llm_model=FREE,
        deep_llm_model=PAID,
        owner_llm_user_daily_paid_answers=0,
        free_llm_input_tpm=1,
    )
    llm = searching_llm()
    async with client_for(pool, embedder, llm, cfg) as client:
        events = await run(client, deep_body(ws))
    assert "notice" not in [e for e, _ in events]
    assert {m for m, *_ in llm.tool_calls} == {PAID}


# --- routing through the endpoint ----------------------------------------------------------------


async def test_standard_uses_the_free_model_and_never_emits_a_notice(pool, embedder, seed):
    ws = seed([video("A", ["hoy hablamos de fondos", QUOTE])])
    llm = FakeLLM(PARTS)
    async with client_for(pool, embedder, llm, settings(paid_llm_model="")) as client:
        events = await run(client, body_for(ws))
    assert [m for m, _ in llm.calls] == [FREE]
    assert "notice" not in [e for e, _ in events]


async def test_deep_with_budget_runs_full_and_pays_what_does_not_fit_the_free_tier(
    pool, embedder, seed, spend
):
    ws = seed([video("A", ["hoy hablamos de fondos", QUOTE])])
    llm = searching_llm()
    before = spend()
    async with client_for(pool, embedder, llm, settings(free_llm_input_tpm=1)) as client:
        events = await run(client, deep_body(ws))
    assert events[-1][0] == "done" and "notice" not in [e for e, _ in events]
    assert [m for m, *_ in llm.tool_calls] == [PAID] * 2
    assert [m for m, _ in llm.calls] == [PAID]
    assert spend() > before


async def test_deep_with_budget_uses_the_free_model_while_it_fits(pool, embedder, seed, spend):
    ws = seed([video("A", ["hoy hablamos de fondos", QUOTE])])
    llm = searching_llm()
    before = spend()
    async with client_for(pool, embedder, llm) as client:
        events = await run(client, deep_body(ws))
    assert "notice" not in [e for e, _ in events]
    assert [m for m, *_ in llm.tool_calls] == [FREE] * 2
    assert [m for m, _ in llm.calls] == [FREE]
    assert spend() == before


async def test_own_key_is_never_routed_nor_counted(pool, embedder, seed, spend):
    ws = seed([video("A", ["hoy hablamos de fondos", QUOTE])])
    keyed = searching_llm()
    # over the free tier and with a paid model: an own key must still go straight to its client
    cfg = settings(free_llm_input_tpm=1)
    built = []

    def factory(key):
        built.append(key)
        return keyed

    owner_side = FakeLLM(["never"])
    before = spend()
    async with client_for(pool, embedder, owner_side, cfg, llm_factory=factory) as client:
        events = await run(client, {**deep_body(ws), "model": "anthropic/own", "api_key": "sk-own"})
    assert built == ["sk-own"]
    assert [m for m, *_ in keyed.tool_calls] == ["anthropic/own"] * 2
    assert [m for m, _ in keyed.calls] == ["anthropic/own"]
    assert owner_side.calls == []
    assert spend() == before
    assert "notice" not in [e for e, _ in events]


async def test_own_key_without_paid_route_is_not_reduced(pool, embedder, seed):
    ws = seed([video("A", ["hoy hablamos de fondos", QUOTE])])
    keyed = searching_llm()
    cfg = settings(paid_llm_model="")
    async with client_for(pool, embedder, FakeLLM([]), cfg, llm_factory=lambda k: keyed) as client:
        events = await run(client, {**deep_body(ws), "model": "anthropic/own", "api_key": "sk"})
    assert "notice" not in [e for e, _ in events]


async def test_free_and_paid_clients_are_built_for_their_models(pool, embedder, seed, monkeypatch):
    ws = seed([video("A", ["hoy hablamos de fondos", QUOTE])])
    built, llm = [], searching_llm()
    monkeypatch.setattr(brain_app, "make_llm_client", lambda s, m=None: built.append(m) or llm)
    cfg = settings(free_llm_input_tpm=1)
    app = brain_app.create_app(pool=pool, embedder=embedder, settings=cfg)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://t"
    ) as client:
        await run(client, {**deep_body(ws), "model": "groq/other"})
    assert built == ["groq/other", PAID]
    assert {m for m, *_ in llm.tool_calls} == {PAID}


async def test_cli_style_client_without_tools_falls_back_to_standard(pool, embedder, seed):
    ws = seed([video("A", ["hoy hablamos de fondos", QUOTE])])
    plain = FakeLLM(PARTS)  # no tool calling, like a cli: client
    async with client_for(pool, embedder, plain) as client:
        events = await run(client, deep_body(ws))
    kinds = [e for e, _ in events]
    assert "step" not in kinds and "error" not in kinds and kinds[-1] == "done"
    assert [m for m, _ in plain.calls] == [FREE]


async def test_per_user_cap_applies_per_answer_and_then_reduces_deep(pool, embedder, seed, owned):
    ws = seed([video("A", ["hoy hablamos de fondos", QUOTE])])
    owned(ws)
    cfg = settings(free_llm_input_tpm=1, owner_llm_user_daily_paid_answers=1)
    llm = searching_llm()
    async with client_for(pool, embedder, llm, cfg) as client:
        first = await run(client, deep_body(ws))
        calls_after_first = len(llm.tool_calls)
        second = await run(client, deep_body(ws))
    assert "notice" not in [e for e, _ in first]  # three paid calls, one slot
    assert {m for m, *_ in llm.tool_calls[:calls_after_first]} == {PAID}
    assert second[0] == ("notice", NOTICE)
    assert {m for m, *_ in llm.tool_calls[calls_after_first:]} == {FREE}


# --- reduced deep -------------------------------------------------------------------------------


def long_video(n_chunks=12, words=100):
    return video(
        "Largo",
        [" ".join(f"w{c}x{i}" for i in range(words)) for c in range(n_chunks)],
    )


def reading_llm(youtube_id):
    # reads forever: a reduced loop must stop after 2 calls, a full one would do 4
    return FakeToolLLM(
        [turn(call("read_video", youtube_id=youtube_id, start_s=0))] * 5, parts=["ok"]
    )


@pytest.mark.parametrize("cfg", [{"paid_llm_model": ""}, {"owner_llm_monthly_usd": 0}])
async def test_reduced_deep_notice_comes_before_any_token_or_step(pool, embedder, seed, cfg):
    vid = long_video()
    ws = seed([vid])
    llm = reading_llm(vid["youtube_id"])
    async with client_for(pool, embedder, llm, settings(**cfg)) as client:
        events = await run(client, deep_body(ws))
    kinds = [e for e, _ in events]
    assert events[0] == ("notice", NOTICE)
    assert kinds.count("notice") == 1
    assert kinds.index("notice") < min(kinds.index("step"), kinds.index("token"))
    assert kinds[-1] == "done"


async def test_reduced_deep_does_two_steps_with_60_word_excerpts_and_8_final_chunks(
    pool, embedder, seed
):
    vid = long_video()
    ws = seed([vid])
    llm = reading_llm(vid["youtube_id"])
    async with client_for(pool, embedder, llm, settings(paid_llm_model="")) as client:
        events = await run(client, deep_body(ws))
    assert len(llm.tool_calls) == 2
    assert [e for e, _ in events].count("step") == 2
    first = tool_message(llm.tool_calls[1][1], 0)
    passages = first.split("\n\n")
    assert len(passages) == 8
    body = passages[0].split(") ", 1)[1]
    assert body.split() == [f"w0x{i}" for i in range(60)]  # first 60 words, numbering unchanged
    assert passages[7].startswith("[8] ")
    final = llm.calls[0][1][0]["content"]
    assert f"[{REDUCED_CHUNKS}] (video:" in final
    assert f"[{REDUCED_CHUNKS + 1}] (video:" not in final


async def test_reduced_deep_when_the_user_cap_is_already_reached(pool, embedder, seed, owned, conn):
    ws = seed([video("A", ["hoy hablamos de fondos", QUOTE])])
    user = owned(ws)
    conn.execute(
        "insert into llm_paid_answers (user_id, day, answers)"
        " values (%s, (now() at time zone 'utc')::date, 1)",
        (user,),
    )
    cfg = settings(owner_llm_user_daily_paid_answers=1)
    async with client_for(pool, embedder, searching_llm(), cfg) as client:
        events = await run(client, deep_body(ws))
    assert events[0] == ("notice", NOTICE)


async def test_standard_mode_never_emits_the_notice_even_without_paid_route(pool, embedder, seed):
    ws = seed([video("A", ["hoy hablamos de fondos", QUOTE])])
    async with client_for(pool, embedder, FakeLLM(PARTS), settings(paid_llm_model="")) as client:
        events = await run(client, body_for(ws))
    assert "notice" not in [e for e, _ in events]
