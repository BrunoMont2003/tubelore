import json
import logging
from typing import Protocol

import httpx
from tubelore_core.models import Segment

log = logging.getLogger(__name__)

API = "https://sponsor.ajay.app/api/skipSegments"
CATEGORIES = ["sponsor", "selfpromo", "interaction"]


class SponsorBlockClient(Protocol):
    def skip_segments(self, youtube_id: str) -> list[tuple[float, float]]: ...


class HttpSponsorBlock:
    """Never raises: any failure means 'strip nothing'."""

    def __init__(self, client: httpx.Client | None = None):
        self._client = client or httpx.Client(timeout=10)

    def skip_segments(self, youtube_id: str) -> list[tuple[float, float]]:
        try:
            resp = self._client.get(
                API, params={"videoID": youtube_id, "categories": json.dumps(CATEGORIES)}
            )
            if resp.status_code == 404:
                return []
            resp.raise_for_status()
            return [(float(s["segment"][0]), float(s["segment"][1])) for s in resp.json()]
        except (httpx.HTTPError, ValueError, KeyError, IndexError, TypeError) as e:
            log.warning("sponsorblock unavailable for %s, not stripping: %s", youtube_id, e)
            return []


def strip_sponsors(segments: list[Segment], skips: list[tuple[float, float]]) -> list[Segment]:
    """Drop segments whose midpoint lies inside a skip range (bounds inclusive)."""
    if not skips:
        return segments
    return [s for s in segments if not any(a <= (s.start + s.end) / 2 <= b for a, b in skips)]
