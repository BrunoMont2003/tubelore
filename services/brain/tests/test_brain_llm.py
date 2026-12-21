import asyncio
import json
import os
import stat
import sys
import textwrap
import time
from types import SimpleNamespace

import pytest
from tubelore_brain import llm
from tubelore_brain.llm import (
    ClaudeCliClient,
    LiteLLMClient,
    LLMConfigError,
    LLMError,
    RateLimited,
    make_llm_client,
)
from tubelore_core.config import Settings

MESSAGES = [
    {"role": "system", "content": "SYSTEM RULES"},
    {"role": "user", "content": "What is in the transcript? $(touch pwned) `id`"},
]


def settings(**kw) -> Settings:
    return Settings(_env_file=None, **kw)


# --- factory -------------------------------------------------------------------------------


@pytest.mark.parametrize(
    "model",
    ["groq/llama-3.3-70b-versatile", "openrouter/x/y", "gemini/g", "openai/o", "anthropic/a"],
)
def test_factory_litellm_ids(model):
    assert isinstance(make_llm_client(settings(llm_model=model)), LiteLLMClient)
    assert isinstance(make_llm_client(settings(), model=model), LiteLLMClient)


def test_factory_ollama_id():
    assert isinstance(make_llm_client(settings(llm_model="ollama/llama3")), LiteLLMClient)


def test_factory_cli_claude():
    client = make_llm_client(settings(llm_model="cli:claude"))
    assert isinstance(client, ClaudeCliClient)
    assert client.model == "haiku"


def test_factory_cli_claude_model():
    client = make_llm_client(settings(llm_model="cli:claude:sonnet"))
    assert isinstance(client, ClaudeCliClient)
    assert client.model == "sonnet"


@pytest.mark.parametrize("model", ["cli:codex", "cli:gemini"])
def test_factory_unimplemented_harness(model):
    with pytest.raises(LLMConfigError, match="not implemented"):
        make_llm_client(settings(llm_model=model))


@pytest.mark.parametrize("model", ["nonsense", "cli:nope", "mystery/model", ""])
def test_factory_unknown_prefix(model):
    with pytest.raises(LLMConfigError):
        make_llm_client(settings(llm_model=model))


def test_factory_passes_key_and_base():
    client = make_llm_client(settings(llm_api_key="k-123", llm_api_base="http://x"))
    assert client.api_key == "k-123"
    assert client.api_base == "http://x"


# --- LiteLLM client ------------------------------------------------------------------------


def _part(text=None, usage=None):
    delta = SimpleNamespace(content=text)
    return SimpleNamespace(choices=[SimpleNamespace(delta=delta)], usage=usage)


def _fake_acompletion(parts, calls, error=None):
    async def acompletion(**kwargs):
        calls.append(kwargs)
        if error:
            raise error

        async def gen():
            for p in parts:
                yield p

        return gen()

    return acompletion


async def test_litellm_api_key_only_when_set(monkeypatch):
    import litellm

    calls = []
    monkeypatch.setattr(litellm, "acompletion", _fake_acompletion([_part("hi")], calls))

    out = [d async for d in LiteLLMClient().stream(model="groq/m", messages=MESSAGES)]
    assert [d.text for d in out] == ["hi"]
    assert "api_key" not in calls[0] and "api_base" not in calls[0]

    client = LiteLLMClient(api_key="sekret", api_base="http://base")
    [d async for d in client.stream(model="groq/m", messages=MESSAGES)]
    assert calls[1]["api_key"] == "sekret"
    assert calls[1]["api_base"] == "http://base"
    assert calls[1]["stream"] is True


async def test_litellm_empty_key_not_passed(monkeypatch):
    import litellm

    calls = []
    monkeypatch.setattr(litellm, "acompletion", _fake_acompletion([_part("a")], calls))
    client = make_llm_client(settings(llm_model="groq/m"))
    assert await client.complete(model="groq/m", messages=MESSAGES) == "a"
    assert "api_key" not in calls[0]


async def test_litellm_max_tokens_and_complete(monkeypatch):
    import litellm

    calls = []
    monkeypatch.setattr(litellm, "acompletion", _fake_acompletion([_part("a"), _part("b")], calls))
    text = await LiteLLMClient().complete(model="groq/m", messages=MESSAGES, max_tokens=50)
    assert text == "ab"
    assert calls[0]["max_tokens"] == 50


async def test_litellm_rate_limit_mapped(monkeypatch):
    import litellm

    err = litellm.RateLimitError("429 slow down", "groq", "m")
    monkeypatch.setattr(litellm, "acompletion", _fake_acompletion([], [], error=err))
    with pytest.raises(RateLimited):
        await LiteLLMClient().complete(model="groq/m", messages=MESSAGES)


# --- Claude CLI adapter (fake executable) ---------------------------------------------------


def delta_line(text):
    return json.dumps(
        {
            "type": "stream_event",
            "event": {
                "type": "content_block_delta",
                "index": 0,
                "delta": {"type": "text_delta", "text": text},
            },
        }
    )


def result_line(**kw):
    base = {"type": "result", "subtype": "success", "is_error": False, "result": "ok"}
    return json.dumps({**base, **kw})


@pytest.fixture
def fake_claude(tmp_path, monkeypatch):
    """Installs a fake `claude` on a temp PATH; returns configure(...) -> record path."""
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    record = tmp_path / "record.json"

    def configure(lines=(), exit_code=0, sleep=0.0, stderr=""):
        script = textwrap.dedent(
            f"""\
            #!{sys.executable}
            import json, os, sys, time
            stdin = sys.stdin.read()
            with open({str(record)!r}, "w") as f:
                json.dump({{"argv": sys.argv[1:], "env": dict(os.environ), "cwd": os.getcwd(),
                           "cwd_entries": os.listdir("."), "stdin": stdin,
                           "pid": os.getpid()}}, f)
            sys.stderr.write({stderr!r})
            for line in {list(lines)!r}:
                print(line, flush=True)
            time.sleep({sleep!r})
            sys.exit({exit_code!r})
            """
        )
        exe = bin_dir / "claude"
        exe.write_text(script)
        exe.chmod(exe.stat().st_mode | stat.S_IXUSR)
        return record

    monkeypatch.setenv("PATH", f"{bin_dir}{os.pathsep}{os.environ['PATH']}")
    monkeypatch.setenv("DATABASE_URL", "postgresql://secret-db")
    monkeypatch.setenv("BRAIN_INTERNAL_TOKEN", "secret-token")
    monkeypatch.setenv("GROQ_API_KEY", "secret-groq")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "secret-anthropic")
    monkeypatch.setenv("LLM_API_KEY", "secret-generic")
    return configure


async def collect(client, **kw):
    return [d async for d in client.stream(model="cli:claude", messages=MESSAGES, **kw)]


async def test_claude_streams_deltas_in_order(fake_claude):
    record = fake_claude(
        [
            json.dumps({"type": "system", "subtype": "init"}),
            delta_line("Hel"),
            delta_line("lo "),
            json.dumps({"type": "stream_event", "event": {"type": "message_start"}}),
            delta_line("world"),
            result_line(usage={"input_tokens": 3, "output_tokens": 2}),
        ]
    )
    out = await collect(ClaudeCliClient())
    assert [d.text for d in out if d.text] == ["Hel", "lo ", "world"]
    assert out[-1].usage == {"prompt_tokens": 3, "completion_tokens": 2}
    assert json.loads(record.read_text())["stdin"]


async def test_claude_argv_locks_down_tools(fake_claude):
    record = fake_claude([delta_line("x"), result_line()])
    await collect(ClaudeCliClient(model="sonnet"))
    argv = json.loads(record.read_text())["argv"]

    assert argv[0] == "-p"
    assert argv[argv.index("--output-format") + 1] == "stream-json"
    assert "--verbose" in argv and "--include-partial-messages" in argv
    assert argv[argv.index("--tools") + 1] == ""
    assert "--strict-mcp-config" in argv
    assert json.loads(argv[argv.index("--mcp-config") + 1]) == {"mcpServers": {}}
    assert "--no-session-persistence" in argv
    assert "--disable-slash-commands" in argv
    assert argv[argv.index("--permission-mode") + 1] == "dontAsk"
    assert argv[argv.index("--permission-prompts") + 1] == "none"
    assert argv[argv.index("--setting-sources") + 1] == ""
    denied = argv[argv.index("--disallowedTools") + 1].split(",")
    assert {"Bash", "Read", "Write", "Edit", "WebFetch", "WebSearch", "Glob", "Grep"} <= set(denied)
    assert argv[argv.index("--model") + 1] == "sonnet"
    assert argv[argv.index("--system-prompt") + 1] == "SYSTEM RULES"
    # the prompt never travels in argv
    assert not any("transcript" in a or "pwned" in a for a in argv)


async def test_claude_defaults_to_haiku(fake_claude):
    # Cheapest Claude model by default: this provider spends the user's own subscription.
    record = fake_claude([result_line()])
    await collect(ClaudeCliClient())
    argv = json.loads(record.read_text())["argv"]
    assert argv[argv.index("--model") + 1] == "haiku"


async def test_claude_constructor_model_overrides_default(fake_claude):
    record = fake_claude([result_line()])
    await collect(ClaudeCliClient("sonnet"))
    argv = json.loads(record.read_text())["argv"]
    assert argv[argv.index("--model") + 1] == "sonnet"


async def test_claude_model_from_request_id(fake_claude):
    record = fake_claude([result_line()])
    [d async for d in ClaudeCliClient().stream(model="cli:claude:opus", messages=MESSAGES)]
    argv = json.loads(record.read_text())["argv"]
    assert argv[argv.index("--model") + 1] == "opus"


async def test_claude_prompt_on_stdin_cwd_empty_env_minimal(fake_claude, monkeypatch):
    record = fake_claude([delta_line("x"), result_line()])
    await collect(ClaudeCliClient())
    data = json.loads(record.read_text())
    assert "$(touch pwned) `id`" in data["stdin"]
    assert "SYSTEM RULES" not in data["stdin"]
    assert data["cwd_entries"] == []
    assert not os.path.exists(data["cwd"])  # temp dir removed afterwards
    assert data["cwd"] != os.getcwd()
    names = set(data["env"])
    assert {"PATH", "HOME"} <= names
    for secret in ("DATABASE_URL", "BRAIN_INTERNAL_TOKEN", "GROQ_API_KEY", "ANTHROPIC_API_KEY"):
        assert secret not in names
    assert "LLM_API_KEY" not in names
    assert not any(n.endswith("_API_KEY") for n in names)
    assert not any(v.startswith("secret-") for v in data["env"].values())


async def test_claude_history_is_serialized(fake_claude):
    record = fake_claude([result_line()])
    messages = [
        {"role": "system", "content": "S"},
        {"role": "user", "content": "first q"},
        {"role": "assistant", "content": "first a"},
        {"role": "user", "content": "second q"},
    ]
    [d async for d in ClaudeCliClient().stream(model="cli:claude", messages=messages)]
    stdin = json.loads(record.read_text())["stdin"]
    assert stdin.index("first q") < stdin.index("first a") < stdin.index("second q")


async def test_claude_malformed_and_partial_lines_skipped(fake_claude):
    fake_claude(
        [
            "not json at all",
            '{"type": "stream_event", "event": {"type": "content_block_',
            "",
            json.dumps([1, 2]),
            json.dumps({"type": "stream_event", "event": "weird"}),
            delta_line("ok"),
            result_line(),
        ]
    )
    out = await collect(ClaudeCliClient())
    assert "".join(d.text for d in out) == "ok"


async def test_claude_falls_back_to_assistant_message(fake_claude):
    fake_claude(
        [
            json.dumps(
                {"type": "assistant", "message": {"content": [{"type": "text", "text": "whole"}]}}
            ),
            result_line(),
        ]
    )
    assert await ClaudeCliClient().complete(model="cli:claude", messages=MESSAGES) == "whole"


async def test_claude_no_duplicate_when_streamed_and_assistant(fake_claude):
    fake_claude(
        [
            delta_line("once"),
            json.dumps(
                {"type": "assistant", "message": {"content": [{"type": "text", "text": "once"}]}}
            ),
            result_line(),
        ]
    )
    assert await ClaudeCliClient().complete(model="cli:claude", messages=MESSAGES) == "once"


async def test_claude_nonzero_exit_is_error(fake_claude):
    fake_claude([delta_line("x")], exit_code=3, stderr="boom happened")
    with pytest.raises(LLMError) as exc:
        await collect(ClaudeCliClient())
    assert "3" in str(exc.value)
    assert "pwned" not in str(exc.value)
    assert not isinstance(exc.value, RateLimited)


async def test_claude_result_error_is_error(fake_claude):
    fake_claude([result_line(is_error=True, result="Invalid API key · Please run /login")])
    with pytest.raises(LLMError, match="not logged in"):
        await collect(ClaudeCliClient())


async def test_claude_rate_limit_mapped(fake_claude):
    fake_claude(
        [result_line(is_error=True, result="API Error: 429 rate_limit_error", api_error_status=429)]
    )
    with pytest.raises(RateLimited):
        await collect(ClaudeCliClient())


async def test_claude_missing_executable(monkeypatch, tmp_path):
    monkeypatch.setenv("PATH", str(tmp_path))
    with pytest.raises(LLMError, match="not found"):
        await collect(ClaudeCliClient())


async def test_claude_timeout_kills_process(fake_claude):
    record = fake_claude([delta_line("x")], sleep=30)
    start = time.monotonic()
    with pytest.raises(LLMError, match="timed out"):
        await collect(ClaudeCliClient(timeout_s=1.5))
    assert time.monotonic() - start < 10
    pid = json.loads(record.read_text())["pid"]
    await asyncio.sleep(0.2)
    with pytest.raises(ProcessLookupError):
        os.kill(pid, 0)


async def test_claude_cancel_kills_process(fake_claude):
    record = fake_claude([delta_line("x")], sleep=30)
    started = asyncio.Event()

    async def run():
        async for _ in ClaudeCliClient().stream(model="cli:claude", messages=MESSAGES):
            started.set()

    task = asyncio.create_task(run())
    await asyncio.wait_for(started.wait(), 10)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    pid = json.loads(record.read_text())["pid"]
    await asyncio.sleep(0.2)
    with pytest.raises(ProcessLookupError):
        os.kill(pid, 0)


def test_module_exposes_names():
    assert llm.LLMDelta and llm.LLMClient


def _install_cli(monkeypatch, tmp_path, body: str) -> None:
    bin_dir = tmp_path / "lingerbin"
    bin_dir.mkdir()
    exe = bin_dir / "claude"
    exe.write_text(f"#!{sys.executable}\n" + textwrap.dedent(body))
    exe.chmod(exe.stat().st_mode | stat.S_IXUSR)
    monkeypatch.setenv("PATH", f"{bin_dir}{os.pathsep}{os.environ['PATH']}")


async def test_claude_kills_lingering_descendants(monkeypatch, tmp_path):
    pidfile = tmp_path / "child.pid"
    _install_cli(
        monkeypatch,
        tmp_path,
        f"""\
        import subprocess, sys
        sys.stdin.read()
        # A descendant that inherits stdout keeps the pipe open after the CLI exits.
        child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(1000)"])
        open({str(pidfile)!r}, "w").write(str(child.pid))
        sys.exit(3)
        """,
    )
    start = time.monotonic()
    with pytest.raises(LLMError):
        await collect(ClaudeCliClient(timeout_s=5))
    assert time.monotonic() - start < 4
    await asyncio.sleep(0.2)
    with pytest.raises(ProcessLookupError):
        os.kill(int(pidfile.read_text()), 0)


async def test_claude_error_never_echoes_prompt(monkeypatch, tmp_path):
    _install_cli(
        monkeypatch,
        tmp_path,
        """\
        import json, sys
        sys.stderr.write(sys.stdin.read())
        print(json.dumps({"type": "result", "is_error": True, "result": "SECRET-PROMPT-MARKER"}))
        sys.exit(3)
        """,
    )
    messages = [{"role": "user", "content": "SECRET-PROMPT-MARKER transcript"}]
    with pytest.raises(LLMError) as exc:
        await ClaudeCliClient(timeout_s=5).complete(model="cli:claude", messages=messages)
    assert "SECRET-PROMPT-MARKER" not in str(exc.value)
    assert "3" in str(exc.value) or "error" in str(exc.value)


async def test_litellm_usage_is_plain_json(monkeypatch):
    # Groq via LiteLLM attaches nested objects (CompletionTokensDetailsWrapper) to usage; the
    # `done` SSE event must still serialize.
    import litellm

    class Wrapper:
        reasoning_tokens = 354

    usage = {
        "prompt_tokens": 10,
        "completion_tokens": 5,
        "total_tokens": 15,
        "completion_tokens_details": Wrapper(),
        "cost": 0.001,
    }
    monkeypatch.setattr(litellm, "acompletion", _fake_acompletion([_part("a", usage=usage)], []))
    deltas = [d async for d in LiteLLMClient().stream(model="groq/m", messages=MESSAGES)]
    final = next(d.usage for d in deltas if d.usage)
    assert final == {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}
    json.dumps(final)


class _Resp:
    def __init__(self, headers):
        self.headers = headers


class _Err(Exception):
    def __init__(self, message, headers=None):
        super().__init__(message)
        self.response = _Resp(headers) if headers is not None else None


def test_rate_limited_carries_retry_after_defaulting_to_none():
    assert RateLimited("x").retry_after is None
    assert RateLimited("x", 4.5).retry_after == 4.5


@pytest.mark.parametrize(
    ("error", "expected"),
    [
        (_Err("429", {"retry-after": "7"}), 7.0),
        (_Err("Rate limit reached. Please try again in 5.2s."), 5.2),
        (_Err("Please try again in 7m12.5s. Need more tokens?"), 432.5),
        (_Err("try again in 2m"), 120.0),
        (_Err("429 too many requests"), None),
        (_Err("x", {"retry-after": "soon"}), None),
    ],
)
def test_retry_after_is_read_from_the_header_or_the_message(error, expected):
    from tubelore_brain.llm import _retry_after

    assert _retry_after(error) == expected
