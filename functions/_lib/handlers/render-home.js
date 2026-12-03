// DeskTerminal — Server-rendered homepage
// -----------------------------------------------------------------------
// The homepage's Latest News card is filled in on the server from the same
// published news_posts rows the browser would fetch, so the headlines are in
// the first HTML response (visible immediately, crawlable, and no
// "Loading…" text or layout jump). The static index.html is read from the
// asset store so there is no second copy that can drift. Anything that goes
// wrong falls back to the plain static page, which fills itself in with JS.

import { supabaseBase } from "../supabase.js";

const NEWS_PLACEHOLDER =
  '<div id="homeNewsPreview" class="home-card-loading">Loading latest headlines…</div>';
const CSS_LINK = '<link rel="stylesheet" href="assets/site.css">';
const IMPACT_LABEL = { high: "High impact", medium: "Medium impact", low: "Low impact" };
const CACHE_SECONDS = 60;
const SUPABASE_TIMEOUT_MS = 1500; // never let a slow database hold up the page

function escapeHtml(str) {
  if (str === null || str === undefined) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Same wording as newsTimeAgo() in index.html ("9 min ago", "2 hrs ago").
function timeAgo(iso) {
  const t = Date.parse(iso);
  if (!isFinite(t)) return "";
  const mins = Math.max(0, Math.round((Date.now() - t) / 60000));
  if (mins < 1) return "just now";
  if (mins < 60) return mins + " min ago";
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return hrs + " hr" + (hrs === 1 ? "" : "s") + " ago";
  const days = Math.floor(hrs / 24);
  return days + " day" + (days === 1 ? "" : "s") + " ago";
}

// Markup identical to loadHomeNewsPreview() in index.html.
function renderItem(item) {
  const title = escapeHtml(item.title || "");
  const link = item.slug ? "/news/" + encodeURIComponent(item.slug) : "news.html";
  const ago = timeAgo(item.published_at);
  const level = item.impact || (item.breaking ? "high" : "");
  const tip = IMPACT_LABEL[level] || "";
  const chip = level
    ? `<span class="home-news-imp ${level}" tabindex="0" role="img" aria-label="${tip}" data-tip="${tip}"></span>`
    : "";
  return `<div class="home-news-item">
        <a class="home-news-headline" href="${escapeHtml(link)}">${chip}${title}</a>
        <div class="home-news-meta">
          <span>From DeskTerminal</span>
          ${ago ? `<span class="sep">|</span><span>${ago}</span>` : ""}
          <span class="sep">|</span>
          <a class="home-news-read" href="${escapeHtml(link)}">Read full story →</a>
        </div>
      </div>`;
}

export async function handler(event, context) {
  const edge = typeof caches !== "undefined" ? caches.default : null;
  const cacheKey = new Request(new URL("/__ssr/home", context.request.url).toString());

  if (edge) {
    const hit = await edge.match(cacheKey);
    if (hit) return hit;
  }

  const supabaseUrl = supabaseBase();
  const anonKey = process.env.SUPABASE_ANON_KEY;
  if (!supabaseUrl || !anonKey) return context.next();

  let html;
  try {
    const assetRes = await context.env.ASSETS.fetch(new URL("/index.html", context.request.url));
    if (!assetRes.ok) throw new Error(`static asset returned ${assetRes.status}`);
    html = await assetRes.text();
  } catch (err) {
    return context.next();
  }
  if (!html.includes(NEWS_PLACEHOLDER)) return context.next();

  let items = [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SUPABASE_TIMEOUT_MS);
  try {
    const query =
      "select=title,slug,category,published_at,impact,breaking&status=eq.published&order=published_at.desc&limit=12";
    const res = await fetch(`${supabaseUrl}/rest/v1/news_posts?${query}`, {
      headers: { apikey: anonKey, Authorization: `Bearer ${anonKey}` },
      signal: controller.signal,
    });
    if (res.ok) {
      const rows = await res.json();
      if (Array.isArray(rows)) {
        items = rows
          .filter((r) => r && r.title && r.category !== "education" && r.category !== "bonus")
          .slice(0, 5);
      }
    }
  } catch (err) {
    // Timeout or network error: serve the static page, the browser fills it in.
  } finally {
    clearTimeout(timer);
  }
  if (!items.length) return context.next();

  html = html.replace(NEWS_PLACEHOLDER, `<div id="homeNewsPreview">${items.map(renderItem).join("")}</div>`);

  // Inline site.css (29 KB, no url()/@import inside) so the page's last
  // render-blocking request disappears. Same position, so the cascade is
  // unchanged. If anything looks off, the original <link> stays.
  try {
    if (html.includes(CSS_LINK)) {
      const cssRes = await context.env.ASSETS.fetch(new URL("/assets/site.css", context.request.url));
      if (cssRes.ok) {
        const css = await cssRes.text();
        if (css && !/<\/style/i.test(css)) html = html.replace(CSS_LINK, `<style>${css}</style>`);
      }
    }
  } catch (err) { /* keep the <link> */ }

  const response = new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": `public, max-age=${CACHE_SECONDS}`,
    },
  });
  if (edge) {
    try {
      // waitUntil keeps the cache write off the visitor's critical path.
      const write = edge.put(cacheKey, response.clone());
      if (context.waitUntil) context.waitUntil(write); else await write;
    } catch (err) { /* caching is best-effort */ }
  }
  return response;
}
