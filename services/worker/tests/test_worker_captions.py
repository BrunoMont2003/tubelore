import json
from pathlib import Path

import httpx
from tubelore_core.models import Segment
from tubelore_worker.captions import parse_json3, select_track
from tubelore_worker.sponsorblock import HttpSponsorBlock, strip_sponsors
from tubelore_worker.youtube import CaptionTrack, VideoInfo

FIXTURE = Path(__file__).parent / "fixtures" / "sample.json3"


def test_parse_json3_drops_empty_and_music_and_collapses_whitespace():
    segs = parse_json3(json.loads(FIXTURE.read_text()))
    assert segs == [
        Segment(0.12, 2.12, "Hello there, world"),
        Segment(7.5, 10.5, "this is the second line"),
        Segment(11.5, 13.5, "last one"),
    ]


def test_parse_json3_without_events_is_empty():
    assert parse_json3({}) == []


def _info(language, tracks):
    return VideoInfo("v", "t", None, 10, language, None, tracks)


def tr(lang, kind="auto"):
    return CaptionTrack(lang, f"http://x/{lang}/{kind}", kind)


def test_creator_subs_in_original_language_beat_auto_orig():
    chosen = select_track(_info("es-US", [tr("es-orig"), tr("es", "creator"), tr("en", "creator")]))
    assert chosen == tr("es", "creator")


def test_regional_creator_subs_match_original_language():
    assert select_track(_info("es", [tr("es-419", "creator")])) == tr("es-419", "creator")


def test_falls_back_to_orig_auto_track():
    assert select_track(_info("en-US", [tr("en-orig"), tr("fr-orig")])) == tr("en-orig")


def test_never_picks_translated_or_foreign_tracks():
    tracks = [tr("en"), tr("es"), tr("fr", "creator"), tr("es-orig")]
    assert select_track(_info("en-US", tracks)) is None


def test_unknown_language_or_no_tracks_yields_none():
    assert select_track(_info(None, [tr("en-orig")])) is None
    assert select_track(_info("en", [])) is None


def test_strip_sponsors_uses_segment_midpoint():
    segs = [
        Segment(0, 10, "keep"),
        Segment(8, 20, "mid 14 inside"),  # midpoint 14 in [12, 30]
        Segment(25, 40, "mid 32.5 outside"),
        Segment(10, 14, "mid 12 on edge"),
    ]
    kept = strip_sponsors(segs, [(12.0, 30.0)])
    assert [s.text for s in kept] == ["keep", "mid 32.5 outside"]


def test_strip_sponsors_without_skips_is_identity():
    segs = [Segment(0, 1, "a")]
    assert strip_sponsors(segs, []) == segs


def _client(handler):
    return HttpSponsorBlock(httpx.Client(transport=httpx.MockTransport(handler)))


def test_sponsorblock_parses_segments_and_sends_categories():
    seen = {}

    def handler(request):
        seen.update(request.url.params)
        return httpx.Response(
            200, json=[{"category": "sponsor", "segment": [5.0, 20.5]}, {"segment": [30, 40]}]
        )

    assert _client(handler).skip_segments("abc") == [(5.0, 20.5), (30.0, 40.0)]
    assert seen["videoID"] == "abc"
    assert json.loads(seen["categories"]) == ["sponsor", "selfpromo", "interaction"]


def test_sponsorblock_404_means_no_segments():
    assert _client(lambda r: httpx.Response(404, text="Not Found")).skip_segments("abc") == []


def test_sponsorblock_network_error_continues_without_stripping(caplog):
    def handler(request):
        raise httpx.ConnectError("down")

    assert _client(handler).skip_segments("abc") == []
    assert "abc" in caplog.text


def test_sponsorblock_server_error_continues_without_stripping():
    assert _client(lambda r: httpx.Response(500)).skip_segments("abc") == []
