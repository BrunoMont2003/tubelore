import { describe, expect, it, vi } from "vitest";
import { createApp, type AppDeps } from "../src/app.js";
import type { AuthGateway, AuthUser } from "../src/auth.js";
import type { BrainClient } from "../src/brain/client.js";
import type { WorkspaceRepository } from "../src/repository.js";
import { NOW, noManagement, quotaDeps } from "./fakes.js";
import { fakeTelegramRepo, sha256 } from "./telegram-fakes.js";

const TRUSTED = "https://app.example.com";
const SECRET = "hook-secret_123";
const USER: AuthUser = { id: "22222222-2222-4222-8222-222222222222", email: "ana@example.com", name: "Ana" };
const WS = "11111111-1111-4111-8111-111111111111";
const HEADER = "x-telegram-bot-api-secret-token";
const DISABLED = { error: "telegram_unavailable", message: "Telegram is not enabled on this server" };

const repo: WorkspaceRepository = {
  listWorkspaces: async () => [],
  workspaceExists: async () => false,
  listSources: async () => [],
  listVideos: async () => null,
  createWorkspace: async () => {
    throw new Error("unused");
  },
  addSource: async () => null,
  removeSource: async () => true,
  ...noManagement,
};
const brain = { answer: vi.fn(), checkKey: vi.fn() } as unknown as BrainClient;

function build(opts: { telegram?: boolean; user?: AuthUser | null } = {}) {
  const trepo = fakeTelegramRepo({ [WS]: "Demo" });
  trepo.users.set(USER.id, USER.email);
  const service = { handleUpdate: vi.fn((_u: unknown) => true) };
  const auth: AuthGateway = {
    handler: async () => new Response(null, { status: 404 }),
    getUser: async () => (opts.user === undefined ? USER : opts.user),
  };
  const deps: AppDeps = {
    ...quotaDeps(),
    auth,
    repo,
    brain,
    trustedOrigin: TRUSTED,
    corsOrigin: TRUSTED,
    ...(opts.telegram === false ? {} : { telegram: { botUsername: "tubelore_bot", webhookSecret: SECRET, repo: trepo, service } }),
  };
  return { app: createApp(deps), trepo, service };
}

const hook = (app: ReturnType<typeof createApp>, headers: Record<string, string>, body: string = JSON.stringify({ update_id: 1 })) =>
  app.request("/v1/telegram/webhook", { method: "POST", headers: { "content-type": "application/json", ...headers }, body });

describe("POST /v1/telegram/webhook", () => {
  it("accepts the secret, answers 200 and hands the update over", async () => {
    const { app, service } = build();
    const res = await hook(app, { [HEADER]: SECRET });
    expect(res.status).toBe(200);
    expect(service.handleUpdate).toHaveBeenCalledWith({ update_id: 1 });
  });

  it.each([
    ["missing", {}],
    ["wrong", { [HEADER]: "wrong" }],
    ["same length, different", { [HEADER]: "hook-secret_124" }],
    ["longer", { [HEADER]: SECRET + "x" }],
    ["empty", { [HEADER]: "" }],
  ])("%s secret -> 401 and no processing", async (_name, headers) => {
    const { app, service } = build();
    const res = await hook(app, headers);
    expect(res.status).toBe(401);
    expect(service.handleUpdate).not.toHaveBeenCalled();
    expect(JSON.stringify(await res.json())).not.toContain(SECRET);
  });

  it("needs no session and ignores the Origin check", async () => {
    const { app, service } = build({ user: null });
    const res = await hook(app, { [HEADER]: SECRET, origin: "https://evil.example.com" });
    expect(res.status).toBe(200);
    expect(service.handleUpdate).toHaveBeenCalledTimes(1);
  });

  it("rejects a body that is not an update with 400 after the secret check", async () => {
    const { app, service } = build();
    expect((await hook(app, { [HEADER]: SECRET }, "not json")).status).toBe(400);
    service.handleUpdate.mockReturnValueOnce(false);
    expect((await hook(app, { [HEADER]: SECRET }, '{"nope":1}')).status).toBe(400);
  });

  it("is 404 when Telegram is disabled, with or without the header", async () => {
    const { app } = build({ telegram: false, user: null });
    expect((await hook(app, { [HEADER]: SECRET })).status).toBe(404);
    expect((await hook(app, {})).status).toBe(404);
  });
});

describe("GET /v1/me/telegram", () => {
  it("not linked", async () => {
    const { app } = build();
    const res = await app.request("/v1/me/telegram");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ bot_username: "tubelore_bot", linked: false });
  });

  it("linked with the active workspace, or null when it was deleted", async () => {
    const { app, trepo } = build();
    trepo.links.set(USER.id, { userId: USER.id, email: USER.email, username: "ana_tg", workspaceId: WS, telegramUserId: 1, linked_at: "2026-12-17T10:00:00.000Z" });
    expect(await (await app.request("/v1/me/telegram")).json()).toEqual({
      bot_username: "tubelore_bot",
      linked: true,
      username: "ana_tg",
      linked_at: "2026-12-17T10:00:00.000Z",
      workspace: { id: WS, name: "Demo" },
    });
    trepo.links.get(USER.id)!.workspaceId = null;
    expect(((await (await app.request("/v1/me/telegram")).json()) as { workspace: unknown }).workspace).toBeNull();
  });

  it("needs a session", async () => {
    const { app } = build({ user: null });
    expect((await app.request("/v1/me/telegram")).status).toBe(401);
  });
});

describe("POST /v1/me/telegram/link", () => {
  it("creates a 10-minute single-use token, returning the deep link; only its hash is stored", async () => {
    const { app, trepo } = build();
    const res = await app.request("/v1/me/telegram/link", { method: "POST" });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { url: string; expires_at: string };
    expect(Object.keys(body).sort()).toEqual(["expires_at", "url"]);
    const match = /^https:\/\/t\.me\/tubelore_bot\?start=([A-Za-z0-9_-]{43})$/.exec(body.url);
    expect(match).not.toBeNull();
    expect(body.expires_at).toBe(new Date(NOW.getTime() + 10 * 60_000).toISOString());
    expect([...trepo.tokens.keys()]).toEqual([sha256(match![1]!)]);
    expect(JSON.stringify([...trepo.tokens.entries()])).not.toContain(match![1]!);
  });

  it("a new link replaces the earlier unused token and tokens differ", async () => {
    const { app, trepo } = build();
    const a = (await (await app.request("/v1/me/telegram/link", { method: "POST" })).json()) as { url: string };
    const b = (await (await app.request("/v1/me/telegram/link", { method: "POST" })).json()) as { url: string };
    expect(a.url).not.toBe(b.url);
    expect(trepo.tokens.size).toBe(1);
    expect(trepo.tokens.has(sha256(b.url.split("start=")[1]!))).toBe(true);
  });

  it("is subject to the Origin check", async () => {
    const { app, trepo } = build();
    const res = await app.request("/v1/me/telegram/link", { method: "POST", headers: { origin: "https://evil.example.com" } });
    expect(res.status).toBe(403);
    expect(trepo.tokens.size).toBe(0);
  });

  it("needs a session", async () => {
    const { app } = build({ user: null });
    expect((await app.request("/v1/me/telegram/link", { method: "POST" })).status).toBe(401);
  });
});

describe("DELETE /v1/me/telegram", () => {
  it("unlinks (204) and is idempotent", async () => {
    const { app, trepo } = build();
    trepo.links.set(USER.id, { userId: USER.id, email: USER.email, username: null, workspaceId: null, telegramUserId: 1, linked_at: "x" });
    const first = await app.request("/v1/me/telegram", { method: "DELETE" });
    expect(first.status).toBe(204);
    expect(await first.text()).toBe("");
    expect(trepo.links.size).toBe(0);
    expect((await app.request("/v1/me/telegram", { method: "DELETE" })).status).toBe(204);
  });

  it("is subject to the Origin check", async () => {
    const { app, trepo } = build();
    trepo.links.set(USER.id, { userId: USER.id, email: USER.email, username: null, workspaceId: null, telegramUserId: 1, linked_at: "x" });
    expect((await app.request("/v1/me/telegram", { method: "DELETE", headers: { origin: "https://evil.example.com" } })).status).toBe(403);
    expect(trepo.links.size).toBe(1);
  });
});

describe("Telegram disabled", () => {
  it.each([
    ["GET", "/v1/me/telegram"],
    ["POST", "/v1/me/telegram/link"],
    ["DELETE", "/v1/me/telegram"],
  ])("%s %s -> 503 telegram_unavailable", async (method, path) => {
    const { app } = build({ telegram: false });
    const res = await app.request(path, { method });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual(DISABLED);
  });
});
