import pytest
from tubelore_worker.youtube import ListedVideo, SourceRef, keep_listed, parse_ref, source_url


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("@JMZunzu", SourceRef("channel", "@JMZunzu")),
        ("https://www.youtube.com/@Tom.Bidgood", SourceRef("channel", "@Tom.Bidgood")),
        ("https://www.youtube.com/@Tom.Bidgood/videos", SourceRef("channel", "@Tom.Bidgood")),
        (
            "https://youtube.com/channel/UCbyZDwTJjwFP28Sznqz5qYQ",
            SourceRef("channel", "UCbyZDwTJjwFP28Sznqz5qYQ"),
        ),
        (
            "https://www.youtube.com/playlist?list=PLabc123def456",
            SourceRef("playlist", "PLabc123def456"),
        ),
        ("https://www.youtube.com/watch?v=kIMoP25meEo", SourceRef("video", "kIMoP25meEo")),
        (
            "https://www.youtube.com/watch?v=kIMoP25meEo&list=PLabc123def456",
            SourceRef("video", "kIMoP25meEo"),
        ),
        ("https://youtu.be/kIMoP25meEo?t=5", SourceRef("video", "kIMoP25meEo")),
        ("https://www.youtube.com/shorts/kIMoP25meEo", SourceRef("video", "kIMoP25meEo")),
        ("kIMoP25meEo", SourceRef("video", "kIMoP25meEo")),
    ],
)
def test_parse_ref(text, expected):
    assert parse_ref(text) == expected


@pytest.mark.parametrize(
    "bad", ["", "not a ref", "https://example.com/@x", "https://www.youtube.com/"]
)
def test_parse_ref_rejects_unknown(bad):
    with pytest.raises(ValueError, match="unrecognized"):
        parse_ref(bad)


def test_source_url():
    assert source_url(SourceRef("channel", "@x")) == "https://www.youtube.com/@x/videos"
    assert (
        source_url(SourceRef("channel", "UCabc")) == "https://www.youtube.com/channel/UCabc/videos"
    )
    assert source_url(SourceRef("playlist", "PL1")) == "https://www.youtube.com/playlist?list=PL1"
    assert source_url(SourceRef("video", "abc")) == "https://www.youtube.com/watch?v=abc"


def test_keep_listed_skips_live_and_shorts():
    assert keep_listed(ListedVideo("a", "t", 600))
    assert not keep_listed(ListedVideo("a", "t", None))
    assert not keep_listed(ListedVideo("a", "t", 30, url="https://www.youtube.com/shorts/a"))
