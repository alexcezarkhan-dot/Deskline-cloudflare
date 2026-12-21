// DeskTerminal admin write API — /api/admin-news
//
// MIGRATION (2026-12-21): the /admin console used to write straight to
// Supabase (Auth + news_posts + storage). During the Supabase 402
// restriction all of that fails, so publishing must not depend on it.
// This endpoint writes to D1 (DB; images as news_images BLOBs — R2
// needs a payment card, Waqar said free only) and best-effort
// dual-writes to Supabase when it is reachable again (service key env),
// keeping both stores in sync without ever blocking a publish.
//
// Auth: header  x-admin-token: <ADMIN_TOKEN secret>
// Set it in Cloudflare dashboard: Pages > deskterminal > Settings >
// Variables and Secrets > ADMIN_TOKEN (long random string). The admin
// console asks for it once and keeps it in sessionStorage only.
//
// Routes (JSON unless noted):
//   GET    /api/admin-news?limit=40&offset=0&q=   list (incl. drafts)
//   GET    /api/admin-news?id=<uuid>              one post
//   POST   /api/admin-news  {row}                 insert (id/slug optional)
//   PUT    /api/admin-news  {id, row}             update (slug preserved)
//   DELETE /api/admin-news?id=<uuid>              delete
//   POST   /api/admin-news/upload  (multipart: file, thumbs w200/w400/w800)
//          -> { image_url, key }  image_url is the deskterminal.com
//             /api/news-image?k= URL stored on the row.

import { supabaseBase } from "../supabase.js";

const COLUMNS = [
  "title", "slug", "description", "body", "category", "source_name",
  "source_url", "image_url", "impact", "currency", "effect", "featured",
  "breaking", "status", "published_at", "author_id",
];

function json(status, data) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function tokenOk(event, context) {
  const expected = (context.env && context.env.ADMIN_TOKEN) || process.env.ADMIN_TOKEN || "";
  const given = (event.headers && (event.headers["x-admin-token"] || event.headers["X-Admin-Token"])) || "";
  if (!expected || given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

function slugify(title) {
  const base = String(title || "").toLowerCase()
    .normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 70) || "story";
  return base + "-" + Math.random().toString(36).slice(2, 7);
}

function cleanRow(input) {
  const row = {};
  for (const col of COLUMNS) {
    if (input[col] === undefined) continue;
    row[col] = (col === "featured" || col === "breaking")
      ? (input[col] ? 1 : 0)
      : input[col];
  }
  return row;
}

// Best-effort mirror to Supabase; never blocks or fails the publish.
async function dualWrite(context, method, id, row) {
  try {
    const base = supabaseBase();
    const key = process.env.SUPABASE_SERVICE_KEY ||
      (context.env && context.env.SUPABASE_SERVICE_KEY);
    if (!base || !key) return;
    const headers = {
      "content-type": "application/json",
      apikey: key,
      Authorization: `Bearer ${key}`,
      Prefer: "resolution=merge-duplicates",
    };
    const supaRow = { ...row, featured: !!row.featured, breaking: !!row.breaking };
    if (method === "DELETE") {
      await fetch(`${base}/rest/v1/news_posts?id=eq.${encodeURIComponent(id)}`,
        { method: "DELETE", headers });
    } else if (method === "PUT") {
      await fetch(`${base}/rest/v1/news_posts?id=eq.${encodeURIComponent(id)}`,
        { method: "PATCH", headers, body: JSON.stringify(supaRow) });
    } else {
      await fetch(`${base}/rest/v1/news_posts?on_conflict=id`,
        { method: "POST", headers, body: JSON.stringify({ id, ...supaRow }) });
    }
  } catch (err) { /* Supabase down/402: D1 remains source of truth */ }
}

async function authOk(event, context) {
  if (tokenOk(event, context)) return true;
  // Normal path: signed-in newsroom admin (Supabase session JWT). Verify
  // the user and their admin role server-side; token is only the 402
  // fallback when Supabase Auth is unreachable.
  try {
    const auth = (event.headers && (event.headers["authorization"] || event.headers["Authorization"])) || "";
    const jwt = auth.replace(/^Bearer\s+/i, "");
    if (!jwt) return false;
    const base = ((context.env && context.env.SUPABASE_URL) || process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "").replace(/\/rest\/v1$/, "");
    const anon = process.env.SUPABASE_ANON_KEY || (context.env && context.env.SUPABASE_ANON_KEY);
    if (!base || !anon) return false;
    const ures = await fetch(base + "/auth/v1/user", { headers: { apikey: anon, Authorization: "Bearer " + jwt } });
    if (!ures.ok) return false;
    const user = await ures.json();
    if (!user || !user.id) return false;
    const pres = await fetch(base + "/rest/v1/profiles?select=role&id=eq." + encodeURIComponent(user.id),
      { headers: { apikey: anon, Authorization: "Bearer " + jwt } });
    if (!pres.ok) return false;
    const rows = await pres.json();
    return Array.isArray(rows) && rows[0] && rows[0].role === "admin";
  } catch (err) { return false; }
}

export async function handler(event, context) {
  if (!(await authOk(event, context))) return json(401, { error: "Admin token required." });
  const db = context.env && context.env.DB;
  if (!db) return json(503, { error: "D1 binding DB is not configured." });

  const url = new URL(context.request.url);
  const isUpload = url.pathname.endsWith("/admin-news/upload") ||
    (event.queryStringParameters && event.queryStringParameters.action === "upload");

  try {
    if (event.httpMethod === "GET") {
      const q = event.queryStringParameters || {};
      if (q.id) {
        const row = await db.prepare("SELECT * FROM news_posts WHERE id = ?")
          .bind(q.id).first();
        return row ? json(200, { post: row }) : json(404, { error: "Not found." });
      }
      const limit = Math.min(parseInt(q.limit || "40", 10) || 40, 200);
      const offset = Math.max(parseInt(q.offset || "0", 10) || 0, 0);
      const where = q.q ? "WHERE title LIKE ?" : "";
      const binds = q.q ? ["%" + q.q + "%"] : [];
      const count = await db.prepare(`SELECT COUNT(*) AS n FROM news_posts ${where}`)
        .bind(...binds).first();
      const { results } = await db.prepare(
        `SELECT id,slug,title,category,status,published_at,featured,breaking
         FROM news_posts ${where} ORDER BY published_at DESC LIMIT ? OFFSET ?`
      ).bind(...binds, limit, offset).all();
      return json(200, { posts: results, total: count ? count.n : results.length });
    }

    if (event.httpMethod === "POST" && isUpload) {
      const form = await context.request.formData();
      const file = form.get("file");
      if (!file || typeof file === "string") return json(400, { error: "No file." });
      const safeName = String(file.name || "image.webp")
        .replace(/[^a-zA-Z0-9._-]/g, "_").slice(-60);
      const key = `admin-${Date.now()}_${safeName}`;
      // D1 BLOB storage (free, no card). D1 row limit ~2MB: admin images
      // are resized WebP well under that; reject oversize cleanly.
      const putImage = async (k, blob, type) => {
        const buf = await blob.arrayBuffer();
        if (buf.byteLength > 1900000) throw new Error("Image too large (max ~1.9MB).");
        await db.prepare(
          "INSERT OR REPLACE INTO news_images (key, content_type, data) VALUES (?, ?, ?)"
        ).bind(k, type, buf).run();
      };
      await putImage(key, file, file.type || "image/webp");
      // Browser-generated thumbs (existing admin renderThumb) arrive as
      // extra form fields thumb200/400/800 — reused, not regenerated here.
      for (const w of [200, 400, 800]) {
        const thumb = form.get("thumb" + w);
        if (thumb && typeof thumb !== "string") {
          const thumbKey = key.replace(/\.[^./]+$/, "") + "-w" + w + ".webp";
          await putImage(thumbKey, thumb, "image/webp");
        }
      }
      return json(200, {
        key,
        image_url: "https://deskterminal.com/api/news-image?k=" + encodeURIComponent(key),
      });
    }

    if (event.httpMethod === "POST" || event.httpMethod === "PUT") {
      const input = JSON.parse(event.body || "{}");
      const row = cleanRow(input.row || input);
      if (!row.title || String(row.title).length < 8) {
        return json(400, { error: "Add a headline of at least 8 characters." });
      }
      if (event.httpMethod === "POST") {
        const id = input.id || crypto.randomUUID();
        if (!row.slug) row.slug = slugify(row.title);
        if (!row.published_at) row.published_at = new Date().toISOString();
        const cols = ["id", ...Object.keys(row)];
        await db.prepare(
          `INSERT INTO news_posts (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`
        ).bind(id, ...Object.values(row)).run();
        context.waitUntil(dualWrite(context, "POST", id, row));
        return json(200, { id, slug: row.slug });
      }
      const id = input.id;
      if (!id) return json(400, { error: "id required." });
      delete row.slug; // edits keep the existing public URL, as before
      const sets = Object.keys(row).map((c) => `${c} = ?`).join(",");
      await db.prepare(`UPDATE news_posts SET ${sets} WHERE id = ?`)
        .bind(...Object.values(row), id).run();
      const saved = await db.prepare("SELECT id,slug FROM news_posts WHERE id = ?")
        .bind(id).first();
      context.waitUntil(dualWrite(context, "PUT", id, row));
      return json(200, saved || { id });
    }

    if (event.httpMethod === "DELETE") {
      const id = (event.queryStringParameters || {}).id;
      if (!id) return json(400, { error: "id required." });
      const res = await db.prepare("DELETE FROM news_posts WHERE id = ?").bind(id).run();
      context.waitUntil(dualWrite(context, "DELETE", id, {}));
      return json(200, { deleted: !!(res.meta && res.meta.changes) });
    }

    return json(405, { error: "Method not allowed." });
  } catch (err) {
    return json(500, { error: err && err.message ? err.message : "Admin API failed." });
  }
}
