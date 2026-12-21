import httpx
import pytest
from test_brain_answer import FakeLLM
from test_brain_app import AUTH, QUOTE, TOKEN, body_for, parse_sse
from test_brain_deep import USAGE, FakeToolLLM, call, deep_body, turn, video
from tubelore_brain import app as brain_app
from tubelore_brain.llm import ToolTurn
from tubelore_core.config import Settings
from tubelore_core.db import make_pool

PARTS = ["Porque es simple ", f'[[1: "{QUOTE}"]]', "."]
DEEP_MODEL = "openai/gpt-4o-mini"
STD_MODEL = "groq/standard-model"


@pytest.fixture
def pool(db_url):
    p = make_pool(db_url, min_size=1, max_size=2)
    yield p
    p.close()


def deep_llm():
    return FakeToolLLM(
        [turn(call("search", query="fondos")), ToolTurn(text="", tool_calls=[], usage=USAGE)],
        parts=PARTS,
    )


def client_with(pool, embedder, llm, **settings):
    cfg = Settings(brain_internal_token=TOKEN, llm_model=STD_MODEL, **settings)
    app = brain_app.create_app(pool=pool, embedder=embedder, llm=llm, settings=cfg)
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t")


async def run(client, body):
    r = await client.post("/v1/answer", json=body, headers=AUTH)
    assert r.status_code == 200
    return parse_sse(r.text)


def test_deep_llm_model_setting_defaults_to_empty_and_reads_env(monkeypatch):
    monkeypatch.delenv("DEEP_LLM_MODEL", raising=False)
    assert Settings(_env_file=None).deep_llm_model == ""
    monkeypatch.setenv("DEEP_LLM_MODEL", "openai/gpt-4o-mini")
    assert Settings(_env_file=None).deep_llm_model == "openai/gpt-4o-mini"


async def test_deep_without_own_key_uses_deep_model_for_every_call(pool, embedder, seed):
    ws = seed([video("A", ["hoy hablamos de fondos", QUOTE])])
    llm = deep_llm()
    async with client_with(pool, embedder, llm, deep_llm_model=DEEP_MODEL) as client:
        events = await run(client, deep_body(ws))
    assert events[-1][0] == "done"
    assert [m for m, *_ in llm.tool_calls] == [DEEP_MODEL] * 2
    assert [m for m, _ in llm.calls] == [DEEP_MODEL]


async def test_standard_still_uses_llm_model(pool, embedder, seed):
    ws = seed([video("A", ["hoy hablamos de fondos", QUOTE])])
    llm = FakeLLM(PARTS)
    async with client_with(pool, embedder, llm, deep_llm_model=DEEP_MODEL) as client:
        await run(client, body_for(ws))
    assert [m for m, _ in llm.calls] == [STD_MODEL]


async def test_deep_with_own_key_uses_request_model(pool, embedder, seed):
    ws = seed([video("A", ["hoy hablamos de fondos", QUOTE])])
    keyed = deep_llm()
    cfg = Settings(brain_internal_token=TOKEN, llm_model=STD_MODEL, deep_llm_model=DEEP_MODEL)
    app = brain_app.create_app(
        pool=pool, embedder=embedder, llm=FakeLLM([]), settings=cfg, llm_factory=lambda k: keyed
    )
    body = {**deep_body(ws), "model": "anthropic/own", "api_key": "sk-own"}
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://t"
    ) as client:
        await run(client, body)
    assert [m for m, *_ in keyed.tool_calls] == ["anthropic/own"] * 2
    assert [m for m, _ in keyed.calls] == ["anthropic/own"]


async def test_empty_deep_model_keeps_llm_model(pool, embedder, seed):
    ws = seed([video("A", ["hoy hablamos de fondos", QUOTE])])
    llm = deep_llm()
    async with client_with(pool, embedder, llm) as client:
        await run(client, deep_body(ws))
    assert [m for m, *_ in llm.tool_calls] == [STD_MODEL] * 2
    assert [m for m, _ in llm.calls] == [STD_MODEL]


async def test_deep_builds_client_for_deep_model(pool, embedder, seed, monkeypatch):
    ws = seed([video("A", ["hoy hablamos de fondos", QUOTE])])
    built, llm = [], deep_llm()
    monkeypatch.setattr(brain_app, "make_llm_client", lambda s, m=None: built.append(m) or llm)
    cfg = Settings(brain_internal_token=TOKEN, llm_model=STD_MODEL, deep_llm_model=DEEP_MODEL)
    app = brain_app.create_app(pool=pool, embedder=embedder, settings=cfg)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://t"
    ) as client:
        await run(client, deep_body(ws))
    assert built == [DEEP_MODEL]
    assert [m for m, _ in llm.calls] == [DEEP_MODEL]


async def test_cli_deep_model_falls_back_to_standard(pool, embedder, seed, monkeypatch):
    ws = seed([video("A", ["hoy hablamos de fondos", QUOTE])])
    plain = FakeLLM(PARTS)  # no tool calling, like a cli: client
    monkeypatch.setattr(brain_app, "make_llm_client", lambda s, m=None: plain)
    cfg = Settings(brain_internal_token=TOKEN, llm_model=STD_MODEL, deep_llm_model="cli:claude")
    app = brain_app.create_app(pool=pool, embedder=embedder, settings=cfg)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://t"
    ) as client:
        events = await run(client, deep_body(ws))
    kinds = [e for e, _ in events]
    assert "step" not in kinds and "error" not in kinds and kinds[-1] == "done"
    assert [m for m, _ in plain.calls] == ["cli:claude"]
