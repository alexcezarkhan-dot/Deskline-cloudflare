// DeskTerminal — Server-rendered homepage
// -----------------------------------------------------------------------
// The homepage's data cards are filled in on the server so the first HTML
// response already carries the news headlines, the session timeline,
// today's economic events and the market scanner values — visible
// immediately, crawlable, and with no "Loading…" text or layout jump. The
// static index.html is read from the asset store so there is no second copy
// that can drift. Every fragment is best-effort: a slow or failed feed
// leaves an honest "updating" line, and the browser refreshers still run.

import { supabaseBase } from "../supabase.js";
import {
  cachedFragment,
  escapeHtml,
  loadScannerPayload,
  loadTodayEvents,
  renderEvents,
  renderHomeDate,
  renderScanner,
  renderSessions,
} from "./home-widgets.js";

const NEWS_PLACEHOLDER =
  '<div id="homeNewsPreview" class="home-card-loading">Latest headlines are updating — refresh in a moment.</div>';
const EVENTS_PLACEHOLDER =
  '<div id="homeCalendarPreview" class="home-card-loading">Today\'s events are updating — refresh in a moment.</div>';
const SCANNER_PLACEHOLDER =
  '<table class="scanner-table" id="scannerTable"><!--SSR_SCANNER--></table>';
const SCANNER_FALLBACK =
  '<table class="scanner-table" id="scannerTable"><tbody><tr><td class="home-card-loading scanner-loading">Scanner data is updating — refresh in a moment.</td></tr></tbody></table>';
const SCANNER_STAMP = '<div class="scanner-stamp" id="scannerStamp"></div>';
const SESSIONS_WIDGET = '<div class="sessions-widget" id="sessionsWidget">';
const SESSIONS_STATUS = '<div class="sessions-live" id="sessionsStatus" role="status" aria-live="polite">';
const SESSIONS_STATUS_TEXT = '<span id="sessionsStatusText">Market open</span>';

const CSS_LINK = '<link rel="stylesheet" href="assets/site.css">';
const IMPACT_LABEL = { high: "High impact", medium: "Medium impact", low: "Low impact" };
const CACHE_SECONDS = 60;
const NEWS_TIMEOUT_MS = 1800;
const SCANNER_TIMEOUT_MS = 2500;
const CALENDAR_TIMEOUT_MS = 1800;
const SCANNER_TTL_MS = 150000;
const CALENDAR_TTL_MS = 300000;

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
  if (days < 3) return days + " day" + (days === 1 ? "" : "s") + " ago";
  return new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}

// Markup identical to loadHomeNewsPreview() in index.html.
function renderItem(item) {
  const title = escapeHtml(item.title || "");
  const link = item.slug ? "/news/" + encodeURIComponent(item.slug) : "/news";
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

async function fetchNews(supabaseUrl, anonKey) {
  if (!supabaseUrl || !anonKey) return [];
  let items = [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), NEWS_TIMEOUT_MS);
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
    // Timeout or network error: the honest fallback line stays and the
    // browser fills the card in.
  } finally {
    clearTimeout(timer);
  }
  return items;
}

// Bound each feed so one slow upstream cannot hold the first paint.
function withBudget(promise, ms) {
  return Promise.race([
    Promise.resolve(promise).catch(() => null),
    new Promise((resolve) => setTimeout(() => resolve(null), ms)),
  ]);
}

export async function handler(event, context) {
  const edge = typeof caches !== "undefined" ? caches.default : null;
  const cacheKey = new Request(new URL("/__ssr/home", context.request.url).toString());

  if (edge) {
    const hit = await edge.match(cacheKey);
    if (hit) return hit;
  }

  let html;
  try {
    const assetRes = await context.env.ASSETS.fetch(new URL("/index.html", context.request.url));
    if (!assetRes.ok) throw new Error(`static asset returned ${assetRes.status}`);
    html = await assetRes.text();
  } catch (err) {
    return context.next();
  }
  if (!html.includes(NEWS_PLACEHOLDER)) return context.next();

  const now = new Date();
  const requestUrl = context.request.url;
  const waitUntil = context.waitUntil ? context.waitUntil.bind(context) : null;
  const dayKey = now.toISOString().slice(0, 10);

  const newsPromise = cachedFragment(
    edge, requestUrl, "/__ssr/data/news", 60000,
    async () => {
      const rows = await fetchNews(supabaseBase(), process.env.SUPABASE_ANON_KEY);
      return rows.length ? rows : null;
    },
    waitUntil, 900000
  );
  const scannerPromise = cachedFragment(
    edge, requestUrl, "/__ssr/data/scanner", SCANNER_TTL_MS, loadScannerPayload, waitUntil
  );
  const calendarPromise = cachedFragment(
    edge, requestUrl, `/__ssr/data/calendar-${dayKey}`, CALENDAR_TTL_MS, () => loadTodayEvents(now), waitUntil
  );

  const [items, scanner, events] = await Promise.all([
    withBudget(newsPromise, NEWS_TIMEOUT_MS),
    withBudget(scannerPromise, SCANNER_TIMEOUT_MS),
    withBudget(calendarPromise, CALENDAR_TIMEOUT_MS),
  ]);

  // Sessions need no network — they are always printed.
  const sessions = renderSessions(now);
  html = html
    .replace("<!--SSR_DATE-->", renderHomeDate(now))
    .replace("<!--SSR_SESSIONS_BAR-->", sessions.bar)
    .replace("<!--SSR_SESSIONS_TAG-->", sessions.tag)
    .replace("<!--SSR_SESSIONS_HOURS-->", sessions.hours)
    .replace("<!--SSR_SESSIONS_SUMMARY-->", sessions.summary)
    .replace(SESSIONS_STATUS_TEXT, `<span id="sessionsStatusText">${sessions.statusText}</span>`);
  if (sessions.closed) {
    html = html
      .replace(SESSIONS_STATUS, '<div class="sessions-live closed" id="sessionsStatus" role="status" aria-live="polite">')
      .replace(SESSIONS_WIDGET, '<div class="sessions-widget is-closed" id="sessionsWidget">');
  }

  const eventsHtml = renderEvents(events, now);
  if (eventsHtml) {
    html = html.replace(EVENTS_PLACEHOLDER, `<div id="homeCalendarPreview">${eventsHtml}</div>`);
  }

  const scannerHtml = renderScanner(scanner, now);
  if (scannerHtml) {
    html = html
      .replace(SCANNER_PLACEHOLDER, `<table class="scanner-table" id="scannerTable">${scannerHtml.table}</table>`)
      .replace(SCANNER_STAMP, `<div class="scanner-stamp" id="scannerStamp">${scannerHtml.stamp}</div>`)
      .replace("Majors · last 6 hr", `Majors · last ${scannerHtml.windowLabel}`)
      .replace(">Last 6 hr<", `>Last ${scannerHtml.windowLabel}<`);
    if (scannerHtml.strength) html = html.replace("<!--SSR_STRENGTH-->", scannerHtml.strength);
  } else {
    html = html.replace(SCANNER_PLACEHOLDER, SCANNER_FALLBACK);
  }

  if (Array.isArray(items) && items.length) {
    html = html.replace(NEWS_PLACEHOLDER, `<div id="homeNewsPreview">${items.map(renderItem).join("")}</div>`);
  }

  // No widget marker ever reaches the visitor, even if a fragment failed.
  html = html.replace(/<!--SSR_[A-Z_]+-->/g, "");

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
