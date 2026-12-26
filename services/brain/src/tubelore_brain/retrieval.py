"""Hybrid retrieval scoped to a workspace: pgvector + full-text, fused with RRF."""

from dataclasses import dataclass, replace
from datetime import datetime
from typing import Any

from psycopg.rows import dict_row
from tubelore_core.embeddings import Embedder

RRF_K = 60

_SCOPE = """
c.video_id in (
  select sv.video_id
  from source_videos sv join sources s on s.id = sv.source_id
  where s.workspace_id = %(workspace_id)s
)
and not exists (
  select 1 from workspace_excluded_videos x
  where x.workspace_id = %(workspace_id)s and x.video_id = c.video_id
)
"""

_COLUMNS = """
c.id::text as id, c.text, c.segments, c.start_s,
v.youtube_id as video_youtube_id, v.title, v.published_at,
(
  select s.title
  from source_videos sv join sources s on s.id = sv.source_id
  where sv.video_id = c.video_id and s.workspace_id = %(workspace_id)s
  order by (s.kind = 'channel') desc, s.created_at, s.id
  limit 1
) as channel
"""

_VECTOR_SQL = f"""
select {_COLUMNS}
from chunks c join videos v on v.id = c.video_id
where {_SCOPE}
order by c.embedding <=> %(embedding)s::vector
limit %(pool)s
"""

# The stored tsv uses a per-language config and the query language is unknown,
# so the query is the OR (`||`) of the three configs.
_KEYWORD_SQL = f"""
with q as (
  select websearch_to_tsquery('spanish', %(query)s)
      || websearch_to_tsquery('english', %(query)s)
      || websearch_to_tsquery('simple', %(query)s) as tsq
)
select {_COLUMNS}
from chunks c join videos v on v.id = c.video_id, q
where {_SCOPE} and c.tsv @@ q.tsq
order by ts_rank(c.tsv, q.tsq) desc, c.id
limit %(pool)s
"""


@dataclass(frozen=True)
class RetrievedChunk:
    id: str
    text: str
    segments: list[dict[str, Any]]
    start_s: float
    video_youtube_id: str
    title: str | None
    published_at: datetime | None
    channel: str | None = None
    vector_rank: int | None = None
    keyword_rank: int | None = None
    score: float = 0.0


def format_date(published_at: datetime | None) -> str:
    """`YYYY-MM-DD` of a video's publication time, or `date unknown`; shown next to every chunk."""
    return published_at.date().isoformat() if published_at else "date unknown"


def rrf_scores(rank_lists: list[list[str]], k: int = RRF_K) -> dict[str, float]:
    """Reciprocal Rank Fusion: score(id) = sum over lists of 1 / (k + rank), rank 1-based."""
    scores: dict[str, float] = {}
    for ids in rank_lists:
        seen: set[str] = set()
        for rank, cid in enumerate(ids, start=1):
            if cid in seen:
                continue
            seen.add(cid)
            scores[cid] = scores.get(cid, 0.0) + 1.0 / (k + rank)
    return scores


def hybrid_search(
    conn,
    embedder: Embedder,
    workspace_id: str,
    query: str,
    k: int = 8,
    pool: int = 30,
) -> list[RetrievedChunk]:
    params = {
        "workspace_id": workspace_id,
        "embedding": embedder.embed_query(query),
        "query": query,
        "pool": pool,
    }
    with conn.cursor(row_factory=dict_row) as cur:
        vector_rows = cur.execute(_VECTOR_SQL, params).fetchall()
        keyword_rows = cur.execute(_KEYWORD_SQL, params).fetchall()

    by_id: dict[str, RetrievedChunk] = {}
    vector_rank: dict[str, int] = {}
    keyword_rank: dict[str, int] = {}
    for ranks, rows in ((vector_rank, vector_rows), (keyword_rank, keyword_rows)):
        for row in rows:
            if row["id"] in ranks:
                continue
            ranks[row["id"]] = len(ranks) + 1
            by_id.setdefault(row["id"], RetrievedChunk(**row))

    scores = rrf_scores([list(vector_rank), list(keyword_rank)])
    ordered = sorted(scores, key=lambda cid: (-scores[cid], cid))[:k]
    return [
        replace(
            by_id[cid],
            vector_rank=vector_rank.get(cid),
            keyword_rank=keyword_rank.get(cid),
            score=scores[cid],
        )
        for cid in ordered
    ]
