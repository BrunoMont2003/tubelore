import postgres from "postgres";
import type { SourceRef } from "./youtube.js";

export interface WorkspaceSummary {
  id: string;
  name: string;
  videos_indexed: number;
}

/** Ingest progress of one source; pending covers every non-final state (pending, captions, cleaned). */
export interface SourceProgress {
  id: string;
  kind: string;
  youtube_ref: string;
  title: string | null;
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

/** Every method is scoped to `ownerId`: workspaces the caller does not own behave as if they did not exist. */
export interface WorkspaceRepository {
  listWorkspaces(ownerId: string): Promise<WorkspaceSummary[]>;
  workspaceExists(ownerId: string, id: string): Promise<boolean>;
  listSources(ownerId: string, workspaceId: string): Promise<SourceProgress[]>;
  createWorkspace(ownerId: string, name: string): Promise<WorkspaceSummary>;
  /** Null when the caller does not own the workspace; `created` is false when the source already existed. */
  addSource(
    ownerId: string,
    workspaceId: string,
    source: SourceRef,
  ): Promise<{ created: boolean; source: SourceProgress } | null>;
  /** False when the source is not in the caller's workspace. */
  removeSource(ownerId: string, workspaceId: string, sourceId: string): Promise<boolean>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SYNC_SOURCE = "sync_source";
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
      select s.id, s.kind, s.youtube_ref, s.title, s.last_synced_at, s.skipped_videos,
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
      where ${where}
      group by s.id
      order by s.created_at, s.youtube_ref`;

  const owns = async (db: postgres.Sql, ownerId: string, id: string) => {
    if (!UUID.test(ownerId) || !UUID.test(id)) return false;
    const rows = await db`select 1 from workspaces where id = ${id} and owner_id = ${ownerId}`;
    return rows.length > 0;
  };

  return {
    async listWorkspaces(ownerId) {
      if (!UUID.test(ownerId)) return [];
      return sql<WorkspaceSummary[]>`
        select w.id, w.name,
               count(distinct v.id) filter (where v.state = 'indexed')::int as videos_indexed
        from workspaces w
        left join sources s on s.workspace_id = w.id
        left join source_videos sv on sv.source_id = s.id
        left join videos v on v.id = sv.video_id
        where w.owner_id = ${ownerId}
        group by w.id
        order by w.created_at, w.name`;
    },
    workspaceExists: (ownerId, id) => owns(sql, ownerId, id),
    async listSources(ownerId, workspaceId) {
      if (!(await owns(sql, ownerId, workspaceId))) return [];
      return progress(sql, sql`s.workspace_id = ${workspaceId}`);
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
        const pending = await db`
          select 1 from jobs where kind = ${SYNC_SOURCE} and payload ->> 'source_id' = ${sourceId}
            and state in ('queued', 'running') limit 1`;
        if (pending.length === 0) {
          await db`
            insert into jobs (kind, payload, run_after)
            values (${SYNC_SOURCE}, ${db.json({ source_id: sourceId })}, now())`;
        }
        const [progressRow] = await progress(db, db`s.id = ${sourceId}`);
        return { created: row!.created, source: progressRow! };
      });
    },
    async removeSource(ownerId, workspaceId, sourceId) {
      if (!UUID.test(sourceId) || !(await owns(sql, ownerId, workspaceId))) return false;
      const rows = await sql`delete from sources where id = ${sourceId} and workspace_id = ${workspaceId} returning id`;
      return rows.length > 0;
    },
    close: () => sql.end(),
  };
}
