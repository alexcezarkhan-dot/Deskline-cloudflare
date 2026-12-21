// DeskTerminal — Server-rendered newsroom article (/news/<slug>)
// -----------------------------------------------------------------------
// Every story the admin console publishes gets its own crawlable URL, so
// search engines see a real article — headline, byline, date, body and
// NewsArticle structured data — not an empty page waiting for JavaScript.
// The template lives in news-article.html and is filled in per request, so
// the markup stays editable like every other page on the site.

import { supabaseBase } from "../supabase.js";
import { proxiedImage, absoluteProxiedImage } from "../news-image.js";

const SITE = "https://deskterminal.com";
const CATEGORY_LABELS = {
  hot: "Hot Stories",
  general: "Latest News",
  fundamental: "Fundamental Analysis",
  technical: "Technical Analysis",
  education: "Educational News",
  bonus: "Forex Bonuses",
};
// Rows created before the category rename still need a readable label.
const LEGACY_LABELS = {
  wire: "Latest News",
  analysis: "Technical Analysis",
  industry: "Latest News",
};
function sectionLabel(category) {
  return CATEGORY_LABELS[category] || LEGACY_LABELS[category] || "Latest News";
}

const SELECT = "id,slug,title,description,body,category,source_name,source_url,image_url,published_at,created_at,impact,currency,effect,breaking";

function escapeHtml(str) {
  if (str === null || str === undefined) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function timeAgo(iso) {
  const then = new Date(iso).getTime();
  if (isNaN(then)) return "";
  const mins = Math.floor((Date.now() - then) / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return mins + (mins === 1 ? " minute ago" : " minutes ago");
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return hrs + (hrs === 1 ? " hour ago" : " hours ago");
  const days = Math.floor(hrs / 24);
  if (days < 3) return days + (days === 1 ? " day ago" : " days ago");
  return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}

// Blank once the post is 3+ days old, so the byline (which already prints the
// full date) does not show the same date twice.
function recentAgo(iso) {
  const then = new Date(iso).getTime();
  if (isNaN(then)) return "";
  const days = Math.floor((Date.now() - then) / 86400000);
  return days < 3 ? timeAgo(iso) : "";
}

function longDate(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  return d.toLocaleDateString("en-GB", {
    day: "numeric", month: "long", year: "numeric", timeZone: "UTC",
  }) + " (UTC)";
}

function storyPath(post) {
  const key = post.slug || post.id;
  return key ? `/news/${encodeURIComponent(String(key))}` : "";
}

function safeHttpUrl(value) {
  try {
    const u = new URL(String(value));
    return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : "";
  } catch (e) {
    return "";
  }
}

function cleanText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function bodyParagraphs(description) {
  const text = String(description || "").replace(/\r\n/g, "\n").trim();
  if (!text) return "<p>This story has no published summary yet.</p>";
  const blocks = text.split(/\n{2,}/).map((b) => b.trim()).filter(Boolean);
  return blocks.map((b) => `<p>${escapeHtml(b).replace(/\n/g, "<br>")}</p>`).join("\n      ");
}

// ---- Rich body HTML ------------------------------------------------------
// The admin editor stores a small Blogger-style subset. Everything is
// rebuilt against an allowlist so a stored post can never inject scripts,
// event handlers or javascript: URLs into the public page.
const ALLOWED_TAGS = {
  p: 1, br: 1, strong: 1, b: 1, em: 1, i: 1, u: 1,
  h2: 1, h3: 1, h4: 1, ul: 1, ol: 1, li: 1,
  blockquote: 1, a: 1, img: 1, figure: 1, figcaption: 1, hr: 1,
};
const VOID_TAGS = { br: 1, img: 1, hr: 1 };

function attrValue(attrs, name) {
  const re = new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, "i");
  const m = re.exec(attrs || "");
  if (!m) return "";
  return m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4] || "";
}

function sanitizeHtml(input) {
  let html = String(input || "");
  const dangerous = "script|style|iframe|object|embed|form|input|button|textarea|select|option|svg|math|link|meta|video|audio|canvas|template";
  html = html.replace(new RegExp(`<\\s*(${dangerous})\\b[^>]*>[\\s\\S]*?<\\s*\\/\\s*\\1\\s*>`, "gi"), "");
  html = html.replace(new RegExp(`<\\s*\\/?\\s*(${dangerous})\\b[^>]*>`, "gi"), "");
  html = html.replace(/<!--[\s\S]*?-->/g, "");

  return html.replace(/<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:\s+[^<>]*?)?)\s*(\/?)>/g, (match, close, rawTag, attrs) => {
    let tag = rawTag.toLowerCase();
    if (tag === "div") tag = "p";
    if (!ALLOWED_TAGS[tag]) return "";
    if (close) return VOID_TAGS[tag] ? "" : `</${tag}>`;

    let out = `<${tag}`;
    if (tag === "a" || tag === "img") {
      const title = attrValue(attrs, "title");
      if (tag === "a") {
        const href = safeHttpUrl(attrValue(attrs, "href"));
        if (!href) return "";
        out += ` href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer"`;
      } else {
        const src = proxiedImage(safeHttpUrl(attrValue(attrs, "src")), 800);
        if (!src) return "";
        out += ` src="${escapeHtml(src)}" alt="${escapeHtml(attrValue(attrs, "alt"))}" loading="lazy" decoding="async"`;
      }
      if (title) out += ` title="${escapeHtml(title)}"`;
    }
    return out + ">";
  });
}

function articleBody(post) {
  const raw = String(post.body || "").trim();
  if (raw) {
    const clean = sanitizeHtml(raw).trim();
    if (clean && /[a-z0-9]/i.test(clean.replace(/<[^>]*>/g, ""))) return clean;
  }
  return bodyParagraphs(post.description);
}

function metaBlock(post, canonical, description) {
  const title = `${post.title} — DeskTerminal`;
  const image = absoluteProxiedImage(safeHttpUrl(post.image_url), 800);
  const section = sectionLabel(post.category);
  const published = post.published_at || "";
  return [
    `<title>${escapeHtml(title)}</title>`,
    `<meta name="description" content="${escapeHtml(description)}">`,
    `<meta name="robots" content="index, follow, max-image-preview:large">`,
    `<meta name="author" content="DeskTerminal Newsroom">`,
    `<meta name="theme-color" content="#0E1116">`,
    `<link rel="canonical" href="${escapeHtml(canonical)}">`,
    `<link rel="alternate" type="application/rss+xml" title="DeskTerminal News" href="https://deskterminal.com/news/rss.xml">`,
    `<meta property="og:type" content="article">`,
    `<meta property="og:site_name" content="DeskTerminal">`,
    `<meta property="og:title" content="${escapeHtml(post.title)}">`,
    `<meta property="og:description" content="${escapeHtml(description)}">`,
    `<meta property="og:url" content="${escapeHtml(canonical)}">`,
    `<meta property="og:locale" content="en_US">`,
    published ? `<meta property="article:published_time" content="${escapeHtml(published)}">` : "",
    `<meta property="article:section" content="${escapeHtml(section)}">`,
    image ? `<meta property="og:image" content="${escapeHtml(image)}">` : "",
    `<meta name="twitter:card" content="${image ? "summary_large_image" : "summary"}">`,
    `<meta name="twitter:title" content="${escapeHtml(post.title)}">`,
    `<meta name="twitter:description" content="${escapeHtml(description)}">`,
    image ? `<meta name="twitter:image" content="${escapeHtml(image)}">` : "",
  ].filter(Boolean).join("\n");
}

function jsonLdBlocks(post, canonical, description) {
  const image = absoluteProxiedImage(safeHttpUrl(post.image_url), 800);
  const section = sectionLabel(post.category);
  const article = {
    "@context": "https://schema.org",
    "@type": "NewsArticle",
    headline: cleanText(post.title).slice(0, 110),
    description,
    url: canonical,
    mainEntityOfPage: { "@type": "WebPage", "@id": canonical },
    datePublished: post.created_at || post.published_at || undefined,
    dateModified: post.published_at || undefined,
    articleSection: section,
    inLanguage: "en",
    isAccessibleForFree: true,
    author: { "@type": "Organization", name: "DeskTerminal", url: SITE + "/" },
    publisher: {
      "@type": "Organization",
      name: "DeskTerminal",
      url: SITE + "/",
      logo: {
        "@type": "ImageObject",
        url: SITE + "/assets/apple-touch-icon.png",
        width: 180,
        height: 180,
      },
    },
  };
  if (image) article.image = [image];

  const crumbs = {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: [
      { "@type": "ListItem", "position": 1, "name": "DeskTerminal", "item": SITE + "/" },
      { "@type": "ListItem", "position": 2, "name": "News", "item": SITE + "/news" },
      { "@type": "ListItem", "position": 3, "name": section, "item": SITE + "/news" },
      { "@type": "ListItem", "position": 4, "name": cleanText(post.title).slice(0, 90), "item": canonical },
    ],
  };

  return [article, crumbs]
    .map((data) => `<script type="application/ld+json">${JSON.stringify(data)}</script>`)
    .join("\n");
}

function heroBlock(post) {
  const image = safeHttpUrl(post.image_url);
  if (!image) return "";
  return `<figure class="article-hero"><img src="${escapeHtml(proxiedImage(image, 800))}" srcset="${escapeHtml(proxiedImage(image, 400))} 400w, ${escapeHtml(proxiedImage(image, 800))} 800w" sizes="(max-width: 760px) 100vw, 800px" alt="${escapeHtml(cleanText(post.title))}" loading="eager" referrerpolicy="no-referrer"></figure>`;
}

function impactBlock(post) {
  if (!post.currency || !post.effect) return "";
  const up = post.effect === "strengthen";
  return `<div class="article-impact ${up ? "strengthen" : "weaken"}">` +
    `<span class="article-impact-dot" aria-hidden="true">${up ? "▲" : "▼"}</span>` +
    `<span><strong>${escapeHtml(post.currency)}</strong> likely to ${up ? "strengthen" : "weaken"}</span>` +
  `</div>`;
}

function sourceHost(post) {
  const url = safeHttpUrl(post.source_url);
  if (!url) return "";
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch (e) { return ""; }
}

// Byline under the headline: the outlet's own favicon inside a round avatar,
// with the outlet initial behind it as a fallback if the icon fails to load.
function bylineAuthor(post) {
  const url = safeHttpUrl(post.source_url);
  const host = sourceHost(post);
  const name = cleanText(post.source_name) || host || "DeskTerminal";
  const initial = (name.replace(/[^a-z0-9]/gi, "").charAt(0) || "D").toUpperCase();
  const logo = host ? `https://${host}/favicon.ico` : "";

  const avatar =
    `<span class="article-byline-avatar" aria-hidden="true">` +
      `<span class="article-byline-initial">${escapeHtml(initial)}</span>` +
      (logo ? `<img src="${escapeHtml(logo)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">` : "") +
    `</span>`;
  const text = `<span class="article-byline-name">By <strong>${escapeHtml(name)}</strong></span>`;

  return url
    ? `<a class="article-byline-author" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${avatar}${text}</a>`
    : `<span class="article-byline-author">${avatar}${text}</span>`;
}

function sourceBlock(post) {
  const url = safeHttpUrl(post.source_url);
  if (!url) return "";
  const host = sourceHost(post) || "source";
  return `<p class="article-source">Source: <a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(post.source_name || host)}</a></p>`;
}


function toolsBlock(post) {
  const links = [];
  const add = (href, label) => {
    if (links.some((l) => l.href === href)) return;
    links.push({ href, label });
  };
  add("/calendar", "Economic Calendar — upcoming releases and actual values");
  const text = (String(post.title || "") + " " + String(post.description || "") + " " + String(post.body || "").slice(0, 2000)).toLowerCase();
  const curr = String(post.currency || "").toUpperCase();
  const instrumentFor = {
    USD: ["/forex/eur-usd/", "EUR/USD live price and chart"],
    EUR: ["/forex/eur-usd/", "EUR/USD live price and chart"],
    GBP: ["/forex/gbp-usd/", "GBP/USD live price and chart"],
    JPY: ["/forex/usd-jpy/", "USD/JPY live price and chart"],
    AUD: ["/forex/aud-usd/", "AUD/USD live price and chart"],
    CAD: ["/forex/usd-cad/", "USD/CAD live price and chart"],
    CHF: ["/forex/usd-chf/", "USD/CHF live price and chart"],
  };
  if (instrumentFor[curr]) add(instrumentFor[curr][0], instrumentFor[curr][1]);
  if (/\bgold\b|xau\/usd|xauusd/.test(text)) add("/commodities/gold/", "Gold (XAU/USD) live price and chart");
  if (/\bsilver\b|xag\/usd|xagusd/.test(text)) add("/commodities/silver/", "Silver (XAG/USD) live price and chart");
  if (/\bbitcoin\b|\bbtc\b/.test(text)) add("/crypto/bitcoin/", "Bitcoin live price and chart");
  if (/\bethereum\b|\beth\b/.test(text)) add("/crypto/ethereum/", "Ethereum live price and chart");
  if (/\bs&p|\bsp500\b/.test(text)) add("/indices/sp500/", "S&P 500 live price and chart");
  if (/\bnasdaq\b/.test(text)) add("/indices/nasdaq/", "Nasdaq 100 live price and chart");
  add("/market", "Live market prices for forex, gold and crypto");
  add("/forex-tools/position-size-calculator/", "Position Size Calculator");
  add("/news/archive", "News Archive — every DeskTerminal story");
  const items = links.slice(0, 6).map((l) => `<li><a href="${escapeHtml(l.href)}">${escapeHtml(l.label)}</a></li>`).join("");
  return `<section class="article-related article-tools" aria-labelledby="articleToolsTitle">` +
    `<h2 id="articleToolsTitle">Check before you trade</h2>` +
    `<ul>${items}</ul>` +
  `</section>`;
}

function relatedBlock(post, related) {
  const items = (related || []).filter((r) => r && r.slug !== post.slug).slice(0, 3);
  if (!items.length) return "";
  const cards = items.map((r) => {
    const href = storyPath(r);
    if (!href) return "";
    return `<li><a href="${escapeHtml(href)}">` +
      `<span class="related-title">${escapeHtml(r.title)}</span>` +
      `<span class="related-meta">${escapeHtml(sectionLabel(r.category))} · ${escapeHtml(timeAgo(r.published_at))}</span>` +
    `</a></li>`;
  }).join("");
  if (!cards) return "";
  return `<section class="article-related" aria-labelledby="relatedTitle">` +
    `<h2 id="relatedTitle">More from the newsroom</h2>` +
    `<ul>${cards}</ul>` +
  `</section>`;
}

function fillTemplate(template, slots) {
  return Object.keys(slots).reduce(
    (html, token) => html.split(token).join(slots[token]),
    template
  );
}

function errorPage(status, heading, message) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="robots" content="noindex">
<title>${escapeHtml(heading)} — DeskTerminal</title>
<link rel="stylesheet" href="/assets/site.css">
<link rel="stylesheet" href="/assets/news.css?v=20261130d">
</head>
<body>
<nav class="site-nav" aria-label="Primary">
  <div class="nav-left">
    <a class="wordmark-wrap" href="/" aria-label="DeskTerminal home">
      <span class="wordmark-bar"></span>
      <span class="wordmark">Desk<span>Terminal</span></span>
    </a>
  </div>
  <div class="navlinks">
    <a href="/market">Market</a>
    <a href="/calendar">Economic Calendar</a>
    <a href="/news" class="active">News</a>
    <a href="/forex-tools">Forex Tools</a>
    <a href="/journal">Trading Journal</a>
    <a href="/contact">Contact</a>
  </div>
</nav>
<div class="mobile-subnav">
  <a href="/market">Market</a>
  <a href="/calendar">Economic Calendar</a>
  <a href="/news" class="active">News</a>
  <a href="/forex-tools">Forex Tools</a>
  <a href="/journal">Trading Journal</a>
  <a href="/contact">Contact</a>
</div>
<main class="article-page article-page-solo">
  <div class="article-missing">
    <p class="article-kicker">${status}</p>
    <h1>${escapeHtml(heading)}</h1>
    <p>${escapeHtml(message)}</p>
    <a class="article-return-link" href="/news">← Back to all market news</a>
  </div>
</main>
</body>
</html>`;
}

async function readTemplate(context) {
  const res = await context.env.ASSETS.fetch(new URL("/news-article.html", context.request.url));
  if (!res.ok) throw new Error(`news-article.html returned ${res.status}`);
  return res.text();
}

async function fetchRows(base, key, query) {
  const res = await fetch(`${base}/rest/v1/news_posts?${query}`, {
    headers: { apikey: key, Authorization: `Bearer ${key}` },
  });
  if (!res.ok) throw new Error(`news_posts returned ${res.status}`);
  const rows = await res.json();
  if (!Array.isArray(rows)) throw new Error("news_posts returned a non-array body");
  return rows;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function handler (event, context) {
  const url = new URL(context.request.url);
  const match = url.pathname.match(/^\/news\/([^./]+)\/?$/);
  if (!match) return context.next();

  let slug;
  try { slug = decodeURIComponent(match[1]); } catch (e) { slug = match[1]; }
  if (!slug) return context.next();

  const base = supabaseBase();
  const key = process.env.SUPABASE_ANON_KEY || (context.env && context.env.SUPABASE_ANON_KEY);
  if (!base || !key) {
    return {
      statusCode: 503,
      headers: { "Content-Type": "text/html; charset=utf-8", "Retry-After": "300", "Cache-Control": "no-store" },
      body: errorPage(503, "This story is briefly unavailable", "The newsroom database could not be reached. Please try again in a few minutes."),
    };
  }

  let post = null;
  try {
    const bySlug = await fetchRows(
      base, key,
      `select=${SELECT}&slug=eq.${encodeURIComponent(slug)}&status=eq.published&limit=1`
    );
    post = bySlug[0] || null;

    // Older links used the row id. Send them to the canonical slug URL.
    if (!post && UUID_RE.test(slug)) {
      const byId = await fetchRows(
        base, key,
        `select=${SELECT}&id=eq.${encodeURIComponent(slug)}&status=eq.published&limit=1`
      );
      if (byId[0]) {
        const target = storyPath(byId[0]);
        if (target) {
          return { statusCode: 301, headers: { Location: target, "Cache-Control": "public, max-age=3600" }, body: "" };
        }
      }
    }
  } catch (err) {
    console.error("news article read failed:", err && err.message ? err.message : err);
    return {
      statusCode: 503,
      headers: { "Content-Type": "text/html; charset=utf-8", "Retry-After": "300", "Cache-Control": "no-store" },
      body: errorPage(503, "This story is briefly unavailable", "The newsroom database could not be reached. Please try again in a few minutes."),
    };
  }

  if (!post) {
    return {
      statusCode: 404,
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=60" },
      body: errorPage(404, "Story not found", "This story may have been unpublished or the link is incorrect. The latest market news is always on the news page."),
    };
  }

  let template;
  try {
    template = await readTemplate(context);
  } catch (err) {
    console.error("news article template read failed:", err && err.message ? err.message : err);
    return context.next();
  }

  const canonical = SITE + storyPath(post);
  const description = cleanText(post.description).slice(0, 160) || cleanText(post.title).slice(0, 160);
  const desk = sectionLabel(post.category);

  let related = [];
  try {
    related = await fetchRows(
      base, key,
      `select=id,slug,title,category,published_at&status=eq.published&category=eq.${encodeURIComponent(post.category)}&id=neq.${encodeURIComponent(post.id)}&order=published_at.desc&limit=3`
    );
    if (!related.length) {
      related = await fetchRows(
        base, key,
        `select=id,slug,title,category,published_at&status=eq.published&id=neq.${encodeURIComponent(post.id)}&order=published_at.desc&limit=3`
      );
    }
  } catch (err) {
    // Related stories are optional; the article still renders without them.
  }

  const relative = recentAgo(post.published_at);
  const crumbTitle = cleanText(post.title);
  const body = fillTemplate(template, {
    "<!--ARTICLE_META-->": metaBlock(post, canonical, description),
    "<!--ARTICLE_JSONLD-->": jsonLdBlocks(post, canonical, description),
    "<!--ARTICLE_DESK-->": escapeHtml(desk),
    "<!--ARTICLE_TITLE-->": escapeHtml(post.title),
    "<!--ARTICLE_CRUMB-->": escapeHtml(crumbTitle.length > 70 ? crumbTitle.slice(0, 70).trimEnd() + "…" : crumbTitle),
    "<!--ARTICLE_DEK-->": escapeHtml(cleanText(post.description)),
    "<!--ARTICLE_BYLINE_AUTHOR-->": bylineAuthor(post),
    "<!--ARTICLE_DT-->": escapeHtml(post.published_at || ""),
    "<!--ARTICLE_DATE-->": escapeHtml(longDate(post.published_at)) + (relative ? ` · ${escapeHtml(relative)}` : ""),
    "<!--ARTICLE_HERO-->": heroBlock(post),
    "<!--ARTICLE_BODY-->": articleBody(post),
    "<!--ARTICLE_IMPACT-->": impactBlock(post),
    "<!--ARTICLE_SOURCE-->": sourceBlock(post),
    "<!--ARTICLE_RELATED-->": toolsBlock(post) + relatedBlock(post, related),
  });

  return {
    statusCode: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "public, max-age=60, s-maxage=300",
      "Content-Language": "en",
    },
    body,
  };
}