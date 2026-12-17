import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ByokUnavailableError,
  deleteApiKey,
  fetchModels,
  fetchUsage,
  getApiKey,
  QuotaExceededError,
  saveApiKey,
  streamAnswer,
  UnauthorizedError,
} from "../src/lib/api";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function stubFetch(res: Response) {
  const fn = vi.fn(async () => res);
  vi.stubGlobal("fetch", fn);
  return fn;
}

function lastCall(f: ReturnType<typeof stubFetch>): [string, RequestInit] {
  return f.mock.calls[0] as unknown as [string, RequestInit];
}

const QUOTA = {
  error: "quota_exceeded",
  message: "You have used your 20 free questions for today. Add your own API key to keep asking.",
  limit: 20,
  used: 20,
  resets_at: "2026-12-19T00:00:00.000Z",
};
const UNAVAILABLE = { error: "byok_unavailable", message: "Own API keys are not enabled on this server" };

afterEach(() => vi.unstubAllGlobals());

describe("usage, models and api key", () => {
  it("fetchUsage GETs /v1/me/usage", async () => {
    const body = { day: "2026-12-18", used: 3, limit: 20, resets_at: "x", byok: null };
    const f = stubFetch(json(200, body));
    expect(await fetchUsage()).toEqual(body);
    expect(lastCall(f)[0]).toBe("/v1/me/usage");
  });

  it("fetchModels GETs /v1/models", async () => {
    const body = { providers: [{ id: "groq", label: "Groq", models: ["groq/a"], default: "groq/a" }] };
    const f = stubFetch(json(200, body));
    expect(await fetchModels()).toEqual(body.providers);
    expect(lastCall(f)[0]).toBe("/v1/models");
  });

  it("getApiKey returns null or the saved key", async () => {
    stubFetch(json(200, null));
    expect(await getApiKey()).toBeNull();
    const saved = { provider: "groq", model: "groq/a", key_hint: "abcd", updated_at: "t" };
    const f = stubFetch(json(200, saved));
    expect(await getApiKey()).toEqual(saved);
    expect(lastCall(f)[0]).toBe("/v1/me/api-key");
  });

  it("saveApiKey PUTs provider, model and api_key", async () => {
    const f = stubFetch(json(200, { provider: "groq", model: "groq/a", key_hint: "abcd", updated_at: "t" }));
    await saveApiKey({ provider: "groq", model: "groq/a", api_key: "sk-secret-abcd" });
    const [path, init] = lastCall(f);
    expect(path).toBe("/v1/me/api-key");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body as string)).toEqual({ provider: "groq", model: "groq/a", api_key: "sk-secret-abcd" });
  });

  it("saveApiKey surfaces the gateway 400 message", async () => {
    stubFetch(json(400, { error: "invalid_key", message: "The provider rejected this key" }));
    await expect(saveApiKey({ provider: "groq", model: "m", api_key: "k" })).rejects.toThrow(
      "The provider rejected this key",
    );
  });

  it("deleteApiKey DELETEs and accepts 204", async () => {
    const f = stubFetch(new Response(null, { status: 204 }));
    await deleteApiKey();
    expect(lastCall(f)[1].method).toBe("DELETE");
  });

  it("503 byok_unavailable is a ByokUnavailableError on every key call", async () => {
    const calls = [
      () => getApiKey(),
      () => saveApiKey({ provider: "groq", model: "m", api_key: "k" }),
      () => deleteApiKey(),
    ];
    for (const call of calls) {
      stubFetch(json(503, UNAVAILABLE));
      await expect(call()).rejects.toBeInstanceOf(ByokUnavailableError);
    }
  });

  it("other 503s stay plain errors", async () => {
    stubFetch(json(503, { error: "brain_unavailable", message: "Brain is down" }));
    const err = await getApiKey().catch((e) => e);
    expect(err).not.toBeInstanceOf(ByokUnavailableError);
    expect(err.message).toBe("Brain is down");
  });

  it("401 stays UnauthorizedError for the new calls", async () => {
    for (const call of [() => fetchUsage(), () => fetchModels(), () => getApiKey(), () => deleteApiKey()]) {
      stubFetch(json(401, {}));
      await expect(call()).rejects.toBeInstanceOf(UnauthorizedError);
    }
  });
});

describe("quota exceeded", () => {
  it("streamAnswer throws QuotaExceededError with the gateway fields on 429", async () => {
    stubFetch(json(429, QUOTA));
    const err = await (async () => {
      for await (const ev of streamAnswer("w1", [{ role: "user", content: "hi" }])) void ev;
    })().catch((e) => e);
    expect(err).toBeInstanceOf(QuotaExceededError);
    expect(err.message).toBe(QUOTA.message);
    expect(err.limit).toBe(20);
    expect(err.used).toBe(20);
    expect(err.resets_at).toBe(QUOTA.resets_at);
  });

  it("any other request answering 429 quota_exceeded throws QuotaExceededError", async () => {
    stubFetch(json(429, QUOTA));
    await expect(fetchUsage()).rejects.toBeInstanceOf(QuotaExceededError);
  });
});
