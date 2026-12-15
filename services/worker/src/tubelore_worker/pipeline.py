"""Ingestion jobs: sync_source and the per-video ingest_video state machine."""

import logging
import time
from dataclasses import dataclass
from typing import Any

import numpy as np
import psycopg
from psycopg.types.json import Jsonb
from tubelore_core import queue
from tubelore_core.embeddings import Embedder
from tubelore_core.models import VideoState

from tubelore_worker.captions import base_lang, parse_json3, select_track
from tubelore_worker.chunking import chunk_segments
from tubelore_worker.sponsorblock import SponsorBlockClient, strip_sponsors
from tubelore_worker.youtube import (
    CaptionFetcher,
    ListedVideo,
    Listing,
    SourceRef,
    VideoLister,
    keep_listed,
)

log = logging.getLogger(__name__)

SYNC_SOURCE = "sync_source"
INGEST_VIDEO = "ingest_video"
_DONE_STATES = (VideoState.INDEXED, VideoState.NO_CAPTIONS)


@dataclass
class WorkerConfig:
    chunk_target_s: float = 60.0
    chunk_overlap_s: float = 10.0
    embed_batch: int = 16
    request_delay_s: float = 2.0
    max_attempts: int = 3
    retry_base_s: float = 60.0


@dataclass
class Deps:
    lister: VideoLister
    fetcher: CaptionFetcher
    sponsorblock: SponsorBlockClient
    embedder: Embedder
    config: WorkerConfig
    sleep: Any = time.sleep


def create_workspace(conn: psycopg.Connection, name: str) -> str:
    row = conn.execute("insert into workspaces (name) values (%s) returning id", (name,))
    return str(row.fetchone()[0])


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


def sync_source(conn: psycopg.Connection, deps: Deps, source_id: str) -> int:
    """Upsert the source's videos and queue ingestion; returns jobs enqueued."""
    row = conn.execute(
        "select kind, youtube_ref from sources where id = %s", (source_id,)
    ).fetchone()
    if not row:
        raise LookupError(f"source not found: {source_id}")
    source = SourceRef(*row)
    if source.kind == "video":
        listing = Listing(None, None, [ListedVideo(source.ref, None, None)])
        videos = listing.videos
    else:
        listing = deps.lister.list_videos(source)
        videos = [v for v in listing.videos if keep_listed(v)]
    enqueued = 0
    with conn.transaction():
        for v in videos:
            video_id, state = conn.execute(
                """
                insert into videos (youtube_id, title, duration_s, channel_youtube_id)
                values (%s, %s, %s, %s)
                on conflict (youtube_id) do update set
                  duration_s = coalesce(videos.duration_s, excluded.duration_s),
                  channel_youtube_id = coalesce(
                    videos.channel_youtube_id, excluded.channel_youtube_id)
                returning id, state
                """,
                (
                    v.youtube_id,
                    v.title,
                    v.duration_s,
                    listing.youtube_id if source.kind == "channel" else None,
                ),
            ).fetchone()
            conn.execute(
                "insert into source_videos (source_id, video_id) values (%s, %s) "
                "on conflict do nothing",
                (source_id, video_id),
            )
            if state not in _DONE_STATES:
                payload = {"video_id": str(video_id), "youtube_id": v.youtube_id}
                if _enqueue_unique(conn, INGEST_VIDEO, "video_id", str(video_id), payload):
                    enqueued += 1
        conn.execute(
            "update sources set title = coalesce(%s, title), "
            "youtube_id = coalesce(%s, youtube_id), "
            "last_synced_at = now() where id = %s",
            (listing.title, listing.youtube_id, source_id),
        )
    return enqueued


def ingest_video(conn: psycopg.Connection, deps: Deps, video_id: str) -> None:
    """Run the whole state machine for one video; on error mark it failed and re-raise."""
    try:
        _ingest(conn, deps, video_id)
    except Exception as e:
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


def _ingest(conn: psycopg.Connection, deps: Deps, video_id: str) -> None:
    cfg = deps.config
    row = conn.execute("select youtube_id from videos where id = %s", (video_id,)).fetchone()
    if not row:
        raise LookupError(f"video not found: {video_id}")
    youtube_id = row[0]
    if cfg.request_delay_s > 0:
        deps.sleep(cfg.request_delay_s)

    info = deps.fetcher.fetch_info(youtube_id)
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

    track = select_track(info)
    if track is None:  # extension point: Whisper fallback would transcribe here
        _set_state(conn, video_id, VideoState.NO_CAPTIONS)
        return
    segments = parse_json3(deps.fetcher.download(track))
    if not segments:
        _set_state(conn, video_id, VideoState.NO_CAPTIONS)
        return
    _set_state(conn, video_id, VideoState.CAPTIONS)

    segments = strip_sponsors(segments, deps.sponsorblock.skip_segments(youtube_id))
    if not segments:
        _set_state(conn, video_id, VideoState.NO_CAPTIONS)
        return
    _set_state(conn, video_id, VideoState.CLEANED)

    language = base_lang(info.language) if info.language else base_lang(track.lang)
    chunks = chunk_segments(
        segments,
        video_id=str(video_id),
        language=language,
        target_s=cfg.chunk_target_s,
        overlap_s=cfg.chunk_overlap_s,
    )
    vectors: list[list[float]] = []
    for i in range(0, len(chunks), cfg.embed_batch):
        batch = chunks[i : i + cfg.embed_batch]
        vectors.extend(deps.embedder.embed_documents([c.text for c in batch]))

    with conn.transaction():
        conn.execute("delete from chunks where video_id = %s", (video_id,))
        for c, vec in zip(chunks, vectors, strict=True):
            conn.execute(
                "insert into chunks (video_id, ord, start_s, end_s, text, segments, language, "
                "embedding) values (%s, %s, %s, %s, %s, %s, %s, %s)",
                (
                    video_id,
                    c.ord,
                    c.start_s,
                    c.end_s,
                    c.text,
                    Jsonb([{"start": s.start, "end": s.end, "text": s.text} for s in c.segments]),
                    c.language,
                    np.asarray(vec, dtype=np.float32),
                ),
            )
        _set_state(conn, video_id, VideoState.INDEXED)
