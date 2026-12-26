# Tubelore

> Working name. An open-source, portable "NotebookLM for YouTube": build a workspace from
> channels, playlists and videos, then chat with all of it — on the web, in Telegram, or from
> any AI assistant — with answers that cite the exact second they came from.

<p>
  <img src="docs/images/reading-room-desktop.png" alt="Tubelore web app: workspace rail with indexed channels, a Markdown answer with citation markers, and the Evidence column grouping quotes by video with channel, month and timestamps" width="720">
  <img src="docs/images/reading-room-mobile.png" alt="Tubelore on a phone: Ask and Library tabs, the same answer with citations grouped by video in a horizontal row, and the composer below" width="195">
</p>
<p>
  <img src="docs/images/library-desktop.png" alt="Tubelore Library view: channel cards with indexing progress, state chips with counts, and the table of videos with publish date, length and status" width="720">
</p>

<sub>Screenshots use demo content (illustrative channels, titles and quotes). Visual specs: <code>design/app-redesign/01-reading-room.html</code> and <code>design/library-ux/01-channels-and-library.html</code>; tokens: <code>design/system.md</code>.</sub>

## Status

Phase 1 — core RAG is live at https://tubelore.coplea.com (Google sign-in, invite-only), deployed
automatically from `main` ([deploy docs](docs/06-deploy.md)). Next: Phase 2 — multi-tenant +
Telegram ([roadmap](docs/05-roadmap.md)).

## Local setup

```bash
make db-up && make migrate   # Postgres 17 + pgvector on localhost:54329
uv sync --all-packages
make test
```

Configuration is read from environment variables or a `.env` file at the repo root
(create it yourself; it is git-ignored). Defaults work for local development except the
LLM provider key:

| Variable | Default | Notes |
| --- | --- | --- |
| `DATABASE_URL` | `postgresql://tubelore:tubelore@localhost:54329/tubelore` | |
| `DATABASE_URL_TEST` | `postgresql://tubelore:tubelore@localhost:54329/tubelore_test` | integration tests skip when unreachable |
| `LLM_MODEL` | `groq/qwen/qwen3.8-27b` | provider-agnostic, see below |
| `PAID_LLM_MODEL` | empty (no paid route) | paid model the router uses when a call does not fit the free model (`LLM_MODEL`), e.g. `openai/gpt-4.1-mini` with `OPENAI_API_KEY`. `DEEP_LLM_MODEL` is still read as a deprecated alias when this is unset. See [LLM routing](docs/06-deploy.md#llm-routing-and-the-owner-budget) |
| `FREE_LLM_INPUT_TPM` | `7000` | input tokens per minute the free model accepts (Groq's free tier); a call that would exceed it goes to the paid model. `0` = no limit |
| `OWNER_LLM_MONTHLY_USD`, `OWNER_LLM_USER_DAILY_PAID_ANSWERS` | `2`, `5` | owner budget for the paid model per UTC month (`0` disables it) and paid answers per user per UTC day (`0` = no per-user cap) |
| `PAID_LLM_USD_PER_MTOK_IN`, `PAID_LLM_USD_PER_MTOK_OUT` | `0.40`, `1.60` | price per million tokens, used only when LiteLLM does not know the paid model's price |
| `LLM_API_KEY` | — | optional generic key passed to LiteLLM; leave unset to use the provider's own variable |
| `LLM_API_BASE` | — | optional base URL (self-hosted / proxy endpoints) |
| `LLM_CLI_TIMEOUT_S` | `300` | timeout for `cli:*` providers |
| `LLM_MAX_TOKENS` | `800` | output cap per brain answer; Groq's free tier rejects requests whose expected output exceeds its 1,000 tokens/minute limit. `0` = no cap, empty = default, negative is rejected. Evals answers are not capped, and `cli:*` providers ignore it (the CLI has no output-length flag) |
| `GROQ_API_KEY`, `OPENROUTER_API_KEY`, `GEMINI_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`... | — | the provider's standard variable; the repo-root `.env` is exported to the process environment (existing variables win) so LiteLLM finds it |
| `EMBEDDING_MODEL` | `google/embeddinggemma-300m` | local via fastembed (free, slow on CPU); or an API model via LiteLLM, e.g. `openai/text-embedding-3-small` (`OPENAI_API_KEY`, ~US$0.02 per 1M tokens). Changing it requires `tubelore-worker reindex` |
| `EMBEDDING_DIM` | `768` | must match the `chunks.embedding` column |
| `TRANSCRIPT_PROVIDER` | `ytdlp` | `ytdlp` (free; YouTube rate limits caption downloads per IP after ~100+ videos) or `supadata` (hosted, fast; 100 free transcripts/month) |
| `SUPADATA_API_KEY` | — | required when `TRANSCRIPT_PROVIDER=supadata` |
| `BRAIN_URL` | `http://localhost:8001` | used by the gateway |
| `BRAIN_INTERNAL_TOKEN` | `change-me` | shared secret gateway → brain |
| `BETTER_AUTH_SECRET` | — | required by the gateway; signs session cookies (`openssl rand -hex 32`) |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | — | required by the gateway; Google OAuth client, see [Google sign-in](docs/06-deploy.md#google-sign-in) |
| `BETTER_AUTH_URL` | `CORS_ORIGIN` | public URL of the app; the Google redirect URI is `<url>/v1/auth/callback/google` |
| `DAILY_MESSAGE_LIMIT` | `20` | questions per user per day on the owner's key (gateway) |
| `MAX_VIDEOS_PER_USER` | `300` | new videos per user; videos already indexed are free (worker) |
| `TRANSCRIPT_MONTHLY_LIMIT`, `SYNC_INTERVAL_HOURS`, `SYNC_CHECK_SECONDS` | `100`, `24`, `600` | paid transcripts per month, hours between source checks, seconds between scheduler runs (worker; the gateway also reads the interval). See [Ingestion worker](docs/06-deploy.md#ingestion-worker) |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_USERNAME`, `TELEGRAM_WEBHOOK_SECRET` | — | optional, all three or none; enables the Telegram bot (gateway). Username without `@`; secret from `openssl rand -hex 32`. See [Telegram bot](docs/06-deploy.md#telegram-bot) |
| `BYOK_ENCRYPTION_KEY` | — | optional, 64 hex chars (`openssl rand -hex 32`); enables users' own API keys. Don't change it once keys are stored |

Sign-in is Google only and invite-only. Invite your email, sign in once in the web app, then
take ownership of an existing workspace (or create one with `--owner`):

```bash
uv run tubelore-worker invite add you@example.com
uv run tubelore-worker workspace assign <WORKSPACE_ID> you@example.com
```

Quotas: each user gets 20 questions a day (a deep question, for multi-step questions, uses 3)
and 300 new videos; saving an own API key (Groq,
OpenAI, Anthropic or Gemini) removes the question limit. Inspect or change limits with
`tubelore-worker quota show|set` ([details](docs/06-deploy.md#quotas-and-own-api-keys)).

Telegram: users link their account from Settings → Connect Telegram and then ask questions
in a private chat with the bot (`/workspace`, `/new`, `/deep <question>`, `/help`); setup is in the
[deploy docs](docs/06-deploy.md#telegram-bot).

Auto-sync: the worker on the VM checks every channel and playlist once a day and indexes new
uploads, with captions from Supadata under a monthly budget; see the
[deploy docs](docs/06-deploy.md#ingestion-worker).

`LLM_MODEL` examples:

| Value | Needs |
| --- | --- |
| `groq/qwen/qwen3.8-27b` | `GROQ_API_KEY` (free tier) |
| `openrouter/meta-llama/llama-3.3-70b-instruct` | `OPENROUTER_API_KEY` |
| `gemini/gemini-flash-latest` | `GEMINI_API_KEY` (free-tier availability depends on your Google project) |
| `cli:claude` (Haiku) or `cli:claude:sonnet` | Claude Code installed and logged in (`claude`) |

Any other LiteLLM id works too (`openai/...`, `anthropic/...`, `ollama/...`).

**CLI harness providers (`cli:claude`) are for personal / self-hosted use with your own
subscription only. Do not use them on a hosted multi-user deployment.** The transcript text in
the prompt is untrusted, so the adapter runs `claude -p` with every tool, MCP server, slash
command and settings file disabled, no session persistence, an empty temporary working
directory, a minimal environment (no DB URL, brain token or provider keys), the prompt on stdin
and a kill on timeout/cancel. `cli:codex` and `cli:gemini` are not implemented yet.

## Why this exists

- NotebookLM (now "Gemini Notebook") cannot import a whole channel or playlist, caps sources
  per notebook (50 free / 100 Plus / 300 Pro), does not follow new uploads, and only lives in
  its own web UI.
- "Chat with a YouTube channel" SaaS products exist, but they are closed, English-first,
  mostly web-only, and their timestamps are often wrong.
- Tubelore bets on: **open source + self-hostable**, **Spanish/multilingual first**,
  **verified citations**, **chat wherever you already are**, and **a radar of new uploads**.

## Evaluation

Measured with the eval harness in [`evals/`](evals/README.md) on synthetic questions, 30% of
them asked in the other language (English questions about Spanish videos and vice versa):

| Metric | @JMZunzu (es, 60 q) | @Tom.Bidgood (en, 40 q) |
| --- | ---: | ---: |
| Right video in top 8 results | 95% | 97.5% |
| …cross-lingual questions only | 94% | 100% |
| MRR | 0.82 | 0.84 |
| Answers citing the right moment (±30 s) | 82% | 92.5% |
| Citations verified against captions | 88% | 88% |
| Faithful answers (LLM judge, no unsupported claims) | 92% | 92.5% |

Unverifiable citations are never shown to the user; the rate above measures how often the
model quotes the captions accurately. Answers use `groq/qwen/qwen3.8-27b`, judged by
`groq/openai/gpt-oss-120b`. @JMZunzu answers use answer prompt v2 (2026-12-17; v0 scored 87% /
90% / 88% on the three answer rows); @Tom.Bidgood answers were measured with prompt v0.

Why the default embedding model is a free local one: [ADR-015](docs/04-decisions.md#adr-015-local-embeddinggemma-beats-openai-embeddings-on-our-multilingual-eval).

## Docs

| Doc | What it answers |
| --- | --- |
| [01 — Market research](docs/01-market-research.md) | Does this already exist? Where are the gaps? |
| [02 — Product](docs/02-product.md) | Who is it for, what is the MVP, what is out of scope? |
| [03 — Architecture](docs/03-architecture.md) | How is it built and how do the pieces talk? |
| [04 — Decisions](docs/04-decisions.md) | Why each technology was chosen (ADR log). |
| [05 — Roadmap](docs/05-roadmap.md) | Phases, exit criteria and running cost. |
| [06 — Deploy](docs/06-deploy.md) | How to self-host it on one VM with HTTPS and Google sign-in. |

## License

[AGPL-3.0](LICENSE) — see [ADR-011](docs/04-decisions.md#adr-011-agpl-30-open-core).
