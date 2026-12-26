import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPgRepository } from "../src/repository.js";

// Runs against a migrated Postgres (CI node job, or `make migrate` locally); skipped otherwise.
const url = process.env.DATABASE_URL_TEST;
const DOMAIN = "@repo-db-test.example.com";
const one = <T>(rows: T[]): T => rows[0]!;
const MISSING = "99999999-9999-4999-8999-999999999999";

describe.skipIf(!url)("owner-scoped repository on the real schema", () => {
  const sql = postgres(url!, { max: 2 });
  const repo = createPgRepository(url!);
  let a = "";
  let b = "";
  let unowned = "";

  const jobsFor = (sourceId: string) =>
    sql<{ state: string; payload: unknown }[]>`
      select state, payload from jobs where kind = 'sync_source' and payload ->> 'source_id' = ${sourceId}`;

  async function cleanup() {
    const users = await sql<{ id: string }[]>`select id from users where email like ${"%" + DOMAIN}`;
    const ids = users.map((u) => u.id);
    const sources = await sql<{ id: string }[]>`
      select s.id from sources s join workspaces w on w.id = s.workspace_id
      where w.owner_id = any(${ids}::uuid[]) or w.name like 'repo-db-test %'`;
    for (const s of sources) await sql`delete from jobs where payload ->> 'source_id' = ${s.id}`;
    await sql`delete from workspaces where owner_id = any(${ids}::uuid[]) or name like 'repo-db-test %'`;
    const vids = await sql<{ id: string }[]>`select id from videos where youtube_id like 'repodbtest%'`;
    for (const v of vids) await sql`delete from jobs where payload ->> 'video_id' = ${v.id}`;
    await sql`delete from videos where youtube_id like 'repodbtest%'`;
    await sql`delete from users where email like ${"%" + DOMAIN}`;
  }

  beforeAll(async () => {
    await cleanup();
    a = one(await sql<{ id: string }[]>`
      insert into users (email, name) values (${"a" + DOMAIN}, 'A') returning id`).id;
    b = one(await sql<{ id: string }[]>`
      insert into users (email, name) values (${"b" + DOMAIN}, 'B') returning id`).id;
    unowned = one(await sql<{ id: string }[]>`
      insert into workspaces (name) values ('repo-db-test unowned') returning id`).id;
  });
  afterAll(async () => {
    await cleanup();
    await repo.close();
    await sql.end();
  });

  it("createWorkspace sets the owner and returns the summary", async () => {
    const ws = await repo.createWorkspace(a, "repo-db-test mine");
    expect(ws).toEqual({ id: expect.stringMatching(/^[0-9a-f-]{36}$/), name: "repo-db-test mine", videos_indexed: 0 });
    const [row] = await sql`select owner_id from workspaces where id = ${ws.id}`;
    expect(row!.owner_id).toBe(a);
  });

  it("lists only the caller's workspaces", async () => {
    const wsB = await repo.createWorkspace(b, "repo-db-test theirs");
    const mineA = (await repo.listWorkspaces(a)).map((w) => w.name);
    const mineB = (await repo.listWorkspaces(b)).map((w) => w.id);
    expect(mineA).toEqual(["repo-db-test mine"]);
    expect(mineB).toEqual([wsB.id]);
  });

  it("hides unowned, foreign, unknown and non-uuid workspaces", async () => {
    const wsA = one(await repo.listWorkspaces(a)).id;
    expect(await repo.workspaceExists(a, wsA)).toBe(true);
    expect(await repo.workspaceExists(b, wsA)).toBe(false);
    expect(await repo.workspaceExists(a, unowned)).toBe(false);
    expect(await repo.workspaceExists(a, MISSING)).toBe(false);
    expect(await repo.workspaceExists(a, "nope")).toBe(false);
    expect(await repo.listSources(b, wsA)).toEqual([]);
    expect(await repo.addSource(b, wsA, { kind: "video", ref: "kIMoP25meEo" })).toBeNull();
    expect(await repo.addSource(a, unowned, { kind: "video", ref: "kIMoP25meEo" })).toBeNull();
    expect(await repo.addSource(a, "nope", { kind: "video", ref: "kIMoP25meEo" })).toBeNull();
    const rows = await sql`select 1 from sources where workspace_id in (${wsA}, ${unowned})`;
    expect(rows).toHaveLength(0);
  });

  it("addSource inserts the row and exactly one queued sync_source job", async () => {
    const wsA = one(await repo.listWorkspaces(a)).id;
    const res = await repo.addSource(a, wsA, { kind: "channel", ref: "@RepoDbTest" });
    expect(res?.created).toBe(true);
    expect(res?.source).toMatchObject({
      kind: "channel",
      youtube_ref: "@RepoDbTest",
      title: null,
      last_synced_at: null,
      videos_total: 0,
      videos_indexed: 0,
      videos_pending: 0,
      videos_failed: 0,
      videos_no_captions: 0,
      skipped_videos: 0,
      videos_waiting_budget: 0,
      next_sync_at: null,
    });
    const jobs = await jobsFor(res!.source.id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toEqual({ state: "queued", payload: { source_id: res!.source.id } });
    expect((await repo.listSources(a, wsA)).map((s) => s.id)).toEqual([res!.source.id]);
  });

  it("listSources reports skipped_videos from the source row", async () => {
    const wsA = one(await repo.listWorkspaces(a)).id;
    const [src] = await repo.listSources(a, wsA);
    await sql`update sources set skipped_videos = 7 where id = ${src!.id}`;
    expect((await repo.listSources(a, wsA))[0]).toMatchObject({ id: src!.id, skipped_videos: 7 });
    await sql`update sources set skipped_videos = 0 where id = ${src!.id}`;
  });

  describe("budget wait and next sync", () => {
    const BUDGET = "monthly transcript budget reached";
    let ws = "";
    let channel = "";

    async function video(sourceId: string, ytId: string, job: { state: string; error: string | null } | null, state = "pending") {
      const v = one(await sql<{ id: string }[]>`
        insert into videos (youtube_id, state) values (${ytId}, ${state}) returning id`);
      await sql`insert into source_videos (source_id, video_id) values (${sourceId}, ${v.id})`;
      if (job) {
        await sql`insert into jobs (kind, payload, state, last_error)
          values ('ingest_video', ${sql.json({ video_id: v.id })}, ${job.state}, ${job.error})`;
      }
    }

    it("counts only pending videos whose queued ingest job waits on the budget", async () => {
      ws = (await repo.createWorkspace(a, "repo-db-test budget")).id;
      const res = await repo.addSource(a, ws, { kind: "channel", ref: "@RepoDbBudget" });
      channel = res!.source.id;
      await video(channel, "repodbtest01", { state: "queued", error: BUDGET });
      await video(channel, "repodbtest02", { state: "queued", error: BUDGET });
      await video(channel, "repodbtest03", { state: "queued", error: "monthly transcript budget reached soon" });
      await video(channel, "repodbtest04", { state: "queued", error: null });
      await video(channel, "repodbtest05", { state: "running", error: BUDGET });
      await video(channel, "repodbtest06", { state: "done", error: BUDGET });
      await video(channel, "repodbtest07", null);
      await video(channel, "repodbtest08", { state: "queued", error: BUDGET }, "indexed");
      const src = one((await repo.listSources(a, ws)).filter((s) => s.id === channel));
      expect(src.videos_waiting_budget).toBe(2);
      expect(src.videos_total).toBe(8);
    });

    it("next_sync_at is last_synced_at plus the sync interval", async () => {
      await sql`update sources set last_synced_at = '2026-12-18T10:00:00Z', sync_enabled = true where id = ${channel}`;
      const src = one((await repo.listSources(a, ws)).filter((s) => s.id === channel));
      expect(new Date(src.next_sync_at!).toISOString()).toBe("2026-12-19T10:00:00.000Z");
      const hourly = createPgRepository(url!, { syncIntervalHours: 6 });
      try {
        const six = one((await hourly.listSources(a, ws)).filter((s) => s.id === channel));
        expect(new Date(six.next_sync_at!).toISOString()).toBe("2026-12-18T16:00:00.000Z");
      } finally {
        await hourly.close();
      }
    });

    it("next_sync_at is null when never synced or when sync is disabled", async () => {
      await sql`update sources set last_synced_at = null where id = ${channel}`;
      expect(one((await repo.listSources(a, ws)).filter((s) => s.id === channel)).next_sync_at).toBeNull();
      await sql`update sources set last_synced_at = now(), sync_enabled = false where id = ${channel}`;
      expect(one((await repo.listSources(a, ws)).filter((s) => s.id === channel)).next_sync_at).toBeNull();
    });

    it("next_sync_at is null for video sources even when synced", async () => {
      const res = await repo.addSource(a, ws, { kind: "video", ref: "kIMoP25meEo" });
      await sql`update sources set last_synced_at = now() where id = ${res!.source.id}`;
      const src = one((await repo.listSources(a, ws)).filter((s) => s.id === res!.source.id));
      expect(src.next_sync_at).toBeNull();
      expect(src.last_synced_at).not.toBeNull();
    });
  });

  it("adding the same source again creates no second job and reports created=false", async () => {
    const wsA = one(await repo.listWorkspaces(a)).id;
    const again = await repo.addSource(a, wsA, { kind: "channel", ref: "@RepoDbTest" });
    expect(again?.created).toBe(false);
    expect(await jobsFor(again!.source.id)).toHaveLength(1);
    expect(await repo.listSources(a, wsA)).toHaveLength(1);
  });

  it("removeSource deletes only within the owner's workspace", async () => {
    const wsA = one(await repo.listWorkspaces(a)).id;
    const wsB = one(await repo.listWorkspaces(b)).id;
    const [src] = await repo.listSources(a, wsA);
    expect(await repo.removeSource(b, wsA, src!.id)).toBe(false);
    expect(await repo.removeSource(a, wsB, src!.id)).toBe(false);
    expect(await repo.removeSource(a, wsA, "nope")).toBe(false);
    expect(await repo.removeSource(a, wsA, MISSING)).toBe(false);
    expect(await repo.listSources(a, wsA)).toHaveLength(1);

    expect(await repo.removeSource(a, wsA, src!.id)).toBe(true);
    expect(await repo.listSources(a, wsA)).toEqual([]);
    expect(await repo.removeSource(a, wsA, src!.id)).toBe(false);
  });
  describe("listVideos", () => {
    let ws = "";
    let other = "";
    let channel = "";
    let playlist = "";
    let foreignSource = "";
    const ids: Record<string, string> = {};
    const PAGE = { limit: 50, offset: 0 };

    async function video(name: string, state: string, title: string | null, publishedAt: string | null, sources: string[]) {
      const v = one(await sql<{ id: string }[]>`
        insert into videos (youtube_id, state, title, published_at, duration_s)
        values (${"repodbtestlib" + name}, ${state}, ${title}, ${publishedAt}, 100) returning id`);
      ids[name] = v.id;
      for (const source of sources) await sql`insert into source_videos (source_id, video_id) values (${source}, ${v.id})`;
    }
    const names = (page: { videos: { id: string }[] } | null) =>
      page!.videos.map((v) => Object.keys(ids).find((k) => ids[k] === v.id));

    beforeAll(async () => {
      ws = (await repo.createWorkspace(a, "repo-db-test library")).id;
      other = (await repo.createWorkspace(b, "repo-db-test library other")).id;
      channel = one(await sql<{ id: string }[]>`
        insert into sources (workspace_id, kind, youtube_ref, title) values (${ws}, 'channel', '@RepoLibChan', 'Lib channel') returning id`).id;
      playlist = one(await sql<{ id: string }[]>`
        insert into sources (workspace_id, kind, youtube_ref) values (${ws}, 'playlist', 'PLrepolib') returning id`).id;
      foreignSource = one(await sql<{ id: string }[]>`
        insert into sources (workspace_id, kind, youtube_ref) values (${other}, 'channel', '@RepoLibOther') returning id`).id;
      await video("01", "indexed", "Alpha", "2026-03-01T00:00:00Z", [channel, playlist, foreignSource]);
      await video("02", "pending", "Delta", "2026-02-01T00:00:00Z", [channel]);
      await video("03", "captions", "Beta", null, [channel]);
      await video("04", "cleaned", "Zed", "2026-03-01T00:00:00Z", [channel]);
      await video("05", "no_captions", "100%_done", "2026-01-01T00:00:00Z", [playlist]);
      await video("06", "failed", "Gamma", null, [playlist]);
      await video("07", "indexed", null, "2025-12-01T00:00:00Z", [channel]);
      await video("08", "indexed", "Not mine", "2026-04-01T00:00:00Z", [foreignSource]);
    });

    it("lists each video once with the contract shape, ordered by date desc, nulls last, then title", async () => {
      const page = await repo.listVideos(a, ws, PAGE);
      expect(names(page)).toEqual(["01", "04", "02", "05", "07", "03", "06"]);
      expect(page!.total).toBe(7);
      expect(page!.videos[0]).toEqual({
        id: ids["01"],
        youtube_id: "repodbtestlib01",
        title: "Alpha",
        published_at: "2026-03-01T00:00:00.000Z",
        duration_s: 100,
        state: "indexed",
        excluded: false,
        source_ids: [channel, playlist],
        url: "https://www.youtube.com/watch?v=repodbtestlib01",
      });
      expect(page!.videos[5]).toMatchObject({ title: "Beta", published_at: null });
      expect(page!.videos[4]).toMatchObject({ title: null });
    });

    it("lists only this workspace's sources in source_ids", async () => {
      const page = await repo.listVideos(a, ws, PAGE);
      expect(page!.videos.flatMap((v) => v.source_ids)).not.toContain(foreignSource);
      expect(names(page)).not.toContain("08");
      const theirs = await repo.listVideos(b, other, PAGE);
      expect(names(theirs)).toEqual(["08", "01"]);
      expect(theirs!.videos[1]!.source_ids).toEqual([foreignSource]);
    });

    it("maps pending, captions and cleaned to pending and counts every state", async () => {
      const page = await repo.listVideos(a, ws, PAGE);
      const state = (n: string) => page!.videos.find((v) => v.id === ids[n])!.state;
      expect([state("02"), state("03"), state("04"), state("05"), state("06"), state("07")]).toEqual([
        "pending", "pending", "pending", "no_captions", "failed", "indexed",
      ]);
      expect(page!.counts).toEqual({ all: 7, indexed: 2, pending: 3, no_captions: 1, failed: 1, excluded: 0 });
    });

    it("filters by state; counts and the other states ignore the state filter", async () => {
      const pending = await repo.listVideos(a, ws, { ...PAGE, state: "pending" });
      expect(names(pending)).toEqual(["04", "02", "03"]);
      expect(pending!.total).toBe(3);
      expect(pending!.counts).toEqual({ all: 7, indexed: 2, pending: 3, no_captions: 1, failed: 1, excluded: 0 });
      const failed = await repo.listVideos(a, ws, { ...PAGE, state: "failed" });
      expect(names(failed)).toEqual(["06"]);
      expect(failed!.total).toBe(1);
    });

    it("filters by source of this workspace, counting only that source", async () => {
      const page = await repo.listVideos(a, ws, { ...PAGE, source: playlist });
      expect(names(page)).toEqual(["01", "05", "06"]);
      expect(page!.total).toBe(3);
      expect(page!.counts).toEqual({ all: 3, indexed: 1, pending: 0, no_captions: 1, failed: 1, excluded: 0 });
      const none = await repo.listVideos(a, ws, { ...PAGE, source: playlist, state: "pending" });
      expect(none!.videos).toEqual([]);
      expect(none!.total).toBe(0);
      expect(none!.counts.all).toBe(3);
    });

    it("returns null for a source of another workspace, an unknown or a non-uuid source", async () => {
      expect(await repo.listVideos(a, ws, { ...PAGE, source: foreignSource })).toBeNull();
      expect(await repo.listVideos(a, ws, { ...PAGE, source: MISSING })).toBeNull();
      expect(await repo.listVideos(a, ws, { ...PAGE, source: "nope" })).toBeNull();
    });

    it("returns null for a foreign, unowned, unknown or non-uuid workspace", async () => {
      expect(await repo.listVideos(b, ws, PAGE)).toBeNull();
      expect(await repo.listVideos(a, unowned, PAGE)).toBeNull();
      expect(await repo.listVideos(a, MISSING, PAGE)).toBeNull();
      expect(await repo.listVideos(a, "nope", PAGE)).toBeNull();
    });

    it("matches q on the title case-insensitively and applies it to the counts", async () => {
      const page = await repo.listVideos(a, ws, { ...PAGE, q: "ALPH" });
      expect(names(page)).toEqual(["01"]);
      expect(page!.counts).toEqual({ all: 1, indexed: 1, pending: 0, no_captions: 0, failed: 0, excluded: 0 });
      const withState = await repo.listVideos(a, ws, { ...PAGE, q: "a", state: "failed" });
      expect(names(withState)).toEqual(["06"]);
      expect(withState!.counts.all).toBe(4);
    });

    it("treats % and _ in q literally", async () => {
      expect(names(await repo.listVideos(a, ws, { ...PAGE, q: "%" }))).toEqual(["05"]);
      expect(names(await repo.listVideos(a, ws, { ...PAGE, q: "_d" }))).toEqual(["05"]);
      expect(names(await repo.listVideos(a, ws, { ...PAGE, q: "0%_" }))).toEqual(["05"]);
      expect(names(await repo.listVideos(a, ws, { ...PAGE, q: "\\" }))).toEqual([]);
      expect((await repo.listVideos(a, ws, { ...PAGE, q: "zzz" }))!.total).toBe(0);
    });

    it("pages with limit and offset while total and counts stay whole", async () => {
      const first = await repo.listVideos(a, ws, { limit: 3, offset: 0 });
      const second = await repo.listVideos(a, ws, { limit: 3, offset: 3 });
      const past = await repo.listVideos(a, ws, { limit: 3, offset: 30 });
      expect(names(first)).toEqual(["01", "04", "02"]);
      expect(names(second)).toEqual(["05", "07", "03"]);
      expect(past!.videos).toEqual([]);
      for (const p of [first, second, past]) {
        expect(p!.total).toBe(7);
        expect(p!.counts.all).toBe(7);
      }
    });
  });
});
