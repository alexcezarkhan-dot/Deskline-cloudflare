-- DeskTerminal D1 schema (SQLite dialect) — mirror of supabase-news-posts.sql
-- Apply: npx wrangler d1 execute deskterminal-news --remote --file=d1-news-schema.sql
-- Types: uuid/timestamptz -> TEXT (ISO strings kept verbatim), boolean -> INTEGER 0/1.
-- author_id kept as TEXT for provenance; no FK to auth.users (Supabase Auth
-- is not part of the D1 path — admin writes go through /api/admin-news).

CREATE TABLE IF NOT EXISTS news_posts (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  slug TEXT,
  description TEXT,
  body TEXT,
  category TEXT NOT NULL DEFAULT 'general'
    CHECK (category IN ('hot','general','fundamental','technical','education','bonus')),
  source_name TEXT,
  source_url TEXT,
  image_url TEXT,
  impact TEXT CHECK (impact IN ('high','medium','low')),
  currency TEXT,
  effect TEXT CHECK (effect IN ('strengthen','weaken')),
  featured INTEGER NOT NULL DEFAULT 0,
  breaking INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'published'
    CHECK (status IN ('published','draft')),
  published_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  author_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS news_posts_feed_idx
  ON news_posts (status, published_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS news_posts_slug_idx
  ON news_posts (slug);

-- Wire-headline cache (cache-news.js writes, news-feed.js reads).
-- Mirrors the Supabase cached_news table inferred from cache-news.js:
-- link UNIQUE (upsert key), fetched_at drives the 2-day expiry delete.
CREATE TABLE IF NOT EXISTS cached_news (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  link TEXT NOT NULL UNIQUE,
  source TEXT,
  image TEXT,
  description TEXT,
  pub_date TEXT,
  impact TEXT,
  currency TEXT,
  effect TEXT,
  fetched_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS cached_news_pub_idx
  ON cached_news (pub_date DESC);

-- Free-only image storage (R2 needs a payment card): thumbs + uploads as
-- BLOBs. Keys match the old Supabase bucket keys incl. -w200/-w400/-w800.
CREATE TABLE IF NOT EXISTS news_images (
  key TEXT PRIMARY KEY,
  content_type TEXT NOT NULL DEFAULT 'image/webp',
  data BLOB NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
