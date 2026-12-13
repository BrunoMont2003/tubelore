"""Security regressions: fail-closed bearer guard, no raw markers, quotes come from captions."""

import httpx
import pytest
from conftest import seg
from test_brain_answer import FakeLLM, collect, text_of
from test_brain_citations import chunk
from tubelore_brain.answer import Marker, MarkerParser
from tubelore_brain.app import create_app
from tubelore_brain.citations import verify
from tubelore_core.config import Settings

BODY = {"workspace_id": "w", "messages": [{"role": "user", "content": "hola"}]}


class ExplodingPool:
    def connection(self):
        raise AssertionError("DB reached without auth")


class ExplodingEmbedder:
    def embed_query(self, *_):
        raise AssertionError("embedder reached without auth")

    embed_documents = embed_query


def make_client(token: str):
    llm = FakeLLM(["x"])
    app = create_app(
        pool=ExplodingPool(),
        embedder=ExplodingEmbedder(),
        llm=llm,
        settings=Settings(brain_internal_token=token),
    )
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t"), llm


@pytest.mark.parametrize("token", ["", "change-me"])
@pytest.mark.parametrize("auth", ["Bearer", "Bearer ", "Bearer change-me", "Bearer x"])
async def test_unconfigured_token_fails_closed_with_503(token, auth):
    client, llm = make_client(token)
    async with client:
        r = await client.post("/v1/answer", json=BODY, headers={"Authorization": auth})
    assert r.status_code == 503
    assert r.json() == {"detail": "Brain token not configured"}
    assert llm.calls == []


async def test_unconfigured_token_503_even_without_header_or_valid_json():
    client, _ = make_client("")
    async with client:
        r = await client.post("/v1/answer", content=b"{not json")
    assert r.status_code == 503


@pytest.mark.parametrize("auth", ["Bearer", "Bearer ", "Basic abc", "Bearer wrong"])
async def test_configured_token_rejects_empty_or_wrong_with_401(auth):
    client, llm = make_client("s3cret-test-token")
    async with client:
        r = await client.post("/v1/answer", json=BODY, headers={"Authorization": auth})
    assert r.status_code == 401
    assert llm.calls == []


@pytest.mark.parametrize("headers", [{}, {"Authorization": "Bearer wrong"}])
async def test_malformed_json_without_auth_is_401_not_422(headers):
    client, llm = make_client("s3cret-test-token")
    async with client:
        r = await client.post(
            "/v1/answer",
            content=b"{not json",
            headers={"content-type": "application/json", **headers},
        )
    assert r.status_code == 401
    assert llm.calls == []


async def test_healthz_open_when_token_unconfigured():
    client, _ = make_client("")
    async with client:
        r = await client.get("/healthz")
    assert r.status_code == 200


def test_parser_unclosed_marker_at_end_is_discarded_not_emitted():
    p = MarkerParser()
    out = p.feed('x [[1: "abc')
    out += p.flush()
    assert out == ["x ", Marker(None, '[[1: "abc')]


def test_parser_overlength_unclosed_marker_is_discarded_not_emitted():
    p = MarkerParser(max_len=20)
    out = p.feed("see [[ this never closes and keeps going") + p.flush()
    assert out == ["see ", Marker(None, "[[ this never closes and keeps going")]


async def test_stream_unclosed_marker_at_end_never_leaks_and_counts_dropped():
    events = await collect(['Hola [[1: "porque es la estrategia'])
    assert "[[" not in text_of(events)
    assert text_of(events) == "Hola "
    assert events[-1][1]["dropped_citations"] == 1


async def test_stream_overlength_unclosed_marker_never_leaks_and_counts_dropped():
    events = await collect(['Hola [[1: "' + "a " * 400])
    assert all("[[" not in d["text"] for e, d in events if e == "token")
    assert text_of(events) == "Hola "
    assert events[-1][1]["dropped_citations"] == 1


def test_padded_quote_never_shows_words_absent_from_captions():
    c = verify("porque es la estrategia más sencilla y rentable", chunk())
    assert c is None or "rentable" not in c.quote


def test_quote_with_too_many_extra_words_is_rejected():
    segments = [seg(0.0, "uno dos tres cuatro cinco")]
    assert verify("uno dos tres cuatro cinco seis siete", chunk(segments)) is None


def test_verified_quote_is_caption_window_text_not_model_wording():
    c = verify("porque es la estrategia mas sensilla", chunk())
    assert c is not None
    assert c.quote == "porque es la estrategia más sencilla"


def test_verified_quote_spanning_segments_is_joined_caption_text():
    c = verify("la estrategia más sencilla y la que mejores resultados", chunk())
    assert c is not None
    assert c.quote == (
        "porque es la estrategia más sencilla y la que mejores resultados da a largo plazo"
    )
