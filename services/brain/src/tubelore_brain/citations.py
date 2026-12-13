"""Deterministic citation verification (ADR-009).

The LLM only picks a context chunk and quotes it. Code checks the quote against the
chunk's caption segments and takes the timestamp from the matched segment; the model
never supplies one.
"""

import math
import re
import unicodedata

from rapidfuzz import fuzz
from tubelore_core.models import Citation

from tubelore_brain.retrieval import RetrievedChunk

# Minimum rapidfuzz partial_ratio (0-100) for a quote to count as found in a segment window.
# Tolerates small ASR/punctuation differences but rejects paraphrases.
MATCH_THRESHOLD = 85
# Quotes can span segment boundaries: windows of 1..MAX_WINDOW consecutive segments.
MAX_WINDOW = 3
# A window shorter than this fraction of the quote cannot contain it; without the guard,
# partial_ratio scores a short segment that is merely a fragment of a long quote as 100.
MIN_WINDOW_COVERAGE = 0.8
# Very short quotes ("de la") match almost any window and prove nothing about provenance.
MIN_QUOTE_WORDS = 4
# A quote word counts as present in a window when some window word scores at least this
# rapidfuzz ratio against it (tolerates ASR typos).
WORD_MATCH_RATIO = 85
# Fraction of quote words that must be present in the window, with at most this many absent:
# padding the quote with words that are not in the captions must not verify.
MIN_WORD_COVERAGE = 0.9
MAX_UNMATCHED_WORDS = 1

_NON_WORD = re.compile(r"[^\w]+")


def normalize(text: str) -> str:
    """Casefold, drop accents and punctuation, collapse whitespace."""
    decomposed = unicodedata.normalize("NFKD", text.casefold())
    stripped = "".join(ch for ch in decomposed if not unicodedata.combining(ch))
    return _NON_WORD.sub(" ", stripped.replace("_", " ")).strip()


def youtube_url(youtube_id: str, start_s: int) -> str:
    return f"https://www.youtube.com/watch?v={youtube_id}&t={start_s}s"


def _unmatched_words(quote_words: list[str], window_words: list[str]) -> int:
    return sum(
        1
        for q in quote_words
        if not any(fuzz.ratio(q, w) >= WORD_MATCH_RATIO for w in window_words)
    )


def verify(quote: str, chunk: RetrievedChunk) -> Citation | None:
    nq = normalize(quote)
    quote_words = nq.split()
    if len(quote_words) < MIN_QUOTE_WORDS:
        return None
    segments = [(float(s["start"]), normalize(s["text"])) for s in chunk.segments]

    best: tuple[float, int, int] | None = None  # (score, window size, first index)
    # The smallest passing window wins, so segments before the match cannot pull the timestamp
    # earlier; then best score, then earliest.
    for size in range(1, MAX_WINDOW + 1):
        for i in range(len(segments) - size + 1):
            window = " ".join(text for _, text in segments[i : i + size]).strip()
            if len(window) < MIN_WINDOW_COVERAGE * len(nq):
                continue
            score = fuzz.partial_ratio(nq, window)
            if score < MATCH_THRESHOLD:
                continue
            unmatched = _unmatched_words(quote_words, window.split())
            if (
                unmatched > MAX_UNMATCHED_WORDS
                or 1 - unmatched / len(quote_words) < MIN_WORD_COVERAGE
            ):
                continue
            if best is None or (size, -score, i) < (best[1], -best[0], best[2]):
                best = (score, size, i)
    if best is None:
        return None

    first, size = best[2], best[1]
    # Show the captions' own words, never the model's.
    caption_text = " ".join(s["text"].strip() for s in chunk.segments[first : first + size])
    start = math.floor(segments[first][0])
    return Citation(
        video_youtube_id=chunk.video_youtube_id,
        chunk_id=chunk.id,
        quote=caption_text,
        start_s=start,
        url=youtube_url(chunk.video_youtube_id, start),
    )
