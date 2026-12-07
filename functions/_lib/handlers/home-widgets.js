// DeskTerminal — server-rendered homepage widgets
// -----------------------------------------------------------------------
// The sessions, Today's Events and Market Scanner blocks are printed into
// the first HTML with the exact markup the browser scripts rebuild a minute
// later, so a reader without JavaScript sees real times, event names and
// prices instead of placeholders. The client keeps refreshing the same ids,
// so nothing here changes once the page is live.
//
// Values that age carry their data time (the scanner line says "Prices as
// of HH:MM UTC"). Session times are city-local labels plus UTC-day
// positions, so they are identical for every visitor; economic event times
// are printed in UTC and relabelled to local time by the browser.

import { handler as scannerHandler } from "./scanner-data.js";
import { fetchFormattedEvents } from "./econ-calendar.js";

const DAY_MS = 86400000;
const FX_NY = "America/New_York";
const FMT_CACHE = {};

export function escapeHtml(str) {
  if (str === null || str === undefined) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/* ---------------- FX clock (same math as the browser widget) ---------------- */

function fxParts(date, tz) {
  let fmt = FMT_CACHE[tz];
  if (!fmt) {
    fmt = FMT_CACHE[tz] = new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
  }
  const out = {};
  fmt.formatToParts(date).forEach((p) => { if (p.type !== "literal") out[p.type] = p.value; });
  return {
    year: +out.year, month: +out.month, day: +out.day,
    hour: +out.hour % 24, minute: +out.minute, second: +out.second,
  };
}

function fxOffsetMs(date, tz) {
  const p = fxParts(date, tz);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(date.getTime() / 1000) * 1000;
}

function fxZonedInstant(y, m, d, h, min, tz) {
  const target = Date.UTC(y, m - 1, d, h, min, 0);
  let guess = target;
  for (let i = 0; i < 3; i++) {
    const next = target - fxOffsetMs(new Date(guess), tz);
    if (next === guess) break;
    guess = next;
  }
  return new Date(guess);
}

function fxNyAt(dayIndex, hour) {
  const t = new Date(dayIndex * DAY_MS);
  return fxZonedInstant(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate(), hour, 0, FX_NY);
}

function forexMarketState(now) {
  const p = fxParts(now, FX_NY);
  const localDayStart = Date.UTC(p.year, p.month - 1, p.day);
  const dayIndex = Math.round(localDayStart / DAY_MS);
  const sundayIndex = dayIndex - ((((dayIndex + 4) % 7) + 7) % 7);
  const sundayOpen = fxNyAt(sundayIndex, 17);
  const fridayClose = fxNyAt(sundayIndex + 5, 17);
  const nowMs = now.getTime();
  if (nowMs < sundayOpen.getTime()) return { open: false, nextOpen: sundayOpen, nextClose: fridayClose };
  if (nowMs >= fridayClose.getTime()) return { open: false, nextOpen: fxNyAt(sundayIndex + 7, 17), nextClose: fridayClose };
  return { open: true, nextOpen: null, nextClose: fridayClose };
}

const SESSIONS = [
  { name: "Sydney", short: "SYD", localStart: 7, localEnd: 16, tz: "Australia/Sydney" },
  { name: "Tokyo", short: "TOK", localStart: 9, localEnd: 18, tz: "Asia/Tokyo" },
  { name: "London", short: "LDN", localStart: 8, localEnd: 17, tz: "Europe/London" },
  { name: "New York", short: "NY", localStart: 8, localEnd: 17, tz: "America/New_York" },
];

function fxSessionState(session, dayStartMs, nowMs) {
  const dayEnd = dayStartMs + DAY_MS;
  const mid = fxParts(new Date(dayStartMs + DAY_MS / 2), session.tz);
  const segments = [];
  let open = false;
  for (let delta = -1; delta <= 1; delta++) {
    const ld = new Date(Date.UTC(mid.year, mid.month - 1, mid.day + delta));
    const y = ld.getUTCFullYear(), m = ld.getUTCMonth() + 1, d = ld.getUTCDate();
    const start = fxZonedInstant(y, m, d, session.localStart, 0, session.tz).getTime();
    const end = fxZonedInstant(y, m, d + (session.localEnd > session.localStart ? 0 : 1), session.localEnd, 0, session.tz).getTime();
    if (nowMs >= start && nowMs < end) open = true;
    const cs = Math.max(start, dayStartMs);
    const ce = Math.min(end, dayEnd);
    if (ce > cs) segments.push({ start: cs, end: ce });
  }
  return { segments, open };
}

function fxUTCStamp(d) {
  const wd = d.toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" });
  const hm = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "UTC" });
  return `${wd} ${hm} UTC`;
}

function fxDuration(mins) {
  const d = Math.floor(mins / 1440);
  const h = Math.floor((mins % 1440) / 60);
  const m = mins % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
  return `${m}m`;
}

/* ---------------- Sessions ---------------- */

export function renderSessions(now = new Date()) {
  const nowMs = now.getTime();
  const dayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const nowPct = ((nowMs - dayStart) / DAY_MS) * 100;
  const market = forexMarketState(now);

  let openCount = 0;
  let blocksHtml = "";
  SESSIONS.forEach((s, i) => {
    const state = fxSessionState(s, dayStart, nowMs);
    const isOpen = market.open && state.open;
    if (isOpen) openCount++;

    const localTime = now.toLocaleTimeString("en-US", { timeZone: s.tz, hour: "numeric", minute: "2-digit" });
    const hh = (n) => String(n).padStart(2, "0") + ":00";
    const labelHtml = `<span class="session-name"><span class="sn-full">${s.name}</span><span class="sn-short">${s.short}</span></span><span class="session-local mono">${hh(s.localStart)}–${hh(s.localEnd)} local</span>`;
    const blockTitle = `${s.name} session · ${localTime} in ${s.tz.split("/").pop().replace(/_/g, " ")}`;

    let widest = null;
    state.segments.forEach((seg) => {
      if (!widest || (seg.end - seg.start) > (widest.end - widest.start)) widest = seg;
    });

    state.segments.forEach((seg) => {
      const leftPct = ((seg.start - dayStart) / DAY_MS) * 100;
      const widthPct = ((seg.end - seg.start) / DAY_MS) * 100;
      const isWidest = widest && seg.start === widest.start && seg.end === widest.end;
      blocksHtml += `<div class="session-block ${isOpen ? "open" : "closed"}" title="${blockTitle}" style="top:${5 + i * 42}px; left:${leftPct}%; width:${widthPct}%;">${isWidest ? labelHtml : ""}</div>`;
    });
  });

  const bar = blocksHtml + `<div class="sessions-now-line" id="sessionsNowLine" style="left:${nowPct}%;"></div>`;
  const tag = `<div class="sessions-now-tag${market.open ? "" : " closed"}" style="left:${nowPct}%;">NOW</div>`;
  const hours = [0, 6, 12, 18, 24]
    .map((h) => `<span style="left:${(h / 24) * 100}%">${String(h).padStart(2, "0")}:00</span>`)
    .join("");

  const summary = market.open
    ? `${openCount} of ${SESSIONS.length} sessions open · FX closes ${fxUTCStamp(market.nextClose)}`
    : `Reopens ${fxUTCStamp(market.nextOpen)} · in ${fxDuration(Math.max(0, Math.ceil((market.nextOpen.getTime() - nowMs) / 60000)))}`;

  return {
    bar,
    tag,
    hours,
    summary,
    statusText: market.open ? "Market open" : "Market closed",
    closed: !market.open,
  };
}

export function renderHomeDate(now = new Date()) {
  const d = now.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
  return `Today — ${d} UTC`;
}

/* ---------------- Today's Events (UTC slice) ---------------- */

function eventActualClass(e) {
  const nameLower = (e.event || "").toLowerCase();
  const isLowerBetter = nameLower.includes("unemployment") || nameLower.includes("jobless claims") || nameLower.includes("claimant count") || nameLower.includes("unemployed");
  const actualNum = parseFloat(e.actual);
  const forecastNum = parseFloat(e.forecast);
  if (e.actual && e.forecast && !isNaN(actualNum) && !isNaN(forecastNum)) {
    if (actualNum > forecastNum) return isLowerBetter ? "actual-down" : "actual-up";
    if (actualNum < forecastNum) return isLowerBetter ? "actual-up" : "actual-down";
  }
  return "";
}

export function renderEvents(events, now = new Date()) {
  if (!Array.isArray(events)) return null;

  const todayStr = now.toISOString().slice(0, 10);
  const todayEvents = events
    .filter((e) => e && e.date && e.event && new Date(e.date).toISOString().slice(0, 10) === todayStr)
    .sort((a, b) => new Date(a.date) - new Date(b.date));

  if (!todayEvents.length) return '<div class="home-card-loading">No events scheduled for today.</div>';

  const nowMs = now.getTime();
  // Same six-row window as the client renderer: last passed event, highlighted
  // next, then four upcoming. Near the end of the day the window slides down so
  // the final six stay until midnight and the highlight walks down them; days
  // with six or fewer events show every event all day.
  const WINDOW = 6;
  const nextIdx = todayEvents.findIndex((e) => new Date(e.date).getTime() > nowMs);
  const firstUpcoming = nextIdx === -1 ? todayEvents.length : nextIdx;
  const start = Math.max(0, Math.min(firstUpcoming - 1, todayEvents.length - WINDOW));
  const rows = todayEvents.slice(start, start + WINDOW);
  const nextEvent = nextIdx === -1 ? null : todayEvents[nextIdx];

  return `
    <div class="home-event-head">
      <span>Time (UTC)</span><span>Event</span><span>Actual</span><span></span><span>Forecast</span>
    </div>
    ${rows.map((e) => {
      const time = new Date(e.date).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "UTC" });
      const rowClass = e === nextEvent ? "home-event-row up-next" : "home-event-row";
      const actClass = eventActualClass(e);
      return `<div class="${rowClass}">
        <span class="home-ev-time">${time}</span>
        <span class="home-ev-name" title="${escapeHtml(e.event)}">${escapeHtml(e.event)}</span>
        <span class="home-ev-val ${actClass}">${escapeHtml(e.actual) || "—"}</span>
        <span class="home-ev-gap"></span>
        <span class="home-ev-val">${escapeHtml(e.forecast) || "—"}</span>
      </div>`;
    }).join("")}
  `;
}

/* ---------------- Market Scanner ---------------- */

const SCANNER_LINKS = {
  XAU: "commodities/gold/",
  EUR: "forex/eur-usd/",
  GBP: "forex/gbp-usd/",
  JPY: "forex/usd-jpy/",
  CHF: "forex/usd-chf/",
  CAD: "forex/usd-cad/",
  AUD: "forex/aud-usd/",
  NZD: "/market",
};

function fmtPrice(n) {
  const v = Number(n);
  const digits = v < 10 ? 5 : 2;
  return v.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

function buildCandlesSVG(candles, closed) {
  if (!Array.isArray(candles) || !candles.length) return "";
  const W = 128, H = 46, PAD = 4;
  let max = Math.max(...candles.map((c) => c.h));
  let min = Math.min(...candles.map((c) => c.l));
  if (max === min) { max += 1; min -= 1; }
  const span = max - min;
  const y = (v) => PAD + (1 - (v - min) / span) * (H - PAD * 2);
  const slot = W / candles.length;
  const bodyW = Math.max(2.5, Math.min(4.5, slot * 0.42));
  const grid = [0.25, 0.5, 0.75]
    .map((f) => `<line x1="0" y1="${(H * f).toFixed(2)}" x2="${W}" y2="${(H * f).toFixed(2)}" stroke="rgba(255,255,255,0.06)" stroke-width="1"/>`)
    .join("");
  const parts = candles.map((c, i) => {
    const cx = (slot * i + slot / 2).toFixed(2);
    const bull = c.c >= c.o;
    const color = closed ? "#B8BDC7" : (bull ? "#4ADE80" : "#FB6B5B");
    const top = y(Math.max(c.o, c.c));
    const height = Math.max(1.2, y(Math.min(c.o, c.c)) - top);
    return `<line x1="${cx}" y1="${y(c.h).toFixed(2)}" x2="${cx}" y2="${y(c.l).toFixed(2)}" stroke="${color}" stroke-width="1"/>` +
      `<rect x="${(cx - bodyW / 2).toFixed(2)}" y="${top.toFixed(2)}" width="${bodyW.toFixed(2)}" height="${height.toFixed(2)}" fill="${bull ? "none" : color}" stroke="${color}" stroke-width="1"/>`;
  }).join("");
  return `<svg class="scanner-candle-svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" aria-hidden="true">${grid}${parts}</svg>`;
}

export function renderScanner(data, now = new Date()) {
  if (!data || !Array.isArray(data.pairs) || !data.pairs.length) return null;

  const pairs = data.pairs;
  const wl = data.window === "6h" ? "6 hr" : "48 hr";
  const closed = !forexMarketState(now).open;
  const hrefFor = (p) => SCANNER_LINKS[p.code] || "/market";
  const row = (label, cells) => `<tr><th class="scanner-rowlabel">${label}</th>${cells}</tr>`;

  const table = `
      <thead>
        <tr>
          <th class="scanner-rowlabel"></th>
          ${pairs.map((p) => `<th><a class="scanner-pair-link" href="${SCANNER_LINKS[p.code] || "/market"}"><span class="scanner-pair-pill">${escapeHtml(p.label)}</span><span class="scanner-pair-caret ${p.pctChange >= 0 ? "up" : "down"}${closed ? " closed" : ""}" aria-hidden="true"></span></a></th>`).join("")}
        </tr>
      </thead>
      <tbody>
        ${row("Bid", pairs.map((p) => `<td class="mono"><a class="scanner-cell-link" href="${hrefFor(p)}">${fmtPrice(p.price)}</a></td>`).join(""))}
        ${row("Chart: Last " + wl, pairs.map((p) => `<td><a class="scanner-cell-link" href="${hrefFor(p)}" aria-label="${escapeHtml(p.label)} chart">${buildCandlesSVG(p.candles, closed)}</a></td>`).join(""))}
        ${row("Pip Chg: " + wl, pairs.map((p) => `<td class="mono ${p.pipChange >= 0 ? "up" : "down"}"><a class="scanner-cell-link" href="${hrefFor(p)}">${p.pipChange >= 0 ? "+" : ""}${p.pipChange.toFixed(1)}</a></td>`).join(""))}
        ${row("% Chg: " + wl, pairs.map((p) => `<td class="mono ${p.pctChange >= 0 ? "up" : "down"}"><a class="scanner-cell-link" href="${hrefFor(p)}">${p.pctChange >= 0 ? "+" : ""}${p.pctChange.toFixed(2)}%</a></td>`).join(""))}
      </tbody>`;

  let strength = "";
  if (Array.isArray(data.strength) && data.strength.length) {
    const maxAbs = Math.max(...data.strength.map((s) => Math.abs(s.score)), 0.01);
    strength = `
        <div class="strength-row strength-head">
          <span>Code</span><span>Currency</span><span>Strength vs basket</span><span>Score</span><span>${wl} %</span>
        </div>` +
      data.strength.map((s) => {
        const pct = Math.min(Math.abs(s.score) / maxAbs * 100, 100);
        const isUp = s.score >= 0;
        const pctUp = s.pct >= 0;
        return `
            <div class="strength-row">
              <span class="strength-code">${escapeHtml(s.code)}</span>
              <span class="strength-name">${escapeHtml(s.name || "")}</span>
              <div class="strength-track"><div class="strength-fill ${isUp ? "up" : "down"}" style="width:${pct}%;"></div></div>
              <span class="strength-score ${isUp ? "up" : "down"}">${isUp ? "+" : ""}${s.score.toFixed(2)}</span>
              <span class="strength-pct ${pctUp ? "up" : "down"}">${pctUp ? "+" : ""}${s.pct.toFixed(2)}%</span>
            </div>`;
      }).join("");
  }

  let stamp = "";
  if (data.updatedAt) {
    const t = new Date(data.updatedAt);
    if (!isNaN(t)) {
      const hm = t.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "UTC" });
      stamp = `Prices as of ${hm} UTC`;
    }
  }

  return { table, strength, stamp, windowLabel: wl };
}

/* ---------------- Data loaders and fragment cache ---------------- */

export async function loadScannerPayload() {
  const res = await scannerHandler();
  if (!res || res.statusCode !== 200 || !res.body) return null;
  try {
    return JSON.parse(res.body);
  } catch (err) {
    return null;
  }
}

export async function loadTodayEvents(now = new Date()) {
  const dayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const iso = (d) => d.toISOString().slice(0, 10);
  return fetchFormattedEvents(iso(new Date(dayStart - DAY_MS)), iso(new Date(dayStart + DAY_MS)));
}

// Edge-cached JSON with a self-checked age. A fresh fragment is reused; an
// older one is served immediately while a background refresh keeps it
// current (stale-while-revalidate), so only the first render per edge pays
// the upstream latency. The rendered line carries its data time either way.
export async function cachedFragment(cache, requestUrl, keyPath, ttlMs, produce, waitUntil, maxStaleMs = 1800000) {
  const key = new Request(new URL(keyPath, requestUrl).toString());
  let cached = null;

  if (cache) {
    try {
      const hit = await cache.match(key);
      if (hit) {
        const body = await hit.json();
        if (body && body.data) cached = body;
      }
    } catch (err) { /* cache miss */ }
  }

  const store = async (data) => {
    if (!data || !cache) return;
    try {
      await cache.put(key, new Response(JSON.stringify({ at: Date.now(), data }), {
        headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=600" },
      }));
    } catch (err) { /* caching is best-effort */ }
  };

  const refresh = () => Promise.resolve()
    .then(produce)
    .then((data) => (data ? store(data) : null))
    .catch(() => null);

  if (cached) {
    const age = Date.now() - cached.at;
    if (age < ttlMs) return cached.data;
    if (age < maxStaleMs) {
      const pending = refresh();
      if (waitUntil) waitUntil(pending); else await pending;
      return cached.data;
    }
  }

  let data = null;
  try {
    data = await produce();
  } catch (err) {
    data = null;
  }
  await store(data);
  return data || (cached ? cached.data : null);
}
