import postgres from "postgres";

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
}

export interface WorkspaceRepository {
  listWorkspaces(): Promise<WorkspaceSummary[]>;
  workspaceExists(id: string): Promise<boolean>;
  listSources(workspaceId: string): Promise<SourceProgress[]>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createPgRepository(databaseUrl: string): WorkspaceRepository & { close(): Promise<void> } {
  const sql = postgres(databaseUrl, { max: 5 });
  return {
    async listWorkspaces() {
      return sql<WorkspaceSummary[]>`
        select w.id, w.name,
               count(distinct v.id) filter (where v.state = 'indexed')::int as videos_indexed
        from workspaces w
        left join sources s on s.workspace_id = w.id
        left join source_videos sv on sv.source_id = s.id
        left join videos v on v.id = sv.video_id
        group by w.id
        order by w.created_at, w.name`;
    },
    async workspaceExists(id) {
      if (!UUID.test(id)) return false;
      const rows = await sql`select 1 from workspaces where id = ${id}`;
      return rows.length > 0;
    },
    async listSources(workspaceId) {
      if (!UUID.test(workspaceId)) return [];
      return sql<SourceProgress[]>`
        select s.id, s.kind, s.youtube_ref, s.title, s.last_synced_at,
               count(v.id)::int as videos_total,
               count(v.id) filter (where v.state = 'indexed')::int as videos_indexed,
               count(v.id) filter (where v.state in ('pending', 'captions', 'cleaned'))::int as videos_pending,
               count(v.id) filter (where v.state = 'failed')::int as videos_failed,
               count(v.id) filter (where v.state = 'no_captions')::int as videos_no_captions
        from sources s
        left join source_videos sv on sv.source_id = s.id
        left join videos v on v.id = sv.video_id
        where s.workspace_id = ${workspaceId}
        group by s.id
        order by s.created_at, s.youtube_ref`;
    },
    close: () => sql.end(),
  };
}
