// DeskTerminal instrument brief store (instrument SEO Task 2)
// -----------------------------------------------------------------------
// The DeskAi daily brief used to be generated per visitor by the browser.
// It is now generated once per instrument into Supabase and server-rendered
// from there, so the first HTML contains the full brief and the site pays
// for one generation per instrument per scheduled window instead of one per
// page view.
//
// Reads use the public anon key (RLS allows select). Writes use the same
// server-only SUPABASE_SERVICE_KEY secret cache-news.js already uses. If that
// secret is missing, reads still work and the page falls back to a brief
// derived from live market data — never to a spinner.

import { supabaseBase } from "./supabase.js";
import { getMarketStatus, isIndexCashOpen } from "./market-clock.js";
import { generateInsight, validateInsight } from "./handlers/instrument-insight.js";

const TABLE = "instrument_briefs";
const READ_TIMEOUT_MS = 1500;
const WRITE_TIMEOUT_MS = 4000;
const OPEN_TTL_MS = 55 * 60 * 1000;
const CLOSED_TTL_MS = 20 * 60 * 60 * 1000;
const pending = new Set();
let warnedNoServiceKey = false;

function headers(key, extra) {
  return {
    apikey: key,
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
    ...(extra || {}),
  };
}

function mapRow(r) {
  if (!r) return null;
  return {
    key: r.instrument_key,
    summary: r.summary,
    whyMoving: r.why_moving,
    technicalSummary: r.technical_summary,
    sentiment: r.sentiment,
    sentimentReason: r.sentiment_reason,
    trend: r.trend,
    volatility: r.volatility,
    supportLevel: r.support_level,
    resistanceLevel: r.resistance_level,
    provider: r.provider,
    sourcePrice: r.source_price,
    sourceChangePct: r.source_change_pct,
    generatedAt: r.generated_at,
  };
}

export function isMarketOpen (inst, now = new Date()) {
  if (!inst) return false;
  if (inst.session === "crypto") return true;
  if (inst.session === "indices") return isIndexCashOpen(now);
  return getMarketStatus(now).isOpen;
}

export function briefMaxAgeMs (inst, now = new Date()) {
  return isMarketOpen(inst, now) ? OPEN_TTL_MS : CLOSED_TTL_MS;
}

export function isBriefFresh (row, inst, now = new Date()) {
  if (!row || !row.generatedAt) return false;
  const age = now.getTime() - Date.parse(row.generatedAt);
  return Number.isFinite(age) && age >= 0 && age < briefMaxAgeMs(inst, now);
}

export async function readBrief (key) {
  const supabaseUrl = supabaseBase();
  const anonKey = process.env.SUPABASE_ANON_KEY;
  if (!supabaseUrl || !anonKey) return null;

  try {
    const res = await fetch(
      `${supabaseUrl}/rest/v1/${TABLE}?select=*&instrument_key=eq.${encodeURIComponent(key)}&limit=1`,
      { headers: headers(anonKey), signal: AbortSignal.timeout(READ_TIMEOUT_MS) }
    );
    if (!res.ok) return null;
    const rows = await res.json();
    return Array.isArray(rows) && rows.length ? mapRow(rows[0]) : null;
  } catch (err) {
    return null;
  }
}

async function writeBrief (key, clean, meta) {
  const supabaseUrl = supabaseBase();
  const serviceKey = process.env.SUPABASE_SERVICE_KEY;
  if (!supabaseUrl || !serviceKey) {
    if (!warnedNoServiceKey) {
      console.warn("instrument briefs: SUPABASE_SERVICE_KEY is not set; generation is read-only.");
      warnedNoServiceKey = true;
    }
    return null;
  }

  const now = new Date().toISOString();
  const row = {
    instrument_key: key,
    summary: clean.summary,
    why_moving: clean.whyMoving,
    technical_summary: clean.technicalSummary,
    sentiment: clean.sentiment,
    sentiment_reason: clean.sentimentReason,
    trend: clean.trend,
    volatility: clean.volatility,
    support_level: clean.supportLevel,
    resistance_level: clean.resistanceLevel,
    provider: meta.provider || null,
    source_price: Number.isFinite(meta.price) ? meta.price : null,
    source_change_pct: Number.isFinite(meta.changePct) ? meta.changePct : null,
    generated_at: now,
    updated_at: now,
  };

  try {
    const res = await fetch(`${supabaseUrl}/rest/v1/${TABLE}?on_conflict=instrument_key`, {
      method: "POST",
      headers: headers(serviceKey, { Prefer: "resolution=merge-duplicates,return=representation" }),
      body: JSON.stringify(row),
      signal: AbortSignal.timeout(WRITE_TIMEOUT_MS),
    });
    if (!res.ok) {
      const detail = await res.text();
      console.warn(`instrument briefs: write failed ${res.status} ${detail.slice(0, 160)}`);
      return null;
    }
    const rows = await res.json();
    return Array.isArray(rows) && rows.length ? mapRow(rows[0]) : mapRow(row);
  } catch (err) {
    console.warn("instrument briefs: write failed", err && err.message);
    return null;
  }
}

// Generates and stores one brief. Safe to call from a page render via
// waitUntil: it re-checks freshness first, and an in-isolate pending set
// stops a burst of requests from starting duplicate AI calls.
export async function generateBrief ({ key, inst, quote, technicals, headlines, force = false }) {
  if (!key || !inst || !quote || !Number.isFinite(quote.price)) return null;

  if (!force) {
    const existing = await readBrief(key);
    if (isBriefFresh(existing, inst)) return existing;
  }
  if (pending.has(key)) return null;
  pending.add(key);

  try {
    const { data, provider } = await generateInsight({
      name: inst.name,
      fullName: inst.fullName,
      price: quote.price,
      changePct: quote.changePct,
      dayHigh: quote.high,
      dayLow: quote.low,
      recentHeadlines: headlines,
      technicals,
    });
    const clean = validateInsight(data);
    if (!clean) return null;
    return await writeBrief(key, clean, { provider, price: quote.price, changePct: quote.changePct });
  } catch (err) {
    console.warn(`instrument briefs: generation failed for ${key}:`, err && err.message);
    return null;
  } finally {
    pending.delete(key);
  }
}

/* ------------------------------------------------------------------ */
/* Data-derived fallback brief                                        */
/* ------------------------------------------------------------------ */

function fmt (value, decimals) {
  if (!Number.isFinite(value)) return null;
  return Number(value).toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

function statusSentence (inst, now) {
  if (inst.session === "crypto") return "Crypto trades 24/7, so this quote updates continuously.";
  if (inst.session === "indices") {
    return isIndexCashOpen(now)
      ? "The NYSE/Nasdaq cash session is open."
      : "The NYSE/Nasdaq cash session is closed; the last quote is from the most recent session.";
  }
  return getMarketStatus(now).isOpen
    ? "The forex week is open."
    : "The forex week is closed; the last quote is from the most recent session.";
}

function volatilityBand (inst, rangePct) {
  if (!Number.isFinite(rangePct)) return "Medium";
  if (inst.session === "crypto") return rangePct > 4 ? "High" : rangePct > 1.5 ? "Medium" : "Low";
  if (inst.category === "commodities") return rangePct > 1.5 ? "High" : rangePct > 0.6 ? "Medium" : "Low";
  if (inst.session === "indices") return rangePct > 1.2 ? "High" : rangePct > 0.5 ? "Medium" : "Low";
  return rangePct > 0.8 ? "High" : rangePct > 0.35 ? "Medium" : "Low";
}

// A factual brief built only from numbers the server already has. Used until
// the first scheduled AI brief exists (or if AI is unavailable), so the page
// never ships "Generating today's analysis…" to a crawler.
export function deriveBrief ({ inst, quote, technicals, events, now = new Date() }) {
  const decimals = technicals && Number.isFinite(technicals.refPrice)
    ? (technicals.refPrice < 10 ? 4 : 2)
    : 2;
  const price = Number.isFinite(quote.price) ? fmt(quote.price, decimals) : null;
  const change = Number.isFinite(quote.changePct)
    ? `${quote.changePct > 0 ? "+" : ""}${quote.changePct.toFixed(2)}%`
    : null;
  const high = Number.isFinite(quote.high) ? fmt(quote.high, decimals) : null;
  const low = Number.isFinite(quote.low) ? fmt(quote.low, decimals) : null;

  const bits = [];
  if (price) bits.push(`${inst.name} is quoted at ${price}${change ? `, ${change} on the day` : ""}.`);
  if (high && low) bits.push(`The current session range is ${low} to ${high}.`);
  bits.push(statusSentence(inst, now));
  const summary = bits.join(" ");

  const countries = inst.calendarCountries || [];
  let whyMoving;
  if (Array.isArray(events) && events.length) {
    // Prefer genuinely scheduled, higher-impact releases and drop near
    // duplicates (e.g. three variants of the same Durable Goods print), so
    // the sentence names distinct drivers instead of repeating one release.
    const upcoming = events
      .filter((e) => e && e.event && new Date(e.event_date).getTime() >= now.getTime() - 60 * 60 * 1000)
      .filter((e) => Number(e.importance) >= 2);
    const pool = upcoming.length ? upcoming : events.filter((e) => e && e.event);
    const ranked = [...pool].sort((a, b) => (Number(b.importance) || 0) - (Number(a.importance) || 0));
    const seen = [];
    const names = [];
    for (const e of ranked) {
      const norm = String(e.event).toLowerCase().replace(/\(.*?\)/g, "").replace(/\s+/g, " ").trim();
      if (seen.some((s) => norm.startsWith(s) || s.startsWith(norm))) continue;
      seen.push(norm);
      names.push(`${e.event} (${e.currency})`);
      if (names.length === 3) break;
    }
    whyMoving = `The next scheduled macro drivers are ${names.join(", ")}. Rate expectations and headline flow around ${countries.join(" and ")} remain the broader influence.`;
  } else {
    whyMoving = `No high-impact ${countries.join(" or ")} releases are scheduled in the next seven days. Central-bank policy, inflation data and headline flow around ${countries.join(" and ")} remain the main scheduled influences.`;
  }

  const p = (technicals && technicals.pivots) || {};
  const sma50 = technicals && technicals.sma50;
  const sma200 = technicals && technicals.sma200;
  const rsi = technicals && technicals.rsi14;
  let technicalSummary;
  if (Number.isFinite(rsi) || Number.isFinite(sma50) || Number.isFinite(p.p)) {
    const parts = [];
    if (Number.isFinite(sma50)) parts.push(`price is ${quote.price > sma50 ? "above" : "below"} its 50-day average (${fmt(sma50, decimals)})`);
    if (Number.isFinite(sma200)) parts.push(`${quote.price > sma200 ? "above" : "below"} its 200-day average (${fmt(sma200, decimals)})`);
    if (Number.isFinite(rsi)) parts.push(`RSI(14) is ${rsi}${rsi >= 70 ? ", overbought" : rsi <= 30 ? ", oversold" : ", neutral"}`);
    if (Number.isFinite(p.p)) parts.push(`the daily pivot is ${fmt(p.p, decimals)} with support at ${fmt(p.s1, decimals)} and resistance at ${fmt(p.r1, decimals)}`);
    technicalSummary = `${inst.name} ${parts.join("; ")}.`;
  } else {
    technicalSummary = "Daily moving averages and pivot levels are not available for this instrument right now. The live chart above remains the primary reference.";
  }

  const rangePct = Number.isFinite(quote.high) && Number.isFinite(quote.low) && quote.price
    ? ((quote.high - quote.low) / quote.price) * 100
    : null;

  const sentiment = Number.isFinite(quote.changePct)
    ? (quote.changePct > 0.25 ? "Bullish" : quote.changePct < -0.25 ? "Bearish" : "Neutral")
    : "Neutral";
  const trend = Number.isFinite(sma50) && Number.isFinite(sma200)
    ? (quote.price > sma50 && quote.price > sma200 ? "Uptrend" : quote.price < sma50 && quote.price < sma200 ? "Downtrend" : "Sideways")
    : "Sideways";

  return {
    key: inst.key,
    summary,
    whyMoving,
    technicalSummary,
    sentiment,
    sentimentReason: Number.isFinite(quote.changePct)
      ? `The session change of ${change} drives the ${sentiment.toLowerCase()} short-term read.`
      : "No session change is available, so the short-term read is neutral.",
    trend,
    volatility: volatilityBand(inst, rangePct),
    supportLevel: Number.isFinite(p.s1) ? fmt(p.s1, decimals) : null,
    resistanceLevel: Number.isFinite(p.r1) ? fmt(p.r1, decimals) : null,
    provider: "market-data",
    sourcePrice: quote.price,
    sourceChangePct: quote.changePct,
    generatedAt: Number.isFinite(quote.time) && quote.time > 0
      ? new Date(quote.time * 1000).toISOString()
      : now.toISOString(),
    derived: true,
  };
}
