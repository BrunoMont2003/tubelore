"""Provider-agnostic LLM layer shared by the brain (streamed answers) and the evals.

`make_llm_client(settings)` dispatches on `LLM_MODEL`:

- LiteLLM ids (`groq/...`, `openrouter/...`, `gemini/...`, `openai/...`, `anthropic/...`,
  `ollama/...`): `LiteLLMClient`. Provider keys come from the provider's standard environment
  variable (the repo `.env` is exported to `os.environ` by `tubelore_core.config`); the optional
  generic `LLM_API_KEY` / `LLM_API_BASE` are passed to LiteLLM only when set.
- CLI harnesses (`cli:claude[:<model>]`): a locally installed agent CLI run headless.
  Only `claude` (Claude Code) is implemented; `cli:codex` / `cli:gemini` are table entries that
  raise a clear error until their sandboxing is verified.

CLI harness providers are for personal / self-hosted use with the operator's own subscription.
Never use them on the hosted multi-user deployment: they spend one login's subscription and
their terms of use do not cover serving other people.

Security of `ClaudeCliClient`: the prompt contains untrusted transcript text, so the CLI is run
with every tool disabled (no shell, files, web or MCP), no settings files, no session on disk,
permission prompts denied, an empty temporary directory as working directory and a minimal
environment (no database URL, brain token or provider keys). The prompt travels on stdin, the
process is started with an argv list (no shell) and is killed on timeout or cancellation.
Prompt text is never put in error messages or logs.
"""

import asyncio
import contextlib
import json
import os
import re
import shutil
import signal
import tempfile
from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass, field
from typing import Any, Protocol

from tubelore_core.config import Settings

LITELLM_PREFIXES = ("groq", "openrouter", "gemini", "openai", "anthropic", "ollama")


class LLMError(RuntimeError):
    """The LLM call failed. The message never contains prompt text."""


class LLMConfigError(LLMError, ValueError):
    """`LLM_MODEL` selects a provider that does not exist or is not implemented."""


class RateLimited(LLMError):
    """The provider answered 429; the call may be retried after a delay.

    `retry_after` is the provider's suggested wait in seconds, `None` when it gave none.
    """

    def __init__(self, message: str = "", retry_after: float | None = None):
        super().__init__(message)
        self.retry_after = retry_after


_RETRY_IN = re.compile(r"try again in (?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?", re.IGNORECASE)


def _retry_after(error: Exception) -> float | None:
    """Seconds the provider asks to wait: `Retry-After` header, else "try again in 1m5.2s"."""
    headers = getattr(getattr(error, "response", None), "headers", None)
    try:
        if headers and headers.get("retry-after") is not None:
            return float(headers["retry-after"])
    except (TypeError, ValueError):
        pass
    match = _RETRY_IN.search(str(error))
    if match and (match.group(1) or match.group(2)):
        return int(match.group(1) or 0) * 60 + float(match.group(2) or 0)
    return None


@dataclass(frozen=True)
class LLMDelta:
    text: str = ""
    usage: dict[str, Any] | None = None


@dataclass(frozen=True)
class ToolCall:
    id: str
    name: str
    arguments: dict[str, Any]  # `{}` when the model sent invalid JSON


@dataclass(frozen=True)
class ToolTurn:
    """One non-streaming model call made with tools: its text, requested tool calls and usage."""

    text: str = ""
    tool_calls: list[ToolCall] = field(default_factory=list)
    usage: dict[str, Any] | None = None


class LLMClient(Protocol):
    def stream(
        self,
        *,
        model: str,
        messages: list[dict[str, str]],
        max_tokens: int | None = None,
        temperature: float | None = None,
    ) -> AsyncIterator[LLMDelta]: ...

    async def complete(
        self,
        *,
        model: str,
        messages: list[dict[str, str]],
        max_tokens: int | None = None,
    ) -> str: ...


class _Completes:
    """`complete` = collect `stream` (deterministic, temperature 0)."""

    async def complete(
        self,
        *,
        model: str,
        messages: list[dict[str, str]],
        max_tokens: int | None = None,
    ) -> str:
        parts = [
            d.text
            async for d in self.stream(  # type: ignore[attr-defined]
                model=model, messages=messages, max_tokens=max_tokens, temperature=0
            )
        ]
        return "".join(parts)


_USAGE_KEYS = ("prompt_tokens", "completion_tokens", "total_tokens")


def _token_counts(usage: Any) -> dict[str, int]:
    """Plain token counters only: providers attach nested, non-JSON objects to usage."""
    get = usage.get if isinstance(usage, dict) else lambda k: getattr(usage, k, None)
    return {k: int(v) for k in _USAGE_KEYS if isinstance(v := get(k), int | float)}


class LiteLLMClient(_Completes):
    def __init__(self, api_key: str | None = None, api_base: str | None = None):
        self.api_key = api_key or None
        self.api_base = api_base or None

    async def stream(
        self,
        *,
        model: str,
        messages: list[dict[str, str]],
        max_tokens: int | None = None,
        temperature: float | None = None,
    ) -> AsyncIterator[LLMDelta]:
        import litellm

        kwargs: dict[str, Any] = {
            "model": model,
            "messages": messages,
            "stream": True,
            "stream_options": {"include_usage": True},
        }
        if self.api_key:
            kwargs["api_key"] = self.api_key
        if self.api_base:
            kwargs["api_base"] = self.api_base
        if max_tokens is not None:
            kwargs["max_tokens"] = max_tokens
        if temperature is not None:
            kwargs["temperature"] = temperature
        try:
            response = await litellm.acompletion(**kwargs)
            async for part in response:
                text = part.choices[0].delta.content if part.choices else None
                usage = getattr(part, "usage", None)
                if text or usage:
                    yield LLMDelta(text=text or "", usage=_token_counts(usage) if usage else None)
        except litellm.RateLimitError as e:
            raise RateLimited(str(e), _retry_after(e)) from e

    async def complete_with_tools(
        self,
        *,
        model: str,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]],
        max_tokens: int | None = None,
    ) -> ToolTurn:
        """One non-streaming call with OpenAI-style `tools`. `ClaudeCliClient` has no equivalent."""
        import litellm

        # LiteLLM waits and retries rate-limit and transient errors itself.
        kwargs: dict[str, Any] = {
            "model": model,
            "messages": messages,
            "tools": tools,
            "num_retries": 2,
        }
        if self.api_key:
            kwargs["api_key"] = self.api_key
        if self.api_base:
            kwargs["api_base"] = self.api_base
        if max_tokens is not None:
            kwargs["max_tokens"] = max_tokens
        try:
            response = await litellm.acompletion(**kwargs)
        except litellm.RateLimitError as e:
            raise RateLimited(str(e), _retry_after(e)) from e
        message = response.choices[0].message
        calls = []
        for tc in getattr(message, "tool_calls", None) or []:
            try:
                arguments = json.loads(tc.function.arguments or "{}")
            except json.JSONDecodeError:
                arguments = {}
            calls.append(
                ToolCall(
                    id=tc.id,
                    name=tc.function.name,
                    arguments=arguments if isinstance(arguments, dict) else {},
                )
            )
        usage = getattr(response, "usage", None)
        return ToolTurn(
            text=message.content or "",
            tool_calls=calls,
            usage=_token_counts(usage) if usage else None,
        )


# --- Claude Code CLI -----------------------------------------------------------------------------

# Environment forwarded to the CLI: enough to find the user's login, nothing else. Provider keys
# (ANTHROPIC_API_KEY would also switch the CLI from the subscription to API billing), the database
# URL and the brain token are deliberately absent.
CLAUDE_ENV_ALLOWLIST = (
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "LANG",
    "LC_ALL",
    "TMPDIR",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
    "XDG_CACHE_HOME",
    "CLAUDE_CONFIG_DIR",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "SSL_CERT_FILE",
    "NODE_EXTRA_CA_CERTS",
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "NO_PROXY",
)

CLAUDE_BUILTIN_TOOLS = (
    "Bash",
    "BashOutput",
    "KillShell",
    "Read",
    "Write",
    "Edit",
    "MultiEdit",
    "NotebookEdit",
    "Glob",
    "Grep",
    "WebFetch",
    "WebSearch",
    "Task",
    "Agent",
    "TodoWrite",
    "SlashCommand",
    "PowerShell",
)

CLAUDE_STREAM_LIMIT = 32 * 1024 * 1024  # one stream-json line (a whole assistant message)
CLAUDE_PREFIX = "cli:claude"


def _split_messages(messages: list[dict[str, str]]) -> tuple[str, str]:
    """(system prompt, stdin prompt). One user message is sent as-is, a chat as a transcript."""
    system = "\n\n".join(m["content"] for m in messages if m["role"] == "system")
    turns = [m for m in messages if m["role"] != "system"]
    if len(turns) == 1 and turns[0]["role"] == "user":
        return system, turns[0]["content"]
    prompt = "\n\n".join(f"{m['role'].capitalize()}:\n{m['content']}" for m in turns)
    return system, prompt


def _killpg(proc: asyncio.subprocess.Process) -> None:
    # The CLI runs in its own session, so its pid is the group id of all its descendants.
    with contextlib.suppress(ProcessLookupError, PermissionError):
        os.killpg(proc.pid, signal.SIGKILL)


def _kill(proc: asyncio.subprocess.Process) -> None:
    # Always signal the group: the leader may have exited while descendants linger.
    _killpg(proc)
    if proc.returncode is None:
        with contextlib.suppress(ProcessLookupError):
            proc.kill()


def _classify(text: str, status: Any = None) -> LLMError:
    low = text.lower()
    if status == 429 or "429" in low or "rate limit" in low or "rate_limit" in low:
        return RateLimited("claude CLI: rate limited (429)")
    if status == 401 or any(s in low for s in ("/login", "api key", "authenticat", "401")):
        return LLMError("claude CLI: not logged in; run `claude` once and complete /login")
    # Never include CLI text: it can echo prompt contents (untrusted transcripts).
    return LLMError("claude CLI error (unclassified); run the CLI manually to inspect")


class ClaudeCliClient(_Completes):
    """Claude Code run headless as a tool-less text generator. See the module docstring."""

    # Cheapest model by default: every call spends the user's own subscription quota.
    # Pick another with `cli:claude:sonnet` / `cli:claude:opus`.
    DEFAULT_MODEL = "haiku"

    def __init__(
        self,
        model: str | None = None,
        *,
        executable: str = "claude",
        timeout_s: float = 300.0,
    ):
        self.model = model or self.DEFAULT_MODEL
        self.executable = executable
        self.timeout_s = timeout_s

    def build_argv(self, executable: str, system: str, model: str | None) -> list[str]:
        argv = [
            executable,
            "-p",
            "--output-format",
            "stream-json",
            "--verbose",
            "--include-partial-messages",
            "--tools",
            "",
            "--disallowedTools",
            ",".join(CLAUDE_BUILTIN_TOOLS),
            "--strict-mcp-config",
            "--mcp-config",
            json.dumps({"mcpServers": {}}),
            "--disable-slash-commands",
            "--no-session-persistence",
            "--permission-mode",
            "dontAsk",
            "--permission-prompts",
            "none",
            "--setting-sources",
            "",
        ]
        if system:
            argv += ["--system-prompt", system]
        if model:
            argv += ["--model", model]
        return argv

    def _model_for(self, requested: str) -> str | None:
        if requested == CLAUDE_PREFIX or requested.startswith(CLAUDE_PREFIX + ":"):
            return requested[len(CLAUDE_PREFIX) + 1 :] or self.model
        return self.model

    async def stream(
        self,
        *,
        model: str,
        messages: list[dict[str, str]],
        max_tokens: int | None = None,  # the CLI has no output-length flag
        temperature: float | None = None,  # nor a temperature flag
    ) -> AsyncIterator[LLMDelta]:
        system, prompt = _split_messages(messages)
        env = {k: os.environ[k] for k in CLAUDE_ENV_ALLOWLIST if k in os.environ}
        exe = shutil.which(self.executable, path=env.get("PATH"))
        if exe is None:
            raise LLMError(f"claude CLI not found on PATH (looked for `{self.executable}`)")
        argv = self.build_argv(exe, system, self._model_for(model))

        with tempfile.TemporaryDirectory(prefix="tubelore-claude-") as cwd:
            try:
                proc = await asyncio.create_subprocess_exec(
                    *argv,
                    stdin=asyncio.subprocess.PIPE,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                    cwd=cwd,
                    env=env,
                    start_new_session=True,
                    limit=CLAUDE_STREAM_LIMIT,
                )
            except OSError as e:
                raise LLMError(f"claude CLI could not start: {type(e).__name__}") from e
            helpers: list[asyncio.Task] = []
            try:

                async def feed_stdin() -> None:
                    try:
                        proc.stdin.write(prompt.encode())
                        await proc.stdin.drain()
                        proc.stdin.close()
                    except (BrokenPipeError, ConnectionResetError):
                        pass

                async def drain_stderr() -> None:
                    # Read and discard: stderr may echo prompt text, so it never reaches errors.
                    while await proc.stderr.read(4096):
                        pass

                async def reap_group_on_exit() -> None:
                    # Descendants that inherited stdout/stderr would keep the pipes open (and
                    # the read loop blocked) after the CLI itself exits; kill its whole group.
                    # `proc.wait()` cannot be used: asyncio resolves it only once every pipe
                    # closes, while `returncode` is set as soon as the CLI exits.
                    while proc.returncode is None:
                        await asyncio.sleep(0.1)
                    _killpg(proc)

                helpers = [
                    asyncio.create_task(feed_stdin()),
                    asyncio.create_task(drain_stderr()),
                    asyncio.create_task(reap_group_on_exit()),
                ]
                try:
                    async with asyncio.timeout(self.timeout_s):
                        async for delta in self._read(proc):
                            yield delta
                        rc = await proc.wait()
                        await asyncio.gather(*helpers, return_exceptions=True)
                except TimeoutError:
                    raise LLMError(f"claude CLI timed out after {self.timeout_s:g}s") from None
                if rc != 0:
                    raise LLMError(f"claude CLI exited with code {rc}")
            finally:
                _kill(proc)
                for t in helpers:
                    t.cancel()
                with contextlib.suppress(Exception, asyncio.CancelledError):
                    await asyncio.shield(proc.wait())

    async def _read(self, proc: asyncio.subprocess.Process) -> AsyncIterator[LLMDelta]:
        streamed = False
        finished = False
        while True:
            try:
                raw = await proc.stdout.readline()
            except ValueError as e:  # line over the stream limit
                raise LLMError("claude CLI output line too long") from e
            if not raw:
                break
            try:
                event = json.loads(raw)
            except json.JSONDecodeError:
                continue  # partial or non-JSON line
            if not isinstance(event, dict):
                continue
            kind = event.get("type")
            if kind == "stream_event":
                inner = event.get("event")
                delta = inner.get("delta") if isinstance(inner, dict) else None
                if (
                    isinstance(delta, dict)
                    and delta.get("type") == "text_delta"
                    and delta.get("text")
                ):
                    streamed = True
                    yield LLMDelta(text=delta["text"])
            elif kind == "assistant" and not streamed:
                message = event.get("message")
                blocks = message.get("content") if isinstance(message, dict) else None
                for block in blocks if isinstance(blocks, list) else []:
                    if (
                        isinstance(block, dict)
                        and block.get("type") == "text"
                        and block.get("text")
                    ):
                        yield LLMDelta(text=block["text"])
            elif kind == "result":
                finished = True
                if event.get("is_error"):
                    raise _classify(str(event.get("result", "")), event.get("api_error_status"))
                usage = event.get("usage")
                if isinstance(usage, dict):
                    yield LLMDelta(
                        usage={
                            "prompt_tokens": usage.get("input_tokens", 0),
                            "completion_tokens": usage.get("output_tokens", 0),
                        }
                    )
        if not finished:
            # no `result`: a crash (exit code reported by the caller) or a protocol change
            rc = await proc.wait()
            if rc == 0:
                raise LLMError("claude CLI ended without a result")


# --- factory -----------------------------------------------------------------------------------

# CLI harness table: name -> builder(model | None, settings). Adding `codex` / `gemini` is one
# entry once their headless, tool-less flags are verified against `<cli> --help`.


def _claude_builder(model: str | None, settings: Settings) -> LLMClient:
    return ClaudeCliClient(model, timeout_s=settings.llm_cli_timeout_s)


def _not_implemented(name: str) -> Callable[[str | None, Settings], LLMClient]:
    def build(model: str | None, settings: Settings) -> LLMClient:
        raise LLMConfigError(
            f"cli:{name} is not implemented yet (TODO: verify its headless, tool-less flags "
            "and add a ClaudeCliClient-style adapter); use cli:claude or a LiteLLM model id"
        )

    return build


CLI_HARNESSES: dict[str, Callable[[str | None, Settings], LLMClient]] = {
    "claude": _claude_builder,
    "codex": _not_implemented("codex"),
    "gemini": _not_implemented("gemini"),
}


def make_llm_client(settings: Settings, model: str | None = None) -> LLMClient:
    """Client for `model` (default `settings.llm_model`); raises `LLMConfigError` if unknown."""
    model = model if model is not None else settings.llm_model
    if model.startswith("cli:"):
        _, name, *tail = model.split(":", 2)
        builder = CLI_HARNESSES.get(name)
        if builder is None:
            raise LLMConfigError(
                f"unknown CLI harness {name!r} in LLM_MODEL; available: {sorted(CLI_HARNESSES)}"
            )
        return builder(tail[0] if tail and tail[0] else None, settings)
    scheme, _, rest = model.partition("/")
    if scheme in LITELLM_PREFIXES and rest:
        return LiteLLMClient(
            api_key=settings.llm_api_key.get_secret_value() or None,
            api_base=settings.llm_api_base or None,
        )
    raise LLMConfigError(
        f"unknown LLM provider in LLM_MODEL={model!r}; use a LiteLLM id "
        f"({', '.join(p + '/...' for p in LITELLM_PREFIXES)}) or cli:claude[:<model>]"
    )
