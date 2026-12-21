import json
import logging

import httpx
import pytest
from conftest import seg, uid
from test_brain_answer import FakeLLM
from tubelore_brain.answer import LLMDelta
from tubelore_brain.app import create_app
from tubelore_core.config import Settings
from tubelore_core.db import make_pool

TOKEN = "s3cret-test-token"
AUTH = {"Authorization": f"Bearer {TOKEN}"}
QUOTE = "porque es la estrategia más sencilla"


@pytest.fixture
def pool(db_url):
    p = make_pool(db_url, min_size=1, max_size=2)
    yield p
    p.close()


def make_client(pool, embedder, llm):
    settings = Settings(brain_internal_token=TOKEN)
    app = create_app(pool=pool, embedder=embedder, llm=llm, settings=settings)
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t")


def parse_sse(body: str) -> list[tuple[str, dict]]:
    events = []
    for block in body.replace("\r\n", "\n").strip().split("\n\n"):
        fields = dict(line.split(": ", 1) for line in block.split("\n") if ": " in line)
        if "event" in fields:
            events.append((fields["event"], json.loads(fields["data"])))
    return events


def body_for(ws, text="¿Por qué indexada?"):
    return {"workspace_id": ws, "messages": [{"role": "user", "content": text}]}


@pytest.fixture
def seeded(seed):
    vid = uid()
    ws = seed(
        [
            {
                "youtube_id": vid,
                "title": "Indexada",
                "language": "es",
                "chunks": [[seg(10.0, "hoy hablamos de fondos"), seg(14.7, QUOTE)]],
            }
        ]
    )
    return ws, vid


BAD_HEADERS = [{}, {"Authorization": "Bearer nope"}, {"Authorization": TOKEN}]


@pytest.mark.parametrize("headers", BAD_HEADERS)
async def test_unauthorized_makes_no_llm_call(pool, embedder, seeded, headers):
    llm = FakeLLM(["x"])
    async with make_client(pool, embedder, llm) as client:
        r = await client.post("/v1/answer", json=body_for(seeded[0]), headers=headers)
    assert r.status_code == 401
    assert llm.calls == []


async def test_full_event_sequence(pool, embedder, seeded):
    ws, vid = seeded
    llm = FakeLLM(["Porque es simple ", f'[[1: "{QUOTE}"]]', ' y [[1: "inventado total"]]ya.'])
    async with make_client(pool, embedder, llm) as client:
        r = await client.post("/v1/answer", json=body_for(ws), headers=AUTH)
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("text/event-stream")
    events = parse_sse(r.text)
    # trailing spaces are held back until the next piece, so "simple " splits into two tokens
    assert [e for e, _ in events] == [
        "token",
        "citation",
        "token",
        "token",
        "token",
        "token",
        "done",
    ]
    assert "".join(d["text"] for e, d in events if e == "token") == "Porque es simple [1] y ya."
    citation = events[1][1]
    assert citation == {
        "n": 1,
        "video_youtube_id": vid,
        "title": "Indexada",
        "quote": QUOTE,
        "start_s": 14,
        "url": f"https://www.youtube.com/watch?v={vid}&t=14s",
        "channel": None,
        "published_at": None,
    }
    assert events[-1][1] == {"dropped_citations": 1, "retrieved": 1, "usage": None}
    model, messages = llm.calls[0]
    assert model == Settings().llm_model
    assert QUOTE in messages[0]["content"]
    assert messages[-1] == {"role": "user", "content": "¿Por qué indexada?"}


async def test_history_included_and_model_override(pool, embedder, seeded):
    llm = FakeLLM([LLMDelta(text="ok")])
    body = {
        "workspace_id": seeded[0],
        "model": "custom/model",
        "messages": [
            {"role": "user", "content": "hola"},
            {"role": "assistant", "content": "qué tal"},
            {"role": "user", "content": "indexada?"},
        ],
    }
    async with make_client(pool, embedder, llm) as client:
        r = await client.post("/v1/answer", json=body, headers=AUTH)
    assert r.status_code == 200
    model, messages = llm.calls[0]
    assert model == "custom/model"
    assert [m["content"] for m in messages[1:]] == ["hola", "qué tal", "indexada?"]


async def test_empty_workspace_answers_without_llm(pool, embedder, seed):
    llm = FakeLLM(["x"])
    async with make_client(pool, embedder, llm) as client:
        r = await client.post(
            "/v1/answer", json=body_for(seed([]), "why is it indexed?"), headers=AUTH
        )
    events = parse_sse(r.text)
    assert [e for e, _ in events] == ["token", "done"]
    assert "no information" in events[0][1]["text"]
    assert events[1][1] == {"dropped_citations": 0, "retrieved": 0, "usage": None}
    assert llm.calls == []


async def test_llm_exception_becomes_error_event(pool, embedder, seeded):
    llm = FakeLLM(["partial "], error=RuntimeError("secret internal detail"))
    async with make_client(pool, embedder, llm) as client:
        r = await client.post("/v1/answer", json=body_for(seeded[0]), headers=AUTH)
    events = parse_sse(r.text)
    assert events[-1][0] == "error"
    assert events[-1][1] == {"message": "Answer generation failed."}
    assert "secret" not in r.text and "Traceback" not in r.text
    assert "done" not in [e for e, _ in events]


async def test_healthz_still_open(pool, embedder):
    async with make_client(pool, embedder, FakeLLM([])) as client:
        r = await client.get("/healthz")
    assert r.json() == {"status": "ok"}


async def test_answer_caps_output_tokens_from_settings(pool, embedder, seeded):
    ws, _ = seeded
    llm = FakeLLM(["ok"])
    settings = Settings(brain_internal_token=TOKEN, llm_max_tokens=321)
    app = create_app(pool=pool, embedder=embedder, llm=llm, settings=settings)
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://t") as client:
        r = await client.post("/v1/answer", json=body_for(ws), headers=AUTH)
    assert r.status_code == 200
    assert [e for e, _ in parse_sse(r.text)][-1] == "done"
    assert llm.max_tokens == [321]


async def test_dropped_citations_are_logged(pool, embedder, seeded, caplog):
    ws, _ = seeded
    llm = FakeLLM(
        ["Porque es simple ", f'[[1: "{QUOTE}"]]', ' y [[1: "inventado total sin fuente"]] [[7]].']
    )
    with caplog.at_level(logging.INFO, logger="tubelore_brain"):
        async with make_client(pool, embedder, llm) as client:
            r = await client.post("/v1/answer", json=body_for(ws), headers=AUTH)
    assert r.status_code == 200
    lines = [rec.getMessage() for rec in caplog.records if "citation dropped" in rec.getMessage()]
    assert lines == [
        "citation dropped n=1 bare=False chunks=1 quote='inventado total sin fuente'",
        "citation dropped n=7 bare=True chunks=1 quote=''",
    ]
