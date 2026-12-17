"""BYOK: per-request api_key, `cli:` rejection, /v1/check-key and key redaction."""

import logging
from contextlib import contextmanager

import httpx
import litellm
import pytest
from test_brain_app import AUTH, TOKEN, body_for, parse_sse
from test_brain_citations import chunk
from tubelore_brain import app as app_module
from tubelore_brain.app import create_app
from tubelore_brain.llm import LLMDelta
from tubelore_core.config import Settings
from tubelore_core.embeddings import FakeEmbedder

USER_KEY = "sk-user-KEY-1234567890"
OWNER_KEY = "sk-owner-KEY-0987654321"


class KeyedLLM:
    """Records the key it was built with; the owner client is built with OWNER_KEY."""

    def __init__(self, api_key, parts=("ok",), error=None):
        self.api_key, self.parts, self.error = api_key, parts, error
        self.calls: list[dict] = []

    async def stream(self, *, model, messages, max_tokens=None, temperature=None):
        self.calls.append({"model": model, "max_tokens": max_tokens})
        for p in self.parts:
            yield LLMDelta(text=p)
        if self.error:
            raise self.error

    async def complete(self, *, model, messages, max_tokens=None):
        self.calls.append({"model": model, "max_tokens": max_tokens})
        if self.error:
            raise self.error
        return "".join(self.parts)


class Factory:
    def __init__(self, **kw):
        self.kw, self.built = kw, []

    def __call__(self, api_key):
        client = KeyedLLM(api_key, **self.kw)
        self.built.append(client)
        return client


def make(pool, embedder, factory, owner=None):
    settings = Settings(brain_internal_token=TOKEN, llm_api_key=OWNER_KEY)
    app = create_app(
        pool=pool,
        embedder=embedder,
        llm=owner or KeyedLLM(OWNER_KEY),
        settings=settings,
        llm_factory=factory,
    )
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t")


class FakePool:
    @contextmanager
    def connection(self):
        yield None


@pytest.fixture
def pool(monkeypatch):
    """No database: retrieval is stubbed to one chunk (parallel suites share the test DB)."""
    monkeypatch.setattr(app_module, "hybrid_search", lambda *a, **k: [chunk()])
    return FakePool()


@pytest.fixture
def embedder():
    return FakeEmbedder()


@pytest.fixture
def seeded():
    return "ws"


# --- /v1/answer ---------------------------------------------------------------------------------


async def test_answer_with_api_key_uses_that_key_never_the_owner_key(pool, embedder, seeded):
    factory, owner = Factory(), KeyedLLM(OWNER_KEY)
    body = {**body_for(seeded), "model": "openai/gpt-6-luna", "api_key": f"  {USER_KEY} "}
    async with make(pool, embedder, factory, owner) as client:
        r = await client.post("/v1/answer", json=body, headers=AUTH)
    assert r.status_code == 200
    assert [e for e, _ in parse_sse(r.text)][-1] == "done"
    assert [c.api_key for c in factory.built] == [USER_KEY]
    assert factory.built[0].calls[0]["model"] == "openai/gpt-6-luna"
    assert owner.calls == []
    assert USER_KEY not in r.text and OWNER_KEY not in r.text


async def test_answer_without_api_key_uses_the_owner_client(pool, embedder, seeded):
    factory, owner = Factory(), KeyedLLM(OWNER_KEY)
    async with make(pool, embedder, factory, owner) as client:
        r = await client.post("/v1/answer", json=body_for(seeded), headers=AUTH)
    assert r.status_code == 200
    assert factory.built == []
    assert len(owner.calls) == 1


@pytest.mark.parametrize(
    "extra",
    [
        {"api_key": USER_KEY},  # model required
        {"api_key": USER_KEY, "model": "  "},
        {"api_key": "", "model": "openai/gpt-6-luna"},
        {"api_key": "   ", "model": "openai/gpt-6-luna"},
    ],
)
async def test_answer_api_key_validation_422_without_calls(pool, embedder, extra):
    factory, owner = Factory(), KeyedLLM(OWNER_KEY)
    async with make(pool, embedder, factory, owner) as client:
        r = await client.post("/v1/answer", json={**body_for("ws"), **extra}, headers=AUTH)
    assert r.status_code == 422
    assert factory.built == [] and owner.calls == []
    assert USER_KEY not in r.text


@pytest.mark.parametrize("extra", [{"model": "cli:claude"}, {"model": "cli:claude:opus"}])
@pytest.mark.parametrize("with_key", [False, True])
async def test_answer_rejects_cli_models(pool, embedder, extra, with_key):
    factory, owner = Factory(), KeyedLLM(OWNER_KEY)
    body = {**body_for("ws"), **extra, **({"api_key": USER_KEY} if with_key else {})}
    async with make(pool, embedder, factory, owner) as client:
        r = await client.post("/v1/answer", json=body, headers=AUTH)
    assert r.status_code == 422
    assert isinstance(r.json()["detail"], str)
    assert factory.built == [] and owner.calls == []
    assert USER_KEY not in r.text


async def test_answer_error_path_redacts_the_key(pool, embedder, seeded, caplog):
    err = RuntimeError(f"401 bad credentials for key {USER_KEY} at provider")
    factory = Factory(error=err)
    body = {**body_for(seeded), "model": "openai/gpt-6-luna", "api_key": USER_KEY}
    caplog.set_level(logging.DEBUG)
    async with make(pool, embedder, factory) as client:
        r = await client.post("/v1/answer", json=body, headers=AUTH)
    events = parse_sse(r.text)
    assert events[-1] == ("error", {"message": "Answer generation failed."})
    assert USER_KEY not in r.text
    assert USER_KEY not in caplog.text
    assert "***" in caplog.text


# --- /v1/check-key ------------------------------------------------------------------------------

CK = {"model": "openai/gpt-6-luna", "api_key": USER_KEY}


def lite(cls, msg="boom"):
    return cls(message=msg, llm_provider="openai", model="m")


async def test_check_key_requires_bearer(pool, embedder):
    factory = Factory()
    async with make(pool, embedder, factory) as client:
        r = await client.post("/v1/check-key", json=CK)
    assert r.status_code == 401
    assert factory.built == []


async def test_check_key_ok_makes_one_minimal_completion(pool, embedder):
    factory, owner = Factory(), KeyedLLM(OWNER_KEY)
    async with make(pool, embedder, factory, owner) as client:
        r = await client.post(
            "/v1/check-key", json={**CK, "api_key": f" {USER_KEY} "}, headers=AUTH
        )
    assert r.status_code == 200
    assert r.json() == {"ok": True}
    assert [c.api_key for c in factory.built] == [USER_KEY]
    [call] = factory.built[0].calls
    assert call["model"] == "openai/gpt-6-luna"
    assert call["max_tokens"] is not None and call["max_tokens"] <= 5
    assert owner.calls == []


@pytest.mark.parametrize(
    ("error", "code"),
    [
        (lite(litellm.AuthenticationError), "invalid_key"),
        (lite(litellm.NotFoundError), "invalid_model"),
        (lite(litellm.BadRequestError), "invalid_model"),
        (lite(litellm.RateLimitError), "provider_error"),
        (lite(litellm.Timeout), "provider_error"),
        (lite(litellm.APIConnectionError), "provider_error"),
        (RuntimeError("weird"), "provider_error"),
    ],
)
async def test_check_key_error_mapping(pool, embedder, error, code):
    async with make(pool, embedder, Factory(error=error)) as client:
        r = await client.post("/v1/check-key", json=CK, headers=AUTH)
    assert r.status_code == 400
    body = r.json()
    assert body["error"] == code
    assert isinstance(body["message"], str) and body["message"]
    assert set(body) == {"error", "message"}


@pytest.mark.parametrize(
    "body",
    [
        {},
        {"model": "openai/gpt-6-luna"},
        {"api_key": USER_KEY},
        {"model": " ", "api_key": USER_KEY},
        {"model": "openai/gpt-6-luna", "api_key": "  "},
        {"model": "cli:claude", "api_key": USER_KEY},
    ],
)
async def test_check_key_validation_422_without_calls(pool, embedder, body):
    factory = Factory()
    async with make(pool, embedder, factory) as client:
        r = await client.post("/v1/check-key", json=body, headers=AUTH)
    assert r.status_code == 422
    assert factory.built == []
    assert USER_KEY not in r.text


async def test_check_key_redacts_the_key_from_response_and_logs(pool, embedder, caplog):
    leaks = [
        lite(litellm.AuthenticationError, f"Incorrect API key provided: {USER_KEY}."),
        lite(litellm.NotFoundError, f"model not found for {USER_KEY}"),
        RuntimeError(f"unexpected {USER_KEY}"),
    ]
    caplog.set_level(logging.DEBUG)
    for err in leaks:
        async with make(pool, embedder, Factory(error=err)) as client:
            r = await client.post("/v1/check-key", json=CK, headers=AUTH)
        assert r.status_code == 400
        assert USER_KEY not in r.text
    assert USER_KEY not in caplog.text
