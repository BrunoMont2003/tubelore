from functools import lru_cache
from pathlib import Path
from typing import Any

from dotenv import load_dotenv
from pydantic import Field, PrivateAttr, SecretStr, field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

REPO_ROOT = Path(__file__).resolve().parents[4]

# Groq model used when LLM_MODEL is unset (LiteLLM id). Easy to change in one place.
# Verified against Groq's live model list on 2026-12-13: follows the [[n: "quote"]] format,
# multilingual, ~3.5 s per cited answer. (llama-3.3-70b-versatile was retired; gpt-oss-120b
# ignores the marker format.)
DEFAULT_LLM_MODEL = "groq/qwen/qwen3.8-27b"
DEFAULT_LLM_MAX_TOKENS = 800


def _env_path() -> Path:
    return REPO_ROOT / ".env"


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=REPO_ROOT / ".env", env_file_encoding="utf-8", extra="ignore"
    )

    database_url: str = "postgresql://tubelore:tubelore@localhost:54329/tubelore"
    database_url_test: str = "postgresql://tubelore:tubelore@localhost:54329/tubelore_test"
    # LiteLLM id (`groq/...`, `openrouter/...`, `gemini/...`) or a CLI harness (`cli:claude`).
    llm_model: str = DEFAULT_LLM_MODEL
    # Paid model (LiteLLM id) the router uses when the free `llm_model` cannot take a call, within
    # the owner caps below. Empty = no paid route. Falls back to the deprecated DEEP_LLM_MODEL.
    paid_llm_model: str = ""
    deep_llm_model: str = ""  # deprecated alias of `paid_llm_model`
    # Free model's input tokens per minute; a call that does not fit goes to the paid model.
    # 0 = no free limit (always free first).
    free_llm_input_tpm: int = Field(default=7000, ge=0)
    # Monthly USD the owner's paid model may spend on users without an own key; 0 = no paid route.
    owner_llm_monthly_usd: float = Field(default=2.0, ge=0)
    # Paid answers per user and UTC day; 0 = no per-user cap.
    owner_llm_user_daily_paid_answers: int = Field(default=5, ge=0)
    # Price per million tokens, used only when LiteLLM's cost map does not know the paid model.
    paid_llm_usd_per_mtok_in: float = Field(default=0.40, ge=0)
    paid_llm_usd_per_mtok_out: float = Field(default=1.60, ge=0)
    # Optional generic key/base passed to LiteLLM; provider-specific variables
    # (GROQ_API_KEY, OPENROUTER_API_KEY, ...) are picked up by LiteLLM itself.
    llm_api_key: SecretStr = SecretStr("")
    llm_api_base: str = ""
    llm_cli_timeout_s: float = 300.0
    # Output cap per answer. Groq's free tier rejects any request whose expected output exceeds
    # its 1,000 output-tokens-per-minute limit, so the default stays below it; 0 = no cap.
    llm_max_tokens: int | None = Field(default=DEFAULT_LLM_MAX_TOKENS, ge=0)
    embedding_model: str = "google/embeddinggemma-300m"
    embedding_dim: int = 768
    # Transcript source for ingestion: "ytdlp" (free, IP rate limited), "supadata" (hosted API)
    # or "chain" (every provider with a key, free monthly quotas first, then the paid one).
    transcript_provider: str = "ytdlp"
    supadata_api_key: SecretStr = SecretStr("")
    fetchtranscript_api_key: SecretStr = SecretStr("")
    brain_url: str = "http://localhost:8001"
    brain_internal_token: SecretStr = SecretStr("change-me")

    _paid_from_deprecated: bool = PrivateAttr(default=False)

    @field_validator(
        "free_llm_input_tpm",
        "owner_llm_monthly_usd",
        "owner_llm_user_daily_paid_answers",
        "paid_llm_usd_per_mtok_in",
        "paid_llm_usd_per_mtok_out",
        mode="before",
    )
    @classmethod
    def _blank_router_value_means_default(cls, v: Any, info) -> Any:
        if isinstance(v, str) and not v.strip():
            return cls.model_fields[info.field_name].default
        return v

    @model_validator(mode="after")
    def _paid_model_from_deprecated_alias(self):
        if not self.paid_llm_model.strip() and self.deep_llm_model.strip():
            self.paid_llm_model = self.deep_llm_model.strip()
            self._paid_from_deprecated = True
        return self

    @property
    def paid_model_from_deprecated_env(self) -> bool:
        """True when `paid_llm_model` was taken from the deprecated DEEP_LLM_MODEL."""
        return self._paid_from_deprecated

    @field_validator("llm_max_tokens", mode="before")
    @classmethod
    def _blank_means_default(cls, v: Any) -> Any:
        # `LLM_MAX_TOKENS=` in .env reads as "unset", not as a startup error.
        return DEFAULT_LLM_MAX_TOKENS if isinstance(v, str) and not v.strip() else v

    @field_validator("llm_max_tokens")
    @classmethod
    def _zero_means_no_cap(cls, v: int | None) -> int | None:
        return v or None

    def __init__(self, **values: Any):
        # pydantic-settings reads the env file into fields but does not export it, so LiteLLM
        # would never see provider keys. Export it without overriding variables already set.
        env_file = values.setdefault("_env_file", _env_path())
        if env_file is not None:
            load_dotenv(env_file, override=False)
        super().__init__(**values)


@lru_cache
def get_settings() -> Settings:
    return Settings()
