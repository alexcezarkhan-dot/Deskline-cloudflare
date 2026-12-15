// DeskTerminal — Server-rendered Market hub
// -----------------------------------------------------------------------
// /market arrives from the asset store with the instrument rail, category
// tabs and selected-instrument panel empty and a "Loading market tape…"
// placeholder. This handler fills them from the same loadQuotes() snapshot
// the instrument pages use, so crawlers and no-JS visitors see real rows,
// prices, changes and the snapshot time in the first HTML. The browser's
// terminal JS then refreshes the same figures live.

import { loadQuotes } from "./market-quotes.js";

const CACHE_SECONDS = 60;
const CACHE_VERSION = "1";
const DEFAULT_CATEGORY = "Metals";
const DEFAULT_SYMBOL = "OANDA:XAUUSD";

const CATEGORIES = {
  Forex: [
    ["FX:EURUSD", "Euro / US Dollar"],
    ["FX:GBPUSD", "British Pound / US Dollar"],
    ["FX:USDJPY", "US Dollar / Japanese Yen"],
    ["FX:AUDUSD", "Australian Dollar / US Dollar"],
    ["FX:USDCAD", "US Dollar / Canadian Dollar"],
    ["FX:USDCHF", "US Dollar / Swiss Franc"],
    ["FX:NZDUSD", "New Zealand Dollar / US Dollar"],
    ["FX:EURGBP", "Euro / British Pound"],
    ["FX:EURJPY", "Euro / Japanese Yen"],
    ["FX:GBPJPY", "British Pound / Japanese Yen"],
    ["FX_IDC:USDPKR", "US Dollar / Pakistani Rupee"],
    ["FX_IDC:USDINR", "US Dollar / Indian Rupee"],
  ],
  Metals: [
    ["OANDA:XAUUSD", "Gold Spot / US Dollar"],
    ["OANDA:XAGUSD", "Silver Spot / US Dollar"],
    ["TVC:PLATINUM", "Platinum Spot"],
    ["TVC:PALLADIUM", "Palladium Spot"],
    ["COMEX:GC1!", "Gold Futures"],
    ["COMEX:SI1!", "Silver Futures"],
  ],
  Crypto: [
    ["BITSTAMP:BTCUSD", "Bitcoin / US Dollar"],
    ["BITSTAMP:ETHUSD", "Ethereum / US Dollar"],
    ["BINANCE:SOLUSDT", "Solana / USDT"],
    ["BINANCE:XRPUSDT", "XRP / USDT"],
    ["BINANCE:BNBUSDT", "BNB / USDT"],
    ["BINANCE:DOGEUSDT", "Dogecoin / USDT"],
    ["BINANCE:ADAUSDT", "Cardano / USDT"],
    ["BINANCE:LTCUSDT", "Litecoin / USDT"],
    ["BINANCE:MATICUSDT", "Polygon / USDT"],
    ["BINANCE:DOTUSDT", "Polkadot / USDT"],
  ],
  Indices: [
    ["FOREXCOM:SPXUSD", "S&P 500"],
    ["FOREXCOM:NSXUSD", "Nasdaq 100"],
    ["FOREXCOM:DJI", "Dow Jones Industrial Average"],
    ["TVC:UKX", "FTSE 100"],
    ["TVC:DAX", "DAX Germany"],
    ["TVC:NI225", "Nikkei 225"],
    ["TVC:CAC40", "CAC 40 France"],
    ["HSI:HSI", "Hang Seng Index"],
    ["PSX:KSE100", "KSE 100 Pakistan"],
  ],
  Stocks: [
    ["NASDAQ:AAPL", "Apple Inc."],
    ["NASDAQ:MSFT", "Microsoft Corp."],
    ["NASDAQ:GOOGL", "Alphabet (Google)"],
    ["NASDAQ:AMZN", "Amazon.com Inc."],
    ["NASDAQ:TSLA", "Tesla Inc."],
    ["NASDAQ:META", "Meta Platforms"],
    ["NASDAQ:NVDA", "NVIDIA Corp."],
    ["NASDAQ:NFLX", "Netflix Inc."],
    ["NYSE:JPM", "JPMorgan Chase"],
    ["NYSE:V", "Visa Inc."],
  ],
  Futures: [
    ["TVC:USOIL", "Crude Oil WTI"],
    ["TVC:UKOIL", "Brent Oil"],
    ["TVC:NATURALGAS", "Natural Gas"],
    ["COMEX:GC1!", "Gold Futures"],
    ["COMEX:SI1!", "Silver Futures"],
    ["CBOT:ZC1!", "Corn Futures"],
    ["CBOT:ZW1!", "Wheat Futures"],
    ["COMEX:HG1!", "Copper Futures"],
  ],
};

function escapeHtml(str) {
  return String(str == null ? "" : str)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function replaceById(html, id, inner) {
  const re = new RegExp(`(<([a-zA-Z0-9]+)\\b[^>]*\\bid="${id}"[^>]*>)[\\s\\S]*?(</\\2>)`);
  return html.replace(re, (m, open, tag, close) => open + inner + close);
}

function instrumentCode(symbol) {
  if (symbol === "FOREXCOM:SPXUSD") return "SPX";
  if (symbol === "FOREXCOM:NSXUSD") return "NDX";
  if (symbol === "FOREXCOM:DJI") return "DJI";
  const venue = symbol.split(":")[0];
  const raw = (symbol.split(":")[1] || symbol).replace(/!/g, "");
  if ((venue === "FX" || venue === "FX_IDC" || venue === "OANDA" || venue === "BITSTAMP") && /^[A-Z]{6}$/.test(raw)) {
    return raw.slice(0, 3) + "/" + raw.slice(3);
  }
  if (raw.endsWith("USDT")) return raw.slice(0, -4) + "/USDT";
  return raw;
}

function fmtMarketPrice(n, symbol) {
  if (!Number.isFinite(n)) return "—";
  const abs = Math.abs(n);
  let dec;
  if (/^FX(_IDC)?:/.test(symbol)) dec = /JPY$/.test(symbol) ? 3 : abs >= 100 ? 2 : 4;
  else if (/^(BITSTAMP|BINANCE):/.test(symbol)) dec = abs >= 100 ? 2 : abs >= 1 ? 4 : abs >= 0.01 ? 5 : 6;
  else dec = 2;
  return Number(n).toLocaleString("en-US", { minimumFractionDigits: dec, maximumFractionDigits: dec });
}

function fmtChange(pct) {
  if (!Number.isFinite(pct)) return "—";
  const r = Math.round(pct * 100) / 100;
  return (r > 0 ? "+" : "") + r.toFixed(2) + "%";
}

function changeClass(q) {
  if (!q || !Number.isFinite(q.changePct) || q.changePct === 0) return "flat";
  return q.changePct > 0 ? "up" : "down";
}

function utcHm(ms) {
  const d = new Date(ms);
  if (isNaN(d.getTime())) return "";
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")} UTC`;
}

function railRowHtml(symbol, name, q, active) {
  return `<div class="rail-row${active ? " active" : ""}" role="listitem" data-symbol="${escapeHtml(symbol)}" tabindex="0" aria-label="${escapeHtml(name)}">` +
    `<button class="rail-star" data-symbol="${escapeHtml(symbol)}" title="Toggle watchlist" aria-label="Toggle watchlist" aria-pressed="false">☆</button>` +
    `<span class="rail-id">` +
      `<span class="rail-sym">${escapeHtml(instrumentCode(symbol))}</span>` +
      `<span class="rail-name">${escapeHtml(name)}</span>` +
    `</span>` +
    `<span class="rail-quote">` +
      `<span class="rail-price">${escapeHtml(q ? fmtMarketPrice(q.price, symbol) : "—")}</span>` +
      `<span class="rail-chg ${changeClass(q)}">${escapeHtml(q ? fmtChange(q.changePct) : "—")}</span>` +
    `</span>` +
  `</div>`;
}

export async function handler(event, context) {
  const requestUrl = new URL(context.request.url);
  if (requestUrl.pathname === "/market/") {
    return Response.redirect(`${requestUrl.origin}/market${requestUrl.search}`, 301);
  }

  const edge = typeof caches !== "undefined" ? caches.default : null;
  const cacheKey = new Request(`${requestUrl.origin}/__ssr-market?v=${CACHE_VERSION}`);
  if (edge) {
    try {
      const hit = await edge.match(cacheKey);
      if (hit) return hit;
    } catch (err) { /* cache is an optimisation */ }
  }

  let html;
  try {
    const assetRes = await context.env.ASSETS.fetch(new URL("/market.html", requestUrl.origin));
    if (!assetRes.ok) throw new Error(`static asset returned ${assetRes.status}`);
    html = await assetRes.text();
  } catch (err) {
    return context.next();
  }

  let quotes = {};
  let updatedAt = null;
  try {
    const payload = await loadQuotes();
    if (payload && payload.quotes) {
      quotes = payload.quotes;
      updatedAt = payload.updatedAt && !isNaN(Date.parse(payload.updatedAt)) ? new Date(payload.updatedAt) : new Date();
    }
  } catch (err) { /* rows still render with names and em dashes */ }

  const tabsHtml = Object.keys(CATEGORIES).map((cat) =>
    `<button class="rail-tab" data-cat="${escapeHtml(cat)}" aria-pressed="${cat === DEFAULT_CATEGORY}">${escapeHtml(cat)}</button>`
  ).join("");

  const metals = CATEGORIES[DEFAULT_CATEGORY];
  const railHtml = metals.map(([symbol, name]) =>
    railRowHtml(symbol, name, quotes[symbol] || null, symbol === DEFAULT_SYMBOL)
  ).join("");

  html = replaceById(html, "railTabs", tabsHtml);
  html = replaceById(html, "railList", railHtml);
  html = replaceById(html, "railCount", String(metals.length));

  const hasQuotes = Object.keys(quotes).length > 0;
  html = html.replace(/(<span class="rail-live) stale(" id="railLive">)/, (m, a, b) => (hasQuotes ? a + b : m));
  html = replaceById(html, "railLiveText", hasQuotes ? "Live" : "Offline");
  const updatedText = updatedAt
    ? `Indicative · snapshot ${escapeHtml(utcHm(updatedAt))}`
    : "Quotes unavailable";
  html = replaceById(html, "railUpdated", updatedText);

  const q = quotes[DEFAULT_SYMBOL] || null;
  const now = new Date();
  const utcDay = now.getUTCDay();
  const utcHour = now.getUTCHours();
  const fxOpen = !(utcDay === 6 || (utcDay === 0 && utcHour < 22) || (utcDay === 5 && utcHour >= 22));
  if (!fxOpen) {
    html = html.replace('<span class="ch-session" id="chSession">', '<span class="ch-session is-closed" id="chSession">');
    html = html.replace('<span class="sq-session" id="sqSession">', '<span class="sq-session is-closed" id="sqSession">');
  }
  html = replaceById(html, "chSessionText", `Spot metals · ${fxOpen ? "open" : "closed"}`);
  html = replaceById(html, "sqSessionText", `${fxOpen ? "Open" : "Closed"} · Spot metals`);
  html = replaceById(html, "sqPrice", q && Number.isFinite(q.price) ? escapeHtml(fmtMarketPrice(q.price, DEFAULT_SYMBOL)) : "—");
  html = replaceById(html, "sqHigh", q && Number.isFinite(q.high) ? escapeHtml(fmtMarketPrice(q.high, DEFAULT_SYMBOL)) : "—");
  html = replaceById(html, "sqLow", q && Number.isFinite(q.low) ? escapeHtml(fmtMarketPrice(q.low, DEFAULT_SYMBOL)) : "—");
  html = replaceById(html, "sqPrev", q && Number.isFinite(q.prevClose) ? escapeHtml(fmtMarketPrice(q.prevClose, DEFAULT_SYMBOL)) : "—");
  const stampMs = q && Number.isFinite(q.time) ? q.time * 1000 : updatedAt ? updatedAt.getTime() : null;
  html = replaceById(html, "sqUpdated", stampMs
    ? `<time datetime="${escapeHtml(new Date(stampMs).toISOString())}">${escapeHtml(utcHm(stampMs))}</time>`
    : "—");
  const chgText = q ? fmtChange(q.changePct) : "—";
  html = html.replace(/(<span class="sq-chg) flat(" id="sqChg">)[\s\S]*?(<\/span>)/, (m, a, b, c) => `${a} ${changeClass(q)}${b}${escapeHtml(chgText)}${c}`);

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

  return response;
}
