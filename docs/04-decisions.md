# 04 — Decisions (ADR log)

Format: decision, why, alternatives rejected, cost impact. Status: accepted unless noted.

## ADR-001: Polyglot — TypeScript gateway + Python brain

- **Why:** AI/RAG ecosystem lives in Python; I/O-heavy webhooks, auth and adapters fit
  Node/TS. Also mirrors real FDE stacks (React + TS + Node + Python).
- **Rejected:** all-Python (weaker TS story), all-TS (weaker AI tooling, evals, Whisper).
- **Cost:** none; both run in one small VM.

## ADR-002: Monorepo — pnpm workspaces + uv

- **Why:** one repo, one CI, shared contracts. `uv` is the fastest Python package manager.
- **Rejected:** separate repos (contract drift).

## ADR-003: Contract-first API with OpenAPI

- **Why:** FastAPI generates OpenAPI; `openapi-typescript` generates TS types for the gateway.
  Breaking changes fail CI.

## ADR-004: Postgres + pgvector + full-text as the only datastore

- **Why:** hybrid search (vector + keyword) in one SQL query, transactions across relational
  and vector data, free tiers available. Scales to millions of chunks with HNSW indexes.
- **Rejected:** Pinecone/Qdrant/Weaviate (extra service, extra bill, sync problems).
- **Host:** Supabase free tier (Postgres + pgvector + Auth). Superseded for production by a self-hosted Postgres on the VM (docs/06-deploy.md); auth moved to ADR-016. Risk: free projects pause after
  inactivity — the daily sync job keeps it active. Fallback: Neon.

## ADR-005: Postgres-backed job queue

- **Why:** `FOR UPDATE SKIP LOCKED` gives a reliable queue without Redis. Fewer moving parts.
- **Rejected:** Redis + Celery/BullMQ (extra infra, extra cost).

## ADR-006: Pull-based ingestion worker on a residential IP

- **Status:** superseded for production by [ADR-018](#adr-018-ingestion-worker-on-the-vm-with-supadata-and-a-monthly-budget); the text below is kept as written.
- **Why:** YouTube blocks caption fetching from cloud IPs. A worker that pulls jobs can run
  on a home machine for US$0. Paid fallback: rotating residential proxy, or a hosted
  transcript API.
- **Rejected:** ingesting from the cloud VM directly (blocked).

## ADR-007: Model-agnostic via LiteLLM + BYOK (+ local CLI harness)

- **Why:** swap providers by config, use free/cheap tiers by default, let users bring their own
  key so heavy users do not cost the owner money.
- **Default:** a fast, cheap "flash"-class model for generation and query rewrite; a
  multilingual embedding model. Exact models chosen by eval results, not by hype.
- **Amended 2026-12-13 (provider-agnostic):** no provider is assumed. `LLM_MODEL` selects any
  LiteLLM id (`groq/`, `openrouter/`, `gemini/`, `openai/`, `anthropic/`, `ollama/`...), each
  using its standard key variable (the repo-root env file is exported to the environment, never
  overriding existing variables) or the optional `LLM_API_KEY`/`LLM_API_BASE`. Default: Groq.
  One abstraction (`tubelore_brain.llm.make_llm_client`) serves the brain and the evals.
- **CLI harness provider:** `cli:claude[:<model>]` runs the locally installed Claude Code Defaults to Haiku (cheapest) because it spends the owner's subscription quota.
  headless to use the owner's own subscription (`cli:codex`/`cli:gemini` are reserved). The
  prompt carries untrusted transcript text, so the CLI runs with all tools, MCP, slash commands
  and settings disabled, no session persistence, an empty temp cwd, a minimal environment
  (no secrets), the prompt on stdin (no shell) and a timeout/kill. Personal/self-host only:
  never on the hosted multi-user deployment (subscription terms; one login for everyone).
- **Note:** transcripts are public data, so free tiers that train on inputs are acceptable for
  ingestion; user questions go through the user's key when BYOK is set.

## ADR-008: Index public videos once, globally

- **Why:** if 100 users add the same channel, we embed it once. Biggest cost lever.

## ADR-009: Deterministic citations

- **Why:** the main market complaint is wrong timestamps. The LLM selects chunk + quote; code
  verifies and assigns the timestamp from caption data. Unverifiable citations are dropped.

## ADR-010: Channel adapters behind one Conversation API

- **Why:** "very scalable and decoupled" requirement. Web, Telegram, MCP, WhatsApp are
  interchangeable translators. Telegram via grammY in the gateway.

## ADR-011: AGPL-3.0 open core

- **Why:** open source maximizes portfolio value and trust; AGPL prevents a closed hosted fork
  while keeping a future paid hosted tier possible.
- **Rejected:** MIT (anyone can resell the hosted version), closed source (no portfolio
  signal).

## ADR-012: Evals and tracing from day one

- **Why:** this is what separates an AI Engineer from "someone who called an API".
- **How:** golden Q&A sets per test channel; metrics: recall@k, citation validity, timestamp
  error, faithfulness (LLM judge). Run on every PR in GitHub Actions. Traces in Langfuse
  (cloud free tier or self-hosted).

## ADR-013: Hosting

- **Web:** Cloudflare Pages (free, commercial use allowed). Rejected Vercel Hobby
  (non-commercial terms).
- **Gateway + brain:** one always-on VM with Docker Compose + Caddy (TLS). Primary: Oracle
  Cloud Always Free ARM. Fallback: Hetzner small VM (~€4–5/month). Rejected scale-to-zero
  hosts for the gateway: Telegram webhooks need fast responses, cold starts hurt.
- **Worker:** home machine (ADR-006).

## ADR-014: Hand-built retrieval, LangGraph only for orchestration

- **Why:** chunking, hybrid search, RRF and citation verification are written by hand so they
  can be explained line by line in an interview. LangGraph is used only for the agentic loop
  and conversation checkpoints, where it adds real value.
- **Status:** amended 2026-12-18 — the plain pipeline was enough for Phase 1, and the agentic
  loop is hand-written too (ADR-019). LangGraph is not used.

## ADR-015: Local embeddinggemma beats OpenAI embeddings on our multilingual eval

- **Context:** OpenAI embeddings index ~25x faster than local CPU inference (8,299 chunks in
  89 s vs ~35 min), so they were the obvious choice for fast ingestion.
- **Evidence** (golden-v1, 60 synthetic questions over @JMZunzu, 18 cross-lingual en->es;
  same hybrid search, HNSW index; 2026-12-14):

  | Model | hit@8 | cross-lingual hit@8 | MRR | Cost (8.5k chunks) |
  | --- | ---: | ---: | ---: | ---: |
  | `google/embeddinggemma-300m` @768 (local) | **0.950** | **0.944** | **0.817** | $0 |
  | `openai/text-embedding-3-small` @768 | 0.900 | 0.833 | 0.726 | ~$0.05 |
  | `openai/text-embedding-3-small` @1536 | 0.917 | 0.833 | 0.729 | ~$0.05 |
  | `openai/text-embedding-3-large` @1536 | 0.917 | 0.833 | 0.768 | ~$0.30 |

- **Decision:** keep the local model as the default; API embedders stay available through
  `EMBEDDING_MODEL` for anyone who prefers speed. Changing models requires
  `tubelore-worker reindex` (a guard refuses mixed vectors).
- **Notes:** 3-large's native 3,072 dims exceed pgvector's 2,000-dim HNSW limit for `vector`,
  so it was tested at 1,536. n=60 is small: treat differences as directional. Likely cause:
  embeddinggemma is retrieval-tuned with asymmetric query/document prompts.

## ADR-016: Better Auth in the gateway, Google sign-in, invite-only

- **Context:** ADR-004 planned Supabase Auth, but production runs its own Postgres on the
  Oracle VM (docs/06-deploy.md). A Supabase project only for auth adds a second vendor whose
  free tier pauses after inactivity, which would take sign-in down.
- **Decision:** [Better Auth](https://www.better-auth.com) runs inside the Hono gateway at
  `/v1/auth/*` (same origin as the API, so Caddy and Vite need no extra routes) and stores
  users, sessions, accounts and verifications in our Postgres. Google is the only sign-in
  method. Sign-up is invite-only: a `user.create.before` hook refuses any email missing from
  `invites`. The brain still trusts only the gateway; ownership is enforced in the gateway
  before any brain call.
- **Rejected:** Supabase Auth (second vendor, pause risk); magic links (needs an email
  provider and deliverability work); open sign-up with quotas (abuse risk before quotas
  exist).

## ADR-017: Telegram via webhook with an in-memory per-chat queue

- **Context:** Telegram re-sends an update whose webhook is not answered in time (grammY's own
  timeout is 10 s). A RAG answer takes 2-40 s, so answering inside the request handler makes
  the bot reply to the same update several times.
- **Decision:** the gateway exposes `POST /v1/telegram/webhook`, checks the
  `X-Telegram-Bot-Api-Secret-Token` header in constant time and acknowledges immediately.
  The update is handled in a background in-memory queue: updates of the same chat run one at a
  time, in order, and duplicate `update_id`s (the last 1,000 seen) are dropped. The answer
  streams into the message by editing it about once per second. The webhook is registered on
  gateway start. Private chats only.
- **Rejected:** long polling (an always-on outbound loop works, but the webhook is already
  exposed through the tunnel and ADR-013 chose webhooks); `webhookCallback` with a long
  middleware (Telegram re-sends the update and the user gets duplicate answers); an external
  queue (extra infrastructure for ten users).
- **Consequence:** a gateway restart drops in-flight answers; the user asks again.

## ADR-018: Ingestion worker on the VM with Supadata and a monthly budget

- **Context:** production ran no worker: every video was ingested from the owner's Mac, so a
  source added from the web stayed queued. ADR-006 put the worker on a home machine because
  YouTube blocks captions from cloud IPs.
- **Evidence:** from the VM, the yt-dlp flat listing of a channel works (543 videos in 7.4 s),
  while captions from cloud IPs are still blocked (ADR-006). Only caption fetching needs a
  workaround.
- **Decision:** the worker runs on the VM (`worker` compose profile, restarted automatically)
  with `TRANSCRIPT_PROVIDER=supadata` for captions and local embeddings. Listing and metadata
  stay on yt-dlp (free). New uploads are found by a daily sync inside the worker loop: it
  checks for due sources every `SYNC_CHECK_SECONDS` and syncs those not checked for
  `SYNC_INTERVAL_HOURS`, so there is no cron container. Supadata calls are capped by
  `TRANSCRIPT_MONTHLY_LIMIT` (default 100), counted per UTC month in `transcript_usage`.
- **Cost:** Supadata's free tier is 100 requests a month; the budget stops the worker from
  spending past it. Infra stays at $0.
- **Consequence:** once the budget is spent, new videos wait (`pending`, paused) until the next
  month; yt-dlp work and answering are not affected. Raising the limit is a paid decision.
- **Rejected:** a cron container (a second moving part for one loop); keeping the worker on a
  home machine (not always on); a residential proxy (monthly cost).

## ADR-019: Deep mode is an explicit, hand-written tool loop

- **Context:** some questions need several searches (compare periods, follow one video, list
  what a channel covers). Each extra step is an extra LLM call on the owner's free tier.
- **Decision:** deep mode is opt-in per question ("Deep" toggle on the web, `/deep <question>`
  in Telegram) and costs 3 daily questions; own keys are never counted. The brain runs a
  ~150-line loop over LiteLLM tool calling with `search`, `list_videos` and `read_video`, at
  most 4 steps, then reuses the standard generation and citation verification over the chunks
  the tools gathered. Supersedes the LangGraph part of ADR-014.
- **Amended 2026-12-21:** deep runs on a separate model, `DEEP_LLM_MODEL` (empty =
  `LLM_MODEL`), for requests without an own key; own keys keep the user's model. Reason: Groq's
  free tier caps input at 7,000 tokens per minute (ITPM), and each deep step re-sends the
  growing conversation, so the tool loop and the final answer hit 429s there. Standard mode is
  unchanged. **Superseded the same day by ADR-020** (per-call routing within an owner budget).
- **Why:** predictable cost (the user chooses when to spend more), no new dependency, and the
  loop can be explained line by line. Reusing verification keeps citations as strict as in
  standard mode.
- **Consequence:** models without tool calling (`cli:*`) silently fall back to the standard
  pipeline. A deep question that falls back (no tool calling, or a failing first call) still
  uses 3 questions. A deep answer is slower (one non-streamed call per step before tokens flow).
- **Rejected:** an automatic router (one more LLM call on every question and wrong guesses);
  always-deep (3–5x the tokens; breaks the free tier at 10 users); LangGraph (abstraction and
  a dependency for one bounded loop).

## ADR-020: Route each LLM call free-first, paid within an owner budget

- **Context:** with ADR-019's amendment every deep question without an own key ran on the
  owner's OpenAI key. The owner wants the app to scale without paying for everything, and the
  choice of provider kept out of the answer code.
- **Decision:** a router in the brain (`router.py`, same interface as an LLM client) decides
  per call. It estimates the input tokens; the free model (Groq) takes the call when it fits
  what is left of `FREE_LLM_INPUT_TPM` in the last minute, otherwise (or on a 429) the paid
  model (`PAID_LLM_MODEL`) does, within `OWNER_LLM_MONTHLY_USD` per month (default US$2) and
  `OWNER_LLM_USER_DAILY_PAID_ANSWERS` per user per day (default 5). The budget is reserved in
  Postgres in one statement before each paid call and corrected with the real cost after it.
  Without budget, deep runs reduced on the free model and tells the user to add an own key.
  Own keys bypass the router. Supersedes ADR-019's amendment.
- **Why:** the free tier answers most standard questions; paying only for the overflow keeps the
  owner's cost bounded (US$2 ≈ 280 deep questions) while one user cannot spend it alone. The
  decision uses a token estimate, not an extra LLM call, so it adds no latency or cost
  (ADR-019 rejected a router that classified questions with a model).
- **Consequence:** the in-process token window assumes one brain process; a second replica would
  need a shared counter. Spend can end slightly above the limit after reconciliation. A reduced
  deep answer is shorter and may miss passages.
- **Rejected:** deep always on OpenAI (the owner pays for every deep question); deep only with
  own keys (no deep for most users); Groq's paid tier (cost grows with usage, no cap).

## ADR-021: Transcript provider chain with per-provider monthly budgets, concurrent ingest

- **Context:** the owner wants many more sources without depending on their machine, fast, and
  paying as little as possible (free monthly quotas first, then the cheapest paid provider).
  ADR-018 had one provider (Supadata, 100 free/month) and a sequential loop with a 5 s delay
  per video and one INSERT per chunk.
- **Decision:** `TRANSCRIPT_PROVIDER=chain` spends, in order: Supadata's free quota
  (`SUPADATA_FREE_MONTHLY`, default 100), FetchTranscript's free quota
  (`FETCHTRANSCRIPT_FREE_MONTHLY`, 100) and then paid FetchTranscript calls, up to
  `FETCHTRANSCRIPT_PAID_MONTHLY_LIMIT` (default **0**: nothing is bought unless the owner raises
  it). Providers without an API key are skipped. Each slot has its own counter in
  `transcript_usage` (`supadata`, `fetchtranscript`, `fetchtranscript-paid`), reserved
  atomically before the call. A call that FetchTranscript does not bill (404, 402, 429, 5xx, network error) gives its
  unit back; a 200 is always billed, even with only noise, and Supadata's counter keeps every
  request, as before. While another thread holds a refundable reservation on a full slot, a job
  waits for it to settle (up to 5 s; then it is requeued in 30 s with
  `last_error = "transcript providers busy, will retry"`) instead of being parked for next month,
  so the paid limit is never exceeded and free quota is never wasted. A 429 (or 402, out of credits)
  puts only that provider in cooldown (600 s, doubling, capped at 7200 s) and the chain tries the
  next slot. Supadata has at most 1 call in flight (each 429 costs a credit), FetchTranscript up
  to `INGEST_CONCURRENCY`, and `sync_source` listings run one at a time across threads. If every slot is exhausted the job waits for next month with
  `last_error = "monthly transcript budget reached"` (the gateway counts it as
  `videos_waiting_budget`); if the rest are only cooling down, the job is requeued for a
  cooldown. `ytdlp` and `supadata` keep working unchanged; the prod compose file fixes
  `TRANSCRIPT_PROVIDER: chain` (not overridable, so the VM never fetches captions with yt-dlp), which with only `SUPADATA_API_KEY` set behaves like `supadata`. API providers ingest
  `INGEST_CONCURRENCY` (default 4) videos at once, one thread and connection each, claiming with
  `FOR UPDATE SKIP LOCKED`; the politeness delay stays only on the yt-dlp path, and chunks go in
  with one batched insert.
- **Why:** both services give a recurring free tier without a card, so 200 videos/month cost
  nothing; beyond that FetchTranscript is US$1 per 1,000 calls with failed calls free. A user's
  300-video cap costs about US$0.30 at that price.
- **Consequence:** cooldowns are in memory, so they only coordinate the threads of one process
  (run one worker, as before); a restart forgets them. The embedding model (ADR-015) is shared
  and serialized, so concurrency mostly hides network latency, not embedding time; if embedding
  becomes the limit, the next step is a bigger CPU, not a different model. The FetchTranscript
  response format was checked against its published OpenAPI (`segments[{text,start,duration}]`,
  404 not found, 402 no credits, 429 retry later) but not with real credits.
- **Rejected:** a browser extension that uploads the user's own transcripts (weeks of work,
  fragile against YouTube, and client-supplied transcripts would have to be kept out of the
  shared `videos` table; the paid path costs cents); farming several free accounts per provider
  (one account each); raising only Supadata's limit (it is the pricier provider).
