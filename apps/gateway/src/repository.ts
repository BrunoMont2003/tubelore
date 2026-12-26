import postgres from "postgres";
import type { SourceRef } from "./youtube.js";

export interface WorkspaceSummary {
  id: string;
  name: string;
  videos_indexed: number;
}

/**
 * Ingest progress of one source; pending covers every non-final state (pending, captions, cleaned).
 * Videos the owner excluded from the workspace are not counted.
 */
export interface SourceProgress {
  id: string;
  kind: string;
  youtube_ref: string;
  title: string | null;
  /** False while the owner has paused auto-sync; "sync now" still works. */
  sync_enabled: boolean;
  last_synced_at: string | null;
  videos_total: number;
  videos_indexed: number;
  videos_pending: number;
  videos_failed: number;
  videos_no_captions: number;
  /** Videos left out by the owner's video limit at the last sync. */
  skipped_videos: number;
  /** Pending videos paused until next month by the worker's paid-transcript budget. */
  videos_waiting_budget: number;
  /** Next scheduled check; null for video sources, when sync is off, or before the first sync. */
  next_sync_at: string | null;
}

export type VideoState = "indexed" | "pending" | "no_captions" | "failed";
/** Library filter: a processing state, or the videos the owner excluded from the workspace. */
export type VideoFilter = VideoState | "excluded";

export interface LibraryVideo {
  id: string;
  youtube_id: string;
  title: string | null;
  published_at: string | null;
  duration_s: number | null;
  /** Public state; pending covers the DB states pending, captions and cleaned. */
  state: VideoState;
  /** Left out of answers and Deep mode in this workspace; `state` keeps the processing state. */
  excluded: boolean;
  /** The caller's workspace sources that contain the video. */
  source_ids: string[];
  url: string;
}

export interface VideoQuery {
  /** Source of this workspace; anything else makes the listing null. */
  source?: string;
  state?: VideoFilter;
  /** Title substring, matched case-insensitively and literally. */
  q?: string;
  limit: number;
  offset: number;
}

export interface VideoPage {
  videos: LibraryVideo[];
  /** Videos matching every filter. */
  total: number;
  /** Per-state totals under `source` and `q`, ignoring `state`; excluded videos count only under `excluded`. */
  counts: { all: number; indexed: number; pending: number; no_captions: number; failed: number; excluded: number };
}

/** Every method is scoped to `ownerId`: workspaces the caller does not own behave as if they did not exist. */
export interface WorkspaceRepository {
  listWorkspaces(ownerId: string): Promise<WorkspaceSummary[]>;
  workspaceExists(ownerId: string, id: string): Promise<boolean>;
  listSources(ownerId: string, workspaceId: string): Promise<SourceProgress[]>;
  /** Null when the caller does not own the workspace or `query.source` is not one of its sources. */
  listVideos(ownerId: string, workspaceId: string, query: VideoQuery): Promise<VideoPage | null>;
  createWorkspace(ownerId: string, name: string): Promise<WorkspaceSummary>;
  /** Null when the caller does not own the workspace; `created` is false when the source already existed. */
  addSource(
    ownerId: string,
    workspaceId: string,
    source: SourceRef,
  ): Promise<{ created: boolean; source: SourceProgress } | null>;
  /** False when the source is not in the caller's workspace. */
  removeSource(ownerId: string, workspaceId: string, sourceId: string): Promise<boolean>;
  /** Null when the caller does not own the workspace. */
  renameWorkspace(ownerId: string, workspaceId: string, name: string): Promise<WorkspaceSummary | null>;
  /**
   * Deletes the workspace with its sources and links, then the videos (with chunks and ingest
   * jobs) that no remaining source references. False when the caller does not own the workspace.
   */
  deleteWorkspace(ownerId: string, workspaceId: string): Promise<boolean>;
  /** Null when the source is not in the caller's workspace. */
  setSourceSync(ownerId: string, workspaceId: string, sourceId: string, enabled: boolean): Promise<SourceProgress | null>;
  /** Null when the source is not in the caller's workspace; `queued` is false when a sync is already queued or running. */
  syncSourceNow(ownerId: string, workspaceId: string, sourceId: string): Promise<{ queued: boolean } | null>;
  /** Moves the source to another workspace of the same owner. */
  moveSource(ownerId: string, workspaceId: string, sourceId: string, targetId: string): Promise<MoveResult>;
  /** Requeues one failed video's ingest job. `not_found` covers videos outside the caller's workspace. */
  retryVideo(ownerId: string, workspaceId: string, videoId: string): Promise<"queued" | "not_found" | "not_failed">;
  /** False when the video is not in the caller's workspace. Idempotent. */
  setVideoExcluded(ownerId: string, workspaceId: string, videoId: string, excluded: boolean): Promise<boolean>;
}

export type MoveResult =
  | { status: "moved"; source: SourceProgress }
  | { status: "source_not_found" }
  | { status: "target_not_found" }
  | { status: "conflict" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SYNC_SOURCE = "sync_source";
const INGEST_VIDEO = "ingest_video";
const UNIQUE_VIOLATION = "23505";
/** `last_error` the worker sets when it requeues an ingest job because the monthly budget is spent. */
const BUDGET_REACHED = "monthly transcript budget reached";

export interface RepositoryOptions {
  /** Same meaning as the worker's SYNC_INTERVAL_HOURS. */
  syncIntervalHours?: number;
}

export function createPgRepository(
  databaseUrl: string,
  options: RepositoryOptions = {},
): WorkspaceRepository & { close(): Promise<void> } {
  const syncIntervalHours = options.syncIntervalHours ?? 24;
  const sql = postgres(databaseUrl, { max: 5 });

  const progress = (db: postgres.Sql, where: postgres.PendingQuery<postgres.Row[]>) =>
    db<SourceProgress[]>`
      select s.id, s.kind, s.youtube_ref, s.title, s.sync_enabled, s.last_synced_at, s.skipped_videos,
             case when s.kind <> 'video' and s.sync_enabled and s.last_synced_at is not null
                  then s.last_synced_at + make_interval(hours => ${syncIntervalHours}::int) end as next_sync_at,
             count(v.id)::int as videos_total,
             count(v.id) filter (where v.state = 'indexed')::int as videos_indexed,
             count(v.id) filter (where v.state in ('pending', 'captions', 'cleaned'))::int as videos_pending,
             count(v.id) filter (where v.state = 'failed')::int as videos_failed,
             count(v.id) filter (where v.state = 'no_captions')::int as videos_no_captions,
             count(v.id) filter (
               where v.state = 'pending' and exists (
                 select 1 from jobs j
                 where j.kind = 'ingest_video' and j.state = 'queued'
                   and j.last_error = ${BUDGET_REACHED} and j.payload ->> 'video_id' = v.id::text)
             )::int as videos_waiting_budget
      from sources s
      left join source_videos sv on sv.source_id = s.id
      left join videos v on v.id = sv.video_id
        and not exists (select 1 from workspace_excluded_videos x where x.workspace_id = s.workspace_id and x.video_id = v.id)
      where ${where}
      group by s.id
      order by s.created_at, s.youtube_ref`;

  const owns = async (db: postgres.Sql, ownerId: string, id: string) => {
    if (!UUID.test(ownerId) || !UUID.test(id)) return false;
    const rows = await db`select 1 from workspaces where id = ${id} and owner_id = ${ownerId}`;
    return rows.length > 0;
  };

  const summaries = (db: postgres.Sql, ownerId: string, only?: string) =>
    db<WorkspaceSummary[]>`
      select w.id, w.name,
             count(distinct v.id) filter (where v.state = 'indexed' and x.video_id is null)::int as videos_indexed
      from workspaces w
      left join sources s on s.workspace_id = w.id
      left join source_videos sv on sv.source_id = s.id
      left join videos v on v.id = sv.video_id
      left join workspace_excluded_videos x on x.workspace_id = w.id and x.video_id = v.id
      where w.owner_id = ${ownerId} ${only === undefined ? db`` : db`and w.id = ${only}`}
      group by w.id
      order by w.created_at, w.name`;

  /** Same deduped enqueue as the worker's `_enqueue_unique`: nothing is added while one is queued or running. */
  const enqueueUnique = async (db: postgres.Sql, kind: string, key: string, id: string, payload: Record<string, string>) => {
    const pending = await db`
      select 1 from jobs where kind = ${kind} and payload ->> ${key} = ${id} and state in ('queued', 'running') limit 1`;
    if (pending.length > 0) return false;
    await db`insert into jobs (kind, payload, run_after) values (${kind}, ${db.json(payload)}, now())`;
    return true;
  };

  const inWorkspace = (workspaceId: string, videoId: string) => sql`
    exists (select 1 from source_videos sv join sources s on s.id = sv.source_id
            where sv.video_id = ${videoId} and s.workspace_id = ${workspaceId})`;

  return {
    async listWorkspaces(ownerId) {
      if (!UUID.test(ownerId)) return [];
      return summaries(sql, ownerId);
    },
    workspaceExists: (ownerId, id) => owns(sql, ownerId, id),
    async listSources(ownerId, workspaceId) {
      if (!(await owns(sql, ownerId, workspaceId))) return [];
      return progress(sql, sql`s.workspace_id = ${workspaceId}`);
    },
    async listVideos(ownerId, workspaceId, query) {
      if (!(await owns(sql, ownerId, workspaceId))) return null;
      if (query.source !== undefined) {
        if (!UUID.test(query.source)) return null;
        const found = await sql`select 1 from sources where id = ${query.source} and workspace_id = ${workspaceId}`;
        if (found.length === 0) return null;
      }
      const inSource =
        query.source === undefined ? sql`` : sql`and s.id = ${query.source}`;
      const titleMatch =
        query.q === undefined ? sql`` : sql`and v.title ilike ${"%" + query.q.replace(/[\\%_]/g, "\\$&") + "%"}`;
      // One row per video; public_state folds the three in-progress DB states into pending.
      const visible = sql`
        select v.id, v.youtube_id, v.title, v.published_at, v.duration_s,
               case when v.state in ('pending', 'captions', 'cleaned') then 'pending' else v.state end as public_state,
               exists (select 1 from workspace_excluded_videos x
                       where x.workspace_id = ${workspaceId} and x.video_id = v.id) as excluded,
               (select array_agg(s.id order by s.created_at, s.youtube_ref)
                  from source_videos sv2 join sources s on s.id = sv2.source_id
                 where sv2.video_id = v.id and s.workspace_id = ${workspaceId}) as source_ids
        from videos v
        where exists (
          select 1 from source_videos sv join sources s on s.id = sv.source_id
          where sv.video_id = v.id and s.workspace_id = ${workspaceId} ${inSource}) ${titleMatch}`;
      const stateMatch =
        query.state === undefined
          ? sql``
          : query.state === "excluded"
            ? sql`where excluded`
            : sql`where not excluded and public_state = ${query.state}`;
      const [rows, [counted]] = await Promise.all([
        sql<(Omit<LibraryVideo, "url" | "state" | "published_at"> & { public_state: VideoState; published_at: Date | null })[]>`
          with visible as (${visible})
          select * from visible ${stateMatch}
          order by published_at desc nulls last, title, id
          limit ${query.limit} offset ${query.offset}`,
        sql<VideoPage["counts"][]>`
          with visible as (${visible})
          select count(*)::int as "all",
                 count(*) filter (where not excluded and public_state = 'indexed')::int as indexed,
                 count(*) filter (where not excluded and public_state = 'pending')::int as pending,
                 count(*) filter (where not excluded and public_state = 'no_captions')::int as no_captions,
                 count(*) filter (where not excluded and public_state = 'failed')::int as failed,
                 count(*) filter (where excluded)::int as excluded
          from visible`,
      ]);
      const counts = counted!;
      return {
        videos: rows.map(({ public_state, published_at, ...v }) => ({
          ...v,
          published_at: published_at ? published_at.toISOString() : null,
          state: public_state,
          url: `https://www.youtube.com/watch?v=${v.youtube_id}`,
        })),
        total: query.state === undefined ? counts.all : counts[query.state],
        counts,
      };
    },
    async createWorkspace(ownerId, name) {
      const [row] = await sql<{ id: string }[]>`
        insert into workspaces (name, owner_id) values (${name}, ${ownerId}) returning id`;
      return { id: row!.id, name, videos_indexed: 0 };
    },
    async addSource(ownerId, workspaceId, source) {
      return sql.begin(async (tx) => {
        const db = tx as unknown as postgres.Sql;
        // Lock the workspace row so a concurrent owner change cannot slip between check and insert.
        if (!UUID.test(ownerId) || !UUID.test(workspaceId)) return null;
        const owned = await db`select 1 from workspaces where id = ${workspaceId} and owner_id = ${ownerId} for share`;
        if (owned.length === 0) return null;
        // Same upsert and deduped enqueue as the worker's pipeline.add_source / _enqueue_unique.
        const [row] = await db<{ id: string; created: boolean }[]>`
          insert into sources (workspace_id, kind, youtube_ref)
          values (${workspaceId}, ${source.kind}, ${source.ref})
          on conflict (workspace_id, kind, youtube_ref) do update set youtube_ref = excluded.youtube_ref
          returning id, (xmax = 0) as created`;
        const sourceId = row!.id;
        await enqueueUnique(db, SYNC_SOURCE, "source_id", sourceId, { source_id: sourceId });
        const [progressRow] = await progress(db, db`s.id = ${sourceId}`);
        return { created: row!.created, source: progressRow! };
      });
    },
    async removeSource(ownerId, workspaceId, sourceId) {
      if (!UUID.test(sourceId) || !(await owns(sql, ownerId, workspaceId))) return false;
      const rows = await sql`delete from sources where id = ${sourceId} and workspace_id = ${workspaceId} returning id`;
      return rows.length > 0;
    },
    async renameWorkspace(ownerId, workspaceId, name) {
      if (!(await owns(sql, ownerId, workspaceId))) return null;
      await sql`update workspaces set name = ${name} where id = ${workspaceId} and owner_id = ${ownerId}`;
      return (await summaries(sql, ownerId, workspaceId))[0] ?? null;
    },
    async deleteWorkspace(ownerId, workspaceId) {
      if (!UUID.test(ownerId) || !UUID.test(workspaceId)) return false;
      return sql.begin(async (tx) => {
        const db = tx as unknown as postgres.Sql;
        const owned = await db`select 1 from workspaces where id = ${workspaceId} and owner_id = ${ownerId} for update`;
        if (owned.length === 0) return false;
        const sourceIds = (await db<{ id: string }[]>`select id from sources where workspace_id = ${workspaceId}`).map((r) => r.id);
        const candidates = (
          await db<{ id: string }[]>`
            select distinct sv.video_id as id from source_videos sv join sources s on s.id = sv.source_id
            where s.workspace_id = ${workspaceId}`
        ).map((r) => r.id);
        // Lock the candidates so a source linked to one of them meanwhile is seen by the orphan check below.
        await db`select id from videos where id = any(${candidates}::uuid[]) for update`;
        // Cascades to sources, source_videos, exclusions and conversations; telegram_links.workspace_id becomes null.
        await db`delete from workspaces where id = ${workspaceId}`;
        const orphans = (
          await db<{ id: string }[]>`
            select v.id from videos v
            where v.id = any(${candidates}::uuid[])
              and not exists (select 1 from source_videos sv where sv.video_id = v.id)`
        ).map((r) => r.id);
        // A running job is left to finish; it fails on the missing row.
        await db`
          delete from jobs where state <> 'running' and (
            (kind = ${INGEST_VIDEO} and payload ->> 'video_id' = any(${orphans}::text[]))
            or (kind = ${SYNC_SOURCE} and payload ->> 'source_id' = any(${sourceIds}::text[])))`;
        await db`delete from videos where id = any(${orphans}::uuid[])`;
        return true;
      });
    },
    async setSourceSync(ownerId, workspaceId, sourceId, enabled) {
      if (!UUID.test(sourceId) || !(await owns(sql, ownerId, workspaceId))) return null;
      const rows = await sql`
        update sources set sync_enabled = ${enabled} where id = ${sourceId} and workspace_id = ${workspaceId} returning id`;
      if (rows.length === 0) return null;
      return (await progress(sql, sql`s.id = ${sourceId}`))[0] ?? null;
    },
    async syncSourceNow(ownerId, workspaceId, sourceId) {
      if (!UUID.test(sourceId) || !(await owns(sql, ownerId, workspaceId))) return null;
      return sql.begin(async (tx) => {
        const db = tx as unknown as postgres.Sql;
        // `for update` serializes concurrent "sync now" calls so enqueueUnique's check-then-insert sees the first job.
        const found = await db`select 1 from sources where id = ${sourceId} and workspace_id = ${workspaceId} for update`;
        if (found.length === 0) return null;
        return { queued: await enqueueUnique(db, SYNC_SOURCE, "source_id", sourceId, { source_id: sourceId }) };
      });
    },
    async moveSource(ownerId, workspaceId, sourceId, targetId) {
      if (!UUID.test(sourceId) || !(await owns(sql, ownerId, workspaceId))) return { status: "source_not_found" };
      if (!(await owns(sql, ownerId, targetId))) return { status: "target_not_found" };
      try {
        return await sql.begin(async (tx): Promise<MoveResult> => {
          const db = tx as unknown as postgres.Sql;
          const [source] = await db<{ kind: string; youtube_ref: string }[]>`
            select kind, youtube_ref from sources where id = ${sourceId} and workspace_id = ${workspaceId} for update`;
          if (!source) return { status: "source_not_found" };
          const clash = await db`
            select 1 from sources
            where workspace_id = ${targetId} and kind = ${source.kind} and youtube_ref = ${source.youtube_ref}`;
          if (clash.length > 0) return { status: "conflict" };
          await db`update sources set workspace_id = ${targetId} where id = ${sourceId}`;
          // An exclusion only means something while the workspace still holds the video.
          await db`
            delete from workspace_excluded_videos x
            where x.workspace_id = ${workspaceId} and not exists (
              select 1 from source_videos sv join sources s on s.id = sv.source_id
              where sv.video_id = x.video_id and s.workspace_id = ${workspaceId})`;
          return { status: "moved", source: (await progress(db, db`s.id = ${sourceId}`))[0]! };
        });
      } catch (err) {
        // A concurrent add of the same source to the target slipped past the check above.
        if ((err as { code?: string }).code === UNIQUE_VIOLATION) return { status: "conflict" };
        throw err;
      }
    },
    async retryVideo(ownerId, workspaceId, videoId) {
      if (!UUID.test(videoId) || !(await owns(sql, ownerId, workspaceId))) return "not_found";
      return sql.begin(async (tx) => {
        const db = tx as unknown as postgres.Sql;
        const [video] = await db<{ state: string; youtube_id: string }[]>`
          select state, youtube_id from videos v where v.id = ${videoId} and ${inWorkspace(workspaceId, videoId)} for update`;
        if (!video) return "not_found";
        if (video.state !== "failed") return "not_failed";
        const active = await db`
          select 1 from jobs where kind = ${INGEST_VIDEO} and payload ->> 'video_id' = ${videoId}
            and state in ('queued', 'running') limit 1`;
        if (active.length === 0) {
          // Same reset as the worker's `retry`, for the latest failed job of this video only.
          const requeued = await db`
            update jobs set state = 'queued', attempts = 0, run_after = now(), locked_at = null, updated_at = now()
            where id = (select id from jobs where kind = ${INGEST_VIDEO} and state = 'failed'
                          and payload ->> 'video_id' = ${videoId} order by id desc limit 1)
            returning id`;
          if (requeued.length === 0) {
            await db`
              insert into jobs (kind, payload, run_after)
              values (${INGEST_VIDEO}, ${db.json({ video_id: videoId, youtube_id: video.youtube_id })}, now())`;
          }
        }
        await db`update videos set state = 'pending', error = null, attempts = 0, updated_at = now() where id = ${videoId}`;
        return "queued";
      });
    },
    async setVideoExcluded(ownerId, workspaceId, videoId, excluded) {
      if (!UUID.test(videoId) || !(await owns(sql, ownerId, workspaceId))) return false;
      const found = await sql`select 1 where ${inWorkspace(workspaceId, videoId)}`;
      if (found.length === 0) return false;
      if (excluded) {
        await sql`
          insert into workspace_excluded_videos (workspace_id, video_id) values (${workspaceId}, ${videoId})
          on conflict do nothing`;
      } else {
        await sql`delete from workspace_excluded_videos where workspace_id = ${workspaceId} and video_id = ${videoId}`;
      }
      return true;
    },
    close: () => sql.end(),
  };
}
