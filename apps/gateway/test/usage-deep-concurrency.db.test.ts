import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPgUsageRepository } from "../src/usage.js";

// Runs against a migrated Postgres (CI node job, or `make migrate` locally); skipped otherwise.
const url = process.env.DATABASE_URL_TEST;
const DOMAIN = "@usage-deep-concurrency-test.example.com";
const DAY = "2026-12-18";
const DEEP = 3;
const one = <T>(rows: T[]): T => rows[0]!;

describe.skipIf(!url)("deep question quota under concurrency on the real schema", () => {
  const sql = postgres(url!, { max: 2 });
  const usage = createPgUsageRepository(url!);

  const newUser = async (name: string) =>
    one(await sql<{ id: string }[]>`insert into users (email, name) values (${name + DOMAIN}, ${name}) returning id`).id;
  const count = async (user: string) =>
    (await sql<{ messages: number }[]>`select messages from daily_usage where user_id = ${user} and day = ${DAY}`)[0]?.messages ?? null;
  const setCount = (user: string, messages: number) =>
    sql`insert into daily_usage (user_id, day, messages) values (${user}, ${DAY}, ${messages})`;
  const consumeMany = (user: string, limit: number, costs: number[]) =>
    Promise.all(costs.map((cost) => usage.consumeMessage(user, DAY, limit, cost)));

  const cleanup = () => sql`delete from users where email like ${"%" + DOMAIN}`;

  beforeAll(cleanup);
  afterAll(async () => {
    await cleanup();
    await usage.close();
    await sql.end();
  });

  it("12 parallel deep questions from 0 at limit 20: exactly 6 allowed, counter 18", async () => {
    const user = await newUser("parallel-deep");
    const results = await consumeMany(user, 20, Array(12).fill(DEEP));
    const allowed = results.filter((r) => r.allowed);
    expect(allowed).toHaveLength(6);
    expect(results.filter((r) => !r.allowed)).toHaveLength(6);
    expect(allowed.map((r) => r.used).sort((x, y) => x - y)).toEqual([3, 6, 9, 12, 15, 18]);
    expect(await count(user)).toBe(18);
  });

  it("mixed deep and standard in parallel from 15 at limit 20 never goes above 20", async () => {
    const user = await newUser("mixed");
    await setCount(user, 15);
    const costs = [DEEP, 1, DEEP, 1, 1, DEEP, 1, 1, DEEP, 1, 1, 1];
    const results = await consumeMany(user, 20, costs);
    const spent = costs.reduce((sum, cost, i) => sum + (results[i]!.allowed ? cost : 0), 0);
    const final = await count(user);
    expect(final).toBeLessThanOrEqual(20);
    expect(final).toBe(15 + spent);
    for (const r of results.filter((r) => r.allowed)) expect(r.used).toBeLessThanOrEqual(20);
  });

  it("exactly 3 left allows a deep question; 2 left refuses it and leaves the counter unchanged", async () => {
    const three = await newUser("three-left");
    await setCount(three, 17);
    expect(await usage.consumeMessage(three, DAY, 20, DEEP)).toEqual({ allowed: true, used: 20, limit: 20 });
    expect(await count(three)).toBe(20);

    const two = await newUser("two-left");
    await setCount(two, 18);
    expect(await usage.consumeMessage(two, DAY, 20, DEEP)).toEqual({ allowed: false, used: 18, limit: 20 });
    expect(await count(two)).toBe(18);
  });

  it("first-ever insert race at limit 4 with 8 parallel deep questions: exactly 1 allowed", async () => {
    const user = await newUser("first-insert");
    expect(await count(user)).toBeNull();
    const results = await consumeMany(user, 4, Array(8).fill(DEEP));
    expect(results.filter((r) => r.allowed)).toHaveLength(1);
    expect(await count(user)).toBe(3);
  });
});
