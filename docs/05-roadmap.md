# 05 — Roadmap

Each phase ends with something deployed and demoable. Each phase also lists the interview
story it unlocks.

## Phase 0 — Definition (done)

Market research, product scope, architecture, decisions.

## Phase 1 — Core RAG, one user, web (target: 2–3 weeks)

- Monorepo scaffold, Docker Compose, Postgres migrations, CI.
- Worker: add a channel → index transcripts (captions, SponsorBlock, chunking, embeddings).
- Brain: hybrid retrieval + RRF + streaming answer + verified citations.
- Minimal web chat.
- Eval suite v1 (2 channels: one Spanish, one English; ~50 questions each).
- **Exit:** deployed; citation validity 100%; recall@8 measured and published in the README.
- **Interview story:** "I built and evaluated a hybrid RAG pipeline; here are the numbers and
  what moved them."

## Phase 2 — Multi-tenant + Telegram (target: 2–3 weeks)

- [x] Auth, workspaces, sources (channels/playlists/videos), quotas, BYOK.
- [x] Telegram adapter: account linking via deep link, workspace switching, streamed replies.
- [x] Auto-sync of new uploads (daily, worker on the VM with a monthly transcript budget).
- [x] Agentic mode for multi-hop questions (opt-in deep mode, ADR-019).
- **Exit:** 10 real users; owner cost ≤ US$5/month.
- **Interview story:** webhooks, auth, third-party integration, decoupled adapters.

## Phase 3 — Radar + MCP

- Weekly digest and topic alerts pushed to Telegram.
- MCP server: any AI assistant can query a workspace.
- WhatsApp or Discord adapter if users ask for it.
- **Interview story:** proactive agents, MCP, platform thinking.

## Phase 4 — Optional business track

- Creator/academy mode: public bot over a catalog, audience question analytics.
- Hosted paid tier on top of the AGPL core.

## Running cost estimate (owner)

| Item | Monthly |
| --- | --- |
| Postgres + Auth (Supabase free) | $0 |
| Web (Cloudflare Pages) | $0 |
| Gateway + brain VM (Oracle Always Free / Hetzner fallback) | $0 / ~$5 |
| Ingestion worker (VM) | $0 |
| Transcripts (Supadata + FetchTranscript free quotas; optional paid FetchTranscript) | $0 (≈ $1 per 1,000 videos beyond 200/month) |
| LLM + embeddings (free/cheap tiers, quotas, BYOK) | $0–3 |
| Langfuse (free tier) | $0 |
| Domain | ~$1 (≈$12/year) |
| **Total** | **~$1–9** |

## Validation tasks (run during Phase 1)

- Post the eval results and a demo in r/notebooklm and LatAm dev communities.
- Interview 5 people who follow educational channels: what do they ask, where do they want it.
- Decide Phase 3 priority (Radar vs MCP vs WhatsApp) from that data, not from intuition.
