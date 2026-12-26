# 03 — Architecture

## System overview

```mermaid
graph LR
  subgraph Clients
    W[Web app<br/>React + TS]
    T[Telegram]
    M[MCP clients<br/>Phase 3]
  end

  subgraph Edge["Gateway — Node.js + TS (Hono)"]
    API[REST API + auth]
    AD[Channel adapters<br/>web / telegram / mcp]
  end

  subgraph Brain["Brain — Python (FastAPI)"]
    RAG[Retrieval + answer agent]
    CIT[Citation verifier]
  end

  subgraph Worker["Ingestion worker — Python<br/>runs on the VM"]
    ING[list videos → captions → strip ads → chunk → embed]
  end

  DB[(Postgres<br/>pgvector + FTS + job queue)]
  LLM[[LLM + embedding providers<br/>via LiteLLM]]
  LF[[Langfuse traces]]

  W -->|HTTPS + SSE| API
  T -->|webhook| AD
  M --> AD
  API --> AD
  AD -->|internal HTTP, SSE| RAG
  RAG --> CIT
  RAG --> DB
  ING -->|pull jobs, write chunks| DB
  RAG --> LLM
  ING --> LLM
  RAG --> LF
```

## Components and responsibilities

| Component | Language | Owns | Does NOT own |
| --- | --- | --- | --- |
| `apps/web` | React + TypeScript (Vite, TanStack Router/Query, shadcn/ui) | UI, workspace management, chat UI | Business rules |
| `apps/gateway` | Node.js + TypeScript (Hono) | Auth (JWT verify), workspaces/sources CRUD, quotas, conversations, **channel adapters**, Telegram webhook | Retrieval, LLM calls |
| `services/brain` | Python (FastAPI) | Retrieval, answer generation, citation verification, evals | Users, auth, channels |
| `services/worker` | Python | Ingestion pipeline, scheduled sync | Serving queries |
| Postgres | — | Relational data, vectors (pgvector), full-text (tsvector), job queue | — |

The gateway is the only public API. The brain is private and stateless; it receives
`{workspace_id, conversation history, question, model config}` and streams back tokens and
citations. This keeps every channel adapter a thin translator.

## Channel adapter contract

Every adapter maps its platform to one internal call:

```ts
interface ChannelAdapter {
  // platform event -> normalized message
  parseInbound(event: unknown): Promise<InboundMessage | null>;
  // normalized streamed answer -> platform output (edit message, SSE, MCP result...)
  deliver(target: DeliveryTarget, answer: AsyncIterable<AnswerEvent>): Promise<void>;
}

type AnswerEvent =
  | { type: "token"; text: string }
  | { type: "citation"; citation: Citation }
  | { type: "done"; usage: Usage };
```

Adding WhatsApp later = one new adapter + one webhook route. Zero changes in the brain.

## Ingestion pipeline (worker)

1. **List videos** — YouTube Data API v3 (`playlistItems` on the uploads playlist, ~1 quota
   unit per 50 videos, 10k units/day free). Official and stable.
2. **Fetch captions** — `yt-dlp` json3 captions: creator subtitles > auto captions.
3. **Fallback transcription** — hosted Whisper (Groq) or local `faster-whisper` when no
   captions exist.
4. **Strip sponsor reads** — SponsorBlock API; segments removed before chunking.
5. **Chunk** — merge caption segments into ~60 s windows with ~10 s overlap; keep the
   original segment list (start, end, text) inside each chunk.
6. **Embed** — multilingual embedding model behind an interface.
7. **Index** — insert chunks with `embedding vector` and `tsv tsvector` (`simple` config).

Each video moves through a state machine (`pending → captions → cleaned → indexed | failed`),
so jobs are idempotent and resumable.

**Where the worker runs:** YouTube blocks caption requests from cloud provider IPs, but
listing and metadata through yt-dlp work from the VM. In production the worker runs on the VM
and gets captions from a provider chain (Supadata, FetchTranscript; ADR-018, ADR-021), so
indexing never depends on a home machine. A home-machine worker (ADR-006) still works because
workers *pull* jobs from Postgres (`SELECT ... FOR UPDATE SKIP LOCKED`).

**Speed:** with an API provider the worker ingests `INGEST_CONCURRENCY` videos at once (default
4), one thread and one DB connection each, with no politeness delay; the 5 s delay stays only on
the yt-dlp path. Chunks are inserted in one batch per video. Embedding is local (ADR-015) and
serialized behind a lock: it is the next bottleneck.

**Scheduler and budget:** `tubelore-worker run` also enqueues `sync_source` jobs for sources
whose `last_synced_at` is older than `SYNC_INTERVAL_HOURS`, checking every `SYNC_CHECK_SECONDS`
(deduped against queued or running jobs). With `TRANSCRIPT_PROVIDER=chain` each call first
reserves one unit of the first provider slot with budget left (`supadata`, `fetchtranscript`,
then `fetchtranscript-paid`, whose limit defaults to 0) in `transcript_usage` for the current
UTC month; a 429 cools down only that provider. When every slot is spent the `ingest_video`
job is requeued for the next month and the video stays `pending`. yt-dlp is never counted.

## Query pipeline (brain)

1. **Hybrid retrieve** — the latest user message is the query: pgvector cosine top-k +
   Postgres full-text top-k, restricted to the workspace's videos, fused with Reciprocal Rank
   Fusion (top 8 of a pool of 30). No query rewrite or rerank yet; both are open ideas, to be
   added only if evals show they help.
2. **Generate** — the model answers using only the provided chunks and must cite as
   `[[chunk_id: "exact quote"]]`.
3. **Verify citations** — fuzzy-match each quote against the chunk's caption segments; on
   match, snap to that segment's `start` second; on miss, drop the citation and log it.
4. **Stream** — tokens and verified citations as SSE events. If retrieval finds nothing, the
   brain answers "I found no information about this in this workspace." in English or Spanish,
   following the question.

Deep mode (`mode: "deep"`, ADR-019) is for multi-step questions ("how did their opinion
change between 2023 and 2026?"). A hand-written loop gives the model three tools over the
workspace: `search(query)` (the hybrid retrieval above), `list_videos()` (indexed videos,
newest first) and `read_video(youtube_id, start_s)` (a video's chunks in order). It allows at
most 4 tool-calling steps and emits a `step` event before each tool runs. Every chunk the
tools return joins one numbered list, and the final answer is generated and verified over
that list exactly as in steps 2–4. Models without tool calling (`cli:*`) or a failing first
tool call fall back to the standard pipeline, and so does a loop that gathers nothing (no tool
call, empty results, step limit): the standard retrieval on the last question answers, with
the loop's token usage still counted.

Without an own key, every model call goes through the router (ADR-020): free model when the
call fits Groq's tokens-per-minute window, paid model on overflow or 429 within the owner's
monthly and per-user budget, reduced deep mode (with a `notice` event) when there is none.

## Telegram adapter

`POST /v1/telegram/webhook` sits before the session guard (Telegram has no cookie) and is
protected by the secret header. It returns 200 at once and hands the update to an in-memory
queue that runs one update per chat at a time and drops repeated `update_id`s (ADR-017). The
adapter then calls the same answer service as the web route (ownership, stored key or daily
quota, brain stream) with the last 6 turns from `messages`, and edits the reply message about
once per second as tokens arrive. Citations are appended as links to the exact second of the
video. Linking: Settings creates a token (`POST /v1/me/telegram/link`), the user opens
`https://t.me/<bot>?start=<token>`, and `/start <token>` stores the `telegram_links` row.

## Data model (first cut)

```text
users(id, email, created_at)
workspaces(id, owner_id → users, name, created_at)
sources(id, workspace_id → workspaces, kind[channel|playlist|video], youtube_id,
        title, sync_enabled, last_synced_at,
        skipped_videos)                                          -- left out by the video cap
videos(id, youtube_id UNIQUE, channel_youtube_id, title, published_at,
       duration_s, language, state, error,
       requested_by → users)                                    -- who first asked; counts to the cap
source_videos(source_id → sources, video_id → videos)          -- many-to-many
chunks(id, video_id → videos, start_s, end_s, text, segments jsonb,
       language, embedding vector(N), tsv tsvector)
conversations(id, user_id, workspace_id, channel[telegram], external_ref=chat id, started_at)
                                                                -- current = latest per chat+workspace
messages(id, conversation_id, role[user|assistant], content, created_at)
telegram_links(user_id PK, telegram_user_id UNIQUE, username,
               workspace_id → workspaces, linked_at)            -- active workspace of the bot
link_tokens(token_hash PK, user_id, provider[telegram], expires_at) -- SHA-256 of Telegram deep-link tokens
api_keys(user_id, provider, model, encrypted_key, key_hint)     -- BYOK
daily_usage(user_id, day, messages)                             -- questions per UTC day
user_limits(user_id, daily_messages, max_videos)                -- NULL = env default
transcript_usage(month, provider, requests)                     -- transcript requests per UTC month and slot
jobs(...)                                                       -- Postgres queue
```

`videos` and `chunks` are global (public data indexed once). Workspace isolation happens at
query time through `source_videos`.

## Security notes

- Gateway authenticates with Better Auth session cookies (ADR-016); brain trusts only the gateway (shared secret +
  private network).
- Telegram webhook validates `X-Telegram-Bot-Api-Secret-Token` in constant time (mismatch or
  missing: 401, nothing processed). Link tokens are 32 random bytes, stored only as a SHA-256
  hash, single-use and valid for 10 minutes; a Telegram account links to one user. The bot
  answers in private chats only and re-checks workspace ownership on every switch and answer.
- BYOK keys are encrypted with AES-256-GCM in the gateway (key from `BYOK_ENCRYPTION_KEY`,
  outside the DB), never returned by the API or logged; only the last 4 characters are shown.
  The brain refuses `cli:` models in requests, so a caller cannot spend the owner's CLI
  subscription.
- Per-user daily question quotas enforced in the gateway before any LLM call (a deep question
  costs 3); the video cap is enforced by the worker at sync.

## Repository layout (planned)

```text
tubelore/
  apps/web/            React + TS
  apps/gateway/        Node + TS (Hono, grammY)
  services/brain/      Python (FastAPI, LiteLLM)
  services/worker/     Python (yt-dlp, ingestion)
  packages/contracts/  OpenAPI spec → generated TS types + Pydantic models
  evals/               golden datasets + runners
  infra/               docker-compose, Caddy, migrations
  docs/
```
