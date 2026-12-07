// DeskTerminal — Server-rendered instrument pages (SEO report Tasks 1–5)
// -----------------------------------------------------------------------
// The 18 /forex, /commodities, /crypto and /indices pages arrive from the
// asset store with "Loading…" placeholders, because every live value used to
// be fetched by the browser after paint. Crawlers that skip JavaScript - and
// most AI answer engines - therefore never saw a price, a brief, the levels,
// the events or the news.
//
// This handler follows the same production pattern as render-news.js and
// render-calendar.js: it reads the REAL static page from context.env.ASSETS
// and replaces the placeholders with server-fetched data, then the browser's
// existing engine refreshes the numbers live. Nothing here writes to disk or
// duplicates a template, and any failure falls back to the static page plus
// the client fetch it already had.
//
// Security: every database or model field is escaped before it is printed
// (escapeHtml), timestamps come from the data itself, and the brief job runs
// server-side only. See the report's Section 8.

import "../../../assets/instruments-data.js";
import { supabaseBase } from "../supabase.js";
import { proxiedImage } from "../news-image.js";
import { loadQuotes } from "./market-quotes.js";
import { computeTechnicals } from "../../api/instrument-technicals.js";
import { readBrief, isBriefFresh, deriveBrief, generateBrief } from "../instrument-brief.js";
import { getMarketStatus, isIndexCashOpen, activeFxSessions, assetClassFor } from "../market-clock.js";

const INSTRUMENTS = globalThis.INSTRUMENTS || {};
const PATH_RE = /^\/(forex|commodities|crypto|indices)\/([a-z0-9-]+)\/?$/;
const CACHE_SECONDS = 60;
const CACHE_VERSION = "3";
const QUOTE_BUDGET_MS = 4000;
const TECH_BUDGET_MS = 4500;
const DB_BUDGET_MS = 2500;
const BRIEF_RETRY_MS = 10 * 60 * 1000;
const lastBriefAttempt = new Map();

/* ------------------------------------------------------------------ */
/* Escaping and small formatting helpers                              */
/* ------------------------------------------------------------------ */

function escapeHtml (str) {
  if (str === null || str === undefined) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtNumber (value, decimals) {
  if (!Number.isFinite(value)) return "—";
  return Number(value).toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

function priceDecimals (value) {
  return Number.isFinite(value) && Math.abs(value) < 10 ? 4 : 2;
}

function fmtChangePct (pct) {
  if (!Number.isFinite(pct)) return null;
  const rounded = Math.round(pct * 100) / 100;
  return `${rounded > 0 ? "+" : ""}${rounded.toFixed(2)}%`;
}

function timeAgo (iso) {
  const t = Date.parse(iso);
  if (!isFinite(t)) return "";
  const mins = Math.max(0, Math.round((Date.now() - t) / 60000));
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs} hr${hrs === 1 ? "" : "s"} ago`;
  const days = Math.floor(hrs / 24);
  if (days < 3) return `${days} day${days === 1 ? "" : "s"} ago`;
  return new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}

function utcStamp (iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  const day = String(d.getUTCDate()).padStart(2, "0");
  const mon = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getUTCMonth()];
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${day} ${mon} ${d.getUTCFullYear()}, ${hh}:${mm} UTC`;
}

function withTimeout (promise, ms, fallback) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/* ------------------------------------------------------------------ */
/* HTML replacement helpers                                           */
/* ------------------------------------------------------------------ */

// Replaces the inner content of an element by id. Only used for elements
// that do not contain a nested tag of the same name (hero values, notes,
// calculator outputs). Composite sections use the anchored regexes below.
function replaceById (html, id, inner) {
  const re = new RegExp(`(<([a-zA-Z0-9]+)\\b[^>]*\\bid="${id}"[^>]*>)[\\s\\S]*?(</\\2>)`);
  return html.replace(re, (m, open, tag, close) => open + inner + close);
}

function setClassById (html, id, className) {
  const re = new RegExp(`(<([a-zA-Z0-9]+)\\b[^>]*\\bid="${id}"[^>]*)(>)`);
  return html.replace(re, (m, pre, tag) => {
    const next = /\bclass="[^"]*"/.test(pre)
      ? pre.replace(/\bclass="[^"]*"/, `class="${className}"`)
      : `${pre} class="${className}"`;
    return next + ">";
  });
}

/* ------------------------------------------------------------------ */
/* Server data sources                                                */
/* ------------------------------------------------------------------ */

function dbHeaders (key) {
  return { apikey: key, Authorization: `Bearer ${key}` };
}

async function readCalendarEvents (countries) {
  const supabaseUrl = supabaseBase();
  const anonKey = process.env.SUPABASE_ANON_KEY;
  if (!supabaseUrl || !anonKey) return [];

  const start = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const end = new Date(Date.now() + 8 * 24 * 60 * 60 * 1000).toISOString();
  const list = countries.map((c) => encodeURIComponent(c)).join(",");
  const query =
    "select=event_date,country,currency,event,importance,actual,forecast,previous,source,source_url" +
    `&event_date=gte.${encodeURIComponent(start)}&event_date=lt.${encodeURIComponent(end)}` +
    `&currency=in.(${list})&order=event_date.asc&limit=80`;

  try {
    const res = await fetch(`${supabaseUrl}/rest/v1/cached_calendar_events?${query}`, {
      headers: dbHeaders(anonKey),
      signal: AbortSignal.timeout(DB_BUDGET_MS),
    });
    if (!res.ok) return [];
    const rows = await res.json();
    return Array.isArray(rows) ? rows : [];
  } catch (err) {
    return [];
  }
}

export async function readNewsPosts () {
  const supabaseUrl = supabaseBase();
  const anonKey = process.env.SUPABASE_ANON_KEY;
  if (!supabaseUrl || !anonKey) return [];

  const query =
    "select=id,slug,title,description,category,image_url,published_at,impact,currency,breaking,featured" +
    "&status=eq.published&order=published_at.desc&limit=80";
  try {
    const res = await fetch(`${supabaseUrl}/rest/v1/news_posts?${query}`, {
      headers: dbHeaders(anonKey),
      signal: AbortSignal.timeout(DB_BUDGET_MS),
    });
    if (!res.ok) return [];
    const rows = await res.json();
    return Array.isArray(rows) ? rows.filter((r) => r && r.title) : [];
  } catch (err) {
    return [];
  }
}

/* ------------------------------------------------------------------ */
/* Session / status                                                   */
/* ------------------------------------------------------------------ */

function sessionStatus (inst, now = new Date()) {
  if (inst.session === "crypto") return { status: "Open", session: "24/7" };
  if (inst.session === "indices") {
    return { status: isIndexCashOpen(now) ? "Open" : "Closed", session: "NYSE / Nasdaq cash session" };
  }
  const assetClass = assetClassFor(`${inst.tvSymbol} ${inst.name}`);
  const clock = getMarketStatus(now);
  let open = clock.isOpen;
  // Crude oil futures reopen an hour after the FX week on Sunday.
  if (assetClass === "energy" && open && clock.lastOpen && now - clock.lastOpen < 60 * 60 * 1000) {
    open = false;
  }
  return { status: open ? "Open" : "Closed", session: activeFxSessions(now) };
}

/* ------------------------------------------------------------------ */
/* Section renderers                                                  */
/* ------------------------------------------------------------------ */

function renderHero (html, { quote, inst, now }) {
  if (!quote) {
    html = replaceById(html, "heroPrice", "Unavailable");
    html = replaceById(html, "heroChange", "—");
    html = replaceById(html, "statHigh", "—");
    html = replaceById(html, "statLow", "—");
    html = replaceById(html, "statRange", "—");
  } else {
    const decimals = priceDecimals(quote.price);
    html = replaceById(html, "heroPrice", escapeHtml(fmtNumber(quote.price, decimals)));
    const change = fmtChangePct(quote.changePct);
    if (change) {
      html = setClassById(html, "heroChange", `hero-change mono ${quote.changePct >= 0 ? "up" : "down"}`);
      html = replaceById(html, "heroChange", escapeHtml(change));
    } else {
      html = replaceById(html, "heroChange", "—");
    }
    html = replaceById(html, "statHigh", escapeHtml(fmtNumber(quote.high, decimals)));
    html = replaceById(html, "statLow", escapeHtml(fmtNumber(quote.low, decimals)));
    const range = Number.isFinite(quote.high) && Number.isFinite(quote.low) ? quote.high - quote.low : null;
    html = replaceById(html, "statRange", range === null ? "—" : escapeHtml(fmtNumber(range, decimals)));
  }

  html = replaceById(html, "statSpread", "N/A (broker-specific)");

  const session = sessionStatus(inst, now);
  html = setClassById(html, "statStatus", `hero-stat-value ${session.status === "Open" ? "status-open" : "status-closed"}`);
  html = replaceById(html, "statStatus", escapeHtml(session.status));
  html = replaceById(html, "statSession", escapeHtml(session.session));

  const stamp = quote && Number.isFinite(quote.time) && quote.time > 0
    ? new Date(quote.time * 1000)
    : now;
  const iso = stamp.toISOString();
  const clock = `${String(stamp.getUTCHours()).padStart(2, "0")}:${String(stamp.getUTCMinutes()).padStart(2, "0")} UTC`;
  html = replaceById(html, "statUpdated", `<time datetime="${iso}">${clock}</time>`);
  return html;
}

function renderBrief (html, { brief, inst }) {
  const paragraphs = (text) => String(text || "")
    .split(/\n{2,}/)
    .map((p) => p.replace(/\n/g, " ").trim())
    .filter(Boolean)
    .map((p) => `<p>${escapeHtml(p)}</p>`)
    .join("");

  // "Gold (XAUUSD)" reads badly in a heading; the symbol is already in the
  // H1 and title, so the brief heading uses the plain instrument name.
  const shortName = String(inst.name || "").replace(/\s*\([^)]*\)\s*$/, "").trim() || inst.name;

  const main =
    `<h3>Today's Market Summary</h3>${paragraphs(brief.summary) || "<p>—</p>"}` +
    `<h3>Why ${escapeHtml(shortName)} Is Moving Today</h3>${paragraphs(brief.whyMoving) || "<p>—</p>"}` +
    `<h3>Technical Summary</h3>${paragraphs(brief.technicalSummary) || "<p>—</p>"}`;

  const side =
    `<div class="insight-stat"><div class="insight-stat-label">Sentiment</div><div class="insight-stat-value ${escapeHtml(brief.sentiment)}">${escapeHtml(brief.sentiment) || "—"}</div></div>` +
    `<div class="insight-stat"><div class="insight-stat-label">Trend</div><div class="insight-stat-value ${escapeHtml(brief.trend)}">${escapeHtml(brief.trend) || "—"}</div></div>` +
    `<div class="insight-stat"><div class="insight-stat-label">Volatility</div><div class="insight-stat-value">${escapeHtml(brief.volatility) || "—"}</div></div>` +
    `<div class="insight-stat"><div class="insight-stat-label">Est. Support</div><div class="insight-stat-value">${escapeHtml(brief.supportLevel) || "—"}</div></div>` +
    `<div class="insight-stat"><div class="insight-stat-label">Est. Resistance</div><div class="insight-stat-value">${escapeHtml(brief.resistanceLevel) || "—"}</div></div>`;

  html = html.replace(
    /(<div class="insight-main" id="insightMain">)[\s\S]*?(<\/div>\s*<div class="insight-side")/,
    (m, open, close) => open + main + close
  );
  html = html.replace(
    /(<div class="insight-side" id="insightSide">)[\s\S]*?(<\/div>\s*<\/div>\s*<div class="ai-disclaimer">)/,
    (m, open, close) => open + side + close
  );

  const generated = Date.parse(brief.generatedAt);
  const stampText = Number.isFinite(generated) ? utcStamp(brief.generatedAt) : utcStamp(new Date().toISOString());
  html = html.replace(
    /<time id="briefUpdated">[\s\S]*?<\/time>/,
    (m) => `<time id="briefUpdated" datetime="${escapeHtml(new Date(generated || Date.now()).toISOString())}" data-server="1">${escapeHtml(stampText)}</time>`
  );
  return html;
}

function renderTechnicals (html, { technicals, decimals }) {
  if (!technicals) {
    html = replaceById(html, "techNote", "Daily technical levels are temporarily unavailable. The live chart above still updates in real time.");
    html = replaceById(html, "techAsOf", "");
    return html;
  }

  const values = {
    r2: technicals.pivots && technicals.pivots.r2,
    r1: technicals.pivots && technicals.pivots.r1,
    p: technicals.pivots && technicals.pivots.p,
    s1: technicals.pivots && technicals.pivots.s1,
    s2: technicals.pivots && technicals.pivots.s2,
    sma50: technicals.sma50,
    sma200: technicals.sma200,
    rsi14: technicals.rsi14,
    w52h: technicals.week52High,
    w52l: technicals.week52Low,
  };
  const ref = Number.isFinite(technicals.refPrice) ? technicals.refPrice : null;
  const above = (level) => (Number.isFinite(level) && ref !== null ? ref > level : null);

  Object.entries(values).forEach(([key, value]) => {
    const dp = key === "rsi14" ? 1 : decimals;
    const re = new RegExp(`(<td class="num" data-tech="${key}">)[^<]*(</td>)`);
    html = html.replace(re, (m, open, close) => open + escapeHtml(fmtNumber(value, dp)) + close);
  });

  const signal = (key) => {
    if (key === "rsi14") {
      if (!Number.isFinite(values.rsi14)) return { text: "", cls: "" };
      if (values.rsi14 >= 70) return { text: "Overbought (>70)", cls: " down" };
      if (values.rsi14 <= 30) return { text: "Oversold (<30)", cls: " up" };
      return { text: "Neutral (30–70)", cls: "" };
    }
    const isAbove = above(values[key]);
    if (isAbove === null) return { text: "", cls: "" };
    if (key === "sma50" || key === "sma200") return { text: isAbove ? "Price above" : "Price below", cls: isAbove ? " up" : " down" };
    return { text: isAbove ? "Price above" : "Price below", cls: "" };
  };

  Object.keys(values).forEach((key) => {
    const s = signal(key);
    const re = new RegExp(`<td class="sig" data-signal="${key}">[\\s\\S]*?</td>`);
    html = html.replace(re, `<td class="sig${s.cls}" data-signal="${key}">${escapeHtml(s.text)}</td>`);
  });

  const note = `${technicals.sourceNote || ""} Levels calculated from the last completed daily session (${technicals.sessionDate}).`;
  html = replaceById(html, "techNote", escapeHtml(note));
  const updated = new Date(technicals.updatedAt);
  const asOf = isNaN(updated.getTime())
    ? ""
    : `Updated ${String(updated.getUTCHours()).padStart(2, "0")}:${String(updated.getUTCMinutes()).padStart(2, "0")} UTC`;
  html = replaceById(html, "techAsOf", escapeHtml(asOf));
  return html;
}

function eventDateLabel (iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

function catalystDateLabel (iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  const day = d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
  const time = d.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "UTC" });
  return `${day}<br>${time} UTC`;
}

function impactColor (importance) {
  const n = Number(importance);
  return n === 3 ? "#FB6B5B" : n === 2 ? "#E8B15C" : "#7C8598";
}

function impactLabel (importance) {
  const n = Number(importance);
  return n === 3 ? "High" : n === 2 ? "Medium" : "Low";
}

function renderEvents (html, { events }) {
  const now = Date.now();
  const upcoming = events
    .filter((e) => e && e.event)
    .filter((e) => Number(e.importance) >= 2)
    .filter((e) => new Date(e.event_date).getTime() >= now - 60 * 60 * 1000)
    .sort((a, b) => new Date(a.event_date) - new Date(b.event_date));

  const high = upcoming.filter((e) => Number(e.importance) === 3);
  const rest = upcoming.filter((e) => Number(e.importance) !== 3);
  const catalysts = [...high, ...rest].slice(0, 3);

  const catalystHtml = catalysts.length
    ? catalysts.map((e) =>
      `<div class="catalyst">` +
        `<span class="catalyst-date">${catalystDateLabel(e.event_date)}</span>` +
        `<span class="catalyst-name">${escapeHtml(e.event)}</span>` +
        `<span class="catalyst-meta">${escapeHtml(e.currency)} · ${impactLabel(e.importance)} impact</span>` +
      `</div>`
    ).join("")
    : `<div class="catalyst"><span class="catalyst-name">No high-impact events are scheduled for the next seven days. See the full economic calendar for the complete schedule.</span></div>`;

  html = html.replace(
    /(<div class="catalyst-list" id="catalystsList">)[\s\S]*?(<\/div>\s*<p class="content-note">)/,
    (m, open, close) => open + catalystHtml + close
  );

  const rows = events
    .filter((e) => e && e.event)
    .filter((e) => new Date(e.event_date).getTime() >= now - 24 * 60 * 60 * 1000)
    .sort((a, b) => new Date(a.event_date) - new Date(b.event_date))
    .slice(0, 10);

  const rowHtml = rows.length
    ? rows.map((e) =>
      `<div class="event-row">` +
        `<span class="mono">${escapeHtml(eventDateLabel(e.event_date))}</span>` +
        `<span class="mono">${escapeHtml(e.currency)}</span>` +
        `<span class="event-impact" style="background:${impactColor(e.importance)}"></span>` +
        `<span>${escapeHtml(e.event)}</span>` +
        `<span class="event-val">${escapeHtml(e.actual) || "—"}</span>` +
        `<span class="event-val">${escapeHtml(e.forecast) || "—"}</span>` +
        `<span class="event-val">${escapeHtml(e.previous) || "—"}</span>` +
      `</div>`
    ).join("")
    : `<div class="event-row"><span class="insight-loading">No events for this instrument's currencies in the calendar window. See the full economic calendar for the complete schedule.</span></div>`;

  html = html.replace(
    /<div id="eventsBody">[\s\S]*?<\/div><\/div>/,
    () => `<div id="eventsBody">${rowHtml}</div>`
  );
  return html;
}

function newsKeywordsFor (inst) {
  const set = new Set((inst.newsKeywords || []).map((k) => String(k).toLowerCase()));
  set.add(String(inst.name).toLowerCase());
  set.add(String(inst.name).replace(/\//g, "").toLowerCase());
  set.add(String(inst.name).replace(/\//g, " ").toLowerCase());
  return [...set].filter(Boolean);
}

export function pickNews (posts, inst) {
  const usable = posts.filter((p) => p.category !== "education" && p.category !== "bonus");
  const countries = (inst.calendarCountries || []).map((c) => String(c).toUpperCase());
  const keywords = newsKeywordsFor(inst);

  const isMatch = (p) => {
    const currency = String(p.currency || "").toUpperCase();
    if (currency && countries.includes(currency)) return true;
    const title = String(p.title || "").toLowerCase();
    return keywords.some((k) => title.includes(k));
  };

  const picked = [];
  const seen = new Set();
  const push = (list) => {
    for (const p of list) {
      const id = p.slug || p.id;
      if (!id || seen.has(id) || !p.title) continue;
      seen.add(id);
      picked.push(p);
      if (picked.length >= 6) break;
    }
  };

  push(usable.filter(isMatch));

  if (picked.length < 3) {
    push(usable.filter((p) => p.impact === "high" || p.breaking));
  }
  if (picked.length < 3) {
    push(usable.filter((p) => p.category === "hot" || p.featured));
  }
  if (picked.length < 3) {
    push(usable);
  }
  return picked.slice(0, 6);
}

function renderNews (html, { posts, inst }) {
  const picked = pickNews(posts, inst);
  if (!picked.length) {
    html = html.replace(
      /<div class="news-grid" id="newsGrid">[\s\S]*?<\/div>/,
      () => `<div class="news-grid" id="newsGrid"><p class="insight-loading">No published newsroom stories matched this instrument yet. <a href="/news">Browse the latest market news</a>.</p></div>`
    );
    return html;
  }

  const cards = picked.map((p) => {
    const href = `/news/${encodeURIComponent(String(p.slug || p.id))}`;
    const image = String(p.image_url || "");
    const media = /^https?:\/\//i.test(image)
      ? `<img class="news-card-img" src="${proxiedImage(image, 400)}" srcset="${proxiedImage(image, 200)} 200w, ${proxiedImage(image, 400)} 400w" sizes="(max-width: 760px) 100vw, 320px" alt="${escapeHtml(p.title)}" loading="lazy" decoding="async" referrerpolicy="no-referrer">`
      : `<div class="news-card-img placeholder" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" width="28" height="28"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="M21 16l-5-5-8 9"/></svg></div>`;
    const meta = [
      p.impact === "high" ? "High impact" : p.impact === "medium" ? "Medium impact" : null,
      "From DeskTerminal",
      `<time datetime="${escapeHtml(p.published_at)}">${escapeHtml(timeAgo(p.published_at))}</time>`,
    ].filter(Boolean).join(" · ");
    const snippet = String(p.description || "").slice(0, 140);
    return `<a class="news-card" href="${escapeHtml(href)}">` +
      media +
      `<div class="news-card-body">` +
        `<div class="news-card-title">${escapeHtml(p.title)}</div>` +
        `<div class="news-card-summary">${escapeHtml(snippet)}${snippet.length === 140 ? "…" : ""}</div>` +
        `<div class="news-card-meta">${meta}</div>` +
      `</div>` +
    `</a>`;
  }).join("");

  html = html.replace(
    /<div class="news-grid" id="newsGrid">[\s\S]*?<\/div>/,
    () => `<div class="news-grid" id="newsGrid">${cards}</div>`
  );
  return html;
}

function renderPerformance (html, { technicals }) {
  const periods = ["1D", "1W", "1M", "3M", "6M", "1Y", "5Y", "Max"];
  const perf = (technicals && technicals.performance) || {};
  if (!technicals) {
    html = replaceById(html, "perfNote", "Historical performance is temporarily unavailable because the daily price series could not be loaded. The live chart above still updates in real time.");
  }
  const cells = periods.map((label) => {
    const value = perf[label];
    const cls = !Number.isFinite(value) ? "na" : value >= 0 ? "up" : "down";
    const text = Number.isFinite(value) ? `${value >= 0 ? "+" : ""}${value}%` : "N/A";
    return `<div class="perf-cell"><div class="perf-label">${label}</div><div class="perf-value ${cls}">${text}</div></div>`;
  }).join("");
  return html.replace(
    /<div class="perf-grid" id="perfGrid"><\/div>/,
    () => `<div class="perf-grid" id="perfGrid">${cells}</div>`
  );
}

function parseCorrelated (html, inst) {
  const m = html.match(/window\.INSTRUMENT_CORRELATED\s*=\s*(\[[\s\S]*?\]);/);
  if (m) {
    try {
      const src = m[1]
        .replace(/([{,]\s*)([a-zA-Z0-9_]+)\s*:/g, '$1"$2":')
        .replace(/'/g, '"');
      const arr = JSON.parse(src);
      if (Array.isArray(arr) && arr.length) {
        return arr.filter((r) => r && r.key && r.cat && r.label).slice(0, 4);
      }
    } catch (err) { /* fall back to the shared config */ }
  }
  return (inst.related || []).map((r) => ({ key: r.key, cat: r.cat, label: r.label }));
}

function renderRelated (html, { inst, quotes }) {
  const items = parseCorrelated(html, inst);
  if (!items.length) return html;
  const cards = items.map((r) => {
    const target = INSTRUMENTS[r.key];
    const quote = target && quotes ? quotes[target.tvSymbol] : null;
    const price = quote && Number.isFinite(quote.price) ? fmtNumber(quote.price, priceDecimals(quote.price)) : "—";
    const change = quote ? fmtChangePct(quote.changePct) : null;
    const cls = quote && Number.isFinite(quote.changePct) ? (quote.changePct >= 0 ? " up" : " down") : "";
    return `<a class="corr-card" href="/${escapeHtml(r.cat)}/${escapeHtml(r.key)}/">` +
      `<span class="corr-name">${escapeHtml(r.label)}</span>` +
      `<span class="corr-price mono" data-corr-price="${escapeHtml(r.key)}">${escapeHtml(price)}</span>` +
      `<span class="corr-change mono${cls}" data-corr-change="${escapeHtml(r.key)}">${escapeHtml(change || "—")}</span>` +
    `</a>`;
  }).join("");
  return html.replace(
    /<div class="corr-grid" id="relatedGrid"><\/div>/,
    () => `<div class="corr-grid" id="relatedGrid">${cards}</div>`
  );
}

function renderCalculator (html, { config }) {
  const balance = parseFloat(config.balance);
  const risk = parseFloat(config.risk);
  const stop = parseFloat(config.stop);
  const valuePerLot = parseFloat(config.valuePerLot);
  const unitsPerLot = parseFloat(config.unitsPerLot);
  if (![balance, risk, stop, valuePerLot, unitsPerLot].every(Number.isFinite) || stop <= 0) return html;

  const riskUsd = (balance * risk) / 100;
  const lots = riskUsd / (stop * valuePerLot);
  const units = lots * unitsPerLot;
  const dp = Math.abs(units) >= 100 ? 0 : Math.abs(units) >= 1 ? 2 : 4;

  html = replaceById(html, "calcOutRisk", `$${fmtNumber(riskUsd, 2)}`);
  html = replaceById(html, "calcOutLots", `${fmtNumber(lots, 2)} lots`);
  html = replaceById(html, "calcOutUnits", `${fmtNumber(units, dp)} ${escapeHtml(config.unitLabel)}`);
  html = replaceById(html, "calcOutValue", `$${fmtNumber(stop * valuePerLot, 2)}`);
  return html;
}

function readPageConfig (html, inst) {
  const tag = html.match(/<div id="instrumentSeo"[^>]*>/);
  const attr = (name, fallback) => {
    if (!tag) return fallback;
    const m = tag[0].match(new RegExp(`${name}="([^"]*)"`));
    return m ? m[1] : fallback;
  };
  return {
    decimals: parseInt(attr("data-decimals", "2"), 10) || 2,
    countries: attr("data-countries", (inst.calendarCountries || []).join(",")).split(",").map((s) => s.trim()).filter(Boolean),
    valuePerLot: attr("data-value-per-lot", "10"),
    unitsPerLot: attr("data-units-per-lot", "100000"),
    unitLabel: attr("data-unit-label", "units"),
    balance: (html.match(/id="calcBalance"[^>]*value="([^"]+)"/) || [])[1] || "10000",
    risk: (html.match(/id="calcRisk"[^>]*value="([^"]+)"/) || [])[1] || "1",
    stop: (html.match(/id="calcStop"[^>]*value="([^"]+)"/) || [])[1] || "1",
  };
}

function injectDateModified (html, iso) {
  if (/"dateModified"\s*:/.test(html)) return html;
  return html.replace(/("@type":\s*"WebPage",)/, (m) => `${m}\n  "dateModified": "${iso}",`);
}

/* ------------------------------------------------------------------ */
/* Handler                                                            */
/* ------------------------------------------------------------------ */

export async function handler (event, context) {
  const requestUrl = new URL(context.request.url);
  const match = requestUrl.pathname.match(PATH_RE);
  if (!match) return context.next();

  const [, category, key] = match;
  const inst = INSTRUMENTS[key];
  if (!inst || inst.category !== category) return context.next();

  // Canonical URLs use a trailing slash. Redirect the other form once so the
  // page never renders two competing URLs.
  if (!requestUrl.pathname.endsWith("/")) {
    const target = `${requestUrl.origin}${requestUrl.pathname}/${requestUrl.search}`;
    return Response.redirect(target, 301);
  }

  const edge = typeof caches !== "undefined" ? caches.default : null;
  const cacheKey = new Request(`${requestUrl.origin}/__ssr-instrument/${category}/${key}?v=${CACHE_VERSION}`);
  if (edge) {
    try {
      const hit = await edge.match(cacheKey);
      if (hit) return hit;
    } catch (err) { /* cache is an optimisation */ }
  }

  let html;
  try {
    const assetRes = await context.env.ASSETS.fetch(new URL(`/${category}/${key}/index.html`, requestUrl.origin));
    if (!assetRes.ok) throw new Error(`static asset returned ${assetRes.status}`);
    html = await assetRes.text();
  } catch (err) {
    return context.next();
  }

  const pageConfig = readPageConfig(html, inst);
  const now = new Date();

  // All sources run in parallel; each one is capped so a slow upstream can
  // never hold the first HTML hostage. Missing data degrades a single section,
  // never the whole page.
  const [quotesPayload, technicals, events, posts, storedBrief] = await Promise.all([
    withTimeout(loadQuotes().catch(() => null), QUOTE_BUDGET_MS, null),
    withTimeout(computeTechnicals(key).catch(() => null), TECH_BUDGET_MS, null),
    withTimeout(readCalendarEvents(pageConfig.countries).catch(() => []), DB_BUDGET_MS, []),
    withTimeout(readNewsPosts().catch(() => []), DB_BUDGET_MS, []),
    withTimeout(readBrief(key).catch(() => null), DB_BUDGET_MS, null),
  ]);

  const quotes = (quotesPayload && quotesPayload.quotes) || {};
  let quote = quotes[inst.tvSymbol] || null;

  // If the quote feed missed this symbol, the daily series still has a real
  // last value; use it rather than printing a dash.
  if (!quote && technicals && Number.isFinite(technicals.refPrice)) {
    quote = {
      price: technicals.refPrice,
      changePct: null,
      high: technicals.sessionHigh,
      low: technicals.sessionLow,
      time: Math.floor(Date.parse(technicals.updatedAt) / 1000) || null,
    };
  }

  const brief = storedBrief || deriveBrief({ inst: { ...inst, key }, quote: quote || { price: null }, technicals, events, now });

  html = renderHero(html, { quote, inst, now });
  html = renderBrief(html, { brief, inst });
  html = renderTechnicals(html, { technicals, decimals: pageConfig.decimals });
  html = renderEvents(html, { events });
  html = renderNews(html, { posts, inst });
  html = renderPerformance(html, { technicals });
  html = renderRelated(html, { inst, quotes });
  html = renderCalculator(html, { config: pageConfig });

  const stamp = brief.generatedAt && !isNaN(Date.parse(brief.generatedAt))
    ? new Date(brief.generatedAt).toISOString()
    : now.toISOString();
  html = injectDateModified(html, stamp);

  const response = new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": `public, max-age=${CACHE_SECONDS}`,
    },
  });

  if (edge) {
    try {
      const write = edge.put(cacheKey, response.clone());
      if (typeof context.waitUntil === "function") context.waitUntil(write);
      else await write;
    } catch (err) { /* best effort */ }
  }

  // Self-heal: if there is no fresh stored brief, ask the scheduled generator
  // to build one after the response is sent. The DB freshness check and the
  // cooldown below keep this to at most one attempt per instrument per ten
  // minutes per isolate, on top of the hourly cron job.
  if (process.env.SUPABASE_SERVICE_KEY && quote && Number.isFinite(quote.price)) {
    const stale = !storedBrief || !isBriefFresh(storedBrief, inst, now);
    if (stale && typeof context.waitUntil === "function") {
      const last = lastBriefAttempt.get(key) || 0;
      if (Date.now() - last > BRIEF_RETRY_MS) {
        lastBriefAttempt.set(key, Date.now());
        const headlines = pickNews(posts, inst).map((p) => p.title);
        context.waitUntil(
          generateBrief({ key, inst, quote, technicals, headlines }).catch(() => {})
        );
      }
    }
  }

  return response;
}
