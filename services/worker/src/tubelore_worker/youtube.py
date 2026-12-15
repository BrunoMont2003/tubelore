"""YouTube-facing code: ref parsing, listing and metadata/caption fetching (yt-dlp)."""

import re
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any, Protocol
from urllib.parse import parse_qs, urlparse

import httpx
import yt_dlp

_RATE_LIMITED = re.compile(r"(?<![\w-])429(?![\w-])|too many requests", re.IGNORECASE)
_VIDEO_ID = re.compile(r"[A-Za-z0-9_-]{11}")
_YT_HOSTS = {"youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be"}


class RateLimitedError(Exception):
    """YouTube answered 429: an environment condition, never a per-video defect."""


def is_rate_limited(exc: BaseException) -> bool:
    return isinstance(exc, RateLimitedError) or bool(_RATE_LIMITED.search(str(exc)))


@dataclass(frozen=True)
class SourceRef:
    kind: str  # channel | playlist | video
    ref: str  # '@handle', channel id/path, playlist id or video id


@dataclass(frozen=True)
class ListedVideo:
    youtube_id: str
    title: str | None
    duration_s: int | None
    url: str = ""


@dataclass(frozen=True)
class Listing:
    youtube_id: str | None
    title: str | None
    videos: list[ListedVideo]


@dataclass(frozen=True)
class CaptionTrack:
    lang: str  # subtitle key as yt-dlp reports it, e.g. 'es' or 'en-orig'
    url: str
    kind: str  # 'creator' | 'auto'


@dataclass(frozen=True)
class VideoInfo:
    youtube_id: str
    title: str | None
    published_at: datetime | None
    duration_s: int | None
    language: str | None
    channel_id: str | None
    tracks: list[CaptionTrack] = field(default_factory=list)


class VideoLister(Protocol):
    def list_videos(self, source: SourceRef) -> Listing: ...


class CaptionFetcher(Protocol):
    def fetch_info(self, youtube_id: str) -> VideoInfo: ...

    def download(self, track: CaptionTrack) -> dict[str, Any]: ...


def parse_ref(text: str) -> SourceRef:
    """Detect what a user-supplied REF points at."""
    text = text.strip()
    bad = ValueError(f"unrecognized YouTube reference: {text!r}")
    if text.startswith("@") and len(text) > 1 and "/" not in text:
        return SourceRef("channel", text)
    if "://" not in text:
        if _VIDEO_ID.fullmatch(text):
            return SourceRef("video", text)
        if re.fullmatch(r"UC[A-Za-z0-9_-]{22}", text):
            return SourceRef("channel", text)
        if re.fullmatch(r"(PL|UU|OL|FL)[A-Za-z0-9_-]{10,}", text):
            return SourceRef("playlist", text)
        raise bad
    url = urlparse(text)
    if url.hostname not in _YT_HOSTS:
        raise bad
    parts = [p for p in url.path.split("/") if p]
    query = parse_qs(url.query)
    if url.hostname == "youtu.be" and parts and _VIDEO_ID.fullmatch(parts[0]):
        return SourceRef("video", parts[0])
    if parts and parts[0].startswith("@"):
        return SourceRef("channel", parts[0])
    if len(parts) >= 2 and parts[0] == "channel":
        return SourceRef("channel", parts[1])
    if len(parts) >= 2 and parts[0] in ("c", "user"):
        return SourceRef("channel", "/".join(parts[:2]))
    if parts == ["playlist"] and query.get("list"):
        return SourceRef("playlist", query["list"][0])
    if parts == ["watch"] and query.get("v"):
        return SourceRef("video", query["v"][0])
    if (
        len(parts) >= 2
        and parts[0] in ("shorts", "live", "embed")
        and _VIDEO_ID.fullmatch(parts[1])
    ):
        return SourceRef("video", parts[1])
    raise bad


def source_url(source: SourceRef) -> str:
    if source.kind == "playlist":
        return f"https://www.youtube.com/playlist?list={source.ref}"
    if source.kind == "video":
        return f"https://www.youtube.com/watch?v={source.ref}"
    if source.ref.startswith("@"):
        return f"https://www.youtube.com/{source.ref}/videos"
    if source.ref.startswith("UC"):
        return f"https://www.youtube.com/channel/{source.ref}/videos"
    return f"https://www.youtube.com/{source.ref}/videos"


def keep_listed(video: ListedVideo) -> bool:
    """Drop live/upcoming entries (no duration) and Shorts."""
    return video.duration_s is not None and "/shorts/" not in video.url


_QUIET = {"quiet": True, "no_warnings": True, "skip_download": True}


class YtDlpLister:
    """Flat listing: cheap, but titles come back translated to the requester's locale."""

    def list_videos(self, source: SourceRef) -> Listing:
        try:
            with yt_dlp.YoutubeDL({**_QUIET, "extract_flat": True}) as ydl:
                data = ydl.extract_info(source_url(source), download=False)
        except yt_dlp.utils.DownloadError as e:
            raise _classify(e) from e
        videos = [
            ListedVideo(e["id"], e.get("title"), _int(e.get("duration")), e.get("url") or "")
            for e in data.get("entries") or []
            if e and e.get("id")
        ]
        return Listing(data.get("channel_id") or data.get("id"), data.get("title"), videos)


class YtDlpCaptionFetcher:
    """Full extraction: original title/language (the flat listing translates titles)."""

    def __init__(self, http: httpx.Client | None = None):
        self._http = http or httpx.Client(timeout=30, follow_redirects=True)

    def fetch_info(self, youtube_id: str) -> VideoInfo:
        try:
            with yt_dlp.YoutubeDL(_QUIET) as ydl:
                data = ydl.extract_info(
                    f"https://www.youtube.com/watch?v={youtube_id}", download=False
                )
        except yt_dlp.utils.DownloadError as e:
            raise _classify(e) from e
        tracks = _tracks(data.get("subtitles"), "creator") + _tracks(
            data.get("automatic_captions"), "auto"
        )
        ts = data.get("timestamp")
        return VideoInfo(
            youtube_id=youtube_id,
            title=data.get("title"),
            published_at=datetime.fromtimestamp(ts, UTC) if ts else _upload_date(data),
            duration_s=_int(data.get("duration")),
            language=data.get("language"),
            channel_id=data.get("channel_id"),
            tracks=tracks,
        )

    def download(self, track: CaptionTrack) -> dict[str, Any]:
        resp = self._http.get(track.url)
        if resp.status_code == 429:
            raise RateLimitedError(f"HTTP 429 Too Many Requests: {track.url}")
        resp.raise_for_status()
        return resp.json()


def _classify(e: Exception) -> Exception:
    return RateLimitedError(str(e)) if is_rate_limited(e) else e


def _tracks(table: dict | None, kind: str) -> list[CaptionTrack]:
    out = []
    for lang, formats in (table or {}).items():
        for f in formats:
            # tlang= marks a machine-translated rendition: never usable.
            if f.get("ext") == "json3" and "tlang=" not in f.get("url", ""):
                out.append(CaptionTrack(lang, f["url"], kind))
                break
    return out


def _upload_date(data: dict) -> datetime | None:
    d = data.get("upload_date")
    return datetime.strptime(d, "%Y%m%d").replace(tzinfo=UTC) if d else None


def _int(v: Any) -> int | None:
    return int(v) if v is not None else None
