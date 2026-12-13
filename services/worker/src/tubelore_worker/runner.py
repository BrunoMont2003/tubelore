import logging
import time

import psycopg
from tubelore_core import queue

from tubelore_worker.pipeline import INGEST_VIDEO, SYNC_SOURCE, Deps, ingest_video, sync_source

log = logging.getLogger(__name__)

DEFAULT_KINDS = [SYNC_SOURCE, INGEST_VIDEO]


def _handle(conn: psycopg.Connection, deps: Deps, job: queue.Job) -> None:
    if job.kind == SYNC_SOURCE:
        sync_source(conn, deps, job.payload["source_id"])
    elif job.kind == INGEST_VIDEO:
        ingest_video(conn, deps, job.payload["video_id"])
    else:
        raise ValueError(f"unknown job kind: {job.kind}")


def run_jobs(
    conn: psycopg.Connection,
    deps: Deps,
    *,
    once: bool = False,
    max_jobs: int | None = None,
    kinds: list[str] | None = None,
    poll_s: float = 5.0,
) -> int:
    """Claim and run jobs; returns how many were processed (successfully or not)."""
    cfg = deps.config
    processed = 0
    while max_jobs is None or processed < max_jobs:
        job = queue.claim(conn, kinds or DEFAULT_KINDS)
        if job is None:
            if once:
                break
            time.sleep(poll_s)
            continue
        processed += 1
        try:
            _handle(conn, deps, job)
            queue.complete(conn, job.id)
        except Exception as e:
            log.exception("job %s (%s) failed", job.id, job.kind)
            retry_in = cfg.retry_base_s * 2 ** (job.attempts - 1)
            queue.fail(conn, job.id, str(e), retry_in, cfg.max_attempts)
    return processed
