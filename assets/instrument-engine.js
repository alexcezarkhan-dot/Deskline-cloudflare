// DeskTerminal Instrument Engine — one shared engine for every /forex,
// /commodities, /crypto, /indices page. Reads window.CURRENT_INSTRUMENT_KEY
// (set inline in each page) plus window.INSTRUMENTS (instruments-data.js).
// Nothing here is per-instrument hardcoded text — everything is computed or
// fetched live.

(function () {
  const key = window.CURRENT_INSTRUMENT_KEY;
  const inst = window.INSTRUMENTS[key];
  if (!inst) { console.error('Unknown instrument key:', key); return; }

  // Pages that author their own H1, title, FAQ and related-markets block opt
  // out with window.INSTRUMENT_SEO_MODE = true so the engine doesn't overwrite
  // them. Every other instrument page runs exactly as before.
  const seoMode = !!window.INSTRUMENT_SEO_MODE;

  // Escapes HTML special characters before inserting external text (news
  // headlines, economic event names, AI-generated analysis) into the page.
  // Since this one file drives all 18 instrument pages, this single fix
  // protects every one of them.
  function escapeHtml(str){
    if(str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function newsImageUrl(src, width){
    if(!src) return '';
    let u;
    try { u = new URL(src); } catch (e) { return src; }
    if(u.protocol !== 'https:') return src;
    if(u.hostname === 'deskterminal.com' && u.pathname === '/api/news-image') {
      if (width) u.searchParams.set('w', String(width));
      return u.pathname + '?' + u.searchParams.toString();
    }
    if(u.hostname !== 'odlyvhxhktdjrydpkmta.supabase.co' && u.hostname !== 'images.pexels.com') return src;
    return '/api/news-image?u=' + encodeURIComponent(u.href) + (width ? '&w=' + width : '');
  }

  /* ---------------- Market session / status (computed live, not hardcoded) ---------------- */
  function getForexStatus() {
    const now = new Date();
    const day = now.getUTCDay(); // 0=Sun..6=Sat
    const hour = now.getUTCHours();
    // Forex week: opens Sun 22:00 UTC, closes Fri 22:00 UTC
    const closed = (day === 6) || (day === 0 && hour < 22) || (day === 5 && hour >= 22);
    return closed ? 'Closed' : 'Open';
  }
  function getActiveForexSessions() {
    const h = new Date().getUTCHours();
    const sessions = [];
    if (h >= 22 || h < 7) sessions.push('Sydney');
    if (h >= 0 && h < 9) sessions.push('Tokyo');
    if (h >= 8 && h < 17) sessions.push('London');
    if (h >= 13 && h < 22) sessions.push('New York');
    return sessions.length ? sessions.join(' / ') : 'Between sessions';
  }
  function getIndexStatus() {
    // NYSE/Nasdaq cash session: 9:30–16:00 America/New_York, Mon–Fri (DST-aware via Intl)
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York', hour12: false,
      weekday: 'short', hour: '2-digit', minute: '2-digit'
    }).formatToParts(new Date());
    const map = {};
    parts.forEach(p => map[p.type] = p.value);
    const weekday = map.weekday;
    const minutesSinceMidnight = parseInt(map.hour) * 60 + parseInt(map.minute);
    const isWeekday = !['Sat', 'Sun'].includes(weekday);
    const open = isWeekday && minutesSinceMidnight >= (9 * 60 + 30) && minutesSinceMidnight < (16 * 60);
    return open ? 'Open' : 'Closed';
  }

  function computeSessionInfo() {
    if (inst.session === 'crypto') return { status: 'Open', session: '24/7' };
    if (inst.session === 'indices') return { status: getIndexStatus(), session: 'NYSE / Nasdaq cash session' };
    if (inst.session === 'forex' || inst.session === 'commodities') {
      return { status: getForexStatus(), session: getActiveForexSessions() };
    }
    return { status: '—', session: '—' };
  }

  /* ---------------- Live price fetching ---------------- */
  // The Market terminal's quote feed already covers every instrument here with
  // a real intraday high/low (Yahoo for FX/indices/futures, gold-api spot
  // anchored to futures for metals). Fetch it once and reuse, so instrument
  // pages show the same coherent price/change/range set as the terminal.
  let marketQuotePromise = null;
  function timeoutSignal(ms) {
    try { return AbortSignal.timeout(ms); } catch (e) { return undefined; }
  }
  function getMarketQuote() {
    if (!marketQuotePromise) {
      marketQuotePromise = fetch('/api/market-quotes', { signal: timeoutSignal(6000) })
        .then(res => (res.ok ? res.json() : null))
        .then(data => (data && data.quotes && data.quotes[inst.tvSymbol]) || null)
        .catch(() => null);
    }
    return marketQuotePromise;
  }
  function num(v) { return Number.isFinite(v) ? v : null; }

  async function fetchPrice() {
    // One source of truth: the shared Market quote feed that also drives the
    // server-rendered hero and snapshot. No direct third-party fetches here.
    const quote = await getMarketQuote();
    if (quote && Number.isFinite(quote.price)) {
      return {
        price: quote.price,
        prevClose: num(quote.prevClose),
        changePct: num(quote.changePct),
        dayHigh: num(quote.high),
        dayLow: num(quote.low),
        time: num(quote.time),
      };
    }
    return { price: null, prevClose: null, changePct: null, dayHigh: null, dayLow: null, time: null };
  }
  function pad2(n) { return String(n).padStart(2, '0'); }
  function utcStampYmd(input) {
    const d = input instanceof Date ? input : new Date(input);
    if (isNaN(d.getTime())) return '';
    return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())} UTC`;
  }
  function fmtFixed(n, decimals) {
    if (!Number.isFinite(n)) return '—';
    return Number(n).toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
  }
  function fmtSignedAbs(value, money, decimals) {
    if (!Number.isFinite(value)) return '';
    const sign = value >= 0 ? '+' : '-';
    return `${sign}${money ? '$' : ''}${fmtFixed(Math.abs(value), decimals)}`;
  }
  function fmtPriceDecimals(n) { return Number.isFinite(n) && Math.abs(n) < 10 ? 4 : 2; }
  function freshnessFor(timeMs) {
    if (!Number.isFinite(timeMs)) return 'Unavailable';
    const age = Date.now() - timeMs;
    if (age > 24 * 3600 * 1000) return 'Last available';
    if (age > 15 * 60 * 1000) return 'Delayed';
    return 'Live';
  }
  function fmtPrice(n) {
    if (n === null || n === undefined || isNaN(n)) return '—';
    return fmtFixed(n, fmtPriceDecimals(n));
  }
  function fmtChangePct(pct) {
    if (!Number.isFinite(pct)) return '';
    const r = Math.round(pct * 100) / 100;
    return (r > 0 ? '+' : '') + r.toFixed(2) + '%';
  }

  /* ---------------- Snapshot sentence / FAQ / schema sync ---------------- */
  function snapshotConfig() {
    const el = document.getElementById('priceSnapshot');
    if (!el) return null;
    const d = el.dataset;
    return {
      sentenceName: d.sentenceName || inst.name,
      question: d.question || '',
      citationName: d.citationName || inst.name,
      unit: d.unit || '',
      money: d.money === '1',
      canonical: d.canonical || location.href.split('#')[0],
    };
  }
  function updateFaqSchema(question, answer) {
    const scripts = document.querySelectorAll('script[type="application/ld+json"]');
    for (let i = 0; i < scripts.length; i++) {
      const s = scripts[i];
      if (s.textContent.indexOf('"FAQPage"') === -1) continue;
      try {
        const obj = JSON.parse(s.textContent);
        if (!obj || obj['@type'] !== 'FAQPage' || !Array.isArray(obj.mainEntity)) continue;
        const found = obj.mainEntity.find(it => it && it.name === question);
        if (found) found.acceptedAnswer = { '@type': 'Answer', text: answer };
        else obj.mainEntity.unshift({ '@type': 'Question', name: question, acceptedAnswer: { '@type': 'Answer', text: answer } });
        s.textContent = JSON.stringify(obj, null, 2);
      } catch (e) { /* leave schema untouched */ }
      return;
    }
  }
  function updateSnapshot(priceData) {
    const cfg = snapshotConfig();
    if (!cfg || priceData.price === null) return;
    const price = priceData.price;
    const decimals = fmtPriceDecimals(price);
    const timeMs = priceData.time ? priceData.time * 1000 : Date.now();
    const iso = new Date(timeMs).toISOString();
    const stamp = utcStampYmd(timeMs);
    const priceText = `${cfg.money ? '$' : ''}${fmtFixed(price, decimals)}${cfg.unit ? ' ' + cfg.unit : ''}`;
    const changeAbs = priceData.prevClose !== null ? price - priceData.prevClose : null;
    const pct = priceData.changePct;
    let changePart = '';
    if (changeAbs !== null && pct !== null) {
      changePart = `, ${fmtSignedAbs(changeAbs, cfg.money, decimals)} (${fmtChangePct(pct)}) against the previous daily close`;
    } else if (pct !== null) {
      changePart = `, ${fmtChangePct(pct)} against the previous daily close`;
    }
    const sentence = `${cfg.sentenceName} last traded at ${priceText}${changePart}. Snapshot taken ${stamp}.`;
    const range = (priceData.dayLow !== null && priceData.dayHigh !== null)
      ? `Today's range so far is ${cfg.money ? '$' : ''}${fmtFixed(priceData.dayLow, decimals)} to ${cfg.money ? '$' : ''}${fmtFixed(priceData.dayHigh, decimals)}.`
      : '';
    const set = (id, text) => { const el = document.getElementById(id); if (el) el.textContent = text; };
    set('snapSentence', sentence);
    set('snapRange', range);
    set('snapCitation', `Suggested citation: DeskTerminal, '${cfg.citationName} price and chart', ${cfg.canonical}, figures as of ${stamp}. Indicative price from third-party feeds, not a broker quote.`);
    const obs = document.getElementById('snapObserved');
    if (obs) { obs.setAttribute('datetime', iso); obs.textContent = stamp; }
    const fresh = document.getElementById('snapFreshness');
    if (fresh) {
      const label = freshnessFor(timeMs);
      fresh.textContent = label;
      fresh.className = 'snapshot-fresh ' + label.toLowerCase().replace(/\s+/g, '-');
    }
    const sessionInfo = computeSessionInfo();
    set('snapState', `${sessionInfo.status}${sessionInfo.status === 'Closed' ? ' (last close)' : ''} · ${sessionInfo.session}`);
    if (cfg.question) {
      const answer = sentence + (range ? ' ' + range : '');
      const container = document.getElementById('faqContainer');
      if (container) {
        const firstQ = container.querySelector('.faq-q');
        const firstA = container.querySelector('.faq-a');
        if (firstQ && firstA && firstQ.textContent.trim() === cfg.question) firstA.textContent = answer;
      }
      updateFaqSchema(cfg.question, answer);
    }
  }

  /* ---------------- Render hero ---------------- */
  async function renderHero() {
    if (!seoMode) {
      document.getElementById('instTitle').textContent = inst.name;
      document.getElementById('instSubtitle').textContent = inst.fullName;
    }
    const priceData = await fetchPrice();
    window.__priceData = priceData;

    // On the server-rendered SEO pages the hero already holds a real price
    // from the edge. Only overwrite a field when the browser fetch actually
    // returned a value, so a slow or blocked quote feed can never turn
    // server-rendered data back into dashes.
    if (priceData.price !== null) {
      const decimals = fmtPriceDecimals(priceData.price);
      document.getElementById('heroPrice').textContent = fmtFixed(priceData.price, decimals);
      const timeMs = priceData.time ? priceData.time * 1000 : Date.now();
      const iso = new Date(timeMs).toISOString();
      document.getElementById('statUpdated').innerHTML = `<time datetime="${iso}">${utcStampYmd(timeMs)}</time>`;

      const cfg = snapshotConfig();
      const money = !!(cfg && cfg.money);
      const changeEl = document.getElementById('heroChange');
      const changeAbs = priceData.prevClose !== null ? priceData.price - priceData.prevClose : null;
      const pct = priceData.changePct;
      if (changeAbs !== null && pct !== null) {
        changeEl.textContent = `${fmtSignedAbs(changeAbs, money, decimals)} (${fmtChangePct(pct)})`;
        changeEl.className = 'hero-change mono ' + (pct >= 0 ? 'up' : 'down');
      } else if (pct !== null) {
        changeEl.textContent = fmtChangePct(pct);
        changeEl.className = 'hero-change mono ' + (pct >= 0 ? 'up' : 'down');
      } else if (!seoMode) {
        changeEl.textContent = '—';
      }

      const setStat = (id, value) => {
        const el = document.getElementById(id);
        if (!el) return;
        if (value !== null) el.textContent = fmtFixed(value, decimals);
        else if (!seoMode) el.textContent = '—';
      };
      setStat('statHigh', priceData.dayHigh);
      setStat('statLow', priceData.dayLow);
      setStat('statPrevClose', priceData.prevClose);
      if (priceData.dayHigh !== null && priceData.dayLow !== null) {
        document.getElementById('statRange').textContent = fmtFixed(priceData.dayHigh - priceData.dayLow, decimals);
      } else if (!seoMode) {
        document.getElementById('statRange').textContent = '—';
      }
      updateSnapshot(priceData);
    } else if (!seoMode) {
      document.getElementById('heroPrice').textContent = '—';
      document.getElementById('heroChange').textContent = '—';
      ['statHigh', 'statLow', 'statRange', 'statPrevClose'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.textContent = '—';
      });
    }
    document.getElementById('statSpread').textContent = 'N/A (broker-specific)';

    const sessionInfo = computeSessionInfo();
    const statusEl = document.getElementById('statStatus');
    statusEl.textContent = sessionInfo.status;
    statusEl.className = 'hero-stat-value ' + (sessionInfo.status === 'Open' ? 'status-open' : 'status-closed');
    document.getElementById('statSession').textContent = sessionInfo.session;

    return priceData;
  }

  /* ---------------- TradingView chart ---------------- */
  function loadChart() {
    const container = document.getElementById('chartContainer');
    container.innerHTML = '';
    const script = document.createElement('script');
    script.type = 'text/javascript';
    script.src = 'https://s3.tradingview.com/external-embedding/embed-widget-advanced-chart.js';
    script.async = true;
    script.text = JSON.stringify({
      autosize: true, symbol: inst.tvSymbol, interval: '60', range: '5D', timezone: 'Etc/UTC',
      theme: 'dark', style: '1', locale: 'en', toolbar_bg: '#151A22',
      enable_publishing: false, allow_symbol_change: false, hide_legend: true,
      hide_side_toolbar: false, withdateranges: true, calendar: false,
      support_host: 'https://www.tradingview.com',
    });
    const wrap = document.createElement('div');
    wrap.className = 'tradingview-widget-container';
    wrap.style.height = '100%';
    wrap.appendChild(script);
    container.appendChild(wrap);

    // DeskTerminal mark over the widget's attribution logo. The widget's logo
    // lives inside a cross-origin iframe, so an overlay that takes the pointer
    // is the only way to keep it from expanding on hover. Anchored to the chart
    // container so the offset matches regardless of panel padding.
    if (!container.querySelector('.chart-brand')) {
      const brand = document.createElement('span');
      brand.className = 'chart-brand';
      brand.setAttribute('aria-hidden', 'true');
      brand.innerHTML = '<span class="chart-brand-pill"><span class="cb-mark">DT</span><span class="cb-name">DeskTerminal</span></span>';
      container.appendChild(brand);
    }
  }

  /* ---------------- AI insight (summary, sentiment, trend, FAQ) ---------------- */
  async function loadInsight(priceData, headlines) {
    const mainEl = document.getElementById('insightMain');
    const sideEl = document.getElementById('insightSide');
    // A server-rendered brief (stored or derived) is authoritative. Calling
    // the AI endpoint here would generate a second brief per visitor and
    // replace the crawlable text, so the browser only asks when the server
    // could not render one.
    const stamp = document.getElementById('briefUpdated');
    if (seoMode && stamp && stamp.dataset.server === '1') return;
    try {
      const res = await fetch('/api/instrument-insight', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: inst.name, fullName: inst.fullName,
          price: priceData.price, changePct: priceData.changePct,
          dayHigh: priceData.dayHigh, dayLow: priceData.dayLow,
          recentHeadlines: headlines,
        }),
      });
      const data = await res.json();
      if (data.error) throw new Error(data.error);

      mainEl.innerHTML = `
        <h3>Today's Market Summary</h3>
        <p>${escapeHtml(data.summary) || '—'}</p>
        <h3>Why ${escapeHtml(inst.name)} Is Moving Today</h3>
        <p>${escapeHtml(data.whyMoving) || '—'}</p>
        <h3>Technical Summary</h3>
        <p>${escapeHtml(data.technicalSummary) || '—'}</p>
      `;
      sideEl.innerHTML = `
        <div class="insight-stat"><div class="insight-stat-label">Sentiment</div><div class="insight-stat-value ${escapeHtml(data.sentiment)}">${escapeHtml(data.sentiment) || '—'}</div></div>
        <div class="insight-stat"><div class="insight-stat-label">Trend</div><div class="insight-stat-value ${escapeHtml(data.trend)}">${escapeHtml(data.trend) || '—'}</div></div>
        <div class="insight-stat"><div class="insight-stat-label">Volatility</div><div class="insight-stat-value">${escapeHtml(data.volatility) || '—'}</div></div>
        <div class="insight-stat"><div class="insight-stat-label">Est. Support</div><div class="insight-stat-value">${escapeHtml(data.supportLevel) || '—'}</div></div>
        <div class="insight-stat"><div class="insight-stat-label">Est. Resistance</div><div class="insight-stat-value">${escapeHtml(data.resistanceLevel) || '—'}</div></div>
      `;

      renderFaq(data.faq || []);
    } catch (e) {
      mainEl.innerHTML = `<p class="insight-loading">AI market analysis isn't available right now — it may not be set up on this site yet.</p>`;
      sideEl.innerHTML = '';
    }
  }

  /* ---------------- FAQ (visible + matching schema) ---------------- */
  function renderFaq(faqItems) {
    if (seoMode) return; // page ships its own visible FAQ and matching schema
    const container = document.getElementById('faqContainer');
    if (!faqItems.length) {
      container.innerHTML = '<p class="insight-loading">FAQ not available right now.</p>';
      return;
    }
    container.innerHTML = faqItems.map(item => `
      <div class="faq-item">
        <div class="faq-q">${escapeHtml(item.q)}</div>
        <div class="faq-a">${escapeHtml(item.a)}</div>
      </div>
    `).join('');

    // Inject matching FAQPage schema now that we have real content (see note
    // in project docs: dynamically-injected schema relies on Googlebot's JS
    // execution, which is generally reliable but not guaranteed instant).
    const schema = {
      '@context': 'https://schema.org', '@type': 'FAQPage',
      mainEntity: faqItems.map(item => ({
        '@type': 'Question', name: item.q,
        acceptedAnswer: { '@type': 'Answer', text: item.a },
      })),
    };
    const script = document.createElement('script');
    script.type = 'application/ld+json';
    script.textContent = JSON.stringify(schema);
    document.head.appendChild(script);
  }

  /* ---------------- News (filtered for this instrument) ---------------- */
  async function loadNews() {
    const container = document.getElementById('newsGrid');
    // SEO pages already carry server-rendered cards that link to this site's
    // own /news/ stories. Leave them in place; the external wire feed is only
    // used on pages without server rendering.
    if (seoMode) return [];
    try {
      const filter = inst.newsKeywords.join(',');
      const res = await fetch(`/api/news-feed?filter=${encodeURIComponent(filter)}`);
      const data = await res.json();
      if (data.error || !data.items) throw new Error('no items');
      if (!data.items.length) {
        container.innerHTML = '<p class="insight-loading">No recent headlines specifically matched to this instrument right now.</p>';
        return [];
      }
      container.innerHTML = data.items.slice(0, 9).map(item => `
        <a class="news-card" href="${escapeHtml(item.link)}" target="_blank" rel="noopener">
          ${item.image
            ? `<img class="news-card-img" src="${escapeHtml(newsImageUrl(item.image, 400))}" srcset="${escapeHtml(newsImageUrl(item.image, 200))} 200w, ${escapeHtml(newsImageUrl(item.image, 400))} 400w" sizes="(max-width: 760px) 100vw, 320px" alt="" loading="lazy" decoding="async" onerror="this.outerHTML='<div class=&quot;news-card-img placeholder&quot;>📰</div>'">`
            : `<div class="news-card-img placeholder">📰</div>`}
          <div class="news-card-body">
            <div class="news-card-title">${escapeHtml(item.title)}</div>
            <div class="news-card-summary">${escapeHtml(item.description) || ''}</div>
            <div class="news-card-meta">${escapeHtml(item.source)} · ${item.pubDate ? new Date(item.pubDate).toLocaleString([], {month:'short', day:'numeric', hour:'2-digit', minute:'2-digit'}) : ''}</div>
          </div>
        </a>
      `).join('');
      return data.items.slice(0, 5).map(i => i.title);
    } catch (e) {
      container.innerHTML = '<p class="insight-loading">News is not available right now.</p>';
      return [];
    }
  }

  /* ---------------- Economic events (filtered for this instrument) ---------------- */
  async function loadEvents() {
    const container = document.getElementById('eventsBody');
    const serverRows = container.querySelectorAll('.event-row').length > 0 &&
      !container.querySelector('.insight-loading');
    try {
      const res = await fetch('/api/econ-calendar');
      const data = await res.json();
      if (data.error || !data.events) throw new Error('no events');
      const filtered = data.events
        .filter(e => inst.calendarCountries.includes(e.currency))
        .filter(e => new Date(e.date) >= new Date(Date.now() - 86400000))
        .slice(0, 10);
      if (!filtered.length) {
        if (serverRows) return; // keep the server-rendered rows
        container.innerHTML = '<div class="event-row"><span class="insight-loading">No upcoming events found for this instrument\'s currencies.</span></div>';
        return;
      }
      container.innerHTML = filtered.map(e => `
        <div class="event-row">
          <span class="mono">${new Date(e.date).toLocaleDateString([], {month:'short', day:'numeric'})}</span>
          <span class="mono">${escapeHtml(e.currency) || ''}</span>
          <span class="event-impact" style="background:${e.importance===3?'#FB6B5B':e.importance===2?'#E8B15C':'#7C8598'}"></span>
          <span>${escapeHtml(e.event)}</span>
          <span class="event-val">${escapeHtml(e.actual) || '—'}</span>
          <span class="event-val">${escapeHtml(e.forecast) || '—'}</span>
          <span class="event-val">${escapeHtml(e.previous) || '—'}</span>
        </div>
      `).join('');
    } catch (e) {
      if (serverRows) return; // never replace server-rendered rows with an error
      container.innerHTML = '<div class="event-row"><span class="insight-loading">Economic events are not available right now.</span></div>';
    }
  }

  /* ---------------- Historical performance ---------------- */
  async function loadHistoricalPerformance() {
    const container = document.getElementById('perfGrid');
    const periods = ['1D','1W','1M','3M','6M','1Y','5Y','Max'];
    // The server already filled these cells from daily candles; a failed or
    // source-less client refresh must not replace them with a row of N/A.
    const serverCells = container.querySelectorAll('.perf-cell').length > 0;

    if (inst.priceSource === 'frankfurter') {
      try {
        const res = await fetch(`/api/historical-fx?base=${inst.base}&quote=${inst.quote}`);
        const data = await res.json();
        renderPerf(periods.map(p => ({ label: p, value: data.performance?.[p] })));
      } catch (e) {
        if (!serverCells) renderPerf(periods.map(p => ({ label: p, value: null })));
      }
      return;
    }

    if (inst.priceSource === 'binance') {
      try {
        const res = await fetch(`/api/replay-data?symbol=${inst.binanceSymbol}&interval=1d&limit=1000`);
        const data = await res.json();
        const candles = data.candles || [];
        const current = candles[candles.length - 1]?.close;
        const daysBack = { '1D':1,'1W':7,'1M':30,'3M':90,'6M':182,'1Y':365,'5Y':1000,'Max':1000 };
        const perf = periods.map(p => {
          const idx = Math.max(0, candles.length - 1 - daysBack[p]);
          const past = candles[idx]?.close;
          const value = (current && past) ? ((current - past) / past) * 100 : null;
          return { label: p, value: value !== null ? Math.round(value*100)/100 : null };
        });
        renderPerf(perf);
      } catch (e) {
        if (!serverCells) renderPerf(periods.map(p => ({ label: p, value: null })));
      }
      return;
    }

    // No free historical source integrated for this instrument category yet.
    if (!serverCells) renderPerf(periods.map(p => ({ label: p, value: null })));
  }
  function renderPerf(items) {
    if (seoMode && !items.some(i => Number.isFinite(i.value))) return;
    document.getElementById('perfGrid').innerHTML = items.map(i => `
      <div class="perf-cell">
        <div class="perf-label">${i.label}</div>
        <div class="perf-value ${i.value===null?'na':i.value>=0?'up':'down'}">${i.value===null?'N/A':(i.value>=0?'+':'')+i.value+'%'}</div>
      </div>
    `).join('');
  }

  /* ---------------- Related markets (internal linking) ---------------- */
  function renderRelated() {
    if (seoMode) return; // instrument SEO pages render live correlated tickers instead
    document.getElementById('relatedGrid').innerHTML = inst.related.map(r =>
      `<a class="related-chip" href="/${r.cat}/${r.key}/">${r.label}</a>`
    ).join('');
  }

  /* ---------------- Init ---------------- */
  async function init() {
    // The chart shell and related links do not depend on the quote, so they
    // start immediately; the price refresh fills the server-rendered hero
    // when it arrives.
    loadChart();
    renderRelated();
    const priceData = await renderHero();
    loadEvents();
    loadHistoricalPerformance();
    const headlines = await loadNews();
    await loadInsight(priceData, headlines);
  }
  init();
})();
