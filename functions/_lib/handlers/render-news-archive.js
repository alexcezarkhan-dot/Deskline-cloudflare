// DeskTerminal — Server-rendered News Archive
// -----------------------------------------------------------------------
// /news/archive lists every published story with plain <a href> pagination
// and per-desk filters so older stories are never orphaned behind the
// "Load more" button. Reads the static template from the asset store and
// injects crawlable markup; reads published rows from Supabase.

import { supabaseBase } from "../supabase.js";

const PER_PAGE = 40;
const MAX_ROWS = 1000;

const SECTION_LABELS = {
  hot: "Hot Stories",
  general: "Latest News",
  fundamental: "Fundamental Analysis",
  technical: "Technical Analysis",
  education: "Educational News",
  bonus: "Forex Bonuses",
};

function isLatest(p) {
  return p.category !== "education" && p.category !== "bonus";
}

function isHot(p) {
  if (!isLatest(p)) return false;
  return p.category === "hot" || !!p.featured || !!p.breaking;
}

const DESKS = {
  latest: { label: "Latest News", test: isLatest },
  hot: { label: "Hot Stories", test: isHot },
  fundamental: { label: "Fundamental Analysis", test: (p) => p.category === "fundamental" },
  technical: { label: "Technical Analysis", test: (p) => p.category === "technical" },
  education: { label: "Educational News", test: (p) => p.category === "education" },
  bonus: { label: "Forex Bonuses", test: (p) => p.category === "bonus" },
};

function escapeHtml(str) {
  if (str === null || str === undefined) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fullDate(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}

function archiveUrl(desk, page) {
  const params = new URLSearchParams();
  if (desk) params.set("desk", desk);
  if (page && page > 1) params.set("page", String(page));
  const qs = params.toString();
  return "/news/archive" + (qs ? "?" + qs : "");
}

function renderRow(post, desk) {
  const slug = post.slug || post.id;
  if (!slug || !post.title) return "";
  const href = `/news/${encodeURIComponent(String(slug))}`;
  const desc = String(post.description || "");
  const snippet = desc ? `<p class="ff-snippet">${escapeHtml(desc.slice(0, 160))}${desc.length > 160 ? "…" : ""}</p>` : "";
  const label = desk === "hot" ? "Hot Stories" : (SECTION_LABELS[post.category] || "Latest News");
  const labelHtml = desk === "hot" ? `<span class="arc-badge">${escapeHtml(label)}</span>` : `<span>${escapeHtml(label)}</span>`;
  const date = fullDate(post.published_at);
  return `<li class="ff-row">` +
    `<div class="ff-body">` +
      `<a class="ff-title" href="${escapeHtml(href)}">${escapeHtml(post.title)}</a>` +
      `<div class="ff-meta">${labelHtml}` +
        (date ? `<span class="ff-sep">|</span><span>${escapeHtml(date)}</span>` : "") +
      `</div>` +
      snippet +
    `</div>` +
  `</li>`;
}

function renderPager(desk, page, totalPages) {
  if (totalPages <= 1) return "";
  const parts = [];
  if (page > 1) parts.push(`<a href="${escapeHtml(archiveUrl(desk, page - 1))}" rel="prev">← Previous</a>`);
  else parts.push(`<span class="is-disabled">← Previous</span>`);

  const pages = new Set([1, totalPages, page - 1, page, page + 1]);
  const list = [...pages].filter((n) => n >= 1 && n <= totalPages).sort((a, b) => a - b);
  let last = 0;
  for (const n of list) {
    if (n - last > 1) parts.push(`<span class="is-disabled">…</span>`);
    if (n === page) parts.push(`<span aria-current="page">${n}</span>`);
    else parts.push(`<a href="${escapeHtml(archiveUrl(desk, n))}">${n}</a>`);
    last = n;
  }

  if (page < totalPages) parts.push(`<a href="${escapeHtml(archiveUrl(desk, page + 1))}" rel="next">Next →</a>`);
  else parts.push(`<span class="is-disabled">Next →</span>`);
  return `<nav class="arc-pager" aria-label="Archive pages">${parts.join("")}</nav>`;
}

export async function handler (event, context) {
  const requestUrl = new URL(context.request.url);

  let htmlContent;
  try {
    const assetRes = await context.env.ASSETS.fetch(new URL("/news/archive/index.html", requestUrl.origin));
    if (!assetRes.ok) throw new Error(`static asset returned ${assetRes.status}`);
    htmlContent = await assetRes.text();
  } catch (err) {
    return context.next();
  }

  const deskParam = (requestUrl.searchParams.get("desk") || "").toLowerCase();
  const desk = DESKS[deskParam] ? deskParam : "";
  const rawPage = parseInt(requestUrl.searchParams.get("page") || "1", 10);
  const page = isFinite(rawPage) && rawPage > 0 ? Math.min(rawPage, 10000) : 1;

  const supabaseUrl = supabaseBase();
  const anonKey = process.env.SUPABASE_ANON_KEY;
  let stories = [];
  if (supabaseUrl && anonKey) {
    try {
      const headers = { apikey: anonKey, Authorization: `Bearer ${anonKey}` };
      const select = "select=id,slug,title,description,category,published_at,featured,breaking&status=eq.published&order=published_at.desc";
      // Page through every published row so stories past the first 1,000
      // stay reachable by archive links.
      for (let offset = 0; offset < 50000; offset += MAX_ROWS) {
        const res = await fetch(`${supabaseUrl}/rest/v1/news_posts?${select}&limit=${MAX_ROWS}&offset=${offset}`, { headers });
        if (!res.ok) break;
        const rows = await res.json();
        if (!Array.isArray(rows) || !rows.length) break;
        stories = stories.concat(rows.filter((r) => r && r.title && (r.slug || r.id)));
        if (rows.length < MAX_ROWS) break;
      }
      stories.sort((a, b) => new Date(b.published_at || 0) - new Date(a.published_at || 0));
    } catch (err) {
      // Fall through to the honest empty state below.
    }
  }

  const filtered = desk ? stories.filter(DESKS[desk].test) : stories;
  const total = filtered.length;
  const totalPages = Math.max(1, Math.ceil(total / PER_PAGE));
  const safePage = Math.min(page, totalPages);
  const start = (safePage - 1) * PER_PAGE;
  const pageRows = filtered.slice(start, start + PER_PAGE);
  const deskLabel = desk ? DESKS[desk].label : "All stories";

  const canonicalPath = archiveUrl(desk, safePage > 1 ? safePage : 0);
  const canonical = `https://deskterminal.com${canonicalPath}`;

  let archiveHtml;
  if (pageRows.length) {
    const heading = desk ? `${deskLabel} — archive` : "All stories";
    archiveHtml =
      `<section class="ff-panel" aria-labelledby="archiveListTitle">` +
        `<header class="ff-panel-head"><h2 id="archiveListTitle">${escapeHtml(heading)}</h2>` +
        `<span class="ff-stamp">${total} ${total === 1 ? "story" : "stories"}</span></header>` +
        `<ul class="ff-list" id="newsArchiveList">${pageRows.map((p) => renderRow(p, desk)).join("")}</ul>` +
        renderPager(desk, safePage, totalPages) +
      `</section>`;
  } else {
    archiveHtml = `<section class="ff-panel"><div class="ff-empty">No stories in ${escapeHtml(deskLabel)} yet. <a href="/news/archive">See all stories</a> or <a href="/news">return to the newsroom</a>.</div></section>`;
  }

  const summary = total
    ? `${deskLabel}: showing ${start + 1}–${start + pageRows.length} of ${total} published ${total === 1 ? "story" : "stories"}, newest first. <a href="/news">Back to the newsroom</a>.`
    : `No published stories found. <a href="/news">Back to the newsroom</a>.`;

  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "CollectionPage",
    name: desk ? `${deskLabel} — DeskTerminal News Archive` : "DeskTerminal News Archive",
    url: canonical,
    isPartOf: { "@id": "https://deskterminal.com/#website" },
    mainEntity: {
      "@type": "ItemList",
      itemListElement: pageRows.map((p, i) => ({
        "@type": "ListItem",
        position: start + i + 1,
        url: `https://deskterminal.com/news/${encodeURIComponent(String(p.slug || p.id))}`,
        name: p.title,
      })),
    },
  };

  htmlContent = htmlContent
    .replace("<!--SSR_ARCHIVE-->", () => archiveHtml)
    .replace("<!--SSR_ARCHIVE_CANONICAL-->", () => `<script type="application/ld+json">${JSON.stringify(jsonLd)}</script>`)
    .replace(/<p class="arc-summary" id="archiveSummary">[\s\S]*?<\/p>/, () => `<p class="arc-summary" id="archiveSummary">${summary}</p>`)
    .replace('href="https://deskterminal.com/news/archive"', `href="${escapeHtml(canonical)}"`)
    .replace('content="https://deskterminal.com/news/archive"', `content="${escapeHtml(canonical)}"`);

  // Mark the active desk tab.
  htmlContent = htmlContent.replace(/\s+aria-current="page"/, "");
  const activeHref = escapeHtml(archiveUrl(desk, 0));
  htmlContent = htmlContent.replace(`<a href="${activeHref}">`, `<a href="${activeHref}" aria-current="page">`);

  return {
    statusCode: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "public, max-age=30",
    },
    body: htmlContent,
  };
}
