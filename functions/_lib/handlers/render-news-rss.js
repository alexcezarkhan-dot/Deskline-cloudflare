// DeskTerminal — News RSS feed
// -----------------------------------------------------------------------
// /news/rss.xml is generated from the same Supabase news_posts table the
// news pages read, so a published story appears the moment it goes live.
// Newest first, up to 100 items; pubDate is the original publish time
// (created_at, falling back to published_at for older rows).

import { supabaseBase } from "../supabase.js";
import { absoluteProxiedImage } from "../news-image.js";

const FEED_URL = "https://deskterminal.com/news/rss.xml";
const SITE_URL = "https://deskterminal.com";
const MAX_ITEMS = 100;

const CATEGORY_LABELS = {
  hot: "Hot Stories",
  general: "Latest News",
  fundamental: "Fundamental Analysis",
  technical: "Technical Analysis",
  education: "Educational News",
  bonus: "Forex Bonuses",
};
const LEGACY_LABELS = {
  wire: "Latest News",
  analysis: "Technical Analysis",
  industry: "Latest News",
};

function escapeXml(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function sectionLabel(category) {
  return CATEGORY_LABELS[category] || LEGACY_LABELS[category] || "Latest News";
}

function rfc822(value) {
  const d = new Date(value);
  if (isNaN(d.getTime())) return "";
  return d.toUTCString();
}

function storyUrl(slug) {
  return `${SITE_URL}/news/${encodeURIComponent(String(slug))}`;
}

export async function handler(event, context) {
  const base = supabaseBase();
  const key = process.env.SUPABASE_ANON_KEY || (context.env && context.env.SUPABASE_ANON_KEY);

  let rows = [];
  if (base && key) {
    try {
      const res = await fetch(
        `${base}/rest/v1/news_posts?select=slug,title,description,category,image_url,published_at,created_at&status=eq.published&order=published_at.desc&limit=${MAX_ITEMS}`,
        { headers: { apikey: key, Authorization: `Bearer ${key}` } }
      );
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data)) rows = data;
      }
    } catch (err) {
      rows = [];
    }
  }

  const items = rows
    .filter((r) => r && r.slug && r.title && String(r.title).trim())
    .map((r) => ({
      slug: r.slug,
      title: String(r.title).replace(/\s+/g, " ").trim(),
      description: String(r.description || "").replace(/\s+/g, " ").trim(),
      category: r.category,
      image: absoluteProxiedImage(
        /^https?:\/\//i.test(String(r.image_url || "")) ? String(r.image_url) : "",
        800
      ),
      date: new Date(r.created_at || r.published_at),
      modified: new Date(r.published_at || r.created_at),
    }))
    .filter((it) => !isNaN(it.date.getTime()))
    .slice(0, MAX_ITEMS);

  const lastBuild = items.length
    ? items.reduce((a, b) => (b.modified.getTime() > a.modified.getTime() ? b : a)).modified
    : new Date();

  const itemXml = items
    .map((it) => {
      const link = storyUrl(it.slug);
      const lines = [
        "<item>",
        `<title>${escapeXml(it.title)}</title>`,
        `<link>${escapeXml(link)}</link>`,
        `<guid isPermaLink="true">${escapeXml(link)}</guid>`,
        `<pubDate>${rfc822(it.date)}</pubDate>`,
        `<category>${escapeXml(sectionLabel(it.category))}</category>`,
        `<description>${escapeXml(it.description)}</description>`,
      ];
      if (it.image) {
        lines.push(`<enclosure url="${escapeXml(it.image)}" type="image/webp" length="0"/>`);
        lines.push(`<media:content url="${escapeXml(it.image)}" medium="image"/>`);
      }
      lines.push("</item>");
      return lines.join("\n");
    })
    .join("\n");

  const xml =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/" xmlns:atom="http://www.w3.org/2005/Atom">\n` +
    `<channel>\n` +
    `<title>DeskTerminal News</title>\n` +
    `<link>${SITE_URL}/news</link>\n` +
    `<atom:link href="${FEED_URL}" rel="self" type="application/rss+xml"/>\n` +
    `<description>Forex, gold, crypto and stock market news from the DeskTerminal newsroom.</description>\n` +
    `<language>en</language>\n` +
    `<lastBuildDate>${rfc822(lastBuild)}</lastBuildDate>\n` +
    (itemXml ? itemXml + "\n" : "") +
    `</channel>\n` +
    `</rss>\n`;

  return new Response(xml, {
    status: 200,
    headers: {
      "Content-Type": "application/rss+xml; charset=utf-8",
      "Cache-Control": "public, max-age=60",
    },
  });
}
