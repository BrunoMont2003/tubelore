import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { quotaDeps } from "./fakes.js";
import { createBrainClient, type BrainClient } from "../src/brain/client.js";
import type { AuthGateway, AuthUser } from "../src/auth.js";
import type { SourceProgress, VideoPage, WorkspaceRepository } from "../src/repository.js";

const TRUSTED = "http://localhost:5173";
const WS = "11111111-1111-4111-8111-111111111111";
const enc = new TextEncoder();

const SOURCES: SourceProgress[] = [
  {
    id: "33333333-3333-4333-8333-333333333333",
    kind: "channel",
    youtube_ref: "@JMZunzu",
    title: "Jose Manuel Zunzunegui",
    sync_enabled: true,
    last_synced_at: "2026-12-13T16:00:00.000Z",
    videos_total: 10,
    videos_indexed: 6,
    videos_pending: 2,
    videos_failed: 1,
    videos_no_captions: 1,
    skipped_videos: 0,
    videos_waiting_budget: 0,
    next_sync_at: "2026-12-14T16:00:00.000Z",
  },
];

const USER: AuthUser = { id: "22222222-2222-4222-8222-222222222222", email: "ana@example.com", name: "Ana" };
const OTHER_WS = "44444444-4444-4444-8444-444444444444";
const CLASH_WS = "66666666-6666-4666-8666-666666666666";
const FAILED_VIDEO = "88888888-8888-4888-8888-888888888888";

const SOURCE_ID = SOURCES[0]!.id;
const VIDEO_PAGE: VideoPage = {
  videos: [
    {
      id: "77777777-7777-4777-8777-777777777777",
      youtube_id: "kIMoP25meEo",
      title: "El muro de Berlín",
      published_at: "2026-11-02T00:00:00.000Z",
      duration_s: 1234,
      state: "indexed",
      excluded: false,
      source_ids: [SOURCE_ID],
      url: "https://www.youtube.com/watch?v=kIMoP25meEo",
    },
  ],
  total: 1,
  counts: { all: 3, indexed: 1, pending: 1, no_captions: 1, failed: 0, excluded: 0 },
};

// In-memory repo: USER owns WS only; OTHER_WS exists but belongs to someone else.
const repo: WorkspaceRepository = {
  listWorkspaces: async (owner) => (owner === USER.id ? [{ id: WS, name: "Demo", videos_indexed: 3 }] : []),
  workspaceExists: async (owner, id) => owner === USER.id && id === WS,
  listSources: async (owner, id) => (owner === USER.id && id === WS ? SOURCES : []),
  createWorkspace: async (_owner, name) => ({ id: "55555555-5555-4555-8555-555555555555", name, videos_indexed: 0 }),
  listVideos: async (owner, id, query) =>
    owner === USER.id && id === WS && (query.source === undefined || query.source === SOURCE_ID) ? VIDEO_PAGE : null,
  addSource: async () => ({ created: true, source: SOURCES[0]! }),
  removeSource: async () => true,
  renameWorkspace: async (owner, id, name) => (owner === USER.id && id === WS ? { id, name, videos_indexed: 3 } : null),
  deleteWorkspace: async (owner, id) => owner === USER.id && id === WS,
  setSourceSync: async (owner, id, sourceId, enabled) =>
    owner === USER.id && id === WS && sourceId === SOURCE_ID ? { ...SOURCES[0]!, sync_enabled: enabled } : null,
  syncSourceNow: async (owner, id, sourceId) => (owner === USER.id && id === WS && sourceId === SOURCE_ID ? { queued: true } : null),
  moveSource: async (_owner, _id, sourceId, targetId) =>
    sourceId !== SOURCE_ID
      ? { status: "source_not_found" }
      : targetId === OTHER_WS
        ? { status: "target_not_found" }
        : targetId === CLASH_WS
          ? { status: "conflict" }
          : { status: "moved", source: SOURCES[0]! },
  retryVideo: async (_owner, _id, videoId) => (videoId === FAILED_VIDEO ? "queued" : videoId === VIDEO_PAGE.videos[0]!.id ? "not_failed" : "not_found"),
  setVideoExcluded: async (_owner, _id, videoId) => videoId === VIDEO_PAGE.videos[0]!.id,
};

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
  return { answer, checkKey: vi.fn<BrainClient["checkKey"]>(async () => { throw new Error("brain must not be called"); }) };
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
    const app = createApp({ ...quotaDeps(), auth: signedIn, repo, brain: neverBrain(), trustedOrigin: TRUSTED, corsOrigin: "http://localhost:5173" });
    const res = await app.request("/healthz");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });
});

describe("GET /v1/workspaces", () => {
  it("lists workspaces", async () => {
    const app = createApp({ ...quotaDeps(), auth: signedIn, repo, brain: neverBrain(), trustedOrigin: TRUSTED, corsOrigin: "http://localhost:5173" });
    const res = await app.request("/v1/workspaces");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([{ id: WS, name: "Demo", videos_indexed: 3 }]);
  });

  it("sends CORS headers for the configured origin", async () => {
    const app = createApp({ ...quotaDeps(), auth: signedIn, repo, brain: neverBrain(), trustedOrigin: TRUSTED, corsOrigin: "http://localhost:5173" });
    const res = await app.request("/v1/workspaces", { headers: { origin: "http://localhost:5173" } });
    expect(res.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
  });
});

describe("GET /v1/workspaces/:id/sources", () => {
  it("lists each source with its ingest progress", async () => {
    const app = createApp({ ...quotaDeps(), auth: signedIn, repo, brain: neverBrain(), trustedOrigin: TRUSTED, corsOrigin: "*" });
    const res = await app.request(`/v1/workspaces/${WS}/sources`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(SOURCES);
  });

  it("404 on unknown workspace without listing sources", async () => {
    const listSources = vi.fn<WorkspaceRepository["listSources"]>(async () => SOURCES);
    const app = createApp({ ...quotaDeps(), auth: signedIn, repo: { ...repo, listSources }, brain: neverBrain(), trustedOrigin: TRUSTED, corsOrigin: "*" });
    const res = await app.request("/v1/workspaces/66666666-6666-4666-8666-666666666666/sources");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "workspace_not_found", message: "Workspace not found" });
    expect(listSources).not.toHaveBeenCalled();
  });
});

describe("GET /v1/workspaces/:id/videos", () => {
  const build = (over: Partial<WorkspaceRepository> = {}) =>
    createApp({ ...quotaDeps(), auth: signedIn, repo: { ...repo, ...over }, brain: neverBrain(), trustedOrigin: TRUSTED, corsOrigin: "*" });
  const get = (app: ReturnType<typeof createApp>, query = "", id = WS) => app.request(`/v1/workspaces/${id}/videos${query}`);
  const NOT_FOUND = { error: "workspace_not_found", message: "Workspace not found" };

  it("returns the page with the default paging", async () => {
    const listVideos = vi.fn(repo.listVideos);
    const res = await get(build({ listVideos }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(VIDEO_PAGE);
    expect(listVideos).toHaveBeenCalledWith(USER.id, WS, { limit: 50, offset: 0 });
  });

  it("passes source, state, trimmed q, limit and offset to the repo", async () => {
    const listVideos = vi.fn(repo.listVideos);
    const res = await get(build({ listVideos }), `?source=${SOURCE_ID}&state=no_captions&q=%20muro%20&limit=100&offset=20`);
    expect(res.status).toBe(200);
    expect(listVideos).toHaveBeenCalledWith(USER.id, WS, { source: SOURCE_ID, state: "no_captions", q: "muro", limit: 100, offset: 20 });
  });

  it("treats a blank q as no filter", async () => {
    const listVideos = vi.fn(repo.listVideos);
    await get(build({ listVideos }), "?q=%20%20");
    expect(listVideos).toHaveBeenCalledWith(USER.id, WS, { limit: 50, offset: 0 });
  });

  it("accepts a q of exactly 200 characters", async () => {
    const res = await get(build(), `?q=${"a".repeat(200)}`);
    expect(res.status).toBe(200);
  });

  for (const [name, id] of [
    ["foreign", OTHER_WS],
    ["unknown", "66666666-6666-4666-8666-666666666666"],
    ["non-uuid", "nope"],
  ] as const) {
    it(`404 on a ${name} workspace without listing videos`, async () => {
      const listVideos = vi.fn(repo.listVideos);
      const res = await get(build({ listVideos }), "", id);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual(NOT_FOUND);
      expect(listVideos).not.toHaveBeenCalled();
    });
  }

  it("404 like the workspace on a source of another workspace or a non-uuid source", async () => {
    for (const source of ["99999999-9999-4999-8999-999999999999", "nope"]) {
      const res = await get(build(), `?source=${source}`);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual(NOT_FOUND);
    }
  });

  const invalid: Array<[string, string, string]> = [
    ["state outside the five values", "?state=cleaned", "state must be one of: indexed, pending, no_captions, failed, excluded"],
    ["empty state", "?state=", "state must be one of: indexed, pending, no_captions, failed, excluded"],
    ["q over 200 characters", `?q=${"a".repeat(201)}`, "q must be at most 200 characters"],
    ["limit 0", "?limit=0", "limit must be an integer between 1 and 100"],
    ["limit 101", "?limit=101", "limit must be an integer between 1 and 100"],
    ["limit not a number", "?limit=abc", "limit must be an integer between 1 and 100"],
    ["limit fractional", "?limit=1.5", "limit must be an integer between 1 and 100"],
    ["negative offset", "?offset=-1", "offset must be an integer greater than or equal to 0"],
    ["offset not a number", "?offset=abc", "offset must be an integer greater than or equal to 0"],
  ];
  for (const [name, query, message] of invalid) {
    it(`400 on ${name}`, async () => {
      const listVideos = vi.fn(repo.listVideos);
      const res = await get(build({ listVideos }), query);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_request", message });
      expect(listVideos).not.toHaveBeenCalled();
    });
  }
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
      const app = createApp({ ...quotaDeps(), auth: signedIn, repo, brain, trustedOrigin: TRUSTED, corsOrigin: "*" });
      const res = await post(app, WS, body);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_request", message });
      expect(brain.answer).not.toHaveBeenCalled();
    });
  }

  it("400 on malformed JSON", async () => {
    const brain = neverBrain();
    const app = createApp({ ...quotaDeps(), auth: signedIn, repo, brain, trustedOrigin: TRUSTED, corsOrigin: "*" });
    const res = await post(app, WS, "{nope", true);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_request", message: "body must be valid JSON" });
    expect(brain.answer).not.toHaveBeenCalled();
  });

  it("404 on unknown workspace", async () => {
    const brain = neverBrain();
    const app = createApp({ ...quotaDeps(), auth: signedIn, repo, brain, trustedOrigin: TRUSTED, corsOrigin: "*" });
    const res = await post(app, "66666666-6666-4666-8666-666666666666", {
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "workspace_not_found", message: "Workspace not found" });
    expect(brain.answer).not.toHaveBeenCalled();
  });
});

describe("step events on POST /v1/workspaces/:id/messages", () => {
  it("forwards brain step events to the web SSE stream in order", async () => {
    const brain = createBrainClient({
      baseUrl: "http://brain:9000",
      token: "t",
      fetch: async () =>
        new Response(
          enc.encode(
            'event: step\ndata: {"tool":"search","input":"q 1"}\n\n' +
              'event: step\ndata: {"tool":"read_video","input":"abc"}\n\n' +
              'event: token\ndata: {"text":"Hi"}\n\n',
          ),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
    });
    const app = createApp({ ...quotaDeps(), auth: signedIn, repo, brain, trustedOrigin: TRUSTED, corsOrigin: "*" });
    const res = await post(app, WS, { messages: [{ role: "user", content: "what?" }] });
    expect(await res.text()).toBe(
      'event: step\ndata: {"tool":"search","input":"q 1"}\n\n' +
        'event: step\ndata: {"tool":"read_video","input":"abc"}\n\n' +
        'event: token\ndata: {"text":"Hi"}\n\n',
    );
  });
});

describe("notice events on POST /v1/workspaces/:id/messages", () => {
  it("forwards notice events to the web SSE stream before the first token, unknown codes unchanged", async () => {
    const sse =
      'event: notice\ndata: {"code":"reduced","message":"Deep answers are shorter right now. Add your own API key in Settings for fuller answers."}\n\n' +
      'event: notice\ndata: {"code":"future_code","message":"Something new"}\n\n' +
      'event: token\ndata: {"text":"Hi"}\n\n';
    const brain = createBrainClient({
      baseUrl: "http://brain:9000",
      token: "t",
      fetch: async () => new Response(enc.encode(sse), { status: 200, headers: { "content-type": "text/event-stream" } }),
    });
    const app = createApp({ ...quotaDeps(), auth: signedIn, repo, brain, trustedOrigin: TRUSTED, corsOrigin: "*" });
    const res = await post(app, WS, { messages: [{ role: "user", content: "what?" }] });
    expect(await res.text()).toBe(sse);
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
    const app = createApp({ ...quotaDeps(), auth: signedIn, repo, brain, trustedOrigin: TRUSTED, corsOrigin: "*" });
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
    const app = createApp({ ...quotaDeps(), auth: signedIn, repo, brain, trustedOrigin: TRUSTED, corsOrigin: "*" });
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
    const app = createApp({ ...quotaDeps(), auth: signedIn, repo, brain, trustedOrigin: TRUSTED, corsOrigin: "*" });
    const res = await post(app, WS, { messages: [{ role: "user", content: "hi" }] });
    const text = await res.text();
    expect(text).toContain('event: token\ndata: {"text":"a"}\n\n');
    expect(text).toContain('event: error\ndata: {"message":"Brain stream interrupted"}\n\n');
  });

  it("aborts the upstream request when the client disconnects", async () => {
    let signal: AbortSignal | undefined;
    const brain: BrainClient = {
      checkKey: async () => ({ ok: true }),
      answer: async (_req, s) => {
        signal = s;
        return (async function* () {
          yield { type: "token" as const, text: "a" };
          await new Promise((resolve) => s?.addEventListener("abort", resolve));
        })();
      },
    };
    const app = createApp({ ...quotaDeps(), auth: signedIn, repo, brain, trustedOrigin: TRUSTED, corsOrigin: "*" });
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
    ["GET", `/v1/workspaces/${WS}/videos`],
    ["POST", `/v1/workspaces/${WS}/messages`],
  ];

  for (const [method, path] of routes) {
    it(`401 on ${method} ${path} without a session, touching neither repo nor brain`, async () => {
      const brain = neverBrain();
      const listWorkspaces = vi.fn(repo.listWorkspaces);
      const listSources = vi.fn(repo.listSources);
      const listVideos = vi.fn(repo.listVideos);
      const workspaceExists = vi.fn(repo.workspaceExists);
      const app = createApp({
        ...quotaDeps(),
        auth: fakeAuth(null),
        repo: { ...repo, listWorkspaces, listSources, listVideos, workspaceExists },
        brain,
        trustedOrigin: TRUSTED, corsOrigin: "*",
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
      expect(listVideos).not.toHaveBeenCalled();
      expect(workspaceExists).not.toHaveBeenCalled();
      expect(brain.answer).not.toHaveBeenCalled();
    });
  }

  it("passes the request headers to the session lookup", async () => {
    const auth = fakeAuth(USER);
    const app = createApp({ ...quotaDeps(), auth, repo, brain: neverBrain(), trustedOrigin: TRUSTED, corsOrigin: "*" });
    await app.request("/v1/workspaces", { headers: { cookie: "tubelore.session_token=abc" } });
    const headers = vi.mocked(auth.getUser).mock.calls[0]![0];
    expect(headers.get("cookie")).toBe("tubelore.session_token=abc");
  });

  it("returns the signed-in user on GET /v1/me", async () => {
    const app = createApp({ ...quotaDeps(), auth: signedIn, repo, brain: neverBrain(), trustedOrigin: TRUSTED, corsOrigin: "*" });
    const res = await app.request("/v1/me");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(USER);
  });

  it("401 on GET /v1/me without a session", async () => {
    const app = createApp({ ...quotaDeps(), auth: fakeAuth(null), repo, brain: neverBrain(), trustedOrigin: TRUSTED, corsOrigin: "*" });
    const res = await app.request("/v1/me");
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized", message: "Sign in required" });
  });

  it("hands /v1/auth/* to the auth handler without requiring a session", async () => {
    const auth = fakeAuth(null);
    const app = createApp({ ...quotaDeps(), auth, repo, brain: neverBrain(), trustedOrigin: TRUSTED, corsOrigin: "*" });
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
    const app = createApp({ ...quotaDeps(), auth, repo, brain: neverBrain(), trustedOrigin: TRUSTED, corsOrigin: "*" });
    const res = await app.request("/healthz");
    expect(res.status).toBe(200);
    expect(auth.getUser).not.toHaveBeenCalled();
  });
});

describe("session guard path tricks", () => {
  const paths = ["/v1/auth/../workspaces", "/v1/auth/%2e%2e/workspaces", "/v1/./me", "/v1//workspaces"];
  for (const path of paths) {
    it(`401 on GET ${path} without a session`, async () => {
      const app = createApp({ ...quotaDeps(), auth: fakeAuth(null), repo, brain: neverBrain(), trustedOrigin: TRUSTED, corsOrigin: "*" });
      const res = await app.request(path);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "unauthorized", message: "Sign in required" });
    });
  }

  for (const method of ["HEAD", "PUT", "PATCH", "DELETE"]) {
    it(`401 on ${method} /v1/workspaces without a session`, async () => {
      const app = createApp({ ...quotaDeps(), auth: fakeAuth(null), repo, brain: neverBrain(), trustedOrigin: TRUSTED, corsOrigin: "*" });
      const res = await app.request("/v1/workspaces", { method });
      expect(res.status).toBe(401);
    });
  }
});

describe("origin check on state-changing routes", () => {
  const FORBIDDEN = { error: "forbidden_origin", message: "Origin not allowed" };
  const SRC = "33333333-3333-4333-8333-333333333333";
  const calls = () => ({
    createWorkspace: vi.fn(repo.createWorkspace),
    addSource: vi.fn(repo.addSource),
    removeSource: vi.fn(repo.removeSource),
    workspaceExists: vi.fn(repo.workspaceExists),
  });
  const mutations: [string, string, unknown][] = [
    ["POST", "/v1/workspaces", { name: "X" }],
    ["POST", `/v1/workspaces/${WS}/sources`, { ref: "@x" }],
    ["DELETE", `/v1/workspaces/${WS}/sources/${SRC}`, undefined],
    ["POST", `/v1/workspaces/${WS}/messages`, { messages: [{ role: "user", content: "hi" }] }],
  ];
  const send = (app: ReturnType<typeof createApp>, method: string, path: string, body: unknown, origin?: string) =>
    app.request(path, {
      method,
      headers: { "content-type": "application/json", ...(origin ? { origin } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  for (const [method, path, body] of mutations) {
    it(`403 on ${method} ${path} from a foreign origin, before auth, repo or brain`, async () => {
      const brain = neverBrain();
      const auth = fakeAuth(USER);
      const fns = calls();
      const app = createApp({ ...quotaDeps(), auth, repo: { ...repo, ...fns }, brain, trustedOrigin: TRUSTED, corsOrigin: "*" });
      const res = await send(app, method, path, body, "https://evil.example.com");
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual(FORBIDDEN);
      expect(auth.getUser).not.toHaveBeenCalled();
      for (const fn of Object.values(fns)) expect(fn).not.toHaveBeenCalled();
      expect(brain.answer).not.toHaveBeenCalled();
    });
  }

  it("lets the trusted origin through", async () => {
    const fns = calls();
    const app = createApp({ ...quotaDeps(), auth: signedIn, repo: { ...repo, ...fns }, brain: neverBrain(), trustedOrigin: TRUSTED, corsOrigin: "*" });
    expect((await send(app, "POST", "/v1/workspaces", { name: "X" }, TRUSTED)).status).toBe(201);
    expect((await send(app, "POST", `/v1/workspaces/${WS}/sources`, { ref: "@x" }, TRUSTED)).status).toBe(201);
    expect((await send(app, "DELETE", `/v1/workspaces/${WS}/sources/${SRC}`, undefined, TRUSTED)).status).toBe(204);
  });

  it("allows requests without an Origin header", async () => {
    const fns = calls();
    const app = createApp({ ...quotaDeps(), auth: signedIn, repo: { ...repo, ...fns }, brain: neverBrain(), trustedOrigin: TRUSTED, corsOrigin: "*" });
    expect((await send(app, "POST", "/v1/workspaces", { name: "X" })).status).toBe(201);
    expect(fns.createWorkspace).toHaveBeenCalledTimes(1);
  });

  it("does not restrict GET from a foreign origin", async () => {
    const app = createApp({ ...quotaDeps(), auth: signedIn, repo, brain: neverBrain(), trustedOrigin: TRUSTED, corsOrigin: "*" });
    const res = await app.request("/v1/workspaces", { headers: { origin: "https://evil.example.com" } });
    expect(res.status).toBe(200);
  });

  it("leaves /v1/auth/* to Better Auth, whatever the origin", async () => {
    const auth = fakeAuth(null);
    const app = createApp({ ...quotaDeps(), auth, repo, brain: neverBrain(), trustedOrigin: TRUSTED, corsOrigin: "*" });
    const res = await send(app, "POST", "/v1/auth/sign-in/social", {}, "https://evil.example.com");
    expect(res.status).toBe(200);
    expect(auth.handler).toHaveBeenCalledTimes(1);
  });
});

function json(app: ReturnType<typeof createApp>, method: string, path: string, body?: unknown, raw = false) {
  return app.request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : raw ? (body as string) : JSON.stringify(body),
  });
}

const NOT_FOUND = { error: "workspace_not_found", message: "Workspace not found" };

describe("owner scoping", () => {
  it("passes the signed-in user id to every list call", async () => {
    const listWorkspaces = vi.fn(repo.listWorkspaces);
    const listSources = vi.fn(repo.listSources);
    const app = createApp({ ...quotaDeps(), auth: signedIn, repo: { ...repo, listWorkspaces, listSources }, brain: neverBrain(), trustedOrigin: TRUSTED, corsOrigin: "*" });
    await app.request("/v1/workspaces");
    await app.request(`/v1/workspaces/${WS}/sources`);
    expect(listWorkspaces).toHaveBeenCalledWith(USER.id);
    expect(listSources).toHaveBeenCalledWith(USER.id, WS);
  });

  it("lists nothing for a user who owns nothing", async () => {
    const other = fakeAuth({ id: "77777777-7777-4777-8777-777777777777", email: "b@example.com", name: "B" });
    const app = createApp({ ...quotaDeps(), auth: other, repo, brain: neverBrain(), trustedOrigin: TRUSTED, corsOrigin: "*" });
    const res = await app.request("/v1/workspaces");
    expect(await res.json()).toEqual([]);
  });

  const foreign: Array<[string, string, unknown]> = [
    ["GET", `/v1/workspaces/${OTHER_WS}/sources`, undefined],
    ["POST", `/v1/workspaces/${OTHER_WS}/messages`, { messages: [{ role: "user", content: "hi" }] }],
    ["POST", `/v1/workspaces/${OTHER_WS}/sources`, { ref: "@JMZunzu" }],
    ["DELETE", `/v1/workspaces/${OTHER_WS}/sources/${SOURCES[0]!.id}`, undefined],
    ["GET", "/v1/workspaces/not-a-uuid/sources", undefined],
  ];

  for (const [method, path, body] of foreign) {
    it(`404 workspace_not_found on ${method} ${path}, touching neither brain nor sources`, async () => {
      const brain = neverBrain();
      const listSources = vi.fn(repo.listSources);
      const addSource = vi.fn(repo.addSource);
      const removeSource = vi.fn(repo.removeSource);
      const app = createApp({ ...quotaDeps(), auth: signedIn, repo: { ...repo, listSources, addSource, removeSource }, brain, trustedOrigin: TRUSTED, corsOrigin: "*" });
      const res = await json(app, method, path, body);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual(NOT_FOUND);
      expect(brain.answer).not.toHaveBeenCalled();
      expect(listSources).not.toHaveBeenCalled();
      expect(addSource).not.toHaveBeenCalled();
      expect(removeSource).not.toHaveBeenCalled();
    });
  }
});

describe("POST /v1/workspaces", () => {
  it("201 with the new workspace, name trimmed, owned by the caller", async () => {
    const createWorkspace = vi.fn(repo.createWorkspace);
    const app = createApp({ ...quotaDeps(), auth: signedIn, repo: { ...repo, createWorkspace }, brain: neverBrain(), trustedOrigin: TRUSTED, corsOrigin: "*" });
    const res = await json(app, "POST", "/v1/workspaces", { name: "  My space  " });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ id: "55555555-5555-4555-8555-555555555555", name: "My space", videos_indexed: 0 });
    expect(createWorkspace).toHaveBeenCalledWith(USER.id, "My space");
  });

  it("accepts an 80-char name", async () => {
    const app = createApp({ ...quotaDeps(), auth: signedIn, repo, brain: neverBrain(), trustedOrigin: TRUSTED, corsOrigin: "*" });
    const res = await json(app, "POST", "/v1/workspaces", { name: "a".repeat(80) });
    expect(res.status).toBe(201);
  });

  const bad: Array<[string, unknown, boolean]> = [
    ["missing name", {}, false],
    ["non-string name", { name: 5 }, false],
    ["blank name", { name: "   " }, false],
    ["81-char name", { name: "a".repeat(81) }, false],
    ["non-object body", [1], false],
    ["malformed JSON", "{nope", true],
  ];
  for (const [label, body, raw] of bad) {
    it(`400 invalid_request on ${label}, creating nothing`, async () => {
      const createWorkspace = vi.fn(repo.createWorkspace);
      const app = createApp({ ...quotaDeps(), auth: signedIn, repo: { ...repo, createWorkspace }, brain: neverBrain(), trustedOrigin: TRUSTED, corsOrigin: "*" });
      const res = await json(app, "POST", "/v1/workspaces", body, raw);
      expect(res.status).toBe(400);
      const out = (await res.json()) as { error: string; message: string };
      expect(out.error).toBe("invalid_request");
      expect(out.message).toEqual(expect.any(String));
      expect(createWorkspace).not.toHaveBeenCalled();
    });
  }

  it("401 without a session", async () => {
    const createWorkspace = vi.fn(repo.createWorkspace);
    const app = createApp({ ...quotaDeps(), auth: fakeAuth(null), repo: { ...repo, createWorkspace }, brain: neverBrain(), trustedOrigin: TRUSTED, corsOrigin: "*" });
    const res = await json(app, "POST", "/v1/workspaces", { name: "x" });
    expect(res.status).toBe(401);
    expect(createWorkspace).not.toHaveBeenCalled();
  });
});

describe("POST /v1/workspaces/:id/sources", () => {
  const path = `/v1/workspaces/${WS}/sources`;

  it("201 with the new source's progress, parsing the ref", async () => {
    const addSource = vi.fn<WorkspaceRepository["addSource"]>(async () => ({ created: true, source: SOURCES[0]! }));
    const app = createApp({ ...quotaDeps(), auth: signedIn, repo: { ...repo, addSource }, brain: neverBrain(), trustedOrigin: TRUSTED, corsOrigin: "*" });
    const res = await json(app, "POST", path, { ref: "https://www.youtube.com/@JMZunzu/videos" });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual(SOURCES[0]);
    expect(addSource).toHaveBeenCalledWith(USER.id, WS, { kind: "channel", ref: "@JMZunzu" });
  });

  it("200 with the existing source when it was already present", async () => {
    const addSource = vi.fn<WorkspaceRepository["addSource"]>(async () => ({ created: false, source: SOURCES[0]! }));
    const app = createApp({ ...quotaDeps(), auth: signedIn, repo: { ...repo, addSource }, brain: neverBrain(), trustedOrigin: TRUSTED, corsOrigin: "*" });
    const res = await json(app, "POST", path, { ref: "@JMZunzu" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(SOURCES[0]);
  });

  it("400 invalid_source with the parser message", async () => {
    const addSource = vi.fn(repo.addSource);
    const app = createApp({ ...quotaDeps(), auth: signedIn, repo: { ...repo, addSource }, brain: neverBrain(), trustedOrigin: TRUSTED, corsOrigin: "*" });
    const res = await json(app, "POST", path, { ref: "not a ref" });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "invalid_source",
      message: "unrecognized YouTube reference: 'not a ref'",
    });
    expect(addSource).not.toHaveBeenCalled();
  });

  const bad: Array<[string, unknown, boolean]> = [
    ["missing ref", {}, false],
    ["non-string ref", { ref: 3 }, false],
    ["malformed JSON", "{nope", true],
  ];
  for (const [label, body, raw] of bad) {
    it(`400 invalid_request on ${label}`, async () => {
      const addSource = vi.fn(repo.addSource);
      const app = createApp({ ...quotaDeps(), auth: signedIn, repo: { ...repo, addSource }, brain: neverBrain(), trustedOrigin: TRUSTED, corsOrigin: "*" });
      const res = await json(app, "POST", path, body, raw);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("invalid_request");
      expect(addSource).not.toHaveBeenCalled();
    });
  }

  it("404 workspace_not_found when the repo reports the workspace is gone", async () => {
    const addSource = vi.fn<WorkspaceRepository["addSource"]>(async () => null);
    const app = createApp({ ...quotaDeps(), auth: signedIn, repo: { ...repo, addSource }, brain: neverBrain(), trustedOrigin: TRUSTED, corsOrigin: "*" });
    const res = await json(app, "POST", path, { ref: "@JMZunzu" });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual(NOT_FOUND);
  });
});

describe("DELETE /v1/workspaces/:id/sources/:sourceId", () => {
  const sid = SOURCES[0]!.id;

  it("204 with an empty body", async () => {
    const removeSource = vi.fn(repo.removeSource);
    const app = createApp({ ...quotaDeps(), auth: signedIn, repo: { ...repo, removeSource }, brain: neverBrain(), trustedOrigin: TRUSTED, corsOrigin: "*" });
    const res = await json(app, "DELETE", `/v1/workspaces/${WS}/sources/${sid}`);
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
    expect(removeSource).toHaveBeenCalledWith(USER.id, WS, sid);
  });

  it("404 source_not_found when the source is unknown", async () => {
    const removeSource = vi.fn<WorkspaceRepository["removeSource"]>(async () => false);
    const app = createApp({ ...quotaDeps(), auth: signedIn, repo: { ...repo, removeSource }, brain: neverBrain(), trustedOrigin: TRUSTED, corsOrigin: "*" });
    const res = await json(app, "DELETE", `/v1/workspaces/${WS}/sources/${sid}`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "source_not_found", message: "Source not found" });
  });
});

describe("workspace, source and video management routes", () => {
  const FORBIDDEN_ORIGIN = "https://evil.example.com";
  const build = (over: Partial<WorkspaceRepository> = {}) =>
    createApp({ ...quotaDeps(), auth: signedIn, repo: { ...repo, ...over }, brain: neverBrain(), trustedOrigin: TRUSTED, corsOrigin: TRUSTED });
  const send = (app: ReturnType<typeof createApp>, method: string, path: string, body?: unknown, origin?: string) =>
    app.request(path, {
      method,
      headers: { "content-type": "application/json", ...(origin ? { origin } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const src = `/v1/workspaces/${WS}/sources/${SOURCE_ID}`;

  it("PATCH workspace renames with the trimmed name; 400 on invalid names without touching the repo; 404 when not owned", async () => {
    const renameWorkspace = vi.fn(repo.renameWorkspace);
    const app = build({ renameWorkspace });
    const ok = await send(app, "PATCH", `/v1/workspaces/${WS}`, { name: " New " });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ id: WS, name: "New", videos_indexed: 3 });
    expect(renameWorkspace).toHaveBeenCalledWith(USER.id, WS, "New");
    renameWorkspace.mockClear();
    for (const body of [{ name: "" }, { name: "x".repeat(81) }, { name: 3 }]) {
      const bad = await send(app, "PATCH", `/v1/workspaces/${WS}`, body);
      expect(bad.status).toBe(400);
    }
    expect(renameWorkspace).not.toHaveBeenCalled();
    const missing = await send(app, "PATCH", `/v1/workspaces/${OTHER_WS}`, { name: "X" });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "workspace_not_found", message: "Workspace not found" });
  });

  it("DELETE workspace answers 204, or 404 when not owned", async () => {
    const app = build();
    const ok = await send(app, "DELETE", `/v1/workspaces/${WS}`);
    expect(ok.status).toBe(204);
    expect(await ok.text()).toBe("");
    expect((await send(app, "DELETE", `/v1/workspaces/${OTHER_WS}`)).status).toBe(404);
  });

  it("PATCH source sets sync_enabled; 400 when it is not a boolean; 404 for an unknown source", async () => {
    const setSourceSync = vi.fn(repo.setSourceSync);
    const app = build({ setSourceSync });
    const ok = await send(app, "PATCH", src, { sync_enabled: false });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ id: SOURCE_ID, sync_enabled: false });
    expect(setSourceSync).toHaveBeenCalledWith(USER.id, WS, SOURCE_ID, false);
    setSourceSync.mockClear();
    expect((await send(app, "PATCH", src, { sync_enabled: "no" })).status).toBe(400);
    expect(setSourceSync).not.toHaveBeenCalled();
    const unknown = await send(app, "PATCH", `/v1/workspaces/${WS}/sources/${OTHER_WS}`, { sync_enabled: true });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: "source_not_found", message: "Source not found" });
  });

  it("POST sync answers 202 when queued and 200 when one is already pending", async () => {
    expect((await send(build(), "POST", `${src}/sync`)).status).toBe(202);
    const pending = await send(build({ syncSourceNow: async () => ({ queued: false }) }), "POST", `${src}/sync`);
    expect(pending.status).toBe(200);
    expect(await pending.json()).toEqual({ queued: false });
  });

  it("POST move: 200, 409 on a clash, 404 on an unowned target, 400 on bad input", async () => {
    const app = build();
    expect((await send(app, "POST", `${src}/move`, { workspace_id: "55555555-5555-4555-8555-555555555555" })).status).toBe(200);
    const clash = await send(app, "POST", `${src}/move`, { workspace_id: CLASH_WS });
    expect(clash.status).toBe(409);
    expect(await clash.json()).toEqual({ error: "source_exists", message: "The target workspace already has this source" });
    expect((await send(app, "POST", `${src}/move`, { workspace_id: OTHER_WS })).status).toBe(404);
    expect((await send(app, "POST", `${src}/move`, { workspace_id: WS })).status).toBe(400);
    expect((await send(app, "POST", `${src}/move`, {})).status).toBe(400);
  });

  it("POST retry: 202 for a failed video, 409 for another state, 404 for an unknown video", async () => {
    const app = build();
    const retry = (id: string) => send(app, "POST", `/v1/workspaces/${WS}/videos/${id}/retry`);
    const ok = await retry(FAILED_VIDEO);
    expect(ok.status).toBe(202);
    expect(await ok.json()).toEqual({ queued: true });
    expect((await retry(VIDEO_PAGE.videos[0]!.id)).status).toBe(409);
    expect((await retry(OTHER_WS)).status).toBe(404);
  });

  it("PATCH video excludes or includes; 400 on a non-boolean; 404 on an unknown video", async () => {
    const app = build();
    const path = (id: string) => `/v1/workspaces/${WS}/videos/${id}`;
    const id = VIDEO_PAGE.videos[0]!.id;
    const ok = await send(app, "PATCH", path(id), { excluded: true });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ id, excluded: true });
    expect((await send(app, "PATCH", path(id), { excluded: 1 })).status).toBe(400);
    expect((await send(app, "PATCH", path(OTHER_WS), { excluded: true })).status).toBe(404);
  });

  it("GET videos accepts state=excluded", async () => {
    const listVideos = vi.fn(repo.listVideos);
    const res = await build({ listVideos }).request(`/v1/workspaces/${WS}/videos?state=excluded`);
    expect(res.status).toBe(200);
    expect(listVideos).toHaveBeenCalledWith(USER.id, WS, expect.objectContaining({ state: "excluded" }));
  });

  it("rejects every new write from a foreign origin before touching the repo", async () => {
    const fns = {
      renameWorkspace: vi.fn(repo.renameWorkspace),
      deleteWorkspace: vi.fn(repo.deleteWorkspace),
      setSourceSync: vi.fn(repo.setSourceSync),
      syncSourceNow: vi.fn(repo.syncSourceNow),
      moveSource: vi.fn(repo.moveSource),
      retryVideo: vi.fn(repo.retryVideo),
      setVideoExcluded: vi.fn(repo.setVideoExcluded),
    };
    const app = build(fns);
    const vid = VIDEO_PAGE.videos[0]!.id;
    const writes: [string, string, unknown][] = [
      ["PATCH", `/v1/workspaces/${WS}`, { name: "X" }],
      ["DELETE", `/v1/workspaces/${WS}`, undefined],
      ["PATCH", src, { sync_enabled: false }],
      ["POST", `${src}/sync`, undefined],
      ["POST", `${src}/move`, { workspace_id: CLASH_WS }],
      ["POST", `/v1/workspaces/${WS}/videos/${vid}/retry`, undefined],
      ["PATCH", `/v1/workspaces/${WS}/videos/${vid}`, { excluded: true }],
    ];
    for (const [method, path, body] of writes) {
      expect((await send(app, method, path, body, FORBIDDEN_ORIGIN)).status, `${method} ${path}`).toBe(403);
    }
    for (const fn of Object.values(fns)) expect(fn).not.toHaveBeenCalled();
  });
});
