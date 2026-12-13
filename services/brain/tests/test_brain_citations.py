from conftest import seg
from tubelore_brain.citations import verify
from tubelore_brain.retrieval import RetrievedChunk

SEGMENTS = [
    seg(10.0, "Hoy vamos a hablar de la inversión indexada"),
    seg(14.7, "porque es la estrategia más sencilla"),
    seg(19.2, "y la que mejores resultados da a largo plazo"),
    seg(23.0, "gracias por ver el vídeo"),
]


def chunk(segments=SEGMENTS, youtube_id="abc123"):
    return RetrievedChunk(
        id="c1",
        text=" ".join(s["text"] for s in segments),
        segments=segments,
        start_s=segments[0]["start"],
        video_youtube_id=youtube_id,
        title="T",
        published_at=None,
    )


def test_exact_quote_uses_segment_start_floored():
    c = verify("porque es la estrategia más sencilla", chunk())
    assert c.start_s == 14
    assert c.url == "https://www.youtube.com/watch?v=abc123&t=14s"
    assert c.chunk_id == "c1"
    assert c.video_youtube_id == "abc123"
    assert c.quote == "porque es la estrategia más sencilla"


def test_fuzzy_quote_with_asr_differences():
    c = verify("porque es la estrategia mas sensilla", chunk())
    assert c is not None and c.start_s == 14


def test_accent_case_and_punctuation_insensitive():
    c = verify("HOY, vamos a hablar de la inversion indexada!", chunk())
    assert c is not None and c.start_s == 10


def test_quote_spanning_segments_snaps_to_first_segment():
    c = verify("la estrategia más sencilla y la que mejores resultados", chunk())
    assert c.start_s == 14


def test_quote_in_later_segment_not_attributed_to_earlier_window():
    c = verify("gracias por ver el vídeo", chunk())
    assert c.start_s == 23


def test_wrong_quote_is_rejected():
    assert verify("el bitcoin va a subir mañana sin parar", chunk()) is None


def test_empty_quote_is_rejected():
    assert verify("", chunk()) is None
    assert verify("  ¡! ", chunk()) is None


def test_long_quote_not_verified_by_a_tiny_fragment():
    quote = "gracias por ver el vídeo y no olvides suscribirte al canal para más contenido"
    assert verify(quote, chunk()) is None


def test_too_short_quote_is_rejected_even_if_it_matches():
    # "de la" appears in the captions but proves nothing about provenance.
    assert verify("de la", chunk()) is None
    assert verify("la estrategia", chunk()) is None


def test_four_word_quote_is_accepted():
    c = verify("la estrategia más sencilla", chunk())
    assert c is not None and c.start_s == 14
