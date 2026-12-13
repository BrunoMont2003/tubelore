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


def make_client(token: str, **transport_kwargs):
    llm = FakeLLM(["x"])
    app = create_app(
        pool=ExplodingPool(),
        embedder=ExplodingEmbedder(),
        llm=llm,
        settings=Settings(brain_internal_token=token),
    )
    transport = httpx.ASGITransport(app=app, **transport_kwargs)
    return httpx.AsyncClient(transport=transport, base_url="http://t"), llm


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


async def test_guard_holds_under_asgi_root_path():
    client, llm = make_client("s3cret-test-token", root_path="/brain")
    async with client:
        r = await client.post("/brain/v1/answer", json=BODY)
        ok = await client.get("/brain/healthz")
    assert r.status_code == 401
    assert ok.status_code == 200
    assert llm.calls == []


@pytest.mark.parametrize("method", ["HEAD", "OPTIONS", "GET", "POST"])
@pytest.mark.parametrize(
    "path", ["/v1/answer", "/v1/answer/", "/v1//answer", "//v1/answer", "/anything", "/docs"]
)
async def test_every_path_but_healthz_requires_auth(method, path):
    client, llm = make_client("s3cret-test-token")
    async with client:
        r = await client.request(method, path)
    assert r.status_code == 401
    assert llm.calls == []


@pytest.mark.parametrize("path", ["/docs", "/redoc", "/openapi.json"])
async def test_docs_and_schema_are_not_served(path):
    client, _ = make_client("s3cret-test-token")
    async with client:
        r = await client.get(path, headers={"Authorization": "Bearer s3cret-test-token"})
    assert r.status_code == 404


async def test_two_authorization_headers_are_rejected():
    client, llm = make_client("s3cret-test-token")
    async with client:
        r = await client.post(
            "/v1/answer",
            json=BODY,
            headers=[
                ("Authorization", "Bearer wrong"),
                ("Authorization", "Bearer s3cret-test-token"),
            ],
        )
    assert r.status_code == 401
    assert llm.calls == []


@pytest.mark.parametrize("token", [" ", "  \t ", " change-me ", "\n"])
async def test_whitespace_or_padded_placeholder_token_is_unconfigured(token):
    client, llm = make_client(token)
    async with client:
        r = await client.post(
            "/v1/answer", json=BODY, headers={"Authorization": f"Bearer {token.strip()}"}
        )
    assert r.status_code == 503
    assert llm.calls == []


async def test_stream_overlength_marker_split_across_deltas_never_leaks_tail():
    events = await collect(['Hola [[1: "' + "a " * 310, 'tail words"]] after'])
    out = text_of(events)
    assert "tail" not in out and "]]" not in out and "[[" not in out
    assert out == "Hola  after"
    assert events[-1][1]["dropped_citations"] == 1


async def test_stream_skip_state_handles_closing_split_between_deltas():
    events = await collect(['Hola [[1: "' + "a " * 310, "tail]", "] after"])
    assert text_of(events) == "Hola  after"
    assert events[-1][1]["dropped_citations"] == 1


async def test_stream_lone_trailing_bracket_is_text_not_dropped_marker():
    events = await collect(["Ver lista ["])
    assert text_of(events) == "Ver lista ["
    assert events[-1][1]["dropped_citations"] == 0


def test_fabricated_padding_is_rejected_through_larger_window():
    segments = [seg(0.0, "uno dos tres"), seg(3.0, "cuatro cinco"), seg(6.0, "seis siete ocho")]
    assert verify("uno dos tres cuatro cinco zzz yyy", chunk(segments)) is None


def test_padded_prefix_cannot_shift_timestamp_earlier():
    c = verify("claramente sí porque es la estrategia más sencilla", chunk())
    assert c is None or c.start_s == 14


def test_single_unmatched_word_in_long_quote_is_tolerated():
    c = verify("la estrategia más sencilla y la que mejores resultados da a largo zzz", chunk())
    assert c is None or c.start_s == 14
