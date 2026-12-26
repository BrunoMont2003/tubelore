"""Ingestion jobs: sync_source and the per-video ingest_video state machine."""

import logging
import os
import random
import threading
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any

import numpy as np
import psycopg
from psycopg.types.json import Jsonb
from tubelore_core import queue
from tubelore_core.embeddings import Embedder
from tubelore_core.models import VideoState

from tubelore_worker.captions import base_lang
from tubelore_worker.chunking import chunk_segments
from tubelore_worker.sponsorblock import SponsorBlockClient, strip_sponsors
from tubelore_worker.transcripts import YtDlpTranscripts
from tubelore_worker.youtube import (
    CaptionFetcher,
    ListedVideo,
    Listing,
    RateLimitedError,
    SourceRef,
    VideoInfo,
    VideoLister,
    is_rate_limited,
    keep_listed,
)

log = logging.getLogger(__name__)

SYNC_SOURCE = "sync_source"
INGEST_VIDEO = "ingest_video"
_DONE_STATES = (VideoState.INDEXED, VideoState.NO_CAPTIONS)

DEFAULT_MAX_VIDEOS_PER_USER = 300
DEFAULT_DAILY_MESSAGES = 20
UNLIMITED = 2147483647  # int4 max, stored in user_limits to mean "no limit"
DEFAULT_TRANSCRIPT_MONTHLY_LIMIT = 100
DEFAULT_INGEST_CONCURRENCY = 4  # videos in flight with API transcript providers
DEFAULT_SYNC_INTERVAL_HOURS = 24
DEFAULT_SYNC_CHECK_SECONDS = 600
BUDGET_PAUSED_ERROR = "monthly transcript budget reached"


def _env_int(name: str, default: int, *, minimum: int = 0) -> int:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    try:
        value = int(raw)
    except ValueError:
        value = minimum - 1
    if value < minimum:
        kind = "a positive" if minimum > 0 else "a non-negative"
        raise ValueError(f"{name} must be {kind} integer, got {raw!r}")
    return value


def transcript_monthly_limit() -> int:
    """Paid transcript requests allowed per UTC month (env TRANSCRIPT_MONTHLY_LIMIT; 0 = none)."""
    return _env_int("TRANSCRIPT_MONTHLY_LIMIT", DEFAULT_TRANSCRIPT_MONTHLY_LIMIT)


def sync_interval_hours() -> int:
    """Hours before a channel/playlist is listed again (env SYNC_INTERVAL_HOURS)."""
    return _env_int("SYNC_INTERVAL_HOURS", DEFAULT_SYNC_INTERVAL_HOURS, minimum=1)


def sync_check_seconds() -> int:
    """Seconds between scheduler checks in `run` (env SYNC_CHECK_SECONDS)."""
    return _env_int("SYNC_CHECK_SECONDS", DEFAULT_SYNC_CHECK_SECONDS, minimum=1)


def default_max_videos() -> int:
    """Video limit when `user_limits.max_videos` is unset (env MAX_VIDEOS_PER_USER)."""
    return _env_int("MAX_VIDEOS_PER_USER", DEFAULT_MAX_VIDEOS_PER_USER)


def default_daily_messages() -> int:
    """Daily question limit when unset (env DAILY_MESSAGE_LIMIT, same as the gateway)."""
    return _env_int("DAILY_MESSAGE_LIMIT", DEFAULT_DAILY_MESSAGES)


@dataclass
class WorkerConfig:
    chunk_target_s: float = 60.0
    chunk_overlap_s: float = 10.0
    embed_batch: int = 16
    request_delay_s: float = 2.0
    delay_jitter: float = 0.3  # +/- fraction applied to every politeness delay
    max_attempts: int = 3
    retry_base_s: float = 60.0
    cooldown_start_s: float = 600.0  # runner pause after the first consecutive 429
    cooldown_factor: float = 2.0
    cooldown_cap_s: float = 7200.0
    transcript_monthly_limit: int = DEFAULT_TRANSCRIPT_MONTHLY_LIMIT  # paid providers only


class BudgetExhausted(Exception):
    """This month's paid-transcript budget is spent; the job waits for the next month."""


class ProvidersBusy(Exception):
    """Quota looked full only because other threads hold reservations: retry shortly."""


@dataclass
class Deps:
    lister: VideoLister
    fetcher: CaptionFetcher
    sponsorblock: SponsorBlockClient
    embedder: Embedder
    config: WorkerConfig
    sleep: Any = time.sleep
    uniform: Any = random.uniform
    transcripts: Any = None  # TranscriptProvider; None = download YouTube's track via yt-dlp
    oembed: Any = None  # OEmbedClient for the original title when the provider skips yt-dlp
    now: Callable[[], datetime] = lambda: datetime.now(UTC)  # injectable for tests
    # One local model shared by the ingest threads: CPU-bound, so calls take turns
    embed_lock: Any = field(default_factory=threading.Lock)

    def polite_sleep(self) -> None:
        """Sleep the configured request delay with random jitter (no-op when disabled)."""
        cfg = self.config
        if cfg.request_delay_s > 0:
            j = cfg.delay_jitter
            self.sleep(cfg.request_delay_s * self.uniform(1 - j, 1 + j))


def _month_start(now: datetime) -> datetime:
    return now.astimezone(UTC).replace(day=1, hour=0, minute=0, second=0, microsecond=0)


def next_month_start(now: datetime) -> datetime:
    """Day 1 of the next UTC month at 00:05, when a spent paid-transcript budget resets."""
    first = _month_start(now)
    following = (
        first.replace(year=first.year + 1, month=1)
        if first.month == 12
        else first.replace(month=first.month + 1)
    )
    return following.replace(minute=5)


def reserve_transcript(conn: psycopg.Connection, provider: str, limit: int, now: datetime) -> bool:
    """Atomically count one paid request for the current UTC month while under `limit`.

    One statement, so two workers at the edge cannot both take the last unit.
    """
    row = conn.execute(
        """
        insert into transcript_usage (month, provider, requests)
        select %(month)s, %(provider)s, 1 where %(limit)s > 0
        on conflict (month, provider) do update set requests = transcript_usage.requests + 1
          where transcript_usage.requests < %(limit)s
        returning requests
        """,
        {"month": _month_start(now).date(), "provider": provider, "limit": limit},
    ).fetchone()
    return row is not None


def release_transcript(conn: psycopg.Connection, provider: str, now: datetime) -> None:
    """Give back a unit reserved for a call the provider did not bill."""
    conn.execute(
        "update transcript_usage set requests = requests - 1 "
        "where month = %s and provider = %s and requests > 0",
        (_month_start(now).date(), provider),
    )


def transcripts_used(conn: psycopg.Connection, provider: str, now: datetime) -> int:
    row = conn.execute(
        "select requests from transcript_usage where month = %s and provider = %s",
        (_month_start(now).date(), provider),
    ).fetchone()
    return row[0] if row else 0


def paused_videos(conn: psycopg.Connection) -> int:
    """Pending videos whose queued ingest job waits for the next month's budget."""
    return conn.execute(
        """
        select count(distinct v.id) from jobs j
        join videos v on v.id::text = j.payload ->> 'video_id'
        where j.kind = %s and j.state = 'queued' and j.last_error = %s and v.state = 'pending'
        """,
        (INGEST_VIDEO, BUDGET_PAUSED_ERROR),
    ).fetchone()[0]


def create_workspace(conn: psycopg.Connection, name: str, owner_id: str | None = None) -> str:
    row = conn.execute(
        "insert into workspaces (name, owner_id) values (%s, %s) returning id", (name, owner_id)
    )
    return str(row.fetchone()[0])


def normalize_email(raw: str) -> str:
    """Trim + lowercase, the form stored in `invites` and `users`."""
    email = raw.strip().lower()
    if not email or "@" not in email:
        raise ValueError("invalid email: expected an address like name@example.com")
    return email


def add_invite(conn: psycopg.Connection, email: str) -> None:
    conn.execute("insert into invites (email) values (%s) on conflict do nothing", (email,))


def remove_invite(conn: psycopg.Connection, email: str) -> bool:
    return conn.execute("delete from invites where email = %s", (email,)).rowcount > 0


def list_invites(conn: psycopg.Connection) -> list[str]:
    return [r[0] for r in conn.execute("select email from invites order by email")]


def user_id_for_email(conn: psycopg.Connection, email: str) -> str:
    row = conn.execute("select id from users where email = %s", (email,)).fetchone()
    if not row:
        raise LookupError(f"no user with email {email}: they must sign in once first")
    return str(row[0])


def _parse_limit(option: str, raw: str, *, unlimited: bool) -> int | None:
    """`default` -> None (use the default), `unlimited` -> UNLIMITED, else 0..UNLIMITED."""
    text = raw.strip().lower()
    if text == "default":
        return None
    if unlimited and text == "unlimited":
        return UNLIMITED
    allowed = (
        "a whole number, 'default' or 'unlimited'" if unlimited else ("a whole number or 'default'")
    )
    try:
        value = int(text)
    except ValueError:
        value = -1
    if not 0 <= value <= UNLIMITED or not text.isdigit():
        raise ValueError(f"invalid {option} value {raw!r}: expected {allowed}")
    return value


def parse_messages_limit(raw: str) -> int | None:
    return _parse_limit("--messages", raw, unlimited=False)


def parse_videos_limit(raw: str) -> int | None:
    return _parse_limit("--videos", raw, unlimited=True)


def quota_report(conn: psycopg.Connection, email: str) -> tuple[tuple[int, int], tuple[int, int]]:
    """((questions used today UTC, limit), (videos requested, limit)) for the user."""
    user_id = user_id_for_email(conn, email)
    limits = conn.execute(
        "select daily_messages, max_videos from user_limits where user_id = %s", (user_id,)
    ).fetchone() or (None, None)
    asked = conn.execute(
        "select coalesce(sum(messages), 0) from daily_usage "
        "where user_id = %s and day = (now() at time zone 'utc')::date",
        (user_id,),
    ).fetchone()[0]
    videos = conn.execute(
        "select count(*) from videos where requested_by = %s", (user_id,)
    ).fetchone()[0]
    messages_limit = default_daily_messages() if limits[0] is None else limits[0]
    videos_limit = default_max_videos() if limits[1] is None else limits[1]
    return (int(asked), messages_limit), (videos, videos_limit)


def set_quota(
    conn: psycopg.Connection,
    email: str,
    messages: tuple[int | None] | None,
    videos: tuple[int | None] | None,
) -> tuple[int | None, int | None]:
    """Upsert the user's limits; an omitted (None) side keeps its stored value.

    Each side is a 1-tuple so that "not given" (None) differs from "reset to default" ((None,)).
    """
    user_id = user_id_for_email(conn, email)
    conn.execute(
        """
        insert into user_limits (user_id, daily_messages, max_videos)
        values (%(u)s, %(m)s, %(v)s)
        on conflict (user_id) do update set
          daily_messages = case when %(sm)s then excluded.daily_messages
                                else user_limits.daily_messages end,
          max_videos = case when %(sv)s then excluded.max_videos else user_limits.max_videos end,
          updated_at = now()
        """,
        {
            "u": user_id,
            "m": messages[0] if messages else None,
            "v": videos[0] if videos else None,
            "sm": messages is not None,
            "sv": videos is not None,
        },
    )
    return conn.execute(
        "select daily_messages, max_videos from user_limits where user_id = %s", (user_id,)
    ).fetchone()


def assign_workspace(conn: psycopg.Connection, workspace_id: str, email: str) -> None:
    """Make the user with `email` the workspace owner."""
    user_id = user_id_for_email(conn, email)
    try:
        uuid.UUID(workspace_id)
    except ValueError:
        raise LookupError(f"workspace not found: {workspace_id}") from None
    updated = conn.execute(
        "update workspaces set owner_id = %s where id = %s", (user_id, workspace_id)
    ).rowcount
    if not updated:
        raise LookupError(f"workspace not found: {workspace_id}")


def _enqueue_unique(conn: psycopg.Connection, kind: str, key: str, value: str, payload: dict):
    """Enqueue unless an identical job is already queued or running."""
    pending = conn.execute(
        "select 1 from jobs where kind = %s and payload ->> %s = %s "
        "and state in ('queued', 'running') limit 1",
        (kind, key, value),
    ).fetchone()
    if pending:
        return None
    return queue.enqueue(conn, kind, payload)


def add_source(conn: psycopg.Connection, workspace_id: str, source: SourceRef) -> str:
    """Insert the source (idempotent on its unique key) and queue a sync."""
    if not conn.execute("select 1 from workspaces where id = %s", (workspace_id,)).fetchone():
        raise LookupError(f"workspace not found: {workspace_id}")
    with conn.transaction():
        source_id = str(
            conn.execute(
                """
                insert into sources (workspace_id, kind, youtube_ref) values (%s, %s, %s)
                on conflict (workspace_id, kind, youtube_ref)
                  do update set youtube_ref = excluded.youtube_ref
                returning id
                """,
                (workspace_id, source.kind, source.ref),
            ).fetchone()[0]
        )
        _enqueue_unique(conn, SYNC_SOURCE, "source_id", source_id, {"source_id": source_id})
    return source_id


def _remaining_videos(conn: psycopg.Connection, owner_id: str) -> int:
    """How many new videos the owner may still request. Call under `_lock_owner`."""
    limit, used = conn.execute(
        """
        select (select max_videos from user_limits where user_id = %(o)s),
               (select count(*) from videos where requested_by = %(o)s)
        """,
        {"o": owner_id},
    ).fetchone()
    return max((default_max_videos() if limit is None else limit) - used, 0)


def _lock_owner(conn: psycopg.Connection, owner_id: str) -> None:
    """Serialize video-quota decisions of one owner until the transaction ends.

    Two syncs of the same owner (different sources) would otherwise both read the same count
    and together overshoot the limit. A transaction-level advisory lock keyed on the owner
    makes the count + insert atomic per owner without locking `users` (which auth and the
    gateway write to) and without blocking other owners or readers.
    """
    conn.execute(
        "select pg_advisory_xact_lock(hashtextextended('tubelore:video_quota:' || %s, 0))",
        (owner_id,),
    )


def sync_source(conn: psycopg.Connection, deps: Deps, source_id: str) -> int:
    """Upsert the source's videos and queue ingestion; returns jobs enqueued.

    For a source whose workspace has an owner, videos already in `videos` are linked for free;
    new ones are created (`requested_by` = owner) only while the owner is under their video
    limit, in listing order. The rest are left out and counted in `sources.skipped_videos`.
    Ownerless sources (CLI/legacy) are uncapped.
    """
    row = conn.execute(
        "select s.kind, s.youtube_ref, w.owner_id from sources s "
        "join workspaces w on w.id = s.workspace_id where s.id = %s",
        (source_id,),
    ).fetchone()
    if not row:
        raise LookupError(f"source not found: {source_id}")
    source = SourceRef(row[0], row[1])
    owner_id = str(row[2]) if row[2] else None
    if source.kind == "video":
        listing = Listing(None, None, [ListedVideo(source.ref, None, None)])
        videos = listing.videos
    else:
        try:
            listing = deps.lister.list_videos(source)
        except Exception as e:
            if is_rate_limited(e) and not isinstance(e, RateLimitedError):
                raise RateLimitedError(str(e)) from e
            raise
        videos = [v for v in listing.videos if keep_listed(v)]
    enqueued = 0
    skipped = 0
    new_videos = 0
    with conn.transaction():
        remaining = None
        if owner_id:
            _lock_owner(conn, owner_id)
            remaining = _remaining_videos(conn, owner_id)
        for v in videos:
            if remaining is not None and remaining <= 0:
                exists = conn.execute(
                    "select 1 from videos where youtube_id = %s", (v.youtube_id,)
                ).fetchone()
                if not exists:
                    skipped += 1
                    continue
            video_id, state, created = conn.execute(
                """
                insert into videos (youtube_id, title, duration_s, channel_youtube_id, requested_by)
                values (%s, %s, %s, %s, %s)
                on conflict (youtube_id) do update set
                  title = coalesce(videos.title, excluded.title),
                  duration_s = coalesce(videos.duration_s, excluded.duration_s),
                  channel_youtube_id = coalesce(
                    videos.channel_youtube_id, excluded.channel_youtube_id)
                returning id, state, (xmax = 0)
                """,
                (
                    v.youtube_id,
                    v.title,
                    v.duration_s,
                    listing.youtube_id if source.kind == "channel" else None,
                    owner_id,
                ),
            ).fetchone()
            if created:
                new_videos += 1
                if remaining is not None:
                    remaining -= 1
            conn.execute(
                "insert into source_videos (source_id, video_id) values (%s, %s) "
                "on conflict do nothing",
                (source_id, video_id),
            )
            # failed videos wait for `tubelore-worker retry`: re-queueing them daily would
            # keep spending paid transcript credits on videos that keep failing
            if state not in _DONE_STATES and state != VideoState.FAILED:
                payload = {"video_id": str(video_id), "youtube_id": v.youtube_id}
                if _enqueue_unique(conn, INGEST_VIDEO, "video_id", str(video_id), payload):
                    enqueued += 1
        conn.execute(
            "update sources set title = coalesce(%s, title), "
            "youtube_id = coalesce(%s, youtube_id), "
            "skipped_videos = %s, last_synced_at = now() where id = %s",
            (listing.title, listing.youtube_id, skipped, source_id),
        )
    log.info("synced source %s: %d new videos, %d skipped", source_id, new_videos, skipped)
    return enqueued


RATE_LIMITED_ERROR = "rate limited, will retry"


def ingest_video(conn: psycopg.Connection, deps: Deps, video_id: str) -> None:
    """Run the whole state machine for one video; on error mark it failed and re-raise.

    A 429 is not the video's fault: it goes back to `pending` without counting an attempt
    and surfaces as RateLimitedError so the runner can cool down.
    """
    try:
        _ingest(conn, deps, video_id)
    except BudgetExhausted:
        raise  # not the video's fault: it stays pending and the runner reschedules the job
    except Exception as e:
        if is_rate_limited(e):
            conn.execute(
                "update videos set state = 'pending', error = %s, updated_at = now() where id = %s",
                (RATE_LIMITED_ERROR, video_id),
            )
            if isinstance(e, RateLimitedError):
                raise
            raise RateLimitedError(str(e)) from e
        conn.execute(
            "update videos set state = 'failed', error = %s, attempts = attempts + 1, "
            "updated_at = now() where id = %s",
            (str(e), video_id),
        )
        raise


def _set_state(conn: psycopg.Connection, video_id: str, state: VideoState) -> None:
    conn.execute(
        "update videos set state = %s, error = null, updated_at = now() where id = %s",
        (state.value, video_id),
    )


def _info_without_ytdlp(
    conn: psycopg.Connection, deps: Deps, video_id: str, youtube_id: str
) -> VideoInfo:
    """VideoInfo from the row stored at sync time plus oEmbed's original title.

    YouTube blocks yt-dlp per-video extraction from cloud IPs, so the providers that do not
    need it get title/duration from the flat listing; `published_at` stays unknown.
    """
    title, duration_s, language = conn.execute(
        "select title, duration_s, language from videos where id = %s", (video_id,)
    ).fetchone()
    if deps.oembed is not None:
        try:
            title = deps.oembed.title(youtube_id) or title
        except Exception as e:  # oEmbed is a nicety: the listing title is good enough
            log.warning("oembed failed for %s: %s", youtube_id, e)
    return VideoInfo(youtube_id, title, None, duration_s, language, None)


def _store_transcript_facts(conn: psycopg.Connection, video_id: str, transcript: Any) -> None:
    """Language from the transcript and, when still unknown, the duration from its last segment."""
    conn.execute(
        "update videos set language = coalesce(%s, language), "
        "duration_s = coalesce(duration_s, %s), updated_at = now() where id = %s",
        (
            base_lang(transcript.lang) if transcript.lang else None,
            round(max(s.end for s in transcript.segments)),
            video_id,
        ),
    )


def _ingest(conn: psycopg.Connection, deps: Deps, video_id: str) -> None:
    cfg = deps.config
    row = conn.execute("select youtube_id from videos where id = %s", (video_id,)).fetchone()
    if not row:
        raise LookupError(f"video not found: {video_id}")
    youtube_id = row[0]
    provider = deps.transcripts or YtDlpTranscripts(deps.fetcher, deps.polite_sleep)
    paid = bool(getattr(provider, "paid", False))
    budgeted = bool(getattr(provider, "budgeted", False))  # a chain with per-provider budgets
    limit = cfg.transcript_monthly_limit
    if budgeted:
        provider.check(conn, deps.now())  # BudgetExhausted / RateLimitedError, before any request
    elif paid and transcripts_used(conn, provider.name, deps.now()) >= limit:
        raise BudgetExhausted(BUDGET_PAUSED_ERROR)  # before any request, paid or not

    if getattr(provider, "needs_info", True):
        deps.polite_sleep()  # politeness toward YouTube only; API providers have no such need
        info = deps.fetcher.fetch_info(youtube_id)
    else:
        info = _info_without_ytdlp(conn, deps, video_id, youtube_id)
    conn.execute(
        """
        update videos set title = coalesce(%s, title), published_at = coalesce(%s, published_at),
          duration_s = coalesce(%s, duration_s), language = %s,
          channel_youtube_id = coalesce(%s, channel_youtube_id), updated_at = now()
        where id = %s
        """,
        (
            info.title,
            info.published_at,
            info.duration_s,
            base_lang(info.language) if info.language else None,
            info.channel_id,
            video_id,
        ),
    )

    if budgeted:
        transcript = provider.fetch_budgeted(conn, info, deps.now())
    else:
        if paid and not reserve_transcript(conn, provider.name, limit, deps.now()):
            raise BudgetExhausted(BUDGET_PAUSED_ERROR)  # another worker took the last unit
        transcript = provider.fetch(info)
    if transcript is not None and transcript.segments and not getattr(provider, "needs_info", True):
        _store_transcript_facts(conn, video_id, transcript)
    if transcript is None or not transcript.segments:
        # extension point: a Whisper fallback would transcribe here
        _set_state(conn, video_id, VideoState.NO_CAPTIONS)
        return
    segments = transcript.segments
    _set_state(conn, video_id, VideoState.CAPTIONS)

    segments = strip_sponsors(segments, deps.sponsorblock.skip_segments(youtube_id))
    if not segments:
        _set_state(conn, video_id, VideoState.NO_CAPTIONS)
        return
    _set_state(conn, video_id, VideoState.CLEANED)

    language = base_lang(info.language) if info.language else base_lang(transcript.lang or "und")
    chunks = chunk_segments(
        segments,
        video_id=str(video_id),
        language=language,
        target_s=cfg.chunk_target_s,
        overlap_s=cfg.chunk_overlap_s,
    )
    vectors: list[list[float]] = []
    with deps.embed_lock:
        for i in range(0, len(chunks), cfg.embed_batch):
            batch = chunks[i : i + cfg.embed_batch]
            vectors.extend(deps.embedder.embed_documents([c.text for c in batch]))

    with conn.transaction():
        conn.execute("delete from chunks where video_id = %s", (video_id,))
        rows = [
            (
                video_id,
                c.ord,
                c.start_s,
                c.end_s,
                c.text,
                Jsonb([{"start": s.start, "end": s.end, "text": s.text} for s in c.segments]),
                c.language,
                np.asarray(vec, dtype=np.float32),
            )
            for c, vec in zip(chunks, vectors, strict=True)
        ]
        with conn.cursor() as cur:  # one batched round trip instead of a statement per chunk
            cur.executemany(
                "insert into chunks (video_id, ord, start_s, end_s, text, segments, language, "
                "embedding) values (%s, %s, %s, %s, %s, %s, %s, %s)",
                rows,
            )
        _set_state(conn, video_id, VideoState.INDEXED)


def retry_failed(
    conn: psycopg.Connection, workspace_id: str, only_rate_limited: bool = False
) -> int:
    """Requeue the workspace's failed ingest jobs and reset their videos; returns the count.

    One job per video (the latest failed one); videos already done or with a queued/running
    job are skipped, so repeating the call never duplicates work.
    """
    if not conn.execute("select 1 from workspaces where id = %s", (workspace_id,)).fetchone():
        raise LookupError(f"workspace not found: {workspace_id}")
    rows = conn.execute(
        """
        select distinct on (v.id) j.id, v.id, j.last_error
        from jobs j
        join videos v on v.id::text = j.payload ->> 'video_id'
        join source_videos sv on sv.video_id = v.id
        join sources s on s.id = sv.source_id
        where j.kind = %s and j.state = 'failed' and s.workspace_id = %s
          and v.state <> all(%s)
          and not exists (
            select 1 from jobs q where q.kind = %s and q.state in ('queued', 'running')
              and q.payload ->> 'video_id' = v.id::text)
        order by v.id, j.id desc
        """,
        (INGEST_VIDEO, workspace_id, [s.value for s in _DONE_STATES], INGEST_VIDEO),
    ).fetchall()
    requeued = 0
    with conn.transaction():
        for job_id, video_id, last_error in rows:
            if only_rate_limited and not (last_error and _is_429_text(last_error)):
                continue
            conn.execute(
                "update jobs set state = 'queued', attempts = 0, run_after = now(), "
                "locked_at = null, updated_at = now() where id = %s",
                (job_id,),
            )
            conn.execute(
                "update videos set state = 'pending', error = null, attempts = 0, "
                "updated_at = now() where id = %s",
                (video_id,),
            )
            requeued += 1
    return requeued


def _is_429_text(text: str) -> bool:
    return is_rate_limited(Exception(text))
