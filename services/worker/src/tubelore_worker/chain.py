"""Provider chain: every transcript API's free monthly quota first, then the paid one.

Each slot is one monthly budget with its own counter in `transcript_usage` (key = slot key):
`supadata` and `fetchtranscript` are the recurring free quotas, `fetchtranscript-paid` is the
pay-as-you-go spend the owner allows (default 0, so nothing is ever bought by accident).
A 429 cools down only the provider that answered it; the chain moves on to the next slot.
Cooldowns live in memory (one worker process; a restart forgets them, which is harmless).
"""

import logging
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any

import httpx
import psycopg

from tubelore_worker import pipeline
from tubelore_worker.pipeline import BUDGET_PAUSED_ERROR, BudgetExhausted, ProvidersBusy
from tubelore_worker.transcripts import (
    FetchTranscriptTranscripts,
    SupadataTranscripts,
    Transcript,
)
from tubelore_worker.youtube import RateLimitedError, VideoInfo

log = logging.getLogger(__name__)

DEFAULT_FREE_MONTHLY = 100
DEFAULT_PAID_MONTHLY_LIMIT = 0
SUPADATA_MAX_IN_FLIGHT = 1  # each 429 costs a credit: never hit it with parallel calls
MAX_WAIT_S = 5.0  # longest `fetch_budgeted` waits for another thread's reservation to settle
BUSY_ERROR = "transcript providers busy, will retry"
ALL_COOLING_ERROR = "all transcript providers are rate limited, will retry"


@dataclass(frozen=True)
class ChainLimits:
    supadata_free: int
    fetchtranscript_free: int
    fetchtranscript_paid: int


def chain_limits() -> ChainLimits:
    """Monthly limits from the environment; paid defaults to 0 (free quotas only)."""
    return ChainLimits(
        supadata_free=pipeline._env_int(
            "SUPADATA_FREE_MONTHLY",
            pipeline.transcript_monthly_limit(),  # the pre-chain variable still applies
        ),
        fetchtranscript_free=pipeline._env_int(
            "FETCHTRANSCRIPT_FREE_MONTHLY", DEFAULT_FREE_MONTHLY
        ),
        fetchtranscript_paid=pipeline._env_int(
            "FETCHTRANSCRIPT_PAID_MONTHLY_LIMIT", DEFAULT_PAID_MONTHLY_LIMIT
        ),
    )


def slot_limits(limits: ChainLimits) -> list[tuple[str, str, int]]:
    """(counter key, label, monthly limit) in spending order, for `budget`."""
    return [
        ("supadata", "supadata", limits.supadata_free),
        ("fetchtranscript", "fetchtranscript", limits.fetchtranscript_free),
        ("fetchtranscript-paid", "fetchtranscript (paid)", limits.fetchtranscript_paid),
    ]


@dataclass(frozen=True)
class Slot:
    key: str  # `transcript_usage.provider`
    label: str  # shown by `budget`
    provider: Any
    limit: int
    bills_failed_calls: bool  # a call that returns nothing still spends the credit
    max_in_flight: int | None = None  # simultaneous calls to this slot's provider (None = free)


class ProviderChain:
    """A transcript provider that spends the slots in order. Needs a DB connection per call."""

    needs_info = False  # every member works from the video id alone
    paid = False  # the legacy single-provider budget does not apply: slots do their own
    budgeted = True
    name = "chain"

    def __init__(
        self,
        slots: list[Slot],
        *,
        cooldown_start_s: float = 600.0,
        cooldown_factor: float = 2.0,
        cooldown_cap_s: float = 7200.0,
    ):
        self.slots = slots
        self._start, self._factor, self._cap = cooldown_start_s, cooldown_factor, cooldown_cap_s
        self._cooldowns: dict[str, tuple[datetime, int]] = {}  # provider name -> (until, streak)
        self._lock = threading.Lock()
        self._changed = threading.Condition(self._lock)  # signalled when a reservation settles
        self._held: dict[
            str, int
        ] = {}  # slot key -> granted reservations in flight (may be refunded)
        self._gates = {
            s.provider.name: threading.BoundedSemaphore(s.max_in_flight)
            for s in slots
            if s.max_in_flight
        }

    def set_cooldown(self, start_s: float, factor: float, cap_s: float) -> None:
        self._start, self._factor, self._cap = start_s, factor, cap_s

    def _cooling(self, slot: Slot, now: datetime) -> bool:
        with self._lock:
            entry = self._cooldowns.get(slot.provider.name)
        return entry is not None and now < entry[0]

    def _cool_down(self, slot: Slot, now: datetime) -> None:
        name = slot.provider.name
        with self._lock:
            _, streak = self._cooldowns.get(name, (now, 0))
            seconds = min(self._cap, self._start * self._factor**streak)
            self._cooldowns[name] = (now + timedelta(seconds=seconds), streak + 1)
        log.warning("%s answered 429: cooling it down for %.0f s", name, seconds)

    def _recovered(self, slot: Slot) -> None:
        with self._lock:
            self._cooldowns.pop(slot.provider.name, None)

    def usage(self, conn: psycopg.Connection, now: datetime) -> list[tuple[Slot, int]]:
        return [(s, pipeline.transcripts_used(conn, s.key, now)) for s in self.slots]

    def check(self, conn: psycopg.Connection, now: datetime) -> None:
        """Fail fast, before any request, when no slot can serve a call right now."""
        usage = self.usage(conn, now)
        open_slots = [s for s, used in usage if used < s.limit]
        if not open_slots:
            if self._any_in_flight():
                return  # a refund may free a unit: `fetch_budgeted` waits for it
            raise BudgetExhausted(BUDGET_PAUSED_ERROR)
        if all(self._cooling(s, now) for s in open_slots):
            raise RateLimitedError(ALL_COOLING_ERROR)

    def _any_in_flight(self) -> bool:
        with self._lock:
            return any(self._held.values())

    def fetch_budgeted(
        self, conn: psycopg.Connection, info: VideoInfo, now: datetime
    ) -> Transcript | None:
        """Spend the first slot with quota left.

        A reservation that ends refunded (404, 429, 5xx, transport error) frees its unit again,
        so while another thread has one in flight on a full slot this waits for it to settle
        instead of declaring the month spent.
        """
        deadline = time.monotonic() + MAX_WAIT_S
        while True:
            rate_limited = False
            pending = False
            for slot in self.slots:
                if self._cooling(slot, now):
                    rate_limited = True
                    continue
                with self._lock:
                    # Reserve and count under one lock: a thread that finds the slot full then
                    # sees every held reservation, and never mistakes another probe for one.
                    # (autocommit: the upsert holds no row lock after it returns.)
                    reserved = pipeline.reserve_transcript(conn, slot.key, slot.limit, now)
                    if reserved:
                        self._held[slot.key] = self._held.get(slot.key, 0) + 1
                    else:
                        # Only a refundable reservation can free a unit (Supadata bills all).
                        pending = pending or (
                            not slot.bills_failed_calls and self._held.get(slot.key, 0) > 0
                        )
                if not reserved:
                    continue  # spent, unless a reservation held by another thread is refunded
                try:
                    return self._call(conn, slot, info, now)
                except RateLimitedError:
                    self._cool_down(slot, now)
                    rate_limited = True
                finally:
                    with self._lock:
                        self._held[slot.key] -= 1
                        self._changed.notify_all()
            if rate_limited:
                raise RateLimitedError(ALL_COOLING_ERROR)
            if not pending:
                raise BudgetExhausted(BUDGET_PAUSED_ERROR)
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise ProvidersBusy(BUSY_ERROR)  # not a spent month: try again shortly
            with self._changed:
                self._changed.wait(timeout=min(1.0, remaining))

    def _call(
        self, conn: psycopg.Connection, slot: Slot, info: VideoInfo, now: datetime
    ) -> Transcript | None:
        """One reserved call. Refunds when the provider did not bill it; None means not found."""
        gate = self._gates.get(slot.provider.name)
        try:
            if gate:
                with gate:
                    transcript = slot.provider.fetch(info)
            else:
                transcript = slot.provider.fetch(info)
        except Exception:  # 429/402 (RateLimitedError), 5xx, transport: none of them is billed
            self._refund_unless_billed(conn, slot, now)
            raise
        self._recovered(slot)
        if transcript is None:  # 404: nothing was billed. A 200 always comes back as a Transcript
            self._refund_unless_billed(conn, slot, now)
        return transcript

    @staticmethod
    def _refund_unless_billed(conn: psycopg.Connection, slot: Slot, now: datetime) -> None:
        if not slot.bills_failed_calls:
            pipeline.release_transcript(conn, slot.key, now)

    def fetch(self, info: VideoInfo) -> Transcript | None:
        raise RuntimeError("ProviderChain needs a DB connection: use fetch_budgeted")


def build_chain(
    supadata_api_key: str | None,
    fetchtranscript_api_key: str | None,
    limits: ChainLimits | None = None,
    *,
    http: httpx.Client | None = None,
    **cooldown: float,
) -> ProviderChain:
    """Slots in spending order, skipping providers that have no API key."""
    limits = limits or chain_limits()
    slots: list[Slot] = []
    if supadata_api_key:
        supadata = SupadataTranscripts(supadata_api_key, http=http)
        slots.append(
            Slot(
                "supadata", "supadata", supadata, limits.supadata_free, True, SUPADATA_MAX_IN_FLIGHT
            )
        )
    if fetchtranscript_api_key:
        fetchtranscript = FetchTranscriptTranscripts(fetchtranscript_api_key, http=http)
        slots.append(
            Slot(
                "fetchtranscript",
                "fetchtranscript",
                fetchtranscript,
                limits.fetchtranscript_free,
                False,
            )
        )
        slots.append(
            Slot(
                "fetchtranscript-paid",
                "fetchtranscript (paid)",
                fetchtranscript,
                limits.fetchtranscript_paid,
                False,
            )
        )
    if not slots:
        raise ValueError(
            "TRANSCRIPT_PROVIDER=chain requires SUPADATA_API_KEY or FETCHTRANSCRIPT_API_KEY"
        )
    return ProviderChain(slots, **cooldown)
