import { describe, expect, it, vi } from "vitest";
import type { AnswerEvent } from "../src/adapters/types.js";
import { createApp } from "../src/app.js";
import { createAnswerService } from "../src/answer.js";
import type { AuthGateway, AuthUser } from "../src/auth.js";
import { BrainUnavailableError } from "../src/brain/client.js";
import type { WorkspaceRepository } from "../src/repository.js";
import { createTelegramService } from "../src/telegram/service.js";
import { NOW, noManagement, quotaDeps } from "./fakes.js";
import {
  FakeClock,
  callbackUpdate,
  cite,
  done,
  fakeApi,
  fakeTelegramRepo,
  gate,
  scriptedBrain,
  sha256,
  textUpdate,
  token,
  type Step,
} from "./telegram-fakes.js";

const APP_URL = "https://app.example.com";
const BOT_TOKEN = "123456:SECRET-bot-token_value";
const SECRET = "hook-secret_123";
const USER: AuthUser = { id: "22222222-2222-4222-8222-222222222222", email: "ana@example.com", name: "Ana" };
const WS1 = "11111111-1111-4111-8111-111111111111";
const WS2 = "66666666-6666-4666-8666-666666666666";
const FOREIGN_WS = "44444444-4444-4444-8444-444444444444";
const TG = 5001;

const LINK_FIRST = `Link your TubeLore account first: open Settings at ${APP_URL} and choose Connect Telegram.`;
const HELP =
  "I answer questions about the videos in your TubeLore workspace. Just send me a question.\n\n" +
  "/workspace - choose the workspace I answer from\n" +
  "/new - start a new conversation\n" +
  "/deep <question> — deeper answer for multi-step questions (uses 3 questions)\n" +
  "/help - show this message";
const SORRY = "Sorry, I could not answer that. Please try again.";

const workspaceRepo = (workspaces = [{ id: WS1, name: "Demo", videos_indexed: 0 }, { id: WS2, name: "Second", videos_indexed: 0 }]): WorkspaceRepository => ({
  listWorkspaces: async (owner) => (owner === USER.id ? workspaces : []),
  workspaceExists: async (owner, id) => owner === USER.id && workspaces.some((w) => w.id === id),
  listSources: async () => [],
  listVideos: async () => null,
  createWorkspace: async () => {
    throw new Error("unused");
  },
  addSource: async () => null,
  removeSource: async () => true,
  ...noManagement,
});

const signedIn: AuthGateway = { handler: async () => new Response(null, { status: 404 }), getUser: async () => USER };

function setup(opts: { script?: Step[]; linked?: boolean; workspaceId?: string | null; workspaces?: ReturnType<typeof workspaceRepo> } = {}) {
  const clock = new FakeClock();
  const api = fakeApi(clock);
  const repo = fakeTelegramRepo({ [WS1]: "Demo", [WS2]: "Second" });
  repo.users.set(USER.id, USER.email);
  if (opts.linked !== false) {
    repo.links.set(USER.id, {
      userId: USER.id,
      email: USER.email,
      username: "ana_tg",
      workspaceId: opts.workspaceId === undefined ? WS1 : opts.workspaceId,
      telegramUserId: TG,
      linked_at: "2026-12-17T10:00:00.000Z",
    });
  }
  const quota = quotaDeps();
  const brain = scriptedBrain(clock, opts.script ?? [token("Hello"), done]);
  const workspaces = opts.workspaces ?? workspaceRepo();
  const logs: string[] = [];
  const answers = createAnswerService({ repo: workspaces, brain, usage: quota.usage, dailyLimit: quota.dailyLimit, cipher: null, now: quota.now });
  const service = createTelegramService({
    token: BOT_TOKEN,
    botUsername: "tubelore_bot",
    api,
    repo,
    workspaces,
    answers,
    appUrl: APP_URL,
    clock,
    now: () => NOW,
    secrets: [SECRET],
    log: (line) => logs.push(line),
  });
  const app = createApp({
    ...quota,
    auth: signedIn,
    repo: workspaces,
    brain,
    trustedOrigin: APP_URL,
    corsOrigin: APP_URL,
    telegram: { botUsername: "tubelore_bot", webhookSecret: SECRET, repo, service },
  });
  const send = async (update: unknown) => {
    const res = await app.request("/v1/telegram/webhook", {
      method: "POST",
      headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": SECRET },
      body: JSON.stringify(update),
    });
    expect(res.status).toBe(200);
  };
  const run = async (update: unknown) => {
    await send(update);
    await service.idle();
  };
  const sentTexts = () => api.sends().map((s) => s.text);
  return { clock, api, repo, quota, brain, service, app, logs, send, run, sentTexts };
}

describe("unlinked chats", () => {
  it("asks to link first for text, /help and /start without a token; nothing reaches the brain", async () => {
    const t = setup({ linked: false });
    await t.run(textUpdate("what is this?"));
    await t.run(textUpdate("/help"));
    await t.run(textUpdate("/start"));
    expect(t.sentTexts()).toEqual([LINK_FIRST, LINK_FIRST, LINK_FIRST]);
    expect(t.brain.answer).not.toHaveBeenCalled();
  });
});

describe("non-text messages in private chats", () => {
  const sticker = (o: { fromId?: number } = {}) => {
    const u = textUpdate("x", o);
    const { text: _text, ...message } = u.message;
    return { ...u, message: { ...message, sticker: { file_id: "f", file_unique_id: "u", type: "regular", width: 1, height: 1, is_animated: false, is_video: false } } };
  };

  it("unlinked: any non-text message gets the link-first reply", async () => {
    const t = setup({ linked: false });
    await t.run(sticker());
    expect(t.sentTexts()).toEqual([LINK_FIRST]);
    expect(t.brain.answer).not.toHaveBeenCalled();
  });

  it("linked: says it only answers text, no brain call, no quota", async () => {
    const t = setup();
    await t.run(sticker());
    expect(t.sentTexts()).toEqual(["I can only answer text questions."]);
    expect(t.brain.answer).not.toHaveBeenCalled();
    expect(t.quota.usage.consumeMessage).not.toHaveBeenCalled();
  });

  it("groups keep the single private-chats notice", async () => {
    const t = setup({ linked: false });
    const u = sticker();
    await t.run({ ...u, message: { ...u.message, chat: { id: -100, type: "group" } } });
    expect(t.sentTexts()).toEqual(["I only work in private chats."]);
  });
});

describe("/start <token> link flow", () => {
  const valid = (t: ReturnType<typeof setup>, raw = "tok-valid", expiresAt = new Date(NOW.getTime() + 60_000)) =>
    t.repo.tokens.set(sha256(raw), { userId: USER.id, email: USER.email, expiresAt });

  it("links the account, defaults to the first workspace and consumes the token", async () => {
    const t = setup({ linked: false });
    valid(t);
    await t.run(textUpdate("/start tok-valid", { username: "ana_tg" }));
    expect(t.sentTexts()).toEqual([`Linked to ana@example.com. Answering from workspace Demo. Ask me anything, or use /workspace to switch.`]);
    expect(t.repo.links.get(USER.id)).toMatchObject({ telegramUserId: TG, username: "ana_tg", workspaceId: WS1 });
    expect(t.repo.tokens.size).toBe(0);
    // single use
    await t.run(textUpdate("/start tok-valid"));
    expect(t.sentTexts()[1]).toBe("This link is invalid or has expired. Create a new one in Settings.");
  });

  it("looks the token up by its SHA-256 only", async () => {
    const t = setup({ linked: false });
    valid(t, "abc");
    await t.run(textUpdate("/start abc"));
    expect(t.repo.consumeLinkToken).toHaveBeenCalledWith(sha256("abc"), NOW);
  });

  it("rejects an unknown token and an expired token without linking", async () => {
    const t = setup({ linked: false });
    valid(t, "old", new Date(NOW.getTime() - 1000));
    await t.run(textUpdate("/start nope"));
    await t.run(textUpdate("/start old"));
    expect(t.sentTexts()).toEqual(Array(2).fill("This link is invalid or has expired. Create a new one in Settings."));
    expect(t.repo.links.size).toBe(0);
  });

  it("refuses a Telegram account already linked to another user", async () => {
    const t = setup({ linked: false });
    const OTHER = "99999999-9999-4999-8999-999999999999";
    t.repo.links.set(OTHER, { userId: OTHER, email: "bo@example.com", username: "x", workspaceId: null, telegramUserId: TG, linked_at: "x" });
    valid(t);
    await t.run(textUpdate("/start tok-valid"));
    expect(t.sentTexts()).toEqual(["This Telegram account is already linked to another TubeLore account."]);
    expect(t.repo.links.has(USER.id)).toBe(false);
    expect(t.repo.links.get(OTHER)?.telegramUserId).toBe(TG);
  });

  it("links with no active workspace when the user has none", async () => {
    const t = setup({ linked: false, workspaces: workspaceRepo([]) });
    valid(t);
    await t.run(textUpdate("/start tok-valid"));
    expect(t.repo.links.get(USER.id)?.workspaceId).toBeNull();
    expect(t.sentTexts()).toEqual([
      "Linked to ana@example.com. You have no workspaces yet: create one on the web, then use /workspace to choose it.",
    ]);
  });
});

describe("linked commands", () => {
  it("/start without a token and /help show the command list", async () => {
    const t = setup();
    await t.run(textUpdate("/start"));
    await t.run(textUpdate("/help"));
    expect(t.sentTexts()).toEqual([HELP, HELP]);
  });

  it("/workspace sends one button per workspace with ws:<uuid> data", async () => {
    const t = setup();
    await t.run(textUpdate("/workspace"));
    const [sent] = t.api.sends();
    expect(sent?.text).toBe("Choose a workspace:");
    expect(sent?.opts?.keyboard).toEqual([[{ text: "Demo", data: `ws:${WS1}` }], [{ text: "Second", data: `ws:${WS2}` }]]);
  });

  it("/workspace without workspaces asks to create one on the web", async () => {
    const t = setup({ workspaces: workspaceRepo([]) });
    await t.run(textUpdate("/workspace"));
    expect(t.sentTexts()).toEqual(["Create a workspace on the web first."]);
  });

  it("choosing a workspace re-checks ownership, switches, answers the callback and confirms", async () => {
    const t = setup();
    const update = callbackUpdate(`ws:${WS2}`);
    await t.run(update);
    expect(t.repo.links.get(USER.id)?.workspaceId).toBe(WS2);
    expect(t.api.calls.filter((c) => c.kind === "callback")).toEqual([{ kind: "callback", id: update.callback_query.id, text: undefined }]);
    expect(t.sentTexts()).toEqual(["Now answering from Second."]);
  });

  it("refuses a workspace the user does not own (or a malformed id) and keeps the active one", async () => {
    const t = setup();
    await t.run(callbackUpdate(`ws:${FOREIGN_WS}`));
    await t.run(callbackUpdate("ws:not-a-uuid"));
    await t.run(callbackUpdate("other:1"));
    expect(t.repo.links.get(USER.id)?.workspaceId).toBe(WS1);
    expect(t.sentTexts()).toEqual([]);
    const callbacks = t.api.calls.filter((c) => c.kind === "callback");
    expect(callbacks.map((c) => c.kind === "callback" && c.text)).toEqual(["Workspace not found", "Workspace not found", undefined]);
  });

  it("a callback from an unlinked account is answered and asks to link", async () => {
    const t = setup({ linked: false });
    await t.run(callbackUpdate(`ws:${WS1}`));
    expect(t.sentTexts()).toEqual([LINK_FIRST]);
  });

  it("/new confirms and the next question starts without history", async () => {
    const t = setup();
    await t.run(textUpdate("first question"));
    await t.run(textUpdate("/new"));
    await t.run(textUpdate("second question"));
    expect(t.sentTexts()).toContain("Started a new conversation.");
    const calls = t.brain.answer.mock.calls.map((c) => c[0].messages);
    expect(calls[0]).toEqual([{ role: "user", content: "first question" }]);
    expect(calls[1]).toEqual([{ role: "user", content: "second question" }]);
    expect(t.repo.conversations).toHaveLength(2);
  });

  it("/new and text without an active workspace hint at /workspace", async () => {
    const t = setup({ workspaceId: null });
    await t.run(textUpdate("/new"));
    await t.run(textUpdate("hi"));
    expect(t.sentTexts()).toEqual(Array(2).fill("Choose a workspace first with /workspace."));
    expect(t.brain.answer).not.toHaveBeenCalled();
  });

  it("an unknown command shows the command list", async () => {
    const t = setup();
    await t.run(textUpdate("/bogus"));
    expect(t.sentTexts()).toEqual([HELP]);
    expect(t.brain.answer).not.toHaveBeenCalled();
  });
});

describe("answering", () => {
  it("sends a placeholder after a typing action, then the final answer in the same message", async () => {
    const t = setup({ script: [token("Hello "), token("world"), done] });
    await t.run(textUpdate("hi?"));
    expect(t.api.calls[0]).toEqual({ kind: "action", chatId: TG, action: "typing" });
    expect(t.sentTexts()).toEqual(["…"]);
    expect(t.api.edits().map((e) => e.text)).toEqual(["Hello world"]);
    expect(t.api.edits()[0]?.messageId).toBe(t.api.sends()[0]?.messageId);
    expect(t.api.edits()[0]?.opts?.parseMode).toBe("HTML");
    expect(t.brain.answer.mock.calls[0]?.[0]).toMatchObject({ workspace_id: WS1, messages: [{ role: "user", content: "hi?" }] });
  });

  it("re-sends typing every 4 s until the first token, then stops", async () => {
    const t = setup({ script: [{ advance: 9000 }, token("Hi"), { advance: 9000 }, done] });
    await t.run(textUpdate("q"));
    // one initial + at +4 s and +8 s while waiting; none after the first token
    expect(t.api.calls.filter((c) => c.kind === "action")).toHaveLength(3);
    expect(t.clock.active()).toBe(0);
  });

  it("stops typing when the answer fails", async () => {
    const t = setup({ script: [{ advance: 5000 }, { throw: new Error("boom") }] });
    await t.run(textUpdate("q"));
    expect(t.api.calls.filter((c) => c.kind === "action")).toHaveLength(2);
    expect(t.clock.active()).toBe(0);
  });

  it("edits at most once per second and skips unchanged text", async () => {
    const t = setup({
      script: [
        token("A"), { advance: 600 }, token("B"), { advance: 600 }, token("C"), // +1200 -> edit
        { advance: 300 }, token("D"), // +1500 -> too soon
        { advance: 800 }, token("E"), // +2300 -> edit
        done,
      ],
    });
    await t.run(textUpdate("q"));
    const edits = t.api.edits();
    expect(edits.map((e) => e.text)).toEqual(["ABC", "ABCDE"]);
    const placeholderAt = t.api.sends()[0]!.at;
    expect(edits[0]!.at - placeholderAt).toBe(1200);
    expect(edits[1]!.at - edits[0]!.at).toBe(1100);
  });

  it("waits out the rate limit before the final edit", async () => {
    const t = setup({ script: [token("Quick answer"), cite(1, "dQw4w9WgXcQ", "Video", 5), done] });
    await t.run(textUpdate("q"));
    const [edit] = t.api.edits();
    expect(t.api.edits()).toHaveLength(1);
    expect(edit!.at - t.api.sends()[0]!.at).toBeGreaterThanOrEqual(1000);
  });

  it("appends citations as links to the exact second, with HTML-escaped text", async () => {
    const t = setup({
      script: [token("a < b & c > d [1]"), cite(1, "dQw4w9WgXcQ", "Cats & <Dogs>", 75), cite(2, "abcdefghijk", "Second", 3605), done],
    });
    await t.run(textUpdate("q"));
    expect(t.api.edits().at(-1)?.text).toBe(
      "a &lt; b &amp; c &gt; d [1]\n\n" +
        '<a href="https://youtu.be/dQw4w9WgXcQ?t=75">[1] Cats &amp; &lt;Dogs&gt; · 01:15</a>\n' +
        '<a href="https://youtu.be/abcdefghijk?t=3605">[2] Second · 60:05</a>',
    );
  });

  it("renders markdown emphasis as Telegram HTML in streamed edits and the final message", async () => {
    const t = setup({ script: [token("1.  **Constr"), { advance: 1200 }, token("ucción:** Putin"), { advance: 1200 }, token(" *dijo* `x`"), done] });
    await t.run(textUpdate("q"));
    expect(t.api.edits().map((e) => e.text)).toEqual([
      "1.  **Construcción:** Putin".replace("**Construcción:**", "<b>Construcción:</b>"),
      "1.  <b>Construcción:</b> Putin <i>dijo</i> <code>x</code>",
    ]);
    expect(t.api.edits().every((e) => e.opts?.parseMode === "HTML")).toBe(true);
  });

  it("stores the question and the answer text without the citation list", async () => {
    const t = setup({ script: [token("The answer"), cite(1, "dQw4w9WgXcQ", "V", 1), done] });
    await t.run(textUpdate("the question"));
    const conv = t.repo.conversations[0]!;
    expect(conv).toMatchObject({ userId: USER.id, workspaceId: WS1, chatRef: String(TG) });
    expect(t.repo.messages.get(conv.id)).toEqual([
      { role: "user", content: "the question" },
      { role: "assistant", content: "The answer" },
    ]);
  });

  it("sends the last 12 stored messages as history plus the question", async () => {
    const t = setup();
    const conv = await t.repo.startConversation(USER.id, WS1, String(TG));
    const stored = Array.from({ length: 14 }, (_, i) => ({ role: i % 2 === 0 ? ("user" as const) : ("assistant" as const), content: `m${i}` }));
    await t.repo.addMessages(conv, stored);
    await t.run(textUpdate("now"));
    const sent = t.brain.answer.mock.calls[0]![0].messages;
    expect(sent).toHaveLength(13);
    expect(sent.slice(0, 12)).toEqual(stored.slice(2));
    expect(sent[12]).toEqual({ role: "user", content: "now" });
  });

  it("keeps history per workspace", async () => {
    const t = setup();
    await t.run(textUpdate("in demo"));
    await t.run(callbackUpdate(`ws:${WS2}`));
    await t.run(textUpdate("in second"));
    expect(t.brain.answer.mock.calls[1]![0]).toMatchObject({ workspace_id: WS2, messages: [{ role: "user", content: "in second" }] });
  });

  it("splits answers over 4,096 characters into follow-up messages without losing text", async () => {
    const long = Array.from({ length: 700 }, (_, i) => `word${i}`).join(" ") + " <&>".repeat(300);
    const t = setup({ script: [token(long), done] });
    await t.run(textUpdate("q"));
    const parts = [t.api.edits().at(-1)!.text, ...t.sentTexts().slice(1)];
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(4096);
    const unescaped = parts.join("").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
    expect(unescaped.replace(/\s+/g, "")).toBe(long.replace(/\s+/g, ""));
    expect(t.api.sends().slice(1).every((s) => s.opts?.parseMode === "HTML")).toBe(true);
  });

  it("answers 'Still answering' to a second question while one runs, then accepts the next", async () => {
    const g = gate();
    const t = setup({ script: [token("slow"), { wait: g.promise }, done] });
    await t.send(textUpdate("one"));
    await vi.waitFor(() => expect(t.brain.answer).toHaveBeenCalledTimes(1));
    await t.send(textUpdate("two"));
    await vi.waitFor(() => expect(t.sentTexts()).toContain("Still answering your previous question…"));
    expect(t.brain.answer).toHaveBeenCalledTimes(1);
    g.open();
    await t.service.idle();
    await t.run(textUpdate("three"));
    expect(t.brain.answer).toHaveBeenCalledTimes(2);
    const conv = t.repo.conversations[0]!;
    expect(t.repo.messages.get(conv.id)!.map((m) => m.content)).toEqual(["one", "slow", "three", "slow"]);
  });

  it("rejects a question over 4,000 characters without calling the brain", async () => {
    const t = setup();
    await t.run(textUpdate("x".repeat(4001)));
    expect(t.sentTexts()).toEqual(["Your question is too long. Please keep it under 4,000 characters."]);
    expect(t.brain.answer).not.toHaveBeenCalled();
  });

  it("does not edit again when the final text equals what is already shown", async () => {
    const t = setup({ script: [token("same"), { advance: 1500 }, token("!"), done] });
    await t.run(textUpdate("q"));
    expect(t.api.edits().map((e) => e.text)).toEqual(["same!"]);
    expect(t.logs).toEqual([]);
  });
});

describe("/deep", () => {
  const USAGE =
    "Usage: /deep <question>. Deep mode searches several times for questions that compare videos or periods. It uses 3 of your daily questions.";

  it("answers with brain mode deep, costs 3, and stores the question without the command", async () => {
    const t = setup();
    await t.run(textUpdate("/deep compare 2020 and 2021"));
    const request = t.brain.answer.mock.calls[0]![0];
    expect(request.mode).toBe("deep");
    expect(request.messages.at(-1)).toEqual({ role: "user", content: "compare 2020 and 2021" });
    expect(t.quota.usage.counts.get(`${USER.id}|2026-12-17`)).toBe(3);
    expect(t.api.edits().at(-1)?.text).toBe("Hello");
    expect(t.repo.messages.get(t.repo.conversations[0]!.id)![0]).toEqual({ role: "user", content: "compare 2020 and 2021" });
  });

  it("a plain question stays standard: no mode, cost 1", async () => {
    const t = setup();
    await t.run(textUpdate("hello"));
    expect(t.brain.answer.mock.calls[0]![0]).not.toHaveProperty("mode");
    expect(t.quota.usage.counts.get(`${USER.id}|2026-12-17`)).toBe(1);
  });

  it("/deep alone replies with the usage text; nothing reaches the brain or the quota", async () => {
    const t = setup();
    await t.run(textUpdate("/deep"));
    await t.run(textUpdate("/deep   "));
    expect(t.sentTexts()).toEqual([USAGE, USAGE]);
    expect(t.brain.answer).not.toHaveBeenCalled();
    expect(t.quota.usage.consumeMessage).not.toHaveBeenCalled();
  });

  it("unlinked asks to link first; no workspace hints at /workspace", async () => {
    const u = setup({ linked: false });
    await u.run(textUpdate("/deep q"));
    expect(u.sentTexts()).toEqual([LINK_FIRST]);
    const n = setup({ workspaceId: null });
    await n.run(textUpdate("/deep q"));
    expect(n.sentTexts()).toEqual(["Choose a workspace first with /workspace."]);
    expect(n.brain.answer).not.toHaveBeenCalled();
  });

  it("with 2 questions left edits the placeholder with the deep text and the settings hint; counter unchanged", async () => {
    const t = setup();
    t.quota.usage.counts.set(`${USER.id}|2026-12-17`, 18);
    await t.run(textUpdate("/deep q"));
    expect(t.api.edits().at(-1)?.text).toBe(
      `A deep question uses 3 of your daily questions and you have 2 left. Ask a normal question or add your own key in Settings. Add your own key in Settings at ${APP_URL}.`,
    );
    expect(t.quota.usage.counts.get(`${USER.id}|2026-12-17`)).toBe(18);
    expect(t.brain.answer).not.toHaveBeenCalled();
  });

  it("ignores step events: only the final answer is shown", async () => {
    const t = setup({ script: [{ type: "step", tool: "search", input: "q" }, token("Done"), done] });
    await t.run(textUpdate("/deep q"));
    expect(t.api.edits().map((e) => e.text)).toEqual(["Done"]);
    expect(t.logs).toEqual([]);
  });
});

describe("notice events", () => {
  const MESSAGE = "Deep answers are shorter right now. Add your own API key in Settings for fuller answers.";
  const notice = (message = MESSAGE, code = "reduced"): AnswerEvent => ({ type: "notice", code, message });

  it("appends a blank line and the italic message to the final message", async () => {
    const t = setup({ script: [notice(), token("Hello"), done] });
    await t.run(textUpdate("/deep q"));
    expect(t.api.edits().at(-1)?.text).toBe(`Hello\n\n<i>${MESSAGE}</i>`);
    expect(t.api.edits().at(-1)?.opts?.parseMode).toBe("HTML");
    expect(t.repo.messages.get(t.repo.conversations[0]!.id)![1]).toEqual({ role: "assistant", content: "Hello" });
  });

  it("HTML-escapes the message and forwards unknown codes the same way", async () => {
    const t = setup({ script: [notice("a <b> & c", "future_code"), token("Hello"), done] });
    await t.run(textUpdate("q"));
    expect(t.api.edits().at(-1)?.text).toBe("Hello\n\n<i>a &lt;b&gt; &amp; c</i>");
  });

  it("goes after the citation list and onto the last part of a split answer only", async () => {
    const long = Array.from({ length: 700 }, (_, i) => `word${i}`).join(" ") + " <&>".repeat(300);
    const t = setup({ script: [notice(), token(long), done] });
    await t.run(textUpdate("q"));
    const parts = [t.api.edits().at(-1)!.text, ...t.sentTexts().slice(1)];
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(4096);
    expect(parts.at(-1)!.endsWith(`\n\n<i>${MESSAGE}</i>`)).toBe(true);
    expect(parts.slice(0, -1).some((p) => p.includes(MESSAGE))).toBe(false);
  });

  it("answers without a notice are unchanged", async () => {
    const t = setup({ script: [token("Hello"), done] });
    await t.run(textUpdate("q"));
    expect(t.api.edits().at(-1)?.text).toBe("Hello");
  });
});

describe("failures", () => {
  it("quota exceeded edits the placeholder with the gateway message and the settings hint; nothing stored", async () => {
    const t = setup();
    t.quota.usage.limits.set(USER.id, 1);
    await t.run(textUpdate("one"));
    await t.run(textUpdate("two"));
    expect(t.api.edits().at(-1)?.text).toBe(
      `You have used your 1 free questions for today. Add your own API key to keep asking. Add your own key in Settings at ${APP_URL}.`,
    );
    expect(t.brain.answer).toHaveBeenCalledTimes(1);
    expect(t.repo.messages.get(t.repo.conversations[0]!.id)).toHaveLength(2);
  });

  it("brain unavailable and brain stream errors answer with the generic apology and store nothing", async () => {
    const t = setup();
    t.brain.answer.mockRejectedValueOnce(new BrainUnavailableError("down"));
    await t.run(textUpdate("one"));
    expect(t.api.edits().at(-1)?.text).toBe(SORRY);

    const e = setup({ script: [token("partial"), { type: "error", message: "boom" } as AnswerEvent] });
    await e.run(textUpdate("two"));
    expect(e.api.edits().at(-1)?.text).toBe(SORRY);
    const stored = e.repo.messages.get(e.repo.conversations[0]?.id ?? "") ?? [];
    expect(stored).toEqual([]);
  });

  it("a thrown stream is also an apology", async () => {
    const t = setup({ script: [token("x"), { throw: new Error("reset") }] });
    await t.run(textUpdate("q"));
    expect(t.api.edits().at(-1)?.text).toBe(SORRY);
  });

  it("a workspace that is no longer owned gets a clear message", async () => {
    const t = setup({ workspaceId: FOREIGN_WS });
    await t.run(textUpdate("q"));
    expect(t.api.edits().at(-1)?.text).toBe("That workspace is no longer available. Use /workspace to choose another.");
    expect(t.brain.answer).not.toHaveBeenCalled();
  });

  it("checks ownership before touching conversations", async () => {
    const t = setup({ workspaceId: FOREIGN_WS });
    await t.run(textUpdate("q"));
    expect(t.repo.currentConversation).not.toHaveBeenCalled();
    expect(t.repo.conversations).toHaveLength(0);
    expect(t.quota.usage.consumeMessage).not.toHaveBeenCalled();
  });

  it("never logs or sends the bot token or webhook secret", async () => {
    const t = setup();
    t.brain.answer.mockRejectedValueOnce(new Error(`fetch failed for https://api.telegram.org/bot${BOT_TOKEN}/x ${SECRET}`));
    await t.run(textUpdate("q"));
    const everything = JSON.stringify([t.logs, t.api.calls]);
    expect(everything).not.toContain(BOT_TOKEN);
    expect(everything).not.toContain("SECRET-bot-token");
    expect(everything).not.toContain(SECRET);
    expect(t.logs.length).toBeGreaterThan(0);
  });
});

describe("queue and filters", () => {
  it("drops a repeated update_id", async () => {
    const t = setup();
    const u = textUpdate("hello", { updateId: 777 });
    await t.run(u);
    await t.run(u);
    expect(t.brain.answer).toHaveBeenCalledTimes(1);
    expect(t.sentTexts()).toEqual(["…"]);
  });

  it("remembers only the last 1,000 update ids", async () => {
    const t = setup({ workspaceId: null });
    await t.run(textUpdate("/help", { updateId: 1 }));
    for (let i = 2; i <= 1001; i++) await t.send(textUpdate("/help", { updateId: i }));
    await t.service.idle();
    const before = t.api.sends().length;
    await t.run(textUpdate("/help", { updateId: 1 })); // evicted -> processed again
    expect(t.api.sends().length).toBe(before + 1);
    await t.run(textUpdate("/help", { updateId: 1001 })); // still remembered
    expect(t.api.sends().length).toBe(before + 1);
  });

  it("processes one chat's updates in order, one at a time, while other chats proceed", async () => {
    const t = setup({ linked: true });
    const other = 6002;
    t.repo.links.set("u2", { userId: "u2", email: "u2@x", username: null, workspaceId: null, telegramUserId: other, linked_at: "x" });
    const g = gate();
    t.api.gateSend = (chatId) => (chatId === TG && t.api.sends().length === 0 ? g.promise : undefined);
    await t.send(textUpdate("/help", { chatId: TG }));
    await t.send(textUpdate("/new", { chatId: TG }));
    await t.send(textUpdate("/help", { chatId: other }));
    await vi.waitFor(() => expect(t.api.sends().filter((s) => s.chatId === other)).toHaveLength(1));
    expect(t.api.sends().filter((s) => s.chatId === TG)).toHaveLength(0);
    expect(t.repo.startConversation).not.toHaveBeenCalled();
    g.open();
    await t.service.idle();
    expect(t.api.sends().filter((s) => s.chatId === TG).map((s) => s.text)).toEqual([HELP, "Started a new conversation."]);
  });

  it("answers 200 before the answer finishes", async () => {
    const g = gate();
    const t = setup({ script: [token("x"), { wait: g.promise }, done] });
    await t.send(textUpdate("q")); // send() already asserted 200
    expect(t.api.edits()).toHaveLength(0);
    g.open();
    await t.service.idle();
    expect(t.api.edits()).toHaveLength(1);
  });

  it("replies once to a group chat and does nothing else", async () => {
    const t = setup();
    await t.run(textUpdate("hello", { chatType: "group", chatId: -100 }));
    await t.run(textUpdate("/help", { chatType: "supergroup", chatId: -100 }));
    await t.run(callbackUpdate(`ws:${WS2}`, { chatType: "group", chatId: -100 }));
    expect(t.sentTexts()).toEqual(["I only work in private chats."]);
    expect(t.api.calls.filter((c) => c.kind === "callback")).toEqual([{ kind: "callback", id: expect.any(String), text: undefined }]);
    expect(t.api.sends()[0]?.chatId).toBe(-100);
    expect(t.brain.answer).not.toHaveBeenCalled();
    expect(t.repo.links.get(USER.id)?.workspaceId).toBe(WS1);
  });

  it("survives a handler failure and keeps processing the chat", async () => {
    const t = setup();
    (t.repo.findLink as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error(`db down ${BOT_TOKEN}`));
    await t.run(textUpdate("/help"));
    await t.run(textUpdate("/help"));
    expect(t.sentTexts()).toEqual([HELP]);
    expect(JSON.stringify(t.logs)).not.toContain(BOT_TOKEN);
  });

  it("ignores updates it does not handle", async () => {
    const t = setup();
    await t.run({ update_id: 5, edited_message: { message_id: 1, date: 1, chat: { id: TG, type: "private" }, text: "x" } });
    expect(t.api.calls).toEqual([]);
  });
});

describe("webhook registration", () => {
  it("calls setWebhook with the URL and secret", async () => {
    const t = setup();
    await t.service.registerWebhook(`${APP_URL}/v1/telegram/webhook`, SECRET);
    expect(t.api.webhooks).toEqual([{ url: `${APP_URL}/v1/telegram/webhook`, secretToken: SECRET }]);
  });
});
