import hashlib
from typing import Protocol, runtime_checkable

import numpy as np

DOC_PREFIX = "title: none | text: "
QUERY_PREFIX = "task: search result | query: "


@runtime_checkable
class Embedder(Protocol):
    dim: int

    def embed_documents(self, texts: list[str]) -> list[list[float]]: ...

    def embed_query(self, text: str) -> list[float]: ...


def _normalize(m: np.ndarray) -> list[list[float]]:
    m = np.asarray(m, dtype=np.float64)
    norms = np.linalg.norm(m, axis=1, keepdims=True)
    norms[norms == 0] = 1.0
    return (m / norms).tolist()


class FastEmbedEmbedder:
    """EmbeddingGemma through fastembed; the model is loaded on first use."""

    def __init__(self, model_name: str = "google/embeddinggemma-300m", dim: int = 768):
        self.model_name = model_name
        self.dim = dim
        self._model = None

    def _embed(self, texts: list[str]) -> list[list[float]]:
        if self._model is None:
            from fastembed import TextEmbedding

            self._model = TextEmbedding(model_name=self.model_name)
        return _normalize(np.array(list(self._model.embed(texts))))

    def embed_documents(self, texts: list[str]) -> list[list[float]]:
        return self._embed([DOC_PREFIX + t for t in texts])

    def embed_query(self, text: str) -> list[float]:
        return self._embed([QUERY_PREFIX + text])[0]


class FakeEmbedder:
    """Deterministic hash-based unit vectors for tests; no model download."""

    def __init__(self, dim: int = 768):
        self.dim = dim

    def _vec(self, text: str) -> np.ndarray:
        seed = int.from_bytes(hashlib.sha256(text.encode()).digest()[:8], "big")
        return np.random.default_rng(seed).standard_normal(self.dim)

    def embed_documents(self, texts: list[str]) -> list[list[float]]:
        return _normalize(np.array([self._vec(t) for t in texts]))

    def embed_query(self, text: str) -> list[float]:
        return self.embed_documents([text])[0]
