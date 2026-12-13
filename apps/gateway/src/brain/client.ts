import type { AnswerEvent, ChatMessage, Citation } from "../adapters/types.js";
import { parseSse } from "./sse.js";

export interface BrainRequest {
  workspace_id: string;
  messages: ChatMessage[];
  model?: string;
}

export interface BrainClient {
  /** Resolves once the brain accepted the request; rejects with BrainUnavailableError otherwise. */
  answer(request: BrainRequest, signal?: AbortSignal): Promise<AsyncIterable<AnswerEvent>>;
}

export class BrainUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BrainUnavailableError";
  }
}

export interface BrainClientOptions {
  baseUrl: string;
  token: string;
  fetch?: typeof fetch;
}

function toAnswerEvent(event: string, raw: string): AnswerEvent | null {
  let payload: any;
  try {
    payload = JSON.parse(raw);
  } catch {
    return null;
  }
  switch (event) {
    case "token":
      return { type: "token", text: String(payload.text ?? "") };
    case "citation":
      return { type: "citation", citation: payload as Citation };
    case "done":
      return {
        type: "done",
        dropped_citations: Number(payload.dropped_citations ?? 0),
        retrieved: Number(payload.retrieved ?? 0),
        usage: payload.usage ?? {},
      };
    case "error":
      return { type: "error", message: String(payload.message ?? "Unknown brain error") };
    default:
      return null;
  }
}

async function* bodyChunks(body: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

async function* events(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<AnswerEvent> {
  try {
    for await (const e of parseSse(bodyChunks(body))) {
      const mapped = toAnswerEvent(e.event, e.data);
      if (mapped) yield mapped;
    }
  } catch {
    if (signal?.aborted) return;
    yield { type: "error", message: "Brain stream interrupted" };
  }
}

export function createBrainClient(options: BrainClientOptions): BrainClient {
  const doFetch = options.fetch ?? fetch;
  const url = `${options.baseUrl.replace(/\/+$/, "")}/v1/answer`;
  return {
    async answer(request, signal) {
      let res: Response;
      try {
        res = await doFetch(url, {
          method: "POST",
          headers: {
            authorization: `Bearer ${options.token}`,
            "content-type": "application/json",
            accept: "text/event-stream",
          },
          body: JSON.stringify(request),
          signal,
        });
      } catch {
        throw new BrainUnavailableError("Brain request failed");
      }
      if (res.status !== 200 || !res.body) {
        await res.body?.cancel().catch(() => {});
        throw new BrainUnavailableError(`Brain responded with status ${res.status}`);
      }
      return events(res.body, signal);
    },
  };
}
