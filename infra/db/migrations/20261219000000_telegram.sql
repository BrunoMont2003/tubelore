-- migrate:up
-- One Telegram account per user (private chats only), plus the workspace the bot answers from.
create table telegram_links (
  user_id uuid primary key references users(id) on delete cascade,
  telegram_user_id bigint not null unique,
  username text,
  workspace_id uuid references workspaces(id) on delete set null,
  linked_at timestamptz not null default now()
);

-- Single-use, short-lived deep-link tokens. Only the SHA-256 of the token is stored.
create table link_tokens (
  token_hash text primary key,
  user_id uuid not null references users(id) on delete cascade,
  provider text not null check (provider in ('telegram')),
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index link_tokens_user_id_idx on link_tokens (user_id);

-- Server-side history for channels whose clients do not send it (Telegram). The current
-- conversation of a chat and workspace is the most recent one; /new starts another.
create table conversations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  workspace_id uuid not null references workspaces(id) on delete cascade,
  channel text not null check (channel in ('telegram')),
  external_ref text not null,
  started_at timestamptz not null default now()
);
create index conversations_current_idx
  on conversations (user_id, channel, external_ref, workspace_id, started_at desc);

create table messages (
  id bigserial primary key,
  conversation_id uuid not null references conversations(id) on delete cascade,
  role text not null check (role in ('user', 'assistant')),
  content text not null,
  created_at timestamptz not null default now()
);
create index messages_conversation_id_idx on messages (conversation_id, id);

-- migrate:down
drop table messages;
drop table conversations;
drop table link_tokens;
drop table telegram_links;
