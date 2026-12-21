// Long-cached, right-sized news images.
//
// MIGRATION (2026-12-21, Supabase egress 40.99GB/5.5GB, 402 from 23 Dec):
// FREE-ONLY: R2 activation demands a payment card, Waqar said no payment,
// so images live as BLOBs in D1 table news_images (binding DB) under the
// SAME keys they had in the Supabase 'news-submissions' bucket, including
// the -w200/-w400/-w800 WebP thumbs. No R2, no card, no egress charges.
//
// Accepted forms (old URLs keep working, page URLs unchanged):
//   /api/news-image?k=<image-key>&w=800         (migrated / new uploads)
//   /api/news-image?u=<supabase-public-url>&w=800 (legacy rows: key is
//        derived from the URL, D1 is tried first, Supabase only as a
//        pre-migration fallback, then the repo snapshot under
//        /news-images/<basename> as last resort during a Supabase 402)
//   /api/news-image?u=<pexels-url>&w=800        (unchanged)
//
// Every successful response is immutable-cached at the edge (Cache API)
// and in the browser for one year, exactly as before.

const ALLOWED_HOSTS = new Set([
  "odlyvhxhktdjrydpkmta.supabase.co",
  "images.pexels.com",
]);
const THUMB_WIDTHS = new Set(["200", "400", "800"]);
const ONE_YEAR = "public, max-age=31536000, immutable";
const SUPABASE_PUBLIC_PREFIX =
  "https://odlyvhxhktdjrydpkmta.supabase.co/storage/v1/object/public/news-submissions/";

function thumbKey(key, width) {
  if (!width || /\.gif$/i.test(key)) return key;
  return key.replace(/\.[^./]+$/, "") + "-w" + width + ".webp";
}

function keyFromSupabaseUrl(url) {
  const match = url.pathname.match(/^\/storage\/v1\/object\/public\/news-submissions\/(.+)$/);
  if (!match) return "";
  try { return decodeURIComponent(match[1]); } catch (e) { return match[1]; }
}

function fail(status, message) {
  return new Response(message, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=60" },
  });
}

function imageResponse(body, contentType, longLived) {
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": contentType || "image/webp",
      "cache-control": longLived ? ONE_YEAR : "public, max-age=3600",
      "x-content-type-options": "nosniff",
      "access-control-allow-origin": "*",
    },
  });
}

async function fetchUpstream(src) {
  return fetch(src, {
    headers: { accept: "image/avif,image/webp,image/*,*/*;q=0.8" },
    cf: { cacheEverything: true, cacheTtl: 2592000 },
  });
}

export async function handler(event, context) {
  const params = event.queryStringParameters || {};
  const first = (v) => (Array.isArray(v) ? v[0] : v);
  const widthParam = first(params.w);
  const width = THUMB_WIDTHS.has(String(widthParam || "")) ? String(widthParam) : "";

  // Resolve to a D1 image key (preferred) and/or a legacy upstream URL.
  let key = String(first(params.k) || "").replace(/^\/+/, "");
  let upstreamUrl = "";
  const rawU = first(params.u);
  if (!key && rawU) {
    let original;
    try { original = new URL(String(rawU)); } catch (err) { return fail(400, "Bad image URL"); }
    if (original.protocol !== "https:" || !ALLOWED_HOSTS.has(original.hostname)) {
      return fail(400, "Image host not allowed");
    }
    if (original.hostname === "images.pexels.com") {
      const next = new URL(original.href);
      if (width) next.searchParams.set("w", width);
      upstreamUrl = next.href;
    } else {
      key = keyFromSupabaseUrl(original);
      upstreamUrl = original.href;
    }
  }
  if (key && (key.includes("..") || key.length > 512)) return fail(400, "Bad image key");
  if (!key && !upstreamUrl) return fail(400, "Bad image URL");

  const cache = typeof caches !== "undefined" && caches.default ? caches.default : null;
  const cacheKey = new Request(
    "https://deskterminal.com/api/news-image?" +
      (key ? "k=" + encodeURIComponent(key) : "u=" + encodeURIComponent(upstreamUrl)) +
      "&w=" + width,
    { method: "GET" }
  );
  if (cache) {
    const hit = await cache.match(cacheKey);
    if (hit) return hit;
  }

  const remember = (response) => {
    if (cache && context && typeof context.waitUntil === "function") {
      context.waitUntil(cache.put(cacheKey, response.clone()));
    }
    return response;
  };

  // 1) D1 news_images: right-sized thumb first, then the stored original,
  //    then the largest thumb (w800) so a missing original still renders.
  const db = context && context.env && context.env.DB;
  if (key && db) {
    const wanted = thumbKey(key, width);
    const candidates = [...new Set([wanted, key, thumbKey(key, "800")])];
    for (const candidate of candidates) {
      try {
        const row = await db
          .prepare("SELECT content_type, data FROM news_images WHERE key = ?")
          .bind(candidate)
          .first();
        if (row && row.data) {
          // D1 returns BLOB as ArrayBuffer (or number[] in some runtimes).
          const body = Array.isArray(row.data) ? new Uint8Array(row.data) : row.data;
          const type = row.content_type ||
            (candidate.endsWith(".webp") ? "image/webp" : "image/jpeg");
          return remember(imageResponse(body, type, true));
        }
      } catch (err) { /* fall through to legacy sources */ }
    }
  }

  // 2) Legacy Supabase object (only until migration completes / pre-402).
  //    A thumb miss falls back to the original but is NOT year-cached.
  if (key || upstreamUrl) {
    const base = key ? SUPABASE_PUBLIC_PREFIX + key.split("/").map(encodeURIComponent).join("/") : upstreamUrl;
    const sized = key && width ? SUPABASE_PUBLIC_PREFIX + thumbKey(key, width).split("/").map(encodeURIComponent).join("/") : base;
    let upstream = await fetchUpstream(sized).catch(() => null);
    let usedFallback = false;
    if ((!upstream || !upstream.ok) && sized !== base) {
      upstream = await fetchUpstream(base).catch(() => null);
      usedFallback = true;
    }
    if (upstream && upstream.ok) {
      const response = imageResponse(
        upstream.body,
        upstream.headers.get("content-type") || "image/jpeg",
        !width || !usedFallback
      );
      return usedFallback ? response : remember(response);
    }
  }

  // 3) Repo snapshot fallback (static fallback plan): thumbnails committed
  //    under /news-images/<basename>-w800.webp etc. Served via ASSETS so a
  //    Supabase 402 with no R2 binding still shows pictures.
  if (key && context && context.env && context.env.ASSETS) {
    const baseName = key.split("/").pop();
    for (const candidate of [thumbKey(baseName, width || "800"), baseName]) {
      try {
        const res = await context.env.ASSETS.fetch(
          new URL("/news-images/" + encodeURIComponent(candidate), context.request.url)
        );
        if (res.ok) {
          return remember(imageResponse(res.body, res.headers.get("content-type") || "image/webp", true));
        }
      } catch (err) { /* keep falling through */ }
    }
  }

  return fail(404, "Image not found");
}
