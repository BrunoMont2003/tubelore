-- migrate:up
-- Key/value facts about the stored data, e.g. which embedding model produced chunks.embedding.
create table app_meta (
  key text primary key,
  value text not null,
  updated_at timestamptz not null default now()
);

-- migrate:down
drop table app_meta;
