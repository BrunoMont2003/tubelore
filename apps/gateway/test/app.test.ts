import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createBrainClient, type BrainClient } from "../src/brain/client.js";
import type { AuthGateway, AuthUser } from "../src/auth.js";
import type { SourceProgress, WorkspaceRepository } from "../src/repository.js";

const WS = "11111111-1111-4111-8111-111111111111";
const enc = new TextEncoder();

const SOURCES: SourceProgress[] = [
  {
    id: "33333333-3333-4333-8333-333333333333",
    kind: "channel",
    youtube_ref: "@JMZunzu",
    title: "Jose Manuel Zunzunegui",
    last_synced_at: "2026-12-13T16:00:00.000Z",
    videos_total: 10,
    videos_indexed: 6,
    videos_pending: 2,
    videos_failed: 1,
    videos_no_captions: 1,
  },
];

const repo: WorkspaceRepository = {
  listWorkspaces: async () => [{ id: WS, name: "Demo", videos_indexed: 3 }],
  workspaceExists: async (id) => id === WS,
  listSources: async (id) => (id === WS ? SOURCES : []),
};

const USER: AuthUser = { id: "22222222-2222-4222-8222-222222222222", email: "ana@example.com", name: "Ana" };

function fakeAuth(user: AuthUser | null): AuthGateway {
  return {
    handler: vi.fn(async (req: Request) => new Response(`auth:${new URL(req.url).pathname}`, { status: 200 })),
    getUser: vi.fn(async () => user),
  };
}

const signedIn = fakeAuth(USER);

function neverBrain() {
  const answer = vi.fn<BrainClient["answer"]>(async () => {
    throw new Error("brain must not be called");
  });
  return { answer };
}

function post(app: ReturnType<typeof createApp>, id: string, body: unknown, raw = false) {
  return app.request(`/v1/workspaces/${id}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: raw ? (body as string) : JSON.stringify(body),
  });
}

describe("GET /healthz", () => {
  it("returns ok", async () => {
    const app = createApp({ auth: signedIn, repo, brain: neverBrain(), corsOrigin: "http://localhost:5173" });
    const res = await app.request("/healthz");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });
});

describe("GET /v1/workspaces", () => {
  it("lists workspaces", async () => {
    const app = createApp({ auth: signedIn, repo, brain: neverBrain(), corsOrigin: "http://localhost:5173" });
    const res = await app.request("/v1/workspaces");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([{ id: WS, name: "Demo", videos_indexed: 3 }]);
  });

  it("sends CORS headers for the configured origin", async () => {
    const app = createApp({ auth: signedIn, repo, brain: neverBrain(), corsOrigin: "http://localhost:5173" });
    const res = await app.request("/v1/workspaces", { headers: { origin: "http://localhost:5173" } });
    expect(res.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
  });
});

describe("GET /v1/workspaces/:id/sources", () => {
  it("lists each source with its ingest progress", async () => {
    const app = createApp({ auth: signedIn, repo, brain: neverBrain(), corsOrigin: "*" });
    const res = await app.request(`/v1/workspaces/${WS}/sources`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(SOURCES);
  });

  it("404 on unknown workspace without listing sources", async () => {
    const listSources = vi.fn<WorkspaceRepository["listSources"]>(async () => SOURCES);
    const app = createApp({ auth: signedIn, repo: { ...repo, listSources }, brain: neverBrain(), corsOrigin: "*" });
    const res = await app.request("/v1/workspaces/22222222-2222-4222-8222-222222222222/sources");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "workspace_not_found", message: "Workspace not found" });
    expect(listSources).not.toHaveBeenCalled();
  });
});

describe("POST /v1/workspaces/:id/messages validation", () => {
  const cases: Array<[string, unknown, string]> = [
    ["empty messages", { messages: [] }, "messages must contain at least 1 message"],
    [
      "last message from assistant",
      { messages: [{ role: "assistant", content: "x" }] },
      "last message must have role user",
    ],
    [
      "content over 4000 chars",
      { messages: [{ role: "user", content: "a".repeat(4001) }] },
      "message content must be at most 4000 characters",
    ],
    [
      "more than 20 messages",
      {
        messages: Array.from({ length: 21 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "x" })).concat([
          { role: "user", content: "last" },
        ]),
      },
      "messages must contain at most 20 messages",
    ],
    ["missing messages", {}, "messages is required"],
    ["empty content", { messages: [{ role: "user", content: "" }] }, "message content must not be empty"],
  ];

  for (const [name, body, message] of cases) {
    it(`400 on ${name}`, async () => {
      const brain = neverBrain();
      const app = createApp({ auth: signedIn, repo, brain, corsOrigin: "*" });
      const res = await post(app, WS, body);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_request", message });
      expect(brain.answer).not.toHaveBeenCalled();
    });
  }

  it("400 on malformed JSON", async () => {
    const brain = neverBrain();
    const app = createApp({ auth: signedIn, repo, brain, corsOrigin: "*" });
    const res = await post(app, WS, "{nope", true);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_request", message: "body must be valid JSON" });
    expect(brain.answer).not.toHaveBeenCalled();
  });

  it("404 on unknown workspace", async () => {
    const brain = neverBrain();
    const app = createApp({ auth: signedIn, repo, brain, corsOrigin: "*" });
    const res = await post(app, "22222222-2222-4222-8222-222222222222", {
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "workspace_not_found", message: "Workspace not found" });
    expect(brain.answer).not.toHaveBeenCalled();
  });
});

describe("POST /v1/workspaces/:id/messages proxy", () => {
  const brainSse =
    'event: token\ndata: {"text":"Hi "}\n\n' +
    'event: token\ndata: {"text":"[1]"}\n\n' +
    'event: citation\ndata: {"n":1,"video_youtube_id":"abc","title":"T","quote":"q","start_s":65,"url":"https://youtu.be/abc?t=65"}\n\n' +
    'event: done\ndata: {"dropped_citations":0,"retrieved":4,"usage":{"total_tokens":9}}\n\n';

  it("streams every event in order, sends the token upstream and never leaks it", async () => {
    let upstream: { url: string; headers: Record<string, string>; body: unknown } | undefined;
    const brain = createBrainClient({
      baseUrl: "http://brain:9000",
      token: "internal-secret",
      fetch: async (url, init) => {
        upstream = {
          url: String(url),
          headers: init!.headers as Record<string, string>,
          body: JSON.parse(init!.body as string),
        };
        return new Response(enc.encode(brainSse), { status: 200, headers: { "content-type": "text/event-stream" } });
      },
    });
    const app = createApp({ auth: signedIn, repo, brain, corsOrigin: "*" });
    const messages = [{ role: "user", content: "what?" }];
    const res = await post(app, WS, { messages });

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const text = await res.text();
    expect([...text.matchAll(/^event: (\w+)$/gm)].map((m) => m[1])).toEqual([
      "token",
      "token",
      "citation",
      "done",
    ]);
    expect(text).toContain('event: token\ndata: {"text":"Hi "}\n\n');
    expect(text).toContain('"start_s":65');
    expect(text).toContain('"retrieved":4');
    expect(text).not.toContain("internal-secret");
    for (const [, v] of res.headers) expect(v).not.toContain("internal-secret");

    expect(upstream?.url).toBe("http://brain:9000/v1/answer");
    expect(upstream?.headers.authorization).toBe("Bearer internal-secret");
    expect(upstream?.body).toEqual({ workspace_id: WS, messages });
  });

  it("502 JSON when the brain answers non-200", async () => {
    const brain = createBrainClient({
      baseUrl: "http://brain",
      token: "t",
      fetch: async () => new Response("boom", { status: 500 }),
    });
    const app = createApp({ auth: signedIn, repo, brain, corsOrigin: "*" });
    const res = await post(app, WS, { messages: [{ role: "user", content: "hi" }] });
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "brain_unavailable", message: "Brain service unavailable" });
  });

  it("emits an error event when the brain stream dies mid-answer", async () => {
    let sent = false;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (sent) return c.error(new Error("reset"));
        sent = true;
        c.enqueue(enc.encode('event: token\ndata: {"text":"a"}\n\n'));
      },
    });
    const brain = createBrainClient({ baseUrl: "http://brain", token: "t", fetch: async () => new Response(body) });
    const app = createApp({ auth: signedIn, repo, brain, corsOrigin: "*" });
    const res = await post(app, WS, { messages: [{ role: "user", content: "hi" }] });
    const text = await res.text();
    expect(text).toContain('event: token\ndata: {"text":"a"}\n\n');
    expect(text).toContain('event: error\ndata: {"message":"Brain stream interrupted"}\n\n');
  });

  it("aborts the upstream request when the client disconnects", async () => {
    let signal: AbortSignal | undefined;
    const brain: BrainClient = {
      answer: async (_req, s) => {
        signal = s;
        return (async function* () {
          yield { type: "token" as const, text: "a" };
          await new Promise((resolve) => s?.addEventListener("abort", resolve));
        })();
      },
    };
    const app = createApp({ auth: signedIn, repo, brain, corsOrigin: "*" });
    const res = await post(app, WS, { messages: [{ role: "user", content: "hi" }] });
    const reader = res.body!.getReader();
    await reader.read();
    await reader.cancel();
    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
  });
});

describe("authentication", () => {
  const routes: [string, string][] = [
    ["GET", "/v1/workspaces"],
    ["GET", `/v1/workspaces/${WS}/sources`],
    ["POST", `/v1/workspaces/${WS}/messages`],
  ];

  for (const [method, path] of routes) {
    it(`401 on ${method} ${path} without a session, touching neither repo nor brain`, async () => {
      const brain = neverBrain();
      const listWorkspaces = vi.fn(repo.listWorkspaces);
      const listSources = vi.fn(repo.listSources);
      const workspaceExists = vi.fn(repo.workspaceExists);
      const app = createApp({
        auth: fakeAuth(null),
        repo: { listWorkspaces, listSources, workspaceExists },
        brain,
        corsOrigin: "*",
      });
      const res = await app.request(path, {
        method,
        headers: { "content-type": "application/json" },
        body: method === "POST" ? JSON.stringify({ messages: [{ role: "user", content: "hola" }] }) : undefined,
      });
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "unauthorized", message: "Sign in required" });
      expect(listWorkspaces).not.toHaveBeenCalled();
      expect(listSources).not.toHaveBeenCalled();
      expect(workspaceExists).not.toHaveBeenCalled();
      expect(brain.answer).not.toHaveBeenCalled();
    });
  }

  it("passes the request headers to the session lookup", async () => {
    const auth = fakeAuth(USER);
    const app = createApp({ auth, repo, brain: neverBrain(), corsOrigin: "*" });
    await app.request("/v1/workspaces", { headers: { cookie: "tubelore.session_token=abc" } });
    const headers = vi.mocked(auth.getUser).mock.calls[0]![0];
    expect(headers.get("cookie")).toBe("tubelore.session_token=abc");
  });

  it("returns the signed-in user on GET /v1/me", async () => {
    const app = createApp({ auth: signedIn, repo, brain: neverBrain(), corsOrigin: "*" });
    const res = await app.request("/v1/me");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(USER);
  });

  it("401 on GET /v1/me without a session", async () => {
    const app = createApp({ auth: fakeAuth(null), repo, brain: neverBrain(), corsOrigin: "*" });
    const res = await app.request("/v1/me");
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized", message: "Sign in required" });
  });

  it("hands /v1/auth/* to the auth handler without requiring a session", async () => {
    const auth = fakeAuth(null);
    const app = createApp({ auth, repo, brain: neverBrain(), corsOrigin: "*" });
    for (const [method, path] of [
      ["GET", "/v1/auth/get-session"],
      ["POST", "/v1/auth/sign-in/social"],
      ["GET", "/v1/auth/callback/google?code=x&state=y"],
    ] as const) {
      const res = await app.request(path, { method });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(`auth:${path.split("?")[0]}`);
    }
    expect(auth.handler).toHaveBeenCalledTimes(3);
    expect(auth.getUser).not.toHaveBeenCalled();
  });

  it("keeps /healthz public", async () => {
    const auth = fakeAuth(null);
    const app = createApp({ auth, repo, brain: neverBrain(), corsOrigin: "*" });
    const res = await app.request("/healthz");
    expect(res.status).toBe(200);
    expect(auth.getUser).not.toHaveBeenCalled();
  });
});
