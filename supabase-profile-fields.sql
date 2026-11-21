-- Adds the editable fields used by the full profile page (name is already there).
-- Run once in Supabase > SQL Editor. Safe to run again.
alter table public.profiles add column if not exists phone text;
alter table public.profiles add column if not exists bio text;
