# Phase 2 — Multi-tenant + Telegram

Objective (docs/05-roadmap.md): auth, per-user workspaces and sources, quotas, BYOK, Telegram adapter, auto-sync, agentic mode. Exit: 10 real users; owner cost ≤ US$5/month.
Branch: `feat/phase-2-auth-workspaces` (slice 1) · Runners: `uv run pytest` (Python), `pnpm -r test` (TS, vitest).

## Specs

- **S1 — Phase 2 is next (2026-12-17, user, verbatim):** "olvidate de lo que tenia en mente, la fase 2 es lo que debe seguir1". Scope source: docs/05-roadmap.md Phase 2: "Auth, workspaces, sources (channels/playlists/videos), quotas, BYOK." · "Telegram adapter: account linking via deep link, workspace switching, streamed replies." · "Auto-sync of new uploads; agentic mode for multi-hop questions." · "**Exit:** 10 real users; owner cost ≤ US$5/month."
- **S2 — Auth (2026-12-17, user choice):** "Better Auth en gateway + Google (Recomendado)" — "Librería TS dentro de Hono, usuarios en nuestro Postgres, login con Google. $0, sin servicio externo que se pause. Cambia ADR-004."
- **S3 — Sign-up policy (2026-12-17, user choice):** "Invitación / allowlist (Recomendado)" — "Solo emails que vos aprobás. Controla costo de LLM e ingesta."
- **S4 — First slice (2026-12-17, user choice):** "Auth + workspaces/fuentes en UI (Recomendado)" — "Login, cada usuario con sus workspaces, agregar canales/videos desde la web, aislamiento por owner. Sale basic auth de Caddy. Telegram, cuotas/BYOK, auto-sync y agéntico van en slices siguientes."
- **S5 — Phase 1 carry-overs (odd/tasks/phase-1-core-rag.md L50, L41, S13, L19, L28):** Tom answers eval with prompt v2; reranker; embedder batch-size tuning; Groq Whisper fallback for `no_captions`; `NO_ANSWER_TEXT` is English-only; ~500 videos pending, prod worker not running.

## Tasks

| ID | Specs | Task | Route | Status | Commit |
| --- | --- | --- | --- | --- | --- |
| T1 | S2, S3 | Better Auth in the gateway (Google OAuth, Postgres tables), invite allowlist, `authenticate` middleware resolves the user; ADR-016 | parent inline | done | 895a05f |
| T2 | S4 | Workspace ownership (`workspaces.owner_id`), owner-scoped queries, existing workspace assigned to the owner | writer A | done | 45e9c8c |
| T3 | S4 | API: create workspace, add/remove source (row + worker job) | writer A | done | 45e9c8c |
| T4 | S4 | Web: sign-in screen, session, create workspace, add source | writer B | done | b656d21 |
| T5 | S4 | Infra + docs: drop Caddy basic auth, auth env vars, invite command, deploy steps (Google OAuth client is a user step) | writer C | done | (T5 commit) |
| T6 | S1 | Slice 2: quotas + BYOK | — | later | |
| T7 | S1 | Slice 3: Telegram adapter (deep-link linking, workspace switch, streamed replies) | — | later | |
| T8 | S1 | Slice 4: auto-sync of new uploads | — | later | |
| T9 | S1 | Slice 5: agentic mode for multi-hop questions | — | later | |
| T10 | S5 | Phase 1 carry-overs | — | later | |

## Log

- **L1 (2026-12-17, user, verbatim):** "olvidate de lo que tenia en mente, la fase 2 es lo que debe seguir1" (after asking "que sigue en la fase 2?").
- **L2 (2026-12-17):** Decisions S2–S4 taken via structured question. Docs said Supabase Auth (ADR-004, docs/03-architecture.md security notes) but prod runs its own Postgres on the Oracle VM; Better Auth keeps users in that Postgres.
- **L3 (2026-12-17):** Explorer map (task mxs1xzaz-1-gqa8): gateway tests use an in-memory repo, no DB; node CI job has no Postgres; migrations via dbmate (Makefile `migrate`, CI curl binary, prod `migrate` service). Web has no router, relative `/v1` fetches, no 401 handling; Vite proxies only `/v1`. Worker `parse_ref` (youtube.py:74-110) is pure; `add_source` inserts the row ON CONFLICT and enqueues a deduped `sync_source` job; the worker resolves youtube_id/title later. Brain trusts only bearer token + `workspace_id` → ownership must be enforced in the gateway. Caddy basic auth wraps everything; prod reaches the gateway same-origin via `/v1/*`. Design: Better Auth mounted at `/v1/auth/*` (reuses Caddy/Vite routing, same-origin cookies); tables users/sessions/accounts/verifications (uuid, snake_case) + invites via dbmate; Google + invite check in `databaseHooks.user.create.before`; app gets an injected auth seam so route tests stay DB-free; owner-scoped SQL gets DB integration tests on `tubelore_test` (Postgres added to the node CI job); invites and workspace assignment via worker CLI. Deps added: better-auth 1.7.30, pg 8.23 (+ @types/pg).
- **L4 (2026-12-17):** T1 RED→GREEN: 7 failing route/guard tests, then `src/auth.ts` (Better Auth + `inviteGuard`), `authenticate(auth)` middleware, `/v1/me`, `/v1/auth/*` handler, config vars `BETTER_AUTH_SECRET`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, optional `BETTER_AUTH_URL` (defaults to `CORS_ORIGIN`). Migration `20261217000000_auth.sql`. DB tests (`test/auth.db.test.ts`, skip without `DATABASE_URL_TEST`): uninvited user refused and nothing written; invited user gets a uuid, lowercased email, resolved from a signed `tubelore.session_token` cookie, forged cookie → null; Google sign-in URL with `redirect_uri` `/v1/auth/callback/google`; untrusted callbackURL / cookie+foreign origin → 403. Finding: Better Auth skips origin checks under NODE_ENV=test → set `disableOriginCheck: false` explicitly. Node CI job now has Postgres + dbmate. ADR-016; ADR-004 and architecture security note updated. Context backstop reached (150k) → T2–T5 delegated.
- **L5 (2026-12-17, parent design contract for T2–T5):** Migration `20261217000100_workspace_owner.sql` adds `workspaces.owner_id uuid references users(id) on delete cascade` (nullable; legacy workspaces invisible until assigned). API (all under the session guard; JSON errors `{error, message}`):
  - `GET /v1/me` → `{id, email, name}` (done in T1).
  - `GET /v1/workspaces` → only the caller's workspaces (same shape as today).
  - `POST /v1/workspaces` `{name}` → 201 `{id, name, videos_indexed: 0}`; name trimmed, 1–80 chars else 400 `invalid_request`.
  - Any `/v1/workspaces/:id/...` route on a workspace the caller does not own (or unknown / non-uuid id) → 404 `workspace_not_found`, same as unknown; brain never called.
  - `POST /v1/workspaces/:id/sources` `{ref}` → parse with a TS port of worker `parse_ref` (services/worker/src/tubelore_worker/youtube.py:74-110, same accepted forms and error texts); invalid → 400 `invalid_source` with the parser message; new → 201 `SourceProgress` (counts 0); already present (same kind + ref) → 200 existing `SourceProgress`; in one transaction insert/upsert the row and enqueue a `sync_source` job `{"source_id"}` unless one is queued/running for that source (same SQL as worker `pipeline.add_source` / `_enqueue_unique`).
  - `DELETE /v1/workspaces/:id/sources/:sourceId` → 204; unknown or other workspace's source → 404 `source_not_found`. Videos/chunks stay (indexed once globally).
  - Web: `/v1/me` 401 → sign-in screen with "Continue with Google" (POST `/v1/auth/sign-in/social` `{provider:"google", callbackURL:"/", errorCallbackURL:"/?auth_error=1"}` then navigate to returned `url`); not-invited error shown; sign-out = POST `/v1/auth/sign-out`; any later 401 returns to sign-in; create workspace; add source by URL/handle; remove source.
  - Ops (worker CLI): `invite add|remove|list <email>`, `workspace assign <WORKSPACE_ID> <EMAIL>`, `workspace create NAME [--owner EMAIL]`.
- **L6 (2026-12-17):** T1 committed 895a05f (602 authored lines, one slice past ~400; split at publish time if needed). Python suite 390 passed with the new migrations. Writers A (T2+T3), B (T4), C (T5) launched in parallel with disjoint surfaces.
- **L7 (2026-12-17):** Writer A (mxs271zm-2-77x5) T2+T3: RED 26 route + 6 DB failures → GREEN 107 gateway tests (with DB); parent re-ran: 107 passed, typecheck clean; commit 45e9c8c. Choices: body 400s before ownership 404 (as messages route); `addSource` re-checks ownership `for share` inside the transaction; created flag via `xmax = 0`. Writer B (mxs271zo-3-iv46) T4: RED 8 api + App suite → GREEN 40 web tests; parent re-ran typecheck/test/build: 40 passed; commit b656d21. Finding while checking B's assumption: Better Auth rethrows an APIError from a `user.create.before` hook in the OAuth callback (link-account.mjs:349) → uninvited user would see raw 403 JSON. Fix f18fb2b (RED 3 → GREEN): `inviteGuard` returns false → callback redirects to `/?auth_error=1&error=unable_to_create_user`, which the web maps to the no-invite notice. Writer C (mxs271zp-4-f7sc) T5: RED 18 CLI tests → GREEN; infra tests written after the edit (RED not observed); 164 passed incl. Caddy container tests; `.env.example` absent (not created). Parent fixed stale basic-auth comment in infra/cloudflared.yml.
- **L8 (2026-12-17):** Full Python suite 414 passed, ruff clean (job-2).
