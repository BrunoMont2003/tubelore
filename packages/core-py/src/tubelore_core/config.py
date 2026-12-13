from functools import lru_cache
from pathlib import Path

from pydantic import SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict

REPO_ROOT = Path(__file__).resolve().parents[4]


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=REPO_ROOT / ".env", env_file_encoding="utf-8", extra="ignore"
    )

    database_url: str = "postgresql://tubelore:tubelore@localhost:54329/tubelore"
    database_url_test: str = "postgresql://tubelore:tubelore@localhost:54329/tubelore_test"
    gemini_api_key: SecretStr = SecretStr("")
    llm_model: str = "gemini/gemini-flash-latest"
    embedding_model: str = "google/embeddinggemma-300m"
    embedding_dim: int = 768
    brain_url: str = "http://localhost:8001"
    brain_internal_token: SecretStr = SecretStr("change-me")


@lru_cache
def get_settings() -> Settings:
    return Settings()
