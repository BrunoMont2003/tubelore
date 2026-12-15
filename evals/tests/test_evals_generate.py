import pytest
from conftest import seg, uid
from tubelore_evals.generate import (
    RateLimited,
    build_messages,
    call_with_retries,
    clean_question,
    generate_items,
    sample_chunks,
)

WORDS = "alfa bravo charlie delta echo foxtrot golf hotel india juliett".split()


def long_chunk(tag: str, start: float = 0.0) -> list[dict]:
    """Four segments, 64 distinct-ish words in total."""
    segs = []
    for i in range(4):
        text = " ".join(f"{tag}{w}{i}" for w in WORDS + WORDS[:6])
        segs.append(seg(start + i * 4.0, text))
    return segs


SHORT = [seg(0.0, "only five words in here")]


class FakeCompleter:
    def __init__(self, reply="What is the answer?", fail_times=0):
        self.reply, self.calls, self.fail_times = reply, [], fail_times

    def complete(self, *, model, messages):
        self.calls.append((model, messages))
        if self.fail_times > 0:
            self.fail_times -= 1
            raise RateLimited("429")
        return self.reply


def sources():
    return [
        {
            "ref": "@Es",
            "videos": [
                {
                    "youtube_id": uid(),
                    "language": "es",
                    "chunks": [long_chunk(f"es{v}c{c}x", c * 60.0) for c in range(3)] + [SHORT],
                }
                for v in range(4)
            ],
        },
        {
            "ref": "@En",
            "videos": [
                {
                    "youtube_id": uid(),
                    "language": "en",
                    "chunks": [long_chunk(f"en{v}c{c}x") for c in range(3)],
                }
                for v in range(4)
            ],
        },
    ]


def test_build_messages_contains_only_chunk_text_and_language():
    chunk_text = "the quick brown fox jumps over the lazy dog " * 8
    messages = build_messages(chunk_text.strip(), "Spanish")
    user = [m for m in messages if m["role"] == "user"]
    assert len(user) == 1
    assert chunk_text.strip() in user[0]["content"]
    assert "Spanish" in user[0]["content"] or "Spanish" in messages[0]["content"]
    # nothing but instructions + chunk text: no ids, titles or channel names are passed in
    assert user[0]["content"].replace(chunk_text.strip(), "").count("@") == 0


def test_clean_question_strips_quotes_labels_and_extra_lines():
    assert clean_question('  "Why does he sell?"  ') == "Why does he sell?"
    assert clean_question("Question: Why?\nExplanation: because") == "Why?"
    assert clean_question("¿Por qué vende?") == "¿Por qué vende?"
    assert clean_question("   ") == ""


def test_call_with_retries_backs_off_on_rate_limit():
    sleeps = []
    calls = {"n": 0}

    def flaky():
        calls["n"] += 1
        if calls["n"] < 3:
            raise RateLimited("429")
        return "ok"

    assert call_with_retries(flaky, retries=3, base_delay=2.0, sleep=sleeps.append) == "ok"
    assert sleeps == [2.0, 4.0]


def test_call_with_retries_gives_up_and_ignores_other_errors():
    sleeps = []

    def always():
        raise RateLimited("429")

    with pytest.raises(RateLimited):
        call_with_retries(always, retries=2, base_delay=1.0, sleep=sleeps.append)
    assert sleeps == [1.0, 2.0]

    def boom():
        raise ValueError("nope")

    sleeps.clear()
    with pytest.raises(ValueError):
        call_with_retries(boom, retries=2, base_delay=1.0, sleep=sleeps.append)
    assert sleeps == []


def test_sample_chunks_skips_short_spreads_videos_and_is_deterministic(seed, conn):
    ws = seed(sources())
    a = sample_chunks(conn, ws, "@Es", 4, seed=7)
    b = sample_chunks(conn, ws, "@Es", 4, seed=7)
    assert [c.id for c in a] == [c.id for c in b]
    assert len(a) == 4
    assert len({c.video_youtube_id for c in a}) == 4  # one chunk per video first
    assert all(len(c.text.split()) >= 60 for c in a)
    assert all(c.language == "es" for c in a)


def test_sample_chunks_more_than_videos_and_more_than_available(seed, conn):
    ws = seed(sources())
    got = sample_chunks(conn, ws, "@En", 7, seed=1)
    assert len(got) == 7
    assert len({c.id for c in got}) == 7
    assert len(sample_chunks(conn, ws, "@En", 500, seed=1)) == 12  # 4 videos x 3 chunks


def test_generate_items_mix_fields_and_prompt_isolation(seed, conn):
    ws = seed(sources())
    completer = FakeCompleter(reply='"What does he say?"')
    sleeps = []
    items = generate_items(
        conn,
        ws,
        completer,
        model="fake/model",
        per_channel=10,
        seed=3,
        delay=0.5,
        sleep=sleeps.append,
    )
    assert len(items) == 20
    es = [i for i in items if i.source_channel == "@Es"]
    en = [i for i in items if i.source_channel == "@En"]
    assert (len(es), len(en)) == (10, 10)
    assert sum(i.question_lang == "es" for i in es) == 7  # 70% same language
    assert sum(i.question_lang == "en" for i in es) == 3  # 30% cross-lingual
    assert sum(i.question_lang == "en" for i in en) == 7
    assert sum(i.question_lang == "es" for i in en) == 3
    assert len({i.id for i in items}) == 20
    assert all(i.kind == "synthetic" and i.question == "What does he say?" for i in items)
    for i in items:
        assert i.expected_end_s > i.expected_start_s
    assert sleeps.count(0.5) == 20  # one delay per LLM call
    assert all(m == "fake/model" for m, _ in completer.calls)
    # each prompt contains the sampled chunk text and nothing identifying it
    for _, messages in completer.calls:
        blob = "\n".join(m["content"] for m in messages)
        assert "@Es" not in blob and "@En" not in blob
        assert "youtube" not in blob.lower()


def test_generate_items_deterministic_and_retries_on_429(seed, conn):
    ws = seed(sources())
    kwargs = dict(model="m", per_channel=5, seed=11, delay=0.0, sleep=lambda s: None)
    first = generate_items(conn, ws, FakeCompleter(), **kwargs)
    second = generate_items(conn, ws, FakeCompleter(fail_times=2), **kwargs)
    assert first == second


def test_generate_items_skips_empty_questions(seed, conn):
    ws = seed(sources())
    items = generate_items(
        conn,
        ws,
        FakeCompleter(reply="   "),
        model="m",
        per_channel=3,
        seed=1,
        delay=0.0,
        sleep=lambda s: None,
    )
    assert items == []


def test_generate_items_can_be_limited_to_one_channel(seed, conn):
    ws = seed(sources())
    items = generate_items(
        conn,
        ws,
        FakeCompleter(reply='"What does he say?"'),
        model="fake/model",
        per_channel=5,
        seed=3,
        delay=0,
        sleep=lambda s: None,
        channels=["@En"],
    )
    assert len(items) == 5
    assert {i.source_channel for i in items} == {"@En"}
