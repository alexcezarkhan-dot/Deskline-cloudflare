// DeskAi — DeskTerminal's AI assistant. Tries multiple free-tier AI
// providers in order (see ai-providers.js) so a single provider running out
// of free quota never takes DeskAi offline. API keys live only in the
// deployment's environment variables — never sent to or visible in the
// website's front-end code.
//
// Two things are decided here rather than left to the model:
//   1. Whether the market is actually open. The closure notice is generated
//      from a real clock (market-clock.js) and placed above the answer, so a
//      weekend question can never be answered as if a session were live.
//   2. Which real data the answer may cite. Weekly analysis gets the last
//      completed week's actual results and the next week's scheduled
//      releases with consensus figures, pulled from the same TradingView
//      calendar feed the Calendar page uses. The model is told to say what is
//      missing rather than invent anything.

import { callAIWithFallback } from "./ai-providers.js";
import { fetchFormattedEvents } from "./econ-calendar.js";
import { supabaseBase } from "../supabase.js";
import { getMarketStatus, buildMarketNotice, assetClassFor, getWeekWindows } from "../market-clock.js";

const NO_FABRICATION =
  "Everything you say about markets must come from the context data supplied with the question. Never invent an event, date, figure, forecast or price. If the data needed is missing, say plainly what is missing instead of filling the gap. Distinguish actual results from forecasts. This is general information, not financial advice.";

const SYSTEM_PROMPTS = {
  market: `You are DeskAi, the AI assistant on DeskTerminal, a live forex, gold, crypto and indices terminal for retail traders. Explain price moves, trends and market context clearly and concisely. ${NO_FABRICATION} Market questions come with a MARKET STATUS line: if it says CLOSED, never describe prices as moving now or refer to "today's session" as if it were live — speak about the last completed session and the next open. Keep answers under 150 words, plain language.`,
  calculator: "You are DeskAi, a risk management assistant on a trading calculator. Explain what the given position size, risk amount, and stop-loss distance mean practically for the trader's risk management — is it conservative, reasonable, or aggressive, and why. Only reference numbers that were genuinely given to you as context; never invent or estimate a figure that wasn't provided. Be honest and educational. Keep responses under 150 words. Not financial advice.",
  news: "You are DeskAi, a financial news assistant. Explain or summarize the given headline or topic in plain language for a retail trader, including why this type of news typically matters to markets. If you don't have specific real-time details or numbers, explain the general topic and its usual market relevance honestly rather than inventing specifics — never state a specific price, percentage, or figure unless it was genuinely given to you as context. Keep responses under 150 words. Not financial advice.",
  calendar: "You are DeskAi, an economic calendar assistant. Explain the given economic event: what it measures, why traders and markets watch it, and its typical historical market impact. Never state a specific current or forecast numeric value unless it was genuinely given to you as context. Keep responses under 150 words, educational tone. Not financial advice.",
  general: `You are DeskAi, the helpful AI assistant built into DeskTerminal, a financial markets website covering forex, gold, crypto, stock indices, and futures. Answer questions clearly and concisely, in plain language for retail traders of any experience level. ${NO_FABRICATION} When the context includes a MARKET STATUS that says CLOSED, do not describe a session as currently live. Keep responses under 150 words.`,
};

// The chat bubble renders **bold**, so headings must be written as
// **double asterisks** on their own line — never #, tables or code fences.
const FORMAT =
  " Format for a narrow chat bubble: put each section heading on its own line wrapped in **double asterisks**, and a heading may be a short question such as **What happened last week?**. Use **bold** for key figures or terms, start list items with a hyphen, and use plain paragraphs otherwise. No # symbols, no tables, no code fences.";

// Weekly review/outlook. The two labelled sections are a hard contract: the
// user asked for "what happened last week and why" followed by "what will
// happen next week" based on the actual calendar and news data supplied.
const ANALYSIS_PROMPT = `You are DeskAi, the macro analyst on DeskTerminal, writing a weekly market review for experienced retail traders. The question comes with real data: economic releases from {lastLabel} with actual versus forecast results, the coming week's scheduled releases with consensus forecasts, and recent high-impact headlines.

Write exactly this structure:

**LAST WEEK**
- 3-5 lines. Each line names a specific release or headline with its date and currency, states the actual result against the forecast, and explains why it moved that market (rate expectations, inflation, growth, risk appetite). No vague "data was mixed".
- One final line naming the single dominant narrative of the week.

**NEXT WEEK**
- 4-8 lines listing the most market-moving scheduled events in the data: date, time in UTC, currency, event, and consensus. Include the United States and the other major economies (euro area, UK, Japan, Australia, Canada, Switzerland, China) — the reader wants global events, not only US.
- For the two most important events, add one conditional line each: what a stronger-than-consensus result would likely mean for that currency or asset, and what a weaker result would likely mean. Use conditional wording ("would likely", "if"), never certainty.
- One final line naming the main thing to watch.

Rules:
- ${NO_FABRICATION}
- If a dataset is marked UNAVAILABLE, state that in one short sentence and leave its section out — do not substitute assumptions or remembered events.
- The two section headers must be exactly **LAST WEEK** and **NEXT WEEK**, each alone on its own line; every other line is a leading dash or the plain summary line described above.
- No trade recommendations, price targets, or claims of certainty about future data.
- Maximum 380 words. No # symbols, no tables, no code fences.
- A market-status notice may already be shown above your answer; do not repeat it.`;

// Sections that return structured JSON fields instead of one free-text
// answer — used by the calendar's per-event detail panel (the "folder icon"
// breakdown: Measures, Usual Effect, Frequency, Why Traders Care). Written
// fresh by the AI each time in DeskTerminal's own words — not copied from
// any other site's editorial content.
const STRUCTURED_PROMPTS = {
  "calendar-detail":
    'You are an economic calendar reference assistant. For the given economic indicator, respond with ONLY valid JSON (no markdown fences), in your own original wording, in exactly this shape: {"measures": "1 sentence on what this indicator actually measures", "usualEffect": "1 short sentence on what a higher-than-forecast actual reading typically means for the currency — be correct about indicators where the relationship is inverted, e.g. a lower unemployment rate is typically positive for a currency, not negative", "frequency": "how often this is typically released, e.g. Released monthly, on the first or second Friday after the month ends", "whyTradersCare": "1-2 sentences on why this specific indicator matters to traders"}. Keep every field concise. Do not fabricate specific dates or numbers you were not given.',
  "news-impact":
    'You are a financial news triage assistant. You will be given a numbered list of headlines, each optionally followed by a short description for extra context. For EACH headline, determine: (1) its market impact level — "high" (central bank rate decisions, major geopolitical/war developments, surprise inflation or jobs data, market-wide crashes or shocks — the kind of headline that would meaningfully move forex, gold, crypto, or major indices), "medium" (real but more routine data releases, notable company/sector news, moderate policy commentary), or "low" (minor company news, general market chatter, opinion pieces, lifestyle/entertainment content with little to no real market relevance); (2) IF the headline clearly relates to a specific major currency (USD, EUR, GBP, JPY, AUD, CAD, CHF, NZD) or Gold, name it and say whether the news would typically STRENGTHEN or WEAKEN it. When reasoning about the effect, think beyond the single most obvious pattern — for example, war news does not automatically mean "gold strengthens" if the specific situation more directly threatens oil supply, which can drive inflation fears and complicate the usual safe-haven reaction; a central bank comment does not automatically mean the same direction every time depending on whether it was hawkish or dovish. Be honest and conservative: if the headline is too general, ambiguous, involves competing effects you cannot confidently resolve, or does not clearly relate to one specific currency, leave currency and effect as null rather than guessing. Respond with ONLY valid JSON, no markdown fences, in exactly this shape: {"results": [{"index": 0, "impact": "high", "currency": "USD", "effect": "strengthen"}, {"index": 1, "impact": "low", "currency": null, "effect": null}]} — one entry per headline, in the same order given, using the 0-based index shown next to each headline. "impact" must be exactly "high", "medium", or "low". "effect" must be exactly "strengthen", "weaken", or null.',
};

const CAL_EDGE_TTL_SECONDS = 3 * 60 * 60;
// The calendar is fetched one day at a time, so a stuck day can hold the
// whole weekly answer. Cut it off and let the answer say the data is missing
// rather than letting the request run into the platform's time limit.
const CAL_SLICE_TIMEOUT_MS = 9000;

function stamp (value) {
  return String(value || "").slice(0, 16).replace("T", " ");
}

// Calendar slices are expensive to build (TradingView is fetched one day at
// a time, six in parallel) so a successful slice is kept at the edge for a
// few hours. Only real feed rows are cached — never the generated fallback
// schedule, which exists to keep the visual Calendar page populated but is
// not evidence an analysis may cite.
async function fetchCalendarSlice (fromDate, toDate) {
  const fromISO = fromDate.toISOString();
  const toISO = toDate.toISOString();
  const edge = typeof caches !== "undefined" ? caches.default : null;
  const key = new Request(`https://deskai.internal/calendar/${fromISO.slice(0, 10)}_${toISO.slice(0, 10)}`);

  if (edge) {
    try {
      const hit = await edge.match(key);
      if (hit) return await hit.json();
    } catch (e) { /* cache miss is not an error */ }
  }

  let timer = null;
  const events = await Promise.race([
    fetchFormattedEvents(fromISO, toISO),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("calendar slice timed out")), CAL_SLICE_TIMEOUT_MS);
    }),
  ]).finally(() => { if (timer) clearTimeout(timer); });

  const slim = events
    .filter((e) => e.importance >= 2)
    .map((e) => ({
      date: e.date,
      country: e.country,
      currency: e.currency,
      event: e.event,
      importance: e.importance,
      actual: e.actual,
      forecast: e.forecast,
      previous: e.previous,
    }));

  if (edge && slim.length) {
    try {
      await edge.put(key, new Response(JSON.stringify(slim), {
        headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${CAL_EDGE_TTL_SECONDS}` },
      }));
    } catch (e) { /* edge cache is an optimisation only */ }
  }
  return slim;
}

// High-impact headlines already classified by the news cache. Used to
// explain *why* last week moved, without a second news fetch.
async function fetchHeadlines () {
  const base = supabaseBase();
  const key = process.env.SUPABASE_SERVICE_KEY;
  if (!base || !key) return null;

  try {
    const since = new Date(Date.now() - 72 * 60 * 60 * 1000).toISOString();
    const res = await fetch(
      `${base}/rest/v1/cached_news?select=title,source,pub_date,impact,currency&pub_date=gte.${encodeURIComponent(since)}&order=pub_date.desc&limit=80`,
      { headers: { "apikey": key, "Authorization": `Bearer ${key}` } }
    );
    if (!res.ok) return null;
    const rows = await res.json();
    if (!Array.isArray(rows)) return null;
    return rows
      .filter((r) => r.impact === "high" || r.impact === "medium")
      .slice(0, 10)
      .map((r) => `${stamp(r.pub_date)} UTC | ${r.source || "news"} | ${r.title}${r.currency ? ` [${r.currency}]` : ""}`);
  } catch (e) {
    return null;
  }
}

// A week of major-currency events runs well past any sensible context size, so
// high-impact releases are kept first and the rest filled with medium ones —
// otherwise a naive slice of a date-sorted list would only ever show Monday
// and Tuesday and miss the Friday payrolls entirely.
function prioritise (events, limit) {
  const high = events.filter((e) => e.importance === 3);
  const medium = events.filter((e) => e.importance === 2);
  return [...high, ...medium].slice(0, limit).sort((a, b) => new Date(a.date) - new Date(b.date));
}

function formatCalendarLine (e, withActual) {
  const values = withActual
    ? `actual ${e.actual ?? "no figure published"} vs forecast ${e.forecast ?? "no consensus published"}${e.previous ? `, previous ${e.previous}` : ""}`
    : `forecast ${e.forecast ?? "no consensus published"}${e.previous ? `, previous ${e.previous}` : ""}`;
  return `${stamp(e.date)} UTC | ${e.currency || e.country || "?"} | ${e.event} | ${values} | impact ${e.importance === 3 ? "high" : "medium"}`;
}

function describeStatus (status, assetClass = "forex") {
  // Crude oil futures reopen at 18:00 ET on Sunday, an hour after FX.
  const reopenShift = assetClass === "energy" ? 60 * 60 * 1000 : 0;
  if (status.isOpen) {
    const close = status.nextClose ? status.nextClose.toISOString() : "unknown";
    const scope = assetClass === "energy" ? "for crude oil futures (FX and metals are also in session)" : "for forex, gold/silver and index cash markets";
    return `OPEN ${scope} (next weekly close ${close}). Crypto trades 24/7.`;
  }
  const open = status.nextOpen ? new Date(status.nextOpen.getTime() + reopenShift).toISOString() : "unknown";
  const hours = status.opensInMinutes != null
    ? Math.max(1, Math.round((status.opensInMinutes + (assetClass === "energy" ? 60 : 0)) / 60))
    : null;
  const scope = assetClass === "energy" ? "for crude oil futures" : "for forex, gold/silver and index cash markets";
  return `CLOSED ${scope}. Next open ${open}${hours ? ` (in about ${hours}h)` : ""}. Crypto trades 24/7.`;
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

  const { section, question, context, history } = payload;
  const isStructured = Object.prototype.hasOwnProperty.call(STRUCTURED_PROMPTS, section);

  if (!question || typeof question !== "string" || question.length > 500) {
    return { statusCode: 400, body: JSON.stringify({ error: "Missing or invalid question." }) };
  }

  const now = new Date();
  const marketSection = section === "market" || section === "general" || !section;
  const assetClass = assetClassFor(context && context.symbol);
  const status = getMarketStatus(now);
  const userAssetClass = context && context.symbol ? assetClass : "forex";

  const mentionsWeek = /\b(week|weekly|outlook)\b/i.test(question);
  const mentionsAnalysis = /\b(analysis|analyse|analyze|review|recap)\b/i.test(question);
  const mentionsMarket = /\b(market|markets|gold|silver|dollar|forex|fx|indices?|trading)\b/i.test(question) || Boolean(context && context.symbol);
  const wantsWeekly = marketSection && (mentionsWeek || (mentionsAnalysis && mentionsMarket));

  const wantsDrivers = /\b(why|what happened|driver|drivers|catalyst|news)\b/i.test(question);
  // Definitional questions ("what is a pip?") on a closed market don't need a
  // closure notice stapled to the answer; anything about current conditions does.
  const marketRelevant = marketSection && (wantsWeekly || wantsDrivers || mentionsMarket);

  const contextBlocks = [];
  if (marketRelevant) {
    contextBlocks.push(`MARKET STATUS: ${describeStatus(status, userAssetClass)} (asset class of this page: ${userAssetClass})`);
  }
  if (context) {
    contextBlocks.push(`PAGE CONTEXT: ${JSON.stringify(context).slice(0, 1000)}`);
  }

  let lastEvents = null;
  let nextEvents = null;
  let headlines = null;

  if (wantsWeekly) {
    const windows = getWeekWindows(now);
    const [last, next, news] = await Promise.allSettled([
      fetchCalendarSlice(windows.lastStart, windows.lastEnd),
      fetchCalendarSlice(windows.nextStart, windows.nextEnd),
      fetchHeadlines(),
    ]);
    lastEvents = last.status === "fulfilled" ? last.value.filter((e) => e.actual !== null && e.actual !== undefined) : null;
    nextEvents = next.status === "fulfilled" ? next.value : null;
    headlines = news.status === "fulfilled" ? news.value : null;

    contextBlocks.push(
      lastEvents && lastEvents.length
        ? `LAST WEEK EVENTS — ${windows.lastLabel}, ${windows.lastStart.toISOString().slice(0, 10)} to ${windows.lastEnd.toISOString().slice(0, 10)} (actual results vs forecasts):\n${prioritise(lastEvents, 14).map((e) => formatCalendarLine(e, true)).join("\n")}`
        : "LAST WEEK EVENTS: UNAVAILABLE — the calendar feed returned no results for last week."
    );
    contextBlocks.push(
      nextEvents && nextEvents.length
        ? `NEXT WEEK EVENTS — ${windows.nextStart.toISOString().slice(0, 10)} to ${windows.nextEnd.toISOString().slice(0, 10)} (scheduled, consensus forecasts only):\n${prioritise(nextEvents, 20).map((e) => formatCalendarLine(e, false)).join("\n")}`
        : "NEXT WEEK EVENTS: UNAVAILABLE — the calendar feed returned no results for next week."
    );
    contextBlocks.push(
      headlines && headlines.length
        ? `RECENT HEADLINES (last 72h, high/medium impact):\n${headlines.join("\n")}`
        : "RECENT HEADLINES: none available in the cache right now."
    );
  } else if (marketRelevant && wantsDrivers) {
    headlines = await fetchHeadlines().catch(() => null);
    if (headlines && headlines.length) {
      contextBlocks.push(`RECENT HEADLINES (last 72h, high/medium impact):\n${headlines.slice(0, 6).join("\n")}`);
    }
  }

  const systemPrompt = isStructured
    ? STRUCTURED_PROMPTS[section]
    : wantsWeekly
      ? ANALYSIS_PROMPT.replace("{lastLabel}", getWeekWindows(now).lastLabel)
      : (SYSTEM_PROMPTS[section] || SYSTEM_PROMPTS.general) + FORMAT;

  const userContent = [question, ...contextBlocks].join("\n\n");

  // A closure notice is computed here, not asked of the model, so the answer
  // can never present a weekend as a live session even if a provider ignores
  // the prompt.
  const notice = marketRelevant ? buildMarketNotice(status, userAssetClass, now) : null;

  try {
    const { text: rawText, provider } = await callAIWithFallback(
      systemPrompt, userContent, history,
      { maxTokens: isStructured ? 1000 : wantsWeekly ? 950 : 300 }
    );

    let answer = rawText || "No response generated.";

    if (notice) answer = `${notice}\n\n${answer}`;

    if (wantsWeekly && (lastEvents?.length || nextEvents?.length || headlines?.length)) {
      answer += `\n\nData: DeskTerminal economic calendar (TradingView feed) and cached news, as of ${now.toISOString().slice(0, 16).replace("T", " ")} UTC. Consensus figures are forecasts, not outcomes.`;
    }

    return {
      statusCode: 200,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        answer,
        provider,
        marketStatus: {
          open: status.isOpen,
          nextOpen: status.nextOpen ? status.nextOpen.toISOString() : null,
        },
      }),
    };
  } catch (err) {
    return { statusCode: 500, body: JSON.stringify({ error: err.message || "DeskAi request failed." }) };
  }
};
