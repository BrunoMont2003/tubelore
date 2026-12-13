-- migrate:up
create extension if not exists vector;

create table workspaces (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  created_at timestamptz not null default now()
);

create table sources (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  kind text not null check (kind in ('channel', 'playlist', 'video')),
  youtube_ref text not null,
  youtube_id text,
  title text,
  sync_enabled boolean not null default true,
  last_synced_at timestamptz,
  created_at timestamptz not null default now(),
  unique (workspace_id, kind, youtube_ref)
);

create table videos (
  id uuid primary key default gen_random_uuid(),
  youtube_id text not null unique,
  channel_youtube_id text,
  title text,
  published_at timestamptz,
  duration_s int,
  language text,
  state text not null default 'pending'
    check (state in ('pending', 'captions', 'cleaned', 'indexed', 'failed', 'no_captions')),
  error text,
  attempts int not null default 0,
  updated_at timestamptz not null default now()
);

create table source_videos (
  source_id uuid not null references sources(id) on delete cascade,
  video_id uuid not null references videos(id) on delete cascade,
  primary key (source_id, video_id)
);
create index source_videos_video_id_idx on source_videos (video_id);

create table chunks (
  id uuid primary key default gen_random_uuid(),
  video_id uuid not null references videos(id) on delete cascade,
  ord int not null,
  start_s real not null,
  end_s real not null,
  text text not null,
  segments jsonb not null,
  language text not null,
  embedding vector(768) not null,
  tsv tsvector generated always as (
    case language
      when 'es' then to_tsvector('spanish'::regconfig, text)
      when 'en' then to_tsvector('english'::regconfig, text)
      else to_tsvector('simple'::regconfig, text)
    end
  ) stored,
  unique (video_id, ord)
);
create index chunks_video_id_idx on chunks (video_id);
create index chunks_embedding_idx on chunks using hnsw (embedding vector_cosine_ops);
create index chunks_tsv_idx on chunks using gin (tsv);

create table jobs (
  id bigserial primary key,
  kind text not null,
  payload jsonb not null,
  state text not null default 'queued' check (state in ('queued', 'running', 'done', 'failed')),
  attempts int not null default 0,
  run_after timestamptz not null default now(),
  locked_at timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index jobs_queued_idx on jobs (run_after) where state = 'queued';

-- migrate:down
drop table jobs;
drop table chunks;
drop table source_videos;
drop table videos;
drop table sources;
drop table workspaces;
drop extension vector;
