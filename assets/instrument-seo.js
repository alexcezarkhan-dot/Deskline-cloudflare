// DeskTerminal Instrument SEO module — the static, crawlable sections that sit
// around the live price on /commodities/gold and /forex/eur-usd: daily
// technical levels, upcoming catalysts, correlated markets and a per-pair
// pip/position-size calculator. Loaded only on pages that include the
// #instrumentSeo config element; every other instrument page is untouched.
//
// Values are computed from the same free sources the rest of the site uses:
// /api/instrument-technicals (Yahoo daily candles), /api/econ-calendar and
// /api/market-quotes. Nothing is hardcoded or invented.

(function () {
  const cfgEl = document.getElementById("instrumentSeo");
  if (!cfgEl) return;

  const cfg = {
    key: cfgEl.dataset.key,
    decimals: parseInt(cfgEl.dataset.decimals || "2", 10),
    countries: (cfgEl.dataset.countries || "USD").split(",").map((s) => s.trim()),
    valuePerLot: parseFloat(cfgEl.dataset.valuePerLot || "10"),
    unitsPerLot: parseFloat(cfgEl.dataset.unitsPerLot || "100000"),
    unitLabel: cfgEl.dataset.unitLabel || "units",
  };

  function fmt(value, decimals) {
    if (!Number.isFinite(value)) return "—";
    return Number(value).toLocaleString("en-US", {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    });
  }

  function fmtCompact(value) {
    if (!Number.isFinite(value)) return "—";
    return fmt(value, Math.abs(value) < 10 ? 4 : 2);
  }

  function setText(id, text) {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  }

  /* ---------------- Daily technical levels ---------------- */
  async function loadTechnicals() {
    const note = document.getElementById("techNote");
    let data;
    try {
      const res = await fetch(`/api/instrument-technicals?key=${encodeURIComponent(cfg.key)}`);
      data = await res.json();
      if (!res.ok || data.error) throw new Error(data.error || "unavailable");
    } catch (e) {
      // Keep whatever the server rendered (real levels or an honest note);
      // only explain the failure when the cells are still placeholders.
      const cell = document.querySelector('[data-tech="r2"]');
      const filled = cell && cell.textContent.trim() && cell.textContent.trim() !== "—";
      if (!filled && note) note.textContent = "Daily technical levels are unavailable right now. The live chart above still updates in real time.";
      return;
    }

    const d = cfg.decimals;
    const decimalsFor = (key) => (key === "rsi14" ? 1 : d);
    const values = {
      r2: data.pivots?.r2,
      r1: data.pivots?.r1,
      p: data.pivots?.p,
      s1: data.pivots?.s1,
      s2: data.pivots?.s2,
      sma50: data.sma50,
      sma200: data.sma200,
      rsi14: data.rsi14,
      w52h: data.week52High,
      w52l: data.week52Low,
    };

    document.querySelectorAll("[data-tech]").forEach((cell) => {
      const key = cell.dataset.tech;
      cell.textContent = fmt(values[key], decimalsFor(key));
    });

    const ref = Number.isFinite(data.refPrice) ? data.refPrice : null;
    const priceAbove = (level) =>
      Number.isFinite(level) && ref !== null ? ref > level : null;

    document.querySelectorAll("[data-signal]").forEach((cell) => {
      const key = cell.dataset.signal;
      cell.textContent = "";
      cell.className = "sig";

      if (key === "rsi14") {
        const rsi = values.rsi14;
        if (!Number.isFinite(rsi)) return;
        if (rsi >= 70) {
          cell.textContent = "Overbought (>70)";
          cell.classList.add("down");
        } else if (rsi <= 30) {
          cell.textContent = "Oversold (<30)";
          cell.classList.add("up");
        } else {
          cell.textContent = "Neutral (30–70)";
        }
        return;
      }

      if (key === "sma50" || key === "sma200") {
        const isAbove = priceAbove(values[key]);
        if (isAbove === null) return;
        cell.textContent = isAbove ? "Price above" : "Price below";
        cell.classList.add(isAbove ? "up" : "down");
        return;
      }

      if (key === "w52h" || key === "w52l") {
        const isAbove = priceAbove(values[key]);
        if (isAbove === null) return;
        cell.textContent = isAbove ? "Price above" : "Price below";
        return;
      }

      const isAbove = priceAbove(values[key]);
      if (isAbove === null) return;
      cell.textContent = isAbove ? "Price above" : "Price below";
    });

    if (note) {
      note.textContent = `${data.sourceNote || ""} Levels calculated from the last completed daily session (${data.sessionDate}).`;
    }
    setText("techAsOf", `Updated ${new Date(data.updatedAt).toUTCString().slice(17, 22)} UTC`);
  }

  /* ---------------- Upcoming high-impact catalysts ---------------- */
  async function loadCatalysts() {
    const list = document.getElementById("catalystsList");
    if (!list) return;
    const serverItems = list.querySelectorAll(".catalyst").length > 0 &&
      !list.querySelector(".insight-loading");
    try {
      const res = await fetch("/api/econ-calendar");
      const data = await res.json();
      if (!res.ok || !Array.isArray(data.events)) throw new Error("unavailable");

      const now = Date.now() - 60 * 60 * 1000;
      const events = data.events
        .filter((e) => cfg.countries.includes(e.currency))
        .filter((e) => Number(e.importance) >= 2)
        .filter((e) => new Date(e.date).getTime() >= now)
        .sort((a, b) => new Date(a.date) - new Date(b.date));

      // High-impact events first, then medium-impact ones to fill the list.
      const high = events.filter((e) => Number(e.importance) === 3);
      const rest = events.filter((e) => Number(e.importance) !== 3);
      const picked = [...high, ...rest].slice(0, 3);

      if (!picked.length) {
        if (serverItems) return;
        list.innerHTML = `<div class="catalyst"><span class="catalyst-name">No high-impact ${cfg.countries.join(" or ")} events scheduled in the calendar window.</span></div>`;
        return;
      }

      list.innerHTML = picked
        .map((e) => {
          const when = new Date(e.date);
          const day = when.toLocaleDateString("en-US", {
            weekday: "short", month: "short", day: "numeric", timeZone: "UTC",
          });
          const time = when.toLocaleTimeString("en-US", {
            hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "UTC",
          });
          return `<div class="catalyst">
            <span class="catalyst-date">${day}<br>${time} UTC</span>
            <span class="catalyst-name">${escapeHtml(e.event)}</span>
            <span class="catalyst-meta">${escapeHtml(e.currency)} · ${Number(e.importance) === 3 ? "High" : "Medium"} impact</span>
          </div>`;
        })
        .join("");
    } catch (e) {
      if (serverItems) return;
      list.innerHTML = `<div class="catalyst"><span class="catalyst-name">Economic calendar is unavailable right now.</span></div>`;
    }
  }

  function escapeHtml(str) {
    if (str === null || str === undefined) return "";
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  /* ---------------- Correlated markets with live mini-tickers ---------------- */
  async function loadCorrelated() {
    const grid = document.getElementById("relatedGrid");
    const items = window.INSTRUMENT_CORRELATED || [];
    if (!grid || !items.length) return;

    // If the server already rendered these cards, keep their real prices and
    // only refresh the quote cells; rebuilding would blank them to em dashes
    // whenever the quote fetch is slow or blocked.
    const existing = grid.querySelectorAll(".corr-card").length;
    if (existing !== items.length) {
      grid.innerHTML = items
        .map(
          (r) => `<a class="corr-card" href="/${r.cat}/${r.key}/">
          <span class="corr-name">${escapeHtml(r.label)}</span>
          <span class="corr-price mono" data-corr-price="${r.key}">—</span>
          <span class="corr-change mono" data-corr-change="${r.key}">—</span>
        </a>`
        )
        .join("");
    }

    try {
      const res = await fetch("/api/market-quotes");
      const data = await res.json();
      const quotes = data.quotes || {};
      items.forEach((r) => {
        const inst = window.INSTRUMENTS && window.INSTRUMENTS[r.key];
        const quote = inst && quotes[inst.tvSymbol];
        const priceEl = grid.querySelector(`[data-corr-price="${r.key}"]`);
        const changeEl = grid.querySelector(`[data-corr-change="${r.key}"]`);
        if (!quote || !priceEl || !changeEl) return;
        priceEl.textContent = fmtCompact(quote.price);
        if (Number.isFinite(quote.changePct)) {
          const up = quote.changePct >= 0;
          changeEl.textContent = `${up ? "+" : ""}${quote.changePct.toFixed(2)}%`;
          changeEl.classList.add(up ? "up" : "down");
        }
      });
    } catch (e) {
      /* prices stay as em dashes; the links still work */
    }
  }

  /* ---------------- Pip value & position size calculator ---------------- */
  function initCalculator() {
    const panel = document.getElementById("pipCalc");
    if (!panel) return;
    const balance = document.getElementById("calcBalance");
    const risk = document.getElementById("calcRisk");
    const stop = document.getElementById("calcStop");
    const outRisk = document.getElementById("calcOutRisk");
    const outLots = document.getElementById("calcOutLots");
    const outUnits = document.getElementById("calcOutUnits");
    const outValue = document.getElementById("calcOutValue");
    if (!balance || !risk || !stop) return;

    function run() {
      const bal = parseFloat(balance.value);
      const pct = parseFloat(risk.value);
      const stopUnits = parseFloat(stop.value);
      if (!Number.isFinite(bal) || !Number.isFinite(pct) || !Number.isFinite(stopUnits) || stopUnits <= 0) {
        [outRisk, outLots, outUnits, outValue].forEach((el) => el && (el.textContent = "—"));
        return;
      }
      const riskUsd = (bal * pct) / 100;
      const lots = riskUsd / (stopUnits * cfg.valuePerLot);
      if (outRisk) outRisk.textContent = `$${fmt(riskUsd, 2)}`;
      if (outLots) outLots.textContent = `${fmt(lots, 2)} lots`;
      if (outUnits) {
        const units = lots * cfg.unitsPerLot;
        const dp = Math.abs(units) >= 100 ? 0 : Math.abs(units) >= 1 ? 2 : 4;
        outUnits.textContent = `${fmt(units, dp)} ${cfg.unitLabel}`;
      }
      if (outValue) outValue.textContent = `$${fmt(stopUnits * cfg.valuePerLot, 2)}`;
    }

    [balance, risk, stop].forEach((el) => el.addEventListener("input", run));
    run();
  }

  /* ---------------- Visible "last updated" stamp on the DeskAi brief ---------------- */
  function watchBrief() {
    const main = document.getElementById("insightMain");
    const stamp = document.getElementById("briefUpdated");
    if (!main || !stamp) return;
    // A server-rendered brief carries its real generation time; do not relabel
    // it with the visitor's clock.
    if (stamp.dataset.server === "1") return;
    const mark = () => {
      if (!main.textContent || /Generating|isn't available/i.test(main.textContent)) return false;
      const now = new Date();
      const hh = String(now.getUTCHours()).padStart(2, "0");
      const mm = String(now.getUTCMinutes()).padStart(2, "0");
      const day = String(now.getUTCDate()).padStart(2, "0");
      const mon = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][now.getUTCMonth()];
      stamp.textContent = `${day} ${mon} ${now.getUTCFullYear()}, ${hh}:${mm} UTC`;
      return true;
    };
    if (mark()) return;
    const observer = new MutationObserver(() => {
      if (mark()) observer.disconnect();
    });
    observer.observe(main, { childList: true, subtree: true, characterData: true });
  }

  loadTechnicals();
  loadCatalysts();
  loadCorrelated();
  initCalculator();
  watchBrief();
})();
