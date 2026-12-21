import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { quotaDeps } from "./fakes.js";
import type { AuthGateway, AuthUser } from "../src/auth.js";
import type { BrainClient } from "../src/brain/client.js";
import { createPgRepository } from "../src/repository.js";
import { createPgUsageRepository } from "../src/usage.js";

// Runs against a migrated Postgres (CI node job, or `make migrate` locally); skipped otherwise.
const url = process.env.DATABASE_URL_TEST;
const DOMAIN = "@isolation-db-test.example.com";
const TRUSTED = "http://localhost:5173";
const one = <T>(rows: T[]): T => rows[0]!;

describe.skipIf(!url)("tenant isolation through the HTTP app on the real schema", () => {
  const sql = postgres(url!, { max: 2 });
  const repo = createPgRepository(url!);
  const users = new Map<string, AuthUser>();
  const auth: AuthGateway = {
    handler: async () => new Response(null, { status: 404 }),
    getUser: async (headers) => users.get(headers.get("x-test-user") ?? "") ?? null,
  };
  const brain = {
    answer: vi.fn<BrainClient["answer"]>(async () => {
      throw new Error("brain must not be called");
    }),
    checkKey: vi.fn<BrainClient["checkKey"]>(async () => {
      throw new Error("brain must not be called");
    }),
  };
  const app = createApp({ ...quotaDeps(), usage: createPgUsageRepository(url!), auth, repo, brain, trustedOrigin: TRUSTED, corsOrigin: TRUSTED });

  let wa = "";
  let wb = "";
  let wn = "";
  let sb = "";

  const as = (who: "a" | "b", path: string, method = "GET", body?: unknown) =>
    app.request(path, {
      method,
      headers: { "content-type": "application/json", "x-test-user": who },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const jobsFor = (sourceIds: string[]) =>
    sql<{ id: string }[]>`
      select id from jobs where kind = 'sync_source' and payload ->> 'source_id' = any(${sourceIds}::text[])`;
  const sourcesOf = (workspaceId: string) =>
    sql<{ id: string; youtube_ref: string }[]>`
      select id, youtube_ref from sources where workspace_id = ${workspaceId} order by youtube_ref`;

  async function cleanup() {
    const found = await sql<{ id: string }[]>`select id from users where email like ${"%" + DOMAIN}`;
    const ids = found.map((u) => u.id);
    const sources = await sql<{ id: string }[]>`
      select s.id from sources s join workspaces w on w.id = s.workspace_id
      where w.owner_id = any(${ids}::uuid[]) or w.name like 'isolation-db-test %'`;
    for (const s of sources) await sql`delete from jobs where payload ->> 'source_id' = ${s.id}`;
    await sql`delete from workspaces where name like 'isolation-db-test %'`;
    await sql`delete from videos where youtube_id like 'isolationtest%'`;
    await sql`delete from users where email like ${"%" + DOMAIN}`;
  }

  beforeAll(async () => {
    await cleanup();
    const a = one(await sql<{ id: string }[]>`insert into users (email, name) values (${"a" + DOMAIN}, 'A') returning id`).id;
    const b = one(await sql<{ id: string }[]>`insert into users (email, name) values (${"b" + DOMAIN}, 'B') returning id`).id;
    users.set("a", { id: a, email: "a" + DOMAIN, name: "A" });
    users.set("b", { id: b, email: "b" + DOMAIN, name: "B" });
    wa = one(await sql<{ id: string }[]>`insert into workspaces (name, owner_id) values ('isolation-db-test A', ${a}) returning id`).id;
    wb = one(await sql<{ id: string }[]>`insert into workspaces (name, owner_id) values ('isolation-db-test B', ${b}) returning id`).id;
    wn = one(await sql<{ id: string }[]>`insert into workspaces (name) values ('isolation-db-test unowned') returning id`).id;
    sb = one(await sql<{ id: string }[]>`
      insert into sources (workspace_id, kind, youtube_ref) values (${wb}, 'channel', '@theirs') returning id`).id;
  });
  afterAll(async () => {
    await cleanup();
    await repo.close();
    await sql.end();
  });

  it("lists only the caller's workspaces", async () => {
    const res = await as("a", "/v1/workspaces");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { id: string }[]).map((w) => w.id)).toEqual([wa]);
  });

  it("answers 404 workspace_not_found on every route of a foreign, unowned or case-altered workspace", async () => {
    const before = { b: await sourcesOf(wb), n: await sourcesOf(wn), jobs: await jobsFor([sb]) };
    for (const id of [() => wb, () => wn, () => wb.toUpperCase()]) {
      const target = id();
      const attempts: [string, string, unknown?][] = [
        ["GET", `/v1/workspaces/${target}/sources`],
        ["POST", `/v1/workspaces/${target}/sources`, { ref: "@x" }],
        ["POST", `/v1/workspaces/${target}/messages`, { messages: [{ role: "user", content: "hi" }] }],
        ["DELETE", `/v1/workspaces/${target}/sources/${sb}`],
      ];
      for (const [method, path, body] of attempts) {
        const res = await as("a", path, method, body);
        expect(res.status, `${method} ${path}`).toBe(404);
        expect(await res.json()).toEqual({ error: "workspace_not_found", message: "Workspace not found" });
      }
    }
    expect(brain.answer).not.toHaveBeenCalled();
    expect(await sourcesOf(wb)).toEqual(before.b);
    expect(await sourcesOf(wn)).toEqual(before.n);
    expect(await jobsFor([sb])).toEqual(before.jobs);
  });

  it("404 source_not_found when deleting another workspace's source through an owned workspace", async () => {
    const res = await as("a", `/v1/workspaces/${wa}/sources/${sb}`, "DELETE");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "source_not_found", message: "Source not found" });
    expect(await sql`select 1 from sources where id = ${sb}`).toHaveLength(1);
  });

  it("adds a source once and queues exactly one job, however the ref is spelled", async () => {
    const first = await as("a", `/v1/workspaces/${wa}/sources`, "POST", { ref: "@mine" });
    expect(first.status).toBe(201);
    const second = await as("a", `/v1/workspaces/${wa}/sources`, "POST", { ref: "  @mine " });
    expect(second.status).toBe(200);
    expect(((await second.json()) as { id: string }).id).toBe(((await first.json()) as { id: string }).id);
    const owned = await sourcesOf(wa);
    expect(owned).toHaveLength(1);
    expect(await jobsFor(owned.map((s) => s.id))).toHaveLength(1);
  });

  it("lists videos only through an owned workspace and its own sources", async () => {
    const sa = one(await sql<{ id: string }[]>`
      insert into sources (workspace_id, kind, youtube_ref) values (${wa}, 'channel', '@mine-library') returning id`).id;
    const mine = one(await sql<{ id: string }[]>`
      insert into videos (youtube_id, title, state) values ('isolationtest01', 'Mine', 'indexed') returning id`).id;
    const theirs = one(await sql<{ id: string }[]>`
      insert into videos (youtube_id, title, state) values ('isolationtest02', 'Theirs', 'indexed') returning id`).id;
    await sql`insert into source_videos (source_id, video_id) values (${sa}, ${mine}), (${sb}, ${theirs}), (${sb}, ${mine})`;

    for (const target of [wb, wn, wb.toUpperCase()]) {
      const res = await as("a", `/v1/workspaces/${target}/videos`);
      expect(res.status, target).toBe(404);
      expect(await res.json()).toEqual({ error: "workspace_not_found", message: "Workspace not found" });
    }
    const foreign = await as("a", `/v1/workspaces/${wa}/videos?source=${sb}`);
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toEqual({ error: "workspace_not_found", message: "Workspace not found" });

    const ok = await as("a", `/v1/workspaces/${wa}/videos`);
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { videos: { id: string; source_ids: string[] }[]; total: number; counts: { all: number } };
    expect(body.videos.map((v) => v.id)).toEqual([mine]);
    expect(body.videos[0]!.source_ids).toEqual([sa]);
    expect(body.total).toBe(1);
    expect(body.counts.all).toBe(1);
  });
});
