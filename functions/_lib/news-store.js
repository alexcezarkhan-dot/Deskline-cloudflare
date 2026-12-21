// DeskTerminal news read layer — one place every news surface reads from.
//
// MIGRATION (2026-12-21): Supabase cached egress hit 40.99GB/5.5GB and the
// project returns 402 from 23 Dec 2026 until the cycle resets. Reads now go:
//   1. Cloudflare D1 (binding DB, table news_posts) — primary, no egress.
//   2. Supabase REST — only if D1 is unbound/empty (pre-migration safety).
//   3. Static snapshot /news/snapshot.json in the repo — last resort so the
//      newsroom never blanks even if both databases are unreachable.
// Row shape is identical to the old Supabase rows (booleans restored from
// D1's 0/1 integers), so renderers need no markup changes.

import { supabaseBase } from "./supabase.js";

const COLUMNS =
  "id,slug,title,description,body,category,source_name,source_url,image_url," +
  "impact,currency,effect,featured,breaking,status,published_at,author_id,created_at";

function normalise(row) {
  if (!row) return row;
  return {
    ...row,
    featured: row.featured === true || row.featured === 1,
    breaking: row.breaking === true || row.breaking === 1,
  };
}

function d1(context) {
  return (context && context.env && context.env.DB) || null;
}

// Generic published-posts query. Options:
//   limit, offset, category, slug, id, excludeId, columns (ignored for D1:
//   full row is cheap), includeDrafts (admin only, D1/Supabase service path)
export async function queryNews(context, opts = {}) {
  const limit = Math.min(Math.max(parseInt(opts.limit || 60, 10) || 60, 1), 5000);
  const offset = Math.max(parseInt(opts.offset || 0, 10) || 0, 0);

  // MERGE, never replace: until the D1 import completes, D1 holds only
  // newly published stories while history lives in Supabase/snapshot.
  // Returning D1 alone hid all previous news (2026-12-21 incident).
  const fetchLimit = Math.min(limit + offset, 5000);
  let d1Rows = [];
  const db = d1(context);
  if (db) {
    try {
      const where = [];
      const binds = [];
      if (!opts.includeDrafts) where.push("status = 'published'");
      if (opts.slug) { where.push("slug = ?"); binds.push(opts.slug); }
      if (opts.id) { where.push("id = ?"); binds.push(opts.id); }
      if (opts.category) { where.push("category = ?"); binds.push(opts.category); }
      if (opts.excludeId) { where.push("id != ?"); binds.push(opts.excludeId); }
      if (opts.search) { where.push("title LIKE ?"); binds.push("%" + opts.search + "%"); }
      const sql =
        `SELECT ${COLUMNS} FROM news_posts` +
        (where.length ? " WHERE " + where.join(" AND ") : "") +
        " ORDER BY published_at DESC LIMIT ? OFFSET ?";
      const { results } = await db.prepare(sql).bind(...binds, fetchLimit, 0).all();
      if (Array.isArray(results)) d1Rows = results;
    } catch (err) {
      console.error("D1 news read failed:", err && err.message ? err.message : err);
    }
  }
  if ((opts.slug || opts.id) && d1Rows.length) return d1Rows.map(normalise);

  let other = await querySupabase(opts, fetchLimit, 0).catch(() => null);
  if (!other || !other.length) {
    other = await querySnapshot(context, opts, fetchLimit, 0);
  }
  const seen = new Set();
  const merged = [];
  for (const row of [...d1Rows, ...(other || [])]) {
    const key = row.slug || row.id;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(row);
  }
  merged.sort((a, b) => new Date(b.published_at || 0) - new Date(a.published_at || 0));
  return merged.slice(offset, offset + limit).map(normalise);
}

async function querySupabase(opts, limit, offset) {
  const base = supabaseBase();
  const key = process.env.SUPABASE_ANON_KEY;
  if (!base || !key) return null;
  const params = new URLSearchParams({
    select: COLUMNS,
    order: "published_at.desc",
    limit: String(limit),
    offset: String(offset),
  });
  if (!opts.includeDrafts) params.set("status", "eq.published");
  if (opts.slug) params.set("slug", "eq." + opts.slug);
  if (opts.id) params.set("id", "eq." + opts.id);
  if (opts.category) params.set("category", "eq." + opts.category);
  if (opts.excludeId) params.set("id", "neq." + opts.excludeId);
  const res = await fetch(`${base}/rest/v1/news_posts?${params}`, {
    headers: { apikey: key, Authorization: `Bearer ${key}` },
  });
  if (!res.ok) return null; // includes Supabase 402 during restriction
  const rows = await res.json();
  return Array.isArray(rows) ? rows : null;
}

async function querySnapshot(context, opts, limit, offset) {
  try {
    if (!context || !context.env || !context.env.ASSETS) return [];
    const res = await context.env.ASSETS.fetch(
      new URL("/news/snapshot.json", context.request.url)
    );
    if (!res.ok) return [];
    const data = await res.json();
    let rows = Array.isArray(data) ? data : data.posts || [];
    rows = rows.filter((r) => r && (opts.includeDrafts || r.status === "published" || !r.status));
    if (opts.slug) rows = rows.filter((r) => r.slug === opts.slug);
    if (opts.id) rows = rows.filter((r) => r.id === opts.id);
    if (opts.category) rows = rows.filter((r) => r.category === opts.category);
    if (opts.excludeId) rows = rows.filter((r) => r.id !== opts.excludeId);
    rows.sort((a, b) => new Date(b.published_at || 0) - new Date(a.published_at || 0));
    return rows.slice(offset, offset + limit).map(normalise);
  } catch (err) {
    return [];
  }
}

// cached_news (wire headlines cache-news.js writes, news-feed.js reads).
export async function queryCachedNews(context, limit = 100) {
  const db = d1(context);
  if (db) {
    try {
      const { results } = await db
        .prepare(
          "SELECT title,link,source,image,description,pub_date,impact,currency,effect " +
            "FROM cached_news ORDER BY pub_date DESC LIMIT ?"
        )
        .bind(limit)
        .all();
      if (Array.isArray(results) && results.length) return results;
    } catch (err) { /* fall through */ }
  }
  const base = supabaseBase();
  const key = process.env.SUPABASE_ANON_KEY;
  if (!base || !key) return [];
  try {
    const res = await fetch(
      `${base}/rest/v1/cached_news?select=*&order=pub_date.desc.nullslast&limit=${limit}`,
      { headers: { apikey: key, Authorization: `Bearer ${key}` } }
    );
    if (!res.ok) return [];
    const rows = await res.json();
    return Array.isArray(rows) ? rows : [];
  } catch (err) {
    return [];
  }
}
