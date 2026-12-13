from dataclasses import dataclass
from datetime import datetime
from typing import Any

import psycopg
from psycopg.types.json import Jsonb


@dataclass(frozen=True)
class Job:
    id: int
    kind: str
    payload: dict[str, Any]
    attempts: int


def enqueue(
    conn: psycopg.Connection, kind: str, payload: dict[str, Any], run_after: datetime | None = None
) -> int:
    row = conn.execute(
        "insert into jobs (kind, payload, run_after) values (%s, %s, coalesce(%s, now())) "
        "returning id",
        (kind, Jsonb(payload), run_after),
    ).fetchone()
    return row[0]


# A running job not finished within this window is assumed abandoned by a crashed worker.
DEFAULT_STALE_AFTER_S = 900


def claim(
    conn: psycopg.Connection, kinds: list[str], stale_after_s: float = DEFAULT_STALE_AFTER_S
) -> Job | None:
    """Atomically take the oldest runnable job of the given kinds, or None.

    Runnable means queued and due, or running with a lock older than `stale_after_s`
    (its worker died without completing or failing it).
    """
    row = conn.execute(
        """
        update jobs set state = 'running', locked_at = now(), updated_at = now(),
               attempts = attempts + 1
        where id = (
          select id from jobs
          where kind = any(%s)
            and ((state = 'queued' and run_after <= now())
                 or (state = 'running'
                     and locked_at < now() - make_interval(secs => %s)))
          order by id for update skip locked limit 1
        )
        returning id, kind, payload, attempts
        """,
        (kinds, stale_after_s),
    ).fetchone()
    return Job(*row) if row else None


def complete(conn: psycopg.Connection, job_id: int) -> None:
    conn.execute(
        "update jobs set state = 'done', locked_at = null, updated_at = now() where id = %s",
        (job_id,),
    )


def fail(
    conn: psycopg.Connection, job_id: int, error: str, retry_in_s: float, max_attempts: int
) -> None:
    """Requeue after `retry_in_s`, or mark failed once attempts reach `max_attempts`."""
    conn.execute(
        """
        update jobs set
          state = case when attempts >= %s then 'failed' else 'queued' end,
          run_after = now() + make_interval(secs => %s),
          last_error = %s, locked_at = null, updated_at = now()
        where id = %s
        """,
        (max_attempts, retry_in_s, error, job_id),
    )
