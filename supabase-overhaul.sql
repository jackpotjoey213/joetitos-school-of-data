-- Joetito's School of Data — ledger overhaul (Dec 15, 2026 draft)
-- Run in Supabase: SQL Editor -> New query -> paste -> Run. Idempotent.
-- Creates BOTH tables if missing (the Nov 12 SQL assumed `predictions`
-- already existed and only added two columns), adds every column the
-- code writes, and adds the unique constraints the upserts rely on.

create table if not exists public.locks (
  id uuid primary key default gen_random_uuid(),
  user_id text not null default 'default',
  game_id text not null,
  sport text not null,
  game_date text,
  start_time text,
  away_abbr text,
  home_abbr text,
  line numeric,
  spread_call text,
  total_call text,
  moneyline_pick text,
  lock jsonb not null default '{}'::jsonb,
  locked_at timestamptz,
  updated_at timestamptz,
  unique (user_id, game_id, sport)
);

create table if not exists public.predictions (
  id uuid primary key default gen_random_uuid(),
  user_id text not null default 'default',
  game_id text not null,
  sport text not null default 'nba',
  away_team text,
  home_team text,
  predicted_total numeric,
  actual_total numeric,
  total_call text,
  line numeric,
  total_correct boolean,
  spread_correct boolean,
  moneyline_correct boolean,
  moneyline_pick text,
  spread_call text,
  total_error numeric,
  game_date text,
  created_at timestamptz not null default now()
);

-- Columns the overhaul code writes (safe if already present).
alter table public.predictions add column if not exists sport text not null default 'nba';
alter table public.predictions add column if not exists moneyline_correct boolean;
alter table public.predictions add column if not exists moneyline_pick text;
alter table public.predictions add column if not exists spread_call text;
alter table public.predictions add column if not exists spread_fav text;
alter table public.predictions add column if not exists spread_line numeric;
alter table public.predictions add column if not exists model_spread numeric;
alter table public.predictions add column if not exists total_pct numeric;
alter table public.predictions add column if not exists spread_pct numeric;
alter table public.predictions add column if not exists ml_pct numeric;
alter table public.predictions add column if not exists locked_at timestamptz;
alter table public.predictions add column if not exists features jsonb;

-- One graded record per game per sport. If this errors with a
-- duplicate-key message, duplicates already exist: delete the older
-- duplicates first, then re-run this file.
create unique index if not exists predictions_user_game_sport_uidx
  on public.predictions (user_id, game_id, sport);
create index if not exists predictions_user_sport_date_idx
  on public.predictions (user_id, sport, game_date desc);
create index if not exists locks_user_sport_date_idx
  on public.locks (user_id, sport, game_date desc);

-- Run log: one row per cron-lock execution, so a silent scheduler
-- failure is visible in the table instead of invisible.
create table if not exists public.ledger_runs (
  id uuid primary key default gen_random_uuid(),
  ran_at timestamptz not null default now(),
  summary jsonb not null default '{}'::jsonb
);

-- RLS: primary path is the service-role key (bypasses RLS). These anon
-- policies are the fallback so the existing anon key keeps working if
-- the service key is not set. "Policy already exists" errors are fine.
alter table public.locks enable row level security;
alter table public.predictions enable row level security;
alter table public.ledger_runs enable row level security;
create policy "anon all on locks" on public.locks
  for all to anon using (true) with check (true);
create policy "anon all on predictions" on public.predictions
  for all to anon using (true) with check (true);
create policy "anon all on ledger_runs" on public.ledger_runs
  for all to anon using (true) with check (true);

-- Sanity check (should return three rows with counts):
select 'locks' as table_name, count(*) as rows from public.locks
union all
select 'predictions', count(*) from public.predictions
union all
select 'ledger_runs', count(*) from public.ledger_runs;
