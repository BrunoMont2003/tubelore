import math

import pytest
from tubelore_core.embeddings import (
    EmbeddingModelMismatch,
    FakeEmbedder,
    FastEmbedEmbedder,
    LiteLLMEmbedder,
    check_embedding_model,
    make_embedder,
    record_embedding_model,
)


def test_factory_local_model_uses_fastembed():
    e = make_embedder("google/embeddinggemma-300m", 768)
    assert isinstance(e, FastEmbedEmbedder)


@pytest.mark.parametrize("model", ["openai/text-embedding-3-small", "jina_ai/jina-v5", "ollama/x"])
def test_factory_api_models_use_litellm(model):
    e = make_embedder(model, 768)
    assert isinstance(e, LiteLLMEmbedder)
    assert e.model == model and e.dim == 768


def test_litellm_embedder_batches_requests_dims_and_normalizes(monkeypatch):
    calls = []

    def fake_embedding(**kw):
        calls.append(kw)
        return {"data": [{"embedding": [3.0, 4.0] + [0.0] * 766} for _ in kw["input"]]}

    monkeypatch.setattr("litellm.embedding", fake_embedding)
    e = LiteLLMEmbedder("openai/text-embedding-3-small", 768, batch_size=2)
    out = e.embed_documents(["a", "b", "c"])
    assert [len(c["input"]) for c in calls] == [2, 1]
    assert all(
        c["dimensions"] == 768 and c["model"] == "openai/text-embedding-3-small" for c in calls
    )
    assert calls[0]["input"] == ["a", "b"]  # no model-specific prefixes for API models
    assert len(out) == 3 and math.isclose(out[0][0], 0.6) and math.isclose(out[0][1], 0.8)
    assert len(e.embed_query("q")) == 768


def test_litellm_embedder_rejects_wrong_dimension(monkeypatch):
    monkeypatch.setattr("litellm.embedding", lambda **kw: {"data": [{"embedding": [1.0] * 1536}]})
    with pytest.raises(ValueError, match="1536.*768"):
        LiteLLMEmbedder("openai/text-embedding-3-small", 768).embed_query("q")


def test_guard_records_model_on_empty_index(conn):
    check_embedding_model(conn, "openai/text-embedding-3-small")
    row = conn.execute("select value from app_meta where key = 'embedding_model'").fetchone()
    assert row == ("openai/text-embedding-3-small",)


def _add_chunk(conn):
    vid = conn.execute("insert into videos (youtube_id) values ('v') returning id").fetchone()[0]
    conn.execute(
        "insert into chunks (video_id, ord, start_s, end_s, text, segments, language, embedding) "
        "values (%s, 0, 0, 1, 't', '[]', 'es', %s)",
        (vid, FakeEmbedder(768).embed_query("t")),
    )


def test_guard_accepts_matching_model(conn):
    record_embedding_model(conn, "m1")
    _add_chunk(conn)
    check_embedding_model(conn, "m1")


def test_guard_rejects_other_model_when_chunks_exist(conn):
    record_embedding_model(conn, "m1")
    _add_chunk(conn)
    with pytest.raises(EmbeddingModelMismatch, match="m1.*m2.*reindex"):
        check_embedding_model(conn, "m2")
    assert conn.execute("select value from app_meta").fetchone() == ("m1",)


def test_guard_treats_unrecorded_existing_chunks_as_legacy_local_model(conn):
    # Chunks indexed before the guard existed were all embedded with the local default.
    _add_chunk(conn)
    with pytest.raises(EmbeddingModelMismatch):
        check_embedding_model(conn, "openai/text-embedding-3-small")
    check_embedding_model(conn, "google/embeddinggemma-300m")
