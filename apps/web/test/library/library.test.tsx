import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../../src/App";

vi.mock("../../src/lib/navigate", () => ({ navigate: vi.fn(), openBlankTab: vi.fn() }));

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function source(over: Record<string, unknown> = {}) {
  return {
    id: "s1", kind: "channel", youtube_ref: "@chan", title: "Chan", last_synced_at: "2026-12-13T16:00:00.000Z",
    videos_total: 4, videos_indexed: 3, videos_pending: 0, videos_failed: 0, videos_no_captions: 1,
    skipped_videos: 0, videos_waiting_budget: 0, next_sync_at: null, ...over,
  };
}

function video(n: number, over: Record<string, unknown> = {}) {
  return {
    id: `v${n}`, youtube_id: `yt${n}`, title: `Video ${n}`, published_at: "2026-01-12T10:00:00.000Z",
    duration_s: 1930, state: "indexed", source_ids: ["s1"], url: `https://www.youtube.com/watch?v=yt${n}`, ...over,
  };
}

const COUNTS = { all: 4, indexed: 3, pending: 0, no_captions: 1, failed: 0 };

let sources: unknown[];
let videoCalls: URL[];
let videoReply: (url: URL) => Response | Promise<Response>;

function mockMatchMedia(matches: boolean) {
  vi.stubGlobal("matchMedia", (q: string) => ({
    matches, media: q, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {}, onchange: null, dispatchEvent: () => false,
  }));
}

beforeEach(() => {
  sources = [source(), source({ id: "s2", title: null, youtube_ref: "@second", videos_total: 10, videos_indexed: 2, videos_pending: 8, videos_no_captions: 0, last_synced_at: null })];
  videoCalls = [];
  videoReply = () =>
    json(200, {
      videos: [
        video(1),
        video(2, { published_at: null, duration_s: null, title: "No meta", state: "no_captions" }),
        video(3, { duration_s: 3725, state: "pending" }),
      ],
      total: 3,
      counts: COUNTS,
    });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (path === "/v1/me") return json(200, { id: "u1", email: "a@b.c", name: "Ann Lee" });
      if (path === "/v1/workspaces")
        return json(200, [{ id: "w1", name: "Main", videos_indexed: 3 }, { id: "w2", name: "Other", videos_indexed: 1 }]);
      if (/\/sources$/.test(path)) return json(200, sources);
      if (path === "/v1/me/usage") return json(200, { day: "d", used: 6, limit: 20, resets_at: "x", byok: null, deep_cost: 3 });
      if (path.includes("/videos")) {
        const url = new URL(path, "http://x");
        videoCalls.push(url);
        return videoReply(url);
      }
      throw new Error(`unexpected request ${method} ${path}`);
    }),
  );
  window.history.replaceState(null, "", "/");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function openLibrary() {
  fireEvent.click(await screen.findByRole("button", { name: "Browse library" }));
  return screen.findByRole("region", { name: "Library" });
}

describe("rail channels", () => {
  it("lists each source with avatar color by order, indexed/total, status and progress", async () => {
    render(<App />);
    const nav = await screen.findByRole("navigation", { name: "Workspaces" });
    const first = await within(nav).findByRole("button", { name: /^Chan/ });
    expect(first).toHaveTextContent("3/4");
    expect(first).toHaveTextContent("Up to date");
    const avatar = within(first).getByText("C");
    expect(avatar).toHaveClass("bg-channel-1");
    const second = within(nav).getByRole("button", { name: /^@second/ });
    expect(second).toHaveTextContent("2/10");
    expect(second).toHaveTextContent("Waiting");
    expect(within(second).getByText("S")).toHaveClass("bg-channel-2");
    expect(within(first).getByRole("progressbar")).toHaveAttribute("aria-valuenow", "100");
  });

  it("opens the library filtered to the clicked channel", async () => {
    render(<App />);
    const nav = await screen.findByRole("navigation", { name: "Workspaces" });
    fireEvent.click(await within(nav).findByRole("button", { name: /^@second/ }));
    const lib = await screen.findByRole("region", { name: "Library" });
    await within(lib).findByText("Video 1");
    expect(videoCalls[0]!.searchParams.get("source")).toBe("s2");
    expect(within(nav).getByRole("button", { name: /^@second/ })).toHaveAttribute("aria-current", "true");
  });

  it("the Library link opens the unfiltered library and Add reuses the add flow", async () => {
    const posts: string[] = [];
    const base = fetch as unknown as ReturnType<typeof vi.fn>;
    vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
      if (init?.method === "POST" && /\/sources$/.test(path)) {
        posts.push(JSON.parse(init.body as string).ref);
        return json(201, source({ id: "s3" }));
      }
      return base(path, init);
    }));
    render(<App />);
    const nav = await screen.findByRole("navigation", { name: "Workspaces" });
    fireEvent.click(await within(nav).findByRole("button", { name: "Add channel, playlist or video" }));
    fireEvent.change(within(nav).getByLabelText("New channel, playlist or video"), { target: { value: " @new " } });
    fireEvent.click(within(nav).getByRole("button", { name: "Add source" }));
    await waitFor(() => expect(posts).toEqual(["@new"]));
    fireEvent.click(within(nav).getByRole("button", { name: "Library" }));
    await screen.findByText("Video 1");
    expect(videoCalls[0]!.searchParams.has("source")).toBe(false);
  });
});

describe("library view", () => {
  it("renders channel cards with their action menus as valid HTML", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    render(<App />);
    const library = await openLibrary();
    await within(library).findByRole("button", { name: /^Actions for Chan/ });
    const nesting = consoleError.mock.calls.filter((args) => /cannot be a descendant of|cannot contain a nested/.test(String(args[0])));
    consoleError.mockRestore();
    expect(nesting).toEqual([]);
  });

  it("shows totals, channel cards and rows with date, length, state pill and external link", async () => {
    render(<App />);
    const lib = await openLibrary();
    expect(within(lib).getByRole("heading", { level: 1, name: "Library" })).toBeInTheDocument();
    expect(await within(lib).findByText("5 of 14 videos ready to answer from · 2 channels")).toBeInTheDocument();
    const cards = within(lib).getByRole("group", { name: "Channels" });
    expect(within(cards).getByRole("button", { name: /^Chan/ })).toHaveAttribute("aria-pressed", "false");
    expect(within(cards).getByText("Waiting for the first check")).toBeInTheDocument();
    expect(within(cards).getByText(/Checked/)).toBeInTheDocument();
    const rows = await within(lib).findAllByRole("row");
    expect(rows).toHaveLength(4);
    expect(rows[1]).toHaveTextContent("Video 1");
    expect(rows[1]).toHaveTextContent("Jan 12, 2026");
    expect(rows[1]).toHaveTextContent("32:10");
    expect(rows[1]).toHaveTextContent("Indexed");
    expect(rows[2]).toHaveTextContent("Unknown date");
    expect(rows[2]).toHaveTextContent("—");
    expect(rows[2]).toHaveTextContent("No captions");
    expect(rows[3]).toHaveTextContent("1:02:05");
    expect(rows[3]).toHaveTextContent("Pending");
    const link = within(rows[1]!).getByRole("link", { name: "Open on YouTube ↗" });
    expect(link).toHaveAttribute("href", "https://www.youtube.com/watch?v=yt1");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link.getAttribute("rel")).toContain("noopener");
  });

  it("selecting a channel card filters, pressing it again clears; Remove uses the confirm", async () => {
    const del: string[] = [];
    const base = fetch as unknown as ReturnType<typeof vi.fn>;
    vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
      if (init?.method === "DELETE") { del.push(path); return new Response(null, { status: 204 }); }
      return base(path, init);
    }));
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<App />);
    const lib = await openLibrary();
    await within(lib).findByText("Video 1");
    const card = within(lib).getByRole("button", { name: /^Chan/ });
    fireEvent.click(card);
    await waitFor(() => expect(videoCalls.at(-1)!.searchParams.get("source")).toBe("s1"));
    expect(card).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(card);
    await waitFor(() => expect(videoCalls.at(-1)!.searchParams.has("source")).toBe(false));
    fireEvent.click(within(lib).getByRole("button", { name: "Remove Chan" }));
    expect(confirm).toHaveBeenCalledWith('Remove "Chan" from this workspace?');
    await waitFor(() => expect(del).toEqual(["/v1/workspaces/w1/sources/s1"]));
  });

  it("state chips show counts, are pressed buttons and refetch with state", async () => {
    render(<App />);
    const lib = await openLibrary();
    const group = await within(lib).findByRole("group", { name: "Status" });
    await waitFor(() => expect(within(group).getByRole("button", { name: /No captions/ })).toHaveTextContent("1"));
    expect(within(group).getByRole("button", { name: /^All/ })).toHaveAttribute("aria-pressed", "true");
    expect(within(group).getByRole("button", { name: /^Indexed/ })).toHaveTextContent("3");
    fireEvent.click(within(group).getByRole("button", { name: /^Indexed/ }));
    await waitFor(() => expect(videoCalls.at(-1)!.searchParams.get("state")).toBe("indexed"));
    expect(within(group).getByRole("button", { name: /^Indexed/ })).toHaveAttribute("aria-pressed", "true");
    expect(within(group).getByRole("button", { name: /^All/ })).toHaveAttribute("aria-pressed", "false");
  });

  it("debounces the title search by about 250 ms", async () => {
    render(<App />);
    const lib = await openLibrary();
    await within(lib).findByText("Video 1");
    vi.useFakeTimers();
    const before = videoCalls.length;
    const box = within(lib).getByRole("searchbox", { name: "Search titles" });
    fireEvent.change(box, { target: { value: "ber" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    fireEvent.change(box, { target: { value: "berlin " } });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(videoCalls.length).toBe(before);
    await act(async () => { await vi.advanceTimersByTimeAsync(60); });
    expect(videoCalls.length).toBe(before + 1);
    expect(videoCalls.at(-1)!.searchParams.get("q")).toBe("berlin");
  });

  it("loads 50 more by offset and appends until everything is shown", async () => {
    const page = (from: number, n: number) => Array.from({ length: n }, (_, i) => video(from + i));
    videoReply = (url) =>
      url.searchParams.get("offset") === "50"
        ? json(200, { videos: page(51, 20), total: 70, counts: { ...COUNTS, all: 70 } })
        : json(200, { videos: page(1, 50), total: 70, counts: { ...COUNTS, all: 70 } });
    render(<App />);
    const lib = await openLibrary();
    await within(lib).findByText("Video 50");
    expect(within(lib).getByText("Showing 1–50 of 70")).toBeInTheDocument();
    fireEvent.click(within(lib).getByRole("button", { name: "Load 50 more" }));
    await within(lib).findByText("Video 70");
    expect(within(lib).getByText("Video 1")).toBeInTheDocument();
    expect(videoCalls.at(-1)!.searchParams.get("offset")).toBe("50");
    expect(within(lib).queryByRole("button", { name: "Load 50 more" })).not.toBeInTheDocument();
    expect(within(lib).getByText("Showing 1–70 of 70")).toBeInTheDocument();
  });

  it("shows loading, then an empty state with a clear action", async () => {
    videoReply = (url) =>
      url.searchParams.has("q")
        ? json(200, { videos: [], total: 0, counts: { all: 0, indexed: 0, pending: 0, no_captions: 0, failed: 0 } })
        : json(200, { videos: [video(1)], total: 1, counts: COUNTS });
    const inner = videoReply;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    videoReply = async (url) => (await gate, inner(url));
    render(<App />);
    const lib = await openLibrary();
    expect(await within(lib).findByText("Loading videos…")).toBeInTheDocument();
    release();
    await within(lib).findByText("Video 1");
    fireEvent.change(within(lib).getByRole("searchbox", { name: "Search titles" }), { target: { value: "zzz" } });
    expect(await within(lib).findByText('No videos match "zzz".')).toBeInTheDocument();
    fireEvent.click(within(lib).getByRole("button", { name: "Clear filters" }));
    await within(lib).findByText("Video 1");
    expect(within(lib).getByRole("searchbox", { name: "Search titles" })).toHaveValue("");
  });

  it("shows an error with retry when the request fails", async () => {
    videoReply = () => json(500, { error: "boom", message: "Database down" });
    render(<App />);
    const lib = await openLibrary();
    expect(await within(lib).findByRole("alert")).toHaveTextContent("Could not load videos (HTTP 500)");
    videoReply = () => json(200, { videos: [video(1)], total: 1, counts: COUNTS });
    fireEvent.click(within(lib).getByRole("button", { name: "Try again" }));
    await within(lib).findByText("Video 1");
  });

  it("Ask returns to the chat keeping the selected workspace and conversation", async () => {
    render(<App />);
    const lib = await openLibrary();
    await within(lib).findByText("Video 1");
    fireEvent.click(within(lib).getByRole("button", { name: "Ask about these videos" }));
    expect(screen.queryByRole("region", { name: "Library" })).not.toBeInTheDocument();
    expect(screen.getByLabelText("Question")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Main/ })).toHaveAttribute("aria-current", "true");
  });

  it("switching workspace resets library filters", async () => {
    render(<App />);
    const lib = await openLibrary();
    await within(lib).findByText("Video 1");
    fireEvent.click(within(lib).getByRole("button", { name: /^Chan/ }));
    fireEvent.click(await within(lib).findByRole("button", { name: /^Indexed/ }));
    await waitFor(() => expect(videoCalls.at(-1)!.searchParams.get("state")).toBe("indexed"));
    // Picking a workspace lands on its chat; reopening the library must start unfiltered.
    fireEvent.click(screen.getByRole("button", { name: /^Other/ }));
    expect(screen.queryByRole("region", { name: "Library" })).not.toBeInTheDocument();
    fireEvent.click(within(screen.getByRole("navigation", { name: "Workspaces" })).getByRole("button", { name: "Library" }));
    await waitFor(() => expect(videoCalls.at(-1)!.pathname).toBe("/v1/workspaces/w2/videos"));
    expect(videoCalls.at(-1)!.searchParams.has("source")).toBe(false);
    expect(videoCalls.at(-1)!.searchParams.has("state")).toBe(false);
  });
});

describe("mobile tabs", () => {
  beforeEach(() => mockMatchMedia(false));

  it("switches between Ask and Library tabs and renders a stacked list", async () => {
    render(<App />);
    const tabs = await screen.findByRole("tablist");
    const ask = within(tabs).getByRole("tab", { name: "Ask" });
    const libTab = await within(tabs).findByRole("tab", { name: "Library · 2 channels" });
    expect(ask).toHaveAttribute("aria-selected", "true");
    expect(screen.getByLabelText("Question")).toBeInTheDocument();
    fireEvent.click(libTab);
    expect(libTab).toHaveAttribute("aria-selected", "true");
    const lib = await screen.findByRole("region", { name: "Library" });
    const list = await within(lib).findByRole("list", { name: "Videos" });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(3);
    expect(items[0]).toHaveTextContent("Video 1");
    expect(items[0]).toHaveTextContent("Jan 12, 2026 · 32:10");
    expect(within(lib).queryByRole("table")).not.toBeInTheDocument();
    fireEvent.click(within(lib).getByRole("button", { name: /@second/ }));
    await waitFor(() => expect(videoCalls.at(-1)!.searchParams.get("source")).toBe("s2"));
    fireEvent.click(ask);
    expect(screen.getByLabelText("Question")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Library" })).not.toBeInTheDocument();
  });
});
