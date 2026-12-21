// Public news list JSON — /api/news-list?limit=60&offset=0
// Replaces the browser's direct Supabase query in assets/news.js
// loadAdminPosts(), so visitors' browsers never touch Supabase either.
// Response shape matches the old PostgREST rows exactly.

import { queryNews } from "../news-store.js";

export async function handler(event, context) {
  const q = event.queryStringParameters || {};
  const limit = Math.min(Math.max(parseInt(q.limit || "60", 10) || 60, 1), 200);
  const offset = Math.max(parseInt(q.offset || "0", 10) || 0, 0);
  const rows = await queryNews(context, { limit, offset });
  return {
    statusCode: 200,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "public, max-age=30",
    },
    body: JSON.stringify(rows.map((r) => ({
      id: r.id, slug: r.slug, title: r.title, description: r.description,
      category: r.category, source_name: r.source_name, source_url: r.source_url,
      image_url: r.image_url, impact: r.impact, currency: r.currency,
      effect: r.effect, featured: !!r.featured, breaking: !!r.breaking,
      published_at: r.published_at,
    }))),
  };
}
