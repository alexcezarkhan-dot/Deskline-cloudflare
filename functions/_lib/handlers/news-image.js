// Long-cached, right-sized news images.
//
// Supabase Storage serves its public objects as "Cache-Control: private,
// no-cache", so every return visit re-downloaded every thumbnail. This proxy
// fetches the generated -w200/-w400/-w800 WebP beside the original (see the
// admin thumbnail generator) and serves it with a one-year immutable cache at
// the edge and in the browser. If a thumbnail is missing it falls back to the
// original file, so older posts keep working before the backfill has run.

const ALLOWED_HOSTS = new Set([
  "odlyvhxhktdjrydpkmta.supabase.co",
  "images.pexels.com",
]);
const THUMB_WIDTHS = new Set(["200", "400", "800"]);
const ONE_YEAR = "public, max-age=31536000, immutable";

function thumbUrl(original, width) {
  const url = new URL(original);
  if (url.hostname === "images.pexels.com") {
    const next = new URL(original);
    next.searchParams.set("w", String(width));
    return next.href;
  }
  const match = url.pathname.match(/^(\/storage\/v1\/object\/public\/news-submissions\/)(.+)$/);
  if (!match) return "";
  const file = match[2];
  // Animated GIFs must keep their animation, so they are never replaced.
  if (/\.gif$/i.test(file)) return "";
  const base = file.replace(/\.[^./]+$/, "");
  const next = new URL(original);
  next.pathname = match[1] + base + "-w" + width + ".webp";
  next.search = "";
  return next.href;
}

function fail(status, message) {
  return new Response(message, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=60" },
  });
}

async function fetchImage(src) {
  return fetch(src, {
    headers: { accept: "image/avif,image/webp,image/*,*/*;q=0.8" },
    cf: { cacheEverything: true, cacheTtl: 2592000 },
  });
}

export async function handler(event, context) {
  const params = event.queryStringParameters || {};
  const raw = Array.isArray(params.u) ? params.u[0] : params.u;
  let original;
  try {
    original = new URL(String(raw || ""));
  } catch (err) {
    return fail(400, "Bad image URL");
  }
  if (original.protocol !== "https:" || !ALLOWED_HOSTS.has(original.hostname)) {
    return fail(400, "Image host not allowed");
  }

  const widthParam = Array.isArray(params.w) ? params.w[0] : params.w;
  const width = THUMB_WIDTHS.has(String(widthParam || "")) ? String(widthParam) : "";
  const sized = width ? thumbUrl(original.href, width) : "";
  const target = sized || original.href;

  const cache = typeof caches !== "undefined" && caches.default ? caches.default : null;
  const cacheKey = new Request("https://deskterminal.com/api/news-image?u=" +
    encodeURIComponent(original.href) + "&w=" + width, { method: "GET" });
  if (cache) {
    const hit = await cache.match(cacheKey);
    if (hit) return hit;
  }

  let upstream = await fetchImage(target);
  let usedFallback = false;
  if (!upstream.ok && target !== original.href) {
    upstream = await fetchImage(original.href);
    usedFallback = true;
  }
  if (!upstream.ok) {
    return fail(404, "Image not found");
  }

  // A missing thumbnail falls back to the full-size original only until the
  // backfill has run, so that response must not stick in a year-long cache.
  const longLived = !width || !usedFallback;
  const headers = new Headers({
    "content-type": upstream.headers.get("content-type") || "image/jpeg",
    "cache-control": longLived ? ONE_YEAR : "public, max-age=3600",
    "x-content-type-options": "nosniff",
    "access-control-allow-origin": "*",
  });
  const response = new Response(upstream.body, { status: 200, headers });
  if (longLived && cache && context && typeof context.waitUntil === "function") {
    context.waitUntil(cache.put(cacheKey, response.clone()));
  }
  return response;
}
