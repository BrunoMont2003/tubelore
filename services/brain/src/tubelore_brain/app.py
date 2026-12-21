"""Brain service: hybrid retrieval + streamed, citation-verified answers.

`POST /v1/answer` takes `{workspace_id, messages: [{role, content}], model?, api_key?, mode?}` and
requires `Authorization: Bearer <BRAIN_INTERNAL_TOKEN>` (401 otherwise). `api_key` is a user's own
provider key (BYOK): when present it must be non-empty and `model` is required (422 otherwise),
and the answer uses a client built with that key, never the owner's. A request `model` starting
with `cli:` is rejected with 422 (CLI harnesses are only reachable via `LLM_MODEL` and evals).
`mode` is `"standard"` (default) or `"deep"` (anything else: 422). Deep mode lets the model call
search / list_videos / read_video tools (see `agent.py`) before the usual cited answer; it falls
back to standard when the client cannot call tools or the first tool call fails.
The response is
`text/event-stream` with these events (JSON data):

- `notice`:   `{"code": "reduced", "message": str}` — deep mode only, sent before the first token
              when the owner's paid model cannot take the question (no paid model, monthly budget
              spent or the user's daily cap reached): the answer is shorter (see `agent.py`).
- `step`:     `{"tool": "search"|"list_videos"|"read_video", "input": str}` — deep mode only, sent
              before each tool runs; `input` is the query, the youtube_id or "".
- `token`:    `{"text": str}` — answer text; verified citations appear inline as `[n]`.
- `citation`: `{"n": int, "video_youtube_id": str, "title": str|null, "quote": str,
              "start_s": int, "url": str, "channel": str|null, "published_at": str|null}` —
              sent once, before the first `[n]` that uses it. `start_s` comes from the matched
              caption segment, never from the LLM. `channel` is the title of the workspace source
              holding the video (a `channel` source first, then the oldest; null while untitled);
              `published_at` is ISO 8601 or null.
- `done`:     `{"dropped_citations": int, "retrieved": int, "usage": object|null}` — last event.
- `error`:    `{"message": str}` — generic message, no stack trace; ends the stream.

`POST /v1/check-key` takes `{model, api_key}` (both required, `cli:` models rejected with 422),
makes one minimal completion with that key and answers 200 `{"ok": true}` or 400
`{"error": "invalid_key"|"invalid_model"|"provider_error", "message": str}`.

Without an own key every call goes through the router (`router.py`): the free `LLM_MODEL` first,
the owner's `PAID_LLM_MODEL` within the monthly and per-user budget. An own key never touches it.

The key never appears in a response or log line: exception text is redacted before use.
"""

import asyncio
import hmac
import json
import logging
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from typing import Literal

import litellm
from fastapi import FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from pydantic import BaseModel, Field, SecretStr
from sse_starlette.sse import EventSourceResponse
from starlette.responses import JSONResponse
from starlette.routing import get_route_path
from starlette.types import ASGIApp, Receive, Scope, Send
from tubelore_core.config import Settings, get_settings
from tubelore_core.db import make_pool
from tubelore_core.embeddings import check_embedding_model, make_embedder

from tubelore_brain.agent import REDUCED_CHUNKS, DeepGather, sum_usage
from tubelore_brain.answer import no_answer_text, stream_answer
from tubelore_brain.llm import LiteLLMClient, LLMClient, LLMConfigError, make_llm_client
from tubelore_brain.retrieval import hybrid_search
from tubelore_brain.router import OwnerBudget, Router, TokenWindow

log = logging.getLogger("tubelore_brain")
# uvicorn configures only its own loggers and leaves the root at WARNING, which would hide the
# brain's INFO lines (`llm route=...`). Give the package its own stderr handler once.
if not log.handlers:
    _handler = logging.StreamHandler()
    _handler.setFormatter(logging.Formatter("%(levelname)s %(name)s: %(message)s"))
    log.addHandler(_handler)
    log.setLevel(logging.INFO)

# Default shipped in tubelore_core config; never a valid credential.
PLACEHOLDER_TOKEN = "change-me"

REDUCED_NOTICE = {
    "code": "reduced",
    "message": (
        "Deep answers are shorter right now. Add your own API key in Settings for fuller answers."
    ),
}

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
    api_key: SecretStr | None = None
    mode: Literal["standard", "deep"] = "standard"


class CheckKeyRequest(BaseModel):
    # Optional so that a missing field is rejected by the handler: pydantic's own 422 would echo
    # the whole request body (including the key) as `input`.
    model: str | None = None
    api_key: SecretStr | None = None


CHECK_KEY_MAX_TOKENS = 5


def _sse(event: str, data: dict) -> dict[str, str]:
    return {"event": event, "data": json.dumps(data, ensure_ascii=False)}


def _redact(text: str, key: str | None) -> str:
    return text.replace(key, "***") if key else text


def _reject_cli(model: str | None) -> None:
    if model and model.strip().lower().startswith("cli:"):
        raise HTTPException(422, "CLI models are not accepted in requests")


def _clean_key(secret: SecretStr | None) -> str | None:
    """Stripped key, `None` when absent; 422 when present but blank."""
    if secret is None:
        return None
    key = secret.get_secret_value().strip()
    if not key:
        raise HTTPException(422, "api_key must not be empty")
    return key


def _check_key_failure(error: Exception, key: str) -> dict[str, str]:
    if isinstance(error, litellm.AuthenticationError):
        code, message = "invalid_key", "The provider rejected this API key."
    elif isinstance(error, litellm.NotFoundError | litellm.BadRequestError):
        code, message = "invalid_model", "The provider does not accept this model."
    else:
        code, message = "provider_error", "The provider could not be reached or failed; try again."
    log.warning("check-key failed (%s): %s", code, _redact(f"{type(error).__name__}: {error}", key))
    return {"error": code, "message": message}


def create_app(
    *,
    pool=None,
    embedder=None,
    llm=None,
    settings: Settings | None = None,
    llm_factory: Callable[[str], LLMClient] | None = None,
    paid_llm: LLMClient | None = None,
) -> FastAPI:
    """Dependencies are created at startup unless injected (tests).

    `llm_factory(api_key)` builds the client for a request-supplied (BYOK) key. `paid_llm` is the
    client of `PAID_LLM_MODEL` (an injected `llm` serves both routes when it is not given).
    """
    build_keyed_client = llm_factory or (lambda api_key: LiteLLMClient(api_key=api_key))
    free_window = TokenWindow()  # tokens sent to the free model, shared by every request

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
        app.state.paid_llm = paid_llm
        if cfg.paid_llm_model.strip() and paid_llm is None and llm is None:
            app.state.paid_llm = make_llm_client(cfg, cfg.paid_llm_model.strip())
        if cfg.paid_model_from_deprecated_env:
            log.warning("DEEP_LLM_MODEL is deprecated; rename it to PAID_LLM_MODEL")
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
        app.state.paid_llm = paid_llm

    app.add_middleware(BearerGuard)

    @app.exception_handler(RequestValidationError)
    async def invalid_request(request: Request, exc: RequestValidationError) -> JSONResponse:
        # Drop `input`/`ctx`: they echo request values, which may be a key.
        errors = [{k: v for k, v in e.items() if k not in ("input", "ctx")} for e in exc.errors()]
        return JSONResponse({"detail": errors}, status_code=422)

    @app.get("/healthz")
    def healthz() -> dict[str, str]:
        return {"status": "ok"}

    def make_router(state, free: LLMClient, free_model: str, workspace_id: str) -> Router:
        cfg = state.settings
        paid_model = cfg.paid_llm_model.strip()
        paid = state.paid_llm or (state.llm if state.llm_injected else None)
        if paid_model and paid is None:
            try:
                paid = make_llm_client(cfg, paid_model)
            except LLMConfigError as e:
                log.error("paid model unusable, routing free only: %s", e)
                paid_model = ""
        return Router(
            free=free,
            paid=paid,
            free_model=free_model,
            paid_model=paid_model,
            settings=cfg,
            budget=OwnerBudget(state.pool),
            window=free_window,
            workspace_id=workspace_id,
        )

    def retrieve(state, workspace_id: str, query: str):
        with state.pool.connection() as conn:
            return hybrid_search(conn, state.embedder, workspace_id, query)

    @app.post("/v1/answer")
    async def answer(body: AnswerRequest, request: Request) -> EventSourceResponse:
        state = request.app.state
        _reject_cli(body.model)
        user_key = _clean_key(body.api_key)
        if user_key and not (body.model and body.model.strip()):
            raise HTTPException(422, "model is required with api_key")
        model = body.model.strip() if user_key else body.model or state.settings.llm_model
        last_user = next((m for m in reversed(body.messages) if m.role == "user"), None)
        if last_user is None:
            raise HTTPException(422, "messages must contain a user message")
        history = [m.model_dump() for m in body.messages]
        llm_client = state.llm
        router: Router | None = None
        if user_key:  # BYOK: never falls back to the owner's client or environment key
            llm_client = build_keyed_client(user_key)
        else:
            if body.model and not state.llm_injected:
                try:  # a per-request model may belong to another provider than LLM_MODEL
                    llm_client = make_llm_client(state.settings, model)
                except LLMConfigError as e:
                    raise HTTPException(422, str(e)) from e
            llm_client = router = make_router(state, llm_client, model, body.workspace_id)

        async def events() -> AsyncIterator[dict[str, str]]:
            try:
                chunks = None
                tool_usage = None
                reduced = False
                if body.mode == "deep":
                    reduced = router is not None and await router.deep_reduced()
                    if reduced:
                        yield _sse("notice", REDUCED_NOTICE)
                    gather = DeepGather(
                        llm=llm_client,
                        model=model,
                        pool=state.pool,
                        embedder=state.embedder,
                        workspace_id=body.workspace_id,
                        history=history,
                        reduced=reduced,
                    )
                    async for step in gather.steps():
                        yield _sse("step", step)
                    if not gather.fell_back:
                        tool_usage = gather.usage
                        # Nothing gathered (no tool call, empty results, step limit): the standard
                        # path below answers on the last question.
                        chunks = gather.chunks or None
                if chunks is None:
                    chunks = await asyncio.to_thread(
                        retrieve, state, body.workspace_id, last_user.content
                    )
                if reduced:
                    chunks = chunks[:REDUCED_CHUNKS]
                if not chunks:
                    yield _sse("token", {"text": no_answer_text(last_user.content)})
                    yield _sse(
                        "done", {"dropped_citations": 0, "retrieved": 0, "usage": tool_usage}
                    )
                    return

                total = len(chunks)

                def log_dropped(marker):
                    log.info(
                        "citation dropped n=%s bare=%s chunks=%d quote=%r",
                        marker.n,
                        marker.bare,
                        total,
                        marker.quote[:80],
                    )

                answer = stream_answer(
                    llm_client,
                    model,
                    chunks,
                    history,
                    on_dropped=log_dropped,
                    max_tokens=state.settings.llm_max_tokens,
                )
                async for event, data in answer:
                    if event == "done" and tool_usage:
                        data = {**data, "usage": sum_usage(tool_usage, data["usage"])}
                    yield _sse(event, data)
            except Exception as e:
                if user_key:  # a traceback could carry the key; log the redacted text only
                    log.error("answer failed: %s: %s", type(e).__name__, _redact(str(e), user_key))
                else:
                    log.exception("answer failed")
                yield _sse("error", {"message": "Answer generation failed."})

        return EventSourceResponse(events())

    @app.post("/v1/check-key")
    async def check_key(body: CheckKeyRequest) -> JSONResponse:
        model = (body.model or "").strip()
        if not model:
            raise HTTPException(422, "model is required")
        _reject_cli(model)
        key = _clean_key(body.api_key)
        if not key:
            raise HTTPException(422, "api_key is required")
        try:
            # Same call shape as answers (`stream`, no temperature): `complete` sends temperature=0,
            # which LiteLLM refuses for reasoning models (OpenAI, Anthropic, some Gemini) before any
            # request is made, so valid keys would be reported as invalid models.
            async for _ in build_keyed_client(key).stream(
                model=model,
                messages=[{"role": "user", "content": "Reply with: ok"}],
                max_tokens=CHECK_KEY_MAX_TOKENS,
            ):
                pass
        except Exception as e:
            return JSONResponse(_check_key_failure(e, key), status_code=400)
        return JSONResponse({"ok": True})

    return app


app = create_app()
