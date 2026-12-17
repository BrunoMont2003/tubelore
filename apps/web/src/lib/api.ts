import { parseSseStream } from "./sse";
import type { AnswerEvent, SourceProgress, User, Workspace } from "./types";

/** The session is missing or expired; the UI goes back to the sign-in screen. */
export class UnauthorizedError extends Error {
  constructor() {
    super("Sign in required");
    this.name = "UnauthorizedError";
  }
}

async function errorMessage(res: Response): Promise<string> {
  try {
    const body = await res.json();
    if (typeof body?.message === "string") return body.message;
  } catch {
    // fall through to the generic message
  }
  return `Request failed (HTTP ${res.status})`;
}

/** Fetches and throws UnauthorizedError on 401, or an Error with the gateway message on any other failure. */
async function request(path: string, init?: RequestInit, failure?: string): Promise<Response> {
  const res = await fetch(path, init);
  if (res.status === 401) throw new UnauthorizedError();
  if (!res.ok) throw new Error(failure ? `${failure} (HTTP ${res.status})` : await errorMessage(res));
  return res;
}

function postJson(body: unknown, method = "POST", signal?: AbortSignal): RequestInit {
  return { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal };
}

export async function fetchMe(signal?: AbortSignal): Promise<User> {
  return (await request("/v1/me", { signal }, "Could not load your session")).json();
}

/** Starts the Google OAuth flow; resolves with the URL the browser must navigate to. */
export async function signInWithGoogle(): Promise<string> {
  const res = await request(
    "/v1/auth/sign-in/social",
    postJson({ provider: "google", callbackURL: "/", errorCallbackURL: "/?auth_error=1" }),
  );
  const body = await res.json();
  if (typeof body?.url !== "string") throw new Error("Sign-in failed. Please try again.");
  return body.url;
}

export async function signOut(): Promise<void> {
  await request("/v1/auth/sign-out", postJson({}));
}

export async function fetchWorkspaces(signal?: AbortSignal): Promise<Workspace[]> {
  return (await request("/v1/workspaces", { signal }, "Could not load workspaces")).json();
}

export async function createWorkspace(name: string): Promise<Workspace> {
  return (await request("/v1/workspaces", postJson({ name }))).json();
}

export async function fetchSources(workspaceId: string, signal?: AbortSignal): Promise<SourceProgress[]> {
  const path = `/v1/workspaces/${encodeURIComponent(workspaceId)}/sources`;
  return (await request(path, { signal }, "Could not load sources")).json();
}

/** 201 (new) and 200 (already present) both resolve with the source. */
export async function addSource(workspaceId: string, ref: string): Promise<SourceProgress> {
  const path = `/v1/workspaces/${encodeURIComponent(workspaceId)}/sources`;
  return (await request(path, postJson({ ref }))).json();
}

export async function removeSource(workspaceId: string, sourceId: string): Promise<void> {
  const path = `/v1/workspaces/${encodeURIComponent(workspaceId)}/sources/${encodeURIComponent(sourceId)}`;
  await request(path, { method: "DELETE" });
}

/** POSTs the conversation and yields the gateway's SSE events as they arrive. */
export async function* streamAnswer(
  workspaceId: string,
  messages: { role: "user" | "assistant"; content: string }[],
  signal?: AbortSignal,
): AsyncGenerator<AnswerEvent> {
  const res = await fetch(`/v1/workspaces/${encodeURIComponent(workspaceId)}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify({ messages }),
    signal,
  });
  if (res.status === 401) throw new UnauthorizedError();
  if (!res.ok || !res.body) {
    yield { type: "error", message: await errorMessage(res) };
    return;
  }
  for await (const { event, data } of parseSseStream(res.body)) {
    let payload: any;
    try {
      payload = JSON.parse(data);
    } catch {
      continue;
    }
    if (event === "token") yield { type: "token", text: String(payload.text ?? "") };
    else if (event === "citation") yield { type: "citation", citation: payload };
    else if (event === "done") {
      yield { type: "done", dropped_citations: payload.dropped_citations ?? 0, retrieved: payload.retrieved ?? 0 };
    } else if (event === "error") yield { type: "error", message: String(payload.message ?? "Unknown error") };
  }
}
