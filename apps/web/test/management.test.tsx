import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";

vi.mock("../src/lib/navigate", () => ({ navigate: vi.fn(), openBlankTab: vi.fn() }));

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function source(over: Record<string, unknown> = {}) {
  return {
    id: "s1", kind: "channel", youtube_ref: "@chan", title: "Chan", sync_enabled: true,
    last_synced_at: "2026-12-13T16:00:00.000Z", videos_total: 4, videos_indexed: 3, videos_pending: 0,
    videos_failed: 1, videos_no_captions: 0, skipped_videos: 0, videos_waiting_budget: 0, next_sync_at: null, ...over,
  };
}

function video(n: number, over: Record<string, unknown> = {}) {
  return {
    id: `v${n}`, youtube_id: `yt${n}`, title: `Video ${n}`, published_at: "2026-01-12T10:00:00.000Z", duration_s: 60,
    state: "indexed", excluded: false, source_ids: ["s1"], url: `https://www.youtube.com/watch?v=yt${n}`, ...over,
  };
}

type Reply = (body: any) => Response | Promise<Response>;
let workspaces: { id: string; name: string; videos_indexed: number }[];
let sources: unknown[];
let videos: unknown[];
let counts: Record<string, number>;
let overrides: Record<string, Reply>;
let calls: { route: string; body: any }[];

const called = (route: string) => calls.filter((c) => c.route === route);

function mockMatchMedia(matches: boolean) {
  vi.stubGlobal("matchMedia", (q: string) => ({
    matches, media: q, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {}, onchange: null, dispatchEvent: () => false,
  }));
}

beforeEach(() => {
  workspaces = [{ id: "w1", name: "Main", videos_indexed: 3 }, { id: "w2", name: "Other", videos_indexed: 1 }];
  sources = [source()];
  videos = [video(1), video(2, { state: "failed" }), video(3, { excluded: true })];
  counts = { all: 3, indexed: 1, pending: 0, no_captions: 0, failed: 1, excluded: 1 };
  overrides = {};
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const route = `${method} ${path.split("?")[0]}`;
      const body = init?.body ? JSON.parse(init.body as string) : undefined;
      calls.push({ route: method === "GET" && path.includes("?") ? `${method} ${path}` : route, body });
      if (overrides[route]) return overrides[route]!(body);
      if (path === "/v1/me") return json(200, { id: "u1", email: "a@b.c", name: "Ann Lee" });
      if (path === "/v1/workspaces" && method === "GET") return json(200, workspaces);
      if (path === "/v1/me/usage") return json(200, { day: "d", used: 6, limit: 20, resets_at: "x", byok: null, deep_cost: 3 });
      if (/\/sources$/.test(path)) return json(200, path.includes("/w1/") ? sources : []);
      if (path.includes("/videos")) return json(200, { videos, total: videos.length, counts });
      return json(204, null);
    }),
  );
  window.history.replaceState(null, "", "/");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

/** The rail, once the workspace list has loaded. */
async function rail() {
  const nav = await screen.findByRole("navigation", { name: "Workspaces" });
  await within(nav).findByRole("button", { name: /^Main/ });
  return nav;
}
const open = (scope: HTMLElement, name: string) => fireEvent.click(within(scope).getByRole("button", { name }));
const pick = (name: string) => fireEvent.click(screen.getByRole("menuitem", { name }));

describe("workspace actions", () => {
  it("renames through the menu, calls PATCH with the trimmed name and shows it in the rail", async () => {
    overrides["PATCH /v1/workspaces/w1"] = (b) => json(200, { id: "w1", name: b.name, videos_indexed: 3 });
    render(<App />);
    const nav = await rail();
    open(nav, "Actions for workspace Main");
    pick("Rename");
    const field = within(nav).getByLabelText("Workspace name");
    expect(field).toHaveValue("Main");
    fireEvent.change(field, { target: { value: "  Renamed  " } });
    fireEvent.click(within(nav).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(within(nav).getByRole("button", { name: /^Renamed/ })).toBeInTheDocument());
    expect(called("PATCH /v1/workspaces/w1")[0]!.body).toEqual({ name: "Renamed" });
    expect(within(nav).queryByLabelText("Workspace name")).not.toBeInTheDocument();
  });

  it("keeps the form open with the gateway message when the rename is rejected, and Escape cancels", async () => {
    overrides["PATCH /v1/workspaces/w1"] = () => json(400, { error: "invalid_request", message: "name must be between 1 and 80 characters" });
    render(<App />);
    const nav = await rail();
    open(nav, "Actions for workspace Main");
    pick("Rename");
    fireEvent.change(within(nav).getByLabelText("Workspace name"), { target: { value: "Bad" } });
    fireEvent.click(within(nav).getByRole("button", { name: "Save" }));
    expect(await within(nav).findByRole("alert")).toHaveTextContent("name must be between 1 and 80 characters");
    fireEvent.keyDown(within(nav).getByLabelText("Workspace name"), { key: "Escape" });
    expect(within(nav).getByRole("button", { name: /^Main/ })).toBeInTheDocument();
  });

  it("asks for confirmation before deleting; declining calls nothing", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<App />);
    const nav = await rail();
    open(nav, "Actions for workspace Other");
    pick("Delete…");
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('Delete "Other"?'));
    expect(calls.some((c) => c.route.startsWith("DELETE"))).toBe(false);
    expect(within(nav).getByRole("button", { name: /^Other/ })).toBeInTheDocument();
  });

  it("deleting the open workspace selects another one", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    overrides["DELETE /v1/workspaces/w1"] = () => {
      workspaces = [workspaces[1]!];
      return new Response(null, { status: 204 });
    };
    render(<App />);
    const nav = await rail();
    await within(nav).findByRole("button", { name: /^Chan/ });
    open(nav, "Actions for workspace Main");
    pick("Delete…");
    await waitFor(() => expect(within(nav).queryByRole("button", { name: /^Main/ })).not.toBeInTheDocument());
    expect(called("DELETE /v1/workspaces/w1")).toHaveLength(1);
    expect(within(nav).getByRole("button", { name: /^Other/ })).toHaveAttribute("aria-current", "true");
    await waitFor(() => expect(called("GET /v1/workspaces/w2/sources").length).toBeGreaterThan(0));
  });

  it("deleting the last workspace shows the onboarding", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    workspaces = [{ id: "w1", name: "Main", videos_indexed: 3 }];
    overrides["DELETE /v1/workspaces/w1"] = () => {
      workspaces = [];
      return new Response(null, { status: 204 });
    };
    render(<App />);
    const nav = await rail();
    open(nav, "Actions for workspace Main");
    pick("Delete…");
    expect(await screen.findByRole("heading", { name: "Welcome to Tubelore" })).toBeInTheDocument();
  });

  it("shows the failure as an alert and keeps the workspace when delete fails", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    overrides["DELETE /v1/workspaces/w2"] = () => json(404, { error: "workspace_not_found", message: "Workspace not found" });
    render(<App />);
    const nav = await rail();
    open(nav, "Actions for workspace Other");
    pick("Delete…");
    expect(await screen.findByRole("alert")).toHaveTextContent("Workspace not found");
    expect(within(nav).getByRole("button", { name: /^Other/ })).toBeInTheDocument();
  });
});

describe("source actions", () => {
  it("pauses auto-sync from the rail menu and resumes it when paused", async () => {
    overrides["PATCH /v1/workspaces/w1/sources/s1"] = (b) => {
      sources = [source({ sync_enabled: b.sync_enabled })];
      return json(200, sources[0]);
    };
    render(<App />);
    const nav = await rail();
    await within(nav).findByRole("button", { name: /^Chan/ });
    open(nav, "Actions for Chan");
    pick("Pause auto-sync");
    expect(await screen.findByRole("status")).toHaveTextContent("Auto-sync paused");
    expect(called("PATCH /v1/workspaces/w1/sources/s1")[0]!.body).toEqual({ sync_enabled: false });
    await waitFor(() => expect(called("GET /v1/workspaces/w1/sources").length).toBeGreaterThan(1));
    open(nav, "Actions for Chan");
    pick("Resume auto-sync");
    await waitFor(() => expect(called("PATCH /v1/workspaces/w1/sources/s1")[1]!.body).toEqual({ sync_enabled: true }));
  });

  it("Sync now posts to /sync and tells when a sync is already pending", async () => {
    overrides["POST /v1/workspaces/w1/sources/s1/sync"] = () => json(202, { queued: true });
    render(<App />);
    const nav = await rail();
    await within(nav).findByRole("button", { name: /^Chan/ });
    open(nav, "Actions for Chan");
    pick("Sync now");
    expect(await screen.findByRole("status")).toHaveTextContent("Sync queued");
    overrides["POST /v1/workspaces/w1/sources/s1/sync"] = () => json(200, { queued: false });
    open(nav, "Actions for Chan");
    pick("Sync now");
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("A sync is already queued or running"));
    expect(called("POST /v1/workspaces/w1/sources/s1/sync")).toHaveLength(2);
  });

  it("moves a source to another workspace and refreshes the list", async () => {
    overrides["POST /v1/workspaces/w1/sources/s1/move"] = () => {
      sources = [];
      return json(200, source());
    };
    render(<App />);
    const nav = await rail();
    await within(nav).findByRole("button", { name: /^Chan/ });
    open(nav, "Actions for Chan");
    expect(screen.queryByRole("menuitem", { name: "Move to Main" })).not.toBeInTheDocument();
    pick("Move to Other");
    expect(await screen.findByRole("status")).toHaveTextContent("Moved to Other");
    expect(called("POST /v1/workspaces/w1/sources/s1/move")[0]!.body).toEqual({ workspace_id: "w2" });
    await waitFor(() => expect(within(nav).queryByRole("button", { name: /^Chan/ })).not.toBeInTheDocument());
  });

  it("shows the gateway's conflict message when the target already has the source", async () => {
    overrides["POST /v1/workspaces/w1/sources/s1/move"] = () =>
      json(409, { error: "source_exists", message: "The target workspace already has this source" });
    render(<App />);
    const nav = await rail();
    await within(nav).findByRole("button", { name: /^Chan/ });
    open(nav, "Actions for Chan");
    pick("Move to Other");
    expect(await screen.findByRole("alert")).toHaveTextContent("The target workspace already has this source");
    expect(within(nav).getByRole("button", { name: /^Chan/ })).toBeInTheDocument();
  });

  it("a paused source says so on its Library card, which has the same menu", async () => {
    sources = [source({ sync_enabled: false })];
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Browse library" }));
    const lib = await screen.findByRole("region", { name: "Library" });
    const cards = within(lib).getByRole("group", { name: "Channels" });
    expect(await within(cards).findByText(/auto-sync paused/)).toBeInTheDocument();
    open(cards, "Actions for Chan");
    expect(screen.getByRole("menuitem", { name: "Resume auto-sync" })).toBeInTheDocument();
  });

  it("works from the mobile sheet's source list", async () => {
    mockMatchMedia(false);
    overrides["POST /v1/workspaces/w1/sources/s1/sync"] = () => json(202, { queued: true });
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Open workspaces and sources" }));
    const sheet = await screen.findByRole("dialog", { name: "Workspaces and sources" });
    await within(sheet).findByText("Chan");
    open(sheet, "Actions for Chan");
    pick("Sync now");
    await waitFor(() => expect(called("POST /v1/workspaces/w1/sources/s1/sync")).toHaveLength(1));
    open(sheet, "Actions for workspace Main");
    expect(screen.getByRole("menuitem", { name: "Rename" })).toBeInTheDocument();
  });
});

describe("video actions in the Library", () => {
  async function library() {
    fireEvent.click(await screen.findByRole("button", { name: "Browse library" }));
    const lib = await screen.findByRole("region", { name: "Library" });
    await within(lib).findByText("Video 1");
    return lib;
  }

  it("offers Retry only on failed videos and requeues that video", async () => {
    overrides["POST /v1/workspaces/w1/videos/v2/retry"] = () => json(202, { queued: true });
    render(<App />);
    const lib = await library();
    open(lib, "Actions for Video 1");
    expect(screen.queryByRole("menuitem", { name: "Retry" })).not.toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    open(lib, "Actions for Video 2");
    pick("Retry");
    await waitFor(() => expect(called("POST /v1/workspaces/w1/videos/v2/retry")).toHaveLength(1));
    expect(await screen.findByRole("status")).toHaveTextContent('Retrying "Video 2"');
    await waitFor(() => expect(called("GET /v1/workspaces/w1/videos").length).toBeGreaterThan(1));
  });

  it("excludes a video, then reloads the list and the sources", async () => {
    overrides["PATCH /v1/workspaces/w1/videos/v1"] = () => json(200, { id: "v1", excluded: true });
    render(<App />);
    const lib = await library();
    const before = called("GET /v1/workspaces/w1/sources").length;
    open(lib, "Actions for Video 1");
    pick("Exclude from answers");
    await waitFor(() => expect(called("PATCH /v1/workspaces/w1/videos/v1")[0]!.body).toEqual({ excluded: true }));
    await waitFor(() => expect(called("GET /v1/workspaces/w1/sources").length).toBeGreaterThan(before));
    expect(await screen.findByRole("status")).toHaveTextContent('"Video 1" is excluded from answers');
  });

  it("marks excluded videos with a badge, offers Include and counts them under an Excluded chip", async () => {
    overrides["PATCH /v1/workspaces/w1/videos/v3"] = () => json(200, { id: "v3", excluded: false });
    render(<App />);
    const lib = await library();
    const rows = within(lib).getAllByRole("row");
    expect(rows[1]).not.toHaveTextContent("Excluded");
    expect(rows[3]).toHaveTextContent("Indexed");
    expect(rows[3]).toHaveTextContent("Excluded");
    const chips = within(lib).getByRole("group", { name: "Status" });
    expect(within(chips).getByRole("button", { name: /^Excluded/ })).toHaveTextContent("1");
    fireEvent.click(within(chips).getByRole("button", { name: /^Excluded/ }));
    await waitFor(() => expect(called("GET /v1/workspaces/w1/videos?state=excluded")).toHaveLength(1));
    open(lib, "Actions for Video 3");
    pick("Include in answers");
    await waitFor(() => expect(called("PATCH /v1/workspaces/w1/videos/v3")[0]!.body).toEqual({ excluded: false }));
  });

  it("shows the gateway message when a video action fails", async () => {
    overrides["PATCH /v1/workspaces/w1/videos/v1"] = () => json(404, { error: "video_not_found", message: "Video not found" });
    render(<App />);
    const lib = await library();
    open(lib, "Actions for Video 1");
    pick("Exclude from answers");
    expect(await screen.findByRole("alert")).toHaveTextContent("Video not found");
  });

  it("stacked list on mobile has the same actions", async () => {
    mockMatchMedia(false);
    overrides["POST /v1/workspaces/w1/videos/v2/retry"] = () => json(202, { queued: true });
    render(<App />);
    fireEvent.click(await screen.findByRole("tab", { name: /^Library/ }));
    const list = await screen.findByRole("list", { name: "Videos" });
    expect(within(list).getAllByText("Excluded")).toHaveLength(1);
    open(list, "Actions for Video 2");
    pick("Retry");
    await waitFor(() => expect(called("POST /v1/workspaces/w1/videos/v2/retry")).toHaveLength(1));
  });
});

describe("action menu keyboard use", () => {
  it("focuses the first item on open, moves with arrows, closes on Escape and returns focus to the button", async () => {
    render(<App />);
    const nav = await rail();
    const trigger = within(nav).getByRole("button", { name: "Actions for workspace Main" });
    expect(trigger).toHaveAttribute("aria-haspopup", "menu");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    const [rename, del] = screen.getAllByRole("menuitem");
    expect(rename).toHaveFocus();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "ArrowDown" });
    expect(del).toHaveFocus();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "ArrowDown" });
    expect(rename).toHaveFocus();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it("closes when the user clicks elsewhere", async () => {
    render(<App />);
    const nav = await rail();
    open(nav, "Actions for workspace Main");
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });
});

describe("existing behavior is unchanged", () => {
  it("lists workspaces, selects another one and creates a workspace as before", async () => {
    overrides["POST /v1/workspaces"] = (b) => {
      const created = { id: "w3", name: b.name, videos_indexed: 0 };
      workspaces = [...workspaces, created];
      return json(201, created);
    };
    render(<App />);
    const nav = await rail();
    fireEvent.click(await within(nav).findByRole("button", { name: /^Other/ }));
    await waitFor(() => expect(within(nav).getByRole("button", { name: /^Other/ })).toHaveAttribute("aria-current", "true"));
    fireEvent.click(within(nav).getByRole("button", { name: "New workspace" }));
    fireEvent.change(within(nav).getByLabelText("Workspace name"), { target: { value: "Fresh" } });
    fireEvent.click(within(nav).getByRole("button", { name: "Create workspace" }));
    await waitFor(() => expect(within(nav).getByRole("button", { name: /^Fresh/ })).toHaveAttribute("aria-current", "true"));
    expect(called("POST /v1/workspaces")[0]!.body).toEqual({ name: "Fresh" });
  });
});
