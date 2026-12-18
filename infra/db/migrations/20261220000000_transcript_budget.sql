-- migrate:up
-- Paid transcript requests per UTC month and provider, so the worker can stop at a monthly
-- budget instead of spending past it. Free providers (yt-dlp) are not counted.
create table transcript_usage (
  month date not null check (extract(day from month) = 1),
  provider text not null,
  requests int not null default 0 check (requests >= 0),
  primary key (month, provider)
);

-- migrate:down
drop table transcript_usage;
