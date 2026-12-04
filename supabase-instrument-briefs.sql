-- DeskTerminal instrument briefs (instrument SEO Task 2)
-- Run once in Supabase: SQL Editor → New query → paste → Run
--
-- One row per instrument. The scheduled job and the on-render self-heal both
-- write here with the service role key (SUPABASE_SERVICE_KEY, the same secret
-- cache-news.js and cache-calendar.js already use). Visitors read the stored
-- brief through the public anon key, so it can be server-rendered into the
-- page's first HTML.
--
-- There is deliberately no public insert/update/delete policy: only the
-- service role can write. The table is safe to re-run.

create table if not exists public.instrument_briefs (
  instrument_key text primary key,
  summary text not null,
  why_moving text,
  technical_summary text,
  sentiment text,
  sentiment_reason text,
  trend text,
  volatility text,
  support_level text,
  resistance_level text,
  provider text,
  source_price numeric,
  source_change_pct numeric,
  generated_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.instrument_briefs enable row level security;

drop policy if exists "Anyone can view instrument briefs" on public.instrument_briefs;
create policy "Anyone can view instrument briefs"
  on public.instrument_briefs for select
  using (true);

create index if not exists instrument_briefs_generated_idx
  on public.instrument_briefs (generated_at desc);

-- Verification (run after the first scheduled job):
--   select instrument_key, sentiment, trend, provider, generated_at
--   from public.instrument_briefs order by generated_at desc;
--
-- The job caps generation at once per instrument per hour while the market is
-- open and once per 20 hours while it is closed. Ten page loads must not add
-- ten rows — the primary key and the freshness check both prevent that.
