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
const DOMAIN = "@wsmanage-db-test.example.com";
const TRUSTED = "http://localhost:5173";
const MISSING = "99999999-9999-4999-8999-999999999999";
const NOT_FOUND = { error: "workspace_not_found", message: "Workspace not found" };
const one = <T>(rows: T[]): T => rows[0]!;

describe.skipIf(!url)("workspace, source and video management through the HTTP app", () => {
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
  let a = "";
  let b = "";
  let seq = 0;

  const as = (who: "a" | "b", path: string, method = "GET", body?: unknown) =>
    app.request(path, {
      method,
      headers: { "content-type": "application/json", "x-test-user": who },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const json = async <T>(res: Response) => (await res.json()) as T;

  const workspace = async (owner: string, name: string) =>
    one(await sql<{ id: string }[]>`insert into workspaces (name, owner_id) values (${"wsmanage-db-test " + name}, ${owner}) returning id`).id;
  const source = async (ws: string, ref: string, extra: { sync_enabled?: boolean } = {}) =>
    one(await sql<{ id: string }[]>`
      insert into sources (workspace_id, kind, youtube_ref, sync_enabled)
      values (${ws}, 'channel', ${ref}, ${extra.sync_enabled ?? true}) returning id`).id;
  const video = async (src: string, state = "indexed", withChunk = true) => {
    const v = one(await sql<{ id: string }[]>`
      insert into videos (youtube_id, title, state) values (${"wsmanagetest" + ++seq}, ${"Video " + seq}, ${state}) returning id`);
    await sql`insert into source_videos (source_id, video_id) values (${src}, ${v.id})`;
    if (withChunk) {
      await sql`
        insert into chunks (video_id, ord, start_s, end_s, text, segments, language, embedding)
        values (${v.id}, 0, 0, 1, 'hola', '[]'::jsonb, 'es', array_fill(0.1::float8, array[768])::vector)`;
    }
    return v.id;
  };
  const job = (kind: string, key: string, id: string, state: string, lastError: string | null = null) =>
    sql`insert into jobs (kind, payload, state, last_error) values (${kind}, ${sql.json({ [key]: id })}, ${state}, ${lastError})`;
  const jobsOf = (kind: string, key: string, id: string) =>
    sql<{ state: string; attempts: number }[]>`
      select state, attempts from jobs where kind = ${kind} and payload ->> ${key} = ${id} order by id`;
  const count = async (query: ReturnType<typeof sql>) => one(await sql<{ n: number }[]>`select count(*)::int as n from (${query}) q`).n;
  const videoExists = async (id: string) => (await sql`select 1 from videos where id = ${id}`).length === 1;

  async function cleanup() {
    const found = await sql<{ id: string }[]>`select id from users where email like ${"%" + DOMAIN}`;
    const ids = found.map((u) => u.id);
    const sources = await sql<{ id: string }[]>`
      select s.id from sources s join workspaces w on w.id = s.workspace_id where w.name like 'wsmanage-db-test %'`;
    for (const s of sources) await sql`delete from jobs where payload ->> 'source_id' = ${s.id}`;
    const vids = await sql<{ id: string }[]>`select id from videos where youtube_id like 'wsmanagetest%'`;
    for (const v of vids) await sql`delete from jobs where payload ->> 'video_id' = ${v.id}`;
    await sql`delete from telegram_links where user_id = any(${ids}::uuid[])`;
    await sql`delete from workspaces where name like 'wsmanage-db-test %'`;
    await sql`delete from videos where youtube_id like 'wsmanagetest%'`;
    await sql`delete from users where email like ${"%" + DOMAIN}`;
  }

  beforeAll(async () => {
    await cleanup();
    a = one(await sql<{ id: string }[]>`insert into users (email, name) values (${"a" + DOMAIN}, 'A') returning id`).id;
    b = one(await sql<{ id: string }[]>`insert into users (email, name) values (${"b" + DOMAIN}, 'B') returning id`).id;
    users.set("a", { id: a, email: "a" + DOMAIN, name: "A" });
    users.set("b", { id: b, email: "b" + DOMAIN, name: "B" });
  });
  afterAll(async () => {
    await cleanup();
    await repo.close();
    await sql.end();
  });

  describe("PATCH /v1/workspaces/:id (rename)", () => {
    it("renames, trims and returns the summary", async () => {
      const ws = await workspace(a, "rename");
      const res = await as("a", `/v1/workspaces/${ws}`, "PATCH", { name: "  Renamed  " });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ id: ws, name: "Renamed", videos_indexed: 0 });
      expect(one(await sql`select name from workspaces where id = ${ws}`).name).toBe("Renamed");
    });

    it("accepts 80 characters and rejects empty, 81 characters, non-strings and bad JSON, leaving the name", async () => {
      const ws = await workspace(a, "rename-validation");
      expect((await as("a", `/v1/workspaces/${ws}`, "PATCH", { name: "x".repeat(80) })).status).toBe(200);
      for (const body of [{ name: "   " }, { name: "x".repeat(81) }, { name: 5 }, {}, null]) {
        const res = await as("a", `/v1/workspaces/${ws}`, "PATCH", body);
        expect(res.status, JSON.stringify(body)).toBe(400);
        expect((await json<{ error: string }>(res)).error).toBe("invalid_request");
      }
      const raw = await app.request(`/v1/workspaces/${ws}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-test-user": "a" },
        body: "{nope",
      });
      expect(raw.status).toBe(400);
      expect(await json(raw)).toEqual({ error: "invalid_request", message: "body must be valid JSON" });
      expect(one(await sql`select name from workspaces where id = ${ws}`).name).toBe("x".repeat(80));
    });

    it("404 without changes for a foreign, unowned, unknown or malformed workspace", async () => {
      const theirs = await workspace(b, "rename-theirs");
      const unowned = one(await sql<{ id: string }[]>`insert into workspaces (name) values ('wsmanage-db-test unowned') returning id`).id;
      for (const id of [theirs, unowned, MISSING, "nope"]) {
        const res = await as("a", `/v1/workspaces/${id}`, "PATCH", { name: "Hijacked" });
        expect(res.status, id).toBe(404);
        expect(await res.json()).toEqual(NOT_FOUND);
      }
      expect(one(await sql`select name from workspaces where id = ${theirs}`).name).toBe("wsmanage-db-test rename-theirs");
    });
  });

  describe("DELETE /v1/workspaces/:id", () => {
    it("removes the workspace, its sources and links, and the videos, chunks and jobs nothing else references", async () => {
      const ws = await workspace(a, "delete");
      const src = await source(ws, "@delete-me");
      const orphan = await video(src);
      const failedOrphan = await video(src, "failed", false);
      await job("ingest_video", "video_id", orphan, "queued");
      await job("ingest_video", "video_id", failedOrphan, "failed");
      await job("sync_source", "source_id", src, "queued");

      const res = await as("a", `/v1/workspaces/${ws}`, "DELETE");
      expect(res.status).toBe(204);
      expect(await res.text()).toBe("");
      expect(await sql`select 1 from workspaces where id = ${ws}`).toHaveLength(0);
      expect(await sql`select 1 from sources where id = ${src}`).toHaveLength(0);
      expect(await sql`select 1 from source_videos where source_id = ${src}`).toHaveLength(0);
      expect(await videoExists(orphan)).toBe(false);
      expect(await videoExists(failedOrphan)).toBe(false);
      expect(await sql`select 1 from chunks where video_id = ${orphan}`).toHaveLength(0);
      expect(await jobsOf("ingest_video", "video_id", orphan)).toEqual([]);
      expect(await jobsOf("ingest_video", "video_id", failedOrphan)).toEqual([]);
      expect(await jobsOf("sync_source", "source_id", src)).toEqual([]);
      expect((await as("a", `/v1/workspaces/${ws}/sources`)).status).toBe(404);
      expect((await json<{ id: string }[]>(await as("a", "/v1/workspaces"))).map((w) => w.id)).not.toContain(ws);
    });

    it("keeps videos, chunks and jobs still linked from another workspace of any owner", async () => {
      const ws = await workspace(a, "delete-shared");
      const keep = await workspace(a, "delete-keeper");
      const other = await workspace(b, "delete-other-owner");
      const src = await source(ws, "@shared");
      const keepSrc = await source(keep, "@keeper");
      const otherSrc = await source(other, "@other");
      const shared = await video(src);
      const sharedWithOther = await video(src);
      await sql`insert into source_videos (source_id, video_id) values (${keepSrc}, ${shared})`;
      await sql`insert into source_videos (source_id, video_id) values (${otherSrc}, ${sharedWithOther})`;
      await job("ingest_video", "video_id", shared, "queued");

      expect((await as("a", `/v1/workspaces/${ws}`, "DELETE")).status).toBe(204);
      for (const id of [shared, sharedWithOther]) {
        expect(await videoExists(id)).toBe(true);
        expect(await sql`select 1 from chunks where video_id = ${id}`).toHaveLength(1);
      }
      expect(await jobsOf("ingest_video", "video_id", shared)).toEqual([{ state: "queued", attempts: 0 }]);
      expect(await sql`select 1 from sources where id = any(${[keepSrc, otherSrc]}::uuid[])`).toHaveLength(2);
    });

    it("sets a Telegram link to this workspace to null and keeps the link", async () => {
      const ws = await workspace(a, "delete-telegram");
      await sql`insert into telegram_links (user_id, telegram_user_id, workspace_id) values (${a}, 912345678, ${ws})`;
      expect((await as("a", `/v1/workspaces/${ws}`, "DELETE")).status).toBe(204);
      expect(await sql`select workspace_id from telegram_links where user_id = ${a}`).toEqual([{ workspace_id: null }]);
    });

    it("404 and deletes nothing for a foreign, unowned, unknown or malformed workspace, and on a repeat", async () => {
      const theirs = await workspace(b, "delete-theirs");
      const src = await source(theirs, "@theirs");
      const v = await video(src);
      for (const id of [theirs, MISSING, "nope"]) {
        const res = await as("a", `/v1/workspaces/${id}`, "DELETE");
        expect(res.status, id).toBe(404);
        expect(await res.json()).toEqual(NOT_FOUND);
      }
      expect(await sql`select 1 from workspaces where id = ${theirs}`).toHaveLength(1);
      expect(await videoExists(v)).toBe(true);
      const mine = await workspace(a, "delete-twice");
      expect((await as("a", `/v1/workspaces/${mine}`, "DELETE")).status).toBe(204);
      expect((await as("a", `/v1/workspaces/${mine}`, "DELETE")).status).toBe(404);
    });
  });

  describe("PATCH /v1/workspaces/:id/sources/:sourceId (pause / resume)", () => {
    it("sets sync_enabled and returns the source with the flag", async () => {
      const ws = await workspace(a, "pause");
      const src = await source(ws, "@pause");
      await sql`update sources set last_synced_at = now() where id = ${src}`;
      const paused = await as("a", `/v1/workspaces/${ws}/sources/${src}`, "PATCH", { sync_enabled: false });
      expect(paused.status).toBe(200);
      expect(await json(paused)).toMatchObject({ id: src, sync_enabled: false, next_sync_at: null });
      expect(one(await sql`select sync_enabled from sources where id = ${src}`).sync_enabled).toBe(false);
      const resumed = await as("a", `/v1/workspaces/${ws}/sources/${src}`, "PATCH", { sync_enabled: true });
      const resumedBody = await json<{ id: string; sync_enabled: boolean; next_sync_at: string }>(resumed);
      expect(resumedBody).toMatchObject({ id: src, sync_enabled: true });
      expect(resumedBody.next_sync_at).toBeTruthy();
      expect((await json<{ sync_enabled: boolean }[]>(await as("a", `/v1/workspaces/${ws}/sources`)))[0]!.sync_enabled).toBe(true);
    });

    it("400 when sync_enabled is not a boolean, leaving the flag", async () => {
      const ws = await workspace(a, "pause-validation");
      const src = await source(ws, "@pause-validation");
      for (const body of [{}, { sync_enabled: "false" }, { sync_enabled: 0 }, null]) {
        const res = await as("a", `/v1/workspaces/${ws}/sources/${src}`, "PATCH", body);
        expect(res.status, JSON.stringify(body)).toBe(400);
        expect(await json(res)).toEqual({ error: "invalid_request", message: "sync_enabled must be a boolean" });
      }
      expect(one(await sql`select sync_enabled from sources where id = ${src}`).sync_enabled).toBe(true);
    });

    it("404 for foreign workspaces and for a source of another workspace, without changes", async () => {
      const mine = await workspace(a, "pause-mine");
      const theirs = await workspace(b, "pause-theirs");
      const theirSrc = await source(theirs, "@pause-theirs");
      const cases: [string, string, string][] = [
        [theirs, theirSrc, "workspace_not_found"],
        [mine, theirSrc, "source_not_found"],
        [mine, MISSING, "source_not_found"],
        [mine, "nope", "source_not_found"],
      ];
      for (const [ws, src, error] of cases) {
        const res = await as("a", `/v1/workspaces/${ws}/sources/${src}`, "PATCH", { sync_enabled: false });
        expect(res.status, `${ws}/${src}`).toBe(404);
        expect((await json<{ error: string }>(res)).error).toBe(error);
      }
      expect(one(await sql`select sync_enabled from sources where id = ${theirSrc}`).sync_enabled).toBe(true);
    });
  });

  describe("POST /v1/workspaces/:id/sources/:sourceId/sync (sync now)", () => {
    it("concurrent sync-now requests queue exactly one job", async () => {
      const ws = await workspace(a, "sync-race");
      const src = await source(ws, "@sync-race");
      const res = await Promise.all(Array.from({ length: 6 }, () => as("a", `/v1/workspaces/${ws}/sources/${src}/sync`, "POST")));
      expect(res.filter((r) => r.status === 202)).toHaveLength(1);
      expect(res.filter((r) => r.status === 200)).toHaveLength(5);
      expect(await jobsOf("sync_source", "source_id", src)).toHaveLength(1);
    });

    it("queues one sync_source job and does not queue a second while one is queued or running", async () => {
      const ws = await workspace(a, "sync");
      const src = await source(ws, "@sync");
      const first = await as("a", `/v1/workspaces/${ws}/sources/${src}/sync`, "POST");
      expect(first.status).toBe(202);
      expect(await json(first)).toEqual({ queued: true });
      expect(await jobsOf("sync_source", "source_id", src)).toHaveLength(1);

      const second = await as("a", `/v1/workspaces/${ws}/sources/${src}/sync`, "POST");
      expect(second.status).toBe(200);
      expect(await json(second)).toEqual({ queued: false });
      await sql`update jobs set state = 'running' where kind = 'sync_source' and payload ->> 'source_id' = ${src}`;
      expect((await json<{ queued: boolean }>(await as("a", `/v1/workspaces/${ws}/sources/${src}/sync`, "POST"))).queued).toBe(false);
      expect(await jobsOf("sync_source", "source_id", src)).toHaveLength(1);

      await sql`update jobs set state = 'done' where kind = 'sync_source' and payload ->> 'source_id' = ${src}`;
      expect((await json<{ queued: boolean }>(await as("a", `/v1/workspaces/${ws}/sources/${src}/sync`, "POST"))).queued).toBe(true);
      expect(await jobsOf("sync_source", "source_id", src)).toHaveLength(2);
    });

    it("also syncs a paused source", async () => {
      const ws = await workspace(a, "sync-paused");
      const src = await source(ws, "@sync-paused", { sync_enabled: false });
      expect((await as("a", `/v1/workspaces/${ws}/sources/${src}/sync`, "POST")).status).toBe(202);
      expect(await jobsOf("sync_source", "source_id", src)).toHaveLength(1);
    });

    it("404 and no job for a foreign workspace or a source that is not in the workspace", async () => {
      const mine = await workspace(a, "sync-mine");
      const theirs = await workspace(b, "sync-theirs");
      const theirSrc = await source(theirs, "@sync-theirs");
      for (const [ws, src] of [[theirs, theirSrc], [mine, theirSrc], [mine, "nope"]] as const) {
        expect((await as("a", `/v1/workspaces/${ws}/sources/${src}/sync`, "POST")).status, `${ws}/${src}`).toBe(404);
      }
      expect(await jobsOf("sync_source", "source_id", theirSrc)).toEqual([]);
    });
  });

  describe("POST /v1/workspaces/:id/sources/:sourceId/move", () => {
    it("moves the source with its video links to another workspace of the same owner", async () => {
      const from = await workspace(a, "move-from");
      const to = await workspace(a, "move-to");
      const src = await source(from, "@move");
      const v = await video(src);
      await sql`insert into workspace_excluded_videos (workspace_id, video_id) values (${from}, ${v})`;
      const res = await as("a", `/v1/workspaces/${from}/sources/${src}/move`, "POST", { workspace_id: to });
      expect(res.status).toBe(200);
      expect(await json(res)).toMatchObject({ id: src, youtube_ref: "@move", videos_total: 1 });
      expect(one(await sql`select workspace_id from sources where id = ${src}`).workspace_id).toBe(to);
      expect(await json(await as("a", `/v1/workspaces/${from}/sources`))).toEqual([]);
      expect(await sql`select 1 from source_videos where source_id = ${src}`).toHaveLength(1);
      // The old workspace no longer holds the video, so its exclusion goes with it.
      expect(await sql`select 1 from workspace_excluded_videos where workspace_id = ${from}`).toHaveLength(0);
    });

    it("keeps an exclusion in the old workspace while another source there still has the video", async () => {
      const from = await workspace(a, "move-keep-exclusion");
      const to = await workspace(a, "move-keep-exclusion-to");
      const src = await source(from, "@move-a");
      const sibling = await source(from, "@move-b");
      const v = await video(src);
      await sql`insert into source_videos (source_id, video_id) values (${sibling}, ${v})`;
      await sql`insert into workspace_excluded_videos (workspace_id, video_id) values (${from}, ${v})`;
      expect((await as("a", `/v1/workspaces/${from}/sources/${src}/move`, "POST", { workspace_id: to })).status).toBe(200);
      expect(await sql`select 1 from workspace_excluded_videos where workspace_id = ${from}`).toHaveLength(1);
    });

    it("409 with a clear message when the target already has the same source, changing nothing", async () => {
      const from = await workspace(a, "move-conflict-from");
      const to = await workspace(a, "move-conflict-to");
      const src = await source(from, "@dup");
      await source(to, "@dup");
      const res = await as("a", `/v1/workspaces/${from}/sources/${src}/move`, "POST", { workspace_id: to });
      expect(res.status).toBe(409);
      expect(await json(res)).toEqual({ error: "source_exists", message: "The target workspace already has this source" });
      expect(one(await sql`select workspace_id from sources where id = ${src}`).workspace_id).toBe(from);
    });

    it("400 on a missing or same-workspace target; 404 for a foreign target, foreign workspace or foreign source", async () => {
      const from = await workspace(a, "move-validation");
      const src = await source(from, "@move-validation");
      const theirs = await workspace(b, "move-theirs");
      const theirSrc = await source(theirs, "@move-theirs");
      const mine = await workspace(a, "move-mine");
      for (const body of [{}, { workspace_id: 5 }, { workspace_id: from }, null]) {
        const res = await as("a", `/v1/workspaces/${from}/sources/${src}/move`, "POST", body);
        expect(res.status, JSON.stringify(body)).toBe(400);
        expect((await json<{ error: string }>(res)).error).toBe("invalid_request");
      }
      for (const target of [theirs, MISSING, "nope"]) {
        const res = await as("a", `/v1/workspaces/${from}/sources/${src}/move`, "POST", { workspace_id: target });
        expect(res.status, target).toBe(404);
        expect(await json(res)).toEqual(NOT_FOUND);
      }
      expect((await as("a", `/v1/workspaces/${theirs}/sources/${theirSrc}/move`, "POST", { workspace_id: mine })).status).toBe(404);
      expect((await as("a", `/v1/workspaces/${from}/sources/${theirSrc}/move`, "POST", { workspace_id: mine })).status).toBe(404);
      expect(one(await sql`select workspace_id from sources where id = ${src}`).workspace_id).toBe(from);
      expect(one(await sql`select workspace_id from sources where id = ${theirSrc}`).workspace_id).toBe(theirs);
    });
  });

  describe("POST /v1/workspaces/:id/videos/:videoId/retry", () => {
    it("requeues the failed ingest job of one video and sets it pending", async () => {
      const ws = await workspace(a, "retry");
      const src = await source(ws, "@retry");
      const failed = await video(src, "failed", false);
      const otherFailed = await video(src, "failed", false);
      await sql`update videos set error = 'boom', attempts = 3 where id = ${failed}`;
      await job("ingest_video", "video_id", failed, "failed", "boom");
      await job("ingest_video", "video_id", otherFailed, "failed", "boom");
      await sql`update jobs set attempts = 5 where payload ->> 'video_id' = ${failed}`;

      const res = await as("a", `/v1/workspaces/${ws}/videos/${failed}/retry`, "POST");
      expect(res.status).toBe(202);
      expect(await json(res)).toEqual({ queued: true });
      expect(await jobsOf("ingest_video", "video_id", failed)).toEqual([{ state: "queued", attempts: 0 }]);
      expect(await sql`select state, error, attempts from videos where id = ${failed}`).toEqual([{ state: "pending", error: null, attempts: 0 }]);
      expect(one(await sql`select state from videos where id = ${otherFailed}`).state).toBe("failed");
      expect(await jobsOf("ingest_video", "video_id", otherFailed)).toEqual([{ state: "failed", attempts: 0 }]);
    });

    it("queues a new job when the failed video has none, and never duplicates a queued one", async () => {
      const ws = await workspace(a, "retry-nojob");
      const src = await source(ws, "@retry-nojob");
      const failed = await video(src, "failed", false);
      expect((await as("a", `/v1/workspaces/${ws}/videos/${failed}/retry`, "POST")).status).toBe(202);
      expect(await jobsOf("ingest_video", "video_id", failed)).toHaveLength(1);
      await sql`update videos set state = 'failed' where id = ${failed}`;
      expect((await as("a", `/v1/workspaces/${ws}/videos/${failed}/retry`, "POST")).status).toBe(202);
      expect(await jobsOf("ingest_video", "video_id", failed)).toHaveLength(1);
    });

    it("409 for a video that is not failed, changing nothing", async () => {
      const ws = await workspace(a, "retry-notfailed");
      const src = await source(ws, "@retry-notfailed");
      for (const state of ["indexed", "pending", "no_captions"]) {
        const v = await video(src, state, false);
        const res = await as("a", `/v1/workspaces/${ws}/videos/${v}/retry`, "POST");
        expect(res.status, state).toBe(409);
        expect(await json(res)).toEqual({ error: "video_not_failed", message: "Only failed videos can be retried" });
        expect(one(await sql`select state from videos where id = ${v}`).state).toBe(state);
        expect(await jobsOf("ingest_video", "video_id", v)).toEqual([]);
      }
    });

    it("404 for a video outside the workspace, a foreign workspace or a malformed id", async () => {
      const mine = await workspace(a, "retry-mine");
      const theirs = await workspace(b, "retry-theirs");
      const theirVideo = await video(await source(theirs, "@retry-theirs"), "failed", false);
      for (const [ws, v] of [[mine, theirVideo], [theirs, theirVideo], [mine, MISSING], [mine, "nope"]] as const) {
        expect((await as("a", `/v1/workspaces/${ws}/videos/${v}/retry`, "POST")).status, `${ws}/${v}`).toBe(404);
      }
      expect(one(await sql`select state from videos where id = ${theirVideo}`).state).toBe("failed");
      expect(await jobsOf("ingest_video", "video_id", theirVideo)).toEqual([]);
    });
  });

  describe("PATCH /v1/workspaces/:id/videos/:videoId (exclude / include)", () => {
    it("excludes and includes a video; the Library flags it and counts stay coherent", async () => {
      const ws = await workspace(a, "exclude");
      const src = await source(ws, "@exclude");
      const kept = await video(src, "indexed", false);
      const hidden = await video(src, "indexed", false);
      const failed = await video(src, "failed", false);

      const res = await as("a", `/v1/workspaces/${ws}/videos/${hidden}`, "PATCH", { excluded: true });
      expect(res.status).toBe(200);
      expect(await json(res)).toEqual({ id: hidden, excluded: true });
      expect((await as("a", `/v1/workspaces/${ws}/videos/${hidden}`, "PATCH", { excluded: true })).status).toBe(200);
      expect(await sql`select 1 from workspace_excluded_videos where workspace_id = ${ws}`).toHaveLength(1);

      const lib = await json<{ videos: { id: string; state: string; excluded: boolean }[]; total: number; counts: Record<string, number> }>(
        await as("a", `/v1/workspaces/${ws}/videos`),
      );
      expect(lib.videos.find((v) => v.id === hidden)).toMatchObject({ state: "indexed", excluded: true });
      expect(lib.videos.find((v) => v.id === kept)).toMatchObject({ excluded: false });
      expect(lib.counts).toEqual({ all: 3, indexed: 1, pending: 0, no_captions: 0, failed: 1, excluded: 1 });
      expect(lib.total).toBe(3);
      expect(failed).toBeTruthy();
      // Ingest progress and the workspace count leave the excluded video out too.
      expect(await json(await as("a", `/v1/workspaces/${ws}/sources`))).toMatchObject([
        { videos_total: 2, videos_indexed: 1, videos_failed: 1 },
      ]);

      const onlyExcluded = await json<{ videos: { id: string }[]; total: number }>(await as("a", `/v1/workspaces/${ws}/videos?state=excluded`));
      expect(onlyExcluded.videos.map((v) => v.id)).toEqual([hidden]);
      expect(onlyExcluded.total).toBe(1);
      const onlyIndexed = await json<{ videos: { id: string }[]; total: number }>(await as("a", `/v1/workspaces/${ws}/videos?state=indexed`));
      expect(onlyIndexed.videos.map((v) => v.id)).toEqual([kept]);
      expect(onlyIndexed.total).toBe(1);
      expect((await json<{ videos_indexed: number }[]>(await as("a", "/v1/workspaces"))).find((w) => (w as unknown as { id: string }).id === ws)!.videos_indexed).toBe(1);

      const back = await as("a", `/v1/workspaces/${ws}/videos/${hidden}`, "PATCH", { excluded: false });
      expect(await json(back)).toEqual({ id: hidden, excluded: false });
      expect(await sql`select 1 from workspace_excluded_videos where workspace_id = ${ws}`).toHaveLength(0);
      const after = await json<{ counts: Record<string, number> }>(await as("a", `/v1/workspaces/${ws}/videos`));
      expect(after.counts).toEqual({ all: 3, indexed: 2, pending: 0, no_captions: 0, failed: 1, excluded: 0 });
    });

    it("exclusion is per workspace: a shared video stays visible in the other workspace", async () => {
      const w1 = await workspace(a, "exclude-shared-1");
      const w2 = await workspace(a, "exclude-shared-2");
      const s1 = await source(w1, "@shared-x");
      const s2 = await source(w2, "@shared-x");
      const v = await video(s1, "indexed", false);
      await sql`insert into source_videos (source_id, video_id) values (${s2}, ${v})`;
      await as("a", `/v1/workspaces/${w1}/videos/${v}`, "PATCH", { excluded: true });
      const other = await json<{ videos: { excluded: boolean }[] }>(await as("a", `/v1/workspaces/${w2}/videos`));
      expect(other.videos).toMatchObject([{ excluded: false }]);
    });

    it("400 when excluded is not a boolean; 404 for a video outside the workspace or a foreign workspace", async () => {
      const ws = await workspace(a, "exclude-validation");
      const v = await video(await source(ws, "@exclude-validation"), "indexed", false);
      for (const body of [{}, { excluded: "yes" }, null]) {
        const res = await as("a", `/v1/workspaces/${ws}/videos/${v}`, "PATCH", body);
        expect(res.status, JSON.stringify(body)).toBe(400);
        expect(await json(res)).toEqual({ error: "invalid_request", message: "excluded must be a boolean" });
      }
      const theirs = await workspace(b, "exclude-theirs");
      const theirVideo = await video(await source(theirs, "@exclude-theirs"), "indexed", false);
      for (const [target, vid] of [[ws, theirVideo], [theirs, theirVideo], [ws, "nope"]] as const) {
        expect((await as("a", `/v1/workspaces/${target}/videos/${vid}`, "PATCH", { excluded: true })).status, `${target}/${vid}`).toBe(404);
      }
      expect(await count(sql`select 1 from workspace_excluded_videos where workspace_id in (${ws}, ${theirs})`)).toBe(0);
    });
  });

  describe("existing behavior is unchanged", () => {
    it("a Library without exclusions shows the previous states and counts, with excluded at 0", async () => {
      const ws = await workspace(a, "preserve-library");
      const src = await source(ws, "@preserve");
      await video(src, "indexed", false);
      await video(src, "captions", false);
      await video(src, "no_captions", false);
      const lib = await json<{ videos: { excluded: boolean }[]; total: number; counts: Record<string, number> }>(
        await as("a", `/v1/workspaces/${ws}/videos?state=pending`),
      );
      expect(lib.total).toBe(1);
      expect(lib.videos).toMatchObject([{ excluded: false }]);
      expect(lib.counts).toEqual({ all: 3, indexed: 1, pending: 1, no_captions: 1, failed: 0, excluded: 0 });
    });

    it("creating a workspace and adding and removing a source still work", async () => {
      const created = await as("a", "/v1/workspaces", "POST", { name: "wsmanage-db-test preserve-create" });
      expect(created.status).toBe(201);
      const ws = (await json<{ id: string }>(created)).id;
      const added = await as("a", `/v1/workspaces/${ws}/sources`, "POST", { ref: "@PreserveWsManage" });
      expect(added.status).toBe(201);
      const srcId = (await json<{ id: string; sync_enabled: boolean }>(added));
      expect(srcId.sync_enabled).toBe(true);
      expect((await as("a", `/v1/workspaces/${ws}/sources/${srcId.id}`, "DELETE")).status).toBe(204);
      await sql`delete from jobs where payload ->> 'source_id' = ${srcId.id}`;
    });
  });
});
