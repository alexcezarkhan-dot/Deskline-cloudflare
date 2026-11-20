// DeskTerminal — Server-rendered Calendar page
// -----------------------------------------------------------------------
// Same real fix as render-news.js. Reads from the shared Supabase cache
// (populated by cache-calendar.js on a schedule) instead of hitting
// Trading Economics directly on every single page load — genuinely
// cuts real Netlify function compute and external API calls on every
// visit, not just in principle.
//
// Reads the REAL calendar.html directly from the static asset store —
// no duplicate template to drift out of sync.

function escapeHtml(str) {
  if (str === null || str === undefined) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

import { supabaseBase } from "../supabase.js";

export async function handler (event, context) {
  let htmlContent;
  try {
    const assetRes = await context.env.ASSETS.fetch(new URL("/calendar.html", context.request.url));
    if (!assetRes.ok) throw new Error(`static asset returned ${assetRes.status}`);
    htmlContent = await assetRes.text();
  } catch (err) {
    return { statusCode: 500, body: "Calendar page temporarily unavailable." };
  }

  let realContentHtml = "";
  let ssrDebug = "not attempted";
  try {
    const supabaseUrl = supabaseBase();
    const anonKey = process.env.SUPABASE_ANON_KEY;
    if (supabaseUrl && anonKey) {
      // Bounded to today: `order=event_date.asc&limit=200` returns the
      // oldest rows of the 90-day bulk load, which never include today.
      const dayStart = new Date();
      dayStart.setUTCHours(0, 0, 0, 0);
      const from = dayStart.toISOString().slice(0, 10);
      const to = new Date(dayStart.getTime() + 86400000).toISOString().slice(0, 10);
      const res = await fetch(
        `${supabaseUrl}/rest/v1/cached_calendar_events?select=*&event_date=gte.${from}&event_date=lt.${to}&order=event_date.asc&limit=100`,
        { headers: { apikey: anonKey, Authorization: `Bearer ${anonKey}` } }
      );
      const rows = await res.json();

      if (!res.ok) ssrDebug = `upstream ${res.status}: ${JSON.stringify(rows).slice(0, 160)}`;
      else if (!Array.isArray(rows)) ssrDebug = `non-array: ${JSON.stringify(rows).slice(0, 160)}`;
      else ssrDebug = `rows ${rows.length}`;

      if (Array.isArray(rows) && rows.length) {
        realContentHtml = rows.slice(0, 30).map((e) => `
          <div class="ssr-cal-row">
            <span>${escapeHtml(e.currency || e.country)}</span>
            <span>${escapeHtml(e.event)}</span>
            <span>${escapeHtml(e.actual || "—")}</span>
            <span>${escapeHtml(e.forecast || "—")}</span>
            <span>${escapeHtml(e.previous || "—")}</span>
          </div>`).join("");
      }
    }
  } catch (err) {
    // A failed cache read here should never break the page — it just
    // means this specific request falls back to the client-side JS
    // path only, exactly like before this feature existed.
    ssrDebug = `threw: ${err && err.message}`;
  }

  if (realContentHtml) {
    htmlContent = htmlContent.replace(
      '<div id="calendarBody">\n    <div class="cal-status">Loading calendar…</div>\n  </div>',
      `<div id="calendarBody">${realContentHtml}</div>`
    );
  }

  return {
    statusCode: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "public, max-age=60",
      "X-Cal-Ssr": ssrDebug.replace(/[\r\n"]+/g, " ").slice(0, 200),
    },
    body: htmlContent,
  };
};
