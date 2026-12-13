import pytest
from tubelore_worker.captions import parse_json3, select_track
from tubelore_worker.youtube import YtDlpCaptionFetcher


@pytest.mark.live
def test_live_captions_for_tom_bidgood_video():
    fetcher = YtDlpCaptionFetcher()
    info = fetcher.fetch_info("kIMoP25meEo")
    assert info.title == "10 habits that make people secretly love being around you"
    assert info.language.startswith("en")
    track = select_track(info)
    assert track is not None and track.lang == "en-orig"
    segments = parse_json3(fetcher.download(track))
    assert len(segments) > 50
    assert all(s.text and s.end >= s.start for s in segments)
