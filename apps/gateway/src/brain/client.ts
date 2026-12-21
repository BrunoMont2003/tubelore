import type { AnswerEvent, ChatMessage, Citation } from "../adapters/types.js";
import { parseSse } from "./sse.js";

export interface BrainRequest {
  workspace_id: string;
  messages: ChatMessage[];
  model?: string;
  /** The user's own provider key (BYOK); set together with `model`. */
  api_key?: string;
  /** Multi-step tool-calling answer; omitted for a standard question. */
  mode?: "deep";
}

export type CheckKeyError = "invalid_key" | "invalid_model" | "provider_error";
export type CheckKeyResult = { ok: true } | { ok: false; error: CheckKeyError; message: string };

export interface BrainClient {
  /** Resolves once the brain accepted the request; rejects with BrainUnavailableError otherwise. */
  answer(request: BrainRequest, signal?: AbortSignal): Promise<AsyncIterable<AnswerEvent>>;
  /** Asks the brain to try the key with one minimal completion; rejects with BrainUnavailableError when it cannot say. */
  checkKey(input: { model: string; api_key: string }): Promise<CheckKeyResult>;
}

const CHECK_KEY_ERRORS: readonly string[] = ["invalid_key", "invalid_model", "provider_error"];
const CHECK_KEY_TIMEOUT_MS = 30_000;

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
    case "step":
      return { type: "step", tool: String(payload.tool ?? ""), input: String(payload.input ?? "") };
    case "citation":
      return { type: "citation", citation: payload as Citation };
    case "notice":
      return { type: "notice", code: String(payload.code ?? ""), message: String(payload.message ?? "") };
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
  const base = options.baseUrl.replace(/\/+$/, "");
  const url = `${base}/v1/answer`;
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
    async checkKey(input) {
      let res: Response;
      try {
        res = await doFetch(`${base}/v1/check-key`, {
          method: "POST",
          headers: { authorization: `Bearer ${options.token}`, "content-type": "application/json" },
          body: JSON.stringify(input),
          signal: AbortSignal.timeout(CHECK_KEY_TIMEOUT_MS),
        });
      } catch {
        throw new BrainUnavailableError("Brain request failed");
      }
      let payload: any = null;
      try {
        payload = await res.json();
      } catch {
        // handled below as an unusable response
      }
      if (res.status === 200 && payload?.ok === true) return { ok: true };
      if (res.status === 400 && CHECK_KEY_ERRORS.includes(payload?.error)) {
        return { ok: false, error: payload.error, message: String(payload.message ?? "") };
      }
      throw new BrainUnavailableError(`Brain responded with status ${res.status}`);
    },
  };
}
