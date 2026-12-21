import { parseMessagesBody } from "../messages.js";
import type { AnswerEvent, ChannelAdapter } from "./types.js";

function frame(event: string, payload: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
}

export function serializeEvent(e: AnswerEvent): string {
  switch (e.type) {
    case "token":
      return frame("token", { text: e.text });
    case "step":
      return frame("step", { tool: e.tool, input: e.input });
    case "citation":
      return frame("citation", e.citation);
    case "notice":
      return frame("notice", { code: e.code, message: e.message });
    case "done":
      return frame("done", { dropped_citations: e.dropped_citations, retrieved: e.retrieved, usage: e.usage });
    case "error":
      return frame("error", { message: e.message });
  }
}

/** Web channel: HTTP JSON body in, Server-Sent Events out. */
export const webAdapter: ChannelAdapter = {
  async parseInbound(event) {
    const parsed = parseMessagesBody(event);
    return parsed.ok ? { messages: parsed.messages } : null;
  },
  async deliver(target, answer) {
    for await (const e of answer) await target.write(serializeEvent(e));
  },
};
