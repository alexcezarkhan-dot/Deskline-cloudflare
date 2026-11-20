// The visitor's timezone, straight from Cloudflare's view of their IP.
// ---------------------------------------------------------------------
// Cloudflare attaches `cf.timezone` to every request — the same value
// render-calendar.js seeds the calendar with, so the browser and the server
// can never disagree about whose "today" it is. Deriving it from the request
// also means a VPN changes it, which a device clock cannot.
//
// Browsers cache this only for a short while (see assets/timezone.js) so a
// visitor who switches location is corrected instead of pinned.

export async function handler (event, context) {
  const cf = (context && context.request && context.request.cf) || {};
  const timezone = typeof cf.timezone === "string" ? cf.timezone : "";

  if (!timezone) {
    // Local `wrangler pages dev` and non-Cloudflare hosts have no `cf` object.
    // The browser then falls back to its own IP lookup.
    return {
      statusCode: 404,
      headers: { "content-type": "application/json", "cache-control": "private, no-store" },
      body: JSON.stringify({ error: "No timezone for this connection" }),
    };
  }

  return {
    statusCode: 200,
    headers: { "content-type": "application/json", "cache-control": "private, no-store" },
    body: JSON.stringify({
      timezone,
      country: cf.country || null,
      city: cf.city || null,
      colo: cf.colo || null,
    }),
  };
}
