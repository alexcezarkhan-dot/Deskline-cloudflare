-- DeskTerminal newsroom posts
-- Run once in Supabase: SQL Editor → New query → paste → Run
--
-- The news page reads published rows with the public anon key.
-- The admin console (/admin) inserts, edits and deletes rows, but only
-- for a signed-in user whose profiles.role = 'admin'.
--
-- After running this, promote your own account:
--   update public.profiles set role = 'admin' where email = 'you@example.com';
-- (Sign in once first so the profile row exists.)

create table if not exists public.news_posts (
  id uuid default gen_random_uuid() primary key,
  title text not null,
  slug text,
  description text,
  body text,
  category text not null default 'general'
    check (category in ('hot', 'general', 'fundamental', 'technical', 'education', 'bonus')),
  source_name text,
  source_url text,
  image_url text,
  impact text check (impact in ('high', 'medium', 'low')),
  currency text,
  effect text check (effect in ('strengthen', 'weaken')),
  featured boolean not null default false,
  breaking boolean not null default false,
  status text not null default 'published'
    check (status in ('published', 'draft')),
  published_at timestamptz not null default now(),
  author_id uuid references auth.users on delete set null default auth.uid(),
  created_at timestamptz not null default now()
);

-- The news page always sorts newest first and filters on status.
create index if not exists news_posts_feed_idx
  on public.news_posts (status, published_at desc);

-- Rich article body written in the /admin editor (sanitised HTML).
alter table public.news_posts add column if not exists body text;

-- Category model v2: Hot Stories / Latest News (general) / Fundamental
-- Analysis / Technical Analysis / Educational News / Forex Bonuses.
-- Older rows are remapped first so the new constraint accepts every row.
update public.news_posts set category = 'general'   where category in ('wire', 'industry');
update public.news_posts set category = 'technical' where category = 'analysis';

alter table public.news_posts alter column category set default 'general';

alter table public.news_posts drop constraint if exists news_posts_category_check;
alter table public.news_posts add constraint news_posts_category_check
  check (category in ('hot', 'general', 'fundamental', 'technical', 'education', 'bonus'));

-- Article URLs (/news/<slug>) need unique slugs. Re-running this file on an
-- existing table is safe: it adds the column, backfills old rows from their
-- titles, then enforces uniqueness.
alter table public.news_posts add column if not exists slug text;

update public.news_posts
set slug = trim(both '-' from lower(regexp_replace(title, '[^a-zA-Z0-9]+', '-', 'g')))
           || '-' || substring(id::text, 1, 6)
where slug is null or slug = '';

create unique index if not exists news_posts_slug_idx
  on public.news_posts (slug);

alter table public.news_posts enable row level security;

-- Visitors (even logged out) can read published stories only.
drop policy if exists "Anyone can view published posts" on public.news_posts;
create policy "Anyone can view published posts"
  on public.news_posts for select
  using (status = 'published');

-- Admins can see drafts too, and do everything else.
drop policy if exists "Admins can view all posts" on public.news_posts;
create policy "Admins can view all posts"
  on public.news_posts for select
  using (
    exists (
      select 1 from public.profiles
      where profiles.id = auth.uid() and profiles.role = 'admin'
    )
  );

drop policy if exists "Admins can insert posts" on public.news_posts;
create policy "Admins can insert posts"
  on public.news_posts for insert
  with check (
    exists (
      select 1 from public.profiles
      where profiles.id = auth.uid() and profiles.role = 'admin'
    )
  );

drop policy if exists "Admins can update posts" on public.news_posts;
create policy "Admins can update posts"
  on public.news_posts for update
  using (
    exists (
      select 1 from public.profiles
      where profiles.id = auth.uid() and profiles.role = 'admin'
    )
  );

drop policy if exists "Admins can delete posts" on public.news_posts;
create policy "Admins can delete posts"
  on public.news_posts for delete
  using (
    exists (
      select 1 from public.profiles
      where profiles.id = auth.uid() and profiles.role = 'admin'
    )
  );

-- Image uploads: the console reuses the existing public 'news-submissions'
-- bucket (created here if it does not exist yet). The old policy let any
-- signed-in user upload there (for the public submit form, now removed),
-- so tighten it to admins only. Public read is left as-is so the news page
-- can display the images.
insert into storage.buckets (id, name, public)
values ('news-submissions', 'news-submissions', true)
on conflict (id) do nothing;

drop policy if exists "Signed-in users can upload submission images" on storage.objects;
drop policy if exists "Admins can upload news images" on storage.objects;

create policy "Admins can upload news images"
  on storage.objects for insert
  with check (
    bucket_id = 'news-submissions'
    and exists (
      select 1 from public.profiles
      where profiles.id = auth.uid() and profiles.role = 'admin'
    )
  );

-- Newsroom owner account. The profiles row is created automatically the
-- first time an account signs in, so this promotes that email on insert and
-- immediately if the row already exists. The password itself lives in
-- Supabase Auth (Authentication → Users), never in this table.
create or replace function public.promote_newsroom_admin()
returns trigger
language plpgsql
as $$
begin
  if lower(coalesce(new.email, '')) = 'alexcezarkhan@gmail.com' then
    new.role := 'admin';
  end if;
  return new;
end;
$$;

drop trigger if exists promote_newsroom_admin on public.profiles;
create trigger promote_newsroom_admin
  before insert on public.profiles
  for each row execute procedure public.promote_newsroom_admin();

update public.profiles
set role = 'admin'
where lower(email) = 'alexcezarkhan@gmail.com';