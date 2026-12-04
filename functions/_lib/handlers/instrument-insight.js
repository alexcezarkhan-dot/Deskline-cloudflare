// DeskTerminal Instrument Insight — generates the market summary, sentiment,
// technical overview, trend, volatility read, and FAQ answers for a given
// instrument. Nothing here is hardcoded: it's built fresh, every request,
// from the real live price data the page sends in. Uses the same 5-provider
// fallback chain as deskai.js (see ai-providers.js), so this no longer
// depends solely on Gemini having quota left.
//
// The market clock is applied here too: on a weekend the page still loads a
// stale Friday price, and without this the model would happily describe it as
// "today's move". When the market is shut the summary is prefixed with the
// real next open time, and the prompt is told to review the last completed
// session instead of inventing a live one.
//
// `generateInsight` is exported because the scheduled brief job (Task 2 of
// the instrument SEO report) stores exactly this output rather than keeping
// a second prompt in sync.

import { callAIWithFallback } from "./ai-providers.js";
import { getMarketStatus, buildMarketNotice, assetClassFor } from "../market-clock.js";

function utcStamp (date) {
  if (!date) return "unknown";
  return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function marketStatusLine (status, assetClass) {
  if (assetClass === "crypto") {
    return status.isOpen
      ? "Crypto trades 24/7 and is open now; forex, gold/silver and index cash markets are also in session."
      : `Crypto trades 24/7 and is open now, though weekend liquidity is usually thinner. Forex, gold/silver and index cash markets are closed until ${utcStamp(status.nextOpen)}.`;
  }
  // Crude oil futures restart at 18:00 ET on Sunday, an hour after FX.
  const reopenShift = assetClass === "energy" ? 60 * 60 * 1000 : 0;
  const reopen = status.nextOpen ? new Date(status.nextOpen.getTime() + reopenShift) : null;
  if (status.isOpen) {
    return `Market is OPEN. Next weekly close: ${utcStamp(status.nextClose)}.`;
  }
  return `Market is CLOSED. Last close: ${utcStamp(status.lastClose)}. Next open: ${utcStamp(reopen)}.`;
}

// Formats the already-computed daily levels as a short factual line so the
// model can write an accurate technical summary instead of guessing levels.
function technicalsLine (technicals) {
  if (!technicals) return "";
  const parts = [];
  const p = technicals.pivots || {};
  if (Number.isFinite(p.p)) parts.push(`daily pivot ${p.p}, S1 ${p.s1}, R1 ${p.r1}`);
  if (Number.isFinite(technicals.sma50)) parts.push(`50-day MA ${technicals.sma50}`);
  if (Number.isFinite(technicals.sma200)) parts.push(`200-day MA ${technicals.sma200}`);
  if (Number.isFinite(technicals.rsi14)) parts.push(`RSI(14) ${technicals.rsi14}`);
  if (Number.isFinite(technicals.week52Low) && Number.isFinite(technicals.week52High)) {
    parts.push(`52-week range ${technicals.week52Low}–${technicals.week52High}`);
  }
  return parts.length ? `Computed daily levels: ${parts.join("; ")}` : "";
}

export async function generateInsight (payload) {
  const { name, fullName, price, changePct, dayHigh, dayLow, recentHeadlines, technicals } = payload || {};
  if (!name || price === undefined || price === null) {
    const err = new Error("Missing instrument data.");
    err.statusCode = 400;
    throw err;
  }

  const now = new Date();
  const assetClass = assetClassFor(`${name} ${fullName || ""}`);
  const status = getMarketStatus(now);
  const notice = buildMarketNotice(status, assetClass, now);

  const systemPrompt = `You are a financial market analyst generating a structured JSON analysis for a trading website page. Base everything strictly on the real data given to you — never invent specific numbers you weren't given. A MARKET STATUS line is supplied with every request: if it says CLOSED, do not describe the price as moving now or call it "today's session" — summarise the last completed session, and say plainly that the market is currently closed and when it reopens. Respond with ONLY valid JSON, no markdown fences, matching exactly this shape:
{
  "summary": "2-3 sentence plain-language market summary for today, written for retail traders",
  "whyMoving": "1-2 sentences on likely drivers, grounded in the headlines given if any, otherwise general context — be clear if this is general context rather than a confirmed cause",
  "sentiment": "Bullish" | "Bearish" | "Neutral",
  "sentimentReason": "one short sentence justifying the sentiment call",
  "supportLevel": "an estimated near-term support level as a plain number or range, clearly framed as an estimate",
  "resistanceLevel": "an estimated near-term resistance level as a plain number or range, clearly framed as an estimate",
  "technicalSummary": "1-2 sentences of general technical read (trend structure, momentum) based on the price/change given",
  "trend": "Uptrend" | "Downtrend" | "Sideways",
  "volatility": "Low" | "Medium" | "High",
  "faq": [
    {"q": "Why is {name} moving today?", "a": "..."},
    {"q": "Is {name} bullish or bearish today?", "a": "..."},
    {"q": "What affects {name}?", "a": "..."},
    {"q": "What is today's high and low for {name}?", "a": "..."},
    {"q": "What is the current trend for {name}?", "a": "..."}
  ]
}
Always end summary/whyMoving/technicalSummary content with an implicit understanding this is general information, not financial advice — but don't add a disclaimer sentence inside the JSON fields themselves, the page shows that separately.`;

  const levels = technicalsLine(technicals);
  const userContent = `Instrument: ${fullName || name} (${name})
Market status: ${marketStatusLine(status, assetClass)}
Current data timestamp: ${utcStamp(now)}
Quoted price: ${price}
Change: ${changePct !== undefined && changePct !== null ? changePct + '%' : 'unknown'}
Day high: ${dayHigh || 'unknown'}
Day low: ${dayLow || 'unknown'}
${levels ? levels + "\n" : ""}Recent headlines: ${Array.isArray(recentHeadlines) && recentHeadlines.length ? recentHeadlines.slice(0,5).join(' | ') : 'none provided'}`;

  const { text: rawText, provider } = await callAIWithFallback(systemPrompt, userContent, [], { maxTokens: 1000 });
  const text = rawText.replace(/^```json\s*/i, "").replace(/```\s*$/, "");

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    const err = new Error("Could not parse insight output.");
    err.statusCode = 502;
    throw err;
  }

  // Computed here rather than left to the model, so a weekend page can
  // never present a stale Friday quote as a live session.
  if (notice && typeof parsed.summary === "string" && parsed.summary) {
    parsed.summary = `${notice}\n\n${parsed.summary}`;
  }

  return { data: parsed, provider };
}

const SENTIMENTS = new Set(["Bullish", "Bearish", "Neutral"]);
const TRENDS = new Set(["Uptrend", "Downtrend", "Sideways"]);
const VOLATILITY = new Set(["Low", "Medium", "High"]);

// Normalises a model response into exactly the fields the page renders, so a
// stored brief can never carry an unexpected shape into the HTML.
export function validateInsight (data) {
  if (!data || typeof data !== "object") return null;
  const str = (v, max = 1200) => (typeof v === "string" ? v.trim().slice(0, max) : "");
  const out = {
    summary: str(data.summary, 1600),
    whyMoving: str(data.whyMoving),
    technicalSummary: str(data.technicalSummary),
    sentimentReason: str(data.sentimentReason, 300),
    supportLevel: str(data.supportLevel, 120),
    resistanceLevel: str(data.resistanceLevel, 120),
    sentiment: SENTIMENTS.has(data.sentiment) ? data.sentiment : "Neutral",
    trend: TRENDS.has(data.trend) ? data.trend : "Sideways",
    volatility: VOLATILITY.has(data.volatility) ? data.volatility : "Medium",
  };
  if (!out.summary || !out.whyMoving || !out.technicalSummary) return null;
  return out;
}

export async function handler (event) {
  if (event.httpMethod !== "POST") {
    return { statusCode: 405, body: "Method Not Allowed" };
  }

  let payload;
  try {
    payload = JSON.parse(event.body || "{}");
  } catch (e) {
    return { statusCode: 400, body: JSON.stringify({ error: "Invalid request." }) };
  }

  try {
    const { data } = await generateInsight(payload);
    return {
      statusCode: 200,
      headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=300" },
      body: JSON.stringify(data),
    };
  } catch (err) {
    return { statusCode: err.statusCode || 500, body: JSON.stringify({ error: err.message || "Insight request failed." }) };
  }
};
