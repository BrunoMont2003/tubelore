-- migrate:up
-- Questions answered per user and UTC day on the owner's LLM key. Answers paid with the user's
-- own key (BYOK) are not counted.
create table daily_usage (
  user_id uuid not null references users(id) on delete cascade,
  day date not null,
  messages int not null default 0 check (messages >= 0),
  primary key (user_id, day)
);

-- One bring-your-own LLM key per user. The gateway encrypts it (AES-256-GCM with
-- BYOK_ENCRYPTION_KEY, which never reaches the database); only the last 4 characters are kept
-- in clear for display.
create table api_keys (
  user_id uuid primary key references users(id) on delete cascade,
  provider text not null check (provider in ('groq', 'openai', 'anthropic', 'gemini')),
  model text not null,
  encrypted_key text not null,
  key_hint text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Per-user overrides of the default limits; null means "use the default".
create table user_limits (
  user_id uuid primary key references users(id) on delete cascade,
  daily_messages int check (daily_messages >= 0),
  max_videos int check (max_videos >= 0),
  updated_at timestamptz not null default now()
);

-- Who first asked for a video to be ingested; counts toward that user's video limit. Videos that
-- already existed (indexed for anyone) are shared for free and keep their original requester.
alter table videos add column requested_by uuid references users(id) on delete set null;
create index videos_requested_by_idx on videos (requested_by) where requested_by is not null;

-- Videos of this source left out by its owner's video limit at the last sync.
alter table sources add column skipped_videos int not null default 0 check (skipped_videos >= 0);

-- migrate:down
alter table sources drop column skipped_videos;
drop index videos_requested_by_idx;
alter table videos drop column requested_by;
drop table user_limits;
drop table api_keys;
drop table daily_usage;
