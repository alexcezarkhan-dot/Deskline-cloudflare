// DeskTerminal Instrument Technicals — daily pivot points, moving averages and
// RSI for individual instrument pages, computed server-side from Yahoo
// Finance's free daily candles. The browser can't call Yahoo directly (no
// CORS headers), so this endpoint does it at the edge and pages fetch it.
//
// Gold is quoted as spot on the instrument page but Yahoo only carries the
// GC futures series, so every level is shifted by the live spot-futures basis
// (the same conversion market-quotes.js uses) before it is returned.

const CONFIG = {
  "eur-gbp": { yahoo: "EURGBP=X", label: "EUR/GBP", decimals: 5 },
  "aud-usd": { yahoo: "AUDUSD=X", label: "AUD/USD", decimals: 5 },
  "usd-chf": { yahoo: "USDCHF=X", label: "USD/CHF", decimals: 5 },
  "usd-hkd": { yahoo: "USDHKD=X", label: "USD/HKD", decimals: 5 },
  "usd-sgd": { yahoo: "USDSGD=X", label: "USD/SGD", decimals: 5 },
  "usd-inr": { yahoo: "USDINR=X", label: "USD/INR", decimals: 4 },
  "usd-cnh": { yahoo: "USDCNH=X", label: "USD/CNH", decimals: 4 },
  "eur-usd": { yahoo: "EURUSD=X", label: "EUR/USD", decimals: 5 },
  "gbp-usd": { yahoo: "GBPUSD=X", label: "GBP/USD", decimals: 5 },
  "usd-jpy": { yahoo: "USDJPY=X", label: "USD/JPY", decimals: 3 },
  "usd-cad": { yahoo: "USDCAD=X", label: "USD/CAD", decimals: 5 },
  "gold": { yahoo: "GC=F", label: "Gold (XAU/USD)", decimals: 2, spotCode: "XAU" },
  "silver": { yahoo: "SI=F", label: "Silver (XAG/USD)", decimals: 2, spotCode: "XAG" },
  "crude-oil": { yahoo: "CL=F", label: "Crude Oil (WTI)", decimals: 2 },
  "bitcoin": { yahoo: "BTC-USD", label: "Bitcoin (BTC/USD)", decimals: 2 },
  "ethereum": { yahoo: "ETH-USD", label: "Ethereum (ETH/USD)", decimals: 2 },
  "sp500": { yahoo: "^GSPC", label: "S&P 500", decimals: 2 },
  "nasdaq": { yahoo: "^NDX", label: "Nasdaq 100", decimals: 2 },
};

const CACHE_TTL_MS = 15 * 60 * 1000;
const cache = new Map();

function num(v) {
  return Number.isFinite(v) ? v : null;
}

function round(v, decimals) {
  if (!Number.isFinite(v)) return null;
  const f = Math.pow(10, decimals);
  return Math.round(v * f) / f;
}

function sma(values, period) {
  if (values.length < period) return null;
  const slice = values.slice(-period);
  return slice.reduce((a, b) => a + b, 0) / period;
}

function rsiWilder(closes, period = 14) {
  if (closes.length <= period) return null;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) gain += d;
    else loss -= d;
  }
  let avgGain = gain / period;
  let avgLoss = loss / period;
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    avgGain = (avgGain * (period - 1) + Math.max(d, 0)) / period;
    avgLoss = (avgLoss * (period - 1) + Math.max(-d, 0)) / period;
  }
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

function classicPivots(high, low, close) {
  const p = (high + low + close) / 3;
  return {
    p,
    r1: 2 * p - low,
    s1: 2 * p - high,
    r2: p + (high - low),
    s2: p - (high - low),
    r3: high + 2 * (p - low),
    s3: low - 2 * (high - p),
  };
}

async function fetchDailyCandles(yahooSymbol) {
  const url =
    "https://query1.finance.yahoo.com/v8/finance/chart/" +
    encodeURIComponent(yahooSymbol) +
    "?range=1y&interval=1d";
  const res = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`upstream ${res.status}`);

  const data = await res.json();
  const result = data?.chart?.result?.[0];
  const stamps = result?.timestamp || [];
  const quote = result?.indicators?.quote?.[0] || {};

  const candles = [];
  for (let i = 0; i < stamps.length; i++) {
    const close = num(quote.close?.[i]);
    const high = num(quote.high?.[i]);
    const low = num(quote.low?.[i]);
    if (close === null || high === null || low === null) continue;
    candles.push({ t: stamps[i] * 1000, high, low, close });
  }
  if (!candles.length) throw new Error("no daily candles");
  return candles;
}

async function fetchSpot(code) {
  try {
    const res = await fetch(`https://api.gold-api.com/price/${encodeURIComponent(code)}`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const price = parseFloat(data?.price);
    return Number.isFinite(price) && price > 0 ? price : null;
  } catch (e) {
    return null;
  }
}

function json(payload, status = 200, maxAge = 300) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": `public, max-age=${maxAge}, s-maxage=${maxAge * 3}`,
    },
  });
}

export async function onRequestGet(context) {
  const key = (new URL(context.request.url).searchParams.get("key") || "").toLowerCase();
  const cfg = CONFIG[key];
  if (!cfg) {
    return json({ error: "Unknown instrument key. Use gold or eur-usd." }, 400, 0);
  }

  const cached = cache.get(key);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return json(cached.payload, 200, 300);
  }

  try {
    const [candles, spot] = await Promise.all([
      fetchDailyCandles(cfg.yahoo),
      cfg.spotCode ? fetchSpot(cfg.spotCode) : Promise.resolve(null),
    ]);

    // Yahoo includes the current, still-forming daily candle. Pivots are based
    // on the last completed session, so drop it when its date is today.
    const todayUtc = new Date().toISOString().slice(0, 10);
    const lastIsToday =
      new Date(candles[candles.length - 1].t).toISOString().slice(0, 10) === todayUtc;
    const completed = lastIsToday ? candles.slice(0, -1) : candles;
    const session = completed[completed.length - 1] || candles[candles.length - 1];

    const closes = candles.map((c) => c.close);
    const pivots = classicPivots(session.high, session.low, session.close);
    const sma50 = sma(closes, 50);
    const sma200 = sma(closes, 200);
    const rsi14 = rsiWilder(closes, 14);
    const highs = candles.map((c) => c.high);
    const lows = candles.map((c) => c.low);

    // Spot-futures basis, so gold levels line up with the spot price shown
    // at the top of the page. Falls back to raw futures levels if spot is down.
    const basis = cfg.spotCode && spot !== null ? spot - session.close : 0;

    const shifted = (v) => round(Number.isFinite(v) ? v + basis : null, cfg.decimals);

    const payload = {
      key,
      label: cfg.label,
      updatedAt: new Date().toISOString(),
      sessionDate: new Date(session.t).toISOString().slice(0, 10),
      refPrice:
        cfg.spotCode && spot !== null
          ? round(spot, cfg.decimals)
          : shifted(session.close),
      pivots: {
        p: shifted(pivots.p),
        r1: shifted(pivots.r1),
        r2: shifted(pivots.r2),
        r3: shifted(pivots.r3),
        s1: shifted(pivots.s1),
        s2: shifted(pivots.s2),
        s3: shifted(pivots.s3),
      },
      sma50: shifted(sma50),
      sma200: shifted(sma200),
      rsi14: round(rsi14, 1),
      week52High: shifted(Math.max(...highs)),
      week52Low: shifted(Math.min(...lows)),
      sourceNote: cfg.spotCode
        ? `Daily candles: Yahoo Finance (${cfg.yahoo}). Levels converted to spot using the live spot-futures basis; indicative, not a broker feed.`
        : "Daily candles: Yahoo Finance. Daily pivot levels are indicative, not a broker feed.",
    };

    cache.set(key, { at: Date.now(), payload });
    return json(payload, 200, 300);
  } catch (err) {
    if (cached) {
      return json({ ...cached.payload, stale: true }, 200, 60);
    }
    return json(
      { error: "Technicals are unavailable right now.", detail: String(err && err.message ? err.message : err) },
      502,
      0
    );
  }
}
