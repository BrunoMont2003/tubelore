"""Brain service: hybrid retrieval + streamed, citation-verified answers.

`POST /v1/answer` takes `{workspace_id, messages: [{role, content}], model?}` and requires
`Authorization: Bearer <BRAIN_INTERNAL_TOKEN>` (401 otherwise). The response is
`text/event-stream` with these events (JSON data):

- `token`:    `{"text": str}` — answer text; verified citations appear inline as `[n]`.
- `citation`: `{"n": int, "video_youtube_id": str, "title": str|null, "quote": str,
              "start_s": int, "url": str}` — sent once, before the first `[n]` that uses it.
              `start_s` comes from the matched caption segment, never from the LLM.
- `done`:     `{"dropped_citations": int, "retrieved": int, "usage": object|null}` — last event.
- `error`:    `{"message": str}` — generic message, no stack trace; ends the stream.
"""

import asyncio
import hmac
import json
import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Literal

from fastapi import FastAPI, HTTPException, Request
from pydantic import BaseModel, Field
from sse_starlette.sse import EventSourceResponse
from starlette.responses import JSONResponse
from starlette.routing import get_route_path
from starlette.types import ASGIApp, Receive, Scope, Send
from tubelore_core.config import Settings, get_settings
from tubelore_core.db import make_pool
from tubelore_core.embeddings import check_embedding_model, make_embedder

from tubelore_brain.answer import NO_ANSWER_TEXT, stream_answer
from tubelore_brain.llm import LLMConfigError, make_llm_client
from tubelore_brain.retrieval import hybrid_search

log = logging.getLogger("tubelore_brain")

# Default shipped in tubelore_core config; never a valid credential.
PLACEHOLDER_TOKEN = "change-me"

# Routed paths reachable without credentials; everything else requires the bearer token.
OPEN_PATHS = frozenset({"/healthz"})


def _expected_token(settings: Settings) -> str:
    return settings.brain_internal_token.get_secret_value().strip()


def token_configured(settings: Settings) -> bool:
    token = _expected_token(settings)
    return bool(token) and token != PLACEHOLDER_TOKEN


class BearerGuard:
    """Pure ASGI guard, deny-by-default: only `OPEN_PATHS` are reachable without the token.

    Runs before routing so the body is never parsed unauthenticated, and decides on the routed
    path (ASGI `root_path` removed) so a mount prefix can never bypass it.
    Fails closed: 503 when the token is unset/placeholder, 401 when missing, empty, wrong or
    when more than one `Authorization` header is sent.
    """

    def __init__(self, app: ASGIApp):
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "lifespan":
            await self.app(scope, receive, send)
            return
        if scope["type"] != "http":
            await send({"type": "websocket.close", "code": 1008})
            return
        if get_route_path(scope) in OPEN_PATHS:
            await self.app(scope, receive, send)
            return
        settings: Settings = scope["app"].state.settings
        response: JSONResponse | None = None
        if not token_configured(settings):
            response = JSONResponse({"detail": "Brain token not configured"}, status_code=503)
        else:
            values = [v for k, v in scope["headers"] if k.lower() == b"authorization"]
            header = values[0].decode("latin-1") if len(values) == 1 else ""
            scheme, _, given = header.partition(" ")
            expected = _expected_token(settings)
            if (
                scheme.lower() != "bearer"
                or not given
                or not hmac.compare_digest(given.encode(), expected.encode())
            ):
                response = JSONResponse(
                    {"detail": "Unauthorized"},
                    status_code=401,
                    headers={"WWW-Authenticate": "Bearer"},
                )
        if response is not None:
            await response(scope, receive, send)
            return
        await self.app(scope, receive, send)


class Message(BaseModel):
    role: Literal["user", "assistant"]
    content: str


class AnswerRequest(BaseModel):
    workspace_id: str
    messages: list[Message] = Field(min_length=1)
    model: str | None = None


def _sse(event: str, data: dict) -> dict[str, str]:
    return {"event": event, "data": json.dumps(data, ensure_ascii=False)}


def create_app(*, pool=None, embedder=None, llm=None, settings: Settings | None = None) -> FastAPI:
    """Dependencies are created at startup unless injected (tests)."""

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        cfg = settings or get_settings()
        owns_pool = pool is None
        app.state.settings = cfg
        app.state.pool = pool or make_pool(cfg.database_url)
        if embedder is None:
            with app.state.pool.connection() as conn:  # refuse to search mixed vectors
                check_embedding_model(conn, cfg.embedding_model)
        app.state.embedder = embedder or make_embedder(cfg.embedding_model, cfg.embedding_dim)
        app.state.llm = llm or make_llm_client(cfg)  # unknown provider fails at startup
        app.state.llm_injected = llm is not None
        if not token_configured(cfg):
            log.warning("BRAIN_INTERNAL_TOKEN is unset or the placeholder; routes return 503")
        try:
            yield
        finally:
            if owns_pool:
                app.state.pool.close()

    app = FastAPI(
        title="tubelore-brain",
        lifespan=lifespan,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
    )
    if settings or pool or embedder or llm:
        app.state.settings = settings or get_settings()
        app.state.pool, app.state.embedder, app.state.llm = pool, embedder, llm
        app.state.llm_injected = llm is not None

    app.add_middleware(BearerGuard)

    @app.get("/healthz")
    def healthz() -> dict[str, str]:
        return {"status": "ok"}

    def retrieve(state, workspace_id: str, query: str):
        with state.pool.connection() as conn:
            return hybrid_search(conn, state.embedder, workspace_id, query)

    @app.post("/v1/answer")
    async def answer(body: AnswerRequest, request: Request) -> EventSourceResponse:
        state = request.app.state
        model = body.model or state.settings.llm_model
        last_user = next((m for m in reversed(body.messages) if m.role == "user"), None)
        if last_user is None:
            raise HTTPException(422, "messages must contain a user message")
        history = [m.model_dump() for m in body.messages]
        llm_client = state.llm
        if body.model and not state.llm_injected:
            try:  # a per-request model may belong to another provider than LLM_MODEL
                llm_client = make_llm_client(state.settings, model)
            except LLMConfigError as e:
                raise HTTPException(422, str(e)) from e

        async def events() -> AsyncIterator[dict[str, str]]:
            try:
                chunks = await asyncio.to_thread(
                    retrieve, state, body.workspace_id, last_user.content
                )
                if not chunks:
                    yield _sse("token", {"text": NO_ANSWER_TEXT})
                    yield _sse("done", {"dropped_citations": 0, "retrieved": 0, "usage": None})
                    return
                answer = stream_answer(
                    llm_client, model, chunks, history, max_tokens=state.settings.llm_max_tokens
                )
                async for event, data in answer:
                    yield _sse(event, data)
            except Exception:
                log.exception("answer failed")
                yield _sse("error", {"message": "Answer generation failed."})

        return EventSourceResponse(events())

    return app


app = create_app()
