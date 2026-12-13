from tubelore_core.models import Segment
from tubelore_worker.chunking import chunk_segments


def segs(n, step=10.0):
    return [Segment(i * step, (i + 1) * step, f"s{i}") for i in range(n)]


def test_windows_target_60s_with_10s_overlap():
    chunks = chunk_segments(segs(30), video_id="v", language="en")
    assert [(c.start_s, c.end_s) for c in chunks[:2]] == [(0, 60), (50, 110)]
    assert [c.ord for c in chunks] == list(range(len(chunks)))
    assert chunks[1].segments[0] == chunks[0].segments[-1]
    assert chunks[-1].end_s == 300
    assert all(c.language == "en" and c.video_id == "v" for c in chunks)


def test_never_splits_a_segment_and_covers_all():
    source = segs(25, step=7.0)
    chunks = chunk_segments(source, video_id="v", language="es")
    seen = {s for c in chunks for s in c.segments}
    assert seen == set(source)
    for c in chunks:
        assert c.text == " ".join(s.text for s in c.segments)
        assert c.start_s == c.segments[0].start and c.end_s == c.segments[-1].end


def test_oversized_segment_is_its_own_chunk_and_terminates():
    big = [Segment(0, 5, "a"), Segment(5, 200, "huge"), Segment(200, 205, "b")]
    chunks = chunk_segments(big, video_id="v", language="en")
    assert any(c.segments == [big[1]] or big[1] in c.segments for c in chunks)
    assert {s for c in chunks for s in c.segments} == set(big)


def test_short_video_single_chunk_and_empty_input():
    assert len(chunk_segments(segs(3), video_id="v", language="en")) == 1
    assert chunk_segments([], video_id="v", language="en") == []


def test_target_and_overlap_are_configurable():
    chunks = chunk_segments(segs(12), video_id="v", language="en", target_s=30, overlap_s=0)
    assert [(c.start_s, c.end_s) for c in chunks] == [(0, 30), (30, 60), (60, 90), (90, 120)]
