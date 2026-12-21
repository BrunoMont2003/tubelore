"""LLM router: free model first, the owner's paid model within a monthly and a per-user budget.

`Router` has the same interface as `LLMClient` (`stream`, `complete`, `complete_with_tools`) and is
built per request for requests without an own key. For each call it estimates the input tokens
and sends it to the free model when it fits the free tier's tokens-per-minute (`TokenWindow`, an
in-process sliding window shared by every request of the app); otherwise, or when the free model
answers 429, to the paid model when `OwnerBudget` allows it. Without a paid route a 429 whose
retry-after is short is retried once on the free model. A paid failure is raised as is, and a
stream never switches model after its first token.

Paid allowed = a paid model is set AND (no per-user cap OR the answer already holds a slot OR a
slot for (owner, UTC day) is reserved) AND the monthly reservation succeeds. The reservation is
the estimated cost of the call; once the call is done the difference to the actual cost (from its
usage, via LiteLLM's cost map or the env prices) is added, so the month may end slightly above the
limit but concurrent calls never reserve past it.
"""

import asyncio
import json
import logging
import time
from collections import deque
from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import dataclass
from datetime import UTC, date, datetime
from decimal import Decimal
from typing import Any

import litellm
from tubelore_core.config import Settings

from tubelore_brain.llm import LLMClient, LLMDelta, RateLimited, ToolTurn

log = logging.getLogger("tubelore_brain.router")

DEFAULT_OUT_TOKENS = 800  # estimated output of a call without `max_tokens`
MAX_RETRY_AFTER_S = 20.0
WINDOW_S = 60.0
# One deep answer (tool steps + final answer), to tell whether the month can still pay for one.
DEEP_ESTIMATE_IN = 8000
DEEP_ESTIMATE_OUT = 2000


class TokenWindow:
    """Tokens sent to the free model in the last `span` seconds."""

    def __init__(self, clock: Callable[[], float] = time.monotonic, span: float = WINDOW_S):
        self._clock, self._span = clock, span
        self._sent: deque[tuple[float, int]] = deque()

    def _trim(self) -> None:
        cutoff = self._clock() - self._span
        while self._sent and self._sent[0][0] <= cutoff:
            self._sent.popleft()

    def used(self) -> int:
        self._trim()
        return sum(n for _, n in self._sent)

    def add(self, tokens: int) -> None:
        self._trim()
        self._sent.append((self._clock(), tokens))


def _usd(value: float) -> Decimal:
    return Decimal(f"{value:.6f}")


_RESERVE_SQL = """
insert into llm_spend (month, usd) select %(month)s, %(usd)s where %(usd)s <= %(limit)s
on conflict (month) do update set usd = llm_spend.usd + excluded.usd
  where llm_spend.usd + excluded.usd <= %(limit)s
returning usd
"""
_ADJUST_SQL = """
insert into llm_spend (month, usd) values (%(month)s, greatest(%(usd)s, 0))
on conflict (month) do update set usd = greatest(llm_spend.usd + %(usd)s, 0)
"""
_SLOT_SQL = """
insert into llm_paid_answers (user_id, day, answers) select %(user)s, %(day)s, 1
  where %(cap)s >= 1
on conflict (user_id, day) do update set answers = llm_paid_answers.answers + 1
  where llm_paid_answers.answers < %(cap)s
returning answers
"""


class OwnerBudget:
    """Owner-paid LLM budget in the database: monthly spend and paid answers per user and day.

    Every `x_sync` method has an async twin `x` that runs it in a thread (the pool is sync).
    """

    def __init__(self, pool, now: Callable[[], datetime] | None = None):
        self.pool = pool
        self._now = now or (lambda: datetime.now(UTC))

    def _month(self) -> date:
        return self._now().date().replace(day=1)

    def owner_of_sync(self, workspace_id: str) -> str | None:
        with self.pool.connection() as conn:
            row = conn.execute(
                "select owner_id from workspaces where id = %s", (workspace_id,)
            ).fetchone()
        return str(row[0]) if row and row[0] else None

    def spent_sync(self) -> float:
        with self.pool.connection() as conn:
            row = conn.execute(
                "select usd from llm_spend where month = %s", (self._month(),)
            ).fetchone()
        return float(row[0]) if row else 0.0

    def reserve_sync(self, usd: float, limit: float) -> date | None:
        """Add `usd` to this month only while the total stays within `limit`; the month or None."""
        month = self._month()
        params = {"month": month, "usd": _usd(usd), "limit": _usd(limit)}
        with self.pool.connection() as conn:
            row = conn.execute(_RESERVE_SQL, params).fetchone()
        return month if row else None

    def adjust_sync(self, month: date, delta: float) -> None:
        with self.pool.connection() as conn:
            conn.execute(_ADJUST_SQL, {"month": month, "usd": _usd(delta)})

    def reserve_slot_sync(self, user_id: str, cap: int) -> date | None:
        """Take one paid answer of the user's UTC day while `answers < cap`; the day or None."""
        day = self._now().date()
        with self.pool.connection() as conn:
            row = conn.execute(_SLOT_SQL, {"user": user_id, "day": day, "cap": cap}).fetchone()
        return day if row else None

    def release_slot_sync(self, user_id: str, day: date) -> None:
        with self.pool.connection() as conn:
            conn.execute(
                "update llm_paid_answers set answers = greatest(answers - 1, 0)"
                " where user_id = %s and day = %s",
                (user_id, day),
            )

    def slot_open_sync(self, user_id: str, cap: int) -> bool:
        """Whether the user could take a slot today (nothing is reserved)."""
        with self.pool.connection() as conn:
            row = conn.execute(
                "select answers from llm_paid_answers where user_id = %s and day = %s",
                (user_id, self._now().date()),
            ).fetchone()
        return (row[0] if row else 0) < cap

    async def owner_of(self, workspace_id: str) -> str | None:
        return await asyncio.to_thread(self.owner_of_sync, workspace_id)

    async def spent_this_month(self) -> float:
        return await asyncio.to_thread(self.spent_sync)

    async def reserve(self, usd: float, limit: float) -> date | None:
        return await asyncio.to_thread(self.reserve_sync, usd, limit)

    async def adjust(self, month: date, delta: float) -> None:
        await asyncio.to_thread(self.adjust_sync, month, delta)

    async def reserve_slot(self, user_id: str, cap: int) -> date | None:
        return await asyncio.to_thread(self.reserve_slot_sync, user_id, cap)

    async def release_slot(self, user_id: str, day: date) -> None:
        await asyncio.to_thread(self.release_slot_sync, user_id, day)

    async def slot_open(self, user_id: str, cap: int) -> bool:
        return await asyncio.to_thread(self.slot_open_sync, user_id, cap)


@dataclass
class _Reservation:
    month: date
    usd: float


@dataclass
class _Route:
    reservation: _Reservation | None  # set = paid route
    reason: str
    retried: bool = False


class Router:
    def __init__(
        self,
        *,
        free: LLMClient,
        paid: LLMClient | None,
        free_model: str,
        paid_model: str,
        settings: Settings,
        budget,
        window: TokenWindow,
        workspace_id: str,
        count_tokens: Callable[[list[dict[str, Any]]], int] | None = None,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
    ):
        self.free, self.paid = free, paid
        self.free_model, self.paid_model = free_model, paid_model
        self.settings, self.budget, self.window = settings, budget, window
        self.workspace_id = workspace_id
        self._count_tokens = count_tokens or self._litellm_count
        self._sleep = sleep
        self._owner: tuple[str | None] | None = None  # looked up once, lazily
        self._slot: tuple[str, date] | None = None  # this answer's paid slot

    def __getattr__(self, name: str):
        # Tool calling exists only when the free client has it, so `DeepGather` still falls back
        # to the standard answer for clients without it (CLI harnesses).
        if name == "complete_with_tools" and hasattr(self.__dict__.get("free"), name):
            return self._complete_with_tools
        raise AttributeError(name)

    # --- estimates and prices -----------------------------------------------------------------

    def _litellm_count(self, messages: list[dict[str, Any]]) -> int:
        try:
            return int(litellm.token_counter(model=self.free_model, messages=messages))
        except Exception:
            return len(json.dumps(messages, ensure_ascii=False)) // 4

    def _cost(self, tokens_in: int, tokens_out: int) -> float:
        """USD for the paid model: LiteLLM's cost map, else the configured per-Mtok prices."""
        try:
            prompt, completion = litellm.cost_per_token(
                model=self.paid_model, prompt_tokens=tokens_in, completion_tokens=tokens_out
            )
            return float(prompt + completion)
        except Exception:
            cfg = self.settings
            return (
                tokens_in * cfg.paid_llm_usd_per_mtok_in
                + tokens_out * cfg.paid_llm_usd_per_mtok_out
            ) / 1e6

    # --- decisions ----------------------------------------------------------------------------

    def _fits_free(self, est_in: int) -> bool:
        tpm = self.settings.free_llm_input_tpm
        return tpm == 0 or est_in <= tpm - self.window.used()

    def _paid_possible(self) -> bool:
        return bool(self.paid_model and self.paid) and self.settings.owner_llm_monthly_usd > 0

    async def _owner_id(self) -> str | None:
        if self._owner is None:
            self._owner = (await self.budget.owner_of(self.workspace_id),)
        return self._owner[0]

    async def _reserve_paid(
        self, est_in: int, max_tokens: int | None, paid_ok: bool
    ) -> tuple[_Reservation | None, str]:
        """Reserve a paid call (slot first, then the month): (reservation, "") or (None, reason)."""
        if not paid_ok or not self._paid_possible():
            return None, "no_budget"
        cap = self.settings.owner_llm_user_daily_paid_answers
        new_slot = False
        if cap > 0 and self._slot is None:
            owner = await self._owner_id()
            day = await self.budget.reserve_slot(owner, cap) if owner else None
            if day is None:
                return None, "user_cap"
            self._slot, new_slot = (owner, day), True
        usd = self._cost(est_in, max_tokens or DEFAULT_OUT_TOKENS)
        month = await self.budget.reserve(usd, self.settings.owner_llm_monthly_usd)
        if month is None:
            if new_slot and self._slot:
                await self.budget.release_slot(*self._slot)
                self._slot = None
            return None, "no_budget"
        return _Reservation(month, usd), ""

    async def _first_route(self, est_in: int, max_tokens: int | None, paid_ok: bool) -> _Route:
        if self._fits_free(est_in):
            return _Route(None, "fits")
        reservation, denied = await self._reserve_paid(est_in, max_tokens, paid_ok)
        return _Route(reservation, "over_tpm" if reservation else denied)

    async def _after_free_429(
        self, error: RateLimited, route: _Route, est_in: int, max_tokens: int | None, paid_ok: bool
    ) -> _Route:
        reservation, denied = await self._reserve_paid(est_in, max_tokens, paid_ok)
        if reservation:
            return _Route(reservation, "rate_limited")
        wait = error.retry_after
        if route.retried or wait is None or wait > MAX_RETRY_AFTER_S:
            raise error
        await self._sleep(wait)
        return _Route(None, denied, retried=True)

    def _log(self, route: _Route, est_in: int) -> None:
        paid = route.reservation is not None
        log.info(
            "llm route=%s model=%s est_in=%d reason=%s",
            "paid" if paid else "free",
            self.paid_model if paid else self.free_model,
            est_in,
            route.reason,
        )

    async def _settle(self, reservation: _Reservation, usage: dict[str, Any] | None) -> None:
        """Replace the reserved estimate with the actual cost when the usage is known."""
        tokens_in = (usage or {}).get("prompt_tokens")
        tokens_out = (usage or {}).get("completion_tokens")
        if tokens_in is None or tokens_out is None:
            return
        actual = self._cost(int(tokens_in), int(tokens_out))
        await self.budget.adjust(reservation.month, actual - reservation.usd)

    async def _refund(self, reservation: _Reservation) -> None:
        await self.budget.adjust(reservation.month, -reservation.usd)

    async def deep_reduced(self) -> bool:
        """Whether a deep answer must run reduced: the paid route could not pay for one now.

        Checked without reserving anything.
        """
        if not self._paid_possible():
            return True
        cap = self.settings.owner_llm_user_daily_paid_answers
        if cap > 0 and self._slot is None:
            owner = await self._owner_id()
            if owner is None or not await self.budget.slot_open(owner, cap):
                return True
        spent = await self.budget.spent_this_month()
        deep = self._cost(DEEP_ESTIMATE_IN, DEEP_ESTIMATE_OUT)
        return spent + deep > self.settings.owner_llm_monthly_usd

    # --- LLMClient interface ------------------------------------------------------------------

    async def stream(
        self,
        *,
        model: str,
        messages: list[dict[str, str]],
        max_tokens: int | None = None,
        temperature: float | None = None,
    ) -> AsyncIterator[LLMDelta]:
        """Routed before the first token; `model` is ignored (the router picks)."""
        est_in = self._count_tokens(messages)
        extra = {} if temperature is None else {"temperature": temperature}
        route = await self._first_route(est_in, max_tokens, True)
        while True:
            self._log(route, est_in)
            if route.reservation:
                paid_stream = self._stream_paid(route.reservation, messages, max_tokens, extra)
                async for delta in paid_stream:
                    yield delta
                return
            self.window.add(est_in)
            started = False
            try:
                async for delta in self.free.stream(
                    model=self.free_model, messages=messages, max_tokens=max_tokens, **extra
                ):
                    started = True
                    yield delta
                return
            except RateLimited as e:
                if started:
                    raise
                route = await self._after_free_429(e, route, est_in, max_tokens, True)

    async def _stream_paid(
        self, reservation: _Reservation, messages, max_tokens, extra
    ) -> AsyncIterator[LLMDelta]:
        usage = None
        produced = False
        try:
            async for delta in self.paid.stream(
                model=self.paid_model, messages=messages, max_tokens=max_tokens, **extra
            ):
                produced = True
                usage = delta.usage or usage
                yield delta
        except Exception:
            if not produced:  # nothing was generated: the provider did not bill it
                await self._refund(reservation)
            raise
        await self._settle(reservation, usage)

    async def _call(
        self,
        messages: list[dict[str, Any]],
        max_tokens: int | None,
        extra_tokens: int,
        paid_ok: bool,
        call: Callable[[Any, str], Awaitable[Any]],
        usage_of: Callable[[Any], dict[str, Any] | None],
    ) -> Any:
        est_in = self._count_tokens(messages) + extra_tokens
        route = await self._first_route(est_in, max_tokens, paid_ok)
        while True:
            self._log(route, est_in)
            if route.reservation:
                try:
                    result = await call(self.paid, self.paid_model)
                except Exception:
                    await self._refund(route.reservation)
                    raise
                await self._settle(route.reservation, usage_of(result))
                return result
            self.window.add(est_in)
            try:
                return await call(self.free, self.free_model)
            except RateLimited as e:
                route = await self._after_free_429(e, route, est_in, max_tokens, paid_ok)

    async def complete(
        self, *, model: str, messages: list[dict[str, str]], max_tokens: int | None = None
    ) -> str:
        return await self._call(
            messages,
            max_tokens,
            0,
            True,
            lambda client, m: client.complete(model=m, messages=messages, max_tokens=max_tokens),
            lambda _: None,
        )

    async def _complete_with_tools(
        self,
        *,
        model: str,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]],
        max_tokens: int | None = None,
    ) -> ToolTurn:
        return await self._call(
            messages,
            max_tokens,
            len(json.dumps(tools)) // 4,
            hasattr(self.paid, "complete_with_tools"),
            lambda client, m: client.complete_with_tools(
                model=m, messages=messages, tools=tools, max_tokens=max_tokens
            ),
            lambda turn: turn.usage,
        )
