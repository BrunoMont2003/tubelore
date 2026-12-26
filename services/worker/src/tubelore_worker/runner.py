import functools
import logging
import threading
import time
from collections.abc import Callable
from contextlib import AbstractContextManager
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta

import psycopg
from tubelore_core import queue

from tubelore_worker.pipeline import (
    BUDGET_PAUSED_ERROR,
    INGEST_VIDEO,
    SYNC_SOURCE,
    BudgetExhausted,
    Deps,
    ProvidersBusy,
    _enqueue_unique,
    ingest_video,
    next_month_start,
    sync_source,
)
from tubelore_worker.youtube import RateLimitedError

log = logging.getLogger(__name__)

DEFAULT_KINDS = [SYNC_SOURCE, INGEST_VIDEO]


def _handle(conn: psycopg.Connection, deps: Deps, job: queue.Job) -> None:
    if job.kind == SYNC_SOURCE:
        sync_source(conn, deps, job.payload["source_id"])
    elif job.kind == INGEST_VIDEO:
        ingest_video(conn, deps, job.payload["video_id"])
    else:
        raise ValueError(f"unknown job kind: {job.kind}")


class MaxCooldownsReached(Exception):
    """The runner gave up: YouTube kept answering 429 after `cooldowns` cooldowns."""

    def __init__(self, processed: int, cooldowns: int):
        super().__init__(f"giving up after {cooldowns} cooldown(s)")
        self.processed = processed
        self.cooldowns = cooldowns


_FAIR_INGEST_CLAIM = """
update jobs set state = 'running', locked_at = now(), updated_at = now(),
       attempts = attempts + 1
where id = (
  select j.id from jobs j
  left join source_videos sv on sv.video_id = (j.payload->>'video_id')::uuid
  where j.kind = %(kind)s
    and ((j.state = 'queued' and j.run_after <= now())
         or (j.state = 'running'
             and j.locked_at < now() - make_interval(secs => %(stale)s)))
  order by (
    select count(*) from source_videos s2 join videos v on v.id = s2.video_id
    where s2.source_id = sv.source_id and v.state = 'indexed'
  ), j.id
  for update of j skip locked
  limit 1
)
returning id, kind, payload, attempts
"""


def claim_next(conn: psycopg.Connection, kinds: list[str]) -> queue.Job | None:
    """Claim the next job: source syncs first, then ingestion round-robin across sources.

    Ingestion goes to the source with the fewest indexed videos (ties: FIFO, which is the
    listing's newest-first order), so every channel becomes searchable early instead of one
    big channel starving the rest.
    """
    if SYNC_SOURCE in kinds and (job := queue.claim(conn, [SYNC_SOURCE])):
        return job
    if INGEST_VIDEO in kinds:
        row = conn.execute(
            _FAIR_INGEST_CLAIM, {"kind": INGEST_VIDEO, "stale": queue.DEFAULT_STALE_AFTER_S}
        ).fetchone()
        if row:
            return queue.Job(*row)
    others = [k for k in kinds if k not in (SYNC_SOURCE, INGEST_VIDEO)]
    return queue.claim(conn, others) if others else None


BUSY_RETRY_S = 30.0


def requeue(
    conn: psycopg.Connection,
    job_id: int,
    delay_s: float = 0.0,
    error: str = "",
    run_at: datetime | None = None,
) -> None:
    """Put a claimed job back to `queued` without consuming the attempt `claim` counted.

    It runs again after `delay_s`, or at `run_at` when given.
    """
    conn.execute(
        """
        update jobs set state = 'queued', attempts = greatest(attempts - 1, 0),
          run_after = coalesce(%s, now() + make_interval(secs => %s)), last_error = %s,
          locked_at = null, updated_at = now()
        where id = %s
        """,
        (run_at, delay_s, error, job_id),
    )


_DUE_SOURCES = """
select id from sources
where sync_enabled
  and ((kind = 'video' and last_synced_at is null)
       or (kind <> 'video' and (last_synced_at is null
           or last_synced_at <= %(now)s - make_interval(hours => %(hours)s))))
order by created_at, id
"""


def enqueue_due_syncs(conn: psycopg.Connection, now: datetime, interval_hours: int) -> int:
    """Queue a `sync_source` for each enabled source that is due; returns how many were queued.

    Channels and playlists are due when never synced or last synced `interval_hours` ago or
    more; video sources only until their first sync. A source with a queued/running sync is
    left alone. `sync_source` sets `last_synced_at` only after a successful listing, so a
    failed sync leaves the source due for the next check.
    """
    queued = 0
    for (source_id,) in conn.execute(
        _DUE_SOURCES, {"now": now, "hours": interval_hours}
    ).fetchall():
        sid = str(source_id)
        if _enqueue_unique(conn, SYNC_SOURCE, "source_id", sid, {"source_id": sid}) is not None:
            queued += 1
    return queued


def cooldown_s(cfg, consecutive: int) -> float:
    """Pause after the `consecutive`-th 429 in a row: start * factor^(n-1), capped."""
    return min(cfg.cooldown_cap_s, cfg.cooldown_start_s * cfg.cooldown_factor ** (consecutive - 1))


@dataclass
class _Shared:
    """Counters the job loops of one `run_jobs` call share (guarded by `lock`)."""

    lock: threading.Lock = field(default_factory=threading.Lock)
    sync_lock: threading.Lock = field(
        default_factory=threading.Lock
    )  # one source listing at a time
    stop: threading.Event = field(default_factory=threading.Event)
    started: int = 0
    consecutive: int = 0
    cooldowns: int = 0
    next_check: float = 0.0


def run_jobs(
    conn: psycopg.Connection,
    deps: Deps,
    *,
    once: bool = False,
    max_jobs: int | None = None,
    kinds: list[str] | None = None,
    poll_s: float = 5.0,
    max_cooldowns: int | None = None,
    sync_check_s: float | None = None,
    sync_interval_h: int = 24,
    clock: Callable[[], float] = time.monotonic,
    concurrency: int = 1,
    connect_factory: Callable[[], AbstractContextManager[psycopg.Connection]] | None = None,
) -> int:
    """Claim and run jobs; returns how many were processed (successfully or not).

    A RateLimitedError requeues the job without using an attempt and pauses the loop that hit
    it (exponential cooldown, reset by the next success). When `max_cooldowns` cooldowns were
    already taken, raises MaxCooldownsReached instead of pausing again.

    With `concurrency` > 1 and a `connect_factory`, that many loops run in threads, each on
    its own connection (the first uses `conn`); claiming stays `FOR UPDATE SKIP LOCKED`, so no
    job runs twice. Use it only for API transcript providers: yt-dlp needs the politeness delay.
    """
    shared = _Shared(next_check=clock())
    loop = functools.partial(
        _job_loop,
        deps=deps,
        shared=shared,
        once=once,
        max_jobs=max_jobs,
        kinds=kinds or DEFAULT_KINDS,
        poll_s=poll_s,
        max_cooldowns=max_cooldowns,
        sync_check_s=sync_check_s,
        sync_interval_h=sync_interval_h,
        clock=clock,
    )
    if concurrency <= 1 or connect_factory is None:
        loop(conn)
        return shared.started
    errors: list[BaseException] = []

    def thread_main(index: int) -> None:
        try:
            if index == 0:
                loop(conn)
            else:
                with connect_factory() as own:
                    loop(own)
        except BaseException as e:  # surfaced after the others stop
            errors.append(e)
            shared.stop.set()

    threads = [
        threading.Thread(target=thread_main, args=(i,), name=f"ingest-{i}")
        for i in range(concurrency)
    ]
    for t in threads:
        t.start()
    try:
        for t in threads:
            t.join()
    except KeyboardInterrupt:
        shared.stop.set()
        raise
    if errors:
        raise errors[0]
    return shared.started


def _job_loop(
    conn: psycopg.Connection,
    *,
    deps: Deps,
    shared: _Shared,
    once: bool,
    max_jobs: int | None,
    kinds: list[str],
    poll_s: float,
    max_cooldowns: int | None,
    sync_check_s: float | None,
    sync_interval_h: int,
    clock: Callable[[], float],
) -> None:
    cfg = deps.config
    while not shared.stop.is_set():
        with shared.lock:
            if max_jobs is not None and shared.started >= max_jobs:
                return
            shared.started += 1  # reserve a slot before claiming so max_jobs is never exceeded
            due_check = sync_check_s is not None and clock() >= shared.next_check
            if due_check:
                shared.next_check = clock() + sync_check_s
        if due_check and SYNC_SOURCE in kinds:
            due = enqueue_due_syncs(conn, deps.now(), sync_interval_h)
            if due:
                log.info("queued %d due source sync(s)", due)
        job = claim_next(conn, kinds)
        if job is None:
            with shared.lock:
                shared.started -= 1
            if once:
                return
            deps.sleep(poll_s)
            continue
        try:
            if job.kind == SYNC_SOURCE:  # YouTube listings: serial, they have no politeness delay
                with shared.sync_lock:
                    _handle(conn, deps, job)
            else:
                _handle(conn, deps, job)
            queue.complete(conn, job.id)
            with shared.lock:
                shared.consecutive = 0
        except BudgetExhausted:
            resume = next_month_start(deps.now())
            requeue(conn, job.id, error=BUDGET_PAUSED_ERROR, run_at=resume)
            log.warning(
                "job %s paused until %s: %s", job.id, resume.isoformat(), BUDGET_PAUSED_ERROR
            )
        except ProvidersBusy as e:  # no spent month, no 429: back off briefly, no cooldown
            requeue(conn, job.id, BUSY_RETRY_S, str(e))
        except RateLimitedError as e:
            requeue(conn, job.id, 0, str(e))
            with shared.lock:
                if max_cooldowns is not None and shared.cooldowns >= max_cooldowns:
                    log.error(
                        "rate limited again after %d cooldown(s); giving up", shared.cooldowns
                    )
                    shared.stop.set()
                    raise MaxCooldownsReached(shared.started, shared.cooldowns) from e
                shared.consecutive += 1
                shared.cooldowns += 1
                consecutive = shared.consecutive
            pause = cooldown_s(cfg, consecutive)
            resume = datetime.now(UTC) + timedelta(seconds=pause)
            log.warning(
                "rate limited (429): cooling down %.0f s, resuming at %s",
                pause,
                resume.isoformat(timespec="seconds"),
            )
            deps.sleep(pause)
        except Exception as e:
            log.exception("job %s (%s) failed", job.id, job.kind)
            retry_in = cfg.retry_base_s * 2 ** (job.attempts - 1)
            queue.fail(conn, job.id, str(e), retry_in, cfg.max_attempts)
