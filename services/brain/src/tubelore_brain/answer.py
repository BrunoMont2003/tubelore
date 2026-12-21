"""Answer generation: prompt, LLM streaming and citation-marker handling.

The model cites as `[[n: "exact quote"]]`, `n` being the 1-based index of a context chunk.
Raw markers never reach the user: a verified marker becomes an inline `[k]` reference plus a
`citation` event, an unverifiable or unterminated one is removed and counted, together with
the space that led into it (so `claim [[..]].` reads `claim.`, not `claim .`).

Two looser forms are accepted: a bare reference `[[n]]` (also `[[n], [m]]`, `[[n, m]]`) reuses
the number of a citation this answer already emitted from chunk n, and a quote joining passages
with `...`, `…` or `", "` is verified one passage at a time.
"""

import re
from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass
from typing import Any

from tubelore_brain.citations import verify
from tubelore_brain.llm import LiteLLMClient, LLMClient, LLMDelta
from tubelore_brain.retrieval import RetrievedChunk, format_date

__all__ = [
    "LLMClient",
    "LLMDelta",
    "LiteLLMClient",
    "Marker",
    "MarkerParser",
    "NO_ANSWER_TEXT",
    "build_messages",
    "no_answer_text",
    "stream_answer",
]

# Open marker buffered longer than this is discarded (and counted as dropped), never shown.
MAX_MARKER_LEN = 600

# Recorded in eval reports; bump on every SYSTEM_PROMPT change so numbers stay comparable.
PROMPT_VERSION = "v5"

NO_ANSWER_TEXT = "I found no information about this in this workspace."
NO_ANSWER_TEXT_ES = "No encontré información sobre esto en este workspace."

_SPANISH_WORDS = frozenset(
    "que qué por porque cómo como cuál cual dónde el la los las del es son una un para con "
    "sobre dijo".split()
)
_ENGLISH_WORDS = frozenset("the what why how is are does did about of and".split())
_SPANISH_CHARS = frozenset("¿¡ñáéíóú")


def no_answer_text(question: str) -> str:
    """`NO_ANSWER_TEXT` in the question's language (Spanish or English, by word/character cues)."""
    text = question.lower()
    words = re.findall(r"[^\W\d_]+", text)
    spanish = sum(w in _SPANISH_WORDS for w in words) + any(c in _SPANISH_CHARS for c in text)
    english = sum(w in _ENGLISH_WORDS for w in words)
    return NO_ANSWER_TEXT_ES if spanish and english < spanish else NO_ANSWER_TEXT


SYSTEM_PROMPT = """\
You answer questions about YouTube videos using ONLY the numbered context chunks below.

Rules:
- Use only facts stated in the context. Never use outside knowledge.
- Do not add background, advice or conclusions of your own. If the context only answers part \
of the question, answer that part and say what the videos do not cover.
- Cite every claim with a marker right after it: [[n: "exact quote"]], where n is the number \
of the context chunk and the quote is one contiguous passage of 5 to 15 words copied verbatim \
from that chunk's text. Never join separate passages with "..." and never rephrase a quote; \
to support a claim with two passages, write two markers. Write one marker per quote, each \
with its own double brackets, for example [[2: "first quote"]] [[3: "second quote"]]; never \
put two quotes in one marker. Never write timestamps or URLs.
- Write the whole answer in the language of the user's latest question, even when the context \
is in another language: translate what the videos say instead of copying words or phrases \
from them, and keep names of people, places, brands and titles as they are. The quote stays \
in the chunk's original language, exactly as written there.
- Start directly with the answer. Never open with phrases about the context such as \
'According to the context provided' or 'Según el contexto proporcionado', and never mention \
'the context' or 'the chunks': talk about what the videos say.
- Each context chunk shows its video's publication date. When the question is about time, \
order or change, use those dates to compare, and say so when a date is unknown.
- If the context does not contain the answer, say so clearly instead of guessing.

Context:
{context}
"""

# Text resuming with one of these after a dropped marker takes the space before the marker away.
_CLOSING = frozenset(".,;:!?)]}»”’…")

_MARKER = re.compile(r"\[\[\s*(\d+)\s*:\s*[\"“”«](.*?)[\"“”»]\s*\]\]", re.DOTALL)
# Grouped form some models write: [[n: "q"], [m: "r"]] or [[n: "q"]; [m: "r"]].
_ITEM = r"\[\s*(\d+)\s*:\s*[\"“”«](.*?)[\"“”»]\s*\]"
_ITEM_RE = re.compile(_ITEM, re.DOTALL)
_GROUP = re.compile(rf"\[\s*{_ITEM}(?:\s*[,;]\s*{_ITEM})+\s*\]", re.DOTALL)
# Bare references to chunks: [[n]], [[n, m]], [[n], [m]] (`,` or `;` between items).
_BARE_ITEM = r"\[\s*\d+\s*\]"
_BARE = re.compile(
    rf"\[\[\s*\d+(?:\s*[,;]\s*\d+)*\s*\]\]|\[\s*{_BARE_ITEM}(?:\s*[,;]\s*{_BARE_ITEM})+\s*\]",
    re.DOTALL,
)
# Joins inside one quote: an ellipsis, or the quote marks of `"a", "b"`.
_QUOTE_JOIN = re.compile(r"\s*(?:\.{3}|…)\s*|[\"“”«»]\s*,\s*[\"“”«»]")
MIN_PART_WORDS = 4


def split_quote(quote: str) -> list[str]:
    """Passages of a quote that joins several; a quote with no join is returned whole."""
    parts = [p.strip() for p in _QUOTE_JOIN.split(quote)]
    if len(parts) == 1:
        return [quote]
    return [p for p in parts if len(p.split()) >= MIN_PART_WORDS]


def build_messages(
    chunks: list[RetrievedChunk], history: list[dict[str, str]]
) -> list[dict[str, str]]:
    context = "\n\n".join(
        f"[{i}] (video: {c.title or c.video_youtube_id}, {format_date(c.published_at)})\n{c.text}"
        for i, c in enumerate(chunks, start=1)
    )
    return [{"role": "system", "content": SYSTEM_PROMPT.format(context=context)}, *history]


@dataclass(frozen=True)
class Marker:
    n: int | None  # None: marker-shaped but malformed
    quote: str
    bare: bool = False  # `[[n]]`: points back at chunk n without quoting it


class MarkerParser:
    """Splits a token stream into plain text and `[[n: "quote"]]` markers.

    A grouped marker `[[n: "q"], [m: "r"]]` (or `;`-separated) yields one marker per quote.

    Unterminated or over-length marker text is returned as `Marker(None, raw)`, never as text;
    after an over-length discard the rest of the marker, up to its `]]`, is swallowed.
    """

    def __init__(self, max_len: int = MAX_MARKER_LEN):
        self.max_len = max_len
        self._buf = ""
        self._skipping = False  # inside an over-length marker, swallowing text up to its `]]`
        self._skip_tail = ""  # a `]` that may be the first half of the closing `]]`

    def feed(self, text: str) -> list[str | Marker]:
        # Some models (gpt-oss) cite with lenticular brackets: treat 【n: "q"】 as [[n: "q"]].
        text = text.replace("【", "[[").replace("】", "]]")
        data, self._buf = self._buf + text, ""
        out: list[str | Marker] = []
        while data:
            if self._skipping:
                data = self._skip_tail + data
                end = data.find("]]")
                if end < 0:
                    self._skip_tail = "]" if data.endswith("]") else ""
                    break
                self._skipping, self._skip_tail, data = False, "", data[end + 2 :]
                continue
            if not data.startswith("[["):
                idx = data.find("[[")
                if idx < 0:
                    if data.endswith("["):  # may be the first half of "[["
                        self._buf, data = "[", data[:-1]
                    out.append(data)
                    break
                out.append(data[:idx])
                data = data[idx:]
            end = data.find("]]", 2)
            if end < 0:
                if len(data) > self.max_len:
                    out.append(Marker(None, data))
                    self._skipping = True
                else:
                    self._buf = data
                break
            raw, data = data[: end + 2], data[end + 2 :]
            if _BARE.fullmatch(raw):
                out.extend(Marker(int(n), "", bare=True) for n in re.findall(r"\d+", raw))
                continue
            if _GROUP.fullmatch(raw):
                out.extend(Marker(int(n), q) for n, q in _ITEM_RE.findall(raw[1:-1]))
                continue
            m = _MARKER.fullmatch(raw)
            out.append(Marker(int(m.group(1)), m.group(2)) if m else Marker(None, raw))
        return [p for p in out if p != ""]

    def flush(self) -> list[str | Marker]:
        rest, self._buf = self._buf, ""
        self._skipping, self._skip_tail = False, ""
        if rest == "[":  # lone trailing bracket: plain text, not a marker
            return [rest]
        return [Marker(None, rest)] if rest else []


def _citation_event(number: int, citation, chunk: RetrievedChunk) -> dict[str, Any]:
    return {
        "n": number,
        "video_youtube_id": citation.video_youtube_id,
        "title": chunk.title,
        "quote": citation.quote,
        "start_s": int(citation.start_s),
        "url": citation.url,
        "channel": chunk.channel,
        "published_at": chunk.published_at.isoformat() if chunk.published_at else None,
    }


async def stream_answer(
    llm: LLMClient,
    model: str,
    chunks: list[RetrievedChunk],
    history: list[dict[str, str]],
    on_dropped: Callable[[Marker], None] | None = None,
    max_tokens: int | None = None,
) -> AsyncIterator[tuple[str, dict[str, Any]]]:
    """Yield (event, data) pairs: `token`, `citation`, then `done`. Exceptions propagate.

    `on_dropped` receives every marker that failed verification (in-process diagnostics for
    evals; never sent to clients, since dropped quotes are unverified model text).
    """
    parser = MarkerParser()
    numbers: dict[tuple[str, int], int] = {}
    chunk_numbers: dict[int, int] = {}  # chunk index -> first citation number emitted from it
    dropped = 0
    usage: dict[str, Any] | None = None
    # Trailing whitespace is held back until the next piece shows whether it leads into a
    # dropped marker; after a drop, it is discarded if the text resumes with a space or a
    # closing punctuation mark, so removed markers leave no `claim .` or doubled spaces.
    held = ""
    after_drop = False

    def text_event(text: str) -> list[tuple[str, dict[str, Any]]]:
        nonlocal held, after_drop
        if after_drop:
            if text[0].isspace() or text[0] in _CLOSING:
                held = ""
            after_drop = False
        joined = held + text
        body = joined.rstrip()
        held = joined[len(body) :]
        return [("token", {"text": body})] if body else []

    def handle(pieces: list[str | Marker]) -> list[tuple[str, dict[str, Any]]]:
        nonlocal dropped, held, after_drop
        events: list[tuple[str, dict[str, Any]]] = []
        for piece in pieces:
            if isinstance(piece, str):
                events.extend(text_event(piece))
                continue
            chunk = chunks[piece.n - 1] if piece.n and 1 <= piece.n <= len(chunks) else None
            rendered: list[int] = []
            failed: list[Marker] = []
            if piece.bare:
                if chunk is not None and piece.n in chunk_numbers:
                    rendered.append(chunk_numbers[piece.n])
                else:
                    failed.append(piece)
            else:
                parts = split_quote(piece.quote)
                if not parts:  # a joined quote with no passage long enough to check
                    failed.append(piece)
                for part in parts:
                    citation = verify(part, chunk) if chunk else None
                    if citation is None:
                        failed.append(piece if part == piece.quote else Marker(piece.n, part))
                        continue
                    key = (citation.chunk_id, int(citation.start_s))
                    if key not in numbers:
                        numbers[key] = len(numbers) + 1
                        events.append(("citation", _citation_event(numbers[key], citation, chunk)))
                    chunk_numbers.setdefault(piece.n, numbers[key])
                    if numbers[key] not in rendered:
                        rendered.append(numbers[key])
            for marker in failed:
                dropped += 1
                if on_dropped is not None:
                    on_dropped(marker)
            if not rendered:
                after_drop = True
                continue
            if held:
                events.append(("token", {"text": held}))
            events.append(("token", {"text": "".join(f"[{k}]" for k in rendered)}))
            held, after_drop = "", False
        return events

    messages = build_messages(chunks, history)
    # Only pass a cap when one is set, so callers without one keep the exact previous call.
    cap = {"max_tokens": max_tokens} if max_tokens is not None else {}
    async for delta in llm.stream(model=model, messages=messages, **cap):
        if delta.usage:
            usage = delta.usage
        if delta.text:
            for event in handle(parser.feed(delta.text)):
                yield event
    for event in handle(parser.flush()):
        yield event
    if held and not after_drop:
        yield "token", {"text": held}
    yield "done", {"dropped_citations": dropped, "retrieved": len(chunks), "usage": usage}
