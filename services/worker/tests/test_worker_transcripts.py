import httpx
import pytest
from fakes import FakeFetcher, info, make_deps, talk
from tubelore_core.models import Segment
from tubelore_worker.transcripts import (
    SupadataTranscripts,
    Transcript,
    YtDlpTranscripts,
    make_transcript_provider,
)
from tubelore_worker.youtube import RateLimitedError, VideoInfo


def vinfo(language="es-US"):
    return VideoInfo(
        youtube_id="abc123def45",
        title="T",
        published_at=None,
        duration_s=100,
        language=language,
        channel_id=None,
    )


def supadata(handler):
    seen = []

    def wrapped(request):
        seen.append(request)
        return handler(request)

    client = httpx.Client(transport=httpx.MockTransport(wrapped))
    return SupadataTranscripts("sk-test", http=client), seen


def test_supadata_maps_segments_and_requests_native_original_language():
    body = {
        "content": [
            {"text": "Hola a todos", "offset": 1500, "duration": 2000, "lang": "es"},
            {"text": "  ", "offset": 3500, "duration": 500, "lang": "es"},
            {"text": "[Música]", "offset": 4000, "duration": 1000, "lang": "es"},
            {"text": "bienvenidos", "offset": 5000, "duration": 1250, "lang": "es"},
        ],
        "lang": "es",
        "availableLangs": ["es"],
    }
    provider, seen = supadata(lambda r: httpx.Response(200, json=body))
    result = provider.fetch(vinfo())
    assert result == Transcript(
        segments=[Segment(1.5, 3.5, "Hola a todos"), Segment(5.0, 6.25, "bienvenidos")],
        lang="es",
    )
    req = seen[0]
    assert req.url.host == "api.supadata.ai" and req.url.path == "/v1/transcript"
    assert req.headers["x-api-key"] == "sk-test"
    params = dict(req.url.params)
    assert params["url"] == "https://www.youtube.com/watch?v=abc123def45"
    assert params["mode"] == "native"  # never pay for AI transcription by accident
    assert params["text"] == "false"
    assert params["lang"] == "es"


def test_supadata_omits_lang_when_original_language_unknown():
    provider, seen = supadata(lambda r: httpx.Response(200, json={"content": [], "lang": "en"}))
    assert provider.fetch(vinfo(language=None)) is None
    assert "lang" not in dict(seen[0].url.params)


@pytest.mark.parametrize("status", [206, 404, 403])
def test_supadata_unavailable_transcript_is_none(status):
    provider, _ = supadata(lambda r: httpx.Response(status, json={"error": "x"}))
    assert provider.fetch(vinfo()) is None


def test_supadata_429_is_rate_limited():
    provider, _ = supadata(lambda r: httpx.Response(429, json={"error": "limit-exceeded"}))
    with pytest.raises(RateLimitedError):
        provider.fetch(vinfo())


@pytest.mark.parametrize("status", [401, 500, 202])
def test_supadata_other_statuses_raise_without_leaking_key(status):
    provider, _ = supadata(lambda r: httpx.Response(status, json={"jobId": "j"}))
    with pytest.raises(RuntimeError) as exc:
        provider.fetch(vinfo())
    assert str(status) in str(exc.value) and "sk-test" not in str(exc.value)


def test_ytdlp_provider_wraps_existing_track_selection_and_json3():
    fetcher = FakeFetcher({"vid00000001": info()}, {"http://x/vid00000001": talk()})
    deps = make_deps(fetcher=fetcher)
    provider = YtDlpTranscripts(fetcher, deps.polite_sleep)
    result = provider.fetch(fetcher.fetch_info("vid00000001"))
    assert result is not None and result.segments and result.lang


def test_factory_selects_provider_and_requires_supadata_key():
    fetcher = FakeFetcher()
    assert isinstance(
        make_transcript_provider("ytdlp", None, fetcher, lambda: None), YtDlpTranscripts
    )
    assert isinstance(
        make_transcript_provider("supadata", "sk", fetcher, lambda: None), SupadataTranscripts
    )
    with pytest.raises(ValueError, match="SUPADATA_API_KEY"):
        make_transcript_provider("supadata", "", fetcher, lambda: None)
    with pytest.raises(ValueError, match="unknown"):
        make_transcript_provider("nope", None, fetcher, lambda: None)


class CannedProvider:
    def __init__(self, transcript):
        self.transcript = transcript
        self.calls = []

    def fetch(self, video_info):
        self.calls.append(video_info.youtube_id)
        return self.transcript


class NoDownloadFetcher(FakeFetcher):
    def download(self, track):
        raise AssertionError("caption download must go through the transcript provider")


def _video(conn, yid="vid00000001"):
    return conn.execute(
        "insert into videos (youtube_id) values (%s) returning id", (yid,)
    ).fetchone()[0]


def test_pipeline_uses_configured_transcript_provider(conn):
    from tubelore_worker.pipeline import ingest_video

    segments = [Segment(i * 10.0, (i + 1) * 10.0, f"frase número {i}") for i in range(14)]
    provider = CannedProvider(Transcript(segments, "es"))
    deps = make_deps(fetcher=NoDownloadFetcher({"vid00000001": info(language=None)}))
    deps.transcripts = provider
    vid = _video(conn)
    ingest_video(conn, deps, vid)
    state, language = conn.execute(
        "select state, language from videos where id = %s", (vid,)
    ).fetchone()
    assert state == "indexed" and provider.calls == ["vid00000001"]
    langs = conn.execute("select distinct language from chunks where video_id = %s", (vid,))
    assert langs.fetchall() == [("es",)]  # falls back to the transcript's language


def test_pipeline_provider_without_transcript_marks_no_captions(conn):
    from tubelore_worker.pipeline import ingest_video

    deps = make_deps(fetcher=NoDownloadFetcher({"vid00000001": info()}))
    deps.transcripts = CannedProvider(None)
    vid = _video(conn)
    ingest_video(conn, deps, vid)
    assert conn.execute("select state from videos where id = %s", (vid,)).fetchone() == (
        "no_captions",
    )
