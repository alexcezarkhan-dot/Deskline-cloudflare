// DeskTerminal — Server-rendered News page
// -----------------------------------------------------------------------
// News content comes only from the newsroom: published news_posts rows are
// rendered as crawlable cards in the initial HTML, exactly like the client
// build. This function reads the REAL news.html file directly from the
// static asset store rather than keeping a duplicate copy that could drift.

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
  if (days < 3) return days + (days === 1 ? " day ago" : " days ago");
  return fullDate(iso);
}

function fullDate(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}

import { supabaseBase } from "../supabase.js";
import { cardImageTag, hotImageTag } from "../news-image.js";

const SECTIONS = ["hot", "fundamental", "technical", "education", "bonus"];
const SECTION_LABELS = {
  hot: "Hot Stories",
  general: "Latest News",
  fundamental: "Fundamental Analysis",
  technical: "Technical Analysis",
  education: "Educational News",
  bonus: "Forex Bonuses",
};
const IMPACT_LABEL = { high: "High impact", medium: "Medium impact", low: "Low impact" };
const HOT_LIMIT = 8;

function storyPath(post) {
  const key = post.slug || post.id;
  return key ? `/news/${encodeURIComponent(String(key))}` : "";
}

function isHot(post) {
  if (post.category === "education" || post.category === "bonus") return false;
  return post.category === "hot" || !!post.featured || !!post.breaking;
}

function newestFirst(a, b) {
  return new Date(b.published_at || 0) - new Date(a.published_at || 0);
}

function impactLevel(post) {
  if (post.impact) return post.impact;
  return post.breaking ? "high" : "";
}

function impactChip(post) {
  const level = impactLevel(post);
  if (!level) return "";
  const label = IMPACT_LABEL[level] || "";
  return `<span class="ff-impact ${level}" tabindex="0" role="img" aria-label="${label}" data-tip="${label}" title="${label}"></span>`;
}

function impactClass(post) {
  const level = impactLevel(post);
  return level ? ` impact-${level}` : "";
}

function titleLink(post) {
  const href = storyPath(post);
  return href
    ? `<a class="ff-title" href="${escapeHtml(href)}">${escapeHtml(post.title)}</a>`
    : `<span class="ff-title">${escapeHtml(post.title)}</span>`;
}

function metaHtml(post, withDate) {
  const stamp = post.published_at
    ? (withDate
      ? `<span>${escapeHtml(fullDate(post.published_at))}</span>`
      : `<time datetime="${escapeHtml(post.published_at)}" data-ts="${escapeHtml(post.published_at)}">${escapeHtml(metaAgo(post.published_at))}</time>`)
    : "";
  return impactChip(post) +
    `From <span class="ff-source">DeskTerminal</span>` +
    (stamp ? `<span class="ff-sep">|</span>${stamp}` : "");
}

function snippet(post) {
  const text = String(post.description || "");
  if (!text) return "";
  return `<p class="ff-snippet">${escapeHtml(text.slice(0, 160))}${text.length > 160 ? "…" : ""}</p>`;
}

function blankThumb() {
  return '<span class="ff-thumb is-blank" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="M21 16l-5-5-8 9"/></svg></span>';
}

function mediaFor(post, hot) {
  const image = String(post.image_url || "");
  if (!/^https?:\/\//i.test(image)) return blankThumb();
  return hot
    ? hotImageTag(image, "ff-thumb")
    : cardImageTag(image, "ff-thumb", "(max-width: 700px) 68px, 80px", 80, 58);
}

// Card used by the speciality panels (Fundamental / Technical / Education / Bonus).
function renderStoryCard(post) {
  if (!storyPath(post)) return "";
  return `<article class="ff-card">${mediaFor(post)}` +
    `<div class="ff-card-body">` +
      (post.breaking ? `<span class="ff-badge">Breaking</span>` : "") +
      titleLink(post) +
      `<div class="ff-meta">${metaHtml(post, false)}</div>` +
      snippet(post) +
    `</div>` +
  `</article>`;
}

// Row used by the Latest News list.
function renderRow(post) {
  if (!storyPath(post)) return "";
  const chip = impactChip(post) ||
    '<svg class="ff-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M3 1.7h7.5L13 4.2v10.1H3z"/><path d="M5.5 7h5M5.5 9.5h5M5.5 12h3"/></svg>';
  return `<li class="ff-row${impactClass(post)}">${chip}` +
    `<div class="ff-body">${titleLink(post)}` +
      `<div class="ff-meta">${metaHtml(post, false)}</div>` +
    `</div></li>`;
}

function renderHotSlide(post) {
  if (!post || !storyPath(post)) return "";
  return `<div class="ff-hot-media">${mediaFor(post, true)}</div>` +
    `<div class="ff-hot-main">` +
      `<h3 class="ff-hot-title">` +
        (post.breaking ? `<span class="ff-badge">Breaking</span>` : "") +
        titleLink(post) +
        `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg>` +
      `</h3>` +
      `<div class="ff-hot-meta">${metaHtml(post, true)}</div>` +
      snippet(post) +
    `</div>`;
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
    const assetRes = await context.env.ASSETS.fetch(new URL("/news.html", context.request.url));
    if (!assetRes.ok) throw new Error(`static asset returned ${assetRes.status}`);
    htmlContent = await assetRes.text();
  } catch (err) {
    return context.next();
  }

  let stories = [];
  try {
    if (supabaseUrl && anonKey) {
      const res = await fetch(
        `${supabaseUrl}/rest/v1/news_posts?select=id,slug,title,description,category,image_url,published_at,impact,breaking,featured&status=eq.published&order=published_at.desc&limit=60`,
        { headers: { apikey: anonKey, Authorization: `Bearer ${anonKey}` } }
      );
      const rows = await res.json();
      if (Array.isArray(rows)) stories = rows.filter((r) => r && r.title).sort(newestFirst);
    }
  } catch (err) {
    // A Supabase miss just means "no extra markup".
  }

  if (stories.length) {
    const latest = stories.filter((p) => p.category !== "education" && p.category !== "bonus");
    const hot = latest.filter(isHot).slice(0, HOT_LIMIT);

    htmlContent = htmlContent
      .replace(
        '<div class="ff-empty" id="hotPlaceholder">Loading hot stories…</div>',
        renderHotSlide(hot[0] || latest[0])
      )
      .replace(
        '<ul class="ff-list" id="newsContainer"></ul>',
        `<ul class="ff-list" id="newsContainer">${latest.slice(0, 20).map(renderRow).join("")}</ul>`
      );

    SECTIONS.forEach((key) => {
      const posts = stories.filter((p) => p.category === key).slice(0, 6);
      const cards = posts.map(renderStoryCard).join("");
      htmlContent = htmlContent.replace(
        `<div class="ff-empty" data-ssr="${key}">Loading…</div>`,
        cards || `<div class="ff-empty">No ${escapeHtml(SECTION_LABELS[key])} stories yet.</div>`
      );
    });

    htmlContent = htmlContent.replace("</head>", `${itemListJsonLd(latest.slice(0, 20))}\n</head>`);
  }

  return {
    statusCode: 200,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=60" },
    body: htmlContent,
  };
};
