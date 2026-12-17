import { Hono } from "hono";
import { cors } from "hono/cors";
import { streamSSE } from "hono/streaming";
import { webAdapter } from "./adapters/web.js";
import type { AuthGateway } from "./auth.js";
import { BrainUnavailableError, type BrainClient, type BrainRequest } from "./brain/client.js";
import { byokUnavailable, listProviders, parseApiKeyInput } from "./byok.js";
import type { KeyCipher } from "./crypto.js";
import { authenticate, type AuthEnv } from "./middleware/auth.js";
import { parseMessagesBody } from "./messages.js";
import type { WorkspaceRepository } from "./repository.js";
import type { UsageRepository } from "./usage.js";
import { parseRef } from "./youtube.js";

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
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const MAX_NAME_CHARS = 80;
const notFound = { error: "workspace_not_found", message: "Workspace not found" };

function parseName(input: unknown): { ok: true; name: string } | { ok: false; message: string } {
  const name = typeof input === "object" && input !== null && !Array.isArray(input) ? (input as { name?: unknown }).name : undefined;
  if (typeof name !== "string") return { ok: false, message: "name must be a string" };
  const trimmed = name.trim();
  if (trimmed.length < 1 || trimmed.length > MAX_NAME_CHARS) {
    return { ok: false, message: `name must be between 1 and ${MAX_NAME_CHARS} characters` };
  }
  return { ok: true, name: trimmed };
}

const utcDay = (now: Date) => now.toISOString().slice(0, 10);
const nextUtcMidnight = (now: Date) =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString();

export function createApp({ auth, repo, brain, usage, dailyLimit, cipher, now = () => new Date(), corsOrigin, trustedOrigin }: AppDeps): Hono {
  const app = new Hono();

  app.use("*", cors({ origin: corsOrigin }));
  app.get("/healthz", (c) => c.json({ status: "ok" }));
  // Sign-in, callbacks and session endpoints; registered before the session guard below.
  app.on(["GET", "POST"], "/v1/auth/*", (c) => auth.handler(c.req.raw));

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
    return c.json({ day, used: status.used, limit: status.limit, resets_at: nextUtcMidnight(at), byok });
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

  v1.get("/workspaces/:id/sources", async (c) => {
    const workspaceId = c.req.param("id");
    if (!(await repo.workspaceExists(c.var.user.id, workspaceId))) return c.json(notFound, 404);
    return c.json(await repo.listSources(c.var.user.id, workspaceId));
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
      return c.json({ error: "source_not_found", message: "Source not found" }, 404);
    }
    return c.body(null, 204);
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

    const workspaceId = c.req.param("id");
    if (!(await repo.workspaceExists(c.var.user.id, workspaceId))) return c.json(notFound, 404);

    // Own key: forwarded to the brain and never counted. Otherwise count against today's free questions
    // (a brain failure below does not refund).
    const request: BrainRequest = { workspace_id: workspaceId, messages: parsed.messages };
    const own = cipher ? await usage.getApiKey(c.var.user.id) : null;
    if (own && cipher) {
      try {
        request.model = own.model;
        request.api_key = cipher.decrypt(own.encrypted_key);
      } catch {
        return c.json(
          { error: "key_unreadable", message: "Your stored API key could not be read. Remove it and add it again." },
          500,
        );
      }
    } else {
      const at = now();
      const taken = await usage.consumeMessage(c.var.user.id, utcDay(at), dailyLimit);
      if (!taken.allowed) {
        return c.json(
          {
            error: "quota_exceeded",
            message: `You have used your ${taken.limit} free questions for today. Add your own API key to keep asking.`,
            limit: taken.limit,
            used: taken.used,
            resets_at: nextUtcMidnight(at),
          },
          429,
        );
      }
    }

    const upstream = new AbortController();
    let answer;
    try {
      answer = await brain.answer(request, upstream.signal);
    } catch (err) {
      if (err instanceof BrainUnavailableError) {
        return c.json({ error: "brain_unavailable", message: "Brain service unavailable" }, 502);
      }
      throw err;
    }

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
