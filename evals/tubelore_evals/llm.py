"""Blocking LLM completion used by the question generator and the faithfulness judge."""

import time
from collections.abc import Callable
from typing import Protocol


class RateLimited(Exception):
    """The provider answered 429; the call may be retried after a delay."""


class Completer(Protocol):
    def complete(self, *, model: str, messages: list[dict[str, str]]) -> str: ...


class LiteLLMCompleter:
    def complete(self, *, model: str, messages: list[dict[str, str]]) -> str:
        import litellm

        try:
            response = litellm.completion(model=model, messages=messages, temperature=0)
        except litellm.RateLimitError as e:
            raise RateLimited(str(e)) from e
        return response.choices[0].message.content or ""


def call_with_retries[T](
    fn: Callable[[], T],
    *,
    retries: int,
    base_delay: float,
    sleep: Callable[[float], None] = time.sleep,
) -> T:
    """Call `fn`, retrying only on `RateLimited` with exponential backoff (base, 2x, 4x...)."""
    for attempt in range(retries + 1):
        try:
            return fn()
        except RateLimited:
            if attempt == retries:
                raise
            sleep(base_delay * 2**attempt)
    raise AssertionError("unreachable")
