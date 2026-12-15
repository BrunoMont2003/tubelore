import { describe, expect, it } from "vitest";
import { parseSse } from "../src/brain/sse.js";

const enc = new TextEncoder();

async function* chunks(parts: string[]): AsyncGenerator<Uint8Array> {
  for (const p of parts) yield enc.encode(p);
}

async function collect(parts: string[]) {
  const out = [];
  for await (const e of parseSse(chunks(parts))) out.push(e);
  return out;
}

describe("parseSse", () => {
  it("parses whole events", async () => {
    expect(await collect(['event: token\ndata: {"text":"a"}\n\nevent: done\ndata: {}\n\n'])).toEqual([
      { event: "token", data: '{"text":"a"}' },
      { event: "done", data: "{}" },
    ]);
  });

  it("reassembles events split across network chunks, even mid-line", async () => {
    expect(await collect(["eve", 'nt: token\nda', 'ta: {"text":"hi"}\n', "\n"])).toEqual([
      { event: "token", data: '{"text":"hi"}' },
    ]);
  });

  it("does not corrupt multibyte characters split across chunks", async () => {
    const bytes = enc.encode('event: token\ndata: {"text":"é"}\n\n');
    const cut = bytes.indexOf(0xc3) + 1;
    const out = [];
    async function* gen() {
      yield bytes.slice(0, cut);
      yield bytes.slice(cut);
    }
    for await (const e of parseSse(gen())) out.push(e);
    expect(out).toEqual([{ event: "token", data: '{"text":"é"}' }]);
  });

  it("joins multi-line data with newlines", async () => {
    expect(await collect(["event: token\ndata: line1\ndata: line2\n\n"])).toEqual([
      { event: "token", data: "line1\nline2" },
    ]);
  });

  it("handles CRLF line endings and comments", async () => {
    expect(await collect([": ping\r\n\r\nevent: done\r\ndata: {}\r\n\r\n"])).toEqual([
      { event: "done", data: "{}" },
    ]);
  });

  it("defaults the event name to message", async () => {
    expect(await collect(["data: x\n\n"])).toEqual([{ event: "message", data: "x" }]);
  });

  it("drops an incomplete trailing event", async () => {
    expect(await collect(["event: token\ndata: {}"])).toEqual([]);
  });
});
