// DeskTerminal — Dynamic sitemap
// -----------------------------------------------------------------------
// The static sitemap.xml lists every hand-built page. This handler serves
// that exact file and appends one entry per published newsroom story, so
// search engines discover new articles as soon as they go live — without
// anyone editing XML by hand. If the database is unreachable the static
// sitemap is served unchanged.

import { queryNews } from "../news-store.js";

function escapeXml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function lastmod(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  return d.toISOString().slice(0, 10);
}

export async function handler (event, context) {
  let xml;
  try {
    const res = await context.env.ASSETS.fetch(new URL("/sitemap.xml", context.request.url));
    if (!res.ok) throw new Error(`static sitemap returned ${res.status}`);
    xml = await res.text();
  } catch (err) {
    return context.next();
  }

  let entries = "";
  try {
    const rows = await queryNews(context, { limit: 5000 });
    entries = rows
      .filter((r) => r && r.slug)
      .map((r) => {
        const mod = lastmod(r.published_at);
        return `<url>\n<loc>https://deskterminal.com/news/${escapeXml(encodeURIComponent(r.slug))}</loc>\n` +
          (mod ? `<lastmod>${mod}</lastmod>\n` : "") +
          `<changefreq>daily</changefreq>\n<priority>0.7</priority>\n</url>`;
      })
      .join("\n");
  } catch (err) {
    // Serve the static sitemap rather than a broken one.
  }

  if (entries) xml = xml.replace("</urlset>", entries + "\n</urlset>");

  return {
    statusCode: 200,
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
      "Cache-Control": "public, max-age=300, s-maxage=900",
    },
    body: xml,
  };
}