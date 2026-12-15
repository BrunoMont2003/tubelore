from dataclasses import dataclass
from enum import StrEnum


class VideoState(StrEnum):
    PENDING = "pending"
    CAPTIONS = "captions"
    CLEANED = "cleaned"
    INDEXED = "indexed"
    FAILED = "failed"
    NO_CAPTIONS = "no_captions"


@dataclass(frozen=True)
class Segment:
    start: float
    end: float
    text: str


@dataclass(frozen=True)
class Chunk:
    video_id: str
    ord: int
    start_s: float
    end_s: float
    text: str
    segments: list[Segment]
    language: str


@dataclass(frozen=True)
class Citation:
    video_youtube_id: str
    chunk_id: str
    quote: str
    start_s: float
    url: str
