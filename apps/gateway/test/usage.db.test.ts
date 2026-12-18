import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPgUsageRepository } from "../src/usage.js";

// Runs against a migrated Postgres (CI node job, or `make migrate` locally); skipped otherwise.
const url = process.env.DATABASE_URL_TEST;
const DOMAIN = "@usage-db-test.example.com";
const one = <T>(rows: T[]): T => rows[0]!;
const D1 = "2026-12-17";
const D2 = "2026-12-18";

describe.skipIf(!url)("quota counters and own keys on the real schema", () => {
  const sql = postgres(url!, { max: 2 });
  const usage = createPgUsageRepository(url!);
  let a = "";
  let b = "";
  let c = "";

  const newUser = async (name: string) =>
    one(await sql<{ id: string }[]>`insert into users (email, name) values (${name + DOMAIN}, ${name}) returning id`).id;
  const count = async (user: string, day: string) =>
    (await sql<{ messages: number }[]>`select messages from daily_usage where user_id = ${user} and day = ${day}`)[0]?.messages ?? null;

  // daily_usage, api_keys and user_limits cascade from users.
  const cleanup = () => sql`delete from users where email like ${"%" + DOMAIN}`;

  beforeAll(async () => {
    await cleanup();
    a = await newUser("a");
    b = await newUser("b");
    c = await newUser("c");
  });
  afterAll(async () => {
    await cleanup();
    await usage.close();
    await sql.end();
  });

  it("counts questions up to the default limit and then refuses without changing the counter", async () => {
    expect(await usage.consumeMessage(a, D1, 2)).toEqual({ allowed: true, used: 1, limit: 2 });
    expect(await usage.consumeMessage(a, D1, 2)).toEqual({ allowed: true, used: 2, limit: 2 });
    expect(await usage.consumeMessage(a, D1, 2)).toEqual({ allowed: false, used: 2, limit: 2 });
    expect(await usage.consumeMessage(a, D1, 2)).toEqual({ allowed: false, used: 2, limit: 2 });
    expect(await count(a, D1)).toBe(2);
    expect(await usage.usage(a, D1, 2)).toEqual({ used: 2, limit: 2 });
  });

  it("starts a fresh counter on the next day", async () => {
    expect(await count(a, D2)).toBeNull();
    expect(await usage.usage(a, D2, 2)).toEqual({ used: 0, limit: 2 });
    expect(await usage.consumeMessage(a, D2, 2)).toEqual({ allowed: true, used: 1, limit: 2 });
    expect(await count(a, D1)).toBe(2);
    expect(await count(a, D2)).toBe(1);
  });

  it("counters are per user", async () => {
    expect(await usage.consumeMessage(b, D1, 2)).toEqual({ allowed: true, used: 1, limit: 2 });
    expect(await count(b, D1)).toBe(1);
    expect(await count(a, D1)).toBe(2);
  });

  it("user_limits.daily_messages overrides the default, null falls back to it", async () => {
    await sql`insert into user_limits (user_id, daily_messages) values (${b}, 3)`;
    expect(await usage.usage(b, D1, 2)).toEqual({ used: 1, limit: 3 });
    expect(await usage.consumeMessage(b, D1, 2)).toEqual({ allowed: true, used: 2, limit: 3 });
    expect(await usage.consumeMessage(b, D1, 2)).toEqual({ allowed: true, used: 3, limit: 3 });
    expect(await usage.consumeMessage(b, D1, 2)).toEqual({ allowed: false, used: 3, limit: 3 });
    await sql`update user_limits set daily_messages = null where user_id = ${b}`;
    expect(await usage.usage(b, D1, 2)).toEqual({ used: 3, limit: 2 });
    expect(await usage.consumeMessage(b, D1, 2)).toEqual({ allowed: false, used: 3, limit: 2 });
  });

  it("a limit of 0 refuses and creates no counter row", async () => {
    await sql`insert into user_limits (user_id, daily_messages) values (${c}, 0)`;
    expect(await usage.consumeMessage(c, D1, 20)).toEqual({ allowed: false, used: 0, limit: 0 });
    expect(await count(c, D1)).toBeNull();
  });

  it("under concurrency exactly `limit` of N+3 simultaneous increments succeed", async () => {
    const user = await newUser("race");
    const limit = 10;
    const results = await Promise.all(Array.from({ length: limit + 3 }, () => usage.consumeMessage(user, D1, limit)));
    expect(results.filter((r) => r.allowed)).toHaveLength(limit);
    expect(results.filter((r) => !r.allowed)).toHaveLength(3);
    expect(await count(user, D1)).toBe(limit);
    expect(results.filter((r) => r.allowed).map((r) => r.used).sort((x, y) => x - y)).toEqual(
      Array.from({ length: limit }, (_, i) => i + 1),
    );
  });

  it("a deep question costs 3 only while messages + 3 <= limit; a refusal leaves the counter unchanged", async () => {
    const user = await newUser("deep");
    expect(await usage.consumeMessage(user, D1, 5, 3)).toEqual({ allowed: true, used: 3, limit: 5 });
    expect(await usage.consumeMessage(user, D1, 5, 3)).toEqual({ allowed: false, used: 3, limit: 5 });
    expect(await count(user, D1)).toBe(3);
    expect(await usage.consumeMessage(user, D1, 5, 1)).toEqual({ allowed: true, used: 4, limit: 5 });
    expect(await usage.consumeMessage(user, D1, 5, 3)).toEqual({ allowed: false, used: 4, limit: 5 });
    expect(await count(user, D1)).toBe(4);
  });

  it("a deep question with a limit below its cost refuses and creates no counter row", async () => {
    const user = await newUser("deep-low");
    expect(await usage.consumeMessage(user, D1, 2, 3)).toEqual({ allowed: false, used: 0, limit: 2 });
    expect(await count(user, D1)).toBeNull();
  });

  describe("own API key", () => {
    const input = (provider: "groq" | "openai", model: string, hint: string) => ({
      provider, model, encrypted_key: `enc-${hint}`, key_hint: hint,
    });

    it("is null until saved; save returns the stored row", async () => {
      expect(await usage.getApiKey(a)).toBeNull();
      const saved = await usage.saveApiKey(a, input("groq", "groq/qwen/qwen3.8-27b", "1111"));
      expect(saved).toEqual({
        provider: "groq", model: "groq/qwen/qwen3.8-27b", encrypted_key: "enc-1111", key_hint: "1111",
        updated_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/),
      });
      expect(await usage.getApiKey(a)).toEqual(saved);
    });

    it("upserts: one row per user, created_at kept, updated_at moves", async () => {
      const [before] = await sql`select created_at, updated_at from api_keys where user_id = ${a}`;
      await new Promise((r) => setTimeout(r, 15));
      await usage.saveApiKey(a, input("openai", "openai/gpt-6-luna", "2222"));
      const rows = await sql`select * from api_keys where user_id = ${a}`;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ provider: "openai", model: "openai/gpt-6-luna", encrypted_key: "enc-2222", key_hint: "2222" });
      expect(rows[0]!.created_at).toEqual(before!.created_at);
      expect(rows[0]!.updated_at.getTime()).toBeGreaterThan(before!.updated_at.getTime());
    });

    it("owner isolation: B cannot read or delete A's key", async () => {
      expect(await usage.getApiKey(b)).toBeNull();
      await usage.deleteApiKey(b);
      expect((await usage.getApiKey(a))?.key_hint).toBe("2222");
      await usage.saveApiKey(b, input("groq", "groq/qwen/qwen3.8-27b", "3333"));
      expect((await usage.getApiKey(a))?.key_hint).toBe("2222");
      expect((await usage.getApiKey(b))?.key_hint).toBe("3333");
    });

    it("delete removes only the caller's key and is idempotent", async () => {
      await usage.deleteApiKey(a);
      await usage.deleteApiKey(a);
      expect(await usage.getApiKey(a)).toBeNull();
      expect((await usage.getApiKey(b))?.key_hint).toBe("3333");
    });
  });
});
