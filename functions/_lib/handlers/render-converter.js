// DeskTerminal — Server-rendered Currency Converter page
// -----------------------------------------------------------------------
// ExchangeRate-API's open feed is a DAILY reference rate, so the page
// ships the real rate, converted amount, source timestamp and attribution
// in the first HTML instead of a 0.00 placeholder waiting for JavaScript.
// The browser then refreshes the same figures from the same provider.

const CONVERTER_PATH = /^\/forex-tools\/currency-converter\/?$/;
const UPSTREAM = "https://open.er-api.com/v6/latest/USD";
const RATE_CACHE_SECONDS = 600;
const PAGE_CACHE_SECONDS = 300;
const UPSTREAM_TIMEOUT_MS = 6000;
const CURRENCY_NAMES = {
  USD: "US Dollar", EUR: "Euro", GBP: "British Pound", JPY: "Japanese Yen", CHF: "Swiss Franc",
  CAD: "Canadian Dollar", AUD: "Australian Dollar", NZD: "New Zealand Dollar",
  CNY: "Chinese Yuan", HKD: "Hong Kong Dollar", SGD: "Singapore Dollar", INR: "Indian Rupee",
  PKR: "Pakistani Rupee", AED: "UAE Dirham", SAR: "Saudi Riyal", TRY: "Turkish Lira",
  ZAR: "South African Rand", SEK: "Swedish Krona", NOK: "Norwegian Krone", DKK: "Danish Krone",
  PLN: "Polish Zloty", MXN: "Mexican Peso", BRL: "Brazilian Real", KRW: "South Korean Won",
  THB: "Thai Baht", MYR: "Malaysian Ringgit", IDR: "Indonesian Rupiah", PHP: "Philippine Peso",
};

function escapeHtml(v) {
  return String(v == null ? "" : v)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function pad(n) { return String(n).padStart(2, "0"); }

function utcStamp(ms) {
  const d = new Date(ms);
  if (isNaN(d.getTime())) return "";
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

function fmt(n, decimals) {
  if (!Number.isFinite(n)) return "—";
  return n.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

const IRREGULAR_PLURALS = { USD: "US dollars", EUR: "euros" };
function currencyPlural(code) {
  if (IRREGULAR_PLURALS[code]) return IRREGULAR_PLURALS[code];
  const raw = CURRENCY_NAMES[code] || code;
  const name = raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase();
  if (/yen$|yuan$|won$|rand$|kuna$|lira$/.test(name)) return name;
  return name + "s";
}

function replaceById(html, id, inner) {
  const re = new RegExp(`(<([a-zA-Z0-9]+)\\b[^>]*\\bid="${id}"[^>]*>)[\\s\\S]*?(</\\2>)`);
  return html.replace(re, (m, open, tag, close) => open + inner + close);
}

async function readRates(context) {
  const edge = typeof caches !== "undefined" ? caches.default : null;
  const key = new Request("https://deskterminal.com/__fx-rates/usd");
  if (edge) {
    try {
      const hit = await edge.match(key);
      if (hit) return await hit.json();
    } catch (err) { /* cache miss is fine */ }
  }
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS) : null;
  let payload = null;
  try {
    const res = await fetch(UPSTREAM, { signal: controller ? controller.signal : undefined });
    if (res.ok) {
      const data = await res.json();
      if (data && data.rates && typeof data.rates === "object") {
        payload = {
          rates: data.rates,
          time_last_update_unix: data.time_last_update_unix || null,
          time_next_update_unix: data.time_next_update_unix || null,
        };
      }
    }
  } catch (err) {
    payload = null;
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (payload && edge) {
    try {
      const store = edge.put(key, new Response(JSON.stringify(payload), {
        headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${RATE_CACHE_SECONDS}` },
      }));
      if (typeof context.waitUntil === "function") context.waitUntil(store.catch(() => {}));
    } catch (err) { /* best effort */ }
  }
  return payload;
}

function currencyLabel(code) {
  const name = CURRENCY_NAMES[code];
  return name ? `${code} — ${name}` : code;
}

export async function handler(event, context) {
  const requestUrl = new URL(context.request.url);
  if (!CONVERTER_PATH.test(requestUrl.pathname)) return context.next();

  if (!requestUrl.pathname.endsWith("/")) {
    return Response.redirect(`${requestUrl.origin}${requestUrl.pathname}/${requestUrl.search}`, 301);
  }

  let htmlContent;
  try {
    const assetRes = await context.env.ASSETS.fetch(new URL("/forex-tools/currency-converter/index.html", requestUrl.origin));
    if (!assetRes.ok) throw new Error(`asset ${assetRes.status}`);
    htmlContent = await assetRes.text();
  } catch (err) {
    return context.next();
  }

  const qp = requestUrl.searchParams;
  const cleanCode = (v, fallback) => {
    const c = String(v || "").trim().toUpperCase();
    return /^[A-Z]{3}$/.test(c) ? c : fallback;
  };
  const from = cleanCode(qp.get("from"), "USD");
  const to = cleanCode(qp.get("to"), "EUR");
  let amount = parseFloat(qp.get("amount"));
  if (!Number.isFinite(amount) || amount < 0 || amount > 1e12) amount = 1;

  const checked = new Date();
  let resultHtml = "Rate unavailable";
  let mobileHtml = "—";
  let rateHtml = "Rate unavailable";
  let metaHtml =
    `<p class="rate-note">The daily reference rate feed is temporarily unavailable. Last checked <time datetime="${checked.toISOString()}">${escapeHtml(utcStamp(checked.getTime()))}</time>. ` +
    `<a href="https://www.exchangerate-api.com" target="_blank" rel="noopener">Rates By Exchange Rate API</a>.</p>`;

  let payload = null;
  try { payload = await readRates(context); } catch (err) { payload = null; }

  if (payload && payload.rates) {
    const rates = payload.rates;
    const fromRate = from === "USD" ? 1 : rates[from];
    const toRate = to === "USD" ? 1 : rates[to];
    if (fromRate && toRate) {
      const result = (amount / fromRate) * toRate;
      const rate = toRate / fromRate;
      const dp = result < 10 ? 4 : 2;
      const rdp = rate < 1 ? 6 : rate < 10 ? 4 : 2;
      resultHtml = `${fmt(result, dp)} ${escapeHtml(to)}`;
      mobileHtml = resultHtml;
      rateHtml = `1 ${escapeHtml(from)} = ${fmt(rate, rdp)} ${escapeHtml(to)}`;

      const updatedMs = payload.time_last_update_unix ? payload.time_last_update_unix * 1000 : null;
      const asOfText = updatedMs ? utcStamp(updatedMs) : "";
      const asOfIso = updatedMs ? new Date(updatedMs).toISOString() : "";
      const overdue = payload.time_next_update_unix && checked.getTime() > payload.time_next_update_unix * 1000 + 6 * 3600 * 1000;
      const freshness = overdue ? " · Last available rate" : "";
      const sentence =
        `${amount.toLocaleString("en-US")} ${currencyPlural(from)} is approximately ` +
        `${fmt(result, dp)} ${currencyPlural(to)} using ExchangeRate-API's daily reference rate as of ` +
        `${asOfText || "the last published business day"}. Fees excluded. 1 ${from} = ${fmt(rate, rdp)} ${to}.`;
      metaHtml =
        `<p class="rate-sentence" id="rateSentence">${escapeHtml(sentence)}</p>` +
        `<p class="rate-note"><span class="rate-asof">Rate as of <time datetime="${escapeHtml(asOfIso)}">${escapeHtml(asOfText || "—")}</time></span> · ` +
        `<span class="rate-checked">Last checked <time datetime="${checked.toISOString()}">${escapeHtml(utcStamp(checked.getTime()))}</time></span>` +
        `<span class="rate-freshness">${freshness}</span></p>` +
        `<p class="rate-note">Daily reference exchange rate from <a href="https://www.exchangerate-api.com" target="_blank" rel="noopener">Rates By Exchange Rate API</a>. Banks and transfer services may use different rates and add fees.</p>`;
    } else {
      const msg = (from === "CNH" || to === "CNH")
        ? "Rate unavailable — the reference feed publishes onshore CNY, not offshore CNH"
        : "Rate unavailable";
      resultHtml = escapeHtml(msg);
      mobileHtml = "—";
      rateHtml = escapeHtml(msg);
      metaHtml =
        `<p class="rate-note">${escapeHtml(msg)}. Last checked <time datetime="${checked.toISOString()}">${escapeHtml(utcStamp(checked.getTime()))}</time>. ` +
        `<a href="https://www.exchangerate-api.com" target="_blank" rel="noopener">Rates By Exchange Rate API</a>.</p>`;
    }
  }

  htmlContent = replaceById(htmlContent, "cur-result", resultHtml);
  htmlContent = replaceById(htmlContent, "cur-result-mobile", mobileHtml);
  htmlContent = replaceById(htmlContent, "cur-rate", rateHtml);
  htmlContent = htmlContent.replace(/(<div class="rate-meta" id="rateMeta">)[\s\S]*?(<\/div>)/, (m, open, close) => open + "\n  " + metaHtml + "\n" + close);
  htmlContent = htmlContent.replace(/(<input[^>]*\bid="cur-amount"[^>]*\bvalue=")[^"]*(")/, (m, a, b) => a + escapeHtml(String(amount)) + b);
  htmlContent = replaceById(htmlContent, "cur-from-display", `<span>${escapeHtml(currencyLabel(from))}</span>`);
  htmlContent = replaceById(htmlContent, "cur-to-display", `<span>${escapeHtml(currencyLabel(to))}</span>`);

  return new Response(htmlContent, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": `public, max-age=${PAGE_CACHE_SECONDS}`,
    },
  });
}
