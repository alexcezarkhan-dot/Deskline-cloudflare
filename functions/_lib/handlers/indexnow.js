// DeskTerminal — IndexNow notification on publish
// -----------------------------------------------------------------------
// POST /api/indexnow { slug } (or { url }) notifies IndexNow (Bing, Yandex,
// Seznam, Naver, Yep) that a published DeskTerminal story is live, plus the
// /news hub that lists it. Called fire-and-forget by the admin publish flow.
//
// Never touches Google's Indexing API. The slug is checked against the
// published rows in Supabase first so this endpoint cannot be used as an
// open relay to submit arbitrary URLs.

import { queryNews } from "../news-store.js";

const HOST = "deskterminal.com";
const SITE = `https://${HOST}`;
const KEY = process.env.INDEXNOW_KEY || "3b84684e94047737412ffbc940a21216";
const ENDPOINT = "https://api.indexnow.org/indexnow";
const TIMEOUT_MS = 8000;

function json(body, status) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function extractSlug(payload, url) {
  if (payload && typeof payload.slug === "string" && payload.slug.trim()) {
    return payload.slug.trim().replace(/^\/+|\/+$/g, "");
  }
  const raw = payload && typeof payload.url === "string" ? payload.url.trim() : (url && url.searchParams.get("url")) || "";
  if (!raw) return "";
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" || u.hostname !== HOST) return "";
    const m = u.pathname.match(/^\/news\/([^/]+)\/?$/);
    return m ? decodeURIComponent(m[1]) : "";
  } catch (err) {
    return "";
  }
}

async function isPublished(slug, context) {
  // D1/snapshot via news-store (2026-12-26). The old Supabase check
  // returned false for every story while the project is restricted,
  // silently disabling IndexNow pings.
  try {
    const rows = await queryNews(context, { slug, limit: 1 });
    return Array.isArray(rows) && rows.length > 0;
  } catch (err) {
    return false;
  }
}

export async function handler(event, context) {
  if (event.httpMethod !== "POST") return json({ ok: false, error: "POST only" }, 405);

  let payload = null;
  try {
    payload = JSON.parse(event.body || "{}");
  } catch (err) {
    return json({ ok: false, error: "Invalid JSON" }, 400);
  }

  const requestUrl = new URL(context.request.url);
  const slug = extractSlug(payload, requestUrl);
  if (!slug || !/^[a-z0-9][a-z0-9-]*$/i.test(slug) || slug.includes(".")) {
    return json({ ok: false, error: "A published story slug is required" }, 400);
  }

  const published = await isPublished(slug, context);
  if (!published) return json({ ok: false, error: "Story is not published" }, 404);

  const body = {
    host: HOST,
    key: KEY,
    keyLocation: `${SITE}/${KEY}.txt`,
    urlList: [`${SITE}/news/${encodeURIComponent(slug)}`, `${SITE}/news`],
  };

  let engineStatus = null;
  let ok = false;
  try {
    const res = await fetch(ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    engineStatus = res.status;
    ok = res.status === 200 || res.status === 202;
    if (!ok) {
      const text = await res.text().catch(() => "");
      console.warn(`indexnow: submission failed status=${res.status} slug=${slug} body=${text.slice(0, 200)}`);
    }
  } catch (err) {
    console.warn(`indexnow: submission error slug=${slug} ${err && err.message ? err.message : err}`);
  }

  return json({ ok, slug, engineStatus, urls: body.urlList }, ok ? 200 : 502);
}
