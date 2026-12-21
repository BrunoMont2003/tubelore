-- migrate:up
-- Owner-paid LLM spend per UTC month (USD), so the brain stops using the paid model at a monthly
-- cap instead of spending past it, and paid answers per user and UTC day (the per-user cap).
create table llm_spend (
  month date primary key check (extract(day from month) = 1),
  usd numeric(12, 6) not null default 0
);

create table llm_paid_answers (
  user_id uuid not null references users(id) on delete cascade,
  day date not null,
  answers int not null default 0 check (answers >= 0),
  primary key (user_id, day)
);

-- migrate:down
drop table llm_paid_answers;
drop table llm_spend;
