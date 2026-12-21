// DeskTerminal News Feed — reads the wire-headline cache.
// MIGRATION (2026-12-21): reads cached_news via news-store (D1 primary,
// Supabase fallback) so the feed survives a Supabase 402. Response shape
// is unchanged. Wire images are external source URLs (not Supabase), so
// no image rewriting is needed here.

import { queryCachedNews } from "../news-store.js";

export async function handler(event, context) {
  const filterParam = (event.queryStringParameters && event.queryStringParameters.filter) || "";
  const keywords = filterParam.split(",").map((k) => k.trim().toLowerCase()).filter(Boolean);

  const rows = await queryCachedNews(context, 100);
  let items = rows.map((r) => ({
    title: r.title, link: r.link, pubDate: r.pub_date,
    source: r.source, description: r.description || "", image: r.image || "",
    impact: r.impact || null, currency: r.currency || null, effect: r.effect || null,
  }));

  if (keywords.length) {
    items = items.filter((item) => {
      const title = item.title.toLowerCase();
      return keywords.some((kw) => title.includes(kw));
    });
    items = items.slice(0, 12);
  } else {
    items = items.slice(0, 60);
  }

  return {
    statusCode: 200,
    headers: { "Cache-Control": "public, max-age=30" },
    body: JSON.stringify({ items }),
  };
}
