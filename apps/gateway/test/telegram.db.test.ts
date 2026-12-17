import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPgTelegramRepository } from "../src/telegram/repository.js";

// Runs against a migrated Postgres (CI node job, or `make migrate` locally); skipped otherwise.
const url = process.env.DATABASE_URL_TEST;
const DOMAIN = "@telegram-db-test.example.com";
const one = <T>(rows: T[]): T => rows[0]!;
const at = (iso: string) => new Date(iso);
const NOW = at("2026-12-17T10:00:00.000Z");
const LATER = at("2026-12-17T10:10:00.000Z");
const EARLIER = at("2026-12-17T09:59:00.000Z");
// Telegram ids are far from any real account; high range keeps rows of this file recognisable.
const TG_A = 9_100_000_001;
const TG_B = 9_100_000_002;

describe.skipIf(!url)("telegram tables on the real schema", () => {
  const sql = postgres(url!, { max: 2 });
  const repo = createPgTelegramRepository(url!);
  let a = "";
  let b = "";
  let wsA = "";
  let wsA2 = "";

  const newUser = async (name: string) =>
    one(await sql<{ id: string }[]>`insert into users (email, name) values (${name + DOMAIN}, ${name}) returning id`).id;
  const newWorkspace = async (owner: string, name: string) =>
    one(await sql<{ id: string }[]>`insert into workspaces (name, owner_id) values (${name}, ${owner}) returning id`).id;
  // telegram_links, link_tokens, conversations, messages cascade from users/workspaces.
  const cleanup = async () => {
    await sql`delete from workspaces where owner_id in (select id from users where email like ${"%" + DOMAIN})`;
    await sql`delete from users where email like ${"%" + DOMAIN}`;
  };

  beforeAll(async () => {
    await cleanup();
    a = await newUser("a");
    b = await newUser("b");
    wsA = await newWorkspace(a, "Demo");
    wsA2 = await newWorkspace(a, "Second");
  });
  afterAll(async () => {
    await cleanup();
    await repo.close();
    await sql.end();
  });

  describe("link tokens", () => {
    it("is single use and returns the owner", async () => {
      await repo.createLinkToken(a, "hash-single", LATER);
      expect(await repo.consumeLinkToken("hash-single", NOW)).toEqual({ userId: a, email: "a" + DOMAIN });
      expect(await repo.consumeLinkToken("hash-single", NOW)).toBeNull();
    });

    it("refuses an expired token and still deletes it", async () => {
      await repo.createLinkToken(a, "hash-expired", EARLIER);
      expect(await repo.consumeLinkToken("hash-expired", NOW)).toBeNull();
      expect(await sql`select 1 from link_tokens where token_hash = 'hash-expired'`).toHaveLength(0);
    });

    it("returns null for an unknown token", async () => {
      expect(await repo.consumeLinkToken("hash-unknown", NOW)).toBeNull();
    });

    it("creating a token deletes the user's earlier ones and leaves other users alone", async () => {
      await repo.createLinkToken(a, "hash-old", LATER);
      await repo.createLinkToken(b, "hash-b", LATER);
      await repo.createLinkToken(a, "hash-new", LATER);
      const rows = await sql<{ token_hash: string }[]>`select token_hash from link_tokens where user_id in (${a}, ${b}) order by token_hash`;
      expect(rows.map((r) => r.token_hash)).toEqual(["hash-b", "hash-new"]);
      await sql`delete from link_tokens where user_id in (${a}, ${b})`;
    });

    it("stores the expiry", async () => {
      await repo.createLinkToken(a, "hash-exp", LATER);
      const row = one(await sql<{ expires_at: Date }[]>`select expires_at from link_tokens where token_hash = 'hash-exp'`);
      expect(row.expires_at.toISOString()).toBe(LATER.toISOString());
      await sql`delete from link_tokens where token_hash = 'hash-exp'`;
    });
  });

  describe("telegram_links", () => {
    it("links, finds by telegram id with the email, and reports status", async () => {
      expect(await repo.linkAccount({ userId: a, telegramUserId: TG_A, username: "ana", workspaceId: wsA })).toBe("linked");
      expect(await repo.findLink(TG_A)).toEqual({ userId: a, email: "a" + DOMAIN, username: "ana", workspaceId: wsA });
      expect(await repo.findLink(TG_B)).toBeNull();
      const status = (await repo.getStatus(a))!;
      expect(status).toMatchObject({ username: "ana", workspace: { id: wsA, name: "Demo" } });
      expect(new Date(status.linked_at).getTime()).not.toBeNaN();
      expect(await repo.getStatus(b)).toBeNull();
    });

    it("a second user cannot take the same Telegram account", async () => {
      expect(await repo.linkAccount({ userId: b, telegramUserId: TG_A, username: "bob", workspaceId: null })).toBe("taken");
      expect(await repo.findLink(TG_A)).toMatchObject({ userId: a });
      expect(await repo.getStatus(b)).toBeNull();
    });

    it("re-linking the same user replaces the Telegram account (one link per user)", async () => {
      expect(await repo.linkAccount({ userId: a, telegramUserId: TG_B, username: "ana2", workspaceId: wsA })).toBe("linked");
      expect(await sql`select 1 from telegram_links where user_id = ${a}`).toHaveLength(1);
      expect(await repo.findLink(TG_A)).toBeNull();
      expect(await repo.findLink(TG_B)).toMatchObject({ userId: a, username: "ana2" });
    });

    it("switches the active workspace and reports null once the workspace is deleted", async () => {
      await repo.setActiveWorkspace(a, wsA2);
      expect(await repo.findLink(TG_B)).toMatchObject({ workspaceId: wsA2 });
      await sql`delete from workspaces where id = ${wsA2}`;
      expect(await repo.findLink(TG_B)).toMatchObject({ workspaceId: null });
      expect((await repo.getStatus(a))?.workspace).toBeNull();
      wsA2 = await newWorkspace(a, "Second");
    });

    it("unlinks, also when nothing is linked", async () => {
      await repo.unlink(a);
      expect(await repo.findLink(TG_B)).toBeNull();
      await repo.unlink(a);
      await repo.unlink(b);
    });
  });

  describe("conversations and messages", () => {
    const CHAT = "9100000001";

    it("creates the first conversation lazily and reuses it", async () => {
      const first = await repo.currentConversation(a, wsA, CHAT);
      expect(await repo.currentConversation(a, wsA, CHAT)).toBe(first);
      const row = one(await sql`select channel, external_ref, user_id, workspace_id from conversations where id = ${first}`);
      expect(row).toMatchObject({ channel: "telegram", external_ref: CHAT, user_id: a, workspace_id: wsA });
    });

    it("/new makes a newer conversation the current one", async () => {
      const before = await repo.currentConversation(a, wsA, CHAT);
      const fresh = await repo.startConversation(a, wsA, CHAT);
      expect(fresh).not.toBe(before);
      expect(await repo.currentConversation(a, wsA, CHAT)).toBe(fresh);
    });

    it("keeps conversations separate per workspace and per chat", async () => {
      const x = await repo.currentConversation(a, wsA, CHAT);
      expect(await repo.currentConversation(a, wsA2, CHAT)).not.toBe(x);
      expect(await repo.currentConversation(a, wsA, "9100000099")).not.toBe(x);
    });

    it("returns the last N messages oldest first and appends in order", async () => {
      const conv = await repo.startConversation(a, wsA, "9100000050");
      expect(await repo.recentMessages(conv, 12)).toEqual([]);
      await repo.addMessages(conv, [
        { role: "user", content: "q1" },
        { role: "assistant", content: "a1" },
      ]);
      await repo.addMessages(conv, [
        { role: "user", content: "q2" },
        { role: "assistant", content: "a2" },
      ]);
      expect((await repo.recentMessages(conv, 3)).map((m) => m.content)).toEqual(["a1", "q2", "a2"]);
      expect((await repo.recentMessages(conv, 12)).map((m) => m.content)).toEqual(["q1", "a1", "q2", "a2"]);
      expect(await repo.recentMessages(conv, 1)).toEqual([{ role: "assistant", content: "a2" }]);
    });

    it("messages cascade with the conversation, which cascades with the workspace", async () => {
      const ws = await newWorkspace(a, "Temp");
      const conv = await repo.startConversation(a, ws, "9100000060");
      await repo.addMessages(conv, [{ role: "user", content: "x" }]);
      await sql`delete from workspaces where id = ${ws}`;
      expect(await sql`select 1 from messages where conversation_id = ${conv}`).toHaveLength(0);
    });
  });
});
