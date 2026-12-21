// DeskTerminal self-import — POST /api/admin-import
//
// MIGRATION (2026-12-21, free-only): the Cloudflare dashboard D1 console
// has no file import and we have no API token/wrangler route, so the site
// imports itself. This token-protected endpoint reads the committed
// /news/snapshot.json (367 stories) via ASSETS and idempotently upserts
// rows into D1 news_posts, then fetches each story's -w200/-w400/-w800
// thumbs from Supabase (still reachable pre-23 Dec) into D1 news_images.
// Originals are deliberately not fetched (egress); patched surfaces use
// w800 max. Safe to re-run any number of times.
//
// Batched/resumable: POST /api/admin-import?offset=0&limit=25
//   -> { total, offset, limit, nextOffset, done, postsUpserted,
//        imagesStored, imagesSkipped, imagesFailed, errors[] }
// Call repeatedly with nextOffset until done=true. Each call handles a
// slice of stories so no single request times out. Rows are upserted for
// the whole snapshot on offset=0 only (cheap, idempotent); image work is
// the batched part. ?postsOnly=1 skips images. ?force=1 re-fetches images
// already present (default: skip existing keys, so re-runs are fast and
// a refresh import after new stories post only fetches what's missing).
//
// Auth: header x-admin-token must equal the ADMIN_TOKEN Pages secret
// (same token as /api/admin-news). The token is set by Waqar himself in
// the Cloudflare dashboard / secure flow and is entered in the browser
// task at call time — it must never appear in chat, files, or memory.
// GET returns counts only (also token-protected) for progress checks.

const SUPABASE_PUBLIC_PREFIX =
  "https://odlyvhxhktdjrydpkmta.supabase.co/storage/v1/object/public/news-submissions/";
const COLUMNS = [
  "id", "title", "slug", "description", "body", "category", "source_name",
  "source_url", "image_url", "impact", "currency", "effect", "featured",
  "breaking", "status", "published_at", "author_id", "created_at",
];
const THUMB_WIDTHS = [200, 400, 800];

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

function keyFromImageUrl(imageUrl) {
  if (!imageUrl) return "";
  try {
    const url = new URL(String(imageUrl));
    const match = url.pathname.match(/^\/storage\/v1\/object\/public\/news-submissions\/(.+)$/);
    if (!match) return "";
    try { return decodeURIComponent(match[1]); } catch (e) { return match[1]; }
  } catch (err) {
    return "";
  }
}

function thumbKey(key, width) {
  if (/\.gif$/i.test(key)) return key;
  return key.replace(/\.[^./]+$/, "") + "-w" + width + ".webp";
}

async function loadSnapshot(context) {
  const res = await context.env.ASSETS.fetch(
    new URL("/news/snapshot.json", context.request.url)
  );
  if (!res.ok) throw new Error("snapshot.json not reachable via ASSETS (" + res.status + ")");
  const data = await res.json();
  const rows = Array.isArray(data) ? data : data.posts || [];
  return rows.filter((r) => r && r.id && r.title);
}

export async function handler(event, context) {
  if (!tokenOk(event, context)) return json(401, { error: "Admin token required." });
  const db = context.env && context.env.DB;
  if (!db) return json(503, { error: "D1 binding DB is not configured." });
  if (!context.env.ASSETS) return json(503, { error: "ASSETS binding missing." });

  try {
    if (event.httpMethod === "GET") {
      const posts = await db.prepare("SELECT COUNT(*) AS n FROM news_posts").first();
      const images = await db.prepare("SELECT COUNT(*) AS n FROM news_images").first();
      return json(200, {
        postsInD1: posts ? posts.n : 0,
        imagesInD1: images ? images.n : 0,
      });
    }
    if (event.httpMethod !== "POST") return json(405, { error: "Method not allowed." });

    const q = event.queryStringParameters || {};
    const offset = Math.max(parseInt(q.offset || "0", 10) || 0, 0);
    const limit = Math.min(Math.max(parseInt(q.limit || "25", 10) || 25, 1), 100);
    const postsOnly = q.postsOnly === "1";
    const force = q.force === "1";

    const rows = await loadSnapshot(context);
    const total = rows.length;
    const errors = [];
    let postsUpserted = 0;

    // Upsert all rows once per run start; INSERT OR REPLACE = idempotent.
    if (offset === 0) {
      const sql =
        `INSERT OR REPLACE INTO news_posts (${COLUMNS.join(",")}) ` +
        `VALUES (${COLUMNS.map(() => "?").join(",")})`;
      const stmt = db.prepare(sql);
      const batch = rows.map((r) =>
        stmt.bind(...COLUMNS.map((c) => {
          const v = r[c];
          if (c === "featured" || c === "breaking") return v ? 1 : 0;
          return v === undefined ? null : v;
        }))
      );
      // D1 batch in chunks to stay within statement limits.
      for (let i = 0; i < batch.length; i += 50) {
        await db.batch(batch.slice(i, i + 50));
      }
      postsUpserted = rows.length;
    }

    let imagesStored = 0;
    let imagesSkipped = 0;
    let imagesFailed = 0;

    if (!postsOnly) {
      const slice = rows.slice(offset, offset + limit);
      for (const row of slice) {
        const key = keyFromImageUrl(row.image_url);
        if (!key) { imagesSkipped++; continue; }
        for (const w of THUMB_WIDTHS) {
          const tKey = thumbKey(key, w);
          try {
            if (!force) {
              const existing = await db
                .prepare("SELECT key FROM news_images WHERE key = ?")
                .bind(tKey)
                .first();
              if (existing) { imagesSkipped++; continue; }
            }
            const src = SUPABASE_PUBLIC_PREFIX +
              tKey.split("/").map(encodeURIComponent).join("/");
            const res = await fetch(src, {
              headers: { accept: "image/webp,image/*,*/*;q=0.8" },
            });
            if (!res.ok) {
              imagesFailed++;
              if (errors.length < 10) errors.push(tKey + " -> HTTP " + res.status);
              continue;
            }
            const buf = await res.arrayBuffer();
            if (!buf.byteLength || buf.byteLength > 1900000) {
              imagesFailed++;
              if (errors.length < 10) errors.push(tKey + " -> bad size " + buf.byteLength);
              continue;
            }
            await db.prepare(
              "INSERT OR REPLACE INTO news_images (key, content_type, data) VALUES (?, ?, ?)"
            ).bind(tKey, res.headers.get("content-type") || "image/webp", buf).run();
            imagesStored++;
          } catch (err) {
            imagesFailed++;
            if (errors.length < 10) {
              errors.push(tKey + " -> " + (err && err.message ? err.message : String(err)));
            }
          }
        }
      }
    }

    const nextOffset = offset + limit;
    return json(200, {
      total,
      offset,
      limit,
      nextOffset: nextOffset < total ? nextOffset : null,
      done: nextOffset >= total,
      postsUpserted,
      imagesStored,
      imagesSkipped,
      imagesFailed,
      errors,
    });
  } catch (err) {
    return json(500, { error: err && err.message ? err.message : "Import failed." });
  }
}
