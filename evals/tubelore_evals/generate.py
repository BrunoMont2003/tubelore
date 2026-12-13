"""Synthetic golden-set generation: one LLM-written question per sampled chunk."""

import random
import re
import time
from collections.abc import Callable
from dataclasses import dataclass

from psycopg.rows import dict_row

from tubelore_evals.dataset import GoldenItem
from tubelore_evals.llm import Completer, RateLimited, call_with_retries

__all__ = [
    "RateLimited",
    "SampledChunk",
    "build_messages",
    "call_with_retries",
    "clean_question",
    "generate_items",
    "sample_chunks",
]

MIN_WORDS = 60
CROSS_LINGUAL_SHARE = 0.3
LANGUAGE_NAMES = {"es": "Spanish", "en": "English"}
OTHER_LANGUAGE = {"es": "en", "en": "es"}

SYSTEM_PROMPT = """\
You write evaluation questions for a retrieval system over video transcripts.
You are given one transcript passage. Write ONE specific, factual question that can be answered \
only from that passage: it must name concrete details (a claim, number, example or step), and it \
must make sense on its own, without mentioning "the passage", "the text" or "the video".
Write the question in the language requested by the user. Reply with the question only: one \
line, no quotes, no label, no answer."""

USER_PROMPT = """\
Question language: {language}

Transcript passage:
{text}"""

_LABEL = re.compile(r"^(?:question|pregunta)\s*:\s*", re.IGNORECASE)


@dataclass(frozen=True)
class SampledChunk:
    id: str
    video_youtube_id: str
    text: str
    start_s: float
    end_s: float
    language: str


def build_messages(chunk_text: str, language_name: str) -> list[dict[str, str]]:
    """The only data sent to the LLM about a chunk is its text."""
    return [
        {"role": "system", "content": SYSTEM_PROMPT},
        {"role": "user", "content": USER_PROMPT.format(language=language_name, text=chunk_text)},
    ]


def clean_question(raw: str) -> str:
    lines = [line.strip() for line in raw.splitlines() if line.strip()]
    if not lines:
        return ""
    question = _LABEL.sub("", lines[0]).strip()
    return question.strip("\"'“”«» ").strip()


_CANDIDATES_SQL = """
select c.id::text as id, v.youtube_id as video
from chunks c
join videos v on v.id = c.video_id
where v.state = 'indexed'
  and c.video_id in (
    select sv.video_id from source_videos sv join sources s on s.id = sv.source_id
    where s.workspace_id = %(workspace_id)s and s.youtube_ref = %(channel)s
  )
  and cardinality(regexp_split_to_array(btrim(c.text), '\\s+')) >= %(min_words)s
order by v.youtube_id, c.ord
"""

_DETAILS_SQL = """
select c.id::text as id, v.youtube_id as video_youtube_id, c.text, c.start_s, c.end_s,
       c.language
from chunks c join videos v on v.id = c.video_id
where c.id = any(%(ids)s::uuid[])
"""


def sample_chunks(
    conn, workspace_id: str, channel: str, n: int, *, seed: int, min_words: int = MIN_WORDS
) -> list[SampledChunk]:
    """Deterministic sample spread across videos: one chunk per video before any video repeats."""
    with conn.cursor(row_factory=dict_row) as cur:
        rows = cur.execute(
            _CANDIDATES_SQL,
            {"workspace_id": workspace_id, "channel": channel, "min_words": min_words},
        ).fetchall()
    by_video: dict[str, list[str]] = {}
    for row in rows:
        by_video.setdefault(row["video"], []).append(row["id"])

    rng = random.Random(f"{seed}:{channel}")
    videos = sorted(by_video)
    rng.shuffle(videos)
    for video in videos:
        rng.shuffle(by_video[video])

    picked: list[str] = []
    depth = 0
    while len(picked) < n and any(len(by_video[v]) > depth for v in videos):
        for video in videos:
            if len(picked) == n:
                break
            if len(by_video[video]) > depth:
                picked.append(by_video[video][depth])
        depth += 1
    if not picked:
        return []

    with conn.cursor(row_factory=dict_row) as cur:
        details = {
            r["id"]: SampledChunk(**r)
            for r in cur.execute(_DETAILS_SQL, {"ids": picked}).fetchall()
        }
    return [details[cid] for cid in picked]


def _channels(conn, workspace_id: str) -> list[str]:
    rows = conn.execute(
        "select youtube_ref from sources where workspace_id = %s and kind = 'channel'"
        " order by youtube_ref",
        (workspace_id,),
    ).fetchall()
    return [r[0] for r in rows]


def generate_items(
    conn,
    workspace_id: str,
    completer: Completer,
    *,
    model: str,
    per_channel: int,
    seed: int,
    delay: float = 1.0,
    retries: int = 4,
    backoff: float = 2.0,
    sleep: Callable[[float], None] = time.sleep,
    channels: list[str] | None = None,
) -> list[GoldenItem]:
    """~70% of each channel's questions in the chunk's language, ~30% in the other (es<->en).

    `channels` limits generation to those source refs (default: every channel source).
    """
    items: list[GoldenItem] = []
    for channel in channels or _channels(conn, workspace_id):
        chunks = sample_chunks(conn, workspace_id, channel, per_channel, seed=seed)
        rng = random.Random(f"{seed}:{channel}:langs")
        cross = set(rng.sample(range(len(chunks)), round(CROSS_LINGUAL_SHARE * len(chunks))))
        slug = channel.lstrip("@").lower()
        for index, chunk in enumerate(chunks):
            lang = OTHER_LANGUAGE[chunk.language] if index in cross else chunk.language
            messages = build_messages(chunk.text, LANGUAGE_NAMES[lang])
            sleep(delay)
            raw = call_with_retries(
                lambda m=messages: completer.complete(model=model, messages=m),
                retries=retries,
                base_delay=backoff,
                sleep=sleep,
            )
            question = clean_question(raw)
            if not question:
                continue
            items.append(
                GoldenItem(
                    id=f"{slug}-{index + 1:03d}",
                    question=question,
                    question_lang=lang,
                    source_channel=channel,
                    expected_video_id=chunk.video_youtube_id,
                    expected_start_s=float(chunk.start_s),
                    expected_end_s=float(chunk.end_s),
                    kind="synthetic",
                    notes=f"chunk {chunk.id}",
                )
            )
    return items
