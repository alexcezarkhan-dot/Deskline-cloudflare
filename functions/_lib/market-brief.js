// DeskTerminal market brief — the analysis engine behind DeskAi.
//
// Everything a market answer is allowed to cite is computed here, before the
// model sees the question: trend and structure on D1/H4/H1, ATR regime, the
// levels that actually exist in the data, session ranges, intermarket
// correlations, and the next scheduled high-impact releases. The model's job
// is to interpret this brief, not to remember prices.
//
// Data sources (all already used elsewhere on this site):
//   • Yahoo Finance v8 chart — OHLC candles, no key. H1 comes from 60m bars,
//     H4 is aggregated from them, D1 comes from daily bars.
//   • Yahoo spark — one batched request for DXY, US 10Y, VIX, WTI, copper.
//   • TradingView economic calendar — via econ-calendar.js, the same feed the
//     Calendar page renders. Weekly mode adds last week's prints with actuals
//     and next week's scheduled releases.
//
// Two honesty rules are enforced here rather than in a prompt:
//   1. Nothing is estimated. A value that cannot be computed is null, with a
//      note saying why, and the answer is expected to say so.
//   2. Spot gold and silver are priced from gold-api while their candles are
//      GC=F/SI=F futures. The whole series is shifted onto the live spot price
//      so levels and price agree, and the basis is reported in dataQuality.

import { fetchFormattedEvents } from "./handlers/econ-calendar.js";
import { getWeekWindows } from "./market-clock.js";

const CACHE_TTL_SECONDS = 300;            // candles + intermarket
const EVENTS_TTL_SECONDS = 30 * 60;       // forward calendar slices
const PAST_EVENTS_TTL_SECONDS = 6 * 60 * 60; // last week's prints never change
const FETCH_TIMEOUT_MS = 8000;
const EVENTS_TIMEOUT_MS = 8000;           // all calendar work in one brief, queue included
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64)";
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

// ---------------------------------------------------------------------------
// Symbol resolution
// ---------------------------------------------------------------------------

const SYMBOLS = {
  EURUSD: "EURUSD=X", GBPUSD: "GBPUSD=X", USDJPY: "JPY=X", AUDUSD: "AUDUSD=X",
  USDCAD: "CAD=X", USDCHF: "CHF=X", NZDUSD: "NZDUSD=X", EURGBP: "EURGBP=X",
  EURJPY: "EURJPY=X", GBPJPY: "GBPJPY=X", USDHKD: "HKD=X", USDSGD: "SGD=X",
  USDCNH: "CNH=X", USDINR: "INR=X", USDPKR: "PKR=X",

  XAUUSD: { yahoo: "GC=F", spotProxy: true },
  XAGUSD: { yahoo: "SI=F", spotProxy: true },
  PLATINUM: "PL=F", PALLADIUM: "PA=F",

  BTCUSD: "BTC-USD", ETHUSD: "ETH-USD", SOLUSDT: "SOL-USD", XRPUSDT: "XRP-USD",
  BNBUSDT: "BNB-USD", DOGEUSDT: "DOGE-USD", ADAUSDT: "ADA-USD", LTCUSDT: "LTC-USD",

  SPX: "^GSPC", SPX500: "^GSPC", SP500: "^GSPC", US500: "^GSPC",
  NDX: "^NDX", NAS100: "^NDX", US100: "^NDX",
  US30: "^DJI", DJI: "^DJI",
  DAX: "^GDAXI", GER40: "^GDAXI",
  UK100: "^FTSE", FTSE: "^FTSE",
  JP225: "^N225", NI225: "^N225",

  WTI: "CL=F", USOIL: "CL=F", BRENT: "BZ=F", UKOIL: "BZ=F",
  NATGAS: "NG=F", NG: "NG=F", COPPER: "HG=F", HG: "HG=F",
};

// Spoken/written names used by the instrument pages and the market page.
const NAME_ALIASES = [
  [/\bxau\b/i, "XAUUSD"],
  [/\bxag\b/i, "XAGUSD"],
  [/\bgold\b/i, "XAUUSD"],
  [/\bsilver\b/i, "XAGUSD"],
  [/\bplatinum\b/i, "PLATINUM"],
  [/\bpalladium\b/i, "PALLADIUM"],
  [/\bbitcoin\b/i, "BTCUSD"],
  [/\bethereum\b/i, "ETHUSD"],
  [/\bsolana\b/i, "SOLUSDT"],
  [/\bripple\b/i, "XRPUSDT"],
  [/\bbrent\b/i, "BRENT"],
  [/\bcrude\b|\bwti\b/i, "WTI"],
  [/\bnatural\s*gas\b/i, "NATGAS"],
  [/\bcopper\b/i, "COPPER"],
  [/\bs\s*&\s*p\s*500\b|\bsp500\b|\bspx\b/i, "SPX"],
  [/\bnasdaq\b|\bndx\b/i, "NDX"],
  [/\bdow\b|\bdji\b/i, "US30"],
  [/\bdax\b/i, "DAX"],
  [/\bftse\b|\buk\s*100\b/i, "UK100"],
  [/\bnikkei\b/i, "JP225"],
  // Currency names, used by the instrument pages ("Euro / US Dollar").
  [/\beur\b|\beuro\b/i, "EURUSD"],
  [/\bgbp\b|\bpound\b|\bsterling\b/i, "GBPUSD"],
  [/\bjpy\b|\byen\b/i, "USDJPY"],
  [/\bchf\b|\bfranc\b/i, "USDCHF"],
  [/\bcad\b|\bcanadian\s+dollar\b|\bloonie\b/i, "USDCAD"],
  [/\baud\b|\baustralian\s+dollar\b|\baussie\b/i, "AUDUSD"],
  [/\bnzd\b|\bnew\s+zealand\s+dollar\b|\bkiwi\b/i, "NZDUSD"],
];

function symbolRecord (ticker) {
  const entry = SYMBOLS[ticker];
  if (!entry) return null;
  if (typeof entry === "string") return { ticker, yahoo: entry, spotProxy: false };
  return { ticker, yahoo: entry.yahoo, spotProxy: Boolean(entry.spotProxy) };
}

// Accepts TradingView ids ("OANDA:XAUUSD", "TVC:USOIL"), instrument-page names
// ("Gold (XAUUSD)", "S&P 500", "EUR/USD") and plain tickers. Returns null when
// the instrument genuinely can't be mapped — the caller must not guess.
export function resolveInstrument (symbolOrName) {
  const raw = String(symbolOrName || "").trim();
  if (!raw) return null;

  const upper = raw.toUpperCase();
  const bare = upper.includes(":") ? upper.split(":").pop() : upper;

  // Direct ticker after stripping any "EUR/USD" punctuation.
  const compact = bare.replace(/[^A-Z0-9]/g, "");
  if (SYMBOLS[compact]) {
    const rec = symbolRecord(compact);
    return { ...rec, label: displayLabel(raw), assetClass: classForTicker(rec.ticker) };
  }

  // An FX ticker embedded in a longer name. A plain six-letter regex would
  // take "GOLDXAUUSD".slice(0, 6) === "GOLDXA", so every window is scanned.
  for (let i = 0; i + 6 <= compact.length; i++) {
    const window = compact.slice(i, i + 6);
    if (SYMBOLS[window]) {
      const rec = symbolRecord(window);
      return { ...rec, label: displayLabel(raw), assetClass: classForTicker(rec.ticker) };
    }
  }

  for (const [pattern, ticker] of NAME_ALIASES) {
    if (pattern.test(raw) && SYMBOLS[ticker]) {
      const rec = symbolRecord(ticker);
      return { ...rec, label: displayLabel(raw), assetClass: classForTicker(rec.ticker) };
    }
  }
  return null;
}

function displayLabel (raw) {
  const value = String(raw || "").trim();
  if (!value) return "Unknown";
  const bare = value.includes(":") ? value.split(":").pop() : value;
  return bare.trim();
}

// The resolved ticker is authoritative; the raw name can say anything
// ("US 100", "S&P 500"). Matching off the free-text name classified US100 and
// NATGAS as forex, which then picked FX round-number steps for an index.
function classForTicker (ticker) {
  if (ticker === "XAUUSD" || ticker === "XAGUSD" || ticker === "PLATINUM" || ticker === "PALLADIUM") return "metals";
  if (/^(BTC|ETH|SOL|XRP|BNB|DOGE|ADA|LTC|DOT)/.test(ticker)) return "crypto";
  if (["WTI", "USOIL", "BRENT", "UKOIL", "NATGAS", "NG", "COPPER", "HG"].includes(ticker)) return "energy";
  if (["SPX", "SPX500", "SP500", "US500", "NDX", "NAS100", "US100", "US30", "DJI", "DAX", "GER40", "UK100", "FTSE", "JP225", "NI225"].includes(ticker)) return "indices";
  return "forex";
}

function currenciesFor (inst) {
  const ticker = inst.ticker;
  if (/^[A-Z]{6}$/.test(ticker)) {
    const first = ticker.slice(0, 3);
    const second = ticker.slice(3);
    return first === "USD" ? ["USD", second] : [first, "USD"];
  }
  return ["USD"];
}

// ---------------------------------------------------------------------------
// Candle access
// ---------------------------------------------------------------------------

function edgeCache () {
  return typeof caches !== "undefined" ? caches.default : null;
}

function cacheKey (path) {
  return new Request(`https://deskterminal.internal/brief/v1/${path}`);
}

async function cachedJson (key, ttlSeconds, loader) {
  const edge = edgeCache();
  if (edge) {
    try {
      const hit = await edge.match(key);
      if (hit) return await hit.json();
    } catch (e) { /* cache read is an optimisation */ }
  }
  const value = await loader();
  if (edge && value !== null && value !== undefined) {
    try {
      await edge.put(key, new Response(JSON.stringify(value), {
        headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${ttlSeconds}` },
      }));
    } catch (e) { /* a full cache must never break the brief */ }
  }
  return value;
}

async function getJson (url, timeoutMs = FETCH_TIMEOUT_MS) {
  const res = await fetch(url, {
    headers: { "User-Agent": USER_AGENT },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`upstream ${res.status}`);
  return res.json();
}

// Returns [{t,o,h,l,c}] oldest → newest. Cached as compact arrays because the
// raw Yahoo payload for three months of hourly bars is several hundred kB.
async function fetchCandles (yahoo, interval, range) {
  const key = cacheKey(`candles/${encodeURIComponent(yahoo)}/${interval}/${range}`);
  const rows = await cachedJson(key, CACHE_TTL_SECONDS, async () => {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahoo)}?range=${range}&interval=${interval}&includePrePost=false`;
    const data = await getJson(url);
    const result = data?.chart?.result?.[0];
    if (!result) throw new Error("chart: empty result");
    const ts = result.timestamp || [];
    const q = result.indicators?.quote?.[0] || {};
    const out = [];
    for (let i = 0; i < ts.length; i++) {
      const o = q.open?.[i], h = q.high?.[i], l = q.low?.[i], c = q.close?.[i];
      if (![o, h, l, c].every(Number.isFinite)) continue;
      out.push([ts[i] * 1000, o, h, l, c]);
    }
    return out;
  });
  return (rows || []).map(([t, o, h, l, c]) => ({ t, o, h, l, c }));
}

function shiftCandles (candles, offset) {
  if (!offset) return candles;
  return candles.map((k) => ({ t: k.t, o: k.o + offset, h: k.h + offset, l: k.l + offset, c: k.c + offset }));
}

// ---------------------------------------------------------------------------
// Indicators (pure, exported for tests)
// ---------------------------------------------------------------------------

export function ema (values, period) {
  const out = new Array(values.length).fill(null);
  if (!Array.isArray(values) || values.length < period || period <= 0) return out;
  const k = 2 / (period + 1);
  let sum = 0;
  for (let i = 0; i < period; i++) sum += values[i];
  let prev = sum / period;
  out[period - 1] = prev;
  for (let i = period; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

export function rsi (closes, period = 14) {
  const out = new Array(closes.length).fill(null);
  if (!Array.isArray(closes) || closes.length <= period) return out;
  let gain = 0, loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gain += d; else loss -= d;
  }
  let avgGain = gain / period;
  let avgLoss = loss / period;
  out[period] = avgLoss === 0 ? (avgGain === 0 ? 50 : 100) : 100 - 100 / (1 + avgGain / avgLoss);
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    const g = d > 0 ? d : 0;
    const l = d < 0 ? -d : 0;
    avgGain = (avgGain * (period - 1) + g) / period;
    avgLoss = (avgLoss * (period - 1) + l) / period;
    out[i] = avgLoss === 0 ? (avgGain === 0 ? 50 : 100) : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

export function atr (candles, period = 14) {
  const out = new Array(candles.length).fill(null);
  if (candles.length <= period) return out;
  const tr = new Array(candles.length).fill(null);
  for (let i = 1; i < candles.length; i++) {
    const prevClose = candles[i - 1].c;
    tr[i] = Math.max(candles[i].h - candles[i].l, Math.abs(candles[i].h - prevClose), Math.abs(candles[i].l - prevClose));
  }
  let sum = 0;
  for (let i = 1; i <= period; i++) sum += tr[i];
  let prev = sum / period;
  out[period] = prev;
  for (let i = period + 1; i < candles.length; i++) {
    prev = (prev * (period - 1) + tr[i]) / period;
    out[i] = prev;
  }
  return out;
}

export function lastFinite (series) {
  if (!Array.isArray(series)) return null;
  for (let i = series.length - 1; i >= 0; i--) {
    if (Number.isFinite(series[i])) return series[i];
  }
  return null;
}

function finiteSeries (series) {
  return (series || []).filter(Number.isFinite);
}

export function median (values) {
  const sorted = finiteSeries(values).slice().sort((a, b) => a - b);
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function percentileRank (values, value) {
  const finite = finiteSeries(values);
  if (!finite.length || !Number.isFinite(value)) return null;
  let atOrBelow = 0;
  for (const v of finite) if (v <= value) atOrBelow++;
  return atOrBelow / finite.length;
}

// Fractal swings: a bar whose high (low) exceeds the k bars on each side.
export function swings (candles, k = 2) {
  const out = [];
  for (let i = k; i < candles.length - k; i++) {
    let isHigh = true, isLow = true;
    for (let j = 1; j <= k; j++) {
      if (candles[i].h <= candles[i - j].h || candles[i].h <= candles[i + j].h) isHigh = false;
      if (candles[i].l >= candles[i - j].l || candles[i].l >= candles[i + j].l) isLow = false;
    }
    if (isHigh) out.push({ t: candles[i].t, price: candles[i].h, type: "high" });
    if (isLow) out.push({ t: candles[i].t, price: candles[i].l, type: "low" });
  }
  return out;
}

export function classifyStructure (swingList, lastClose) {
  const highs = swingList.filter((s) => s.type === "high");
  const lows = swingList.filter((s) => s.type === "low");
  if (highs.length < 2 || lows.length < 2) {
    return { label: null, bos: null, lastSwingHigh: highs.at(-1) || null, lastSwingLow: lows.at(-1) || null };
  }
  const hh = highs.at(-1).price > highs.at(-2).price;
  const hl = lows.at(-1).price > lows.at(-2).price;

  let label;
  if (hh && hl) label = "bullish (higher highs, higher lows)";
  else if (!hh && !hl) label = "bearish (lower highs, lower lows)";
  else label = "mixed (no clean higher/lower sequence)";

  const lastHigh = highs.at(-1);
  const lastLow = lows.at(-1);
  let bos = null;
  if (Number.isFinite(lastClose)) {
    if (lastClose > lastHigh.price) bos = { direction: "up", level: lastHigh.price, since: lastHigh.t };
    else if (lastClose < lastLow.price) bos = { direction: "down", level: lastLow.price, since: lastLow.t };
  }
  return { label, bos, lastSwingHigh: lastHigh, lastSwingLow: lastLow };
}

export function aggregateCandles (candles, factor) {
  const out = [];
  let bucket = null;
  for (const c of candles) {
    const index = Math.floor(c.t / (HOUR_MS * factor));
    if (!bucket || bucket.index !== index) {
      if (bucket) out.push(bucket.candle);
      bucket = { index, candle: { t: index * HOUR_MS * factor, o: c.o, h: c.h, l: c.l, c: c.c } };
    } else {
      bucket.candle.h = Math.max(bucket.candle.h, c.h);
      bucket.candle.l = Math.min(bucket.candle.l, c.l);
      bucket.candle.c = c.c;
    }
  }
  if (bucket) out.push(bucket.candle);
  return out;
}

// Asia 23:00–07:00, London 07:00–16:00, New York 12:00–21:00 UTC. London and
// New York overlap by design — the site's session bar does the same.
const SESSIONS = [
  { key: "asia", label: "Asia", startHour: 23, endHour: 7 },
  { key: "london", label: "London", startHour: 7, endHour: 16 },
  { key: "newYork", label: "New York", startHour: 12, endHour: 21 },
];

function completedWindows (nowMs, startHour, endHour, maxBack = 3) {
  const endOffset = ((endHour - startHour) % 24 + 24) % 24;
  const windows = [];
  for (let back = 0; back <= maxBack; back++) {
    const base = new Date(nowMs);
    const midnight = Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate() - back);
    let start = midnight + startHour * HOUR_MS;
    if (endHour <= startHour) start -= DAY_MS;
    const end = start + endOffset * HOUR_MS;
    if (end <= nowMs) windows.push({ start, end });
  }
  return windows;
}

export function sessionRanges (h1, now = new Date()) {
  const result = {};
  for (const session of SESSIONS) {
    // On a weekend the most recent Asia window (Friday night) never opened, so
    // fall back to the last completed window that actually has bars in it.
    let chosen = null;
    let chosenBars = null;
    for (const window of completedWindows(now.getTime(), session.startHour, session.endHour)) {
      const bars = h1.filter((c) => c.t >= window.start && c.t < window.end);
      if (bars.length >= 2) { chosen = window; chosenBars = bars; break; }
    }
    if (!chosen) { result[session.key] = null; continue; }
    let high = -Infinity, low = Infinity;
    for (const b of chosenBars) { high = Math.max(high, b.h); low = Math.min(low, b.l); }
    result[session.key] = {
      label: session.label,
      start: new Date(chosen.start).toISOString(),
      end: new Date(chosen.end).toISOString(),
      high,
      low,
      range: high - low,
    };
  }
  return result;
}

export function roundLevels (price, assetClass) {
  if (!Number.isFinite(price)) return { step: null, above: [], below: [] };
  let step;
  if (assetClass === "metals") step = price >= 500 ? 50 : 0.5;
  else if (assetClass === "indices") step = 100;
  else if (assetClass === "energy") step = 1;
  else if (assetClass === "crypto") step = price >= 10000 ? 1000 : price >= 1000 ? 100 : price >= 100 ? 10 : 1;
  else step = price >= 20 ? 0.5 : price >= 5 ? 0.1 : 0.005;

  return {
    step,
    above: [Math.floor(price / step) * step + step, Math.floor(price / step) * step + 2 * step],
    below: [Math.floor(price / step) * step, Math.floor(price / step) * step - step],
  };
}

export function correlate (seriesA, seriesB) {
  const n = Math.min(seriesA.length, seriesB.length);
  if (n < 10) return null;
  const a = seriesA.slice(seriesA.length - n);
  const b = seriesB.slice(seriesB.length - n);
  let ma = 0, mb = 0;
  for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
  ma /= n; mb /= n;
  let cov = 0, va = 0, vb = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i] - ma, db = b[i] - mb;
    cov += da * db; va += da * da; vb += db * db;
  }
  if (va === 0 || vb === 0) return null;
  return cov / Math.sqrt(va * vb);
}

// ---------------------------------------------------------------------------
// Levels
// ---------------------------------------------------------------------------

function dayKey (t) { return new Date(t).toISOString().slice(0, 10); }
function monthKey (t) { return new Date(t).toISOString().slice(0, 7); }

function highLowOf (bars) {
  if (!bars.length) return null;
  let high = -Infinity, low = Infinity;
  for (const b of bars) { high = Math.max(high, b.h); low = Math.min(low, b.l); }
  return { high, low };
}

function priorPeriods (daily, now) {
  const today = dayKey(now.getTime());
  const complete = daily.filter((c) => dayKey(c.t) < today);
  if (!complete.length) return { prevDay: null, prevWeek: null, prevMonth: null };

  const prevDay = highLowOf([complete[complete.length - 1]]);
  // Same window the weekly review uses: on a weekend that is the week that
  // just ended, not the week before an unfinished one.
  const { lastStart, lastEnd } = getWeekWindows(now);
  const prevWeek = highLowOf(complete.filter((c) => c.t >= lastStart.getTime() && c.t < lastEnd.getTime()));

  const currentMonth = monthKey(now.getTime());
  const previousMonthDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  const previousMonth = monthKey(previousMonthDate.getTime());
  const prevMonth = highLowOf(complete.filter((c) => monthKey(c.t) === previousMonth));

  return { prevDay, prevWeek, prevMonth };
}

function buildLevels ({ daily, h1, lastClose, assetClass, now }) {
  const periods = priorPeriods(daily, now);
  const candidates = [];
  const push = (price, label) => { if (Number.isFinite(price)) candidates.push({ price, label }); };

  if (periods.prevDay) {
    push(periods.prevDay.high, "previous day high");
    push(periods.prevDay.low, "previous day low");
  }
  if (periods.prevWeek) {
    push(periods.prevWeek.high, "previous week high");
    push(periods.prevWeek.low, "previous week low");
  }
  if (periods.prevMonth) {
    push(periods.prevMonth.high, "previous month high");
    push(periods.prevMonth.low, "previous month low");
  }

  const h1Swings = swings(h1, 2).slice(-8);
  for (const s of h1Swings) push(s.price, `H1 swing ${s.type}`);

  const rounds = roundLevels(lastClose, assetClass);
  for (const price of rounds.above) push(price, "round number");
  for (const price of rounds.below) push(price, "round number");

  const atrD1 = lastFinite(atr(daily, 14));
  const tolerance = Number.isFinite(atrD1) ? atrD1 * 0.2 : Math.abs(lastClose) * 0.001;

  const above = [];
  const below = [];
  for (const c of candidates) {
    if (!Number.isFinite(c.price) || c.price <= 0) continue;
    if (c.price > lastClose) above.push(c);
    else if (c.price < lastClose) below.push(c);
  }
  above.sort((a, b) => a.price - b.price);
  below.sort((a, b) => b.price - a.price);

  const dedupe = (list) => {
    const kept = [];
    for (const c of list) {
      if (kept.some((k) => Math.abs(k.price - c.price) <= tolerance)) continue;
      kept.push({ price: c.price, label: c.label });
      if (kept.length === 5) break;
    }
    return kept;
  };

  return {
    supports: dedupe(below),
    resistances: dedupe(above),
    prevDay: periods.prevDay,
    prevWeek: periods.prevWeek,
    prevMonth: periods.prevMonth,
    roundStep: rounds.step,
  };
}

// ---------------------------------------------------------------------------
// Weekly review
// ---------------------------------------------------------------------------

// The week the site means by "last week": on a weekend, the trading week that
// just ended; on a weekday, the last completed Monday-to-Friday week. Built
// from the same daily candles as every other level, so a recap can never quote
// a move the chart does not show.
export function weeklyReview (daily, now = new Date()) {
  const { lastStart, lastEnd, lastLabel } = getWeekWindows(now);
  const from = lastStart.getTime();
  const to = lastEnd.getTime();
  const bars = daily.filter((c) => c.t >= from && c.t < to);
  if (bars.length < 2) return null;

  const open = bars[0].o;
  const close = bars[bars.length - 1].c;
  let high = -Infinity, low = Infinity;
  for (const b of bars) { high = Math.max(high, b.h); low = Math.min(low, b.l); }
  if (!Number.isFinite(open) || !Number.isFinite(close)) return null;

  const days = [];
  for (let i = 0; i < bars.length; i++) {
    const base = i === 0 ? open : bars[i - 1].c;
    days.push({
      date: dayKey(bars[i].t),
      close: bars[i].c,
      changePct: base ? ((bars[i].c - base) / base) * 100 : null,
    });
  }
  const scored = days.filter((d) => Number.isFinite(d.changePct));
  const best = scored.reduce((a, b) => (!a || b.changePct > a.changePct ? b : a), null);
  const worst = scored.reduce((a, b) => (!a || b.changePct < a.changePct ? b : a), null);

  return {
    label: lastLabel,
    start: lastStart.toISOString().slice(0, 10),
    end: dayKey(bars[bars.length - 1].t),
    sessions: bars.length,
    open,
    close,
    high,
    low,
    changePct: open ? ((close - open) / open) * 100 : null,
    rangePct: open ? ((high - low) / open) * 100 : null,
    upDays: scored.filter((d) => d.changePct > 0).length,
    downDays: scored.filter((d) => d.changePct < 0).length,
    bestDay: best ? { date: best.date, changePct: best.changePct } : null,
    worstDay: worst ? { date: worst.date, changePct: worst.changePct } : null,
    days,
  };
}

// ---------------------------------------------------------------------------
// Timeframe summary
// ---------------------------------------------------------------------------

export function timeframeStats (candles) {
  const closes = candles.map((c) => c.c);
  const last = closes.length ? closes[closes.length - 1] : null;
  const e20 = lastFinite(ema(closes, 20));
  const e50 = lastFinite(ema(closes, 50));
  const e200 = lastFinite(ema(closes, 200));
  const atrSeries = finiteSeries(atr(candles, 14));
  const atrValue = atrSeries.length ? atrSeries[atrSeries.length - 1] : null;

  const conditions = [];
  if (Number.isFinite(last) && Number.isFinite(e20)) conditions.push(last > e20);
  if (Number.isFinite(last) && Number.isFinite(e50)) conditions.push(last > e50);
  if (Number.isFinite(e20) && Number.isFinite(e50)) conditions.push(e20 > e50);
  if (Number.isFinite(last) && Number.isFinite(e200)) conditions.push(last > e200);
  const bulls = conditions.filter(Boolean).length;

  // A dead-flat series fails every "above" test and would otherwise read as a
  // downtrend. Ignore moves under 5bp of price over the last 20 bars.
  const recent = candles.slice(-20);
  const span = recent.length >= 2
    ? Math.max(...recent.map((c) => c.h)) - Math.min(...recent.map((c) => c.l))
    : null;
  const flat = Number.isFinite(last) && last > 0 && Number.isFinite(span) && span / last < 0.0005;

  let trend = null;
  if (conditions.length >= 2 && !flat) {
    if (bulls >= conditions.length - 1 && bulls >= 3) trend = "uptrend";
    else if (bulls <= 1) trend = "downtrend";
    else trend = "mixed";
  }

  return {
    count: candles.length,
    last,
    ema20: e20,
    ema50: e50,
    ema200: e200,
    rsi: lastFinite(rsi(closes, 14)),
    atr: atrValue,
    atrPercentile: atrValue === null ? null : percentileRank(atrSeries.slice(-100), atrValue),
    trend,
  };
}

function atrRegimeLabel (percentile) {
  if (percentile === null) return null;
  if (percentile >= 0.7) return "high";
  if (percentile <= 0.3) return "low";
  return "normal";
}

export function mechanicalLean ({ d1, h4, h1, structureD1, structureH4, price }) {
  let score = 0;
  const reasons = [];
  const atPrice = (v) => v.toFixed(priceDecimals(price));

  if (d1.trend === "uptrend") { score += 1; reasons.push("D1 above its EMA stack"); }
  if (d1.trend === "downtrend") { score -= 1; reasons.push("D1 below its EMA stack"); }
  if (structureD1.label?.startsWith("bullish")) { score += 1; reasons.push("D1 higher highs and higher lows"); }
  if (structureD1.label?.startsWith("bearish")) { score -= 1; reasons.push("D1 lower highs and lower lows"); }
  if (structureD1.bos?.direction === "up") { score += 1; reasons.push(`D1 broke structure above ${atPrice(structureD1.bos.level)}`); }
  if (structureD1.bos?.direction === "down") { score -= 1; reasons.push(`D1 broke structure below ${atPrice(structureD1.bos.level)}`); }
  if (h4.trend === "uptrend") { score += 1; reasons.push("H4 trend up"); }
  if (h4.trend === "downtrend") { score -= 1; reasons.push("H4 trend down"); }
  if (structureH4.label?.startsWith("bullish")) { score += 1; reasons.push("H4 structure bullish"); }
  if (structureH4.label?.startsWith("bearish")) { score -= 1; reasons.push("H4 structure bearish"); }
  if (h1.trend === "uptrend") { score += 1; reasons.push("H1 trend up"); }
  if (h1.trend === "downtrend") { score -= 1; reasons.push("H1 trend down"); }
  if (h1.rsi !== null) {
    if (h1.rsi >= 70) { score -= 1; reasons.push(`H1 RSI ${h1.rsi.toFixed(0)} (overbought)`); }
    if (h1.rsi <= 30) { score += 1; reasons.push(`H1 RSI ${h1.rsi.toFixed(0)} (oversold)`); }
  }

  let label = "neutral";
  if (score >= 3) label = "bullish lean";
  else if (score <= -3) label = "bearish lean";

  return { label, score, reasons: reasons.slice(0, 6) };
}

// ---------------------------------------------------------------------------
// Intermarket
// ---------------------------------------------------------------------------

const DRIVERS = [
  { key: "dxy", label: "US dollar index", yahoo: "DX-Y.NYB" },
  { key: "us10y", label: "US 10-year yield", yahoo: "^TNX" },
  { key: "vix", label: "VIX", yahoo: "^VIX" },
  { key: "oil", label: "WTI crude", yahoo: "CL=F" },
  { key: "copper", label: "Copper", yahoo: "HG=F" },
];

async function fetchDriverSeries () {
  const symbols = DRIVERS.map((d) => d.yahoo);
  const key = cacheKey(`spark/${symbols.join(",")}`);
  const raw = await cachedJson(key, CACHE_TTL_SECONDS, async () => {
    const url = `https://query1.finance.yahoo.com/v7/finance/spark?symbols=${encodeURIComponent(symbols.join(","))}&range=3mo&interval=1d`;
    const data = await getJson(url);
    const rows = data?.spark?.result || [];
    const out = {};
    for (const row of rows) {
      const body = row?.response?.[0] || row;
      const ts = body?.timestamp || [];
      // Spark has shipped both shapes over time; accept either.
      const closes = body?.indicators?.quote?.[0]?.close || body?.close || [];
      const pairs = [];
      for (let i = 0; i < ts.length; i++) {
        if (Number.isFinite(ts[i]) && Number.isFinite(closes[i])) pairs.push([ts[i] * 1000, closes[i]]);
      }
      if (pairs.length) out[row.symbol || body?.meta?.symbol] = pairs;
    }
    return out;
  });
  return raw || {};
}

function dailyReturns (daily) {
  const byDay = new Map();
  for (const bar of daily) byDay.set(dayKey(bar.t), bar.c);
  const days = [...byDay.keys()].sort();
  const returns = [];
  for (let i = 1; i < days.length; i++) {
    const prev = byDay.get(days[i - 1]);
    const cur = byDay.get(days[i]);
    if (prev && cur) returns.push([days[i], (cur - prev) / prev]);
  }
  return returns;
}

function buildIntermarket (daily, driverSeries, now) {
  const own = dailyReturns(daily);
  if (!own.length) return null;
  const { lastStart, lastEnd } = getWeekWindows(now);
  const weekFrom = lastStart.getTime();
  const weekTo = lastEnd.getTime();
  const alphas = [];
  for (const driver of DRIVERS) {
    const series = driverSeries[driver.yahoo];
    if (!Array.isArray(series) || !series.length) continue;
    const closes = series.map(([, c]) => c);
    const last = closes[closes.length - 1];
    const prev = closes[closes.length - 2];
    const fiveBack = closes[closes.length - 6];

    // Weekly move is close-to-close: the last close before the window is the
    // base, so Monday's gap is part of the week rather than silently dropped.
    const inWeek = series.filter(([t]) => t >= weekFrom && t < weekTo);
    const before = series.filter(([t]) => t < weekFrom).pop();
    const weekBase = before ? before[1] : inWeek.length >= 2 ? inWeek[0][1] : null;
    const weekLast = inWeek.length ? inWeek[inWeek.length - 1][1] : null;

    const byDay = new Map();
    for (const [t, c] of series) byDay.set(dayKey(t), c);
    const driverReturns = [];
    const days = [...byDay.keys()].sort();
    for (let i = 1; i < days.length; i++) {
      const a = byDay.get(days[i - 1]);
      const b = byDay.get(days[i]);
      if (a && b) driverReturns.push([days[i], (b - a) / a]);
    }

    const ownByDay = new Map(own);
    const alignedA = [];
    const alignedB = [];
    for (const [day, value] of driverReturns) {
      if (ownByDay.has(day)) { alignedA.push(ownByDay.get(day)); alignedB.push(value); }
    }
    const corr = correlate(alignedA.slice(-60), alignedB.slice(-60));

    alphas.push({
      key: driver.key,
      label: driver.label,
      change1d: Number.isFinite(prev) ? ((last - prev) / prev) * 100 : null,
      change5d: Number.isFinite(fiveBack) ? ((last - fiveBack) / fiveBack) * 100 : null,
      changeWeek: Number.isFinite(weekBase) && weekBase && Number.isFinite(weekLast)
        ? ((weekLast - weekBase) / weekBase) * 100
        : null,
      corr: corr === null ? null : Math.round(corr * 100) / 100,
      sample: alignedA.length,
    });
  }
  return alphas.length ? alphas : null;
}

// ---------------------------------------------------------------------------
// Scheduled events
// ---------------------------------------------------------------------------

function withinRange (events, fromMs, toMs) {
  return events.filter((e) => {
    const t = Date.parse(e.date);
    return Number.isFinite(t) && t >= fromMs && t < toMs;
  });
}

// econ-calendar.js fetches a day per request and silently drops the days that
// fail, so a window can come back with a weekday missing entirely. Every
// trading day in the range carries at least one release, so an empty weekday
// is treated as a failed slice and the window is fetched once more.
export function missingCalendarDays (events, fromISO, toISO) {
  const from = Date.parse(fromISO);
  const to = Date.parse(toISO);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return [];
  const covered = new Set(events.map((e) => String(e.date).slice(0, 10)));
  const missing = [];
  const day = new Date(from);
  const cursor = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate());
  for (let t = cursor; t < to; t += DAY_MS) {
    const d = new Date(t);
    if (d.getUTCDay() === 0 || d.getUTCDay() === 6) continue;
    const key = d.toISOString().slice(0, 10);
    if (!covered.has(key)) missing.push(key);
  }
  return missing;
}

function eventKey (e) { return `${e.date}|${e.currency}|${e.event}`; }

function mergeEvents (a, b) {
  const seen = new Set();
  const out = [];
  for (const e of [...a, ...b]) {
    const key = eventKey(e);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(e);
  }
  return out.sort((x, y) => new Date(x.date) - new Date(y.date));
}

// Round-robin across the pair's currencies so a busy USD calendar can't push
// the other side's central-bank decision off the end of a flat slice, then
// fill any remainder with USD events (the global driver).
function pickEvents (list, currencies, max) {
  const buckets = currencies.map((code) => list.filter((e) => e.currency === code));
  const picked = [];
  while (picked.length < max) {
    let added = false;
    for (const bucket of buckets) {
      if (picked.length >= max) break;
      const next = bucket.shift();
      if (next) { picked.push(next); added = true; }
    }
    if (!added) break;
  }
  for (const event of list) {
    if (picked.length >= max) break;
    if (event.currency === "USD" && !currencies.includes("USD")) picked.push(event);
  }
  return picked.sort((a, b) => new Date(a.date) - new Date(b.date));
}

// One calendar call at a time. econ-calendar.js drops a failed day silently
// (it fetches a day per request), so three concurrent windows made TradingView
// throttle the burst and returned different event sets on consecutive runs.
// The queue keeps peak connections at the same level the Calendar page uses.
let calendarQueue = Promise.resolve();
function calendarCall (fn) {
  const run = calendarQueue.then(fn, fn);
  calendarQueue = run.then(() => {}, () => {});
  return run;
}

// The cached slice is the whole high-impact window, not a per-pair filter —
// otherwise whichever instrument asked first would decide what every other
// instrument sees for the next half hour.
async function fetchEventSlice (fromISO, toISO, ttlSeconds = EVENTS_TTL_SECONDS) {
  const key = cacheKey(`events/${fromISO.slice(0, 10)}/${toISO.slice(0, 10)}`);
  // The budget starts when the slice is asked for, so time spent queued behind
  // another calendar window is charged to this brief rather than added to it.
  const deadline = Date.now() + EVENTS_TIMEOUT_MS;
  const loadWindow = () => calendarCall(() => {
    const remaining = deadline - Date.now();
    if (remaining < 300) throw new Error("calendar budget exhausted");
    const timer = { id: null };
    return Promise.race([
      fetchFormattedEvents(fromISO, toISO),
      new Promise((_, reject) => { timer.id = setTimeout(() => reject(new Error("calendar timeout")), remaining); }),
    ]).finally(() => { if (timer.id) clearTimeout(timer.id); });
  });

  const all = await cachedJson(key, ttlSeconds, async () => {
    let events = await loadWindow();
    if (missingCalendarDays(events, fromISO, toISO).length) {
      try {
        events = mergeEvents(events, await loadWindow());
      } catch (e) {
        // The first fetch still stands; a retry must never cost what we have.
      }
    }

    return events
      .filter((e) => e.importance === 3)
      .map((e) => ({
        date: e.date,
        country: e.country,
        currency: e.currency,
        event: e.event,
        actual: e.actual ?? null,
        forecast: e.forecast,
        previous: e.previous,
      }))
      .sort((a, b) => new Date(a.date) - new Date(b.date));
  });
  return all || [];
}

async function fetchEventRisk (inst, now) {
  const from = now.getTime();
  const to = from + 2 * DAY_MS;
  const list = await fetchEventSlice(now.toISOString(), new Date(to).toISOString());
  return pickEvents(withinRange(list, from, to), currenciesFor(inst), 12);
}

// "Last week" and "next week" come from the same feed as the Calendar page,
// with actuals where the release has already printed.
async function fetchWeeklyEvents (inst, now) {
  const { lastStart, lastEnd, nextStart, nextEnd } = getWeekWindows(now);
  const currencies = currenciesFor(inst);
  const [past, next] = await Promise.all([
    fetchEventSlice(lastStart.toISOString(), lastEnd.toISOString(), PAST_EVENTS_TTL_SECONDS),
    fetchEventSlice(nextStart.toISOString(), nextEnd.toISOString()),
  ]);
  return {
    lastWeekEvents: pickEvents(withinRange(past, lastStart.getTime(), lastEnd.getTime()), currencies, 10),
    nextWeekEvents: pickEvents(withinRange(next, nextStart.getTime(), nextEnd.getTime()), currencies, 12),
  };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export async function buildMarketBrief ({ symbol, price, now = new Date(), includeIntermarket = true, includeEvents = true, includeWeekly = false } = {}) {
  const inst = resolveInstrument(symbol);
  if (!inst) return { ok: false, error: `No chart data mapping for "${symbol || ""}"`, instrument: null };

  const notes = [];
  let h1 = null;
  let daily = null;

  // Everything the brief needs is fetched at once — four sequential 8s
  // timeouts would blow the Pages Function budget on a bad day.
  const settle = (promise) => promise.then((v) => ({ v }), (err) => ({ err }));
  const sparkTask = includeIntermarket ? settle(fetchDriverSeries()) : null;
  const eventTask = includeEvents ? settle(fetchEventRisk(inst, now)) : null;
  const weeklyTask = includeWeekly ? settle(fetchWeeklyEvents(inst, now)) : null;

  const [h1Task, dailyTask] = await Promise.all([
    settle(fetchCandles(inst.yahoo, "60m", "3mo")),
    settle(fetchCandles(inst.yahoo, "1d", "1y")),
  ]);
  if (h1Task.v) h1 = h1Task.v; else notes.push("H1 candles unavailable (feed error)");
  if (dailyTask.v) daily = dailyTask.v; else notes.push("D1 candles unavailable (feed error)");

  if ((!h1 || h1.length < 50) && (!daily || daily.length < 50)) {
    return {
      ok: false,
      error: "Not enough price history to build a brief",
      instrument: { label: inst.label, yahoo: inst.yahoo, assetClass: inst.assetClass },
      notes,
    };
  }

  // Spot metals are quoted from gold-api while the candles are futures. Shift
  // the whole series onto the live quote so a level and the price agree.
  let basis = 0;
  let quote = Number.isFinite(price) ? price : null;
  const referenceClose = daily?.length
    ? daily[daily.length - 1].c
    : h1?.length ? h1[h1.length - 1].c : null;

  if (inst.spotProxy && quote !== null && Number.isFinite(referenceClose)) {
    const candidate = quote - referenceClose;
    if (Math.abs(candidate) <= Math.abs(quote) * 0.05) {
      basis = candidate;
      h1 = shiftCandles(h1 || [], basis);
      daily = shiftCandles(daily || [], basis);
      notes.push(`Levels shifted onto the live spot price (futures basis ${basis >= 0 ? "+" : ""}${basis.toFixed(2)}).`);
    } else {
      // Keep price and candles on the same contract rather than comparing a
      // spot quote against futures structure.
      quote = referenceClose;
      notes.push("Spot/futures basis above 5% — price and levels left on the futures contract.");
    }
  } else if (inst.spotProxy && quote === null) {
    notes.push("No live spot price supplied — price and levels stay on the futures contract.");
  }

  const cleanH1 = h1 || [];
  const cleanDaily = daily || [];
  const h4 = aggregateCandles(cleanH1, 4);

  const d1Stats = timeframeStats(cleanDaily);
  const h4Stats = timeframeStats(h4);
  const h1Stats = timeframeStats(cleanH1);

  const lastClose = Number.isFinite(quote)
    ? quote
    : (cleanH1.length ? cleanH1[cleanH1.length - 1].c : d1Stats.last);

  const structureD1 = classifyStructure(swings(cleanDaily, 2), lastClose);
  const structureH4 = classifyStructure(swings(h4, 2), lastClose);

  const levels = buildLevels({ daily: cleanDaily, h1: cleanH1, lastClose, assetClass: inst.assetClass, now });
  const sessions = sessionRanges(cleanH1, now);

  let intermarket = null;
  if (includeIntermarket && cleanDaily.length > 20) {
    const { v, err } = await sparkTask;
    if (err) {
      notes.push("Intermarket unavailable (feed error)");
    } else {
      intermarket = buildIntermarket(cleanDaily, v, now);
      if (!intermarket) notes.push("Intermarket series returned no usable closes.");
    }
  }

  let eventRisk = null;
  if (includeEvents) {
    const { v, err } = await eventTask;
    if (err) notes.push("Calendar unavailable (feed error)");
    else if (v?.length) eventRisk = v;
  }

  let weekly = null;
  if (includeWeekly) {
    const { v, err } = await weeklyTask;
    const review = weeklyReview(cleanDaily, now);
    if (!review) notes.push("Not enough daily candles in the week window for a weekly review.");
    if (err) notes.push("Weekly calendar unavailable (feed error)");
    const { nextStart, nextEnd } = getWeekWindows(now);
    weekly = {
      review,
      lastWeekEvents: err ? [] : (v?.lastWeekEvents || []),
      nextWeekEvents: err ? [] : (v?.nextWeekEvents || []),
      nextWindow: {
        start: nextStart.toISOString().slice(0, 10),
        end: new Date(nextEnd.getTime() - 1).toISOString().slice(0, 10),
      },
    };
  }

  if (d1Stats.count < 200) notes.push("Not enough daily history for EMA200, so its trend read is unavailable.");

  return {
    ok: true,
    version: 1,
    instrument: { label: inst.label, yahoo: inst.yahoo, assetClass: inst.assetClass, ticker: inst.ticker },
    asOf: now.toISOString(),
    price: lastClose,
    dataQuality: {
      h1Bars: cleanH1.length,
      h4Bars: h4.length,
      d1Bars: cleanDaily.length,
      basis: inst.spotProxy ? Math.round(basis * 100) / 100 : 0,
      spotProxy: Boolean(inst.spotProxy),
      notes,
    },
    timeframes: {
      d1: { ...d1Stats, atrRegime: atrRegimeLabel(d1Stats.atrPercentile) },
      h4: { ...h4Stats, atrRegime: atrRegimeLabel(h4Stats.atrPercentile) },
      h1: { ...h1Stats, atrRegime: atrRegimeLabel(h1Stats.atrPercentile) },
    },
    structure: {
      d1: { label: structureD1.label, bos: structureD1.bos },
      h4: { label: structureH4.label, bos: structureH4.bos },
    },
    levels,
    sessions,
    intermarket,
    eventRisk,
    weekly,
    lean: mechanicalLean({ d1: d1Stats, h4: h4Stats, h1: h1Stats, structureD1, structureH4, price: lastClose }),
  };
}

// Cached wrapper for callers that only have a symbol. Cache key includes the
// price bucket so a spot-shifted brief never serves a stale spot level.
export async function getMarketBrief (symbol, options = {}) {
  return buildMarketBrief({ symbol, ...options });
}

// ---------------------------------------------------------------------------
// Prompt serialisation
// ---------------------------------------------------------------------------

function fmt (value, decimals = 2) {
  if (!Number.isFinite(value)) return "n/a";
  const text = value.toFixed(decimals);
  // Only trim a fraction — trimming "4000" would leave "4".
  return text.includes(".") ? text.replace(/\.?0+$/, "") : text;
}

function priceDecimals (price) {
  if (!Number.isFinite(price)) return 2;
  if (Math.abs(price) >= 10000) return 0;
  if (Math.abs(price) >= 100) return 1;
  if (Math.abs(price) >= 10) return 2;
  return 4;
}

export function briefToContext (brief) {
  if (!brief || !brief.ok) {
    return `MARKET BRIEF: UNAVAILABLE${brief?.error ? ` — ${brief.error}` : ""}. Do not quote levels, indicators or correlations; say the data is unavailable.`;
  }
  const dec = priceDecimals(brief.price);
  const { timeframes: tf, structure, levels, sessions, lean } = brief;
  const lines = [];

  lines.push(`MARKET BRIEF — ${brief.instrument.label} (${brief.instrument.assetClass}), computed ${brief.asOf.slice(0, 16).replace("T", " ")} UTC from Yahoo delayed candles${brief.dataQuality.basis ? "; spot-shifted futures series" : ""}`);
  lines.push(`Price ${fmt(brief.price, dec)} | D1 ${tf.d1.trend || "n/a"}, ${structure.d1.label || "structure n/a"}${structure.d1.bos ? `, BOS ${structure.d1.bos.direction} at ${fmt(structure.d1.bos.level, dec)}` : ""}`);
  lines.push(`H4 ${tf.h4.trend || "n/a"}, ${structure.h4.label || "structure n/a"} | H1 ${tf.h1.trend || "n/a"}${Number.isFinite(tf.h1.rsi) ? `, RSI ${fmt(tf.h1.rsi, 0)}` : ""}`);
  lines.push(`EMA 20/50/200 (D1): ${fmt(tf.d1.ema20, dec)} / ${fmt(tf.d1.ema50, dec)} / ${fmt(tf.d1.ema200, dec)} | RSI D1 ${fmt(tf.d1.rsi, 0)} | ATR D1 ${fmt(tf.d1.atr, dec)} (${tf.d1.atrRegime || "n/a"} regime)`);

  const list = (items) => items.length ? items.map((l) => `${fmt(l.price, dec)} ${l.label}`).join("; ") : "none in range";
  lines.push(`Resistance: ${list(levels.resistances)}`);
  lines.push(`Support: ${list(levels.supports)}`);

  const sess = ["asia", "london", "newYork"]
    .map((k) => (sessions[k] ? `${sessions[k].label} ${fmt(sessions[k].low, dec)}–${fmt(sessions[k].high, dec)}` : null))
    .filter(Boolean);
  if (sess.length) lines.push(`Last completed sessions (UTC windows): ${sess.join(", ")}`);

  if (brief.intermarket?.length) {
    const pct = (v) => (Number.isFinite(v) ? `${v > 0 ? "+" : ""}${v.toFixed(1)}%` : "n/a");
    const sorted = brief.intermarket
      .filter((d) => d.corr !== null)
      .sort((a, b) => Math.abs(b.corr) - Math.abs(a.corr))
      .slice(0, 3)
      .map((d) => `${d.label} ${pct(d.change1d)} 1d, ${pct(d.change5d)} 5d, corr ${d.corr > 0 ? "+" : ""}${d.corr} (${d.sample}d)`);
    if (sorted.length) lines.push(`Drivers vs this instrument, 60-session daily-return correlation: ${sorted.join("; ")}`);
  }

  const pct = (v, digits = 2) => (Number.isFinite(v) ? `${v > 0 ? "+" : ""}${v.toFixed(digits)}%` : "n/a");
  const week = brief.weekly;
  if (week?.review) {
    const r = week.review;
    const dir = r.changePct > 0 ? "up" : r.changePct < 0 ? "down" : "flat";
    lines.push(`Week in review (${r.start} → ${r.end}, ${r.sessions} sessions, ${r.label}): open ${fmt(r.open, dec)} → close ${fmt(r.close, dec)} (${pct(r.changePct)}) ${dir}, high ${fmt(r.high, dec)}, low ${fmt(r.low, dec)}, range ${fmt(r.rangePct, 1)}% of open; ${r.upDays} up / ${r.downDays} down${r.bestDay && r.worstDay ? `, best ${r.bestDay.date.slice(5)} ${pct(r.bestDay.changePct)}, worst ${r.worstDay.date.slice(5)} ${pct(r.worstDay.changePct)}` : ""}`);
  }
  if (week && brief.intermarket?.length) {
    const moves = brief.intermarket
      .filter((d) => Number.isFinite(d.changeWeek))
      .sort((a, b) => Math.abs(b.changeWeek) - Math.abs(a.changeWeek))
      .map((d) => `${d.label} ${pct(d.changeWeek, 1)}`);
    if (moves.length) lines.push(`Driver moves over the same week (close-to-close): ${moves.join(", ")}`);
  }
  if (week?.lastWeekEvents?.length) {
    const prints = week.lastWeekEvents.map((e) => {
      const when = String(e.date).slice(5, 16).replace("T", " ");
      const outcome = `${e.actual !== null && e.actual !== undefined ? e.actual : "no print"} vs ${e.forecast ?? "n/a"} forecast`;
      return `${when} ${e.currency} ${e.event} ${outcome} (prev ${e.previous ?? "n/a"})`;
    });
    lines.push(`Last week's high-impact prints (actual vs forecast): ${prints.join(" | ")}`);
  }
  if (week?.nextWeekEvents?.length) {
    const upcoming = week.nextWeekEvents.map((e) => {
      const when = String(e.date).slice(5, 16).replace("T", " ");
      return `${when} ${e.currency} ${e.event}${e.forecast ? ` (forecast ${e.forecast}, prev ${e.previous ?? "n/a"})` : ""}`;
    });
    lines.push(`Next week's high-impact calendar (${week.nextWindow?.start ?? "?"} → ${week.nextWindow?.end ?? "?"}): ${upcoming.join(" | ")}`);
  }

  if (brief.eventRisk?.length) {
    const next = brief.eventRisk.slice(0, 5).map((e) => {
      const when = String(e.date).slice(5, 16).replace("T", " ");
      return `${when} ${e.currency} ${e.event}${e.forecast ? ` (forecast ${e.forecast})` : ""}`;
    });
    lines.push(`High-impact scheduled (next 48h): ${next.join(" | ")}`);
  }

  lines.push(`Engine lean (mechanical, not advice): ${lean.label}, score ${lean.score}. ${lean.reasons.join("; ")}`);
  if (brief.dataQuality.notes.length) lines.push(`Data notes: ${brief.dataQuality.notes.join(" ")}`);

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Number verification
// ---------------------------------------------------------------------------

// "0.3%", "180K", "$4.5B" → the number the calendar printed. Both the raw and
// the scaled value go into the known set so "4.5" and "4.5 billion" both pass.
function eventNumber (value) {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(/,/g, "");
  const match = text.match(/-?\d+(?:\.\d+)?/);
  if (!match) return null;
  const base = Number(match[0]);
  if (!Number.isFinite(base)) return null;
  const scaled = /\bBN\b|\bB\b/i.test(text) ? base * 1e9
    : /\bM\b/i.test(text) ? base * 1e6
      : /\bK\b/i.test(text) ? base * 1e3
        : base;
  return [base, scaled];
}

// Every number the brief can legitimately support. Deliberately includes the
// indicator values too, so "RSI 58" isn't flagged, but a level the model
// invented has nothing to match against.
export function briefNumbers (brief) {
  if (!brief || !brief.ok) return [];
  const values = [];
  const push = (v) => { if (Number.isFinite(v)) values.push(v); };

  push(brief.price);
  for (const side of ["supports", "resistances"]) {
    for (const level of brief.levels[side]) push(level.price);
  }
  for (const key of ["d1", "h4", "h1"]) {
    const tf = brief.timeframes[key];
    push(tf.ema20); push(tf.ema50); push(tf.ema200); push(tf.atr); push(tf.rsi);
  }
  for (const key of ["asia", "london", "newYork"]) {
    if (brief.sessions[key]) { push(brief.sessions[key].high); push(brief.sessions[key].low); }
  }
  for (const period of ["prevDay", "prevWeek", "prevMonth"]) {
    if (brief.levels[period]) { push(brief.levels[period].high); push(brief.levels[period].low); }
  }
  // Percent moves are stripped from answers before comparison, so only the
  // correlation ratio belongs in the known set.
  for (const driver of brief.intermarket || []) {
    if (Number.isFinite(driver.corr)) push(Math.abs(driver.corr));
  }
  for (const key of ["d1", "h4"]) {
    if (brief.structure?.[key]?.bos) push(brief.structure[key].bos.level);
  }
  push(Math.abs(brief.dataQuality?.basis));

  const week = brief.weekly;
  if (week?.review) {
    push(week.review.open); push(week.review.close);
    push(week.review.high); push(week.review.low);
  }
  for (const list of [week?.lastWeekEvents, week?.nextWeekEvents, brief.eventRisk]) {
    for (const event of list || []) {
      for (const field of ["actual", "forecast", "previous"]) {
        const parsed = eventNumber(event[field]);
        if (parsed) for (const n of parsed) push(n);
      }
    }
  }
  return values;
}

const DATE_OR_TIME = /\b\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2})?Z?)?\b|\b(?:19|20)\d{2}\b|\b\d{1,2}:\d{2}\b|\b\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?(?:\s*,?\s*\d{4})?\b|\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2}(?:\s*,?\s*\d{4})?\b/gi;
const PERCENT = /\b\d+(?:\.\d+)?\s*%/g;
const UNIT_SUFFIX = /\b\d[\d,]*(?:\.\d+)?\s*(?:k|m|bn|b|bps|pts|pips|h|d|y|UTC|ET|GMT)\b/gi;
// Labels, not prices: "200-day EMA", "20/50/200 EMA", "EMA 200", "14-period".
// [ \t] rather than \s so a label can never swallow the indicator name on the
// next line (which turned "42\nEMA 20/50/200" into a stray 200).
const INDICATOR_LABELS = /\b(?:EMA|SMA)[ \t]+\d+(?:[ \t]*\/[ \t]*\d+)*|\b\d+(?:[ \t]*\/[ \t]*\d+)*[ \t]*-?[ \t]*(?:day|hour|week|month|year|minute|min|period|bar|session|EMA|SMA)s?\b/gi;
const RSI_READING = /\bRSI\b(?:\s+[A-Za-z]+){0,2}\s*\d+(?:\.\d+)?/gi;
const ATR_MULTIPLE = /\b\d+(?:\.\d+)?\s*(?:[x×]|times?\s+)\s*(?:an?\s+|the\s+)?ATR\b|\b\d+(?:\.\d+)?\s*R\b/gi;
const FIB_RATIO = /\b(?:0\.(?:786|618|500|382|236|50|5)|1\.(?:272|618))\b/g;

// Purposefully narrow: only price-like numbers (100+ or containing a decimal)
// are checked, so counts, dates, percentages and RSI-style readings never
// produce false accusations. Returns the tokens that matched nothing in the
// brief, which the caller can use to reject or regenerate an answer.
export function verifyNumbers (text, brief, extraValues = []) {
  const known = [...briefNumbers(brief), ...extraValues.filter(Number.isFinite)];
  if (!known.length) return { checked: 0, unknown: [], ok: true };

  const atrD1 = brief?.timeframes?.d1?.atr;
  const price = brief?.price;
  const priceRef = Number.isFinite(price) ? Math.abs(price) : null;
  const priceTolerance = Number.isFinite(atrD1) && atrD1 > 0
    ? atrD1 * 0.25
    : priceRef ? priceRef * 0.001 : 0;

  // A price can be quoted to the dollar, an ATR or a correlation cannot. Using
  // one flat ATR-sized tolerance let "VIX 22.5" pass as gold's ATR of 24.
  const toleranceFor = (k) => (priceRef && Math.abs(k) >= priceRef * 0.2
    ? Math.max(priceTolerance, priceRef * 0.0002)
    : Math.max(Math.abs(k) * 0.005, 0.01));

  // The instrument's own name is a label, not a price claim — "S&P 500" would
  // otherwise be flagged for the 500 in its name.
  const label = brief?.instrument?.label;
  let stripped = String(text || "");
  if (label && label.length > 1) stripped = stripped.split(label).join(" ");

  stripped = stripped
    .replace(DATE_OR_TIME, " ")
    .replace(PERCENT, " ")
    .replace(INDICATOR_LABELS, " ")
    .replace(RSI_READING, " ")
    .replace(ATR_MULTIPLE, " ")
    .replace(FIB_RATIO, " ")
    .replace(UNIT_SUFFIX, " ");

  const tokens = stripped.match(/\b\d[\d,]*(?:\.\d+)?\b/g) || [];
  const unknown = [];
  let checked = 0;

  for (const token of tokens) {
    const raw = token.replace(/,/g, "");
    const value = Number(raw);
    if (!Number.isFinite(value)) continue;
    const priceLike = token.includes(".") || Math.abs(value) >= 100;
    if (!priceLike) continue;
    checked++;
    const found = known.some((k) => Math.abs(k - value) <= toleranceFor(k));
    if (!found) unknown.push(token);
  }

  return { checked, unknown, ok: unknown.length === 0 };
}
