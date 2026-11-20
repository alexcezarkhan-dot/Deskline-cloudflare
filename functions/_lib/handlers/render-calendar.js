// DeskTerminal — Server-rendered Calendar page
// -----------------------------------------------------------------------
// The page used to arrive empty and wait for /api/econ-calendar, so the
// visitor stared at "Loading calendar…" for one to three seconds while
// TradingView answered. This now ships the day's events inside the HTML
// as window.__CAL_SEED__, so the calendar draws on the first frame with
// no API round-trip at all.
//
// Reads the REAL calendar.html from the static asset store — no duplicate
// template to drift out of sync. Nothing in here is allowed to fail the
// page: if the asset or the cache read misses, the visitor gets exactly
// the page they got before, and the browser fetches the data itself.

import { supabaseBase } from "../supabase.js";

const BODY_PLACEHOLDER = /<div id="calendarBody">\s*<div class="cal-status">[^<]*<\/div>\s*<\/div>/;
const CACHE_SECONDS = 60;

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

function seedMarkup(seed) {
  // "</" inside the JSON would close the script element early.
  const json = JSON.stringify(seed).replace(/</g, "\\u003c");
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
    `${requestUrl.origin}/__ssr-calendar?tz=${encodeURIComponent(tz)}&d=${win.key}`
  );

  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) return hit;
    } catch (err) {
      // Edge cache is an optimisation, never a dependency.
    }
  }

  let seed = null;
  try {
    seed = await readSeed(win);
  } catch (err) {
    console.warn("Calendar SSR cache read failed:", err && err.message);
  }

  if (seed && BODY_PLACEHOLDER.test(htmlContent)) {
    htmlContent = htmlContent.replace(BODY_PLACEHOLDER, seedMarkup(seed));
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
