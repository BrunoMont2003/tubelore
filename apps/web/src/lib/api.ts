import { parseSseStream } from "./sse";
import type { AnswerEvent, SourceProgress, Workspace } from "./types";

export async function fetchWorkspaces(signal?: AbortSignal): Promise<Workspace[]> {
  const res = await fetch("/v1/workspaces", { signal });
  if (!res.ok) throw new Error(`Could not load workspaces (HTTP ${res.status})`);
  return res.json();
}

export async function fetchSources(workspaceId: string, signal?: AbortSignal): Promise<SourceProgress[]> {
  const res = await fetch(`/v1/workspaces/${encodeURIComponent(workspaceId)}/sources`, { signal });
  if (!res.ok) throw new Error(`Could not load sources (HTTP ${res.status})`);
  return res.json();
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
