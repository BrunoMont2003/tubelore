import { describe, expect, it } from "vitest";
import { BrainUnavailableError, createBrainClient } from "../src/brain/client.js";
import type { AnswerEvent } from "../src/adapters/types.js";

const enc = new TextEncoder();

function sseResponse(parts: string[], init: ResponseInit = {}): Response {
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const p of parts) c.enqueue(enc.encode(p));
      c.close();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" }, ...init });
}

const request = { workspace_id: "w1", messages: [{ role: "user" as const, content: "hi" }] };

async function collect(it: AsyncIterable<AnswerEvent>) {
  const out: AnswerEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

describe("createBrainClient", () => {
  it("posts to /v1/answer with bearer token and JSON body", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const client = createBrainClient({
      baseUrl: "http://brain:9000/",
      token: "s3cret",
      fetch: async (url, init) => {
        seen = { url: String(url), init: init! };
        return sseResponse([]);
      },
    });
    await collect(await client.answer(request));
    expect(seen?.url).toBe("http://brain:9000/v1/answer");
    expect(seen?.init.method).toBe("POST");
    expect((seen?.init.headers as Record<string, string>).authorization).toBe("Bearer s3cret");
    expect(JSON.parse(seen?.init.body as string)).toEqual(request);
  });

  it("maps brain SSE events to AnswerEvents and ignores unknown events", async () => {
    const citation = {
      n: 1,
      video_youtube_id: "abc",
      title: "T",
      quote: "q",
      start_s: 12,
      url: "https://youtu.be/abc?t=12",
    };
    const client = createBrainClient({
      baseUrl: "http://brain",
      token: "t",
      fetch: async () =>
        sseResponse([
          'event: token\ndata: {"text":"Hello "}\n\n',
          'event: mystery\ndata: {"x":1}\n\n',
          `event: citation\ndata: ${JSON.stringify(citation)}\n\n`,
          'event: done\ndata: {"dropped_citations":1,"retrieved":8,"usage":{"total_tokens":5}}\n\n',
        ]),
    });
    expect(await collect(await client.answer(request))).toEqual([
      { type: "token", text: "Hello " },
      { type: "citation", citation },
      { type: "done", dropped_citations: 1, retrieved: 8, usage: { total_tokens: 5 } },
    ]);
  });

  it("maps step events with the tool and its input", async () => {
    const client = createBrainClient({
      baseUrl: "http://brain",
      token: "t",
      fetch: async () =>
        sseResponse([
          'event: step\ndata: {"tool":"search","input":"inflation 2021"}\n\n',
          'event: step\ndata: {"tool":"list_videos","input":""}\n\n',
          'event: token\ndata: {"text":"x"}\n\n',
        ]),
    });
    expect(await collect(await client.answer(request))).toEqual([
      { type: "step", tool: "search", input: "inflation 2021" },
      { type: "step", tool: "list_videos", input: "" },
      { type: "token", text: "x" },
    ]);
  });

  it("maps notice events with code and message, unknown codes unchanged", async () => {
    const message = "Deep answers are shorter right now. Add your own API key in Settings for fuller answers.";
    const client = createBrainClient({
      baseUrl: "http://brain",
      token: "t",
      fetch: async () =>
        sseResponse([
          `event: notice\ndata: ${JSON.stringify({ code: "reduced", message })}\n\n`,
          'event: notice\ndata: {"code":"future_code","message":"Something new"}\n\n',
          'event: token\ndata: {"text":"x"}\n\n',
        ]),
    });
    expect(await collect(await client.answer(request))).toEqual([
      { type: "notice", code: "reduced", message },
      { type: "notice", code: "future_code", message: "Something new" },
      { type: "token", text: "x" },
    ]);
  });

  it("sends mode deep to the brain only when the request has it", async () => {
    const bodies: unknown[] = [];
    const client = createBrainClient({
      baseUrl: "http://brain",
      token: "t",
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(init!.body as string));
        return sseResponse([]);
      },
    });
    await collect(await client.answer(request));
    await collect(await client.answer({ ...request, mode: "deep" }));
    expect(bodies[0]).not.toHaveProperty("mode");
    expect(bodies[1]).toEqual({ ...request, mode: "deep" });
  });

  it("maps a brain error event", async () => {
    const client = createBrainClient({
      baseUrl: "http://brain",
      token: "t",
      fetch: async () => sseResponse(['event: error\ndata: {"message":"boom"}\n\n']),
    });
    expect(await collect(await client.answer(request))).toEqual([{ type: "error", message: "boom" }]);
  });

  it("throws BrainUnavailableError on non-200", async () => {
    const client = createBrainClient({
      baseUrl: "http://brain",
      token: "t",
      fetch: async () => new Response("nope", { status: 500 }),
    });
    await expect(client.answer(request)).rejects.toBeInstanceOf(BrainUnavailableError);
  });

  it("throws BrainUnavailableError when fetch rejects", async () => {
    const client = createBrainClient({
      baseUrl: "http://brain",
      token: "t",
      fetch: async () => {
        throw new TypeError("fetch failed");
      },
    });
    await expect(client.answer(request)).rejects.toBeInstanceOf(BrainUnavailableError);
  });

  it("turns a mid-stream failure into a final error event", async () => {
    let sent = false;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (sent) return c.error(new Error("reset"));
        sent = true;
        c.enqueue(enc.encode('event: token\ndata: {"text":"a"}\n\n'));
      },
    });
    const client = createBrainClient({
      baseUrl: "http://brain",
      token: "t",
      fetch: async () => new Response(body, { status: 200 }),
    });
    const events = await collect(await client.answer(request));
    expect(events[0]).toEqual({ type: "token", text: "a" });
    expect(events[1]).toEqual({ type: "error", message: "Brain stream interrupted" });
  });
});

describe("createBrainClient.checkKey", () => {
  const input = { model: "groq/qwen/qwen3.8-27b", api_key: "gsk_secret" };
  const json = (status: number, body: unknown) =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), { status });

  it("posts {model, api_key} to /v1/check-key with the bearer token", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const client = createBrainClient({
      baseUrl: "http://brain:9000/",
      token: "s3cret",
      fetch: async (url, init) => {
        seen = { url: String(url), init: init! };
        return json(200, { ok: true });
      },
    });
    expect(await client.checkKey(input)).toEqual({ ok: true });
    expect(seen?.url).toBe("http://brain:9000/v1/check-key");
    expect(seen?.init.method).toBe("POST");
    expect((seen?.init.headers as Record<string, string>).authorization).toBe("Bearer s3cret");
    expect(JSON.parse(seen?.init.body as string)).toEqual(input);
  });

  for (const error of ["invalid_key", "invalid_model", "provider_error"]) {
    it(`maps a 400 ${error} body through`, async () => {
      const client = createBrainClient({ baseUrl: "http://b", token: "t", fetch: async () => json(400, { error, message: "m" }) });
      expect(await client.checkKey(input)).toEqual({ ok: false, error, message: "m" });
    });
  }

  for (const [name, res] of [
    ["5xx", () => json(500, "boom")],
    ["401", () => json(401, { detail: "x" })],
    ["422", () => json(422, { detail: "x" })],
    ["400 with an unknown error code", () => json(400, { error: "weird", message: "m" })],
    ["400 with a non-JSON body", () => json(400, "nope")],
    ["200 without ok", () => json(200, {})],
  ] as const) {
    it(`throws BrainUnavailableError on ${name}`, async () => {
      const client = createBrainClient({ baseUrl: "http://b", token: "t", fetch: async () => res() });
      await expect(client.checkKey(input)).rejects.toBeInstanceOf(BrainUnavailableError);
    });
  }

  it("throws BrainUnavailableError without leaking the key when fetch fails", async () => {
    const client = createBrainClient({
      baseUrl: "http://b",
      token: "t",
      fetch: async () => {
        throw new Error("connect failed for gsk_secret");
      },
    });
    const err = await client.checkKey(input).catch((e: Error) => e);
    expect(err).toBeInstanceOf(BrainUnavailableError);
    expect((err as Error).message).not.toContain("gsk_secret");
  });

  it("includes model and api_key in an answer request only when given", async () => {
    let body: unknown;
    const client = createBrainClient({
      baseUrl: "http://b", token: "t",
      fetch: async (_u, init) => { body = JSON.parse(init!.body as string); return sseResponse([]); },
    });
    await collect(await client.answer({ ...request, model: "m", api_key: "k" }));
    expect(body).toEqual({ ...request, model: "m", api_key: "k" });
  });
});
