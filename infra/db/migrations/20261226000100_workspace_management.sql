-- migrate:up
-- Videos an owner hides from one workspace. The video row stays global (other workspaces may
-- share it); retrieval for this workspace skips it.
create table workspace_excluded_videos (
  workspace_id uuid not null references workspaces(id) on delete cascade,
  video_id uuid not null references videos(id) on delete cascade,
  excluded_at timestamptz not null default now(),
  primary key (workspace_id, video_id)
);
create index workspace_excluded_videos_video_id_idx on workspace_excluded_videos (video_id);

-- migrate:down
drop table workspace_excluded_videos;
