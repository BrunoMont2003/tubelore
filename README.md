# Tubelore

> Working name. An open-source, portable "NotebookLM for YouTube": build a workspace from
> channels, playlists and videos, then chat with all of it — on the web, in Telegram, or from
> any AI assistant — with answers that cite the exact second they came from.

## Status

Phase 0 — product definition. No code yet.

## Why this exists

- NotebookLM (now "Gemini Notebook") cannot import a whole channel or playlist, caps sources
  per notebook (50 free / 100 Plus / 300 Pro), does not follow new uploads, and only lives in
  its own web UI.
- "Chat with a YouTube channel" SaaS products exist, but they are closed, English-first,
  mostly web-only, and their timestamps are often wrong.
- Tubelore bets on: **open source + self-hostable**, **Spanish/multilingual first**,
  **verified citations**, **chat wherever you already are**, and **a radar of new uploads**.

## Docs

| Doc | What it answers |
| --- | --- |
| [01 — Market research](docs/01-market-research.md) | Does this already exist? Where are the gaps? |
| [02 — Product](docs/02-product.md) | Who is it for, what is the MVP, what is out of scope? |
| [03 — Architecture](docs/03-architecture.md) | How is it built and how do the pieces talk? |
| [04 — Decisions](docs/04-decisions.md) | Why each technology was chosen (ADR log). |
| [05 — Roadmap](docs/05-roadmap.md) | Phases, exit criteria and running cost. |

## License

AGPL-3.0 (planned) — see [ADR-011](docs/04-decisions.md#adr-011-agpl-30-open-core).
