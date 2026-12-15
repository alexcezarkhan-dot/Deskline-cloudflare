// DeskTerminal — Server-rendered Calendar page
// -----------------------------------------------------------------------
// The page used to arrive empty and wait for /api/econ-calendar, so the
// visitor stared at "Loading calendar…" for one to three seconds while
// TradingView answered. This now ships today's events inside the HTML as
// real .event-row markup plus window.__CAL_SEED__, so the calendar paints
// on the first frame (and is readable without JavaScript) with no API
// round-trip at all.
//
// Reads the REAL calendar.html from the static asset store — no duplicate
// template to drift out of sync. Nothing in here is allowed to fail the
// page: if the asset or the cache read misses, the visitor gets exactly
// the page they got before, and the browser fetches the data itself.

import { supabaseBase } from "../supabase.js";
import { fetchFormattedEvents } from "./econ-calendar.js";

const BODY_PLACEHOLDER = /<div id="calendarBody">\s*<div class="cal-status">[^<]*<\/div>\s*<\/div>/;
const STATUS_PLACEHOLDER = /<div class="filter-status" id="filterStatus"><\/div>/;
const CACHE_SECONDS = 10;
const LIVE_PENDING_WINDOW_MS = 10 * 60 * 1000;
const LIVE_FETCH_TIMEOUT_MS = 6000;

function partsIn(tz, date) {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const out = {};
  for (const part of fmt.formatToParts(date)) {
    if (part.type !== "literal") out[part.type] = part.value;
  }
  return out;
}

function offsetMs(tz, date) {
  const p = partsIn(tz, date);
  const asUTC = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
  return asUTC - Math.floor(date.getTime() / 1000) * 1000;
}

function zoneMidnight(tz, y, m, d) {
  const target = Date.UTC(y, m - 1, d);
  let guess = target;
  for (let i = 0; i < 3; i++) {
    const next = target - offsetMs(tz, new Date(guess));
    if (next === guess) break;
    guess = next;
  }
  return new Date(guess);
}

// The visitor's "today", not UTC's — Cloudflare gives us the zone on the
// request, and timezone.js resolves the same IP-derived zone in the
// browser, so the seeded rows are the ones the client keeps.
function todayWindow(tz) {
  const p = partsIn(tz, new Date());
  const y = +p.year, m = +p.month, d = +p.day;
  const pad = (n) => String(n).padStart(2, "0");
  return {
    key: `${y}-${pad(m)}-${pad(d)}`,
    startISO: zoneMidnight(tz, y, m, d).toISOString(),
    endISO: zoneMidnight(tz, y, m, d + 1).toISOString(),
  };
}

async function readSeed(win) {
  const supabaseUrl = supabaseBase();
  const anonKey = process.env.SUPABASE_ANON_KEY;
  if (!supabaseUrl || !anonKey) return null;

  const query =
    "select=event_date,country,currency,event,category,actual,forecast,previous,importance,source,source_url,reference" +
    `&event_date=gte.${encodeURIComponent(win.startISO)}` +
    `&event_date=lt.${encodeURIComponent(win.endISO)}` +
    "&order=event_date.asc&limit=500";

  const res = await fetch(`${supabaseUrl}/rest/v1/cached_calendar_events?${query}`, {
    headers: { apikey: anonKey, Authorization: `Bearer ${anonKey}` },
  });
  if (!res.ok) return null;

  const rows = await res.json();
  if (!Array.isArray(rows) || !rows.length) return null;

  return {
    start: win.startISO,
    end: win.endISO,
    fetchedAt: new Date().toISOString(),
    events: rows.map((r) => ({
      date: r.event_date,
      country: r.country,
      currency: r.currency,
      event: r.event,
      category: r.category,
      importance: r.importance === null || r.importance === undefined ? 1 : r.importance,
      actual: r.actual,
      forecast: r.forecast,
      previous: r.previous,
      source: r.source,
      sourceUrl: r.source_url,
      reference: r.reference,
    })),
  };
}

function windowNeedsLiveRefresh(events) {
  const now = Date.now();
  return events.some((e) => {
    if (e.actual) return false;
    const t = Date.parse(e.date);
    return isFinite(t) && t <= now && t >= now - LIVE_PENDING_WINDOW_MS;
  });
}

function utcRangeForWindow(win) {
  const s = new Date(win.startISO);
  const e = new Date(new Date(win.endISO).getTime() - 1);
  return {
    from: new Date(Date.UTC(s.getUTCFullYear(), s.getUTCMonth(), s.getUTCDate())).toISOString(),
    to: new Date(Date.UTC(e.getUTCFullYear(), e.getUTCMonth(), e.getUTCDate(), 23, 59, 59, 999)).toISOString(),
  };
}

async function fetchLiveWithTimeout(win) {
  const range = utcRangeForWindow(win);
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("live fetch timed out")), LIVE_FETCH_TIMEOUT_MS);
    });
    const events = await Promise.race([
      fetchFormattedEvents(range.from, range.to),
      timeout,
    ]);
    return Array.isArray(events) && events.length ? events : null;
  } catch (err) {
    console.warn("Calendar SSR live refresh skipped:", err && err.message);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function mergeEvents(base, incoming) {
  const map = new Map();
  const keyOf = (e) => `${e.date}_${e.event}_${e.currency}`;
  (base || []).forEach((e) => map.set(keyOf(e), e));
  (incoming || []).forEach((e) => {
    const key = keyOf(e);
    const prev = map.get(key);
    if (prev) {
      map.set(key, Object.assign({}, prev, e, {
        actual: e.actual !== null && e.actual !== undefined && e.actual !== "" ? e.actual : prev.actual,
        forecast: e.forecast !== null && e.forecast !== undefined && e.forecast !== "" ? e.forecast : prev.forecast,
        previous: e.previous !== null && e.previous !== undefined && e.previous !== "" ? e.previous : prev.previous,
      }));
    } else {
      map.set(key, e);
    }
  });
  return Array.from(map.values()).sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
}


const CAL_NEWS_KEYWORDS = [
  "cpi", "inflation", "non-farm", "nonfarm", "payroll", "jobs report", "unemployment",
  "fed", "fomc", "ecb", "boe", "bank of england", "boj", "bank of japan", "rate decision",
  "interest rate", "rate cut", "rate hike", "gdp", "pce", "pmi", "retail sales", "central bank",
];

function readNewsStories() {
  const supabaseUrl = supabaseBase();
  const anonKey = process.env.SUPABASE_ANON_KEY;
  if (!supabaseUrl || !anonKey) return Promise.resolve([]);
  const query = "select=title,slug,category,published_at,description&status=eq.published&order=published_at.desc&limit=30";
  return fetch(`${supabaseUrl}/rest/v1/news_posts?${query}`, {
    headers: { apikey: anonKey, Authorization: `Bearer ${anonKey}` },
  }).then((res) => (res.ok ? res.json() : [])).then((rows) => (Array.isArray(rows) ? rows.filter((r) => r && r.title && r.slug) : []))
    .catch(() => []);
}

function calendarStoriesBlock(posts) {
  const relevant = posts.filter((p) => {
    if (p.category === "education" || p.category === "bonus") return false;
    const text = (String(p.title || "") + " " + String(p.description || "")).toLowerCase();
    return CAL_NEWS_KEYWORDS.some((k) => text.includes(k));
  }).slice(0, 6);
  if (!relevant.length) return "";
  const items = relevant.map((p) => {
    const href = `/news/${encodeURIComponent(String(p.slug))}`;
    const d = new Date(p.published_at);
    const when = isNaN(d.getTime()) ? "" : d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
    return `<li><a href="${escapeHtml(href)}">${escapeHtml(p.title)}</a>${when ? ` <span>${escapeHtml(when)}</span>` : ""}</li>`;
  }).join("");
  return `<ul class="cal-news-list">${items}</ul><p>Browse more event coverage on the <a href="/news">News</a> page or in the <a href="/news/archive">News Archive</a>.</p>`;
}

function escapeHtml(str) {
  if (str === null || str === undefined) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function impactClass(level) {
  return level === 3 ? "high" : level === 2 ? "med" : "low";
}

function impactColor(level) {
  return level === 3 ? "#FB6B5B" : level === 2 ? "#E8B15C" : "#7C8598";
}

// Mirrors renderCalendar() in calendar.html so the server-rendered rows are
// the exact markup the client would draw; the client then re-binds handlers
// and re-renders the same rows from the seed.
function renderRows(events, tz) {
  const dtf = (opts) => {
    try {
      return new Intl.DateTimeFormat("en-US", Object.assign({ timeZone: tz }, opts));
    } catch (err) {
      return new Intl.DateTimeFormat("en-US", opts);
    }
  };
  const fmtDow = dtf({ weekday: "short" });
  const fmtDnum = dtf({ month: "short", day: "numeric" });
  const fmtDayHeader = dtf({ weekday: "long", month: "short", day: "numeric" });
  const fmtTime = dtf({ hour: "2-digit", minute: "2-digit" });

  const now = Date.now();
  let upNextIdx = -1;
  events.forEach((e, i) => {
    const t = new Date(e.date).getTime();
    if (upNextIdx === -1 && t > now) upNextIdx = i;
  });

  let html = "";
  let currentDay = null;
  events.forEach((e, idx) => {
    const d = new Date(e.date);
    const p = partsIn(tz, d);
    const day = `${p.year}-${p.month}-${p.day}`;
    const isNewDay = day !== currentDay;
    currentDay = day;
    const dateCellHtml = `<span class="date-cell${isNewDay ? "" : " repeat"}"><span class="dow">${escapeHtml(fmtDow.format(d))}</span><span class="dnum">${escapeHtml(fmtDnum.format(d))}</span></span>`;
    const dayHeaderHtml = isNewDay ? `<div class="day-group-header">${escapeHtml(fmtDayHeader.format(d))}</div>` : "";
    const nameLower = String(e.event || "").toLowerCase();
    const isLowerBetter = nameLower.includes("unemployment") || nameLower.includes("jobless claims") || nameLower.includes("claimant count") || nameLower.includes("unemployed");
    const actualNum = parseFloat(e.actual);
    const forecastNum = parseFloat(e.forecast);
    let actualClass = "";
    if (e.actual && e.forecast && !isNaN(actualNum) && !isNaN(forecastNum)) {
      if (actualNum > forecastNum) actualClass = isLowerBetter ? "actual-down" : "actual-up";
      else if (actualNum < forecastNum) actualClass = isLowerBetter ? "actual-up" : "actual-down";
    }
    const upNextClass = idx === upNextIdx ? " up-next" : "";
    const importance = e.importance === 3 ? 3 : e.importance === 2 ? 2 : 1;
    html +=
      dayHeaderHtml +
      `<div class="event-row${upNextClass}" data-idx="${idx}" data-key="ev-${idx}" data-eventtime="${d.toISOString()}">` +
        dateCellHtml +
        `<span class="ev-time">${escapeHtml(fmtTime.format(d))}</span>` +
        `<span class="ev-currency">${escapeHtml(e.currency || e.country || "")}</span>` +
        `<span class="ev-impact ${impactClass(importance)}" style="background:${impactColor(importance)}"></span>` +
        `<span class="ev-name">${escapeHtml(e.event)}</span>` +
        `<span class="ev-folder">📁</span>` +
        `<span class="ev-val ${actualClass}" id="actual-${idx}">` +
          `<span class="ev-val-label">Actual</span><span class="ev-actual-num">${escapeHtml(e.actual) || "—"}</span>` +
        `</span>` +
        `<span class="ev-val ev-val-secondary"><span class="ev-val-label">Forecast</span>${escapeHtml(e.forecast) || "—"}</span>` +
        `<span class="ev-val ev-val-secondary"><span class="ev-val-label">Previous</span>${escapeHtml(e.previous) || "—"}</span>` +
        `<span class="ev-history-icon" title="Historical data">🕒</span>` +
        `<span class="ev-bell-icon" data-event="${escapeHtml(e.event)}" title="Click to get an alert for this specific event">🔔</span>` +
      `</div>` +
      `<div class="event-detail" id="detail-${idx}"></div>` +
      `<div class="event-detail" id="history-${idx}"></div>`;
  });
  return html;
}

function seedMarkup(seed, rowsHtml) {
  // "</" inside the JSON would close the script element early.
  const json = JSON.stringify(seed).replace(/</g, "\\u003c");
  if (rowsHtml) {
    return `<div id="calendarBody">${rowsHtml}<script>window.__CAL_SEED__=${json};</script></div>`;
  }
  return `<div id="calendarBody">
    <div class="cal-status">Loading calendar…</div>
    <script>window.__CAL_SEED__=${json};</script>
  </div>`;
}

export async function handler (event, context) {
  const requestUrl = new URL(context.request.url);

  let htmlContent;
  try {
    const assetRes = await context.env.ASSETS.fetch(new URL("/calendar.html", requestUrl.origin));
    if (!assetRes.ok) throw new Error(`static asset returned ${assetRes.status}`);
    htmlContent = await assetRes.text();
  } catch (err) {
    // Let the normal asset pipeline serve the page instead of turning a
    // transient asset hiccup into a "temporarily unavailable" screen.
    return context.next();
  }

  const pinnedZone = requestUrl.searchParams.get("tz");
  const tz = pinnedZone || (context.request.cf && context.request.cf.timezone) || "UTC";
  const win = todayWindow(tz);

  const cache = typeof caches !== "undefined" ? caches.default : null;
  const cacheKey = new Request(
    `${requestUrl.origin}/__ssr-calendar?tz=${encodeURIComponent(tz)}&d=${win.key}&v=2`
  );

  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) return hit;
    } catch (err) {
      // Edge cache is an optimisation, never a dependency.
    }
  }

  const newsPromise = readNewsStories();

  let seed = null;
  try {
    seed = await readSeed(win);
  } catch (err) {
    console.warn("Calendar SSR cache read failed:", err && err.message);
  }

  // Fresh-visitor actuals: the Supabase cache is refreshed every few minutes
  // by cron, so an event that just released can still lack its Actual here.
  // When that is the case (or there is no seed at all), pull the live feed
  // for today before rendering so the first HTML carries the actual.
  const pendingRecent = !seed || windowNeedsLiveRefresh(seed.events);
  if (pendingRecent) {
    const live = await fetchLiveWithTimeout(win);
    if (live) {
      if (seed) {
        seed = Object.assign({}, seed, {
          events: mergeEvents(seed.events, live),
          fetchedAt: new Date().toISOString(),
        });
      } else {
        seed = {
          start: win.startISO,
          end: win.endISO,
          fetchedAt: new Date().toISOString(),
          events: mergeEvents([], live),
        };
      }
    }
  }

  if (seed) {
    const events = mergeEvents([], seed.events).filter((e) => e.date && e.event);
    if (events.length) {
      const rowsHtml = renderRows(events, tz);
      if (BODY_PLACEHOLDER.test(htmlContent)) {
        htmlContent = htmlContent.replace(BODY_PLACEHOLDER, () => seedMarkup(seed, rowsHtml));
      }
      if (STATUS_PLACEHOLDER.test(htmlContent)) {
        htmlContent = htmlContent.replace(STATUS_PLACEHOLDER, () => `<div class="filter-status" id="filterStatus">${events.length} events</div>`);
      }
    }
  }

  let newsStories = [];
  try { newsStories = await newsPromise; } catch (err) { /* optional block */ }
  if (newsStories.length) {
    const storiesHtml = calendarStoriesBlock(newsStories);
    if (storiesHtml) {
      htmlContent = htmlContent.replace(
        /<div id="calendarNewsLinks">[\s\S]*?<\/div>/,
        () => `<div id="calendarNewsLinks">${storiesHtml}</div>`
      );
    }
  }

  const response = new Response(htmlContent, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": `public, max-age=${CACHE_SECONDS}`,
    },
  });

  if (cache) {
    const store = cache.put(cacheKey, response.clone()).catch(() => {});
    if (typeof context.waitUntil === "function") context.waitUntil(store);
    else await store;
  }

  return response;
};
