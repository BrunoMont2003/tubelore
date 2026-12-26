import { parseSseStream } from "./sse";
import type { AnswerEvent, ProviderModels, SavedApiKey, SourceProgress, TelegramLink, TelegramStatus, Usage, User, VideoFilter, VideoPage, Workspace } from "./types";

/** The session is missing or expired; the UI goes back to the sign-in screen. */
export class UnauthorizedError extends Error {
  constructor() {
    super("Sign in required");
    this.name = "UnauthorizedError";
  }
}

/** The daily free-question limit is used up (HTTP 429). */
export class QuotaExceededError extends Error {
  constructor(
    message: string,
    readonly limit: number,
    readonly used: number,
    readonly resets_at: string,
  ) {
    super(message);
    this.name = "QuotaExceededError";
  }
}

/** The server has no encryption key configured, so own API keys are off (HTTP 503 byok_unavailable). */
export class ByokUnavailableError extends Error {
  constructor(message = "Own API keys are not enabled on this server") {
    super(message);
    this.name = "ByokUnavailableError";
  }
}

/** The server has no Telegram bot configured (HTTP 503 telegram_unavailable). */
export class TelegramUnavailableError extends Error {
  constructor(message = "Telegram is not enabled on this server") {
    super(message);
    this.name = "TelegramUnavailableError";
  }
}

async function readBody(res: Response): Promise<any> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

function messageOf(res: Response, body: any): string {
  return typeof body?.message === "string" ? body.message : `Request failed (HTTP ${res.status})`;
}

/** Maps a failed response to its typed error: quota, BYOK unavailable, or a plain Error with the gateway message. */
async function failure(res: Response, fallback?: string): Promise<Error> {
  const body = await readBody(res);
  if (res.status === 429 && body?.error === "quota_exceeded") {
    return new QuotaExceededError(messageOf(res, body), Number(body.limit), Number(body.used), String(body.resets_at));
  }
  if (res.status === 503 && body?.error === "byok_unavailable") return new ByokUnavailableError(messageOf(res, body));
  if (res.status === 503 && body?.error === "telegram_unavailable") {
    return new TelegramUnavailableError(messageOf(res, body));
  }
  return new Error(fallback ? `${fallback} (HTTP ${res.status})` : messageOf(res, body));
}

/** Fetches and throws UnauthorizedError on 401, or an Error with the gateway message on any other failure. */
async function request(path: string, init?: RequestInit, fallback?: string): Promise<Response> {
  const res = await fetch(path, init);
  if (res.status === 401) throw new UnauthorizedError();
  if (!res.ok) throw await failure(res, fallback);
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

export async function renameWorkspace(workspaceId: string, name: string): Promise<Workspace> {
  return (await request(`/v1/workspaces/${encodeURIComponent(workspaceId)}`, postJson({ name }, "PATCH"))).json();
}

export async function deleteWorkspace(workspaceId: string): Promise<void> {
  await request(`/v1/workspaces/${encodeURIComponent(workspaceId)}`, { method: "DELETE" });
}

export async function fetchSources(workspaceId: string, signal?: AbortSignal): Promise<SourceProgress[]> {
  const path = `/v1/workspaces/${encodeURIComponent(workspaceId)}/sources`;
  return (await request(path, { signal }, "Could not load sources")).json();
}

export interface VideoQuery {
  source?: string;
  state?: VideoFilter;
  q?: string;
  limit?: number;
  offset?: number;
}

/** One page of the workspace's videos; only the filters that are set reach the query string. */
export async function fetchVideos(workspaceId: string, query: VideoQuery = {}, signal?: AbortSignal): Promise<VideoPage> {
  const params = new URLSearchParams();
  if (query.source) params.set("source", query.source);
  if (query.state) params.set("state", query.state);
  if (query.q) params.set("q", query.q);
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  if (query.offset !== undefined) params.set("offset", String(query.offset));
  const qs = params.toString();
  const path = `/v1/workspaces/${encodeURIComponent(workspaceId)}/videos${qs ? `?${qs}` : ""}`;
  return (await request(path, { signal }, "Could not load videos")).json();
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

const sourcePath = (workspaceId: string, sourceId: string) =>
  `/v1/workspaces/${encodeURIComponent(workspaceId)}/sources/${encodeURIComponent(sourceId)}`;
const videoPath = (workspaceId: string, videoId: string) =>
  `/v1/workspaces/${encodeURIComponent(workspaceId)}/videos/${encodeURIComponent(videoId)}`;

/** Pauses or resumes the source's automatic sync. */
export async function setSourceSync(workspaceId: string, sourceId: string, enabled: boolean): Promise<SourceProgress> {
  return (await request(sourcePath(workspaceId, sourceId), postJson({ sync_enabled: enabled }, "PATCH"))).json();
}

/** Resolves with `queued: false` when a sync of the source was already queued or running. */
export async function syncSourceNow(workspaceId: string, sourceId: string): Promise<{ queued: boolean }> {
  return (await request(`${sourcePath(workspaceId, sourceId)}/sync`, { method: "POST" })).json();
}

/** Moves the source to another workspace; a 409 carries the gateway's "already has this source" message. */
export async function moveSource(workspaceId: string, sourceId: string, targetWorkspaceId: string): Promise<SourceProgress> {
  return (await request(`${sourcePath(workspaceId, sourceId)}/move`, postJson({ workspace_id: targetWorkspaceId }))).json();
}

export async function retryVideo(workspaceId: string, videoId: string): Promise<void> {
  await request(`${videoPath(workspaceId, videoId)}/retry`, { method: "POST" });
}

export async function setVideoExcluded(workspaceId: string, videoId: string, excluded: boolean): Promise<void> {
  await request(videoPath(workspaceId, videoId), postJson({ excluded }, "PATCH"));
}

export async function fetchUsage(signal?: AbortSignal): Promise<Usage> {
  return (await request("/v1/me/usage", { signal }, "Could not load usage")).json();
}

export async function fetchModels(signal?: AbortSignal): Promise<ProviderModels[]> {
  const body = await (await request("/v1/models", { signal }, "Could not load models")).json();
  return body.providers;
}

/** Resolves null when nothing is saved; carries only the key hint, never the key itself. */
export async function getApiKey(signal?: AbortSignal): Promise<SavedApiKey | null> {
  return (await request("/v1/me/api-key", { signal })).json();
}

export async function saveApiKey(saved: { provider: string; model: string; api_key: string }): Promise<SavedApiKey> {
  return (await request("/v1/me/api-key", postJson(saved, "PUT"))).json();
}

export async function deleteApiKey(): Promise<void> {
  await request("/v1/me/api-key", { method: "DELETE" });
}

export async function getTelegram(signal?: AbortSignal): Promise<TelegramStatus> {
  return (await request("/v1/me/telegram", { signal })).json();
}

/** Creates a one-time deep link (valid 10 minutes) that links the Telegram account that opens it. */
export async function linkTelegram(): Promise<TelegramLink> {
  return (await request("/v1/me/telegram/link", { method: "POST" })).json();
}

export async function unlinkTelegram(): Promise<void> {
  await request("/v1/me/telegram", { method: "DELETE" });
}

/** POSTs the conversation and yields the gateway's SSE events as they arrive. */
export async function* streamAnswer(
  workspaceId: string,
  messages: { role: "user" | "assistant"; content: string }[],
  signal?: AbortSignal,
  options: { deep?: boolean } = {},
): AsyncGenerator<AnswerEvent> {
  const res = await fetch(`/v1/workspaces/${encodeURIComponent(workspaceId)}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify(options.deep ? { messages, deep: true } : { messages }),
    signal,
  });
  if (res.status === 401) throw new UnauthorizedError();
  if (!res.ok || !res.body) {
    const err = await failure(res);
    if (err instanceof QuotaExceededError) throw err;
    yield { type: "error", message: err.message };
    return;
  }
  for await (const { event, data } of parseSseStream(res.body)) {
    let payload: any;
    try {
      payload = JSON.parse(data);
    } catch {
      continue;
    }
    if (event === "step") yield { type: "step", tool: String(payload.tool ?? ""), input: String(payload.input ?? "") };
    else if (event === "notice") yield { type: "notice", code: String(payload.code ?? ""), message: String(payload.message ?? "") };
    else if (event === "token") yield { type: "token", text: String(payload.text ?? "") };
    else if (event === "citation") yield { type: "citation", citation: payload };
    else if (event === "done") {
      yield { type: "done", dropped_citations: payload.dropped_citations ?? 0, retrieved: payload.retrieved ?? 0 };
    } else if (event === "error") yield { type: "error", message: String(payload.message ?? "Unknown error") };
  }
}
