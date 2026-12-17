import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";

vi.mock("../src/lib/navigate", () => ({ navigate: vi.fn(), openInNewTab: vi.fn() }));

type Handler = (body: any) => Response | Promise<Response>;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function sse(events: [string, unknown][]): Response {
  const text = events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join("");
  return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const ME = { id: "u1", email: "ann@example.com", name: "Ann" };
const MODELS = {
  providers: [
    { id: "groq", label: "Groq", models: ["groq/qwen-a", "groq/qwen-b"], default: "groq/qwen-a" },
    { id: "openai", label: "OpenAI", models: ["openai/luna", "openai/terra"], default: "openai/luna" },
  ],
};
const QUOTA = {
  error: "quota_exceeded",
  message: "You have used your 20 free questions for today. Add your own API key to keep asking.",
  limit: 20,
  used: 20,
  resets_at: "2026-12-19T00:00:00.000Z",
};

function usage(used: number, byok: unknown = null) {
  return { day: "2026-12-18", used, limit: 20, resets_at: "2026-12-19T00:00:00.000Z", byok };
}

let routes: Record<string, Handler>;
let calls: { route: string; body: any }[];

beforeEach(() => {
  calls = [];
  routes = {
    "GET /v1/me": () => json(200, ME),
    "GET /v1/workspaces": () => json(200, [{ id: "w1", name: "Main", videos_indexed: 3 }]),
    "GET /v1/workspaces/w1/sources": () => json(200, []),
    "GET /v1/me/usage": () => json(200, usage(5)),
    "GET /v1/models": () => json(200, MODELS),
    "GET /v1/me/api-key": () => json(200, null),
    "GET /v1/me/telegram": () => json(200, { bot_username: "tubelore_bot", linked: false }),
  };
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

async function openSettings() {
  fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
  return screen.findByRole("dialog", { name: "Settings" });
}

describe("usage header", () => {
  it("shows the free questions left today", async () => {
    render(<App />);
    expect(await screen.findByText("15 of 20 free questions left today")).toBeInTheDocument();
  });

  it("shows the provider key in use instead of the quota", async () => {
    routes["GET /v1/me/usage"] = () => json(200, usage(0, { provider: "openai", model: "openai/luna", key_hint: "abcd" }));
    render(<App />);
    expect(await screen.findByText("Using your OpenAI key")).toBeInTheDocument();
    expect(screen.queryByText(/free questions left/)).not.toBeInTheDocument();
  });

  it("refreshes after each answered question", async () => {
    let used = 5;
    routes["GET /v1/me/usage"] = () => json(200, usage(used));
    routes["POST /v1/workspaces/w1/messages"] = () => {
      used = 6;
      return sse([
        ["token", { text: "Hello" }],
        ["done", { dropped_citations: 0, retrieved: 1 }],
      ]);
    };
    render(<App />);
    await screen.findByText("15 of 20 free questions left today");
    fireEvent.change(screen.getByLabelText("Question"), { target: { value: "hi" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByText("14 of 20 free questions left today")).toBeInTheDocument();
  });

  it("keeps working when usage cannot be loaded", async () => {
    routes["GET /v1/me/usage"] = () => json(500, { error: "x", message: "boom" });
    render(<App />);
    expect(await screen.findByText("Ann")).toBeInTheDocument();
    expect(screen.queryByText(/free questions left/)).not.toBeInTheDocument();
  });
});

describe("quota exceeded in chat", () => {
  async function ask() {
    routes["POST /v1/workspaces/w1/messages"] = () => json(429, QUOTA);
    render(<App />);
    await screen.findByText("15 of 20 free questions left today");
    fireEvent.change(screen.getByLabelText("Question"), { target: { value: "what is rag?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
  }

  it("shows the gateway message with an Add your own key button and keeps the question", async () => {
    await ask();
    expect(await screen.findByText(QUOTA.message)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add your own key" })).toBeInTheDocument();
    expect(screen.getByLabelText("Question")).toHaveValue("what is rag?");
  });

  it("opens Settings from the notice", async () => {
    await ask();
    fireEvent.click(await screen.findByRole("button", { name: "Add your own key" }));
    expect(await screen.findByRole("dialog", { name: "Settings" })).toBeInTheDocument();
  });
});

describe("settings dialog", () => {
  it("is labelled, focuses inside on open, closes on Escape and restores focus", async () => {
    render(<App />);
    const opener = await screen.findByRole("button", { name: "Settings" });
    opener.focus();
    fireEvent.click(opener);
    const dialog = await screen.findByRole("dialog", { name: "Settings" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    await within(dialog).findByLabelText("Provider");
    expect(dialog.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(opener).toHaveFocus();
  });

  it("also closes with the Close button", async () => {
    render(<App />);
    const dialog = await openSettings();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("lists providers, preselects the default model and follows the provider", async () => {
    render(<App />);
    const dialog = await openSettings();
    const provider = await within(dialog).findByLabelText("Provider");
    expect(within(provider).getAllByRole("option").map((o) => o.textContent)).toEqual(["Groq", "OpenAI"]);
    expect(within(dialog).getByLabelText("Model")).toHaveValue("groq/qwen-a");
    fireEvent.change(provider, { target: { value: "openai" } });
    const model = within(dialog).getByLabelText("Model");
    expect(within(model).getAllByRole("option").map((o) => o.textContent)).toEqual(["openai/luna", "openai/terra"]);
    expect(model).toHaveValue("openai/luna");
  });

  it("uses a password input for the key and keeps Save disabled until one is typed", async () => {
    render(<App />);
    const dialog = await openSettings();
    const key = await within(dialog).findByLabelText("API key");
    expect(key).toHaveAttribute("type", "password");
    expect(within(dialog).getByRole("button", { name: "Save" })).toBeDisabled();
    fireEvent.change(key, { target: { value: "sk-1234" } });
    expect(within(dialog).getByRole("button", { name: "Save" })).toBeEnabled();
  });

  it("saves the key, clears the input, shows only the hint and refreshes usage", async () => {
    let byok: unknown = null;
    routes["GET /v1/me/usage"] = () => json(200, usage(5, byok));
    routes["PUT /v1/me/api-key"] = () => {
      byok = { provider: "openai", model: "openai/terra", key_hint: "abcd" };
      return json(200, { ...(byok as object), updated_at: "t" });
    };
    render(<App />);
    const dialog = await openSettings();
    fireEvent.change(await within(dialog).findByLabelText("Provider"), { target: { value: "openai" } });
    fireEvent.change(within(dialog).getByLabelText("Model"), { target: { value: "openai/terra" } });
    fireEvent.change(within(dialog).getByLabelText("API key"), { target: { value: " sk-secret-abcd " } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(await within(dialog).findByText("•••• abcd")).toBeInTheDocument();
    expect(calls.find((c) => c.route === "PUT /v1/me/api-key")!.body).toEqual({
      provider: "openai",
      model: "openai/terra",
      api_key: "sk-secret-abcd",
    });
    expect(within(dialog).getByLabelText("API key")).toHaveValue("");
    expect(dialog.textContent).not.toContain("sk-secret");
    expect(await screen.findByText("Using your OpenAI key")).toBeInTheDocument();
  });

  it("disables Save while saving", async () => {
    let release!: () => void;
    routes["PUT /v1/me/api-key"] = () =>
      new Promise((resolve) => {
        release = () => resolve(json(200, { provider: "groq", model: "groq/qwen-a", key_hint: "wxyz", updated_at: "t" }));
      });
    render(<App />);
    const dialog = await openSettings();
    fireEvent.change(await within(dialog).findByLabelText("API key"), { target: { value: "k" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Save" })).toBeDisabled());
    release();
    await within(dialog).findByText("•••• wxyz");
  });

  it("shows the gateway 400 message inline and keeps the form", async () => {
    routes["PUT /v1/me/api-key"] = () =>
      json(400, { error: "invalid_key", message: "The provider rejected this key" });
    render(<App />);
    const dialog = await openSettings();
    fireEvent.change(await within(dialog).findByLabelText("API key"), { target: { value: "bad" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("The provider rejected this key");
    expect(within(dialog).getByRole("button", { name: "Save" })).toBeEnabled();
  });

  it("shows the saved key by hint only and selects its provider and model", async () => {
    routes["GET /v1/me/api-key"] = () =>
      json(200, { provider: "openai", model: "openai/terra", key_hint: "9f3a", updated_at: "t" });
    render(<App />);
    const dialog = await openSettings();
    expect(await within(dialog).findByText("•••• 9f3a")).toBeInTheDocument();
    expect(within(dialog).getByLabelText("Provider")).toHaveValue("openai");
    expect(within(dialog).getByLabelText("Model")).toHaveValue("openai/terra");
    expect(within(dialog).getByLabelText("API key")).toHaveValue("");
  });

  describe("remove", () => {
    beforeEach(() => {
      routes["GET /v1/me/api-key"] = () =>
        json(200, { provider: "groq", model: "groq/qwen-a", key_hint: "9f3a", updated_at: "t" });
    });

    it("deletes the key after confirmation", async () => {
      routes["DELETE /v1/me/api-key"] = () => {
        routes["GET /v1/me/api-key"] = () => json(200, null);
        return new Response(null, { status: 204 });
      };
      vi.stubGlobal("confirm", vi.fn(() => true));
      render(<App />);
      const dialog = await openSettings();
      fireEvent.click(await within(dialog).findByRole("button", { name: "Remove" }));
      await waitFor(() => expect(within(dialog).queryByText("•••• 9f3a")).not.toBeInTheDocument());
      expect(calls.some((c) => c.route === "DELETE /v1/me/api-key")).toBe(true);
    });

    it("keeps the key when not confirmed", async () => {
      vi.stubGlobal("confirm", vi.fn(() => false));
      render(<App />);
      const dialog = await openSettings();
      fireEvent.click(await within(dialog).findByRole("button", { name: "Remove" }));
      expect(calls.some((c) => c.route.startsWith("DELETE"))).toBe(false);
      expect(within(dialog).getByText("•••• 9f3a")).toBeInTheDocument();
    });
  });

  it("replaces the form with a note when own keys are not enabled", async () => {
    routes["GET /v1/me/api-key"] = () =>
      json(503, { error: "byok_unavailable", message: "Own API keys are not enabled on this server" });
    render(<App />);
    const dialog = await openSettings();
    expect(await within(dialog).findByText("Own API keys are not enabled on this server.")).toBeInTheDocument();
    expect(within(dialog).queryByLabelText("API key")).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
  });
});
