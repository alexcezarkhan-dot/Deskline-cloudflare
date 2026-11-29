// DeskTerminal — Server-rendered News page
// -----------------------------------------------------------------------
// News content comes only from the newsroom: published news_posts rows are
// rendered as crawlable cards in the initial HTML, exactly like the client
// build. The external wire cache is deliberately not read any more, so a
// crawler sees the same stories a visitor does.
//
// This function reads the REAL news.html file directly from the static
// asset store rather than keeping a duplicate copy that could drift.

function escapeHtml(str) {
  if (str === null || str === undefined) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// The card meta prints "1 hr 29 min ago", matching news.js metaAgo().
function metaAgo(iso) {
  if (!iso) return "";
  const then = new Date(iso).getTime();
  if (isNaN(then)) return "";
  const min = Math.max(0, Math.floor((Date.now() - then) / 60000));
  if (min < 1) return "just now";
  if (min < 60) return min + " min ago";
  const hrs = Math.floor(min / 60), rem = min % 60;
  if (hrs < 3) return hrs + " hr" + (rem ? " " + rem + " min" : "") + " ago";
  if (hrs < 24) return hrs + " hr ago";
  const days = Math.floor(hrs / 24);
  return days + (days === 1 ? " day ago" : " days ago");
}

import { supabaseBase } from "../supabase.js";

const DESK_ORDER = ["hot", "fundamental", "analysis", "industry", "education", "bonus"];
const DESK_LABELS = {
  hot: "Hot Stories",
  fundamental: "Fundamental News",
  analysis: "Analysis",
  industry: "Forex Industry",
  education: "Education",
  bonus: "Forex Bonus",
};

function storyPath(post) {
  const key = post.slug || post.id;
  return key ? `/news/${encodeURIComponent(String(key))}` : "";
}

// Mirrors the client's ff-card markup so the pre-JS paint already has the
// finished layout, and every story is a real crawlable link to its article.
function renderStoryCard(post) {
  const href = storyPath(post);
  if (!href) return "";
  const thumb = post.image_url
    ? `<img class="ff-thumb" src="${escapeHtml(post.image_url)}" alt="" loading="lazy" referrerpolicy="no-referrer">`
    : `<span class="ff-thumb is-blank" aria-hidden="true"></span>`;
  return `<article class="ff-card">${thumb}` +
    `<div class="ff-card-body">` +
      (post.breaking ? `<span class="ff-badge">Breaking</span>` : "") +
      `<a class="ff-title" href="${escapeHtml(href)}">${escapeHtml(post.title)}</a>` +
      `<div class="ff-meta">From <span class="ff-source">DeskTerminal</span><span class="ff-sep">|</span><time datetime="${escapeHtml(post.published_at || "")}">${escapeHtml(metaAgo(post.published_at))}</time></div>` +
      (post.description
        ? `<p class="ff-snippet">${escapeHtml(String(post.description).slice(0, 160))}${String(post.description).length > 160 ? "…" : ""}</p>`
        : "") +
    `</div>` +
  `</article>`;
}

function renderDesks(stories) {
  return DESK_ORDER.map((desk) => {
    const posts = stories.filter((p) => p.category === desk).slice(0, 6);
    if (!posts.length) return "";
    return `<h3 class="ff-desk-title">${escapeHtml(DESK_LABELS[desk])}</h3>` + posts.map(renderStoryCard).join("");
  }).join("");
}

function itemListJsonLd(stories) {
  const items = stories.map((p, i) => ({
    "@type": "ListItem",
    position: i + 1,
    url: `https://deskterminal.com${storyPath(p)}`,
    name: p.title,
  })).filter((x) => x.url !== "https://deskterminal.com");
  if (!items.length) return "";
  const data = {
    "@context": "https://schema.org",
    "@type": "ItemList",
    name: "DeskTerminal newsroom stories",
    itemListElement: items,
  };
  return `<script type="application/ld+json">${JSON.stringify(data)}</script>`;
}

export async function handler (event, context) {
  const supabaseUrl = supabaseBase();
  const anonKey = process.env.SUPABASE_ANON_KEY;

  let htmlContent;
  try {
    // Serves the real, actual news.html from the static asset store —
    // the Cloudflare equivalent of Netlify's included_files bundling.
    const assetRes = await context.env.ASSETS.fetch(new URL("/news.html", context.request.url));
    if (!assetRes.ok) throw new Error(`static asset returned ${assetRes.status}`);
    htmlContent = await assetRes.text();
  } catch (err) {
    // A missing asset must not become an error screen: fall through to the
    // normal asset pipeline, which serves news.html exactly as it would
    // have without this function. (The old Netlify fallback redirected to
    // /news.html — the very route this function now serves — so it looped.)
    return context.next();
  }

  // Published newsroom stories are the site's own articles: each one has a
  // /news/<slug> page, so they belong in the first-paint HTML with real
  // links, plus an ItemList that shows search engines the whole published
  // set in one block.
  let stories = [];
  try {
    if (supabaseUrl && anonKey) {
      const res = await fetch(
        `${supabaseUrl}/rest/v1/news_posts?select=id,slug,title,description,category,image_url,published_at,breaking&status=eq.published&order=published_at.desc&limit=40`,
        { headers: { apikey: anonKey, Authorization: `Bearer ${anonKey}` } }
      );
      const rows = await res.json();
      if (Array.isArray(rows)) stories = rows.filter((r) => r && r.title);
    }
  } catch (err) {
    // A Supabase miss just means "no extra markup".
  }

  if (stories.length) {
    htmlContent = htmlContent
      .replace(
        '<div class="ff-empty">Loading editorial desks…</div>',
        renderDesks(stories)
      )
      .replace(
        "</head>",
        `${itemListJsonLd(stories)}\n</head>`
      );
  }

  return {
    statusCode: 200,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=60" },
    body: htmlContent,
  };
};
