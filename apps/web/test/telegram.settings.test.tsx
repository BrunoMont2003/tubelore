import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { openBlankTab } from "../src/lib/navigate";

vi.mock("../src/lib/navigate", () => ({ navigate: vi.fn(), openBlankTab: vi.fn() }));

let tab: { location: { href: string }; close: ReturnType<typeof vi.fn> };

type Handler = (body: any) => Response | Promise<Response>;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const UNLINKED = { bot_username: "tubelore_bot", linked: false };
const LINKED = {
  bot_username: "tubelore_bot",
  linked: true,
  username: "ann_tg",
  linked_at: "2026-12-18T10:00:00.000Z",
  workspace: { id: "w1", name: "Main" },
};

let routes: Record<string, Handler>;
let calls: string[];

beforeEach(() => {
  calls = [];
  tab = { location: { href: "about:blank" }, close: vi.fn() };
  vi.mocked(openBlankTab).mockReturnValue(tab as unknown as Window);
  routes = {
    "GET /v1/me": () => json(200, { id: "u1", email: "ann@example.com", name: "Ann" }),
    "GET /v1/workspaces": () => json(200, [{ id: "w1", name: "Main", videos_indexed: 3 }]),
    "GET /v1/workspaces/w1/sources": () => json(200, []),
    "GET /v1/me/usage": () =>
      json(200, { day: "2026-12-18", used: 5, limit: 20, resets_at: "2026-12-19T00:00:00.000Z", byok: null }),
    "GET /v1/models": () => json(200, { providers: [{ id: "groq", label: "Groq", models: ["groq/a"], default: "groq/a" }] }),
    "GET /v1/me/api-key": () => json(200, null),
    "GET /v1/me/telegram": () => json(200, UNLINKED),
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      const route = `${init?.method ?? "GET"} ${path}`;
      calls.push(route);
      const h = routes[route];
      if (!h) throw new Error(`unexpected request ${route}`);
      return h(undefined);
    }),
  );
  window.history.replaceState(null, "", "/");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function openSettings() {
  fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
  return screen.findByRole("dialog", { name: "Settings" });
}

describe("settings telegram section", () => {
  it("shows a Telegram heading below the API key form", async () => {
    render(<App />);
    const dialog = await openSettings();
    const heading = await within(dialog).findByRole("heading", { name: "Telegram" });
    const save = within(dialog).getByRole("button", { name: "Save" });
    expect(save.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("not linked: Connect Telegram opens the returned url in a new tab and shows the expiry", async () => {
    routes["POST /v1/me/telegram/link"] = () =>
      json(201, { url: "https://t.me/tubelore_bot?start=tok", expires_at: "2026-12-18T10:10:00.000Z" });
    render(<App />);
    const dialog = await openSettings();
    expect(within(dialog).queryByText(/The link expires/)).not.toBeInTheDocument();
    fireEvent.click(await within(dialog).findByRole("button", { name: "Connect Telegram" }));
    expect(await within(dialog).findByText("The link expires in 10 minutes.")).toBeInTheDocument();
    expect(tab.location.href).toBe("https://t.me/tubelore_bot?start=tok");
    expect(tab.close).not.toHaveBeenCalled();
  });

  it("opens the blank tab synchronously in the click, before the link request resolves", async () => {
    let release!: () => void;
    routes["POST /v1/me/telegram/link"] = () =>
      new Promise((resolve) => {
        release = () => resolve(json(201, { url: "https://t.me/tubelore_bot?start=tok", expires_at: "x" }));
      });
    render(<App />);
    const dialog = await openSettings();
    fireEvent.click(await within(dialog).findByRole("button", { name: "Connect Telegram" }));
    expect(openBlankTab).toHaveBeenCalledTimes(1);
    expect(tab.location.href).toBe("about:blank");
    await waitFor(() => expect(release).toBeDefined());
    release();
    await waitFor(() => expect(tab.location.href).toBe("https://t.me/tubelore_bot?start=tok"));
  });

  it("shows the url as a link when the browser blocks the tab", async () => {
    vi.mocked(openBlankTab).mockReturnValue(null);
    routes["POST /v1/me/telegram/link"] = () => json(201, { url: "https://t.me/tubelore_bot?start=tok", expires_at: "x" });
    render(<App />);
    const dialog = await openSettings();
    fireEvent.click(await within(dialog).findByRole("button", { name: "Connect Telegram" }));
    const link = await within(dialog).findByRole("link", { name: "Open Telegram" });
    expect(link).toHaveAttribute("href", "https://t.me/tubelore_bot?start=tok");
  });

  it("linked: shows username and workspace, no Connect button", async () => {
    routes["GET /v1/me/telegram"] = () => json(200, LINKED);
    render(<App />);
    const dialog = await openSettings();
    expect(await within(dialog).findByText("@ann_tg · answering from Main")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Disconnect" })).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Connect Telegram" })).not.toBeInTheDocument();
  });

  it("linked without a workspace says no workspace selected", async () => {
    routes["GET /v1/me/telegram"] = () => json(200, { ...LINKED, workspace: null });
    render(<App />);
    const dialog = await openSettings();
    expect(await within(dialog).findByText("@ann_tg · no workspace selected")).toBeInTheDocument();
  });

  it("Disconnect deletes after confirmation and goes back to not linked", async () => {
    routes["GET /v1/me/telegram"] = () => json(200, LINKED);
    routes["DELETE /v1/me/telegram"] = () => {
      routes["GET /v1/me/telegram"] = () => json(200, UNLINKED);
      return new Response(null, { status: 204 });
    };
    const confirm = vi.fn(() => true);
    vi.stubGlobal("confirm", confirm);
    render(<App />);
    const dialog = await openSettings();
    fireEvent.click(await within(dialog).findByRole("button", { name: "Disconnect" }));
    expect(await within(dialog).findByRole("button", { name: "Connect Telegram" })).toBeInTheDocument();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(calls).toContain("DELETE /v1/me/telegram");
  });

  it("Disconnect does nothing when not confirmed", async () => {
    routes["GET /v1/me/telegram"] = () => json(200, LINKED);
    vi.stubGlobal("confirm", vi.fn(() => false));
    render(<App />);
    const dialog = await openSettings();
    fireEvent.click(await within(dialog).findByRole("button", { name: "Disconnect" }));
    expect(calls).not.toContain("DELETE /v1/me/telegram");
    expect(within(dialog).getByText("@ann_tg · answering from Main")).toBeInTheDocument();
  });

  it("503 shows the not-enabled note and no buttons", async () => {
    routes["GET /v1/me/telegram"] = () =>
      json(503, { error: "telegram_unavailable", message: "Telegram is not enabled on this server" });
    render(<App />);
    const dialog = await openSettings();
    expect(await within(dialog).findByText("Telegram is not enabled on this server.")).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Connect Telegram" })).not.toBeInTheDocument();
  });

  it("shows link errors inline and keeps the button", async () => {
    routes["POST /v1/me/telegram/link"] = () => json(500, { error: "x", message: "Could not create the link" });
    render(<App />);
    const dialog = await openSettings();
    fireEvent.click(await within(dialog).findByRole("button", { name: "Connect Telegram" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Could not create the link");
    expect(tab.location.href).toBe("about:blank");
    expect(tab.close).toHaveBeenCalledTimes(1);
    expect(within(dialog).getByRole("button", { name: "Connect Telegram" })).toBeEnabled();
  });

  it("shows status load errors inline", async () => {
    routes["GET /v1/me/telegram"] = () => json(500, { error: "x", message: "boom" });
    render(<App />);
    const dialog = await openSettings();
    expect(await within(dialog).findByText("boom")).toBeInTheDocument();
  });

  it("refreshes the status when the window regains focus", async () => {
    render(<App />);
    const dialog = await openSettings();
    await within(dialog).findByRole("button", { name: "Connect Telegram" });
    routes["GET /v1/me/telegram"] = () => json(200, LINKED);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(await within(dialog).findByText("@ann_tg · answering from Main")).toBeInTheDocument();
  });

  it("stops refreshing after Settings closes", async () => {
    render(<App />);
    const dialog = await openSettings();
    await within(dialog).findByRole("button", { name: "Connect Telegram" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    const before = calls.filter((c) => c === "GET /v1/me/telegram").length;
    window.dispatchEvent(new Event("focus"));
    await waitFor(() => expect(calls.filter((c) => c === "GET /v1/me/telegram").length).toBe(before));
  });

  it("an expired session on the telegram call returns to sign-in", async () => {
    routes["GET /v1/me/telegram"] = () => json(401, {});
    render(<App />);
    await openSettings();
    expect(await screen.findByRole("button", { name: /Google/ })).toBeInTheDocument();
  });

  it("keeps the API key form when Telegram is unavailable", async () => {
    routes["GET /v1/me/telegram"] = () => json(503, { error: "telegram_unavailable", message: "x" });
    render(<App />);
    const dialog = await openSettings();
    expect(await within(dialog).findByLabelText("API key")).toBeInTheDocument();
  });
});
