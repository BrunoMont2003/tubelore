import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../../src/App";

vi.mock("../../src/lib/navigate", () => ({ navigate: vi.fn(), openBlankTab: vi.fn() }));

const enc = new TextEncoder();
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function source(over: Record<string, unknown> = {}) {
  return {
    id: "s1", kind: "channel", youtube_ref: "@chan", title: "Chan", last_synced_at: "2026-12-13T16:00:00.000Z",
    videos_total: 3, videos_indexed: 3, videos_pending: 0, videos_failed: 0, videos_no_captions: 0,
    skipped_videos: 0, videos_waiting_budget: 0, next_sync_at: null, ...over,
  };
}

const ANSWER =
  `event: token\ndata: ${JSON.stringify({ text: "Tsars were divine [1] and orthodox [2]." })}\n\n` +
  `event: citation\ndata: ${JSON.stringify({ n: 1, video_youtube_id: "a", title: "Romanov", quote: "q one", start_s: 724, url: "https://y.test/a" })}\n\n` +
  `event: citation\ndata: ${JSON.stringify({ n: 2, video_youtube_id: "b", title: "Church", quote: "q two", start_s: 451, url: "https://y.test/b" })}\n\n` +
  `event: done\ndata: ${JSON.stringify({ dropped_citations: 0, retrieved: 2 })}\n\n`;

let sources: unknown[];

function mockMatchMedia(matches: boolean) {
  vi.stubGlobal("matchMedia", (q: string) => ({
    matches, media: q, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {}, onchange: null, dispatchEvent: () => false,
  }));
}

beforeEach(() => {
  sources = [source()];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (path === "/v1/me") return json(200, { id: "u1", email: "a@b.c", name: "Ann Lee" });
      if (path === "/v1/workspaces")
        return json(200, [{ id: "w1", name: "Main", videos_indexed: 3 }, { id: "w2", name: "Other", videos_indexed: 1 }]);
      if (/\/sources$/.test(path)) return json(200, sources);
      if (path === "/v1/me/usage")
        return json(200, { day: "d", used: 6, limit: 20, resets_at: "x", byok: null, deep_cost: 3 });
      if (method === "POST" && path.endsWith("/messages"))
        return new Response(new ReadableStream({ start: (c) => (c.enqueue(enc.encode(ANSWER)), c.close()) }), { status: 200 });
      throw new Error(`unexpected request ${method} ${path}`);
    }),
  );
  window.history.replaceState(null, "", "/");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function ask() {
  await waitFor(() => expect(screen.getByLabelText("Question")).toBeEnabled());
  fireEvent.change(screen.getByLabelText("Question"), { target: { value: "who?" } });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  await screen.findByText(/Tsars were divine/);
}

describe("desktop shell", () => {
  it("renders the rail with workspaces, counts, usage meter and account actions", async () => {
    render(<App />);
    const main = await screen.findByRole("button", { name: /^Main/ });
    expect(main).toHaveAttribute("aria-current", "true");
    expect(main).toHaveTextContent("3");
    expect(screen.getByRole("button", { name: /^Other/ })).not.toHaveAttribute("aria-current");
    const bar = await screen.findByRole("progressbar", { name: "Free questions left" });
    expect(bar).toHaveAttribute("aria-valuenow", "14");
    expect(bar).toHaveAttribute("aria-valuemax", "20");
    expect(screen.getByText("14 of 20 free questions left today")).toBeInTheDocument();
    expect(screen.getByText("Ann Lee")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Use your own API key" }));
    expect(await screen.findByRole("dialog", { name: "Settings" })).toBeInTheDocument();
  });

  it("shows the title, counts and a sources chip that toggles the panel", async () => {
    sources = [source(), source({ id: "s2", title: "Two", videos_pending: 4, videos_indexed: 0 })];
    render(<App />);
    expect(await screen.findByRole("heading", { level: 1, name: "Main" })).toBeInTheDocument();
    expect(await screen.findByText("3 videos indexed from 2 sources")).toBeInTheDocument();
    const chip = await screen.findByRole("button", { name: "Sources · 1 still indexing" });
    expect(chip).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(chip);
    expect(chip).toHaveAttribute("aria-expanded", "true");
    const panel = screen.getByRole("region", { name: "Sources" });
    expect(within(panel).getByText("Two")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add source" })).toBeInTheDocument();
    fireEvent.click(chip);
    expect(screen.queryByRole("region", { name: "Sources" })).not.toBeInTheDocument();
  });

  it("switches workspace from the rail and resets the thread", async () => {
    render(<App />);
    await ask();
    fireEvent.click(screen.getByRole("button", { name: /^Other/ }));
    expect(screen.getByRole("button", { name: /^Other/ })).toHaveAttribute("aria-current", "true");
    expect(screen.queryByText(/Tsars were divine/)).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "Other" })).toBeInTheDocument();
  });

  it("lists the latest answer's citations in the Evidence column and highlights on hover/focus", async () => {
    render(<App />);
    await screen.findByText("Citations from the latest answer appear here.");
    await ask();
    const evidence = screen.getByRole("complementary", { name: "Evidence" });
    const cards = within(evidence).getAllByRole("listitem");
    expect(cards).toHaveLength(2);
    expect(within(cards[0]!).getByRole("link", { name: /Watch from 12:04/ })).toHaveAttribute("href", "https://y.test/a");
    const marker = screen.getByRole("link", { name: "Reference 2" });
    fireEvent.mouseEnter(marker);
    expect(cards[1]).toHaveAttribute("data-active", "true");
    expect(cards[0]).not.toHaveAttribute("data-active");
    fireEvent.mouseLeave(marker);
    expect(cards[1]).not.toHaveAttribute("data-active");
    fireEvent.focus(screen.getByRole("link", { name: "Reference 1" }));
    expect(cards[0]).toHaveAttribute("data-active", "true");
  });

  it("shows onboarding at step 2 for a workspace without sources", async () => {
    sources = [];
    render(<App />);
    const heading = await screen.findByRole("heading", { name: "Let's fill Main" });
    expect(heading).toBeInTheDocument();
    expect(screen.getByLabelText("Channel, playlist or video")).toBeInTheDocument();
  });
});

describe("mobile layout", () => {
  beforeEach(() => mockMatchMedia(false));

  it("has a top bar with title and usage line, no rail or evidence column", async () => {
    render(<App />);
    expect(await screen.findByRole("heading", { level: 1, name: "Main" })).toBeInTheDocument();
    expect(await screen.findByText("14 of 20 free questions left today")).toBeInTheDocument();
    expect(screen.queryByRole("complementary", { name: "Evidence" })).not.toBeInTheDocument();
    expect(screen.queryByRole("progressbar", { name: "Free questions left" })).not.toBeInTheDocument();
  });

  it("opens and closes the sheet with workspaces, sources and add source", async () => {
    render(<App />);
    const menu = await screen.findByRole("button", { name: "Open workspaces and sources" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    fireEvent.click(menu);
    const dialog = await screen.findByRole("dialog", { name: "Workspaces and sources" });
    expect(within(dialog).getByRole("button", { name: /^Other/ })).toBeInTheDocument();
    expect(await within(dialog).findByText("Chan")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Add source" })).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    fireEvent.click(menu);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("selecting a workspace in the sheet switches and closes it", async () => {
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Open workspaces and sources" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /^Other/ }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "Other" })).toBeInTheDocument();
  });

  it("puts citations in a row under the answer", async () => {
    render(<App />);
    await ask();
    const row = screen.getByRole("list", { name: "Evidence" });
    const items = within(row).getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent("12:04");
    await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeInTheDocument());
  });
});
