import { afterEach, describe, expect, it, vi } from "vitest";
import {
  addSource,
  createWorkspace,
  fetchMe,
  fetchSources,
  fetchVideos,
  fetchWorkspaces,
  removeSource,
  signInWithGoogle,
  signOut,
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

afterEach(() => vi.unstubAllGlobals());

describe("api", () => {
  it("fetchMe GETs /v1/me", async () => {
    const f = stubFetch(json(200, { id: "u1", email: "a@b.c", name: "Ann" }));
    expect(await fetchMe()).toEqual({ id: "u1", email: "a@b.c", name: "Ann" });
    expect(lastCall(f)[0]).toBe("/v1/me");
  });

  it("throws UnauthorizedError on 401 from every request", async () => {
    const calls: (() => Promise<unknown>)[] = [
      () => fetchMe(),
      () => fetchWorkspaces(),
      () => fetchSources("w1"),
      () => fetchVideos("w1"),
      () => createWorkspace("x"),
      () => addSource("w1", "@a"),
      () => removeSource("w1", "s1"),
      () => signOut(),
      async () => {
        for await (const ev of streamAnswer("w1", [{ role: "user", content: "hi" }])) void ev;
      },
    ];
    for (const call of calls) {
      stubFetch(json(401, { error: "unauthorized", message: "Sign in required" }));
      await expect(call()).rejects.toBeInstanceOf(UnauthorizedError);
    }
  });

  it("fetchVideos GETs the videos path and sends only the params that are set", async () => {
    const page = { videos: [], total: 0, counts: { all: 0, indexed: 0, pending: 0, no_captions: 0, failed: 0 } };
    const f = vi.fn(async () => json(200, page));
    vi.stubGlobal("fetch", f);
    expect(await fetchVideos("w 1")).toEqual(page);
    expect(lastCall(f)[0]).toBe("/v1/workspaces/w%201/videos");
    f.mockClear();
    await fetchVideos("w1", { source: "s1", state: "pending", q: "café 1", limit: 50, offset: 100 });
    const url = new URL(lastCall(f)[0], "http://x");
    expect(url.pathname).toBe("/v1/workspaces/w1/videos");
    expect(Object.fromEntries(url.searchParams)).toEqual({ source: "s1", state: "pending", q: "café 1", limit: "50", offset: "100" });
    f.mockClear();
    await fetchVideos("w1", { q: "", state: undefined });
    expect(lastCall(f)[0]).toBe("/v1/workspaces/w1/videos");
    f.mockClear();
    await fetchVideos("w1", { offset: 0 });
    expect(lastCall(f)[0]).toBe("/v1/workspaces/w1/videos?offset=0");
  });

  it("fetchVideos reports a failed request with its status", async () => {
    stubFetch(json(400, { error: "invalid_request", message: "bad state" }));
    await expect(fetchVideos("w1", { q: "x" })).rejects.toThrow("Could not load videos (HTTP 400)");
  });

  it("signInWithGoogle POSTs the social sign-in body and returns the url", async () => {
    const f = stubFetch(json(200, { url: "https://accounts.google.com/x", redirect: true }));
    expect(await signInWithGoogle()).toBe("https://accounts.google.com/x");
    const [path, init] = lastCall(f);
    expect(path).toBe("/v1/auth/sign-in/social");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({
      provider: "google",
      callbackURL: "/",
      errorCallbackURL: "/?auth_error=1",
    });
  });

  it("signOut POSTs an empty JSON object", async () => {
    const f = stubFetch(json(200, { success: true }));
    await signOut();
    const [path, init] = lastCall(f);
    expect(path).toBe("/v1/auth/sign-out");
    expect(init.method).toBe("POST");
    expect(init.body).toBe("{}");
    expect(new Headers(init.headers).get("content-type")).toBe("application/json");
  });

  it("createWorkspace POSTs the name and returns the 201 body", async () => {
    const f = stubFetch(json(201, { id: "w1", name: "Mine", videos_indexed: 0 }));
    expect(await createWorkspace("Mine")).toEqual({ id: "w1", name: "Mine", videos_indexed: 0 });
    const [path, init] = lastCall(f);
    expect(path).toBe("/v1/workspaces");
    expect(JSON.parse(init.body as string)).toEqual({ name: "Mine" });
  });

  it("surfaces the gateway message on 400", async () => {
    stubFetch(json(400, { error: "invalid_source", message: "Not a YouTube URL" }));
    await expect(addSource("w1", "nope")).rejects.toThrow("Not a YouTube URL");
  });

  it("addSource POSTs {ref} to the workspace sources", async () => {
    const f = stubFetch(json(201, { id: "s1" }));
    await addSource("w 1", "@chan");
    const [path, init] = lastCall(f);
    expect(path).toBe("/v1/workspaces/w%201/sources");
    expect(JSON.parse(init.body as string)).toEqual({ ref: "@chan" });
  });

  it("removeSource DELETEs and accepts 204", async () => {
    const f = stubFetch(new Response(null, { status: 204 }));
    await removeSource("w1", "s1");
    const [path, init] = lastCall(f);
    expect(path).toBe("/v1/workspaces/w1/sources/s1");
    expect(init.method).toBe("DELETE");
  });
});
