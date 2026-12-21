from functools import lru_cache
from pathlib import Path
from typing import Any

from dotenv import load_dotenv
from pydantic import Field, SecretStr, field_validator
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
    # Model for deep-mode questions without an own key (tool loop and final answer); same id
    # format as `llm_model`. Empty = use `llm_model`. A `cli:` model makes deep fall back to
    # standard (no tool calling).
    deep_llm_model: str = ""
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
    # Transcript source for ingestion: "ytdlp" (free, IP rate limited) or "supadata" (hosted API).
    transcript_provider: str = "ytdlp"
    supadata_api_key: SecretStr = SecretStr("")
    brain_url: str = "http://localhost:8001"
    brain_internal_token: SecretStr = SecretStr("change-me")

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
