import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createAnswerService } from "../src/answer.js";
import type { AuthGateway, AuthUser } from "../src/auth.js";
import { createPgRepository } from "../src/repository.js";
import { createPgTelegramRepository } from "../src/telegram/repository.js";
import { createTelegramService } from "../src/telegram/service.js";
import { createPgUsageRepository } from "../src/usage.js";
import { NOW, quotaDeps } from "./fakes.js";
import { FakeClock, fakeApi, scriptedBrain, sha256, textUpdate, done, token } from "./telegram-fakes.js";

// Runs against a migrated Postgres (CI node job, or `make migrate` locally); skipped otherwise.
const url = process.env.DATABASE_URL_TEST;
const DOMAIN = "@telegram-verifier-db-test.example.com";
const APP_URL = "https://app.example.com";
const BOT_TOKEN = "123456:VERIFIER-bot-token_value";
const SECRET = "Hook-Secret_123";
const HEADER = "x-telegram-bot-api-secret-token";
const TG_A = 9_200_000_001;
const TG_B = 9_200_000_002;
const one = <T>(rows: T[]): T => rows[0]!;

const LINK_FIRST = `Link your TubeLore account first: open Settings at ${APP_URL} and choose Connect Telegram.`;
const GONE = "That workspace is no longer available. Use /workspace to choose another.";

describe.skipIf(!url)("telegram bot end to end on the real schema", () => {
  const sql = postgres(url!, { max: 2 });
  const workspaceRepo = createPgRepository(url!);
  const telegramRepo = createPgTelegramRepository(url!);
  const usage = createPgUsageRepository(url!);
  const users = new Map<string, AuthUser>();
  const auth: AuthGateway = {
    handler: async () => new Response(null, { status: 404 }),
    getUser: async (headers) => users.get(headers.get("x-test-user") ?? "") ?? null,
  };

  let a = "";
  let other = "";
  let ws = "";
  let clock: FakeClock;
  let api: ReturnType<typeof fakeApi>;
  let brain: ReturnType<typeof scriptedBrain>;
  let service: ReturnType<typeof createTelegramService>;
  let app: ReturnType<typeof createApp>;

  const cleanup = async () => {
    const found = await sql<{ id: string }[]>`select id from users where email like ${"%" + DOMAIN}`;
    const ids = found.map((u) => u.id);
    await sql`delete from daily_usage where user_id = any(${ids}::uuid[])`;
    await sql`delete from workspaces where owner_id = any(${ids}::uuid[])`;
    await sql`delete from users where email like ${"%" + DOMAIN}`;
  };
  const mkUser = async (name: string) => {
    const email = name + DOMAIN;
    const id = one(await sql<{ id: string }[]>`insert into users (email, name) values (${email}, ${name}) returning id`).id;
    users.set(name, { id, email, name });
    return id;
  };
  /** Row counts of every table the bot may write, for the users of this file. */
  const snapshot = async () => {
    const ids = [a, other];
    const count = async (rows: Promise<{ n: number }[]>) => one(await rows).n;
    return {
      links: await count(sql`select count(*)::int n from telegram_links where user_id = any(${ids}::uuid[])`),
      tokens: await count(sql`select count(*)::int n from link_tokens where user_id = any(${ids}::uuid[])`),
      conversations: await count(sql`select count(*)::int n from conversations where user_id = any(${ids}::uuid[])`),
      messages: await count(
        sql`select count(*)::int n from messages where conversation_id in (select id from conversations where user_id = any(${ids}::uuid[]))`,
      ),
      used: await count(sql`select coalesce(sum(messages), 0)::int n from daily_usage where user_id = any(${ids}::uuid[])`),
    };
  };
  const hook = (update: unknown, headers: Record<string, string>, path = "/v1/telegram/webhook") =>
    app.request(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(update) });
  const run = async (update: unknown) => {
    const res = await hook(update, { [HEADER]: SECRET });
    expect(res.status).toBe(200);
    await service.idle();
  };
  const link = async () => {
    await sql`delete from telegram_links where user_id = ${a}`;
    await sql`insert into telegram_links (user_id, telegram_user_id, username, workspace_id) values (${a}, ${TG_A}, 'a_tg', ${ws})`;
  };
  const texts = () => api.sends().map((s) => s.text);

  beforeAll(async () => {
    await cleanup();
    a = await mkUser("a");
    other = await mkUser("other");
    ws = one(await sql<{ id: string }[]>`insert into workspaces (name, owner_id) values ('Verifier', ${a}) returning id`).id;
  });
  afterAll(async () => {
    await cleanup();
    await workspaceRepo.close();
    await telegramRepo.close();
    await usage.close();
    await sql.end();
  });

  beforeEach(async () => {
    await sql`delete from telegram_links where user_id = any(${[a, other]}::uuid[])`;
    await sql`delete from link_tokens where user_id = any(${[a, other]}::uuid[])`;
    await sql`delete from conversations where user_id = any(${[a, other]}::uuid[])`;
    await sql`delete from daily_usage where user_id = any(${[a, other]}::uuid[])`;
    await sql`update workspaces set owner_id = ${a} where id = ${ws}`;
    clock = new FakeClock();
    api = fakeApi(clock);
    brain = scriptedBrain(clock, [token("Hello"), done]);
    const answers = createAnswerService({ repo: workspaceRepo, brain, usage, dailyLimit: 20, cipher: null, now: () => NOW });
    service = createTelegramService({
      token: BOT_TOKEN,
      botUsername: "tubelore_bot",
      api,
      repo: telegramRepo,
      workspaces: workspaceRepo,
      answers,
      appUrl: APP_URL,
      clock,
      now: () => NOW,
      secrets: [SECRET],
      log: () => {},
    });
    app = createApp({
      ...quotaDeps(),
      usage,
      auth,
      repo: workspaceRepo,
      brain,
      trustedOrigin: APP_URL,
      corsOrigin: APP_URL,
      telegram: { botUsername: "tubelore_bot", webhookSecret: SECRET, repo: telegramRepo, service },
    });
  });

  it.each([
    ["missing", {}, "/v1/telegram/webhook"],
    ["empty", { [HEADER]: "" }, "/v1/telegram/webhook"],
    ["wrong", { [HEADER]: "nope" }, "/v1/telegram/webhook"],
    ["upper-cased", { [HEADER]: SECRET.toUpperCase() }, "/v1/telegram/webhook"],
    ["extra char", { [HEADER]: SECRET + "x" }, "/v1/telegram/webhook"],
    ["bearer", { authorization: `Bearer ${SECRET}`, [HEADER]: `Bearer ${SECRET}` }, "/v1/telegram/webhook"],
    ["query string only", {}, `/v1/telegram/webhook?${HEADER}=${SECRET}&secret=${SECRET}`],
  ])("%s secret -> 401, no DB writes, no API calls, no brain calls", async (_name, headers, path) => {
    await link();
    const before = await snapshot();
    const res = await hook(textUpdate("what is this?", { chatId: TG_A, fromId: TG_A }), headers, path);
    await service.idle();
    expect(res.status).toBe(401);
    expect(await snapshot()).toEqual(before);
    expect(api.calls).toEqual([]);
    expect(brain.answer).not.toHaveBeenCalled();
  });

  it("two Telegram accounts racing one link token: exactly one link, only the sha256 is stored", async () => {
    const res = await app.request("/v1/me/telegram/link", { method: "POST", headers: { "x-test-user": "a", origin: APP_URL } });
    expect(res.status).toBe(201);
    const { url: deepLink } = (await res.json()) as { url: string };
    const raw = new URL(deepLink).searchParams.get("start")!;
    expect(raw).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const stored = await sql<{ token_hash: string }[]>`select token_hash from link_tokens where user_id = ${a}`;
    expect(stored.map((r) => r.token_hash)).toEqual([sha256(raw)]);
    expect(await sql`select 1 from link_tokens where token_hash = ${raw}`).toHaveLength(0);

    await Promise.all([
      hook(textUpdate(`/start ${raw}`, { chatId: TG_A, fromId: TG_A, username: "first" }), { [HEADER]: SECRET }),
      hook(textUpdate(`/start ${raw}`, { chatId: TG_B, fromId: TG_B, username: "second" }), { [HEADER]: SECRET }),
    ]);
    await service.idle();

    const links = await sql<{ telegram_user_id: string }[]>`select telegram_user_id from telegram_links where user_id = ${a}`;
    expect(links).toHaveLength(1);
    expect(await sql`select 1 from link_tokens where user_id = ${a}`).toHaveLength(0);
    const linked = texts().filter((t) => t.startsWith("Linked to "));
    const invalid = texts().filter((t) => t === "This link is invalid or has expired. Create a new one in Settings.");
    expect(linked).toHaveLength(1);
    expect(invalid).toHaveLength(1);
    expect(JSON.stringify(api.calls)).not.toContain(raw);
  });

  it("group chats never answer, link or count quota; one notice per chat", async () => {
    await link();
    const before = await snapshot();
    const group = { chatType: "group" as const, chatId: -4242, fromId: TG_A };
    await run(textUpdate("hello?", group));
    await run(textUpdate("/start sometoken", group));
    await run(textUpdate("another question", group));
    expect(texts()).toEqual(["I only work in private chats."]);
    expect(api.sends()[0]?.chatId).toBe(-4242);
    expect(brain.answer).not.toHaveBeenCalled();
    expect(await snapshot()).toEqual(before);

    await run(textUpdate("hi", { chatType: "supergroup", chatId: -9999, fromId: TG_A }));
    expect(texts()).toEqual(["I only work in private chats.", "I only work in private chats."]);
  });

  it("a workspace reassigned to another owner: clear message, no brain call, no quota, no conversation row", async () => {
    await link();
    await sql`update workspaces set owner_id = ${other} where id = ${ws}`;
    const before = await snapshot();
    await run(textUpdate("still mine?", { chatId: TG_A, fromId: TG_A }));
    expect(api.edits().at(-1)?.text).toBe(GONE);
    expect(brain.answer).not.toHaveBeenCalled();
    const after = await snapshot();
    expect(after.used).toBe(0);
    expect(after.conversations).toBe(0);
    expect(after).toEqual(before);
  });

  it("an unlinked sticker gets the link-first text and nothing is written", async () => {
    const before = await snapshot();
    const base = textUpdate("x", { chatId: TG_A, fromId: TG_A });
    const { text: _text, ...message } = base.message;
    await run({ ...base, message: { ...message, sticker: { file_id: "f", file_unique_id: "u", type: "regular", width: 1, height: 1, is_animated: false, is_video: false } } });
    expect(texts()).toEqual([LINK_FIRST]);
    expect(brain.answer).not.toHaveBeenCalled();
    expect(await snapshot()).toEqual(before);
  });

  it("the same update_id delivered three times: one answer and one quota count", async () => {
    await link();
    const update = textUpdate("once please", { chatId: TG_A, fromId: TG_A, updateId: 777_001 });
    await Promise.all([hook(update, { [HEADER]: SECRET }), hook(update, { [HEADER]: SECRET }), hook(update, { [HEADER]: SECRET })]);
    await service.idle();
    expect(brain.answer).toHaveBeenCalledTimes(1);
    expect(api.edits().map((e) => e.text)).toEqual(["Hello"]);
    expect((await snapshot()).used).toBe(1);
  });
});
