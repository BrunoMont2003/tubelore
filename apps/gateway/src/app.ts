import { createHash, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { streamSSE } from "hono/streaming";
import { webAdapter } from "./adapters/web.js";
import type { AuthGateway } from "./auth.js";
import { DEEP_COST, createAnswerService, nextUtcMidnight, utcDay } from "./answer.js";
import { BrainUnavailableError, type BrainClient } from "./brain/client.js";
import { byokUnavailable, listProviders, parseApiKeyInput } from "./byok.js";
import type { KeyCipher } from "./crypto.js";
import { authenticate, type AuthEnv } from "./middleware/auth.js";
import { parseMessagesBody } from "./messages.js";
import type { VideoFilter, VideoQuery, WorkspaceRepository } from "./repository.js";
import type { UsageRepository } from "./usage.js";
import { newLinkToken, hashLinkToken, type TelegramService } from "./telegram/service.js";
import type { TelegramRepository } from "./telegram/repository.js";
import { parseRef } from "./youtube.js";

export interface TelegramFeature {
  botUsername: string;
  webhookSecret: string;
  repo: Pick<TelegramRepository, "getStatus" | "createLinkToken" | "unlink">;
  service: Pick<TelegramService, "handleUpdate">;
}

export interface AppDeps {
  auth: AuthGateway;
  repo: WorkspaceRepository;
  brain: Pick<BrainClient, "answer" | "checkKey">;
  usage: UsageRepository;
  /** Free questions per user and UTC day, unless `user_limits` overrides it. */
  dailyLimit: number;
  /** Null when BYOK_ENCRYPTION_KEY is unset: own-key routes answer 503 and stored keys are ignored. */
  cipher: KeyCipher | null;
  now?: () => Date;
  corsOrigin: string;
  /** The only browser origin allowed to send state-changing requests to the session-guarded routes. */
  trustedOrigin: string;
  /** Absent when TELEGRAM_* is not configured: the webhook answers 404 and /v1/me/telegram* answer 503. */
  telegram?: TelegramFeature;
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const MAX_NAME_CHARS = 80;
const MAX_VIDEO_QUERY_CHARS = 200;
const VIDEO_STATES: readonly VideoFilter[] = ["indexed", "pending", "no_captions", "failed", "excluded"];
const DEFAULT_VIDEO_LIMIT = 50;
const MAX_VIDEO_LIMIT = 100;
const LINK_TOKEN_TTL_MS = 10 * 60_000;
const telegramUnavailable = { error: "telegram_unavailable", message: "Telegram is not enabled on this server" };
const digest = (value: string) => createHash("sha256").update(value).digest();
const notFound = { error: "workspace_not_found", message: "Workspace not found" };
const sourceNotFound = { error: "source_not_found", message: "Source not found" };
const videoNotFound = { error: "video_not_found", message: "Video not found" };

/** The JSON object body of a request, or the 400 answer to send back. */
async function readBody(req: { json(): Promise<unknown> }): Promise<{ ok: true; body: Record<string, unknown> | null } | { ok: false }> {
  try {
    const raw = await req.json();
    return { ok: true, body: typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null };
  } catch {
    return { ok: false };
  }
}
const invalidJson = { error: "invalid_request", message: "body must be valid JSON" };

function parseName(input: unknown): { ok: true; name: string } | { ok: false; message: string } {
  const name = typeof input === "object" && input !== null && !Array.isArray(input) ? (input as { name?: unknown }).name : undefined;
  if (typeof name !== "string") return { ok: false, message: "name must be a string" };
  const trimmed = name.trim();
  if (trimmed.length < 1 || trimmed.length > MAX_NAME_CHARS) {
    return { ok: false, message: `name must be between 1 and ${MAX_NAME_CHARS} characters` };
  }
  return { ok: true, name: trimmed };
}

function parseVideoQuery(query: Record<string, string>): { ok: true; query: VideoQuery } | { ok: false; message: string } {
  const result: VideoQuery = { limit: DEFAULT_VIDEO_LIMIT, offset: 0 };
  if (query.state !== undefined) {
    if (!VIDEO_STATES.includes(query.state as VideoFilter)) {
      return { ok: false, message: `state must be one of: ${VIDEO_STATES.join(", ")}` };
    }
    result.state = query.state as VideoFilter;
  }
  const q = query.q?.trim();
  if (q !== undefined && q.length > MAX_VIDEO_QUERY_CHARS) {
    return { ok: false, message: `q must be at most ${MAX_VIDEO_QUERY_CHARS} characters` };
  }
  if (q) result.q = q;
  if (query.limit !== undefined) {
    const limit = /^\d+$/.test(query.limit) ? Number(query.limit) : NaN;
    if (!(limit >= 1 && limit <= MAX_VIDEO_LIMIT)) {
      return { ok: false, message: `limit must be an integer between 1 and ${MAX_VIDEO_LIMIT}` };
    }
    result.limit = limit;
  }
  if (query.offset !== undefined) {
    if (!/^\d+$/.test(query.offset) || !Number.isSafeInteger(Number(query.offset))) {
      return { ok: false, message: "offset must be an integer greater than or equal to 0" };
    }
    result.offset = Number(query.offset);
  }
  if (query.source !== undefined) result.source = query.source;
  return { ok: true, query: result };
}

export function createApp({ auth, repo, brain, usage, dailyLimit, cipher, now = () => new Date(), corsOrigin, trustedOrigin, telegram }: AppDeps): Hono {
  const app = new Hono();
  const answers = createAnswerService({ repo, brain, usage, dailyLimit, cipher, now });

  app.use("*", cors({ origin: corsOrigin }));
  app.get("/healthz", (c) => c.json({ status: "ok" }));
  // Sign-in, callbacks and session endpoints; registered before the session guard below.
  app.on(["GET", "POST"], "/v1/auth/*", (c) => auth.handler(c.req.raw));

  // Telegram calls this with its own secret header, so it sits outside the session guard and the Origin check.
  app.post("/v1/telegram/webhook", async (c) => {
    if (!telegram) return c.json({ error: "not_found", message: "Not found" }, 404);
    const given = c.req.header("x-telegram-bot-api-secret-token") ?? "";
    // Digests have equal length, so the comparison is constant-time whatever the input length.
    if (!timingSafeEqual(digest(given), digest(telegram.webhookSecret))) {
      return c.json({ error: "unauthorized", message: "Invalid secret token" }, 401);
    }
    let update: unknown;
    try {
      update = await c.req.json();
    } catch {
      return c.json({ error: "invalid_request", message: "body must be valid JSON" }, 400);
    }
    // Handled in the background: Telegram re-sends an update that is not acknowledged quickly.
    if (!telegram.service.handleUpdate(update)) return c.json({ error: "invalid_request", message: "not an update" }, 400);
    return c.body(null, 200);
  });

  const v1 = new Hono<AuthEnv>();
  // CSRF defence for the cookie session: browsers always send Origin on cross-origin writes.
  // Requests without one come from non-browser clients, which carry no ambient cookies.
  v1.use("*", async (c, next) => {
    const origin = c.req.header("origin");
    if (origin !== undefined && origin !== trustedOrigin && !SAFE_METHODS.has(c.req.method)) {
      return c.json({ error: "forbidden_origin", message: "Origin not allowed" }, 403);
    }
    await next();
  });
  v1.use("*", authenticate(auth));

  v1.get("/me", (c) => c.json(c.var.user));

  v1.get("/models", (c) => c.json({ providers: listProviders() }));

  v1.get("/me/usage", async (c) => {
    const at = now();
    const day = utcDay(at);
    const [status, key] = await Promise.all([
      usage.usage(c.var.user.id, day, dailyLimit),
      cipher ? usage.getApiKey(c.var.user.id) : null,
    ]);
    const byok = key ? { provider: key.provider, model: key.model, key_hint: key.key_hint } : null;
    return c.json({ day, used: status.used, limit: status.limit, resets_at: nextUtcMidnight(at), byok, deep_cost: DEEP_COST });
  });

  const publicKey = (k: { provider: string; model: string; key_hint: string; updated_at: string }) => ({
    provider: k.provider,
    model: k.model,
    key_hint: k.key_hint,
    updated_at: k.updated_at,
  });

  v1.get("/me/api-key", async (c) => {
    if (!cipher) return c.json(byokUnavailable, 503);
    const key = await usage.getApiKey(c.var.user.id);
    return c.json(key ? publicKey(key) : null);
  });

  v1.put("/me/api-key", async (c) => {
    if (!cipher) return c.json(byokUnavailable, 503);
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return c.json({ error: "invalid_request", message: "body must be valid JSON" }, 400);
    }
    const parsed = parseApiKeyInput(raw);
    if (!parsed.ok) return c.json({ error: "invalid_request", message: parsed.message }, 400);
    let checked;
    try {
      checked = await brain.checkKey({ model: parsed.model, api_key: parsed.apiKey });
    } catch (err) {
      if (err instanceof BrainUnavailableError) {
        return c.json({ error: "brain_unavailable", message: "Brain service unavailable" }, 502);
      }
      throw err;
    }
    if (!checked.ok) return c.json({ error: checked.error, message: checked.message }, 400);
    const saved = await usage.saveApiKey(c.var.user.id, {
      provider: parsed.provider,
      model: parsed.model,
      encrypted_key: cipher.encrypt(parsed.apiKey),
      key_hint: parsed.apiKey.slice(-4),
    });
    return c.json(publicKey(saved));
  });

  v1.delete("/me/api-key", async (c) => {
    if (!cipher) return c.json(byokUnavailable, 503);
    await usage.deleteApiKey(c.var.user.id);
    return c.body(null, 204);
  });

  v1.get("/me/telegram", async (c) => {
    if (!telegram) return c.json(telegramUnavailable, 503);
    const status = await telegram.repo.getStatus(c.var.user.id);
    if (!status) return c.json({ bot_username: telegram.botUsername, linked: false });
    return c.json({
      bot_username: telegram.botUsername,
      linked: true,
      username: status.username,
      linked_at: status.linked_at,
      workspace: status.workspace,
    });
  });

  v1.post("/me/telegram/link", async (c) => {
    if (!telegram) return c.json(telegramUnavailable, 503);
    const token = newLinkToken();
    const expiresAt = new Date(now().getTime() + LINK_TOKEN_TTL_MS);
    await telegram.repo.createLinkToken(c.var.user.id, hashLinkToken(token), expiresAt);
    return c.json({ url: `https://t.me/${telegram.botUsername}?start=${token}`, expires_at: expiresAt.toISOString() }, 201);
  });

  v1.delete("/me/telegram", async (c) => {
    if (!telegram) return c.json(telegramUnavailable, 503);
    await telegram.repo.unlink(c.var.user.id);
    return c.body(null, 204);
  });

  v1.get("/workspaces", async (c) => c.json(await repo.listWorkspaces(c.var.user.id)));

  v1.post("/workspaces", async (c) => {
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return c.json({ error: "invalid_request", message: "body must be valid JSON" }, 400);
    }
    const parsed = parseName(raw);
    if (!parsed.ok) return c.json({ error: "invalid_request", message: parsed.message }, 400);
    return c.json(await repo.createWorkspace(c.var.user.id, parsed.name), 201);
  });

  v1.patch("/workspaces/:id", async (c) => {
    const read = await readBody(c.req);
    if (!read.ok) return c.json(invalidJson, 400);
    const parsed = parseName(read.body);
    if (!parsed.ok) return c.json({ error: "invalid_request", message: parsed.message }, 400);
    const renamed = await repo.renameWorkspace(c.var.user.id, c.req.param("id"), parsed.name);
    if (!renamed) return c.json(notFound, 404);
    return c.json(renamed);
  });

  v1.delete("/workspaces/:id", async (c) => {
    if (!(await repo.deleteWorkspace(c.var.user.id, c.req.param("id")))) return c.json(notFound, 404);
    return c.body(null, 204);
  });

  v1.get("/workspaces/:id/sources", async (c) => {
    const workspaceId = c.req.param("id");
    if (!(await repo.workspaceExists(c.var.user.id, workspaceId))) return c.json(notFound, 404);
    return c.json(await repo.listSources(c.var.user.id, workspaceId));
  });

  v1.get("/workspaces/:id/videos", async (c) => {
    const workspaceId = c.req.param("id");
    if (!(await repo.workspaceExists(c.var.user.id, workspaceId))) return c.json(notFound, 404);
    const parsed = parseVideoQuery(c.req.query());
    if (!parsed.ok) return c.json({ error: "invalid_request", message: parsed.message }, 400);
    const page = await repo.listVideos(c.var.user.id, workspaceId, parsed.query);
    if (!page) return c.json(notFound, 404);
    return c.json(page);
  });

  v1.post("/workspaces/:id/sources", async (c) => {
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return c.json({ error: "invalid_request", message: "body must be valid JSON" }, 400);
    }
    const ref = typeof raw === "object" && raw !== null ? (raw as { ref?: unknown }).ref : undefined;
    if (typeof ref !== "string") return c.json({ error: "invalid_request", message: "ref must be a string" }, 400);
    const parsed = parseRef(ref);
    if (!parsed.ok) return c.json({ error: "invalid_source", message: parsed.message }, 400);

    const workspaceId = c.req.param("id");
    if (!(await repo.workspaceExists(c.var.user.id, workspaceId))) return c.json(notFound, 404);
    const added = await repo.addSource(c.var.user.id, workspaceId, parsed.source);
    if (!added) return c.json(notFound, 404);
    return c.json(added.source, added.created ? 201 : 200);
  });

  v1.delete("/workspaces/:id/sources/:sourceId", async (c) => {
    const workspaceId = c.req.param("id");
    if (!(await repo.workspaceExists(c.var.user.id, workspaceId))) return c.json(notFound, 404);
    if (!(await repo.removeSource(c.var.user.id, workspaceId, c.req.param("sourceId")))) {
      return c.json(sourceNotFound, 404);
    }
    return c.body(null, 204);
  });

  v1.patch("/workspaces/:id/sources/:sourceId", async (c) => {
    const read = await readBody(c.req);
    if (!read.ok) return c.json(invalidJson, 400);
    const enabled = read.body?.sync_enabled;
    if (typeof enabled !== "boolean") return c.json({ error: "invalid_request", message: "sync_enabled must be a boolean" }, 400);
    const workspaceId = c.req.param("id");
    if (!(await repo.workspaceExists(c.var.user.id, workspaceId))) return c.json(notFound, 404);
    const source = await repo.setSourceSync(c.var.user.id, workspaceId, c.req.param("sourceId"), enabled);
    if (!source) return c.json(sourceNotFound, 404);
    return c.json(source);
  });

  v1.post("/workspaces/:id/sources/:sourceId/sync", async (c) => {
    const workspaceId = c.req.param("id");
    if (!(await repo.workspaceExists(c.var.user.id, workspaceId))) return c.json(notFound, 404);
    const result = await repo.syncSourceNow(c.var.user.id, workspaceId, c.req.param("sourceId"));
    if (!result) return c.json(sourceNotFound, 404);
    return c.json(result, result.queued ? 202 : 200);
  });

  v1.post("/workspaces/:id/sources/:sourceId/move", async (c) => {
    const read = await readBody(c.req);
    if (!read.ok) return c.json(invalidJson, 400);
    const target = read.body?.workspace_id;
    if (typeof target !== "string") return c.json({ error: "invalid_request", message: "workspace_id must be a string" }, 400);
    const workspaceId = c.req.param("id");
    if (target === workspaceId) {
      return c.json({ error: "invalid_request", message: "The source is already in this workspace" }, 400);
    }
    if (!(await repo.workspaceExists(c.var.user.id, workspaceId))) return c.json(notFound, 404);
    const moved = await repo.moveSource(c.var.user.id, workspaceId, c.req.param("sourceId"), target);
    if (moved.status === "source_not_found") return c.json(sourceNotFound, 404);
    if (moved.status === "target_not_found") return c.json(notFound, 404);
    if (moved.status === "conflict") {
      return c.json({ error: "source_exists", message: "The target workspace already has this source" }, 409);
    }
    return c.json(moved.source);
  });

  v1.post("/workspaces/:id/videos/:videoId/retry", async (c) => {
    const workspaceId = c.req.param("id");
    if (!(await repo.workspaceExists(c.var.user.id, workspaceId))) return c.json(notFound, 404);
    const result = await repo.retryVideo(c.var.user.id, workspaceId, c.req.param("videoId"));
    if (result === "not_found") return c.json(videoNotFound, 404);
    if (result === "not_failed") return c.json({ error: "video_not_failed", message: "Only failed videos can be retried" }, 409);
    return c.json({ queued: true }, 202);
  });

  v1.patch("/workspaces/:id/videos/:videoId", async (c) => {
    const read = await readBody(c.req);
    if (!read.ok) return c.json(invalidJson, 400);
    const excluded = read.body?.excluded;
    if (typeof excluded !== "boolean") return c.json({ error: "invalid_request", message: "excluded must be a boolean" }, 400);
    const workspaceId = c.req.param("id");
    if (!(await repo.workspaceExists(c.var.user.id, workspaceId))) return c.json(notFound, 404);
    const videoId = c.req.param("videoId");
    if (!(await repo.setVideoExcluded(c.var.user.id, workspaceId, videoId, excluded))) return c.json(videoNotFound, 404);
    return c.json({ id: videoId, excluded });
  });

  v1.post("/workspaces/:id/messages", async (c) => {
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return c.json({ error: "invalid_request", message: "body must be valid JSON" }, 400);
    }
    const parsed = parseMessagesBody(raw);
    if (!parsed.ok) return c.json({ error: "invalid_request", message: parsed.message }, 400);

    const upstream = new AbortController();
    const result = await answers.answer(c.var.user.id, c.req.param("id"), parsed.messages, upstream.signal, { deep: parsed.deep });
    if (!result.ok) return c.json(result.body, result.status);
    const answer = result.events;

    return streamSSE(c, async (stream) => {
      stream.onAbort(() => upstream.abort());
      try {
        await webAdapter.deliver(stream, answer);
      } catch {
        if (!upstream.signal.aborted) {
          await stream.write('event: error\ndata: {"message":"Brain stream interrupted"}\n\n');
        }
      } finally {
        upstream.abort();
      }
    });
  });

  app.route("/v1", v1);
  return app;
}
