from tubelore_core.models import Chunk, Citation, Segment, VideoState


def test_video_state_values_match_sql():
    assert {s.value for s in VideoState} == {
        "pending",
        "captions",
        "cleaned",
        "indexed",
        "failed",
        "no_captions",
    }
    assert VideoState.PENDING == "pending"


def test_dataclasses():
    seg = Segment(start=1.0, end=2.0, text="hi")
    ch = Chunk(
        video_id="v", ord=0, start_s=1.0, end_s=2.0, text="hi", segments=[seg], language="en"
    )
    assert ch.segments[0].text == "hi"
    c = Citation(video_youtube_id="abc", chunk_id="c1", quote="hi", start_s=1.0, url="u")
    assert c.url == "u"
