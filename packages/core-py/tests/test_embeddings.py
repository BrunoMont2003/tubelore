import math

import pytest
from tubelore_core.embeddings import Embedder, FakeEmbedder, FastEmbedEmbedder


def norm(v):
    return math.sqrt(sum(x * x for x in v))


def test_fake_embedder_dim_and_normalized():
    e = FakeEmbedder(dim=768)
    vecs = e.embed_documents(["hola mundo", "hello world"])
    assert e.dim == 768
    assert len(vecs) == 2
    assert all(len(v) == 768 for v in vecs)
    assert all(abs(norm(v) - 1.0) < 1e-6 for v in vecs)


def test_fake_embedder_deterministic_and_distinct():
    a, b = FakeEmbedder(dim=16), FakeEmbedder(dim=16)
    assert a.embed_query("x") == b.embed_query("x")
    assert a.embed_query("x") != a.embed_query("y")
    assert a.embed_documents(["x"])[0] == a.embed_query("x")


def test_fake_embedder_satisfies_protocol():
    assert isinstance(FakeEmbedder(dim=4), Embedder)


@pytest.mark.slow
def test_fastembed_real_model():
    e = FastEmbedEmbedder("google/embeddinggemma-300m")
    v = e.embed_query("hola")
    assert len(v) == e.dim == 768
    assert abs(norm(v) - 1.0) < 1e-3
