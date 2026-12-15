// DeskTerminal — Google News sitemap
// -----------------------------------------------------------------------
// Serves /news-sitemap.xml: a Google News sitemap listing only stories
// published in the last 48 hours, in the format Google asks news
// publishers to use (news:name, news:language, news:publication_date,
// news:title). It reads the SAME story source as the regular sitemap
// (render-sitemap.js): the public.news_posts table in Supabase, rows with
// status = 'published', newest first.
//
// The file is generated on every request, so a story appears in it the
// moment it is published — nobody uploads or rebuilds anything by hand.
// If the database is unreachable the handler serves a valid but empty
// sitemap rather than an error, so Google never sees a broken file.
//
// Google News sitemap rules (Google Search Central):
//   - Only articles created in the last two days.
//   - <news:name> must exactly match the name as it appears on the
//     articles: DeskTerminal.
//   - <news:language> is an ISO 639 code: en.
//   - <news:publication_date> is the ORIGINAL publication date and time
//     in W3C format. news_posts stores created_at (first insert, never
//     changed by edits) alongside published_at, so edits do not reset the
//     original publish time; published_at is only the fallback when
//     created_at is missing.
//   - <news:title> must exactly match the article's headline.
//   - At most 1,000 <news:news> entries per file.

import { supabaseBase } from "../supabase.js";

const MAX_AGE_HOURS = 48;
const MAX_URLS = 1000;
const PUBLICATION_NAME = "DeskTerminal";
const LANGUAGE = "en";

function escapeXml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function cleanTitle(value) {
  return String(value).replace(/\s+/g, " ").trim();
}

// "2026-12-01T10:32:00.000Z" -> "2026-12-01T10:32:00+00:00" (W3C format).
function publicationDate(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  return d.toISOString().replace(/\.\d{3}Z$/, "+00:00");
}

export async function handler(event, context) {
  const base = supabaseBase();
  const key = process.env.SUPABASE_ANON_KEY || (context.env && context.env.SUPABASE_ANON_KEY);
  const now = Date.now();
  const cutoff = now - MAX_AGE_HOURS * 3600 * 1000;

  let entries = "";
  if (base && key) {
    try {
      const res = await fetch(
        `${base}/rest/v1/news_posts?select=slug,title,published_at,created_at&status=eq.published&order=published_at.desc&limit=1000`,
        { headers: { apikey: key, Authorization: `Bearer ${key}` } }
      );
      const rows = res.ok ? await res.json() : [];
      if (Array.isArray(rows)) {
        entries = rows
          .filter((r) => r && r.slug && r.title && cleanTitle(r.title))
          .map((r) => ({
            slug: r.slug,
            title: cleanTitle(r.title),
            published: new Date(r.created_at || r.published_at),
          }))
          // Last 48 hours only, and never a future-dated story.
          .filter(
            (a) =>
              !isNaN(a.published.getTime()) &&
              a.published.getTime() <= now &&
              a.published.getTime() >= cutoff
          )
          .slice(0, MAX_URLS)
          .map((a) => {
            return (
              `<url>\n<loc>https://deskterminal.com/news/${escapeXml(encodeURIComponent(a.slug))}</loc>\n` +
              `<news:news>\n<news:publication>\n<news:name>${PUBLICATION_NAME}</news:name>\n` +
              `<news:language>${LANGUAGE}</news:language>\n</news:publication>\n` +
              `<news:publication_date>${publicationDate(a.published.toISOString())}</news:publication_date>\n` +
              `<news:title>${escapeXml(a.title)}</news:title>\n</news:news>\n</url>`
            );
          })
          .join("\n");
      }
    } catch (err) {
      // Serve a valid empty sitemap rather than a broken one.
    }
  }

  const xml =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:news="http://www.google.com/schemas/sitemap-news/0.9">\n` +
    (entries ? entries + "\n" : "") +
    `</urlset>\n`;

  return {
    statusCode: 200,
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
      // News changes fast: keep the edge cache short.
      "Cache-Control": "public, max-age=60, s-maxage=300",
    },
    body: xml,
  };
}
