import litellm
import pytest
from tubelore_brain.llm import ClaudeCliClient, LiteLLMClient
from tubelore_brain.llm import RateLimited as BrainRateLimited
from tubelore_core.config import Settings
from tubelore_evals.llm import ClientCompleter, RateLimited, call_with_retries, make_completer

MESSAGES = [{"role": "user", "content": "hi"}]


class FakeClient:
    def __init__(self, reply="ok", error=None):
        self.reply, self.error, self.calls = reply, error, []

    async def complete(self, *, model, messages, max_tokens=None):
        self.calls.append((model, messages))
        if self.error:
            raise self.error
        return self.reply


def test_rate_limited_is_the_brain_class():
    assert RateLimited is BrainRateLimited


def test_completer_goes_through_client():
    client = FakeClient("answer")
    out = ClientCompleter(client).complete(model="groq/m", messages=MESSAGES)
    assert out == "answer"
    assert client.calls == [("groq/m", MESSAGES)]


def test_completer_retries_on_rate_limited():
    class Flaky(FakeClient):
        async def complete(self, **kw):
            self.calls.append(kw)
            if len(self.calls) < 3:
                raise RateLimited("429")
            return "finally"

    client = Flaky()
    sleeps: list[float] = []
    out = call_with_retries(
        lambda: ClientCompleter(client).complete(model="m", messages=MESSAGES),
        retries=4,
        base_delay=1.0,
        sleep=sleeps.append,
    )
    assert out == "finally"
    assert sleeps == [1.0, 2.0]


def test_litellm_429_maps_to_rate_limited(monkeypatch):
    async def boom(**kwargs):
        raise litellm.RateLimitError("429", "groq", "m")

    monkeypatch.setattr(litellm, "acompletion", boom)
    with pytest.raises(RateLimited):
        ClientCompleter(LiteLLMClient()).complete(model="groq/m", messages=MESSAGES)


def test_cli_429_maps_to_rate_limited(monkeypatch, tmp_path):
    import json
    import stat
    import sys

    exe = tmp_path / "claude"
    line = json.dumps(
        {"type": "result", "is_error": True, "result": "429", "api_error_status": 429}
    )
    exe.write_text(f"#!{sys.executable}\nimport sys\nsys.stdin.read()\nprint({line!r})\n")
    exe.chmod(exe.stat().st_mode | stat.S_IXUSR)
    monkeypatch.setenv("PATH", str(tmp_path))
    with pytest.raises(RateLimited):
        ClientCompleter(ClaudeCliClient()).complete(model="cli:claude", messages=MESSAGES)


def test_make_completer_dispatches_on_model():
    s = Settings(_env_file=None, llm_model="groq/m")
    assert isinstance(make_completer(s).client, LiteLLMClient)
    assert isinstance(make_completer(s, "cli:claude:sonnet").client, ClaudeCliClient)
    with pytest.raises(ValueError):
        make_completer(s, "bogus")


def test_call_with_retries_honors_provider_retry_after():
    calls, sleeps = [], []

    def fn():
        calls.append(1)
        if len(calls) == 1:
            raise RateLimited("Rate limit reached ... Please try again in 9.968571428s. Need more")
        return "ok"

    assert call_with_retries(fn, retries=3, base_delay=2.0, sleep=sleeps.append) == "ok"
    assert len(sleeps) == 1 and sleeps[0] >= 9.96
