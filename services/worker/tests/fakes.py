from datetime import UTC, datetime

from tubelore_core.embeddings import FakeEmbedder
from tubelore_worker.pipeline import Deps, WorkerConfig
from tubelore_worker.youtube import CaptionTrack, Listing, SourceRef, VideoInfo


def json3(*lines: tuple[float, float, str]) -> dict:
    return {
        "events": [
            {"tStartMs": int(s * 1000), "dDurationMs": int((e - s) * 1000), "segs": [{"utf8": t}]}
            for s, e, t in lines
        ]
    }


def talk(n: int = 14, step: float = 10.0) -> dict:
    return json3(*((i * step, (i + 1) * step, f"line number {i}") for i in range(n)))


def info(youtube_id="vid00000001", language="en-US", tracks=None, title="Original title"):
    if tracks is None:
        tracks = [CaptionTrack("en-orig", f"http://x/{youtube_id}", "auto")]
    return VideoInfo(
        youtube_id=youtube_id,
        title=title,
        published_at=datetime(2026, 12, 6, tzinfo=UTC),
        duration_s=140,
        language=language,
        channel_id="UCchan",
        tracks=tracks,
    )


class FakeLister:
    def __init__(self, listing: Listing):
        self.listing = listing
        self.calls: list[SourceRef] = []

    def list_videos(self, source: SourceRef) -> Listing:
        self.calls.append(source)
        return self.listing


class FakeFetcher:
    def __init__(self, infos=None, captions=None, fail_download=None):
        self.infos = infos or {}
        self.captions = captions or {}
        self.fail_download = fail_download
        self.info_calls: list[str] = []

    def fetch_info(self, youtube_id):
        self.info_calls.append(youtube_id)
        return self.infos[youtube_id]

    def download(self, track):
        if self.fail_download:
            raise self.fail_download
        return self.captions[track.url]


class FakeSponsorBlock:
    def __init__(self, skips=()):
        self.skips = list(skips)

    def skip_segments(self, youtube_id):
        return self.skips


class CountingEmbedder(FakeEmbedder):
    def __init__(self, fail: Exception | None = None):
        super().__init__()
        self.batches: list[int] = []
        self.fail = fail

    def embed_documents(self, texts):
        if self.fail:
            raise self.fail
        self.batches.append(len(texts))
        return super().embed_documents(texts)


def make_deps(lister=None, fetcher=None, skips=(), embedder=None, **cfg) -> Deps:
    return Deps(
        lister=lister or FakeLister(Listing(None, None, [])),
        fetcher=fetcher or FakeFetcher(),
        sponsorblock=FakeSponsorBlock(skips),
        embedder=embedder or CountingEmbedder(),
        config=WorkerConfig(request_delay_s=0, **cfg),
        sleep=lambda s: None,
    )
