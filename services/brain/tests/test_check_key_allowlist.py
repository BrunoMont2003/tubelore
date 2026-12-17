"""check-key must pass LiteLLM's own parameter checks for every allowlisted model (L18)."""

import httpx
import pytest
from test_brain_app import AUTH, TOKEN
from tubelore_brain.app import create_app
from tubelore_brain.llm import LiteLLMClient
from tubelore_core.config import Settings

# Keep in sync with apps/gateway/src/byok.ts MODEL_CATALOG.
ALLOWLIST = [
    "groq/qwen/qwen3.8-27b",
    "openai/gpt-6-luna",
    "openai/gpt-6.1-terra",
    "anthropic/claude-haiku-5-5",
    "anthropic/claude-sonnet-5-5",
    "gemini/gemini-3.8-flash",
    "gemini/gemini-3.1-flash-lite",
]


class _Owner:
    async def stream(self, **kw):  # pragma: no cover - never used by check-key
        raise AssertionError("owner client used")
        yield

    async def complete(self, **kw):  # pragma: no cover
        raise AssertionError("owner client used")


@pytest.mark.parametrize("model", ALLOWLIST)
async def test_check_key_reaches_the_provider_for_every_allowlisted_model(model):
    # A closed loopback port: the call can only fail with a connection error once LiteLLM has
    # accepted the request parameters. Rejected params (e.g. temperature=0 on reasoning models)
    # would surface as invalid_model before any request is sent.
    app = create_app(
        pool=object(),
        embedder=object(),
        llm=_Owner(),
        settings=Settings(brain_internal_token=TOKEN),
        llm_factory=lambda key: LiteLLMClient(api_key=key, api_base="http://127.0.0.1:1/v1"),
    )
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c:
        res = await c.post(
            "/v1/check-key", headers=AUTH, json={"model": model, "api_key": "sk-probe-0000"}
        )
    assert res.status_code == 400
    assert res.json()["error"] == "provider_error", res.json()
