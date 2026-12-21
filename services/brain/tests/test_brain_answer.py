from dataclasses import replace
from datetime import UTC, datetime

import pytest
from conftest import seg
from test_brain_citations import SEGMENTS, chunk
from tubelore_brain.answer import (
    PROMPT_VERSION,
    SYSTEM_PROMPT,
    LLMDelta,
    Marker,
    MarkerParser,
    build_messages,
    stream_answer,
)


class FakeLLM:
    def __init__(self, parts, error=None):
        self.parts, self.error, self.calls, self.max_tokens = parts, error, [], []

    async def stream(self, *, model, messages, max_tokens=None):
        self.calls.append((model, messages))
        self.max_tokens.append(max_tokens)
        for p in self.parts:
            yield p if isinstance(p, LLMDelta) else LLMDelta(text=p)
        if self.error:
            raise self.error


async def collect(parts, chunks=None):
    llm = FakeLLM(parts)
    return [e async for e in stream_answer(llm, "m", chunks or [chunk()], [])]


def text_of(events):
    return "".join(d["text"] for e, d in events if e == "token")


def split(s, size):
    return [s[i : i + size] for i in range(0, len(s), size)]


MARKER = '[[1: "porque es la estrategia más sencilla"]]'


def test_parser_plain_text_passthrough():
    p = MarkerParser()
    assert p.feed("hello [x] world") == ["hello [x] world"]


def test_parser_marker_split_across_chunks():
    p = MarkerParser()
    out = []
    for piece in split(f"a {MARKER} b", 3):
        out += p.feed(piece)
    out += p.flush()
    assert "".join(x for x in out if isinstance(x, str)) == "a  b"
    assert [x for x in out if isinstance(x, Marker)] == [
        Marker(1, "porque es la estrategia más sencilla")
    ]


def test_parser_max_buffer_discards_marker_text():
    p = MarkerParser(max_len=20)
    out = p.feed("see [[ this never closes and keeps going") + p.flush()
    assert out == ["see ", Marker(None, "[[ this never closes and keeps going")]


def test_parser_unfinished_marker_at_end_is_discarded():
    p = MarkerParser()
    assert p.feed('x [[1: "abc') == ["x "]
    assert p.flush() == [Marker(None, '[[1: "abc')]


async def test_stream_replaces_markers_and_emits_citation():
    events = await collect(["Es ", *split(f"simple {MARKER}.", 4)])
    assert text_of(events) == "Es simple [1]."
    citations = [d for e, d in events if e == "citation"]
    assert citations == [
        {
            "n": 1,
            "video_youtube_id": "abc123",
            "title": "T",
            "quote": "porque es la estrategia más sencilla",
            "start_s": 14,
            "url": "https://www.youtube.com/watch?v=abc123&t=14s",
            "channel": None,
            "published_at": None,
        }
    ]
    assert events[-1] == (
        "done",
        {"dropped_citations": 0, "retrieved": 1, "usage": None},
    )
    assert events.index(("citation", citations[0])) < events.index(("token", {"text": "[1]"}))


async def test_citation_event_carries_channel_and_iso_published_at():
    published = datetime(2024, 3, 5, 12, 30, tzinfo=UTC)
    c = replace(chunk(), channel="Canal Uno", published_at=published)
    events = await collect([f"x {MARKER}"], [c])
    (citation,) = [d for e, d in events if e == "citation"]
    assert citation["channel"] == "Canal Uno"
    assert citation["published_at"] == "2024-03-05T12:30:00+00:00"


async def test_repeated_citation_reuses_number_and_numbers_by_first_appearance():
    second = '[[1: "gracias por ver el vídeo"]]'
    events = await collect([f"A {second} B {MARKER} C {second}"])
    assert text_of(events) == "A [1] B [2] C [1]"
    assert [d["n"] for e, d in events if e == "citation"] == [1, 2]


async def test_unverifiable_markers_removed_and_counted():
    parts = ['A [[1: "frase inventada que no existe"]] B [[9: "gracias por ver"]] C [[oops]]']
    events = await collect(parts)
    # The space that led into each dropped marker goes with it: no doubled or trailing spaces.
    assert text_of(events) == "A B C"
    assert not [e for e, _ in events if e == "citation"]
    assert events[-1][1]["dropped_citations"] == 3


BAD = '[[1: "frase inventada que no existe"]]'


@pytest.mark.parametrize(
    ("answer", "expected"),
    [
        (f"Es simple {BAD}.", "Es simple."),
        (f"Uno {BAD}, dos {BAD}; tres {BAD}!", "Uno, dos; tres!"),
        (f"(ver {BAD})", "(ver)"),
        (f"A {BAD} {BAD}. Fin", "A. Fin"),
        (f"A {BAD}{BAD} B", "A B"),
        (f"Es simple {BAD} {MARKER}.", "Es simple [1]."),
        (f"Es simple {BAD}", "Es simple"),
    ],
)
async def test_dropped_marker_leaves_no_space_before_punctuation(answer, expected):
    whole = text_of(await collect([answer]))
    streamed = text_of(await collect(split(answer, 3)))
    assert whole == expected
    assert streamed == expected


async def test_kept_text_whitespace_is_unchanged_without_dropped_markers():
    answer = f"Línea uno {MARKER}.\n\nLínea  dos  "
    assert text_of(await collect(split(answer, 2))) == "Línea uno [1].\n\nLínea  dos  "


def test_system_prompt_rules_for_language_and_unsupported_claims():
    assert PROMPT_VERSION == "v5"
    rules = SYSTEM_PROMPT.lower()
    # language of the question, even when the context is in another language; quotes stay verbatim
    assert "even when the context is in another language" in rules
    assert "quote stays in the chunk's original language" in rules
    # nothing beyond the context: no background, advice or conclusions of its own
    assert "do not add background, advice or conclusions" in rules
    # v1 regression: "every sentence must be cited" pushed the model into stitched quotes
    assert "every sentence must be supported" not in rules
    assert "one contiguous passage" in rules
    assert "never join separate passages" in rules
    # v3: no "according to the context" openers
    assert "start directly with the answer" in rules
    assert "según el contexto proporcionado" in rules
    assert "never mention 'the context' or 'the chunks'" in rules
    # v4: chunks carry their video's date, and time questions use it
    assert (
        "Each context chunk shows its video's publication date. When the question is about "
        "time, order or change, use those dates to compare, and say so when a date is unknown."
    ) in SYSTEM_PROMPT
    # v5: one marker per quote, never two quotes in one marker
    assert (
        "Write one marker per quote, each with its own double brackets, for example "
        '[[2: "first quote"]] [[3: "second quote"]]; never put two quotes in one marker.'
    ) in SYSTEM_PROMPT


async def test_usage_reported_in_done():
    usage = {"prompt_tokens": 5, "completion_tokens": 2}
    events = await collect(["hi", LLMDelta(usage=usage)])
    assert events[-1][1]["usage"] == usage


def test_build_messages_numbers_context_and_keeps_history():
    c2 = chunk([seg(0.0, "otro texto")], "zzz")
    history = [{"role": "user", "content": "q1"}, {"role": "assistant", "content": "a1"}]
    msgs = build_messages([chunk(), c2], history)
    assert msgs[0]["role"] == "system"
    assert "[1] (video: T, date unknown)" in msgs[0]["content"]
    assert "[2] (video: T, date unknown)" in msgs[0]["content"]
    assert SEGMENTS[0]["text"] in msgs[0]["content"]
    assert "[[n:" in msgs[0]["content"]
    assert msgs[1:] == history


def test_build_messages_shows_publication_date_or_date_unknown():
    dated = replace(chunk(), published_at=datetime(2021, 3, 4, 15, 30, tzinfo=UTC))
    undated = replace(chunk(), id="c2", title=None, video_youtube_id="yt2")
    content = build_messages([dated, undated], [])[0]["content"]
    assert "[1] (video: T, 2021-03-04)\n" in content
    assert "[2] (video: yt2, date unknown)\n" in content


@pytest.mark.parametrize("n", [1])
async def test_llm_error_propagates(n):
    llm = FakeLLM(["x"], error=RuntimeError("boom"))
    with pytest.raises(RuntimeError):
        _ = [e async for e in stream_answer(llm, "m", [chunk()], [])]


def test_parser_accepts_fullwidth_lenticular_markers():
    # gpt-oss style models cite with 【n: "quote"】 instead of [[n: "quote"]].
    p = MarkerParser()
    parts = p.feed('Dice algo 【1: "porque es la ') + p.feed('estrategia más sencilla"】 y más.')
    parts += p.flush()
    assert parts == [
        "Dice algo ",
        Marker(1, "porque es la estrategia más sencilla"),
        " y más.",
    ]
    assert not any("【" in x or "】" in x for x in parts if isinstance(x, str))


async def test_stream_answer_reports_dropped_markers_to_optional_callback():
    class FakeLLM:
        async def stream(self, **kw):
            yield LLMDelta(
                text='Algo [[1: "frase que no existe en los subtitulos para nada"]] fin.'
            )

    seen = []
    events = [
        e
        async for e in stream_answer(
            FakeLLM(), "m", [chunk()], [{"role": "user", "content": "q"}], on_dropped=seen.append
        )
    ]
    assert events[-1][1]["dropped_citations"] == 1
    assert seen == [Marker(1, "frase que no existe en los subtitulos para nada")]


async def test_stream_answer_passes_max_tokens_to_the_llm():
    llm = FakeLLM(["ok"])
    events = [e async for e in stream_answer(llm, "m", [chunk()], [], max_tokens=640)]
    assert text_of(events) == "ok"
    assert llm.max_tokens == [640]


async def test_stream_answer_without_max_tokens_leaves_the_provider_default():
    llm = FakeLLM(["ok"])
    _ = [e async for e in stream_answer(llm, "m", [chunk()], [])]
    assert llm.max_tokens == [None]


class KwargsLLM:
    def __init__(self, parts):
        self.parts, self.kwargs = parts, []

    def stream(self, **kwargs):
        self.kwargs.append(sorted(kwargs))
        return self._gen()

    async def _gen(self):
        for p in self.parts:
            yield LLMDelta(text=p)


async def test_stream_answer_without_cap_sends_no_max_tokens_kwarg():
    llm = KwargsLLM(["ok"])
    _ = [e async for e in stream_answer(llm, "m", [chunk()], [])]
    assert llm.kwargs == [["messages", "model"]]


@pytest.mark.parametrize(
    "tail",
    [
        '[[1: "porque es la estr',
        "[[",
        "[[1",
        '[[1: "porque es la estrategia más sencilla"]',
        '【1: "porque es',
    ],
)
async def test_answer_cut_at_cap_mid_marker_never_leaks_raw_marker(tail):
    events = await collect(["Answer ", tail])
    # the space before the cut marker goes with it
    assert text_of(events) == "Answer"
    assert events[-1] == ("done", {"dropped_citations": 1, "retrieved": 1, "usage": None})


GROUP_Q1 = "porque es la estrategia más sencilla"
GROUP_Q2 = "gracias por ver el vídeo"
GROUPED = [
    f'[[1: "{GROUP_Q1}"], [2: "{GROUP_Q2}"]]',
    f'[[1: "{GROUP_Q1}"]; [2: "{GROUP_Q2}"]]',
    f'[[ 1 : "{GROUP_Q1}" ] ,  [ 2 : "{GROUP_Q2}" ]]',
]


def grouped_chunks():
    return [chunk(), chunk([seg(0.0, f"hola {GROUP_Q2} fin")], "zzz")]


@pytest.mark.parametrize("group", GROUPED)
@pytest.mark.parametrize("size", [None, 1, 3, 7])
async def test_grouped_marker_yields_two_verified_citations(group, size):
    answer = f"Dice algo {group}. Fin"
    events = await collect([answer] if size is None else split(answer, size), grouped_chunks())
    assert text_of(events) == "Dice algo [1][2]. Fin"
    quotes = [d["quote"] for e, d in events if e == "citation"]
    assert [GROUP_Q1 in quotes[0], GROUP_Q2 in quotes[1]] == [True, True]
    assert len(quotes) == 2
    assert events[-1][1]["dropped_citations"] == 0


@pytest.mark.parametrize("size", [None, 1, 4])
async def test_grouped_marker_with_one_bad_quote_keeps_the_good_one(size):
    answer = f'Dice algo [[1: "{GROUP_Q1}"], [2: "frase inventada que no existe"]]. Fin'
    events = await collect([answer] if size is None else split(answer, size), grouped_chunks())
    assert text_of(events) == "Dice algo [1]. Fin"
    quotes = [d["quote"] for e, d in events if e == "citation"]
    assert len(quotes) == 1
    assert GROUP_Q1 in quotes[0]
    assert events[-1][1]["dropped_citations"] == 1


def test_parser_grouped_marker_yields_separate_markers():
    p = MarkerParser()
    out = []
    for piece in split('a [[2: "x y"], [3: "z w"]] b [[4: "q"]; [5: "r"]]', 2):
        out += p.feed(piece)
    out += p.flush()
    assert [x for x in out if isinstance(x, Marker)] == [
        Marker(2, "x y"),
        Marker(3, "z w"),
        Marker(4, "q"),
        Marker(5, "r"),
    ]
    assert "".join(x for x in out if isinstance(x, str)) == "a  b "


def test_parser_malformed_group_is_one_dropped_marker():
    p = MarkerParser()
    assert p.feed('[[2: "x"], oops]] z') == [Marker(None, '[[2: "x"], oops]]'), " z"]


P1 = "porque es la estrategia más sencilla"
P2 = "gracias por ver el vídeo"
SIZES = [None, 1, 3, 7]


def pieces(answer, size):
    return [answer] if size is None else split(answer, size)


def citation_quotes(events):
    return [d["quote"] for e, d in events if e == "citation"]


def dropped_of(events):
    return events[-1][1]["dropped_citations"]


@pytest.mark.parametrize("size", [1, 2, 5])
def test_parser_bare_references_yield_bare_markers_and_no_text(size):
    p = MarkerParser()
    out = []
    for piece in split("a [[2]] b [[3], [4]] c [[5, 6]] d [[ 7 ; 8 ]]", size):
        out += p.feed(piece)
    out += p.flush()
    assert [x for x in out if isinstance(x, Marker)] == [
        Marker(n, "", bare=True) for n in (2, 3, 4, 5, 6, 7, 8)
    ]
    assert "".join(x for x in out if isinstance(x, str)) == "a  b  c  d "


@pytest.mark.parametrize("size", SIZES)
async def test_bare_reference_after_verified_quote_reuses_the_number(size):
    answer = f'Uno [[1: "{P1}"]]. Dos [[1]]. Fin'
    events = await collect(pieces(answer, size))
    assert text_of(events) == "Uno [1]. Dos [1]. Fin"
    assert len(citation_quotes(events)) == 1
    assert dropped_of(events) == 0


@pytest.mark.parametrize("size", SIZES)
async def test_bare_reference_without_prior_citation_is_dropped_without_text(size):
    events = await collect(pieces("Uno [[1]]. Fin", size))
    assert text_of(events) == "Uno. Fin"
    assert citation_quotes(events) == []
    assert dropped_of(events) == 1


@pytest.mark.parametrize("group", ["[[1], [2]]", "[[1, 2]]", "[[1]; [2]]"])
@pytest.mark.parametrize("size", SIZES)
async def test_bare_group_reuses_known_chunks_and_drops_the_rest(group, size):
    answer = f'Uno [[1: "{P1}"]]. Dos {group}. Fin'
    events = await collect(pieces(answer, size), grouped_chunks())
    assert text_of(events) == "Uno [1]. Dos [1]. Fin"
    assert len(citation_quotes(events)) == 1
    assert dropped_of(events) == 1


@pytest.mark.parametrize("size", SIZES)
async def test_bare_group_of_two_known_chunks_renders_both_numbers(size):
    answer = f'A [[1: "{P1}"]] B [[2: "{GROUP_Q2}"]]. C [[2], [1]]. Fin'
    events = await collect(pieces(answer, size), grouped_chunks())
    assert text_of(events) == "A [1] B [2]. C [2][1]. Fin"
    assert len(citation_quotes(events)) == 2
    assert dropped_of(events) == 0


async def test_bare_reference_out_of_range_is_dropped():
    events = await collect([f'A [[1: "{P1}"]] B [[9]].'])
    assert text_of(events) == "A [1] B."
    assert dropped_of(events) == 1


async def test_bare_reference_reports_dropped_marker_to_callback():
    seen = []
    llm = FakeLLM(["x [[1]] y"])
    _ = [e async for e in stream_answer(llm, "m", [chunk()], [], on_dropped=seen.append)]
    assert seen == [Marker(1, "", bare=True)]


@pytest.mark.parametrize("sep", ["...", " ... ", "…", " … "])
@pytest.mark.parametrize("size", SIZES)
async def test_ellipsis_quote_with_both_parts_present_yields_two_citations(sep, size):
    answer = f'Dice [[1: "{P1}{sep}{P2}"]]. Fin'
    events = await collect(pieces(answer, size))
    assert text_of(events) == "Dice [1][2]. Fin"
    assert [P1 in citation_quotes(events)[0], P2 in citation_quotes(events)[1]] == [True, True]
    assert dropped_of(events) == 0


@pytest.mark.parametrize("size", SIZES)
async def test_ellipsis_quote_with_one_missing_part_keeps_one_and_drops_one(size):
    answer = f'Dice [[1: "{P1}... frase inventada que no existe"]]. Fin'
    events = await collect(pieces(answer, size))
    assert text_of(events) == "Dice [1]. Fin"
    assert len(citation_quotes(events)) == 1
    assert dropped_of(events) == 1


@pytest.mark.parametrize("size", SIZES)
async def test_quote_with_all_parts_missing_is_dropped_per_part(size):
    answer = 'Dice [[1: "frase inventada que no existe... otra frase que tampoco existe"]]. Fin'
    events = await collect(pieces(answer, size))
    assert text_of(events) == "Dice. Fin"
    assert citation_quotes(events) == []
    assert dropped_of(events) == 2


@pytest.mark.parametrize("size", SIZES)
async def test_quote_passages_joined_by_comma_are_split(size):
    answer = f'Dice [[1: "{P1}", "{P2}"]]. Fin'
    events = await collect(pieces(answer, size))
    assert text_of(events) == "Dice [1][2]. Fin"
    assert len(citation_quotes(events)) == 2
    assert dropped_of(events) == 0


@pytest.mark.parametrize("size", SIZES)
async def test_parts_under_four_words_are_ignored(size):
    answer = f'Dice [[1: "{P1}... y luego"]]. Fin'
    events = await collect(pieces(answer, size))
    assert text_of(events) == "Dice [1]. Fin"
    assert len(citation_quotes(events)) == 1
    assert dropped_of(events) == 0


async def test_split_part_reuses_number_of_an_already_cited_passage():
    events = await collect([f'A [[1: "{P1}"]] B [[1: "{P1}... {P2}"]].'])
    assert text_of(events) == "A [1] B [1][2]."
    assert len(citation_quotes(events)) == 2


async def test_split_marker_reports_each_dropped_part_to_callback():
    seen = []
    llm = FakeLLM([f'x [[1: "{P1}... frase inventada que no existe"]] y'])
    _ = [e async for e in stream_answer(llm, "m", [chunk()], [], on_dropped=seen.append)]
    assert seen == [Marker(1, "frase inventada que no existe")]
