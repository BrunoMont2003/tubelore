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
from typing import Annotated, Literal

from fastapi import Depends, FastAPI, Header, HTTPException, Request
from pydantic import BaseModel, Field
from sse_starlette.sse import EventSourceResponse
from tubelore_core.config import Settings, get_settings
from tubelore_core.db import make_pool
from tubelore_core.embeddings import FastEmbedEmbedder

from tubelore_brain.answer import NO_ANSWER_TEXT, LiteLLMClient, stream_answer
from tubelore_brain.retrieval import hybrid_search

log = logging.getLogger("tubelore_brain")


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
        app.state.embedder = embedder or FastEmbedEmbedder(cfg.embedding_model, cfg.embedding_dim)
        app.state.llm = llm or LiteLLMClient()
        try:
            yield
        finally:
            if owns_pool:
                app.state.pool.close()

    app = FastAPI(title="tubelore-brain", lifespan=lifespan)
    if settings or pool or embedder or llm:
        app.state.settings = settings or get_settings()
        app.state.pool, app.state.embedder, app.state.llm = pool, embedder, llm

    def require_token(
        request: Request, authorization: Annotated[str | None, Header()] = None
    ) -> None:
        expected = request.app.state.settings.brain_internal_token.get_secret_value()
        scheme, _, given = (authorization or "").partition(" ")
        if scheme.lower() != "bearer" or not hmac.compare_digest(given.encode(), expected.encode()):
            raise HTTPException(401, "Unauthorized", headers={"WWW-Authenticate": "Bearer"})

    @app.get("/healthz")
    def healthz() -> dict[str, str]:
        return {"status": "ok"}

    def retrieve(state, workspace_id: str, query: str):
        with state.pool.connection() as conn:
            return hybrid_search(conn, state.embedder, workspace_id, query)

    @app.post("/v1/answer", dependencies=[Depends(require_token)])
    async def answer(body: AnswerRequest, request: Request) -> EventSourceResponse:
        state = request.app.state
        model = body.model or state.settings.llm_model
        last_user = next((m for m in reversed(body.messages) if m.role == "user"), None)
        if last_user is None:
            raise HTTPException(422, "messages must contain a user message")
        history = [m.model_dump() for m in body.messages]

        async def events() -> AsyncIterator[dict[str, str]]:
            try:
                chunks = await asyncio.to_thread(
                    retrieve, state, body.workspace_id, last_user.content
                )
                if not chunks:
                    yield _sse("token", {"text": NO_ANSWER_TEXT})
                    yield _sse("done", {"dropped_citations": 0, "retrieved": 0, "usage": None})
                    return
                async for event, data in stream_answer(state.llm, model, chunks, history):
                    yield _sse(event, data)
            except Exception:
                log.exception("answer failed")
                yield _sse("error", {"message": "Answer generation failed."})

        return EventSourceResponse(events())

    return app


app = create_app()
