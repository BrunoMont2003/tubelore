-- migrate:up
-- Each workspace belongs to one user. Existing workspaces start without an owner (invisible in
-- the web app) until `tubelore-worker workspace assign` gives them one.
alter table workspaces add column owner_id uuid references users(id) on delete cascade;
create index workspaces_owner_id_idx on workspaces (owner_id);

-- migrate:down
drop index workspaces_owner_id_idx;
alter table workspaces drop column owner_id;
