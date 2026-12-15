// News card images go through /api/news-image so they can be right-sized and
// cached for a year. Only hosts the proxy accepts are rewritten; anything else
// keeps its original URL so external images still render as before.
const PROXY_HOSTS = new Set([
  "odlyvhxhktdjrydpkmta.supabase.co",
  "images.pexels.com",
]);

export function proxiedImage(src, width) {
  if (!src) return "";
  let url;
  try {
    url = new URL(String(src));
  } catch (err) {
    return src;
  }
  if (url.protocol !== "https:" || !PROXY_HOSTS.has(url.hostname)) return src;
  const params = new URLSearchParams({ u: url.href });
  if (width) params.set("w", String(width));
  return "/api/news-image?" + params.toString();
}

// <img> for small cards (80x58 desktop, 68x52 phone).
export function cardImageTag(src, className, sizes, width, height) {
  const w400 = proxiedImage(src, 400);
  const w200 = proxiedImage(src, 200);
  return `<img class="${className}" src="${w400}" srcset="${w200} 200w, ${w400} 400w" ` +
    `sizes="${sizes}" width="${width}" height="${height}" alt="" loading="lazy" ` +
    `decoding="async" referrerpolicy="no-referrer">`;
}

// <img> for the Hot Stories slide (240x150 desktop, 76x76 phone).
export function hotImageTag(src, className) {
  const w800 = proxiedImage(src, 800);
  const w400 = proxiedImage(src, 400);
  return `<img class="${className}" src="${w800}" srcset="${w400} 400w, ${w800} 800w" ` +
    `sizes="(max-width: 700px) 76px, 240px" width="240" height="150" alt="" ` +
    `loading="eager" fetchpriority="high" decoding="async" referrerpolicy="no-referrer">`;
}
