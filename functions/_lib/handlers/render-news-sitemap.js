// DeskTerminal — Google News sitemap (/news-sitemap.xml)
// Stories from the last 48 hours only, Google News format. No images are
// exposed here (checked 2026-12-21); the only change in the Supabase
// egress migration is the read source: news-store (D1 primary, Supabase
// fallback, snapshot last resort) instead of direct Supabase REST, so the
// sitemap stays populated during a Supabase 402.

import { queryNews } from "../news-store.js";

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

function publicationDate(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  return d.toISOString().replace(/\.\d{3}Z$/, "+00:00");
}

export async function handler(event, context) {
  const now = Date.now();
  const cutoff = now - MAX_AGE_HOURS * 3600 * 1000;

  let entries = "";
  try {
    const rows = await queryNews(context, { limit: 1000 });
    entries = rows
      .filter((r) => r && r.slug && r.title && cleanTitle(r.title))
      .map((r) => ({
        slug: r.slug,
        title: cleanTitle(r.title),
        published: new Date(r.created_at || r.published_at),
      }))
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
  } catch (err) {
    // Serve a valid empty sitemap rather than a broken one.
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
      "Cache-Control": "public, max-age=60, s-maxage=300",
    },
    body: xml,
  };
}
