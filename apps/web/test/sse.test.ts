import { describe, expect, it } from "vitest";
import { parseSseStream } from "../src/lib/sse";

const enc = new TextEncoder();

function streamOf(parts: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(c) {
      for (const p of parts) c.enqueue(enc.encode(p));
      c.close();
    },
  });
}

async function collect(parts: string[]) {
  const out = [];
  for await (const e of parseSseStream(streamOf(parts))) out.push(e);
  return out;
}

describe("parseSseStream", () => {
  it("handles events split across chunks and multi-line data", async () => {
    expect(await collect(["event: tok", 'en\ndata: {"text":', '"a"}\n\n', "event: x\ndata: 1\ndata: 2\n\n"])).toEqual([
      { event: "token", data: '{"text":"a"}' },
      { event: "x", data: "1\n2" },
    ]);
  });
});
