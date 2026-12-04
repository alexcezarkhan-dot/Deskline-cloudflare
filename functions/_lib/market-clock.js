// Forex / metals / index cash market clock.
//
// The FX week runs from Sunday 17:00 to Friday 17:00 America/New_York.
// Anchoring it to New York time — not a fixed UTC hour — keeps the open and
// close correct through US daylight-saving changes (22:00 UTC in winter,
// 21:00 UTC in summer). Crypto has no close and is handled separately.
//
// Used by the DeskAi chat handler and the market-page insight handler so the
// site never describes a weekend as a live session.

const ET_ZONE = "America/New_York";
const DAY_MS = 24 * 60 * 60 * 1000;
const ET_DOW = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const DOW_NAME = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function etParts (date) {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: ET_ZONE,
    hour12: false,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    weekday: "short",
  });
  const out = {};
  for (const part of fmt.formatToParts(date)) out[part.type] = part.value;
  return out;
}

// ET wall-clock minus UTC, in milliseconds (negative: ET is behind UTC).
function etOffsetMs (date) {
  const p = etParts(date);
  const hour = p.hour === "24" ? 0 : Number(p.hour);
  const wallAsUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), hour, Number(p.minute), Number(p.second));
  return wallAsUtc - Math.floor(date.getTime() / 1000) * 1000;
}

// Converts a New York wall-clock time to the real UTC instant.
function etWallToUtc (year, month, day, hour, minute) {
  const wall = Date.UTC(year, month - 1, day, hour, minute, 0);
  let guess = wall;
  for (let i = 0; i < 3; i++) guess = wall - etOffsetMs(new Date(guess));
  return new Date(guess);
}

// Every Sunday-17:00 (open) or Friday-17:00 (close) boundary in a ±9 day
// window around `now`, in UTC order.
function boundariesAround (nowMs, targetDow, hour) {
  const found = [];
  for (let offset = -9; offset <= 9; offset++) {
    const probe = new Date(nowMs + offset * DAY_MS);
    const p = etParts(probe);
    if (ET_DOW[p.weekday] !== targetDow) continue;
    found.push(etWallToUtc(Number(p.year), Number(p.month), Number(p.day), hour, 0));
  }
  return found.sort((a, b) => a - b);
}

export function getMarketStatus (now = new Date()) {
  const nowMs = now.getTime();
  const opens = boundariesAround(nowMs, 0, 17);
  const closes = boundariesAround(nowMs, 5, 17);

  const lastOpen = opens.filter((d) => d.getTime() <= nowMs).pop() || null;
  const nextOpen = opens.find((d) => d.getTime() > nowMs) || null;
  const lastClose = closes.filter((d) => d.getTime() <= nowMs).pop() || null;
  const nextClose = closes.find((d) => d.getTime() > nowMs) || null;

  const isOpen = Boolean(lastOpen) && (!lastClose || lastOpen > lastClose);

  return {
    isOpen,
    lastOpen,
    nextOpen,
    lastClose,
    nextClose,
    opensInMinutes: nextOpen ? Math.round((nextOpen.getTime() - nowMs) / 60000) : null,
    closesInMinutes: nextClose ? Math.round((nextClose.getTime() - nowMs) / 60000) : null,
  };
}

// Which market clock applies to a symbol or instrument name. Forex is the
// default because it is the site's core market.
export function assetClassFor (symbolOrName) {
  const s = String(symbolOrName || "");
  // Symbols arrive as "OANDA:XAUUSD" or "BITSTAMP:BTCUSD", so the ticker is a
  // token prefix, not a whole word — "XAU" is followed by "USD" with no
  // boundary. Split into tokens and match prefixes instead.
  const tokens = s.toUpperCase().split(/[^A-Z0-9&]+/).filter(Boolean);
  const startsWithAny = (prefixes) => tokens.some((t) => prefixes.some((p) => t.startsWith(p)));

  if (startsWithAny(["BTC", "ETH", "SOL", "XRP", "DOGE", "LTC", "ADA", "XBT"]) || /bitcoin|ethereum|solana|ripple|crypto/i.test(s)) return "crypto";
  if (startsWithAny(["XAU", "XAG", "XPT", "XPD"]) || /gold|silver|platinum/i.test(s)) return "metals";
  // Energy futures restart an hour after the FX week does (18:00 vs 17:00 ET
  // on Sunday), so they get their own class rather than inheriting the FX time.
  if (startsWithAny(["WTI", "BRENT", "CL", "USOIL", "UKOIL", "NG"]) || /crude|oil|natural gas|wti/i.test(s)) return "energy";
  if (startsWithAny(["SPX", "SP500", "US500", "US100", "NASDAQ", "NAS100", "NDX", "US30", "DJI", "DAX", "GER40", "UK100", "FTSE", "JP225"]) || /S&P|Nikkei/i.test(s) || /\bDow\b/i.test(s) || /index/i.test(s)) return "indices";
  return "forex";
}

function utcClock (date) {
  return `${String(date.getUTCHours()).padStart(2, "0")}:${String(date.getUTCMinutes()).padStart(2, "0")}`;
}

function etClock (date) {
  const p = etParts(date);
  return `${p.hour === "24" ? "00" : p.hour}:${p.minute}`;
}

function humanDuration (minutes) {
  const m = Math.max(1, Math.round(minutes));
  const days = Math.floor(m / 1440);
  const hours = Math.floor((m % 1440) / 60);
  const mins = m % 60;
  if (days) return `${days}d ${hours}h`;
  if (hours) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

function utcDayLabel (now, target) {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const day = Date.UTC(target.getUTCFullYear(), target.getUTCMonth(), target.getUTCDate());
  const diff = Math.round((day - today) / DAY_MS);
  if (diff === 0) return "today";
  if (diff === 1) return "tomorrow";
  return DOW_NAME[target.getUTCDay()];
}

// A plain-text notice to show above any DeskAi answer while the relevant
// market is shut. Returns null when the market the user is asking about is
// genuinely open. Crypto keeps trading through the weekend, so it gets its
// own note instead of the closure wording.
export function buildMarketNotice (status, assetClass = "forex", now = new Date()) {
  if (assetClass === "crypto") {
    if (status.isOpen) return null;
    return "Crypto trades 24/7 — this market is open through the weekend, though liquidity is usually thinner than on a normal weekday. The forex, gold and index cash markets are closed.";
  }

  if (status.isOpen || !status.nextOpen) return null;

  const reopen = assetClass === "energy" ? new Date(status.nextOpen.getTime() + 60 * 60 * 1000) : status.nextOpen;
  const label = utcDayLabel(now, reopen);
  const when = `${label === "today" || label === "tomorrow" ? label : `on ${label}`} at ${etClock(reopen)} ET (${utcClock(reopen)} UTC)`;
  const away = humanDuration(assetClass === "energy" ? status.opensInMinutes + 60 : status.opensInMinutes);
  const lead = assetClass === "energy"
    ? `crude oil futures reopen ${when}, in ${away}; forex, gold/silver and index cash markets resume an hour earlier`
    : `forex, gold/silver and index cash markets reopen ${when}, in ${away}`;

  return `Markets are closed right now — ${lead}. Crypto trades 24/7 through the weekend.`;
}

// The two windows a "weekly analysis" answer is built from. On Saturday and
// Sunday "last week" means the trading week that just ended; on weekdays it
// means the previous full Monday-to-Friday week.
// NYSE/Nasdaq cash session: 09:30–16:00 America/New_York, Monday–Friday.
// Shared by the server-rendered instrument hero and the brief job so the
// status shown in the first HTML matches what the browser later computes.
export function isIndexCashOpen (now = new Date()) {
  const p = etParts(now);
  const hour = p.hour === "24" ? 0 : Number(p.hour);
  const minutes = hour * 60 + Number(p.minute);
  const weekday = ET_DOW[p.weekday];
  return weekday >= 1 && weekday <= 5 && minutes >= 9 * 60 + 30 && minutes < 16 * 60;
}

// The four FX sessions as plain labels, using the same UTC windows the
// instrument engine has always shown.
export function activeFxSessions (now = new Date()) {
  const h = now.getUTCHours();
  const sessions = [];
  if (h >= 22 || h < 7) sessions.push("Sydney");
  if (h >= 0 && h < 9) sessions.push("Tokyo");
  if (h >= 8 && h < 17) sessions.push("London");
  if (h >= 13 && h < 22) sessions.push("New York");
  return sessions.length ? sessions.join(" / ") : "Between sessions";
}

export function getWeekWindows (now = new Date()) {
  const dow = now.getUTCDay();
  const weekend = dow === 6 || dow === 0;

  const monday = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const shift = (dow === 0 ? 7 : dow) - 1;
  monday.setUTCDate(monday.getUTCDate() - shift);

  const addDays = (d, n) => new Date(d.getTime() + n * DAY_MS);

  const lastStart = weekend ? monday : addDays(monday, -7);
  const lastEnd = weekend ? now : monday;
  const nextStart = addDays(monday, 7);
  const nextEnd = addDays(nextStart, 7);

  return {
    lastStart, lastEnd, nextStart, nextEnd,
    lastLabel: weekend ? "the trading week that just ended" : "last completed trading week",
  };
}
