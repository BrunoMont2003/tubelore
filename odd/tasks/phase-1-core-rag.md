# Phase 1 — Core RAG (one user, web)

Objective: ingest two YouTube channels, answer questions over them with verified citations in a minimal web chat, and measure quality with evals.
Branch: `feat/phase-1-core-rag` · Delivery: `ask-on-risk` · Runners: `uv run pytest` (Python), `pnpm -r test` (TS, vitest).

## Specs

- **S1 — Test dataset.** User: "el canal en español: @JMZunzu y el de inglés: @Tom.Bidgood". Probe (2026-12-13): @JMZunzu 542 videos (~177 h), @Tom.Bidgood 195 videos (~38 h); both have auto captions (`<lang>-orig` tracks).
- **S2 — Workspace of YouTube sources.** User: "poder configurar en un espacio de trabajo las fuentes de información enfocados en youtube". Phase 1: a workspace holds channel/playlist/video sources, created via CLI (UI + auth are Phase 2).
- **S3 — RAG-ready ingestion.** User: "tener toda esta fuente transformada en compatible con raj para que un LLM pueda consumirlo". Captions (creator subs › original auto captions; never auto-translated tracks) → sponsor segments removed (SponsorBlock) → ~60 s chunks keeping caption segments → local multilingual embeddings → Postgres (pgvector + full-text). Idempotent, resumable per-video state machine. Videos indexed once globally.
- **S4 — Precise chat with citations on the web.** User: "chatear con esa fuente de información completa para preguntarle información precisa ... en la misma web del workspace". Hybrid retrieval (vector + full-text, RRF), streamed answer, citations verified in code: quote must match the cited chunk's captions; timestamp comes from the matched caption segment, never from the LLM; unverifiable citations are dropped.
- **S5 — Decoupled channels.** User: "quiero que sea muy escalable y muy desacoplado un primer servicio sería Telegram". Phase 1 defines the channel-agnostic answer stream contract (`token` / `citation` / `done` SSE events) consumed through the gateway; Telegram adapter is Phase 2.
- **S6 — Minimal owner cost.** User: "lo que me importa es que se gaste lo menos posible (a mi como dueno del proyecto)". Local embeddings, no paid infra in Phase 1.
- **S7 — LLM provider.** User choice (2026-12-13): "Gemini API free tier (Recomendado)". Via LiteLLM, model configurable by env; key lives in `.env`, never read by the agent.
- **S8 — Evals (owner decision, docs/05-roadmap.md Phase 1 exit).** Golden questions per channel; metrics: retrieval recall@8, citation validity, answer faithfulness; runnable locally and in CI (offline parts).

## Tasks

| ID | Specs | Task | Route | Status | Commit |
| --- | --- | --- | --- | --- | --- |
| T1 | S2, S3, S6 | Monorepo scaffold, compose Postgres+pgvector, SQL migrations, shared `tubelore_core` (config, db, embeddings, models), CI | gentle-ai-worker (context backstop) | in_progress (task mxlwf1yy-1-pk10) | |
| T2 | S1, S3 | Worker: resolve source → list videos → captions (json3) → SponsorBlock strip | writer A | pending | |
| T3 | S3, S6 | Worker: chunking, embedding, indexing, state machine, `tubelore-worker` CLI | writer A | pending | |
| T4 | S4 | Brain: hybrid retrieval (pgvector + FTS + RRF) scoped to workspace | writer B | pending | |
| T5 | S4, S5, S7 | Brain: generation (LiteLLM) + citation verifier + SSE endpoint | writer B | pending | |
| T6 | S4, S5 | Gateway (Hono) SSE proxy + minimal React chat | writer C | pending | |
| T7 | S1, S8 | Ingest both channels, build golden sets, eval runner, publish numbers | parent | pending | |
| T8 | S6 | Deploy | parent | blocked: needs user accounts (Supabase, VM, Cloudflare, domain) | |

## Log

- **L1 (2026-12-12, user, verbatim excerpt of original request):** "Literalmente un Google Notebook LM portable es decir poder configurar en un espacio de trabajo las fuentes de información enfocados en youtube es decir poder tener toda esta fuente transformada en compatible con raj para que un LLM pueda consumirlo ... tú entras a configurar en tu workspay que canales de youtube quieres indexar o algo así y luego tú puedes comunicarte con esa fuente de información chatear con esa fuente de información completa para preguntarle información precisa y esto lo puedes hacer chateando en la misma web en la misma web del workspace o también en otros servicios por eso quiero que sea muy escalable y muy desacoplado un primer servicio sería Telegram. ... lo que me importa es que se gaste lo menos posible (a mi como dueno del proyecto) ... tú eres el dueño de el producto"
- **L2 (2026-12-13, user):** "el canal en español: @JMZunzu y el de inglés: @Tom.Bidgood"
- **L3 (2026-12-13, user choice):** LLM provider "Gemini API free tier (Recomendado)".
- **L4 (2026-12-13):** Probe findings: yt-dlp flat listing works from home IP without API key; titles come back auto-translated to the requester locale (fetch metadata with `lang` extractor arg or from the video page); auto caption original track is `<lang>-orig`, plain `<lang>` may be machine-translated. Decision: Phase 1 lists videos with yt-dlp (no Data API key needed); Data API stays an optional adapter.
- **L5:** Parallel writers share root lock files; T1 declares all anticipated Python deps up front so writers A/B do not touch `uv.lock`.
- **L6 (2026-12-13):** Embedding model: `google/embeddinggemma-300m` via fastembed (768 dims, multilingual, 2048-token input). Benchmark on dev Mac: 64 chunks of ~270 tokens in 15.5 s (~4 chunks/s) → ~13k chunks for both channels ≈ 1 h, $0. Prompts: documents `title: none | text: `, queries `task: search result | query: `. Paraphrase-MiniLM rejected (128-token limit truncates 60 s chunks); e5-large/Qwen3 rejected (2.2+ GB, slower). Default LLM `gemini/gemini-flash-latest` (env `LLM_MODEL`).
