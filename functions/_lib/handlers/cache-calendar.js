// DeskTerminal Calendar Cache — keeps recent events in Supabase.
// -----------------------------------------------------------------------
// Runs on a schedule, never triggered by a visitor's browser. Writes the
// events into Supabase so render-calendar.js can seed the Calendar page
// with real rows, so it draws on the first frame instead of waiting for
// an API round-trip.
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
    // Three UTC days, not one. "Today" for a visitor in UTC+5 or UTC-8
    // starts before the UTC day does, so a single-day pull left the first
    // hours of their calendar missing from the pre-rendered page.
    const dayStart = new Date();
    dayStart.setUTCHours(0, 0, 0, 0);
    const from = new Date(dayStart.getTime() - 24 * 60 * 60 * 1000).toISOString();
    const to = new Date(dayStart.getTime() + 2 * 24 * 60 * 60 * 1000 - 1).toISOString();

    const events = await fetchFormattedEvents(from, to);

    // TradingView repeats a release when it is revised. Postgres rejects a
    // whole upsert batch that touches the same unique key twice (21000),
    // so keep only the last version of each event.
    const byKey = new Map();
    const fetchedAt = new Date().toISOString();
    for (const e of events) {
      if (!e.date || !e.event) continue;
      const row = {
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
        // Refreshed on every upsert: the 2-day cleanup below measures how
        // long ago a row was last seen, not when it was first written —
        // otherwise an event still being updated would be deleted mid-life.
        fetched_at: fetchedAt,
      };
      byKey.set(`${row.event_date}|${row.event}|${row.currency}`, row);
    }
    const rows = [...byKey.values()];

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
