import os

import pytest
from tubelore_core import config
from tubelore_core.config import DEFAULT_LLM_MODEL, Settings, get_settings


def test_defaults(monkeypatch):
    # Settings() exports the developer's .env into os.environ, so clear every overridable var.
    for k in (
        "DATABASE_URL",
        "EMBEDDING_DIM",
        "EMBEDDING_MODEL",
        "LLM_MODEL",
        "LLM_API_BASE",
        "LLM_API_KEY",
        "LLM_MAX_TOKENS",
        "BRAIN_URL",
    ):
        monkeypatch.delenv(k, raising=False)
    s = Settings(_env_file=None)
    assert s.embedding_dim == 768
    assert s.llm_model == DEFAULT_LLM_MODEL
    assert s.llm_model.startswith("groq/")
    assert s.llm_api_base == ""
    assert s.llm_api_key.get_secret_value() == ""
    # Below Groq's free-tier 1,000 output-tokens-per-minute cap, which rejects larger requests.
    assert s.llm_max_tokens == 800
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
    monkeypatch.setenv("LLM_API_KEY", "super-secret")
    monkeypatch.setenv("BRAIN_INTERNAL_TOKEN", "tok-secret")
    s = Settings(_env_file=None)
    assert "super-secret" not in repr(s)
    assert "tok-secret" not in repr(s)
    assert s.llm_api_key.get_secret_value() == "super-secret"


def test_get_settings_cached(monkeypatch):
    get_settings.cache_clear()
    assert get_settings() is get_settings()
    get_settings.cache_clear()


def test_env_file_exported_without_overriding(monkeypatch, tmp_path):
    (tmp_path / ".env").write_text("GROQ_API_KEY=from-file\nOPENAI_API_KEY=from-file\n")
    monkeypatch.setattr(config, "REPO_ROOT", tmp_path)
    monkeypatch.delenv("GROQ_API_KEY", raising=False)
    monkeypatch.setenv("OPENAI_API_KEY", "from-env")
    try:
        Settings()
        assert os.environ["GROQ_API_KEY"] == "from-file"
        assert os.environ["OPENAI_API_KEY"] == "from-env"
    finally:
        os.environ.pop("GROQ_API_KEY", None)


def test_explicit_no_env_file_exports_nothing(monkeypatch, tmp_path):
    (tmp_path / ".env").write_text("ANTHROPIC_API_KEY=from-file\n")
    monkeypatch.setattr(config, "REPO_ROOT", tmp_path)
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    Settings(_env_file=None)
    assert "ANTHROPIC_API_KEY" not in os.environ


def test_default_llm_model_is_a_groq_model_that_follows_the_citation_format():
    # Verified 2026-12-13 against Groq's live model list; llama-3.3-70b-versatile was retired
    # and gpt-oss-120b ignores the [[n: "quote"]] marker format.
    from tubelore_core.config import DEFAULT_LLM_MODEL

    assert DEFAULT_LLM_MODEL == "groq/qwen/qwen3.8-27b"


def test_transcript_provider_defaults_to_free_ytdlp(monkeypatch):
    from tubelore_core.config import Settings

    monkeypatch.delenv("TRANSCRIPT_PROVIDER", raising=False)
    monkeypatch.delenv("SUPADATA_API_KEY", raising=False)
    s = Settings(_env_file=None)
    assert s.transcript_provider == "ytdlp"
    assert s.supadata_api_key.get_secret_value() == ""
    monkeypatch.setenv("TRANSCRIPT_PROVIDER", "supadata")
    monkeypatch.setenv("SUPADATA_API_KEY", "sk-x")
    s = Settings(_env_file=None)
    assert s.transcript_provider == "supadata"
    assert "sk-x" not in repr(s)


def test_llm_max_tokens_from_env(monkeypatch):
    monkeypatch.setenv("LLM_MAX_TOKENS", "300")
    assert Settings(_env_file=None).llm_max_tokens == 300
    monkeypatch.setenv("LLM_MAX_TOKENS", "0")
    assert Settings(_env_file=None).llm_max_tokens is None


def test_llm_max_tokens_rejects_negative(monkeypatch):
    from pydantic import ValidationError

    monkeypatch.setenv("LLM_MAX_TOKENS", "-1")
    with pytest.raises(ValidationError):
        Settings(_env_file=None)


@pytest.mark.parametrize("value", ["", "  "])
def test_llm_max_tokens_empty_means_default(monkeypatch, value):
    monkeypatch.setenv("LLM_MAX_TOKENS", value)
    assert Settings(_env_file=None).llm_max_tokens == 800


ROUTER_VARS = (
    "PAID_LLM_MODEL",
    "DEEP_LLM_MODEL",
    "FREE_LLM_INPUT_TPM",
    "OWNER_LLM_MONTHLY_USD",
    "OWNER_LLM_USER_DAILY_PAID_ANSWERS",
    "PAID_LLM_USD_PER_MTOK_IN",
    "PAID_LLM_USD_PER_MTOK_OUT",
)


def clear_router_env(monkeypatch):
    for k in ROUTER_VARS:
        monkeypatch.delenv(k, raising=False)


def test_router_defaults(monkeypatch):
    clear_router_env(monkeypatch)
    s = Settings(_env_file=None)
    assert s.paid_llm_model == ""
    assert s.free_llm_input_tpm == 7000
    assert s.owner_llm_monthly_usd == 2
    assert s.owner_llm_user_daily_paid_answers == 5
    assert (s.paid_llm_usd_per_mtok_in, s.paid_llm_usd_per_mtok_out) == (0.40, 1.60)


def test_router_env_overrides(monkeypatch):
    clear_router_env(monkeypatch)
    monkeypatch.setenv("PAID_LLM_MODEL", "openai/gpt-4.1-mini")
    monkeypatch.setenv("FREE_LLM_INPUT_TPM", "0")
    monkeypatch.setenv("OWNER_LLM_MONTHLY_USD", "3.5")
    monkeypatch.setenv("OWNER_LLM_USER_DAILY_PAID_ANSWERS", "0")
    monkeypatch.setenv("PAID_LLM_USD_PER_MTOK_IN", "1")
    monkeypatch.setenv("PAID_LLM_USD_PER_MTOK_OUT", "2")
    s = Settings(_env_file=None)
    assert s.paid_llm_model == "openai/gpt-4.1-mini"
    assert s.free_llm_input_tpm == 0
    assert s.owner_llm_monthly_usd == 3.5
    assert s.owner_llm_user_daily_paid_answers == 0
    assert (s.paid_llm_usd_per_mtok_in, s.paid_llm_usd_per_mtok_out) == (1, 2)


def test_blank_router_env_reads_as_default(monkeypatch):
    clear_router_env(monkeypatch)
    monkeypatch.setenv("OWNER_LLM_MONTHLY_USD", "")
    monkeypatch.setenv("FREE_LLM_INPUT_TPM", " ")
    s = Settings(_env_file=None)
    assert (s.owner_llm_monthly_usd, s.free_llm_input_tpm) == (2, 7000)


def test_deep_llm_model_alias_fills_paid_model_when_unset(monkeypatch):
    clear_router_env(monkeypatch)
    monkeypatch.setenv("DEEP_LLM_MODEL", "openai/gpt-4o-mini")
    s = Settings(_env_file=None)
    assert s.paid_llm_model == "openai/gpt-4o-mini"
    assert s.paid_model_from_deprecated_env


def test_paid_llm_model_wins_over_deep_alias(monkeypatch):
    clear_router_env(monkeypatch)
    monkeypatch.setenv("DEEP_LLM_MODEL", "openai/old")
    monkeypatch.setenv("PAID_LLM_MODEL", "openai/new")
    s = Settings(_env_file=None)
    assert s.paid_llm_model == "openai/new"
    assert not s.paid_model_from_deprecated_env
