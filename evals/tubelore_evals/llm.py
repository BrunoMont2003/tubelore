"""Blocking LLM completion used by the question generator and the faithfulness judge."""

import asyncio
import re
import time
from collections.abc import Callable
from typing import Protocol

from tubelore_brain.llm import LLMClient, RateLimited, make_llm_client
from tubelore_core.config import Settings

__all__ = ["ClientCompleter", "Completer", "RateLimited", "call_with_retries", "make_completer"]


class Completer(Protocol):
    def complete(self, *, model: str, messages: list[dict[str, str]]) -> str: ...


class ClientCompleter:
    """Blocking `Completer` over any `LLMClient` (LiteLLM or a CLI harness).

    Provider 429s arrive as `RateLimited` from both adapters, so `call_with_retries` covers all.
    """

    def __init__(self, client: LLMClient):
        self.client = client

    def complete(self, *, model: str, messages: list[dict[str, str]]) -> str:
        return asyncio.run(self.client.complete(model=model, messages=messages))


def make_completer(settings: Settings, model: str | None = None) -> ClientCompleter:
    """Completer for `model` (default `LLM_MODEL`), built through the shared factory."""
    return ClientCompleter(make_llm_client(settings, model))


_RETRY_AFTER = re.compile(r"try again in ([0-9.]+)s", re.IGNORECASE)


def call_with_retries[T](
    fn: Callable[[], T],
    *,
    retries: int,
    base_delay: float,
    sleep: Callable[[float], None] = time.sleep,
) -> T:
    """Call `fn`, retrying only on `RateLimited` with exponential backoff (base, 2x, 4x...).

    When the provider says how long to wait ("try again in 9.9s"), wait at least that long.
    """
    for attempt in range(retries + 1):
        try:
            return fn()
        except RateLimited as e:
            if attempt == retries:
                raise
            hinted = _RETRY_AFTER.search(str(e))
            wait = base_delay * 2**attempt
            sleep(max(wait, float(hinted.group(1)) + 0.5) if hinted else wait)
    raise AssertionError("unreachable")
