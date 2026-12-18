"""Transcript providers: where a video's timed captions come from.

- `ytdlp` (default, free): downloads YouTube's own caption track. Fine for small libraries,
  but YouTube rate limits caption downloads per IP after ~100+ videos.
- `supadata`: hosted API that fetches the same captions through its own infrastructure, so
  ingestion is fast and parallel. Always called with `mode=native` (existing captions only,
  1 credit per video) so it never bills AI transcription.

Every provider returns segments with real caption timestamps; citations depend on them.
"""

from collections.abc import Callable
from dataclasses import dataclass
from typing import Protocol

import httpx
from tubelore_core.models import Segment

from tubelore_worker.captions import _NOISE, base_lang, parse_json3, select_track
from tubelore_worker.youtube import CaptionFetcher, RateLimitedError, VideoInfo


@dataclass(frozen=True)
class Transcript:
    segments: list[Segment]
    lang: str | None


class TranscriptProvider(Protocol):
    def fetch(self, info: VideoInfo) -> Transcript | None:
        """Timed captions in the video's original language, or None when it has none."""
        ...


class YtDlpTranscripts:
    paid = False

    def __init__(self, fetcher: CaptionFetcher, polite_sleep: Callable[[], None]):
        self.fetcher = fetcher
        self.polite_sleep = polite_sleep

    def fetch(self, info: VideoInfo) -> Transcript | None:
        track = select_track(info)
        if track is None:
            return None
        self.polite_sleep()
        return Transcript(parse_json3(self.fetcher.download(track)), base_lang(track.lang))


class SupadataTranscripts:
    needs_info = False  # works from the video id alone: no yt-dlp per-video extraction
    paid = True  # every request spends a credit: the worker counts it against the monthly budget
    name = "supadata"
    URL = "https://api.supadata.ai/v1/transcript"

    def __init__(self, api_key: str, *, http: httpx.Client | None = None, timeout_s: float = 60):
        self._api_key = api_key
        self._http = http or httpx.Client(timeout=timeout_s)

    def fetch(self, info: VideoInfo) -> Transcript | None:
        params = {
            "url": f"https://www.youtube.com/watch?v={info.youtube_id}",
            "mode": "native",
            "text": "false",
        }
        if info.language:  # prefer the original track over any other available language
            params["lang"] = base_lang(info.language)
        resp = self._http.get(self.URL, params=params, headers={"x-api-key": self._api_key})
        if resp.status_code in (206, 403, 404):  # no captions, restricted, or private/missing
            return None
        if resp.status_code == 429:
            raise RateLimitedError("supadata: rate limited (429)")
        if resp.status_code != 200:  # 202 would mean an AI job, which native mode never starts
            raise RuntimeError(f"supadata: unexpected HTTP {resp.status_code}")
        body = resp.json()
        segments = [
            Segment(
                start=item["offset"] / 1000,
                end=(item["offset"] + item["duration"]) / 1000,
                text=" ".join(item["text"].split()),
            )
            for item in body.get("content") or []
            if item.get("text", "").strip() and not _NOISE.match(item["text"].strip())
        ]
        if not segments:
            return None
        return Transcript(segments, body.get("lang"))


class OEmbedClient(Protocol):
    def title(self, youtube_id: str) -> str | None:
        """The video's original title, or None when unknown."""
        ...


class HttpOEmbed:
    """YouTube oEmbed: free, keyless, and works from cloud IPs (unlike yt-dlp extraction)."""

    URL = "https://www.youtube.com/oembed"

    def __init__(self, *, http: httpx.Client | None = None, timeout_s: float = 5):
        self._http = http or httpx.Client(timeout=timeout_s)

    def title(self, youtube_id: str) -> str | None:
        params = {"url": f"https://www.youtube.com/watch?v={youtube_id}", "format": "json"}
        try:
            resp = self._http.get(self.URL, params=params)
            if resp.status_code != 200:
                return None
            title = resp.json().get("title")
        except (httpx.HTTPError, ValueError, AttributeError):
            return None
        return title.strip() or None if isinstance(title, str) else None


def make_transcript_provider(
    name: str,
    supadata_api_key: str | None,
    fetcher: CaptionFetcher,
    polite_sleep: Callable[[], None],
) -> TranscriptProvider:
    if name == "ytdlp":
        return YtDlpTranscripts(fetcher, polite_sleep)
    if name == "supadata":
        if not supadata_api_key:
            raise ValueError("TRANSCRIPT_PROVIDER=supadata requires SUPADATA_API_KEY")
        return SupadataTranscripts(supadata_api_key)
    raise ValueError(f"unknown TRANSCRIPT_PROVIDER {name!r} (use ytdlp or supadata)")
