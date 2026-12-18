# 02 — Product

## One-liner

Your YouTube channels as a knowledge base you can ask — anywhere you chat — with citations you
can trust down to the second.

## Primary persona

**The self-taught learner (LatAm, Spanish + English).** Follows 5–20 channels (dev, finance,
fitness, language) and treats them as a reference library. Wants: "what did @midudev say about
React Server Components?" answered in Telegram with a link to the exact moment.

Secondary (later): **creators and academies** who want their catalog as a tutor bot for their
community.

## Core concepts

| Concept | Meaning |
| --- | --- |
| Workspace | A named knowledge base owned by a user (like a NotebookLM notebook) |
| Source | A channel, playlist or single video attached to a workspace |
| Video | A YouTube video indexed **once globally** and shared by every workspace that includes it |
| Chunk | A ~60 s window of transcript with exact caption timestamps and an embedding |
| Conversation | A chat thread bound to a workspace and to a channel adapter (web, telegram, ...) |
| Citation | A verified pointer: video + caption segment + exact quote + start second |

## MVP scope (v0.1)

1. Sign in (Google / magic link).
2. Create a workspace; add channels, playlists or videos by URL.
3. Ingestion: list videos, fetch captions (creator subs > auto captions > Whisper fallback),
   strip sponsor segments, chunk, embed, index. Progress visible per source.
4. Auto-sync: new uploads of followed channels are ingested daily.
5. Web chat with streaming answers and **verified citations** (click → YouTube at that second).
6. Telegram bot: link account with a one-time deep link, choose workspace, ask, get cited answers (done: private chats, streamed replies, last 6 turns of memory).
7. Bring-your-own-key (optional) + a small free quota on the owner's key (done: 20 questions/day, a deep question uses 3, and 300 videos per user).
8. Eval suite + tracing in CI from day one.

## Explicitly out of scope for v0.1

- Payments/billing, teams, sharing workspaces.
- WhatsApp, Discord, MCP (Phase 3).
- Audio overviews / podcasts, mind maps, other source types (PDF, web).
- Private/unlisted videos, YouTube OAuth.
- Mobile app.

## Success metrics

| Metric | Target v0.1 |
| --- | --- |
| Citation validity (quote found in cited segment) | 100% of shown citations (unverifiable ones are dropped) |
| Timestamp error vs. ground truth | ≤ 2 s median |
| Retrieval recall@8 on golden set | ≥ 0.85 |
| Answer faithfulness (LLM judge) | ≥ 0.9 |
| p95 time-to-first-token (web) | ≤ 3 s |
| Owner infra cost | ≤ US$5 / month |
| Real users (not friends) asking ≥ 3 questions/week | 10 |

## Product principles

1. **Never invent provenance.** If it cannot be verified, it is not shown as a citation.
2. **Index once, serve many.** Public videos are shared across workspaces.
3. **The interface is a plugin.** Web is just another adapter.
4. **Measure before tuning.** Every retrieval change must move an eval number.
