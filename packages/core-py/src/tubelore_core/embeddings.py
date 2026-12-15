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


LOCAL_DEFAULT_MODEL = "google/embeddinggemma-300m"
# Model ids with one of these prefixes are served by an API through LiteLLM; anything else is a
# local fastembed model. The provider reads its key from the usual env var (OPENAI_API_KEY...).
LITELLM_EMBEDDING_PREFIXES = (
    "openai/",
    "azure/",
    "gemini/",
    "vertex_ai/",
    "voyage/",
    "jina_ai/",
    "cohere/",
    "mistral/",
    "bedrock/",
    "ollama/",
)


class LiteLLMEmbedder:
    """Any embedding API LiteLLM supports, asked for `dim` dimensions and L2-normalized."""

    def __init__(self, model: str, dim: int, *, batch_size: int = 256):
        self.model = model
        self.dim = dim
        self.batch_size = batch_size

    def _embed(self, texts: list[str]) -> list[list[float]]:
        import litellm

        out: list[list[float]] = []
        for i in range(0, len(texts), self.batch_size):
            batch = texts[i : i + self.batch_size]
            resp = litellm.embedding(
                model=self.model, input=batch, dimensions=self.dim, num_retries=3
            )
            vectors = [item["embedding"] for item in resp["data"]]
            if any(len(v) != self.dim for v in vectors):
                raise ValueError(
                    f"{self.model} returned {len(vectors[0])} dimensions, "
                    f"expected {self.dim} (EMBEDDING_DIM)"
                )
            out.extend(_normalize(np.array(vectors)))
        return out

    def embed_documents(self, texts: list[str]) -> list[list[float]]:
        return self._embed(texts)

    def embed_query(self, text: str) -> list[float]:
        return self._embed([text])[0]


def make_embedder(model: str, dim: int) -> Embedder:
    if model.startswith(LITELLM_EMBEDDING_PREFIXES):
        return LiteLLMEmbedder(model, dim)
    return FastEmbedEmbedder(model, dim)


class EmbeddingModelMismatch(RuntimeError):
    """Stored vectors come from another model; mixing models silently breaks search."""


_META_KEY = "embedding_model"


def record_embedding_model(conn, model: str) -> None:
    conn.execute(
        "insert into app_meta (key, value) values (%s, %s) "
        "on conflict (key) do update set value = excluded.value, updated_at = now()",
        (_META_KEY, model),
    )


def check_embedding_model(conn, model: str) -> None:
    """Raise unless the stored chunks were embedded with `model`; record it on an empty index."""
    row = conn.execute("select value from app_meta where key = %s", (_META_KEY,)).fetchone()
    has_chunks = conn.execute("select exists (select 1 from chunks)").fetchone()[0]
    if row is None:
        if not has_chunks:
            record_embedding_model(conn, model)
            return
        stored = LOCAL_DEFAULT_MODEL  # indexed before the guard existed
    else:
        stored = row[0]
    if stored != model:
        raise EmbeddingModelMismatch(
            f"chunks were embedded with {stored!r} but EMBEDDING_MODEL is {model!r}; "
            "run `tubelore-worker reindex` to re-embed them with the new model"
        )
