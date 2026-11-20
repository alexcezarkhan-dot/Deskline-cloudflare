// DeskTerminal Calendar Cache — keeps today's events in Supabase.
// -----------------------------------------------------------------------
// Runs on a schedule, never triggered by a visitor's browser. Writes the
// events into Supabase so render-calendar.js can pre-render today's rows.
//
// The source is TradingView's economic calendar — the same feed the
// Calendar page reads live. Trading Economics' free `guest:guest` key was
// retired and returns 410, so every run of the old version failed.

import { supabaseBase } from "../supabase.js";
import { fetchFormattedEvents } from "./econ-calendar.js";

export async function handler () {
  const supabaseUrl = supabaseBase();
  const serviceKey = process.env.SUPABASE_SERVICE_KEY;

  if (!supabaseUrl || !serviceKey) {
    return { statusCode: 500, body: JSON.stringify({ error: "Supabase service credentials not configured." }) };
  }

  try {
    const dayStart = new Date();
    dayStart.setUTCHours(0, 0, 0, 0);
    const from = dayStart.toISOString();
    const to = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000 - 1).toISOString();

    const events = await fetchFormattedEvents(from, to);

    const rows = events
      .filter((e) => e.date && e.event)
      .map((e) => ({
        event_date: e.date,
        country: e.country || null,
        currency: e.currency || null,
        event: e.event,
        category: e.category || null,
        actual: e.actual || null,
        forecast: e.forecast || null,
        previous: e.previous || null,
        importance: typeof e.importance === "number" ? e.importance : null,
        source: e.source || null,
        source_url: e.sourceUrl || null,
        reference: e.reference || null,
      }));

    const headers = {
      "Content-Type": "application/json",
      "apikey": serviceKey,
      "Authorization": `Bearer ${serviceKey}`,
      "Prefer": "resolution=merge-duplicates",
    };

    let writeStatus = "skipped";
    if (rows.length) {
      const ins = await fetch(`${supabaseUrl}/rest/v1/cached_calendar_events?on_conflict=event_date,event,currency`, {
        method: "POST", headers, body: JSON.stringify(rows),
      });
      writeStatus = ins.ok ? "ok" : `${ins.status} ${(await ins.text()).slice(0, 200)}`;
    }

    // Real 2-day expiry, same pattern as News — keeps recent history
    // (for the past-year lookup feature) without growing unbounded.
    // Note: the event-history feature reads its own year of data
    // separately via event-history.js, not from this short-lived cache.
    const cutoff = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
    const del = await fetch(`${supabaseUrl}/rest/v1/cached_calendar_events?fetched_at=lt.${encodeURIComponent(cutoff)}`, {
      method: "DELETE", headers,
    });
    const deleteStatus = del.ok ? "ok" : `${del.status} ${(await del.text()).slice(0, 200)}`;

    return {
      statusCode: 200,
      body: JSON.stringify({ fetched: rows.length, write: writeStatus, delete: deleteStatus }),
    };
  } catch (err) {
    return { statusCode: 500, body: JSON.stringify({ error: err.message }) };
  }
};
