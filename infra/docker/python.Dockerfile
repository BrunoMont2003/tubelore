# Brain (FastAPI) and ingestion worker share one image; the compose service picks the command.
FROM ghcr.io/astral-sh/uv:python3.12-bookworm-slim

ENV UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    UV_PYTHON_DOWNLOADS=never \
    PYTHONUNBUFFERED=1 \
    FASTEMBED_CACHE_PATH=/models

WORKDIR /app

# Dependencies first so code edits do not invalidate the (large) dependency layer.
COPY pyproject.toml uv.lock .python-version ./
COPY packages/core-py/pyproject.toml packages/core-py/pyproject.toml
COPY services/brain/pyproject.toml services/brain/pyproject.toml
COPY services/worker/pyproject.toml services/worker/pyproject.toml
RUN mkdir -p packages/core-py/src/tubelore_core services/brain/src/tubelore_brain \
        services/worker/src/tubelore_worker \
    && touch packages/core-py/src/tubelore_core/__init__.py \
        services/brain/src/tubelore_brain/__init__.py \
        services/worker/src/tubelore_worker/__init__.py \
    && uv sync --frozen --no-dev --all-packages --no-install-workspace

COPY packages/core-py/src packages/core-py/src
COPY services/brain/src services/brain/src
COPY services/worker/src services/worker/src
RUN uv sync --frozen --no-dev --all-packages

RUN useradd --create-home --uid 10001 tubelore && mkdir -p /models && chown tubelore /models
USER tubelore
ENV PATH="/app/.venv/bin:$PATH"

CMD ["uvicorn", "tubelore_brain.app:app", "--host", "0.0.0.0", "--port", "8001"]
