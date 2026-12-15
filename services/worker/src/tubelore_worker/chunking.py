from tubelore_core.models import Chunk, Segment


def chunk_segments(
    segments: list[Segment],
    *,
    video_id: str,
    language: str,
    target_s: float = 60.0,
    overlap_s: float = 10.0,
) -> list[Chunk]:
    """Merge segments into ~target_s windows; trailing ~overlap_s seeds the next window.

    Segments are never split. A window always holds at least one new segment, so an
    oversized segment becomes its own chunk and the loop always advances.
    """
    chunks: list[Chunk] = []
    window: list[Segment] = []
    fresh = 0  # segments in `window` not already emitted as overlap

    def emit() -> None:
        chunks.append(
            Chunk(
                video_id=video_id,
                ord=len(chunks),
                start_s=window[0].start,
                end_s=window[-1].end,
                text=" ".join(s.text for s in window),
                segments=list(window),
                language=language,
            )
        )

    for seg in segments:
        if fresh and seg.end - window[0].start > target_s:
            emit()
            cutoff = window[-1].end - overlap_s
            tail = [s for s in window if s.start >= cutoff]
            window = tail if len(tail) < len(window) else tail[1:]
            fresh = 0
        window.append(seg)
        fresh += 1
    if fresh:
        emit()
    return chunks
