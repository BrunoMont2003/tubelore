import { createHash, randomBytes } from "node:crypto";
import { Bot } from "grammy";
import type { BotConfig, Context } from "grammy";
import type { Citation } from "../adapters/types.js";
import type { AnswerFailure, AnswerService } from "../answer.js";
import type { WorkspaceRepository } from "../repository.js";
import type { TelegramApi } from "./api.js";
import { MAX_MESSAGE_CHARS, buildFinalParts, escapeHtml, htmlParts } from "./format.js";
import type { TelegramRepository } from "./repository.js";

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
  /** Calls `fn` every `ms` until the returned function is called. */
  repeat(ms: number, fn: () => void): () => void;
}

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  repeat: (ms, fn) => {
    const id = setInterval(fn, ms);
    return () => clearInterval(id);
  },
};

export interface TelegramServiceDeps {
  token: string;
  botUsername: string;
  api: TelegramApi;
  repo: TelegramRepository;
  workspaces: Pick<WorkspaceRepository, "listWorkspaces" | "workspaceExists">;
  answers: AnswerService;
  /** Public origin of the web app, used in replies that point to Settings. */
  appUrl: string;
  clock?: Clock;
  now?: () => Date;
  /** Extra secrets (the webhook secret) to scrub from log lines, besides the bot token. */
  secrets?: string[];
  /** Receives one line per problem; never the token or a secret. */
  log?: (line: string) => void;
}

export interface TelegramService {
  /** Queues an update for background handling; false when the payload is not an update. Never throws. */
  handleUpdate(update: unknown): boolean;
  /** Resolves when the queued updates and running answers have finished (tests, shutdown). */
  idle(): Promise<void>;
  registerWebhook(url: string, secretToken: string): Promise<void>;
}

/** Deep-link tokens are stored as SHA-256 hex; the token itself only travels in the t.me link. */
export const hashLinkToken = (token: string) => createHash("sha256").update(token).digest("hex");
export const newLinkToken = () => randomBytes(32).toString("base64url");

export const HISTORY_MESSAGES = 12;
const MAX_QUESTION_CHARS = 4000;
const MIN_EDIT_INTERVAL_MS = 1000;
/** Telegram clears the typing indicator after ~5 s. */
const TYPING_INTERVAL_MS = 4000;
const SEEN_UPDATES = 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const HELP =
  "I answer questions about the videos in your TubeLore workspace. Just send me a question.\n\n" +
  "/workspace - choose the workspace I answer from\n" +
  "/new - start a new conversation\n" +
  "/deep <question> — deeper answer for multi-step questions (uses 3 questions)\n" +
  "/help - show this message";
const DEEP_USAGE =
  "Usage: /deep <question>. Deep mode searches several times for questions that compare videos or periods. It uses 3 of your daily questions.";
const SORRY = "Sorry, I could not answer that. Please try again.";
const NEEDS_WORKSPACE = "Choose a workspace first with /workspace.";
const INVALID_LINK = "This link is invalid or has expired. Create a new one in Settings.";

export function createTelegramService(deps: TelegramServiceDeps): TelegramService {
  const { api, repo, workspaces, answers, appUrl } = deps;
  const clock = deps.clock ?? realClock;
  const now = deps.now ?? (() => new Date());
  const logLine = deps.log ?? ((line: string) => console.error(line));

  const redact = (text: string) => [deps.token, ...(deps.secrets ?? [])].reduce((t, secret) => (secret ? t.split(secret).join("***") : t), text);
  const log = (what: string, err: unknown) => {
    const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    logLine(redact(`telegram: ${what}: ${detail}`).slice(0, 500));
  };

  const linkFirst = `Link your TubeLore account first: open Settings at ${appUrl} and choose Connect Telegram.`;
  const inflight = new Set<number>();
  const detached = new Set<Promise<void>>();
  const tails = new Map<number, Promise<void>>();
  const seen = new Set<number>();
  const notified = new Set<number>();

  // grammY does the update routing; replies go through the injected API so tests need no network.
  // Only `id` and `username` matter for routing (commands addressed as /cmd@bot), so no getMe call is needed.
  const botInfo = { id: Number(deps.token.split(":")[0]) || 0, is_bot: true, first_name: "TubeLore", username: deps.botUsername };
  const bot = new Bot(deps.token, { botInfo: botInfo as unknown as BotConfig<Context>["botInfo"] });

  const reply = (chatId: number, text: string) => api.sendMessage(chatId, text);

  async function startLink(ctx: Context, chatId: number, rawToken: string) {
    const consumed = await repo.consumeLinkToken(hashLinkToken(rawToken), now());
    if (!consumed) return void (await reply(chatId, INVALID_LINK));
    const owned = await workspaces.listWorkspaces(consumed.userId);
    const first = owned[0] ?? null;
    const outcome = await repo.linkAccount({
      userId: consumed.userId,
      telegramUserId: ctx.from!.id,
      username: ctx.from!.username ?? null,
      workspaceId: first?.id ?? null,
    });
    if (outcome === "taken") {
      return void (await reply(chatId, "This Telegram account is already linked to another TubeLore account."));
    }
    await reply(
      chatId,
      first
        ? `Linked to ${consumed.email}. Answering from workspace ${first.name}. Ask me anything, or use /workspace to switch.`
        : `Linked to ${consumed.email}. You have no workspaces yet: create one on the web, then use /workspace to choose it.`,
    );
  }

  bot.use(async (ctx, next) => {
    const chat = ctx.chat;
    if (!chat || chat.type === "private") return next();
    // Clear the client's spinner; nothing else happens for buttons outside private chats.
    if (ctx.callbackQuery) await api.answerCallbackQuery(ctx.callbackQuery.id).catch(() => {});
    // Anything outside a private chat: say so once per chat and do nothing else.
    if (ctx.message && !notified.has(chat.id)) {
      if (notified.size >= SEEN_UPDATES) notified.clear();
      notified.add(chat.id);
      await reply(chat.id, "I only work in private chats.");
    }
  });

  bot.command("start", async (ctx) => {
    const chatId = ctx.chat.id;
    const token = ctx.match.trim();
    if (token) return startLink(ctx, chatId, token);
    const link = await repo.findLink(ctx.from!.id);
    await reply(chatId, link ? HELP : linkFirst);
  });

  bot.command("help", async (ctx) => {
    const link = await repo.findLink(ctx.from!.id);
    await reply(ctx.chat.id, link ? HELP : linkFirst);
  });

  bot.command("workspace", async (ctx) => {
    const link = await repo.findLink(ctx.from!.id);
    if (!link) return void (await reply(ctx.chat.id, linkFirst));
    const owned = await workspaces.listWorkspaces(link.userId);
    if (owned.length === 0) return void (await reply(ctx.chat.id, "Create a workspace on the web first."));
    await api.sendMessage(ctx.chat.id, "Choose a workspace:", {
      keyboard: owned.map((w) => [{ text: w.name, data: `ws:${w.id}` }]),
    });
  });

  bot.command("new", async (ctx) => {
    const link = await repo.findLink(ctx.from!.id);
    if (!link) return void (await reply(ctx.chat.id, linkFirst));
    if (!link.workspaceId) return void (await reply(ctx.chat.id, NEEDS_WORKSPACE));
    await repo.startConversation(link.userId, link.workspaceId, String(ctx.chat.id));
    await reply(ctx.chat.id, "Started a new conversation.");
  });

  bot.on("callback_query:data", async (ctx) => {
    const chatId = ctx.chat?.id;
    const data = ctx.callbackQuery.data;
    if (chatId === undefined || !data.startsWith("ws:")) return void (await api.answerCallbackQuery(ctx.callbackQuery.id));
    const link = await repo.findLink(ctx.from.id);
    if (!link) {
      await api.answerCallbackQuery(ctx.callbackQuery.id);
      return void (await reply(chatId, linkFirst));
    }
    // Ownership is re-checked here: the button data is client-controlled.
    const id = data.slice(3);
    const target = UUID_RE.test(id) ? (await workspaces.listWorkspaces(link.userId)).find((w) => w.id === id) : undefined;
    if (!target) return void (await api.answerCallbackQuery(ctx.callbackQuery.id, "Workspace not found"));
    await repo.setActiveWorkspace(link.userId, target.id);
    await api.answerCallbackQuery(ctx.callbackQuery.id);
    await reply(chatId, `Now answering from ${target.name}.`);
  });

  bot.on("message", async (ctx, next) => {
    if (ctx.message.text !== undefined) return next();
    const link = await repo.findLink(ctx.from.id);
    await reply(ctx.chat.id, link ? "I can only answer text questions." : linkFirst);
  });

  /** Shared by plain questions and `/deep`: checks, placeholder, then the detached streaming answer. */
  async function ask(ctx: Context, text: string, deep: boolean) {
    const chatId = ctx.chat!.id;
    const link = await repo.findLink(ctx.from!.id);
    if (!link) return void (await reply(chatId, linkFirst));
    if (deep && text === "") return void (await reply(chatId, DEEP_USAGE));
    if (inflight.has(chatId)) return void (await reply(chatId, "Still answering your previous question…"));
    if (!link.workspaceId) return void (await reply(chatId, NEEDS_WORKSPACE));
    if (text.length > MAX_QUESTION_CHARS) {
      return void (await reply(chatId, "Your question is too long. Please keep it under 4,000 characters."));
    }

    // The answer runs outside the per-chat queue so later updates of this chat (/new, /workspace,
    // "Still answering") are handled while it streams.
    inflight.add(chatId);
    let placeholder: { message_id: number };
    try {
      await api.sendChatAction(chatId, "typing").catch(() => {});
      placeholder = await api.sendMessage(chatId, "…");
    } catch (err) {
      inflight.delete(chatId);
      throw err;
    }
    const job: Promise<void> = answer(chatId, link.userId, link.workspaceId, text, placeholder.message_id, deep)
      .catch((err) => log("answer failed", err))
      .finally(() => {
        inflight.delete(chatId);
        detached.delete(job);
      });
    detached.add(job);
  }

  bot.command("deep", (ctx) => ask(ctx, ctx.match.trim(), true));

  bot.on("message:text", async (ctx) => {
    const text = ctx.message.text;
    if (text.startsWith("/")) return void (await reply(ctx.chat.id, (await repo.findLink(ctx.from.id)) ? HELP : linkFirst));
    await ask(ctx, text, false);
  });

  /** Edits, treating "message is not modified" (and any other edit failure while streaming) as non-fatal. */
  async function safeEdit(chatId: number, messageId: number, text: string, html: boolean) {
    try {
      await api.editMessageText(chatId, messageId, text, html ? { parseMode: "HTML" } : undefined);
      return true;
    } catch (err) {
      if (!/message is not modified/i.test(err instanceof Error ? err.message : String(err))) log("edit failed", err);
      return false;
    }
  }

  const failureText = (failure: AnswerFailure): string => {
    switch (failure.status) {
      case 404:
        return "That workspace is no longer available. Use /workspace to choose another.";
      case 429:
        return `${failure.body.message} Add your own key in Settings at ${appUrl}.`;
      case 500:
        return failure.body.message;
      case 502:
        return SORRY;
    }
  };

  async function answer(chatId: number, userId: string, workspaceId: string, question: string, messageId: number, deep: boolean) {
    const upstream = new AbortController();
    let shown = "…";
    let lastEditAt = clock.now();
    const fail = async (text: string) => void (await safeEdit(chatId, messageId, text, false));
    let stopTyping: (() => void) | null = clock.repeat(TYPING_INTERVAL_MS, () => void api.sendChatAction(chatId, "typing").catch(() => {}));
    const endTyping = () => {
      stopTyping?.();
      stopTyping = null;
    };
    try {
      // Ownership first: a workspace the user lost must not get a conversation row.
      if (!(await workspaces.workspaceExists(userId, workspaceId))) return await fail(failureText({ status: 404, body: { error: "workspace_not_found", message: "" } }));
      const conversationId = await repo.currentConversation(userId, workspaceId, String(chatId));
      const history = await repo.recentMessages(conversationId, HISTORY_MESSAGES);
      const result = await answers.answer(
        userId,
        workspaceId,
        [...history.map((m) => ({ role: m.role, content: m.content.slice(0, MAX_QUESTION_CHARS) })), { role: "user", content: question }],
        upstream.signal,
        { deep },
      );
      if (!result.ok) return await fail(failureText(result));

      let text = "";
      const citations: Citation[] = [];
      let notice = "";
      for await (const event of result.events) {
        if (event.type === "error") return await fail(SORRY);
        if (event.type === "citation") citations.push(event.citation);
        if (event.type === "notice") notice = event.message.trim();
        if (event.type !== "token") continue;
        endTyping();
        text += event.text;
        if (clock.now() - lastEditAt < MIN_EDIT_INTERVAL_MS) continue;
        const preview = htmlParts(text.trim())[0] ?? "";
        if (preview === "" || preview === shown) continue;
        if (await safeEdit(chatId, messageId, preview, true)) shown = preview;
        lastEditAt = clock.now();
      }
      if (text.trim() === "") return await fail(SORRY);

      const finalParts = buildFinalParts(text, citations);
      if (notice !== "") {
        const line = `<i>${escapeHtml(notice)}</i>`;
        const withNotice = `${finalParts.at(-1)}\n\n${line}`;
        if (withNotice.length <= MAX_MESSAGE_CHARS) finalParts[finalParts.length - 1] = withNotice;
        else finalParts.push(line.slice(0, MAX_MESSAGE_CHARS));
      }
      const [first = "", ...rest] = finalParts;
      if (first !== shown) {
        const wait = MIN_EDIT_INTERVAL_MS - (clock.now() - lastEditAt);
        if (wait > 0) await clock.sleep(wait);
        if (!(await safeEdit(chatId, messageId, first, true)) && first.length <= MAX_MESSAGE_CHARS) {
          await api.sendMessage(chatId, first, { parseMode: "HTML" }).catch((err) => log("send failed", err));
        }
      }
      for (const part of rest) await api.sendMessage(chatId, part, { parseMode: "HTML" });
      await repo.addMessages(conversationId, [
        { role: "user", content: question },
        { role: "assistant", content: text.trim() },
      ]);
    } catch (err) {
      log("answer error", err);
      await fail(SORRY);
    } finally {
      endTyping();
      upstream.abort();
    }
  }

  function chatOf(update: Record<string, any>): number | null {
    const id = update.message?.chat?.id ?? update.callback_query?.message?.chat?.id ?? update.callback_query?.from?.id;
    return typeof id === "number" ? id : null;
  }

  return {
    handleUpdate(update) {
      if (typeof update !== "object" || update === null) return false;
      const u = update as Record<string, any>;
      if (typeof u.update_id !== "number") return false;
      if (seen.has(u.update_id)) return true;
      seen.add(u.update_id);
      if (seen.size > SEEN_UPDATES) seen.delete(seen.values().next().value as number);

      const chat = chatOf(u);
      if (chat === null) return true;
      const previous = tails.get(chat) ?? Promise.resolve();
      const next: Promise<void> = previous
        .then(() => bot.handleUpdate(update as Parameters<Bot["handleUpdate"]>[0]))
        .catch((err) => log("update failed", err instanceof Error && "error" in err ? (err as { error: unknown }).error : err))
        .finally(() => {
          if (tails.get(chat) === next) tails.delete(chat);
        });
      tails.set(chat, next);
      return true;
    },
    async idle() {
      // Answers start from queued updates, so settle until nothing is left.
      while (tails.size > 0 || detached.size > 0) await Promise.all([...tails.values(), ...detached]);
    },
    registerWebhook: (url, secretToken) => api.setWebhook({ url, secretToken }),
  };
}
