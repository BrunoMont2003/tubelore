import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StrictMode } from "react";
import { App } from "../src/App";
import * as nav from "../src/lib/navigate";

vi.mock("../src/lib/navigate", () => ({ navigate: vi.fn(), openBlankTab: vi.fn() }));

type Handler = (body: any) => Response | Promise<Response>;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const ME = { id: "u1", email: "ann@example.com", name: "Ann" };

function source(over: Record<string, unknown> = {}) {
  return {
    id: "s1",
    kind: "channel",
    youtube_ref: "@chan",
    title: "Chan",
    last_synced_at: "2026-12-13T16:00:00.000Z",
    videos_total: 3,
    videos_indexed: 3,
    videos_pending: 0,
    videos_failed: 0,
    videos_no_captions: 0,
    skipped_videos: 0,
    videos_waiting_budget: 0,
    next_sync_at: null,
    ...over,
  };
}

let routes: Record<string, Handler>;
let calls: { route: string; body: any }[];

function bodyOf(route: string) {
  return calls.find((c) => c.route === route)!.body;
}

beforeEach(() => {
  calls = [];
  routes = {};
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      const route = `${init?.method ?? "GET"} ${path}`;
      const body = init?.body ? JSON.parse(init.body as string) : undefined;
      calls.push({ route, body });
      const h = routes[route];
      if (!h) throw new Error(`unexpected request ${route}`);
      return h(body);
    }),
  );
  window.history.replaceState(null, "", "/");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("sign-in", () => {
  it("shows Continue with Google on 401 and navigates to the returned url", async () => {
    routes["GET /v1/me"] = () => json(401, { error: "unauthorized", message: "Sign in required" });
    routes["POST /v1/auth/sign-in/social"] = () => json(200, { url: "https://accounts.google.com/auth", redirect: true });
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Continue with Google" }));
    await waitFor(() => expect(nav.navigate).toHaveBeenCalledWith("https://accounts.google.com/auth"));
    expect(bodyOf("POST /v1/auth/sign-in/social")).toEqual({
      provider: "google",
      callbackURL: "/",
      errorCallbackURL: "/?auth_error=1",
    });
  });

  it("explains a missing invite on auth_error and cleans the query string", async () => {
    window.history.replaceState(null, "", "/?auth_error=1&error=unable_to_create_user");
    routes["GET /v1/me"] = () => json(401, {});
    render(<App />);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This Google account has no invite. Ask the owner for one.",
    );
    expect(window.location.search).toBe("");
  });

  it("shows a generic failure for other errors", async () => {
    window.history.replaceState(null, "", "/?error=access_denied");
    routes["GET /v1/me"] = () => json(401, {});
    render(<App />);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Sign-in failed. Please try again.");
    expect(alert).not.toHaveTextContent("no invite");
    expect(window.location.search).toBe("");
  });
});

describe("session", () => {
  function signedIn() {
    routes["GET /v1/me"] = () => json(200, ME);
    routes["GET /v1/workspaces"] = () => json(200, [{ id: "w1", name: "Main", videos_indexed: 3 }]);
    routes["GET /v1/workspaces/w1/sources"] = () => json(200, [source()]);
  }

  it("shows the user and signs out back to the sign-in screen", async () => {
    signedIn();
    routes["POST /v1/auth/sign-out"] = () => json(200, { success: true });
    render(<App />);
    expect(await screen.findByText("Ann")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    expect(await screen.findByRole("button", { name: "Continue with Google" })).toBeInTheDocument();
    expect(bodyOf("POST /v1/auth/sign-out")).toEqual({});
  });

  it("keeps the usage text and header buttons on one line each", async () => {
    signedIn();
    routes["GET /v1/me/usage"] = () =>
      json(200, { day: "2026-12-18", used: 0, limit: 50, resets_at: "2026-12-19T00:00:00.000Z", byok: null });
    render(<App />);
    const usage = await screen.findByText("50 of 50 free questions left today");
    expect(usage).toHaveClass("whitespace-nowrap");
    expect(screen.getByRole("button", { name: "Sign out" })).toHaveClass("whitespace-nowrap");
    expect(screen.getByRole("button", { name: "Settings" })).toHaveClass("whitespace-nowrap");
  });

  it("returns to sign-in when a later request answers 401", async () => {
    signedIn();
    routes["GET /v1/workspaces/w1/sources"] = () => json(401, {});
    render(<App />);
    expect(await screen.findByRole("button", { name: "Continue with Google" })).toBeInTheDocument();
  });
});

describe("workspaces and sources", () => {
  it("creates a workspace from the empty state and selects it", async () => {
    routes["GET /v1/me"] = () => json(200, ME);
    routes["GET /v1/workspaces"] = () => json(200, []);
    routes["POST /v1/workspaces"] = () => json(201, { id: "w9", name: "Fresh", videos_indexed: 0 });
    routes["GET /v1/workspaces/w9/sources"] = () => json(200, []);
    render(<App />);
    const input = await screen.findByLabelText("Workspace name");
    expect(screen.queryByText(/tubelore-worker/)).not.toBeInTheDocument();
    fireEvent.change(input, { target: { value: "  Fresh  " } });
    fireEvent.click(screen.getByRole("button", { name: "Create workspace" }));
    expect(await screen.findByRole("button", { name: /^Fresh/ })).toHaveAttribute("aria-current", "true");
    expect(bodyOf("POST /v1/workspaces")).toEqual({ name: "Fresh" });
  });

  it("does not submit a blank workspace name", async () => {
    routes["GET /v1/me"] = () => json(200, ME);
    routes["GET /v1/workspaces"] = () => json(200, []);
    render(<App />);
    const input = await screen.findByLabelText("Workspace name");
    fireEvent.change(input, { target: { value: "   " } });
    expect(screen.getByRole("button", { name: "Create workspace" })).toBeDisabled();
    expect(input).toHaveAttribute("maxlength", "80");
  });

  it("shows the gateway message when workspace creation fails with 400", async () => {
    routes["GET /v1/me"] = () => json(200, ME);
    routes["GET /v1/workspaces"] = () => json(200, []);
    routes["POST /v1/workspaces"] = () => json(400, { error: "invalid_request", message: "Name is too long" });
    render(<App />);
    fireEvent.change(await screen.findByLabelText("Workspace name"), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: "Create workspace" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Name is too long");
  });

  function withWorkspace() {
    routes["GET /v1/me"] = () => json(200, ME);
    routes["GET /v1/workspaces"] = () => json(200, [{ id: "w1", name: "Main", videos_indexed: 3 }]);
  }

  it("adds a source and refreshes the list", async () => {
    withWorkspace();
    const added = source({ id: "s2", title: null, youtube_ref: "@new", last_synced_at: null, videos_total: 0, videos_indexed: 0 });
    let list = [source()];
    routes["GET /v1/workspaces/w1/sources"] = () => json(200, list);
    routes["POST /v1/workspaces/w1/sources"] = () => {
      list = [...list, added];
      return json(201, added);
    };
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: /^Sources/ }));
    fireEvent.change(await screen.findByLabelText("Channel, playlist or video"), { target: { value: " @new " } });
    fireEvent.click(screen.getByRole("button", { name: "Add source" }));
    expect(await within(screen.getByRole("region", { name: "Sources" })).findByText("@new")).toBeInTheDocument();
    expect(bodyOf("POST /v1/workspaces/w1/sources")).toEqual({ ref: "@new" });
    expect(screen.getByLabelText("Channel, playlist or video")).toHaveValue("");
  });

  it("shows the 400 message inline when adding a source fails", async () => {
    withWorkspace();
    routes["GET /v1/workspaces/w1/sources"] = () => json(200, []);
    routes["POST /v1/workspaces/w1/sources"] = () =>
      json(400, { error: "invalid_source", message: "Not a YouTube reference" });
    render(<App />);
    fireEvent.change(await screen.findByLabelText("Channel, playlist or video"), { target: { value: "nope" } });
    fireEvent.click(screen.getByRole("button", { name: "Add source" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Not a YouTube reference");
  });

  it("removes a source after confirmation", async () => {
    withWorkspace();
    let list = [source()];
    routes["GET /v1/workspaces/w1/sources"] = () => json(200, list);
    routes["DELETE /v1/workspaces/w1/sources/s1"] = () => {
      list = [];
      return new Response(null, { status: 204 });
    };
    vi.stubGlobal("confirm", vi.fn(() => true));
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: /^Sources/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Remove Chan" }));
    expect(await screen.findByText("No sources in this workspace yet.")).toBeInTheDocument();
    expect(calls.some((c) => c.route === "DELETE /v1/workspaces/w1/sources/s1")).toBe(true);
  });

  it("keeps the source when removal is not confirmed", async () => {
    withWorkspace();
    routes["GET /v1/workspaces/w1/sources"] = () => json(200, [source()]);
    vi.stubGlobal("confirm", vi.fn(() => false));
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: /^Sources/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Remove Chan" }));
    expect(calls.some((c) => c.route.startsWith("DELETE"))).toBe(false);
  });
});

describe("browser scroll API", () => {
  it("renders the chat when scrollIntoView returns a promise (Chrome 159+)", async () => {
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = (() => Promise.resolve()) as unknown as typeof original;
    try {
      routes["GET /v1/me"] = () => json(200, ME);
      routes["GET /v1/workspaces"] = () => json(200, [{ id: "w1", name: "Main", videos_indexed: 3 }]);
      routes["GET /v1/workspaces/w1/sources"] = () => json(200, [source()]);
      render(
        <StrictMode>
          <App />
        </StrictMode>,
      );
      expect(await screen.findByText("Ann")).toBeInTheDocument();
      expect(screen.getByLabelText("Question")).toBeInTheDocument();
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });
});

describe("rail navigation", () => {
  function signedInWithLibrary() {
    routes["GET /v1/me"] = () => json(200, ME);
    routes["GET /v1/workspaces"] = () => json(200, [{ id: "w1", name: "Main", videos_indexed: 3 }]);
    routes["GET /v1/workspaces/w1/sources"] = () => json(200, [source()]);
    routes["GET /v1/workspaces/w1/videos"] = () =>
      json(200, { videos: [], total: 0, counts: { all: 0, indexed: 0, pending: 0, no_captions: 0, failed: 0 } });
  }

  it("keeps the channels and the conversation when the current workspace is clicked again", async () => {
    signedInWithLibrary();
    render(<App />);
    expect(await screen.findByRole("progressbar", { name: "Chan progress" })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Question"), { target: { value: "draft question" } });
    fireEvent.click(screen.getByRole("button", { name: /^Main/ }));
    expect(screen.getByRole("progressbar", { name: "Chan progress" })).toBeInTheDocument();
    expect(screen.getByLabelText("Question")).toHaveValue("draft question");
  });

  it("returns from the library to the chat when the workspace is clicked", async () => {
    signedInWithLibrary();
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Browse library" }));
    expect(await screen.findByRole("region", { name: "Library" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^Main/ }));
    expect(screen.queryByRole("region", { name: "Library" })).not.toBeInTheDocument();
    expect(screen.getByLabelText("Question")).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: "Chan progress" })).toBeInTheDocument();
  });

  it("switches between Ask and Library from the rail and marks the current view", async () => {
    signedInWithLibrary();
    render(<App />);
    const rail = await screen.findByRole("navigation", { name: "Workspaces" });
    const ask = await within(rail).findByRole("button", { name: "Ask" });
    expect(ask).toHaveAttribute("aria-current", "page");
    fireEvent.click(within(rail).getByRole("button", { name: "Library" }));
    expect(await screen.findByRole("region", { name: "Library" })).toBeInTheDocument();
    expect(within(rail).getByRole("button", { name: "Library" })).toHaveAttribute("aria-current", "page");
    fireEvent.click(within(rail).getByRole("button", { name: "Ask" }));
    expect(screen.queryByRole("region", { name: "Library" })).not.toBeInTheDocument();
    expect(screen.getByLabelText("Question")).toBeInTheDocument();
  });
});
