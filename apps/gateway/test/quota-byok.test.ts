import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import type { AuthGateway, AuthUser } from "../src/auth.js";
import { BrainUnavailableError, type BrainClient } from "../src/brain/client.js";
import { MODEL_CATALOG } from "../src/byok.js";
import { createKeyCipher } from "../src/crypto.js";
import type { WorkspaceRepository } from "../src/repository.js";
import { DAY, HEX_KEY, noManagement, okCheckKey, quotaDeps } from "./fakes.js";

const TRUSTED = "http://localhost:5173";
const WS = "11111111-1111-4111-8111-111111111111";
const USER: AuthUser = { id: "22222222-2222-4222-8222-222222222222", email: "ana@example.com", name: "Ana" };
const KEY = "gsk_super_secret_value_WXYZ";
const QUESTION = { messages: [{ role: "user", content: "what?" }] };

const repo: WorkspaceRepository = {
  listWorkspaces: async () => [],
  workspaceExists: async (owner, id) => owner === USER.id && id === WS,
  listSources: async () => [],
  listVideos: async () => null,
  createWorkspace: async (_o, name) => ({ id: WS, name, videos_indexed: 0 }),
  addSource: async () => null,
  removeSource: async () => true,
  ...noManagement,
};

const auth = (user: AuthUser | null): AuthGateway => ({
  handler: async () => new Response(null, { status: 404 }),
  getUser: vi.fn(async () => user),
});

function brainWith(over: Partial<BrainClient> = {}) {
  const answer = vi.fn<BrainClient["answer"]>(async () =>
    (async function* () {
      yield { type: "token" as const, text: "hi" };
    })(),
  );
  const checkKey = okCheckKey();
  return { answer, checkKey, ...over } as BrainClient & { answer: typeof answer; checkKey: typeof checkKey };
}

function build(opts: { user?: AuthUser | null; quota?: ReturnType<typeof quotaDeps>; brain?: ReturnType<typeof brainWith> } = {}) {
  const quota = opts.quota ?? quotaDeps();
  const brain = opts.brain ?? brainWith();
  const app = createApp({
    ...quota,
    auth: auth(opts.user === undefined ? USER : opts.user),
    repo,
    brain,
    trustedOrigin: TRUSTED,
    corsOrigin: "*",
  });
  return { app, quota, brain };
}

const send = (app: ReturnType<typeof createApp>, method: string, path: string, body?: unknown, origin?: string) =>
  app.request(path, {
    method,
    headers: { "content-type": "application/json", ...(origin ? { origin } : {}) },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
const ask = (app: ReturnType<typeof createApp>, id = WS, body: unknown = QUESTION) =>
  send(app, "POST", `/v1/workspaces/${id}/messages`, body);

afterEach(() => vi.restoreAllMocks());

describe("daily quota on POST /v1/workspaces/:id/messages", () => {
  it("counts the question and calls the brain with the plain request", async () => {
    const { app, quota, brain } = build();
    const res = await ask(app);
    expect(res.status).toBe(200);
    await res.text();
    expect(quota.usage.counts.get(`${USER.id}|${DAY}`)).toBe(1);
    expect(brain.answer.mock.calls[0]![0]).toEqual({ workspace_id: WS, messages: QUESTION.messages });
  });

  it("429 with the exact body at the limit; brain not called and counter unchanged", async () => {
    const { app, quota, brain } = build({ quota: quotaDeps({ dailyLimit: 2 }) });
    for (let i = 0; i < 2; i++) await (await ask(app)).text();
    brain.answer.mockClear();
    const res = await ask(app);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({
      error: "quota_exceeded",
      message: "You have used your 2 free questions for today. Add your own API key to keep asking.",
      limit: 2,
      used: 2,
      resets_at: "2026-12-18T00:00:00.000Z",
    });
    expect(brain.answer).not.toHaveBeenCalled();
    expect(quota.usage.counts.get(`${USER.id}|${DAY}`)).toBe(2);
  });

  it("honors the per-user limit override over the default", async () => {
    const quota = quotaDeps({ dailyLimit: 20 });
    quota.usage.limits.set(USER.id, 1);
    const { app } = build({ quota });
    expect((await ask(app)).status).toBe(200);
    const res = await ask(app);
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ limit: 1, used: 1, message: expect.stringContaining("your 1 free") });
  });

  it("a limit of 0 blocks every question", async () => {
    const quota = quotaDeps();
    quota.usage.limits.set(USER.id, 0);
    const { app, brain } = build({ quota });
    expect((await ask(app)).status).toBe(429);
    expect(brain.answer).not.toHaveBeenCalled();
  });

  it("400 and 404 never consume quota", async () => {
    const { app, quota } = build();
    expect((await ask(app, WS, { messages: [] })).status).toBe(400);
    expect((await send(app, "POST", `/v1/workspaces/${WS}/messages`, "{nope")).status).toBe(400);
    expect((await ask(app, "66666666-6666-4666-8666-666666666666")).status).toBe(404);
    expect(quota.usage.consumeMessage).not.toHaveBeenCalled();
    expect(quota.usage.counts.size).toBe(0);
  });

  it("a brain 502 does not refund the question", async () => {
    const brain = brainWith({ answer: vi.fn(async () => { throw new BrainUnavailableError("down"); }) });
    const { app, quota } = build({ brain });
    expect((await ask(app)).status).toBe(502);
    expect(quota.usage.counts.get(`${USER.id}|${DAY}`)).toBe(1);
  });
});

describe("deep questions", () => {
  const DEEP = { ...QUESTION, deep: true };
  const key = `${USER.id}|${DAY}`;

  it("costs 3, sends mode deep to the brain and counts nothing extra", async () => {
    const { app, quota, brain } = build();
    const res = await ask(app, WS, DEEP);
    expect(res.status).toBe(200);
    await res.text();
    expect(quota.usage.counts.get(key)).toBe(3);
    expect(brain.answer.mock.calls[0]![0]).toEqual({ workspace_id: WS, messages: QUESTION.messages, mode: "deep" });
  });

  it("with 2 left answers 429 with the deep text; counter unchanged and brain not called", async () => {
    const quota = quotaDeps({ dailyLimit: 20 });
    quota.usage.counts.set(key, 18);
    const { app, brain } = build({ quota });
    const res = await ask(app, WS, DEEP);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({
      error: "quota_exceeded",
      message:
        "A deep question uses 3 of your daily questions and you have 2 left. Ask a normal question or add your own key in Settings.",
      limit: 20,
      used: 18,
      resets_at: "2026-12-18T00:00:00.000Z",
    });
    expect(quota.usage.counts.get(key)).toBe(18);
    expect(brain.answer).not.toHaveBeenCalled();
  });

  it("a standard question still costs 1 and keeps its 429 text with 2 left", async () => {
    const quota = quotaDeps({ dailyLimit: 20 });
    quota.usage.counts.set(key, 18);
    const { app } = build({ quota });
    await (await ask(app)).text();
    expect(quota.usage.counts.get(key)).toBe(19);
    quota.usage.counts.set(key, 20);
    const res = await ask(app);
    expect(res.status).toBe(429);
    expect((await res.json()).message).toBe("You have used your 20 free questions for today. Add your own API key to keep asking.");
  });

  it("deep: false behaves like a standard question and sends no mode", async () => {
    const { app, quota, brain } = build();
    await (await ask(app, WS, { ...QUESTION, deep: false })).text();
    expect(quota.usage.counts.get(key)).toBe(1);
    expect(brain.answer.mock.calls[0]![0]).not.toHaveProperty("mode");
  });

  it("with an own key never counts, even deep over the limit, and still sends mode deep", async () => {
    const quota = quotaDeps({ dailyLimit: 1 });
    quota.usage.keys.set(USER.id, {
      provider: "groq",
      model: "groq/qwen/qwen3.8-27b",
      encrypted_key: quota.cipher!.encrypt(KEY),
      key_hint: "WXYZ",
      updated_at: "t",
    });
    quota.usage.counts.set(key, 5);
    const { app, brain } = build({ quota });
    const res = await ask(app, WS, DEEP);
    expect(res.status).toBe(200);
    await res.text();
    expect(brain.answer.mock.calls[0]![0]).toMatchObject({ mode: "deep", api_key: KEY });
    expect(quota.usage.consumeMessage).not.toHaveBeenCalled();
    expect(quota.usage.counts.get(key)).toBe(5);
  });

  it("400 when deep is not a boolean; nothing consumed", async () => {
    const { app, quota } = build();
    const res = await ask(app, WS, { ...QUESTION, deep: "yes" });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_request", message: "deep must be a boolean" });
    expect(quota.usage.consumeMessage).not.toHaveBeenCalled();
  });
});

describe("messages with a stored own key", () => {
  const stored = (quota: ReturnType<typeof quotaDeps>, model = "groq/qwen/qwen3.8-27b") =>
    quota.usage.keys.set(USER.id, {
      provider: "groq",
      model,
      encrypted_key: quota.cipher!.encrypt(KEY),
      key_hint: "WXYZ",
      updated_at: "2026-12-17T10:00:00.000Z",
    });

  it("forwards the decrypted key and model, and counts no quota even over the limit", async () => {
    const quota = quotaDeps({ dailyLimit: 1 });
    stored(quota);
    quota.usage.counts.set(`${USER.id}|${DAY}`, 5);
    const { app, brain } = build({ quota });
    const res = await ask(app);
    expect(res.status).toBe(200);
    await res.text();
    expect(brain.answer.mock.calls[0]![0]).toEqual({
      workspace_id: WS,
      messages: QUESTION.messages,
      model: "groq/qwen/qwen3.8-27b",
      api_key: KEY,
    });
    expect(quota.usage.consumeMessage).not.toHaveBeenCalled();
    expect(quota.usage.counts.get(`${USER.id}|${DAY}`)).toBe(5);
  });

  it("never echoes the key to the client", async () => {
    const quota = quotaDeps();
    stored(quota);
    const { app } = build({ quota });
    const res = await ask(app);
    expect(await res.text()).not.toContain(KEY);
  });

  it("ignores a stored key when BYOK is disabled on the server and counts quota", async () => {
    const quota = quotaDeps({ cipher: null });
    quota.usage.keys.set(USER.id, {
      provider: "groq", model: "groq/qwen/qwen3.8-27b", encrypted_key: "x", key_hint: "WXYZ", updated_at: "t",
    });
    const { app, brain } = build({ quota });
    await (await ask(app)).text();
    expect(brain.answer.mock.calls[0]![0]).toEqual({ workspace_id: WS, messages: QUESTION.messages });
    expect(quota.usage.counts.get(`${USER.id}|${DAY}`)).toBe(1);
  });

  it("500 key_unreadable when the stored key cannot be decrypted; brain and quota untouched", async () => {
    const quota = quotaDeps({ cipher: createKeyCipher("ff".repeat(32)) });
    quota.usage.keys.set(USER.id, {
      provider: "groq",
      model: "groq/qwen/qwen3.8-27b",
      encrypted_key: createKeyCipher(HEX_KEY).encrypt(KEY),
      key_hint: "WXYZ",
      updated_at: "t",
    });
    const { app, brain } = build({ quota });
    const res = await ask(app);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: "key_unreadable",
      message: "Your stored API key could not be read. Remove it and add it again.",
    });
    expect(brain.answer).not.toHaveBeenCalled();
    expect(quota.usage.consumeMessage).not.toHaveBeenCalled();
  });
});

describe("GET /v1/me/usage", () => {
  it("reports today's usage without own key", async () => {
    const quota = quotaDeps({ dailyLimit: 20 });
    quota.usage.counts.set(`${USER.id}|${DAY}`, 7);
    const { app } = build({ quota });
    const res = await send(app, "GET", "/v1/me/usage");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ day: DAY, used: 7, limit: 20, resets_at: "2026-12-18T00:00:00.000Z", byok: null, deep_cost: 3 });
  });

  it("uses the per-user limit and shows the own key hint, never the key", async () => {
    const quota = quotaDeps();
    quota.usage.limits.set(USER.id, 5);
    quota.usage.keys.set(USER.id, {
      provider: "openai",
      model: "openai/gpt-6-luna",
      encrypted_key: quota.cipher!.encrypt(KEY),
      key_hint: "WXYZ",
      updated_at: "t",
    });
    const { app } = build({ quota });
    const res = await send(app, "GET", "/v1/me/usage");
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({
      day: DAY, used: 0, limit: 5, resets_at: "2026-12-18T00:00:00.000Z", deep_cost: 3,
      byok: { provider: "openai", model: "openai/gpt-6-luna", key_hint: "WXYZ" },
    });
    expect(text).not.toContain(KEY);
    expect(text).not.toContain("encrypted");
  });

  it("still works when BYOK is disabled (byok null)", async () => {
    const { app } = build({ quota: quotaDeps({ cipher: null }) });
    const res = await send(app, "GET", "/v1/me/usage");
    expect(res.status).toBe(200);
    expect((await res.json()).byok).toBeNull();
  });
});

describe("GET /v1/models", () => {
  it("lists the allowlist with labels and defaults", async () => {
    const { app } = build();
    const res = await send(app, "GET", "/v1/models");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      providers: [
        { id: "groq", label: "Groq", models: ["groq/qwen/qwen3.8-27b"], default: "groq/qwen/qwen3.8-27b" },
        { id: "openai", label: "OpenAI", models: ["openai/gpt-6-luna", "openai/gpt-6.1-terra"], default: "openai/gpt-6-luna" },
        {
          id: "anthropic", label: "Anthropic",
          models: ["anthropic/claude-haiku-5-5", "anthropic/claude-sonnet-5-5"], default: "anthropic/claude-haiku-5-5",
        },
        {
          id: "gemini", label: "Google Gemini",
          models: ["gemini/gemini-3.8-flash", "gemini/gemini-3.1-flash-lite"], default: "gemini/gemini-3.8-flash",
        },
      ],
    });
    expect(MODEL_CATALOG.map((p) => p.id)).toEqual(["groq", "openai", "anthropic", "gemini"]);
  });

  it("is available when BYOK is disabled", async () => {
    const { app } = build({ quota: quotaDeps({ cipher: null }) });
    expect((await send(app, "GET", "/v1/models")).status).toBe(200);
  });
});

describe("/v1/me/api-key", () => {
  it("GET → null when none", async () => {
    const { app } = build();
    const res = await send(app, "GET", "/v1/me/api-key");
    expect(res.status).toBe(200);
    expect(await res.json()).toBeNull();
  });

  it("PUT checks the key with the brain, stores it encrypted and returns the public view", async () => {
    const { app, quota, brain } = build();
    const res = await send(app, "PUT", "/v1/me/api-key", { provider: "groq", api_key: `  ${KEY}  ` });
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(JSON.parse(text)).toEqual({
      provider: "groq", model: "groq/qwen/qwen3.8-27b", key_hint: "WXYZ", updated_at: "2026-12-17T10:30:00.000Z",
    });
    expect(text).not.toContain(KEY);
    expect(brain.checkKey).toHaveBeenCalledTimes(1);
    expect(brain.checkKey.mock.calls[0]![0]).toEqual({ model: "groq/qwen/qwen3.8-27b", api_key: KEY });
    const saved = vi.mocked(quota.usage.saveApiKey).mock.calls[0]!;
    expect(saved[0]).toBe(USER.id);
    expect(saved[1]).toMatchObject({ provider: "groq", model: "groq/qwen/qwen3.8-27b", key_hint: "WXYZ" });
    expect(saved[1].encrypted_key).not.toContain(KEY);
    expect(quota.cipher!.decrypt(saved[1].encrypted_key)).toBe(KEY);
  });

  it("PUT accepts an explicit allowlisted model", async () => {
    const { app, brain } = build();
    const res = await send(app, "PUT", "/v1/me/api-key", { provider: "anthropic", model: "anthropic/claude-sonnet-5-5", api_key: KEY });
    expect(res.status).toBe(200);
    expect((await res.json()).model).toBe("anthropic/claude-sonnet-5-5");
    expect(brain.checkKey.mock.calls[0]![0].model).toBe("anthropic/claude-sonnet-5-5");
  });

  it("GET returns the stored public view, never the key; another user sees nothing", async () => {
    const { app, quota } = build();
    await send(app, "PUT", "/v1/me/api-key", { provider: "groq", api_key: KEY });
    const res = await send(app, "GET", "/v1/me/api-key");
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({
      provider: "groq", model: "groq/qwen/qwen3.8-27b", key_hint: "WXYZ", updated_at: "2026-12-17T10:30:00.000Z",
    });
    expect(text).not.toContain(KEY);
    expect(text).not.toContain("encrypted");
    const other = createApp({
      ...quota, auth: auth({ ...USER, id: "99999999-9999-4999-8999-999999999999" }), repo, brain: brainWith(),
      trustedOrigin: TRUSTED, corsOrigin: "*",
    });
    expect(await (await send(other, "GET", "/v1/me/api-key")).json()).toBeNull();
  });

  const invalid: Array<[string, unknown, string]> = [
    ["not JSON", "{nope", "body must be valid JSON"],
    ["array body", [], "provider must be one of groq, openai, anthropic, gemini"],
    ["missing provider", { api_key: KEY }, "provider must be one of groq, openai, anthropic, gemini"],
    ["unknown provider", { provider: "cohere", api_key: KEY }, "provider must be one of groq, openai, anthropic, gemini"],
    ["model of another provider", { provider: "groq", model: "openai/gpt-6-luna", api_key: KEY }, "model is not available for groq"],
    ["cli model", { provider: "groq", model: "cli:claude", api_key: KEY }, "model is not available for groq"],
    ["non-string model", { provider: "groq", model: 5, api_key: KEY }, "model must be a string"],
    ["missing key", { provider: "groq" }, "api_key must be a string"],
    ["non-string key", { provider: "groq", api_key: 5 }, "api_key must be a string"],
    ["blank key", { provider: "groq", api_key: "   " }, "api_key must be between 1 and 500 characters"],
    ["key over 500", { provider: "groq", api_key: "k".repeat(501) }, "api_key must be between 1 and 500 characters"],
  ];
  for (const [name, body, message] of invalid) {
    it(`PUT 400 on ${name}; no brain call, nothing stored`, async () => {
      const { app, quota, brain } = build();
      const res = await send(app, "PUT", "/v1/me/api-key", body);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_request", message });
      expect(brain.checkKey).not.toHaveBeenCalled();
      expect(quota.usage.saveApiKey).not.toHaveBeenCalled();
      expect(quota.usage.keys.size).toBe(0);
    });
  }

  it("PUT accepts a key of exactly 500 characters", async () => {
    const { app } = build();
    expect((await send(app, "PUT", "/v1/me/api-key", { provider: "groq", api_key: "k".repeat(500) })).status).toBe(200);
  });

  for (const error of ["invalid_key", "invalid_model", "provider_error"] as const) {
    it(`PUT maps brain 400 ${error} to the same error/message and stores nothing`, async () => {
      const brain = brainWith({ checkKey: vi.fn(async () => ({ ok: false as const, error, message: `msg for ${error}` })) });
      const { app, quota } = build({ brain });
      const res = await send(app, "PUT", "/v1/me/api-key", { provider: "groq", api_key: KEY });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error, message: `msg for ${error}` });
      expect(quota.usage.saveApiKey).not.toHaveBeenCalled();
    });
  }

  it("PUT 502 brain_unavailable when the brain is unreachable; stores nothing", async () => {
    const brain = brainWith({ checkKey: vi.fn(async () => { throw new BrainUnavailableError("down"); }) });
    const { app, quota } = build({ brain });
    const res = await send(app, "PUT", "/v1/me/api-key", { provider: "groq", api_key: KEY });
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "brain_unavailable", message: "Brain service unavailable" });
    expect(quota.usage.saveApiKey).not.toHaveBeenCalled();
  });

  it("DELETE → 204, also when none", async () => {
    const { app, quota } = build();
    await send(app, "PUT", "/v1/me/api-key", { provider: "groq", api_key: KEY });
    const first = await send(app, "DELETE", "/v1/me/api-key");
    expect(first.status).toBe(204);
    expect(await first.text()).toBe("");
    expect(quota.usage.keys.size).toBe(0);
    expect((await send(app, "DELETE", "/v1/me/api-key")).status).toBe(204);
  });

  it("503 byok_unavailable on every key route when BYOK_ENCRYPTION_KEY is unset; nothing touched", async () => {
    const { app, quota, brain } = build({ quota: quotaDeps({ cipher: null }) });
    const body = { error: "byok_unavailable", message: "Own API keys are not enabled on this server" };
    for (const [method, payload] of [["GET", undefined], ["PUT", { provider: "groq", api_key: KEY }], ["DELETE", undefined]] as const) {
      const res = await send(app, method, "/v1/me/api-key", payload);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual(body);
    }
    expect(brain.checkKey).not.toHaveBeenCalled();
    expect(quota.usage.getApiKey).not.toHaveBeenCalled();
    expect(quota.usage.saveApiKey).not.toHaveBeenCalled();
    expect(quota.usage.deleteApiKey).not.toHaveBeenCalled();
  });

  it("never writes the key to the console", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m));
    const brain = brainWith({ checkKey: vi.fn(async () => ({ ok: false as const, error: "invalid_key" as const, message: "bad" })) });
    const { app } = build({ brain });
    await send(app, "PUT", "/v1/me/api-key", { provider: "groq", api_key: KEY });
    const ok = build();
    await send(ok.app, "PUT", "/v1/me/api-key", { provider: "groq", api_key: KEY });
    await send(ok.app, "GET", "/v1/me/api-key");
    await (await ask(ok.app)).text();
    for (const spy of spies) expect(JSON.stringify(spy.mock.calls)).not.toContain(KEY);
  });
});

describe("guards on the new routes", () => {
  const routes: Array<[string, string, unknown]> = [
    ["GET", "/v1/me/usage", undefined],
    ["GET", "/v1/me/api-key", undefined],
    ["PUT", "/v1/me/api-key", { provider: "groq", api_key: KEY }],
    ["DELETE", "/v1/me/api-key", undefined],
    ["GET", "/v1/models", undefined],
  ];

  for (const [method, path, body] of routes) {
    it(`401 on ${method} ${path} without a session, touching nothing`, async () => {
      const { app, quota, brain } = build({ user: null });
      const res = await send(app, method, path, body);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "unauthorized", message: "Sign in required" });
      expect(brain.checkKey).not.toHaveBeenCalled();
      for (const fn of [quota.usage.getApiKey, quota.usage.saveApiKey, quota.usage.deleteApiKey, quota.usage.usage]) {
        expect(fn).not.toHaveBeenCalled();
      }
    });
  }

  for (const [method, path, body] of routes.filter(([m]) => m !== "GET")) {
    it(`403 on ${method} ${path} from a foreign origin`, async () => {
      const { app, quota, brain } = build();
      const res = await send(app, method, path, body, "https://evil.example.com");
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "forbidden_origin", message: "Origin not allowed" });
      expect(brain.checkKey).not.toHaveBeenCalled();
      expect(quota.usage.saveApiKey).not.toHaveBeenCalled();
      expect(quota.usage.deleteApiKey).not.toHaveBeenCalled();
    });
  }
});
