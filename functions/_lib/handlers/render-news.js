// DeskTerminal — Server-rendered News page
// -----------------------------------------------------------------------
// This solves a real, confirmed gap from tonight's AEO audit: News's
// actual headlines only existed after client-side JS fetched them,
// invisible to crawlers that don't execute JavaScript.
//
// This function reads the REAL news.html file directly (via Netlify's
// included_files bundling — see netlify.toml), fetches the same real,
// already-cached headlines news-feed.js serves, and injects them as
// genuine markup directly into the page's initial HTML, inside the exact
// same #newsContainer the client-side JS already targets. A crawler that
// never runs JS now sees real content immediately. A real visitor's
// browser still runs the exact same JS as before — which replaces this
// content the moment it loads (via the existing renderNewsList() →
// container.innerHTML pattern), so nothing about the live, interactive
// experience changes at all.
//
// The injected rows deliberately use the SAME classes as the client-side
// renderer (.ff-list / .ff-row / .ff-title / .ff-meta),
// so the first paint is already the finished ForexFactory-style feed —
// no unstyled flash of plain links before JS takes over.
//
// Genuinely no duplicate copy of news.html to drift out of sync — this
// serves the real static file from Cloudflare's asset store, every time.

function escapeHtml(str) {
  if (str === null || str === undefined) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Mirrors timeAgo() in news.html so the editorial cards read the same way
// reads exactly like the one the browser builds a moment later.
function timeAgo(iso) {
  if (!iso) return "—";
  const then = new Date(iso).getTime();
  if (isNaN(then)) return "—";
  const mins = Math.floor((Date.now() - then) / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return mins + " min ago";
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return hrs + " hr ago";
  const days = Math.floor(hrs / 24);
  if (days === 1) return "yesterday";
  if (days < 7) return days + " days ago";
  return new Date(then).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

// The headline meta prints "1 hr 29 min ago", matching news.js metaAgo().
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

const ROW_ICON = '<svg class="ff-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M3 1.7h7.5L13 4.2v10.1H3z"/><path d="M5.5 7h5M5.5 9.5h5M5.5 12h3"/></svg>';

function renderRow(r) {
  const level = r.breaking ? "high" : r.impact === "high" ? "high" : r.impact === "medium" ? "medium" : r.impact === "low" ? "low" : "";
  const cls = level ? ` impact-${level}` : "";
  const meta = r.source
    ? `From <span class="ff-source">${escapeHtml(r.source)}</span><span class="ff-sep">|</span><time data-ts="${escapeHtml(r.pub_date || "")}">${escapeHtml(metaAgo(r.pub_date))}</time>`
    : `<time data-ts="${escapeHtml(r.pub_date || "")}">${escapeHtml(metaAgo(r.pub_date))}</time>`;
  return `<li class="ff-row${cls}">${ROW_ICON}` +
    `<div class="ff-body">` +
      `<a class="ff-title" href="${escapeHtml(r.link)}" target="_blank" rel="noopener noreferrer">${escapeHtml(r.title)}</a>` +
      `<div class="ff-meta">${meta}</div>` +
    `</div></li>`;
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

  let realContentHtml = "";
  try {
    if (supabaseUrl && anonKey) {
      const res = await fetch(
        `${supabaseUrl}/rest/v1/cached_news?select=*&order=pub_date.desc.nullslast&limit=30`,
        { headers: { apikey: anonKey, Authorization: `Bearer ${anonKey}` } }
      );
      const rows = await res.json();
      if (Array.isArray(rows) && rows.length) {
        realContentHtml = rows.map(renderRow).join("");
      }
    }
  } catch (err) {
    // A failed Supabase read here should never break the page — it just
    // means this specific request falls back to the client-side JS
    // path only, exactly like before this feature existed.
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
    // Same rule as the wire read: a miss just means "no extra markup".
  }

  // Inject the real content directly into the exact container the
  // client-side JS already targets — genuinely visible in the raw HTML
  // now, and the existing JS harmlessly overwrites it once it runs.
  if (realContentHtml) {
    htmlContent = htmlContent.replace(
      '<ul class="ff-list" id="newsContainer"></ul>',
      `<ul class="ff-list" id="newsContainer">${realContentHtml}</ul>`
    );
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
