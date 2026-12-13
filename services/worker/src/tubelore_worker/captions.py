import re
from typing import Any

from tubelore_core.models import Segment

from tubelore_worker.youtube import CaptionTrack, VideoInfo

# A lone bracketed tag ([Music], [Música], (applause)) or musical notes only.
_NOISE = re.compile(r"^(?:[\[(][^\])]*[\])]|[♪♫\s]+)$")


def base_lang(lang: str) -> str:
    return lang.split("-")[0].lower()


def parse_json3(data: dict[str, Any]) -> list[Segment]:
    segments = []
    for ev in data.get("events") or []:
        raw = "".join(s.get("utf8", "") for s in ev.get("segs") or [])
        text = " ".join(raw.split())
        if not text or _NOISE.match(text):
            continue
        start = ev.get("tStartMs", 0)
        segments.append(Segment(start / 1000, (start + ev.get("dDurationMs", 0)) / 1000, text))
    return segments


def select_track(info: VideoInfo) -> CaptionTrack | None:
    """Creator subs in the original language, else the original auto track; never translations.

    Extension point: when this returns None the video becomes `no_captions`; a Whisper
    fallback would hook in right there (see pipeline._ingest).
    """
    if not info.language:
        return None
    lang = base_lang(info.language)
    creator = [t for t in info.tracks if t.kind == "creator" and base_lang(t.lang) == lang]
    creator.sort(key=lambda t: t.lang != info.language)
    if creator:
        return creator[0]
    for t in info.tracks:
        if t.kind == "auto" and t.lang == f"{lang}-orig":
            return t
    return None
