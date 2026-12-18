"""T22: on a cloud IP YouTube blocks yt-dlp per-video extraction; Supadata ingest must avoid it."""

from datetime import UTC, datetime

import httpx
import pytest
from fakes import FakeFetcher, FakeLister, info, make_deps, talk
from tubelore_worker import pipeline, runner
from tubelore_worker.pipeline import add_source, create_workspace
from tubelore_worker.transcripts import HttpOEmbed, SupadataTranscripts
from tubelore_worker.youtube import ListedVideo, Listing, SourceRef
from yt_dlp.utils import DownloadError

NOW = datetime(2026, 12, 18, 10, 0, tzinfo=UTC)
BOT = "ERROR: [youtube] x: Sign in to confirm you're not a bot"
YID = "vid00000001"


class BlockedFetcher(FakeFetcher):
    def fetch_info(self, youtube_id):
        self.info_calls.append(youtube_id)
        raise DownloadError(BOT)


class FakeOEmbed:
    def __init__(self, title="Original title", fail: Exception | None = None):
        self.title_ = title
        self.fail = fail
        self.calls: list[str] = []

    def title(self, youtube_id):
        self.calls.append(youtube_id)
        if self.fail:
            raise self.fail
        return self.title_


def supadata(lang="en", n=14):
    requests = []

    def handler(request):
        requests.append(request)
        content = [
            {"text": f"line {i}", "offset": i * 10_000, "duration": 10_000} for i in range(n)
        ]
        body = {"content": content}
        if lang:
            body["lang"] = lang
        return httpx.Response(200, json=body)

    client = httpx.Client(transport=httpx.MockTransport(handler))
    return SupadataTranscripts("sk", http=client), requests


def setup(conn, kind="channel", ref="@x", listing=None, oembed=None, limit=100, **provider_kw):
    ws = create_workspace(conn, "w")
    sid = add_source(conn, ws, SourceRef(kind, ref))
    listing = listing or Listing("UCx", "X", [ListedVideo(YID, "Listing title", 600)])
    deps = make_deps(
        lister=FakeLister(listing), fetcher=BlockedFetcher(), transcript_monthly_limit=limit
    )
    deps.now = lambda: NOW
    deps.transcripts, requests = supadata(**provider_kw)
    deps.oembed = oembed
    pipeline.sync_source(conn, deps, sid)
    return deps, requests


def video(conn):
    return conn.execute(
        "select title, duration_s, language, published_at, state, error from videos"
    ).fetchone()


def usage(conn):
    row = conn.execute("select requests from transcript_usage").fetchone()
    return row[0] if row else 0


def test_sync_stores_listing_title_and_duration(conn):
    setup(conn)
    assert video(conn)[:2] == ("Listing title", 600)


def test_sync_does_not_overwrite_existing_title_and_duration(conn):
    conn.execute(
        "insert into videos (youtube_id, title, duration_s) values (%s, 'Kept', 5)", (YID,)
    )
    setup(conn)
    assert video(conn)[:2] == ("Kept", 5)


def test_sync_fills_missing_title_on_linked_row(conn):
    conn.execute("insert into videos (youtube_id) values (%s)", (YID,))
    setup(conn)
    assert video(conn)[:2] == ("Listing title", 600)


def test_supadata_ingest_never_calls_fetch_info_and_counts_one_request(conn):
    deps, requests = setup(conn, oembed=FakeOEmbed())
    runner.run_jobs(conn, deps, once=True)
    assert deps.fetcher.info_calls == []
    assert len(requests) == 1
    assert "lang" not in requests[0].url.params
    assert usage(conn) == 1
    title, duration, language, published, state, error = video(conn)
    assert (title, duration, language, published, state, error) == (
        "Original title",
        600,
        "en",
        None,
        "indexed",
        None,
    )
    assert conn.execute("select count(*) from chunks").fetchone()[0] > 0
    assert conn.execute("select distinct language from chunks").fetchall() == [("en",)]


def test_oembed_failure_falls_back_to_listing_title(conn):
    oembed = FakeOEmbed(fail=httpx.ConnectError("down"))
    deps, requests = setup(conn, oembed=oembed)
    runner.run_jobs(conn, deps, once=True)
    assert oembed.calls == [YID]
    assert len(requests) == 1
    assert video(conn)[0] == "Listing title"
    assert video(conn)[4] == "indexed"


def test_oembed_none_keeps_listing_title(conn):
    deps, _ = setup(conn, oembed=FakeOEmbed(title=None))
    runner.run_jobs(conn, deps, once=True)
    assert video(conn)[0] == "Listing title"


def test_single_video_source_uses_oembed_title_and_transcript_duration(conn):
    deps, requests = setup(
        conn,
        kind="video",
        ref=YID,
        listing=Listing(None, None, []),
        oembed=FakeOEmbed(),
    )
    runner.run_jobs(conn, deps, once=True)
    assert deps.fetcher.info_calls == []
    title, duration, _, _, state, _ = video(conn)
    assert (title, duration, state) == ("Original title", 140, "indexed")
    assert usage(conn) == 1 and len(requests) == 1


def test_single_video_without_oembed_title_has_null_title(conn):
    deps, _ = setup(
        conn, kind="video", ref=YID, listing=Listing(None, None, []), oembed=FakeOEmbed(None)
    )
    runner.run_jobs(conn, deps, once=True)
    assert video(conn)[0] is None
    assert video(conn)[4] == "indexed"


def test_unknown_transcript_language_indexes_as_und(conn):
    deps, _ = setup(conn, oembed=FakeOEmbed(), lang=None)
    runner.run_jobs(conn, deps, once=True)
    assert video(conn)[2] is None
    assert conn.execute("select distinct language from chunks").fetchall() == [("und",)]


def test_exhausted_budget_makes_no_oembed_supadata_or_ytdlp_calls(conn):
    oembed = FakeOEmbed()
    deps, requests = setup(conn, oembed=oembed, limit=0)
    runner.run_jobs(conn, deps, once=True)
    assert (oembed.calls, requests, deps.fetcher.info_calls) == ([], [], [])
    assert usage(conn) == 0
    assert video(conn)[4] == "pending"


def test_ytdlp_provider_path_still_calls_fetch_info(conn):
    ws = create_workspace(conn, "w")
    sid = add_source(conn, ws, SourceRef("channel", "@x"))
    fetcher = FakeFetcher({YID: info(YID)}, {f"http://x/{YID}": talk()})
    oembed = FakeOEmbed()
    deps = make_deps(
        lister=FakeLister(Listing("UCx", "X", [ListedVideo(YID, "Listing title", 600)])),
        fetcher=fetcher,
    )
    deps.oembed = oembed
    pipeline.sync_source(conn, deps, sid)
    runner.run_jobs(conn, deps, once=True)
    assert fetcher.info_calls == [YID]
    assert oembed.calls == []
    assert video(conn)[0] == "Original title"


def test_http_oembed_requests_the_documented_url():
    seen = []

    def handler(request):
        seen.append(request)
        return httpx.Response(200, json={"title": "T"})

    client = httpx.Client(transport=httpx.MockTransport(handler))
    assert HttpOEmbed(http=client).title(YID) == "T"
    url = seen[0].url
    assert (url.host, url.path) == ("www.youtube.com", "/oembed")
    assert url.params["url"] == f"https://www.youtube.com/watch?v={YID}"
    assert url.params["format"] == "json"


@pytest.mark.parametrize("response", [httpx.Response(404), httpx.Response(200, json={})])
def test_http_oembed_returns_none_on_bad_answers(response):
    client = httpx.Client(transport=httpx.MockTransport(lambda r: response))
    assert HttpOEmbed(http=client).title(YID) is None


def test_http_oembed_returns_none_on_network_error():
    def boom(request):
        raise httpx.ConnectError("down")

    client = httpx.Client(transport=httpx.MockTransport(boom))
    assert HttpOEmbed(http=client).title(YID) is None
