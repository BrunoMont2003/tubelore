import { createHash } from "node:crypto";
import { vi } from "vitest";
import type { AnswerEvent, ChatMessage } from "../src/adapters/types.js";
import type { BrainClient } from "../src/brain/client.js";
import type { TelegramApi, SendOptions } from "../src/telegram/api.js";
import type { LinkedAccount, TelegramRepository, TelegramStatus } from "../src/telegram/repository.js";
import type { Clock } from "../src/telegram/service.js";

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export type ApiCall =
  | { kind: "send"; chatId: number; messageId: number; text: string; opts?: SendOptions; at: number }
  | { kind: "edit"; chatId: number; messageId: number; text: string; opts?: SendOptions; at: number }
  | { kind: "action"; chatId: number; action: string }
  | { kind: "callback"; id: string; text?: string };

export class FakeClock implements Clock {
  t = 1_000_000;
  private timers: { every: number; next: number; fn: () => void; stopped: boolean }[] = [];
  now = () => this.t;
  /** Moves time forward, firing repeating timers at each due instant. */
  advance = (ms: number) => {
    const target = this.t + ms;
    for (;;) {
      const due = this.timers.filter((x) => !x.stopped && x.next <= target).sort((a, b) => a.next - b.next)[0];
      if (!due) break;
      this.t = due.next;
      due.next += due.every;
      due.fn();
    }
    this.t = target;
  };
  sleep = async (ms: number) => {
    this.advance(ms);
  };
  repeat = (ms: number, fn: () => void) => {
    const timer = { every: ms, next: this.t + ms, fn, stopped: false };
    this.timers.push(timer);
    return () => {
      timer.stopped = true;
    };
  };
  /** Repeating timers that were started and not stopped. */
  active = () => this.timers.filter((x) => !x.stopped).length;
}

export interface FakeApi extends TelegramApi {
  calls: ApiCall[];
  texts: Map<string, string>;
  sends: () => Extract<ApiCall, { kind: "send" }>[];
  edits: () => Extract<ApiCall, { kind: "edit" }>[];
  webhooks: { url: string; secretToken: string }[];
  /** When set, the next sendMessage waits for it (to test serialization). */
  gateSend: ((chatId: number) => Promise<void> | undefined) | null;
}

/** Records every Bot API call; like Telegram, editing to identical text is an error. */
export function fakeApi(clock: FakeClock): FakeApi {
  let nextId = 100;
  const calls: ApiCall[] = [];
  const texts = new Map<string, string>();
  const api: FakeApi = {
    calls,
    texts,
    webhooks: [],
    gateSend: null,
    sends: () => calls.filter((c): c is Extract<ApiCall, { kind: "send" }> => c.kind === "send"),
    edits: () => calls.filter((c): c is Extract<ApiCall, { kind: "edit" }> => c.kind === "edit"),
    async sendMessage(chatId, text, opts) {
      await api.gateSend?.(chatId);
      const messageId = nextId++;
      calls.push({ kind: "send", chatId, messageId, text, opts, at: clock.t });
      texts.set(`${chatId}:${messageId}`, text);
      return { message_id: messageId };
    },
    async editMessageText(chatId, messageId, text, opts) {
      if (texts.get(`${chatId}:${messageId}`) === text) {
        throw new Error("Bad Request: message is not modified: specified new message content and reply markup are exactly the same");
      }
      calls.push({ kind: "edit", chatId, messageId, text, opts, at: clock.t });
      texts.set(`${chatId}:${messageId}`, text);
    },
    async sendChatAction(chatId, action) {
      calls.push({ kind: "action", chatId, action });
    },
    async answerCallbackQuery(id, text) {
      calls.push({ kind: "callback", id, text });
    },
    async setWebhook(input) {
      api.webhooks.push(input);
    },
  };
  return api;
}

export interface FakeTelegramRepo extends TelegramRepository {
  links: Map<string, LinkedAccount & { telegramUserId: number; linked_at: string }>;
  tokens: Map<string, { userId: string; email: string; expiresAt: Date }>;
  conversations: { id: string; userId: string; workspaceId: string; chatRef: string }[];
  messages: Map<string, ChatMessage[]>;
  users: Map<string, string>;
}

export function fakeTelegramRepo(workspaceNames: Record<string, string> = {}): FakeTelegramRepo {
  let seq = 0;
  const repo: FakeTelegramRepo = {
    links: new Map(),
    tokens: new Map(),
    conversations: [],
    messages: new Map(),
    users: new Map(),
    findLink: vi.fn(async (telegramUserId) => {
      for (const l of repo.links.values()) if (l.telegramUserId === telegramUserId) return { ...l };
      return null;
    }),
    consumeLinkToken: vi.fn(async (hash, now) => {
      const t = repo.tokens.get(hash);
      if (!t) return null;
      repo.tokens.delete(hash);
      return t.expiresAt > now ? { userId: t.userId, email: t.email } : null;
    }),
    linkAccount: vi.fn(async (input) => {
      for (const l of repo.links.values()) if (l.telegramUserId === input.telegramUserId && l.userId !== input.userId) return "taken";
      repo.links.set(input.userId, {
        userId: input.userId,
        email: repo.users.get(input.userId) ?? "",
        username: input.username,
        workspaceId: input.workspaceId,
        telegramUserId: input.telegramUserId,
        linked_at: "2026-12-17T10:00:00.000Z",
      });
      return "linked";
    }),
    setActiveWorkspace: vi.fn(async (userId, workspaceId) => {
      const l = repo.links.get(userId);
      if (l) l.workspaceId = workspaceId;
    }),
    getStatus: vi.fn(async (userId): Promise<TelegramStatus | null> => {
      const l = repo.links.get(userId);
      if (!l) return null;
      const name = l.workspaceId ? workspaceNames[l.workspaceId] : undefined;
      return {
        username: l.username,
        linked_at: l.linked_at,
        workspace: l.workspaceId && name ? { id: l.workspaceId, name } : null,
      };
    }),
    createLinkToken: vi.fn(async (userId, hash, expiresAt) => {
      for (const [h, t] of repo.tokens) if (t.userId === userId) repo.tokens.delete(h);
      repo.tokens.set(hash, { userId, email: repo.users.get(userId) ?? "", expiresAt });
    }),
    unlink: vi.fn(async (userId) => void repo.links.delete(userId)),
    currentConversation: vi.fn(async (userId, workspaceId, chatRef) => {
      const found = [...repo.conversations]
        .reverse()
        .find((c) => c.userId === userId && c.workspaceId === workspaceId && c.chatRef === chatRef);
      return found ? found.id : repo.startConversation(userId, workspaceId, chatRef);
    }),
    startConversation: vi.fn(async (userId, workspaceId, chatRef) => {
      const id = `conv-${++seq}`;
      repo.conversations.push({ id, userId, workspaceId, chatRef });
      repo.messages.set(id, []);
      return id;
    }),
    recentMessages: vi.fn(async (conversationId, limit) => (repo.messages.get(conversationId) ?? []).slice(-limit)),
    addMessages: vi.fn(async (conversationId, messages) => {
      repo.messages.set(conversationId, [...(repo.messages.get(conversationId) ?? []), ...messages]);
    }),
  };
  return repo;
}

export type Step = AnswerEvent | { advance: number } | { wait: Promise<void> } | { throw: Error };

/** A brain whose stream plays a script: events, clock advances, gates and failures. */
export function scriptedBrain(clock: FakeClock, script: Step[]) {
  const answer = vi.fn<BrainClient["answer"]>(async () =>
    (async function* () {
      for (const step of script) {
        if ("type" in step) yield step;
        else if ("advance" in step) clock.advance(step.advance);
        else if ("wait" in step) await step.wait;
        else throw step.throw;
      }
    })(),
  );
  return { answer, checkKey: vi.fn<BrainClient["checkKey"]>(async () => ({ ok: true as const })) };
}

export const token = (text: string): AnswerEvent => ({ type: "token", text });
export const done: AnswerEvent = { type: "done", dropped_citations: 0, retrieved: 3, usage: {} };
export const cite = (n: number, id: string, title: string, start_s: number): AnswerEvent => ({
  type: "citation",
  citation: { n, video_youtube_id: id, title, quote: "q", start_s, url: `https://youtu.be/${id}?t=${start_s}` },
});

export function gate() {
  let open!: () => void;
  const promise = new Promise<void>((r) => (open = r));
  return { promise, open };
}

interface UpdateOpts {
  updateId?: number;
  chatId?: number;
  fromId?: number;
  username?: string;
  chatType?: "private" | "group" | "supergroup";
}

let autoId = 1000;

export function textUpdate(text: string, o: UpdateOpts = {}) {
  const chatId = o.chatId ?? 5001;
  const cmd = /^\/\S+/.exec(text);
  return {
    update_id: o.updateId ?? autoId++,
    message: {
      message_id: autoId++,
      date: 1_700_000_000,
      chat: { id: chatId, type: o.chatType ?? "private" },
      from: { id: o.fromId ?? chatId, is_bot: false, first_name: "Ana", username: o.username ?? "ana_tg" },
      text,
      ...(cmd ? { entities: [{ type: "bot_command", offset: 0, length: cmd[0].length }] } : {}),
    },
  };
}

export function callbackUpdate(data: string, o: UpdateOpts = {}) {
  const chatId = o.chatId ?? 5001;
  return {
    update_id: o.updateId ?? autoId++,
    callback_query: {
      id: `cb-${autoId++}`,
      chat_instance: "ci",
      from: { id: o.fromId ?? chatId, is_bot: false, first_name: "Ana", username: o.username ?? "ana_tg" },
      message: { message_id: 7, date: 1_700_000_000, chat: { id: chatId, type: o.chatType ?? "private" }, text: "pick" },
      data,
    },
  };
}
