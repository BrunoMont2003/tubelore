import postgres from "postgres";

export interface WorkspaceSummary {
  id: string;
  name: string;
  videos_indexed: number;
}

export interface WorkspaceRepository {
  listWorkspaces(): Promise<WorkspaceSummary[]>;
  workspaceExists(id: string): Promise<boolean>;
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
    close: () => sql.end(),
  };
}
