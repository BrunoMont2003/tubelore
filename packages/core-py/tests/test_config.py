from tubelore_core.config import Settings, get_settings


def test_defaults(monkeypatch):
    for k in ("DATABASE_URL", "EMBEDDING_DIM", "LLM_MODEL", "BRAIN_URL"):
        monkeypatch.delenv(k, raising=False)
    s = Settings(_env_file=None)
    assert s.embedding_dim == 768
    assert s.llm_model == "gemini/gemini-flash-latest"
    assert s.embedding_model == "google/embeddinggemma-300m"
    assert s.brain_url == "http://localhost:8001"


def test_env_overrides(monkeypatch):
    monkeypatch.setenv("DATABASE_URL", "postgresql://u:p@h:1/d")
    monkeypatch.setenv("EMBEDDING_DIM", "384")
    monkeypatch.setenv("LLM_MODEL", "x/y")
    s = Settings(_env_file=None)
    assert s.database_url == "postgresql://u:p@h:1/d"
    assert s.embedding_dim == 384
    assert s.llm_model == "x/y"


def test_secrets_not_in_repr(monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "super-secret")
    monkeypatch.setenv("BRAIN_INTERNAL_TOKEN", "tok-secret")
    s = Settings(_env_file=None)
    assert "super-secret" not in repr(s)
    assert "tok-secret" not in repr(s)
    assert s.gemini_api_key.get_secret_value() == "super-secret"


def test_get_settings_cached(monkeypatch):
    get_settings.cache_clear()
    assert get_settings() is get_settings()
    get_settings.cache_clear()
