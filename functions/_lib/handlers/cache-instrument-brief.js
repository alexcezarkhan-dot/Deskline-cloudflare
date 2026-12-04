// DeskTerminal — scheduled instrument brief generation (instrument SEO Task 2)
// -----------------------------------------------------------------------
// Called by .github/workflows/cache-instrument-briefs.yml once an hour, one
// request per instrument. It reuses exactly the data the pages render (the
// shared quote feed, the Yahoo daily series and DeskTerminal's own published
// headlines) and stores the AI brief in Supabase for the render route.
//
// Protected: requires BRIEF_TOKEN in the Cloudflare environment and an
// Authorization: Bearer header from the workflow. Generation is never
// triggerable from a public page parameter, as the report requires.

import "../../../assets/instruments-data.js";
import { loadQuotes } from "./market-quotes.js";
import { computeTechnicals } from "../../api/instrument-technicals.js";
import { generateBrief } from "../instrument-brief.js";
import { readNewsPosts, pickNews } from "./render-instrument.js";

const INSTRUMENTS = globalThis.INSTRUMENTS || {};

// Dashboard copy/paste routinely carries a trailing newline (or surrounding
// quotes) into a secret. Compare the meaningful characters only.
function normalizeSecret (value) {
  return String(value || "").trim().replace(/^["']|["']$/g, "");
}

// Short non-reversible fingerprint used only in the 401 body so a mismatched
// secret can be diagnosed from the workflow log without printing either value.
function tag (value) {
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

function json (statusCode, payload) {
  return {
    statusCode,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    body: JSON.stringify(payload),
  };
}

export async function handler (event) {
  if (event.httpMethod !== "POST") {
    return json(405, { error: "Method Not Allowed" });
  }

  const token = normalizeSecret(process.env.BRIEF_TOKEN);
  if (!token) {
    return json(503, { error: "BRIEF_TOKEN is not configured in the Cloudflare environment." });
  }
  const auth = (event.headers && (event.headers.authorization || event.headers.Authorization)) || "";
  const presented = normalizeSecret(auth.replace(/^Bearer\s+/i, ""));
  if (presented !== token) {
    return json(401, { error: "Unauthorized", tokenLength: token.length, presentedLength: presented.length, tokenTag: tag(token), presentedTag: tag(presented) });
  }

  const params = event.queryStringParameters || {};
  const key = String(params.key || "").toLowerCase();
  const inst = INSTRUMENTS[key];
  if (!inst) {
    return json(400, { error: "Unknown instrument key.", keys: Object.keys(INSTRUMENTS) });
  }

  const startedAt = Date.now();
  const force = params.force === "1";

  const [quotesPayload, technicals, posts] = await Promise.all([
    loadQuotes().catch(() => null),
    computeTechnicals(key).catch(() => null),
    readNewsPosts().catch(() => []),
  ]);

  const quotes = (quotesPayload && quotesPayload.quotes) || {};
  let quote = quotes[inst.tvSymbol] || null;
  if (!quote && technicals && Number.isFinite(technicals.refPrice)) {
    quote = {
      price: technicals.refPrice,
      changePct: null,
      high: technicals.sessionHigh,
      low: technicals.sessionLow,
      time: Math.floor(Date.parse(technicals.updatedAt) / 1000) || null,
    };
  }
  if (!quote || !Number.isFinite(quote.price)) {
    return json(503, { key, error: "No quote is available for this instrument right now." });
  }

  const headlines = pickNews(posts, inst).map((p) => p.title);
  const result = await generateBrief({
    key,
    inst: { ...inst, key },
    quote,
    technicals,
    headlines,
    force,
  });

  if (!result) {
    return json(502, { key, error: "Brief generation failed. Check the function logs and the AI provider keys." });
  }

  const generatedAt = Date.parse(result.generatedAt);
  const wasFresh = !force && Number.isFinite(generatedAt) && generatedAt < startedAt - 2000;

  return json(200, {
    key,
    status: wasFresh ? "already-fresh" : "generated",
    provider: result.provider,
    sentiment: result.sentiment,
    trend: result.trend,
    generatedAt: result.generatedAt,
  });
}
