import { buildEvent, toResponse } from "./_lib/adapter.js";
import * as bulkLoadCalendar from "./_lib/handlers/bulk-load-calendar.js";
import * as cacheCalendar from "./_lib/handlers/cache-calendar.js";
import * as cacheInstrumentBrief from "./_lib/handlers/cache-instrument-brief.js";
import * as cacheNews from "./_lib/handlers/cache-news.js";
import * as checkTodaysActuals from "./_lib/handlers/check-todays-actuals.js";
import * as collectScannerSnapshot from "./_lib/handlers/collect-scanner-snapshot.js";
import * as contact from "./_lib/handlers/contact.js";
import * as deskai from "./_lib/handlers/deskai.js";
import * as econCalendar from "./_lib/handlers/econ-calendar.js";
import * as eventHistory from "./_lib/handlers/event-history.js";
import * as historicalFx from "./_lib/handlers/historical-fx.js";
import * as instrumentInsight from "./_lib/handlers/instrument-insight.js";
import * as marketQuotes from "./_lib/handlers/market-quotes.js";
import * as newsFeed from "./_lib/handlers/news-feed.js";
import * as renderCalendar from "./_lib/handlers/render-calendar.js";
import * as renderConverter from "./_lib/handlers/render-converter.js";
import * as renderHome from "./_lib/handlers/render-home.js";
import * as indexNow from "./_lib/handlers/indexnow.js";
import * as renderMarket from "./_lib/handlers/render-market.js";
import * as renderNewsRss from "./_lib/handlers/render-news-rss.js";
import * as newsImage from "./_lib/handlers/news-image.js";
import * as newsList from "./_lib/handlers/news-list.js";
import * as adminNews from "./_lib/handlers/admin-news.js";
import * as adminImport from "./_lib/handlers/admin-import.js";
import * as renderInstrument from "./_lib/handlers/render-instrument.js";
import * as renderNews from "./_lib/handlers/render-news.js";
import * as renderNewsArchive from "./_lib/handlers/render-news-archive.js";
import * as renderNewsArticle from "./_lib/handlers/render-news-article.js";
import * as renderSitemap from "./_lib/handlers/render-sitemap.js";
import * as renderNewsSitemap from "./_lib/handlers/render-news-sitemap.js"; // ADDED: Google News sitemap
import * as replayDataForex from "./_lib/handlers/replay-data-forex.js";
import * as replayData from "./_lib/handlers/replay-data.js";
import * as scannerData from "./_lib/handlers/scanner-data.js";
import * as timezone from "./_lib/handlers/timezone.js";

const API_ROUTES = {
  "bulk-load-calendar": bulkLoadCalendar.handler,
  "cache-calendar": cacheCalendar.handler,
  "cache-instrument-brief": cacheInstrumentBrief.handler,
  "cache-news": cacheNews.handler,
  "check-todays-actuals": checkTodaysActuals.handler,
  "collect-scanner-snapshot": collectScannerSnapshot.handler,
  "contact": contact.handler,
  "deskai": deskai.handler,
  "econ-calendar": econCalendar.handler,
  "event-history": eventHistory.handler,
  "historical-fx": historicalFx.handler,
  "indexnow": indexNow.handler,
  "instrument-insight": instrumentInsight.handler,
  "market-quotes": marketQuotes.handler,
  "news-feed": newsFeed.handler,
  "news-image": newsImage.handler,
  "news-list": newsList.handler,
  "admin-news": adminNews.handler,
  "admin-import": adminImport.handler,
  "render-calendar": renderCalendar.handler,
  "render-news": renderNews.handler,
  "replay-data-forex": replayDataForex.handler,
  "replay-data": replayData.handler,
  "scanner-data": scannerData.handler,
  "timezone": timezone.handler,
};

// These pages are rendered server-side before the browser's JS runs,
// replacing what netlify.toml used to do with status-200 rewrites.
const PAGE_ROUTES = {
  "/": renderHome.handler, // homepage: Latest News rendered into the first HTML
  "/news": renderNews.handler,
  "/news/archive": renderNewsArchive.handler,
  "/news/archive/": renderNewsArchive.handler,
  "/calendar": renderCalendar.handler,
  "/market": renderMarket.handler,
  "/market/": renderMarket.handler,
  "/forex-tools/currency-converter": renderConverter.handler,
  "/forex-tools/currency-converter/": renderConverter.handler,
  "/news/rss.xml": renderNewsRss.handler,
  "/sitemap.xml": renderSitemap.handler,
  "/news-sitemap.xml": renderNewsSitemap.handler, // ADDED: Google News sitemap
};

const ARTICLE_PATH = /^\/news\/[^./]+\/?$/;
// Every /forex, /commodities, /crypto and /indices instrument page is
// server-rendered by one shared handler (SEO report Task 1).
const INSTRUMENT_PATH = /^\/(forex|commodities|crypto|indices)\/[a-z0-9-]+\/?$/;

export const onRequest = async (context) => {
  const url = new URL(context.request.url);
  const path = url.pathname;

  let handler = PAGE_ROUTES[path];
  let isPage = !!handler;

  if (!handler && ARTICLE_PATH.test(path)) {
    handler = renderNewsArticle.handler;
    isPage = true;
  }

  if (!handler && INSTRUMENT_PATH.test(path)) {
    handler = renderInstrument.handler;
    isPage = true;
  }

  if (!handler) {
    const match = path.match(/^\/api\/([a-z0-9-]+)\/?$/);
    if (match) handler = API_ROUTES[match[1]];
    if (!handler) return context.next();
  }

  try {
    const event = await buildEvent(context.request, url);
    return toResponse(await handler(event, context));
  } catch (err) {
    console.error(`${path} failed:`, err && err.stack ? err.stack : err);
    // A broken page route falls back to the static page. The client-side JS
    // fetches its own data, so a visitor never sees an error screen — the
    // render handlers are an optimisation, not the only way to get content.
    if (isPage) {
      try {
        return await context.next();
      } catch (fallbackErr) {
        console.error(`${path} static fallback failed:`, fallbackErr);
      }
    }
    return new Response(
      JSON.stringify({ error: "Internal error", detail: err && err.message ? err.message : String(err) }),
      { status: 500, headers: { "content-type": "application/json" } }
    );
  }
};
