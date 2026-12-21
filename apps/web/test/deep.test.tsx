import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { streamAnswer } from "../src/lib/api";

vi.mock("../src/lib/navigate", () => ({ navigate: vi.fn(), openBlankTab: vi.fn() }));

const enc = new TextEncoder();
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const HINT = "Deep mode searches several times. Uses 3 questions.";
const HINT_OWN_KEY = "Deep mode searches several times.";

function usage(byok: unknown = null) {
  return { day: "2026-12-18", used: 2, limit: 20, resets_at: "2026-12-19T00:00:00.000Z", byok, deep_cost: 3 };
}

/** One controllable SSE response per POST to a messages route. */
let streams: { path: string; body: any; push: (s: string) => void; close: () => void }[];
let usageBody: unknown;

beforeEach(() => {
  streams = [];
  usageBody = usage();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (method === "GET" && path === "/v1/me") return json(200, { id: "u1", email: "a@b.c", name: "Ann" });
      if (method === "GET" && path === "/v1/workspaces") {
        return json(200, [
          { id: "w1", name: "Main", videos_indexed: 3 },
          { id: "w2", name: "Other", videos_indexed: 1 },
        ]);
      }
      if (method === "GET" && /^\/v1\/workspaces\/\w+\/sources$/.test(path)) return json(200, []);
      if (method === "GET" && path === "/v1/me/usage") return json(200, usageBody);
      if (method === "POST" && path.endsWith("/messages")) {
        let ctl!: ReadableStreamDefaultController<Uint8Array>;
        const body = new ReadableStream<Uint8Array>({ start: (c) => void (ctl = c) });
        streams.push({
          path,
          body: JSON.parse(init!.body as string),
          push: (s) => ctl.enqueue(enc.encode(s)),
          close: () => ctl.close(),
        });
        return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      throw new Error(`unexpected request ${method} ${path}`);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const step = (tool: string, input: string) => `event: step\ndata: ${JSON.stringify({ tool, input })}\n\n`;
const tok = (text: string) => `event: token\ndata: ${JSON.stringify({ text })}\n\n`;

async function ask(question: string) {
  // The question box and Send stay disabled until the workspace list loads.
  await screen.findByLabelText("Workspace");
  fireEvent.change(screen.getByLabelText("Question"), { target: { value: question } });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(streams.length).toBeGreaterThan(0));
}

describe("streamAnswer deep option", () => {
  async function bodyFor(opts?: { deep: boolean }) {
    const f = vi.fn(async () => new Response(new ReadableStream({ start: (c) => c.close() }), { status: 200 }));
    vi.stubGlobal("fetch", f);
    for await (const ev of streamAnswer("w1", [{ role: "user", content: "hi" }], undefined, opts)) void ev;
    return JSON.parse((f.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
  }

  it("sends deep: true only when on", async () => {
    expect(await bodyFor({ deep: true })).toEqual({ messages: [{ role: "user", content: "hi" }], deep: true });
    expect(await bodyFor({ deep: false })).toEqual({ messages: [{ role: "user", content: "hi" }] });
    expect(await bodyFor()).toEqual({ messages: [{ role: "user", content: "hi" }] });
  });

  it("parses step events", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(new ReadableStream({ start: (c) => (c.enqueue(enc.encode(step("search", "q") + step("list_videos", ""))), c.close()) }), {
            status: 200,
          }),
      ),
    );
    const out = [];
    for await (const ev of streamAnswer("w1", [{ role: "user", content: "hi" }], undefined, { deep: true })) out.push(ev);
    expect(out).toEqual([
      { type: "step", tool: "search", input: "q" },
      { type: "step", tool: "list_videos", input: "" },
    ]);
  });
});

describe("streamAnswer notice", () => {
  it("parses notice events, unknown codes unchanged", async () => {
    const sse =
      `event: notice\ndata: ${JSON.stringify({ code: "reduced", message: "Shorter now" })}\n\n` +
      `event: notice\ndata: ${JSON.stringify({ code: "future_code", message: "New" })}\n\n` +
      tok("x");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new ReadableStream({ start: (c) => (c.enqueue(enc.encode(sse)), c.close()) }), { status: 200 })),
    );
    const out = [];
    for await (const ev of streamAnswer("w1", [{ role: "user", content: "hi" }])) out.push(ev);
    expect(out).toEqual([
      { type: "notice", code: "reduced", message: "Shorter now" },
      { type: "notice", code: "future_code", message: "New" },
      { type: "token", text: "x" },
    ]);
  });
});

describe("notice note", () => {
  const MESSAGE = "Deep answers are shorter right now. Add your own API key in Settings for fuller answers.";

  it("shows the message above the answer text and keeps it once tokens arrive", async () => {
    render(<App />);
    await ask("compare");
    const s = streams[0]!;
    s.push(`event: notice\ndata: ${JSON.stringify({ code: "reduced", message: MESSAGE })}\n\n`);
    s.push(tok("Answer"));
    const note = await screen.findByText(MESSAGE);
    const answer = await screen.findByText("Answer");
    expect(note.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(note.className).toContain("amber");
    s.close();
  });

  it("shows no note when the stream has none", async () => {
    render(<App />);
    await ask("hello");
    streams[0]!.push(tok("Answer"));
    await screen.findByText("Answer");
    expect(screen.queryByText(/Add your own API key/)).not.toBeInTheDocument();
    streams[0]!.close();
  });
});

describe("Deep toggle", () => {
  it("is off by default: no hint, aria-pressed false, question sent without deep", async () => {
    render(<App />);
    const toggle = await screen.findByRole("button", { name: "Deep" });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByText(HINT)).not.toBeInTheDocument();
    await ask("hello");
    expect(streams[0]!.body).toEqual({ messages: [{ role: "user", content: "hello" }] });
  });

  it("when on sends deep: true, shows the hint, and stays on after sending", async () => {
    render(<App />);
    const toggle = await screen.findByRole("button", { name: "Deep" });
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText(HINT)).toBeInTheDocument();
    await ask("compare");
    expect(streams[0]!.body).toEqual({ messages: [{ role: "user", content: "compare" }], deep: true });
    streams[0]!.push(tok("ok"));
    streams[0]!.close();
    await screen.findByText("ok");
    expect(screen.getByRole("button", { name: "Deep" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "Deep" }));
    expect(screen.getByRole("button", { name: "Deep" })).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByText(HINT)).not.toBeInTheDocument();
  });

  it("drops 'Uses 3 questions.' from the hint when using an own key", async () => {
    usageBody = usage({ provider: "groq", model: "groq/x", key_hint: "abcd" });
    render(<App />);
    await screen.findByText("Using your Groq key");
    fireEvent.click(screen.getByRole("button", { name: "Deep" }));
    expect(screen.getByText(HINT_OWN_KEY)).toBeInTheDocument();
    expect(screen.queryByText(HINT)).not.toBeInTheDocument();
  });

  it("resets to off when the workspace changes", async () => {
    render(<App />);
    // The Deep button renders before the workspace list loads; wait for the selector.
    const workspace = await screen.findByLabelText("Workspace");
    fireEvent.click(screen.getByRole("button", { name: "Deep" }));
    fireEvent.change(workspace, { target: { value: "w2" } });
    expect(screen.getByRole("button", { name: "Deep" })).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByText(HINT)).not.toBeInTheDocument();
  });
});

describe("step lines", () => {
  it("shows one line per step before the first token and hides them once tokens arrive", async () => {
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Deep" }));
    await ask("compare");
    const s = streams[0]!;
    s.push(step("search", "inflation 2021"));
    s.push(step("list_videos", ""));
    s.push(step("read_video", "abc"));
    expect(await screen.findByText("Searching: inflation 2021")).toBeInTheDocument();
    expect(screen.getByText("Listing videos")).toBeInTheDocument();
    expect(screen.getByText("Reading a video")).toBeInTheDocument();
    s.push(tok("Answer"));
    await screen.findByText("Answer");
    expect(screen.queryByText("Searching: inflation 2021")).not.toBeInTheDocument();
    expect(screen.queryByText("Listing videos")).not.toBeInTheDocument();
    expect(screen.queryByText("Reading a video")).not.toBeInTheDocument();
    s.close();
  });
});
