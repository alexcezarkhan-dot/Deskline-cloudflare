/* DeskTerminal — News page
   ------------------------------------------------------------------
   One file drives the Latest News feed, the Hot Stories rail, the
   Fundamental / Technical / Education / Bonus panels, the central-bank
   board and DeskAi.

   Data sources, all read-only on load. The external feed is off: every
   story on this page is published by DeskTerminal itself.
     news_posts (Supabase)       stories published from the /admin newsroom
     news/admin-posts.json       optional static seed stories
     news/hot-stories.json       legacy curated picks (still honoured)
     news/central-bank-rates.json newsroom-maintained policy rates

   Nothing on this page writes to the database; publishing happens in
   the /admin console.
*/
(function () {
  'use strict';

  var SUPABASE_URL = 'https://odlyvhxhktdjrydpkmta.supabase.co';
  var SUPABASE_KEY = 'sb_publishable_8mQirQVDHgBFP63rsVrPgw_43dWQv07';
  var sb = window.supabase ? window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY) : null;
  window.dtSb = sb;

  var SECTION_LABELS = {
    hot: 'Hot Stories',
    general: 'Latest News',
    fundamental: 'Fundamental Analysis',
    technical: 'Technical Analysis',
    education: 'Educational News',
    bonus: 'Forex Bonuses'
  };
  // Categories that make up the Latest News feed. Education and Bonus stay in
  // their own panels and never appear in Latest.
  var LATEST_CATEGORIES = ['hot', 'general', 'fundamental', 'technical'];
  // Panels that sit to the side of Latest, each filtered to one category.
  var SIDE_SECTIONS = ['fundamental', 'technical', 'education', 'bonus'];
  var HOT_LIMIT = 8;
  var state = {
    items: [],
    filter: 'all',
    query: '',
    impact: 'all',
    currency: 'all',
    visible: 20,
    lastFetch: null,
    hotItems: [],
    hotIdx: 0,
    hotLocked: false,
    hotTimer: null,
    view: 'latest'
  };

  var editorialPosts = [];
  var publishedPosts = [];
  var legacyHot = [];
  var byId = new Map();
  var tickerItems = [];
  var tickerIndex = 0;
  var seenHighImpact = new Set();
  var firstFeedLoad = true;

  /* ------------------------------- helpers ------------------------------- */

  function $(id) { return document.getElementById(id); }

  function escapeHtml(value) {
    if (value === null || value === undefined) return '';
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // External copy is inserted as text only. Detached parsing never runs
  // scripts or loads images, so this is safe to call before escaping.
  var stripEl = document.createElement('div');
  function stripTags(value) {
    if (!value) return '';
    stripEl.innerHTML = String(value);
    return (stripEl.textContent || '').replace(/\s+/g, ' ').trim();
  }

  function safeHttpUrl(value) {
    if (!value) return '';
    try {
      var url = new URL(String(value), window.location.href);
      return (url.protocol === 'https:' || url.protocol === 'http:') ? url.href : '';
    } catch (e) {
      return '';
    }
  }

  function validDate(value) {
    var d = new Date(value);
    return isNaN(d.getTime()) ? null : d;
  }

  function timeAgo(value) {
    var d = validDate(value);
    if (!d) return 'recently';
    var diff = Date.now() - d.getTime();
    if (diff < 0) diff = 0;
    var min = Math.floor(diff / 60000);
    if (min < 1) return 'just now';
    if (min < 60) return min + ' min ago';
    var hr = Math.floor(min / 60);
    if (hr < 24) return hr + (hr === 1 ? ' hr ago' : ' hrs ago');
    var days = Math.floor(hr / 24);
    if (days < 3) return days + (days === 1 ? ' day ago' : ' days ago');
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  }

  // ForexFactory-style compact stamp for the headline list: "3 hours", "12 mins".
  function shortTimeAgo(value) {
    var d = validDate(value);
    if (!d) return 'recently';
    var diff = Date.now() - d.getTime();
    if (diff < 0) diff = 0;
    var min = Math.floor(diff / 60000);
    if (min < 1) return 'just now';
    if (min < 60) return min + (min === 1 ? ' min' : ' mins');
    var hr = Math.floor(min / 60);
    if (hr < 24) return hr + (hr === 1 ? ' hour' : ' hours');
    var days = Math.floor(hr / 24);
    if (days < 3) return days + (days === 1 ? ' day' : ' days');
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  }

  // ForexFactory-style stamp for the headline meta: "12 min ago", "1 hr 29 min ago".
  function metaAgo(value) {
    var d = validDate(value);
    if (!d) return '';
    var min = Math.max(0, Math.floor((Date.now() - d.getTime()) / 60000));
    if (min < 1) return 'just now';
    if (min < 60) return min + ' min ago';
    var hr = Math.floor(min / 60), rem = min % 60;
    if (hr < 3) return hr + ' hr' + (rem ? ' ' + rem + ' min' : '') + ' ago';
    if (hr < 24) return hr + ' hr ago';
    var days = Math.floor(hr / 24);
    if (days < 3) return days + (days === 1 ? ' day ago' : ' days ago');
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  }

  function pageSize() {
    return window.matchMedia && window.matchMedia('(max-width: 700px)').matches ? 10 : 20;
  }

  function fmtDate(value) {
    var d = validDate(value);
    return d ? d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '';
  }

  // Card images are right-sized through /api/news-image and cached for a year.
  function imageUrl(src, width) {
    if (!src) return '';
    var u;
    try { u = new URL(src); } catch (e) { return src; }
    if (u.protocol !== 'https:') return src;
    if (u.hostname !== 'odlyvhxhktdjrydpkmta.supabase.co' && u.hostname !== 'images.pexels.com') return src;
    return '/api/news-image?u=' + encodeURIComponent(u.href) + (width ? '&w=' + width : '');
  }

  function cardImage(src, hot) {
    if (!src) return '';
    var w200 = escapeHtml(imageUrl(src, 200));
    var w400 = escapeHtml(imageUrl(src, 400));
    var w800 = escapeHtml(imageUrl(src, 800));
    if (hot) {
      return '<img class="ff-thumb" src="' + w800 + '" srcset="' + w400 + ' 400w, ' + w800 + ' 800w" ' +
        'sizes="(max-width: 700px) 76px, 240px" width="240" height="150" alt="" loading="eager" ' +
        'decoding="async" referrerpolicy="no-referrer">';
    }
    return '<img class="ff-thumb" src="' + w400 + '" srcset="' + w200 + ' 200w, ' + w400 + ' 400w" ' +
      'sizes="(max-width: 700px) 68px, 80px" width="80" height="58" alt="" loading="lazy" ' +
      'decoding="async" referrerpolicy="no-referrer">';
  }

  function sourceDomain(link) {
    try { return new URL(link).hostname.replace(/^www\./, ''); } catch (e) { return ''; }
  }

  function faviconFor(link) {
    var domain = sourceDomain(link);
    return domain ? 'https://www.google.com/s2/favicons?domain=' + encodeURIComponent(domain) + '&sz=64' : '';
  }

  function dayLabel(value) {
    var d = validDate(value);
    if (!d) return 'Undated';
    var now = new Date();
    var startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    var startOfItem = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    var diffDays = Math.round((startOfToday - startOfItem) / 86400000);
    if (diffDays === 0) return 'Today';
    if (diffDays === 1) return 'Yesterday';
    return d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
  }

  function normImpact(value) {
    var v = String(value || '').toLowerCase();
    return (v === 'high' || v === 'medium' || v === 'low') ? v : null;
  }

  function normCurrency(value) {
    var v = String(value || '').toUpperCase().replace(/[^A-Z]/g, '');
    if (!v) return null;
    if (v.indexOf('XAU') === 0 || v.indexOf('GOLD') === 0) return 'XAU';
    return v.slice(0, 3);
  }

  function mapCategory(value) {
    var v = String(value || '').toLowerCase();
    if (v.indexOf('hot') !== -1 || v.indexOf('break') !== -1) return 'hot';
    if (v.indexOf('bonus') !== -1) return 'bonus';
    if (v.indexOf('educat') !== -1) return 'education';
    if (v.indexOf('tech') !== -1 || v.indexOf('chart') !== -1 || v.indexOf('analy') !== -1) return 'technical';
    if (v.indexOf('fundamental') !== -1 || v.indexOf('macro') !== -1) return 'fundamental';
    return 'general';
  }

  function isHotStory(item) {
    if (item.category === 'hot') return true;
    if (item.category === 'education' || item.category === 'bonus') return false;
    return !!(item.featured || item.breaking);
  }

  function inLatest(item) {
    return item.category !== 'education' && item.category !== 'bonus';
  }

  function fetchJSON(url, fallback) {
    return fetch(url, { headers: { accept: 'application/json' } })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .catch(function () { return fallback; });
  }

  function updateRelativeTimes(root) {
    (root || document).querySelectorAll('time[data-ts]').forEach(function (el) {
      el.textContent = el.getAttribute('data-fmt') === 'short'
        ? shortTimeAgo(el.getAttribute('data-ts'))
        : metaAgo(el.getAttribute('data-ts'));
    });
  }

  /* ------------------------------ normalise ------------------------------ */

  function storyPath(post) {
    var key = post.slug || post.id;
    return key ? '/news/' + encodeURIComponent(String(key)) : '';
  }

  function normaliseEditorial(post, index) {
    var title = stripTags(post.title);
    if (!title) return null;
    return {
      id: 'ed-' + (post.id || index) + '-' + title.slice(0, 24).replace(/\W+/g, '-').toLowerCase(),
      kind: 'editorial',
      url: storyPath(post),
      title: title,
      description: stripTags(post.description),
      link: safeHttpUrl(post.source_url || post.sourceUrl || post.link),
      image: safeHttpUrl(post.image_url || post.image || post.imageUrl),
      source: stripTags(post.source_name || post.source) || 'DeskTerminal',
      timestamp: post.published_at || post.timestamp || post.pubDate || null,
      impact: normImpact(post.impact),
      currency: normCurrency(post.currency),
      effect: (post.effect === 'strengthen' || post.effect === 'weaken') ? post.effect : null,
      category: mapCategory(post.category),
      featured: !!post.featured,
      breaking: !!post.breaking
    };
  }

  function dedupe(list) {
    var seen = new Set();
    return list.filter(function (item) {
      if (!item) return false;
      var key = (item.link || item.title).toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  function rebuildIndex() {
    byId = new Map();
    state.items.forEach(function (item) { byId.set(item.id, item); });
  }

  /* -------------------------------- tabs --------------------------------- */

  function renderTabs() {
    var tabs = $('newsTabs');
    if (!tabs) return;
    var counts = { all: 0 };
    state.items.forEach(function (item) {
      if (!inLatest(item)) return;
      counts.all += 1;
      var key = item.category;
      counts[key] = (counts[key] || 0) + 1;
    });
    var list = [['all', 'Latest News']];
    LATEST_CATEGORIES.forEach(function (key) {
      // "Latest News" is already the collection tab; don't repeat it for general.
      if (key === 'general') return;
      if (counts[key]) list.push([key, SECTION_LABELS[key]]);
    });
    tabs.hidden = list.length < 2;
    tabs.innerHTML = list.map(function (tab) {
      return '<button type="button" class="ff-tab" role="tab" data-section="' + tab[0] + '"' +
        ' aria-selected="' + (state.filter === tab[0] ? 'true' : 'false') + '">' +
        escapeHtml(tab[1]) + '</button>';
    }).join('');
  }

  /* ------------------------------ latest feed ----------------------------- */

  function currentFiltered() {
    var query = state.query.trim().toLowerCase();
    return state.items.filter(function (item) {
      if (state.filter === 'all') {
        if (!inLatest(item)) return false;
      } else if (state.filter === 'hot') {
        if (!isHotStory(item)) return false;
      } else if (item.category !== state.filter) {
        return false;
      }
      if (state.impact !== 'all' && item.impact !== state.impact) return false;
      if (state.currency !== 'all') {
        if (!item.currency) return false;
        if (state.currency === 'XAU') { if (item.currency !== 'XAU') return false; }
        else if (item.currency !== state.currency) return false;
      }
      if (query) {
        var haystack = (item.title + ' ' + item.description + ' ' + item.source + ' ' + (SECTION_LABELS[item.category] || '')).toLowerCase();
        if (haystack.indexOf(query) === -1) return false;
      }
      return true;
    });
  }

  var ROW_ICON = '<svg class="ff-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M3 1.7h7.5L13 4.2v10.1H3z"/><path d="M5.5 7h5M5.5 9.5h5M5.5 12h3"/></svg>';

  var IMPACT_LABEL = { high: 'High impact', medium: 'Medium impact', low: 'Low impact' };

  // Economic-calendar style impact square: red = high, amber = medium, grey = low.
  // Hovering or focusing it shows the level, like an OS file tooltip.
  function impactChip(item) {
    var level = item.impact;
    if (!level && item.breaking) level = 'high';
    if (!level) return '';
    var label = IMPACT_LABEL[level] || '';
    return '<span class="ff-impact ' + level + '" tabindex="0" role="img" aria-label="' + label + '"' +
      ' data-tip="' + label + '" title="' + label + '"></span>';
  }

  function titleLink(item) {
    var href = item.url || item.link || '';
    if (!href) return '<span class="ff-title">' + escapeHtml(item.title) + '</span>';
    var external = !item.url && !!item.link;
    return '<a class="ff-title" href="' + escapeHtml(href) + '"' +
      (external ? ' target="_blank" rel="noopener noreferrer"' : '') + '>' + escapeHtml(item.title) + '</a>';
  }

  function metaHtml(item, withDate) {
    var parts = [];
    if (item.source) parts.push('From <span class="ff-source">' + escapeHtml(item.source) + '</span>');
    if (item.timestamp) {
      parts.push(withDate
        ? '<span>' + escapeHtml(fmtDate(item.timestamp)) + '</span>'
        : '<time datetime="' + escapeHtml(item.timestamp) + '" data-ts="' + escapeHtml(item.timestamp) + '">' + escapeHtml(metaAgo(item.timestamp)) + '</time>');
    }
    return parts.join('<span class="ff-sep">|</span>');
  }

  function impactClass(item) {
    var level = item.impact || (item.breaking ? 'high' : '');
    return level ? ' impact-' + level : '';
  }

  function rowHtml(item) {
    var chip = impactChip(item);
    return '<li class="ff-row' + impactClass(item) + '">' + (chip || ROW_ICON) +
      '<div class="ff-body">' + titleLink(item) +
        '<div class="ff-meta">' + metaHtml(item, false) + '</div>' +
      '</div></li>';
  }

  function renderWire() {
    var container = $('newsContainer');
    var loadWrap = $('loadMoreWrap');
    if (!container) return;

    var filtered = currentFiltered();
    var visible = filtered.slice(0, state.visible);

    var status = $('wireStatus');
    if (status) status.textContent = filtered.length ? 'Showing ' + visible.length + ' of' : '';
    var countEl = $('newsResultCount');
    if (countEl) countEl.textContent = String(filtered.length);

    if (!filtered.length) {
      container.innerHTML = '<li class="ff-empty">' +
        (state.items.length ? 'No stories match these filters.' : 'No stories published yet.') +
        '</li>';
      if (loadWrap) loadWrap.hidden = true;
    } else {
      container.innerHTML = visible.map(rowHtml).join('');
      if (loadWrap) loadWrap.hidden = !(visible.length < filtered.length || (hasMorePosts && filtered.length > 0));
      updateRelativeTimes(container);
    }
    var wire = $('newsWire');
    if (wire) wire.setAttribute('aria-busy', 'false');
  }

  /* ------------------------------ hot rail -------------------------------- */

  function newestFirst(a, b) {
    return (validDate(b.timestamp) || 0) - (validDate(a.timestamp) || 0);
  }

  // Hot Stories is a hard cap of 8. Anything older than the eighth hot story
  // simply falls back into the Latest News list, which always carries every
  // hot story as well.
  function buildHotStories() {
    var all = editorialPosts.concat(publishedPosts, legacyHot);
    var pool = all.filter(isHotStory).sort(newestFirst);
    if (!pool.length) pool = all.filter(inLatest).sort(newestFirst);
    return dedupe(pool).slice(0, HOT_LIMIT);
  }

  function blankThumb() {
    return '<span class="ff-thumb is-blank" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="M21 16l-5-5-8 9"/></svg></span>';
  }

  function hotSlideHtml(item) {
    var media = item.image ? cardImage(item.image, true) : blankThumb();
    return '<div class="ff-hot-media">' + media + '</div>' +
      '<div class="ff-hot-main">' +
        '<h3 class="ff-hot-title">' +
          (item.breaking ? '<span class="ff-badge">Breaking</span>' : '') +
          titleLink(item) +
          '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg>' +
        '</h3>' +
        '<div class="ff-hot-meta">' + impactChip(item) + metaHtml(item, true) + '</div>' +
        (item.description ? '<p class="ff-hot-sum">' + escapeHtml(item.description) + '</p>' : '') +
      '</div>';
  }

  function paintHot(animate) {
    var slide = $('hotSlide');
    var pager = $('hotPager');
    if (!slide) return;
    var items = state.hotItems;
    if (!items.length) {
      slide.innerHTML = '<div class="ff-empty">No hot stories right now.</div>';
      if (pager) pager.innerHTML = '';
      return;
    }
    slide.innerHTML = hotSlideHtml(items[state.hotIdx]);
    if (animate) { slide.classList.remove('is-swapping'); void slide.offsetWidth; slide.classList.add('is-swapping'); }
    if (pager) {
      pager.innerHTML = items.map(function (_, i) {
        return '<button type="button" role="tab" data-i="' + i + '" aria-selected="' + (i === state.hotIdx) + '" aria-label="Story ' + (i + 1) + '">' + (i + 1) + '</button>';
      }).join('');
    }
  }

  function goHot(i, byUser) {
    var n = state.hotItems.length;
    if (!n) return;
    state.hotIdx = (i + n) % n;
    if (byUser) state.hotLocked = true;
    paintHot(true);
  }

  function renderHotStories() {
    var stories = buildHotStories();
    var same = stories.length === state.hotItems.length && stories.every(function (st, i) { return st.title === state.hotItems[i].title; });
    state.hotItems = stories;
    if (state.hotIdx >= stories.length) state.hotIdx = 0;
    var slide = $('hotSlide');
    if (!same || !slide || !slide.firstChild) paintHot(false);
    clearInterval(state.hotTimer);
    var calm = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!calm && stories.length > 1) {
      state.hotTimer = setInterval(function () {
        if (!state.hotLocked && !document.hidden) goHot(state.hotIdx + 1, false);
      }, 9000);
    }
  }

  /* ---------------------------- breaking ticker --------------------------- */

  function buildTicker() {
    var all = editorialPosts.concat(publishedPosts)
      .sort(function (a, b) { return (validDate(b.timestamp) || 0) - (validDate(a.timestamp) || 0); });
    var breaking = all.filter(function (p) { return p.breaking; });
    var pool = breaking.concat(all.slice(0, 3));
    tickerItems = dedupe(pool).slice(0, 6);
    tickerIndex = 0;
    renderTicker();
  }

  function renderTicker() {
    var link = $('breakingLink');
    var meta = $('breakingMeta');
    var label = $('breakingLabel');
    if (!link || !meta || !label) return;
    if (!tickerItems.length) {
      link.textContent = 'No stories published yet — newsroom uploads appear here.';
      meta.textContent = 'Newsroom';
      label.textContent = 'Latest';
      link.removeAttribute('href');
      return;
    }
    var item = tickerItems[tickerIndex % tickerItems.length];
    label.textContent = item.breaking ? 'Breaking' : (item.impact === 'high' ? 'High impact' : 'Latest');
    link.textContent = item.title;
    link.href = item.url || item.link || '#latest';
    if (!item.url && item.link) { link.target = '_blank'; link.rel = 'noopener noreferrer'; }
    else { link.removeAttribute('target'); link.removeAttribute('rel'); }
    meta.textContent = (item.source || 'DeskTerminal') + ' · ' + timeAgo(item.timestamp);
  }

  /* ------------------------------- editorial ------------------------------ */

  function cardHtml(item) {
    var media = item.image ? cardImage(item.image, false) : blankThumb();
    return '<article class="ff-card">' + media +
      '<div class="ff-card-body">' +
        (item.breaking ? '<span class="ff-badge">Breaking</span>' : '') +
        titleLink(item) +
        '<div class="ff-meta">' + impactChip(item) + metaHtml(item, false) + '</div>' +
        (item.description ? '<p class="ff-snippet">' + escapeHtml(item.description) + '</p>' : '') +
      '</div></article>';
  }

  function allPosts() {
    return editorialPosts.concat(publishedPosts).sort(newestFirst);
  }

  // One panel per speciality category. Education and Bonus live only here and
  // in their own panels — never in the Latest News feed.
  function renderSections() {
    var all = allPosts();
    SIDE_SECTIONS.forEach(function (key) {
      var el = $(key + 'Rail');
      if (!el) return;
      var posts = all.filter(function (post) { return post.category === key; }).slice(0, 6);
      el.innerHTML = posts.length
        ? posts.map(cardHtml).join('')
        : '<div class="ff-empty">No ' + escapeHtml(SECTION_LABELS[key]) + ' stories yet.</div>';
      updateRelativeTimes(el);
    });
  }

  /* --------------------------------- rates -------------------------------- */

  function renderRates(data) {
    var grid = $('centralBankRates');
    var stamp = $('ratesStamp');
    if (!grid) return;
    if (!data || !Array.isArray(data.rates) || !data.rates.length) {
      grid.innerHTML = '<div class="ff-empty">Rate board is not connected yet.</div>';
      if (stamp) stamp.textContent = 'Unavailable';
      return;
    }
    if (stamp) {
      var d = validDate(data.updated);
      stamp.innerHTML = '<span class="live-dot"></span>' +
        (d ? 'Updated ' + escapeHtml(timeAgo(d)) : 'Policy rates');
    }
    var order = ['AUD', 'USD', 'GBP', 'NZD', 'EUR', 'CAD', 'JPY', 'CHF'];
    var rows = data.rates.slice().sort(function (a, b) {
      var ia = order.indexOf(String(a.currency || '').toUpperCase());
      var ib = order.indexOf(String(b.currency || '').toUpperCase());
      if (ia === -1) ia = 99;
      if (ib === -1) ib = 99;
      return ia - ib;
    });
    grid.innerHTML = '<table class="ff-rates"><tbody>' + rows.map(function (row) {
      var code = String(row.currency || '').toUpperCase();
      var flag = String(row.flag || code).toLowerCase();
      var name = row.bank || row.country || code;
      return '<tr title="' + escapeHtml(name) + '">' +
        '<td class="ff-rate-cc">' +
          '<span class="ff-flag"><img src="https://flagcdn.com/w40/' + escapeHtml(flag) + '.png" alt="" width="22" height="15" loading="lazy" referrerpolicy="no-referrer" onerror="this.parentNode.className=\'ff-flag noimg\';this.remove()"><span class="ff-flag-code">' + escapeHtml(code) + '</span></span>' +
          '<span class="ff-rate-bank">' + escapeHtml(name) + '</span>' +
        '</td>' +
        '<td class="ff-rate-val">' + escapeHtml(row.rate) + '</td>' +
      '</tr>';
    }).join('') + '</tbody></table>';
  }

  /* ------------------------------- loading -------------------------------- */

  var FETCH_PAGE = 60;
  var publishedOffset = 0;
  var hasMorePosts = true;

  function loadAdminPosts(reset) {
    if (!sb) { hasMorePosts = false; return Promise.resolve(0); }
    if (reset) publishedOffset = 0;
    return sb.from('news_posts').select('id,slug,title,description,category,source_name,source_url,image_url,impact,currency,effect,featured,breaking,published_at')
      .eq('status', 'published')
      .order('published_at', { ascending: false })
      .range(publishedOffset, publishedOffset + FETCH_PAGE - 1)
      .then(function (res) {
        if (res.error || !res.data) return 0;
        var rows = res.data.map(normaliseEditorial).filter(Boolean);
        publishedOffset += res.data.length;
        if (reset) hasMorePosts = res.data.length >= FETCH_PAGE;
        else if (res.data.length < FETCH_PAGE) hasMorePosts = false;
        if (reset) publishedPosts = rows;
        else publishedPosts = publishedPosts.concat(rows);
        return rows.length;
      })
      .catch(function () { return 0; });
  }

  function mergeAll() {
    state.items = dedupe(editorialPosts.concat(publishedPosts));
    state.items.sort(newestFirst);
    rebuildIndex();
  }

  function refreshAll(showSkeleton) {
    var container = $('newsContainer');
    if (showSkeleton && container && !container.querySelector('.ff-row')) {
      container.innerHTML = '<div class="wire-skeleton"></div><div class="wire-skeleton"></div><div class="wire-skeleton"></div><div class="wire-skeleton"></div><div class="wire-skeleton"></div>';
    }
    return Promise.resolve()
      .then(function () { return loadAdminPosts(true); })
      .then(function () {
        state.lastFetch = new Date().toISOString();
        mergeAll();
        // If the browser fetch fails while server-rendered rows are already on
        // the page, keep those rows instead of replacing them with an empty state.
        if (!state.items.length && container && container.querySelector('.ff-row')) {
          var wire = $('newsWire');
          if (wire) wire.setAttribute('aria-busy', 'false');
          tickClock();
          return;
        }
        playNewHighImpactAlert();
        renderTabs();
        renderWire();
        renderHotStories();
        renderSections();
        buildTicker();
        updateRelativeTimes(document);
        tickClock();
      });
  }

  function loadEditorial() {
    return Promise.all([
      fetchJSON('news/admin-posts.json', { posts: [] }),
      fetchJSON('news/hot-stories.json', { stories: [] })
    ]).then(function (results) {
      var posts = results[0] && Array.isArray(results[0].posts) ? results[0].posts : (Array.isArray(results[0]) ? results[0] : []);
      editorialPosts = posts.map(normaliseEditorial).filter(Boolean);
      var hot = results[1] && Array.isArray(results[1].stories) ? results[1].stories : (Array.isArray(results[1]) ? results[1] : []);
      legacyHot = hot.map(function (story, i) {
        var title = stripTags(story.title);
        if (!title) return null;
        return {
          id: 'legacy-' + i,
          kind: 'legacy',
          title: title,
          description: stripTags(story.description),
          link: safeHttpUrl(story.sourceUrl || story.link),
          image: safeHttpUrl(story.imageUrl || story.image),
          source: stripTags(story.source) || 'DeskTerminal',
          timestamp: story.timestamp || null,
          impact: null,
          currency: null,
          effect: null,
          category: 'general',
          featured: true,
          breaking: false
        };
      }).filter(Boolean);
    });
  }

  var ratesData = null;

  function loadRates() {
    return fetch('news/central-bank-rates.json?v=' + Date.now(), { headers: { accept: 'application/json' }, cache: 'no-store' })
      .then(function (res) { if (!res.ok) throw new Error('HTTP ' + res.status); return res.json(); })
      .then(function (data) {
        ratesData = data;
        renderRates(data);
      })
      .catch(function () { if (ratesData) renderRates(ratesData); });
  }

  /* ------------------------------ alerts sound ---------------------------- */

  var alertsOn = localStorage.getItem('deskterminal-news-alerts') !== 'off';
  var audioCtx = null;

  function updateAlertUI() {
    var btn = $('alertToggle');
    var label = $('alertToggleLabel');
    if (btn) {
      btn.setAttribute('aria-pressed', alertsOn ? 'true' : 'false');
      btn.classList.toggle('muted', !alertsOn);
    }
    if (label) label.textContent = alertsOn ? 'Alerts on' : 'Alerts off';
  }

  function playTone() {
    if (!alertsOn) return;
    try {
      if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      [[660, 0, 0.16], [880, 0.18, 0.2]].forEach(function (t) {
        var osc = audioCtx.createOscillator();
        var gain = audioCtx.createGain();
        osc.type = 'square';
        osc.frequency.setValueAtTime(t[0], audioCtx.currentTime + t[1]);
        gain.gain.setValueAtTime(0, audioCtx.currentTime + t[1]);
        gain.gain.linearRampToValueAtTime(0.16, audioCtx.currentTime + t[1] + 0.01);
        gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + t[1] + t[2]);
        osc.connect(gain).connect(audioCtx.destination);
        osc.start(audioCtx.currentTime + t[1]);
        osc.stop(audioCtx.currentTime + t[1] + t[2]);
      });
    } catch (e) { /* audio is a nicety */ }
  }

  function playNewHighImpactAlert() {
    var fresh = false;
    editorialPosts.concat(publishedPosts).forEach(function (item) {
      if (!item.breaking) return;
      var key = item.url || item.link || item.title;
      if (!seenHighImpact.has(key)) {
        seenHighImpact.add(key);
        if (!firstFeedLoad) fresh = true;
      }
    });
    if (fresh) playTone();
    firstFeedLoad = false;
  }

  /* --------------------------------- clock -------------------------------- */

  function tickClock() {
    var now = new Date();
    var el = $('deskClock');
    if (el) {
      var abbr = window.DTTime ? window.DTTime.abbr() : '';
      el.innerHTML = '<span class="live-dot"></span>' +
        now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + (abbr ? ' · ' + escapeHtml(abbr) : '');
    }
    var navEl = $('navClock');
    if (navEl) {
      navEl.textContent = now.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true });
    }
    var stamp = $('wireStamp');
    if (stamp && state.lastFetch) {
      var d = validDate(state.lastFetch);
      stamp.textContent = d ? 'Updated ' + timeAgo(d) : 'Live';
    }
    var rateStamp = $('ratesStamp');
    if (rateStamp && ratesData) {
      var rd = validDate(ratesData.updated);
      rateStamp.innerHTML = '<span class="live-dot"></span>' +
        (rd ? 'Updated ' + escapeHtml(timeAgo(rd)) : 'Policy rates');
    }
  }

  /* ------------------------------- DeskAi --------------------------------- */

  var deskaiHistory = [];

  function deskaiContext() {
    return {
      page: 'news',
      section: state.filter,
      headlines: state.items.slice(0, 8).map(function (i) {
        return { title: i.title, source: i.source, impact: i.impact, currency: i.currency };
      })
    };
  }
  window.getDeskAiContext = deskaiContext;

  function initDeskAi() {
    var toggle = $('deskaiToggle');
    var panel = $('deskaiPanel');
    var closeBtn = $('deskaiClose');
    var messagesEl = $('deskaiMessages');
    var quickEl = $('deskaiQuick');
    var inputEl = $('deskaiInput');
    var sendBtn = $('deskaiSend');
    if (!toggle || !panel || !messagesEl || !inputEl) return;

    var SPARK_SVG = '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M12 1.5 L14.6 9.4 L22.5 12 L14.6 14.6 L12 22.5 L9.4 14.6 L1.5 12 L9.4 9.4 Z" fill="#1A1305"/></svg>';

    toggle.addEventListener('click', function () {
      var open = !panel.classList.contains('open');
      panel.classList.toggle('open', open);
      if (open && inputEl) inputEl.focus();
    });
    if (closeBtn) closeBtn.addEventListener('click', function () { panel.classList.remove('open'); });

    // Assistant answers are plain text with **bold**, # headings and short
    // questions; everything else is escaped and rendered as paragraphs.
    function renderDeskAiText(text) {
      var esc = function (s) {
        return String(s).replace(/[&<>"']/g, function (c) {
          return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
      };
      var inline = function (s) {
        return s
          .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
          .replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
      };
      var lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
      var out = [];
      var inList = false;
      var closeList = function () { if (inList) { out.push('</ul>'); inList = false; } };
      lines.forEach(function (raw) {
        var line = raw.trim();
        if (!line) { closeList(); return; }
        var heading = line.match(/^#{1,4}\s+(.*)$/);
        if (heading) { closeList(); out.push('<div class="deskai-h">' + inline(esc(heading[1])) + '</div>'); return; }
        var bullet = line.match(/^[-*\u2022]\s+(.*)$/);
        if (bullet) {
          if (!inList) { out.push('<ul class="deskai-list">'); inList = true; }
          out.push('<li>' + inline(esc(bullet[1])) + '</li>');
          return;
        }
        closeList();
        var boldLine = line.match(/^\*\*([^*]+)\*\*:?$/) || line.match(/^__([^_]+)__:?$/);
        var shortQuestion = line.length <= 90 && line.split(/\s+/).length <= 14 && /\?$/.test(line);
        if (boldLine) out.push('<div class="deskai-h">' + inline(esc(boldLine[1])) + '</div>');
        else if (shortQuestion) out.push('<div class="deskai-h">' + inline(esc(line)) + '</div>');
        else out.push('<p>' + inline(esc(line)) + '</p>');
      });
      closeList();
      return out.join('');
    }

    function addMessage(role, text) {
      var row = document.createElement('div');
      row.className = 'deskai-row ' + (role === 'user' ? 'user' : '');
      if (role !== 'user') {
        row.innerHTML = '<div class="deskai-avatar">' + SPARK_SVG + '</div>';
      }
      var bubble = document.createElement('div');
      bubble.className = 'deskai-msg ' + role;
      if (role === 'assistant') bubble.innerHTML = renderDeskAiText(text);
      else bubble.textContent = text;
      row.appendChild(bubble);
      messagesEl.appendChild(row);
      messagesEl.scrollTop = messagesEl.scrollHeight;
      return row;
    }

    function addThinking() {
      var row = document.createElement('div');
      row.className = 'deskai-thinking-row';
      row.innerHTML = '<div class="deskai-avatar">' + SPARK_SVG + '</div>' +
        '<div class="deskai-thinking-bubble"><span></span><span></span><span></span></div>';
      messagesEl.appendChild(row);
      messagesEl.scrollTop = messagesEl.scrollHeight;
      return row;
    }

    function sendToDeskAi(question) {
      question = String(question || '').trim();
      if (!question) return;
      var welcome = $('deskaiWelcome');
      if (welcome) welcome.remove();
      if (quickEl) quickEl.style.display = 'none';
      panel.classList.add('open');
      addMessage('user', question);
      deskaiHistory.push({ role: 'user', text: question });
      var thinking = addThinking();

      Promise.resolve(window.getDeskAiContext ? window.getDeskAiContext() : null)
        .catch(function () { return null; })
        .then(function (context) {
          return fetch('/api/deskai', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ section: 'news', question: question, context: context, history: deskaiHistory.slice(0, -1) })
          });
        })
        .then(function (res) { return res.json(); })
        .then(function (data) {
          thinking.remove();
          if (data && data.error) {
            addMessage('err', "DeskAi isn't available right now — it may not be set up on this site yet.");
            return;
          }
          addMessage('assistant', data && data.answer ? data.answer : 'No answer came back — try rephrasing the question.');
          deskaiHistory.push({ role: 'assistant', text: (data && data.answer) || '' });
        })
        .catch(function () {
          thinking.remove();
          addMessage('err', "DeskAi isn't available right now — it may not be set up on this site yet.");
        });
    }

    if (sendBtn) sendBtn.addEventListener('click', function () {
      var q = inputEl.value.trim();
      if (!q) return;
      inputEl.value = '';
      sendToDeskAi(q);
    });
    inputEl.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter') return;
      var q = inputEl.value.trim();
      if (!q) return;
      inputEl.value = '';
      sendToDeskAi(q);
    });
    if (quickEl) quickEl.querySelectorAll('button').forEach(function (btn) {
      btn.addEventListener('click', function () { sendToDeskAi(btn.dataset.q); });
    });
  }

  /* -------------------------------- auth ---------------------------------- */

  function renderAuthSlot(user) {
    var slot = $('authSlot');
    if (!slot) return;
    if (!user) {
      slot.innerHTML = '<button class="auth-btn" id="loginBtn">Sign in</button>' +
        '<button class="auth-btn primary" id="signupBtn">Sign up</button>';
      return;
    }
    var meta = user.user_metadata || {};
    var photo = meta.avatar_url || meta.picture;
    var name = meta.full_name || meta.name || user.email || '?';
    slot.innerHTML = '<button class="auth-avatar-btn" id="avatarBtn" title="Open profile" aria-label="Open profile">' +
      (photo ? '<img src="' + escapeHtml(photo) + '" alt="">' : '<span class="initial">' + escapeHtml(String(name).charAt(0).toUpperCase()) + '</span>') +
      '</button>';
  }

  function handleSession(session) {
    var user = session && session.user ? session.user : null;
    window.currentUser = user;
    renderAuthSlot(user);
  }

  function initAuth() {
    if (!sb) { handleSession(null); return; }
    sb.auth.getSession().then(function (res) {
      handleSession(res && res.data ? res.data.session : null);
    });
    sb.auth.onAuthStateChange(function (_event, session) { handleSession(session); });
  }

  var VIEWS = { latest: 'latest', fundamental: 'fundamental', technical: 'technical', education: 'education', bonus: 'bonus', rates: 'rates' };
  var HASH_VIEW = { '#latest': 'latest', '#hotStoriesTitle': 'latest', '#fundTitle': 'fundamental', '#techTitle': 'technical', '#eduTitle': 'education', '#bonusTitle': 'bonus', '#ratesTitle': 'rates' };

  var streamOn = localStorage.getItem('dt_news_stream') === '1';
  var refreshTimer = null;

  function phone() {
    return !!(window.matchMedia && window.matchMedia('(max-width: 700px)').matches);
  }

  function scheduleRefresh() {
    clearInterval(refreshTimer);
    refreshTimer = setInterval(function () { refreshAll(false); }, streamOn ? 60 * 1000 : 10 * 60 * 1000);
  }

  function applyView() {
    Object.keys(VIEWS).forEach(function (key) {
      var panel = $(VIEWS[key]);
      if (!panel) return;
      panel.classList.toggle('is-off', phone() && key !== state.view);
    });
    document.querySelectorAll('#newsSections [data-view]').forEach(function (btn) {
      if (btn.getAttribute('data-view') === state.view) btn.setAttribute('aria-current', 'true');
      else btn.removeAttribute('aria-current');
    });
  }

  function setView(view, scroll) {
    if (!VIEWS[view]) return;
    state.view = view;
    applyView();
    if (scroll) {
      var target = phone() ? $('newsSections') : $(VIEWS[view]);
      if (target) target.scrollIntoView({ block: 'start', behavior: 'smooth' });
    }
  }

  /* -------------------------------- events -------------------------------- */

  function bindEvents() {
    var search = $('newsSearch');
    if (search) {
      var searchTimer = null;
      search.addEventListener('input', function () {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(function () {
          state.query = search.value;
          state.visible = pageSize();
          renderWire();
        }, 140);
      });
    }

    var impact = $('impactFilter');
    if (impact) impact.addEventListener('change', function () {
      state.impact = impact.value;
      state.visible = pageSize();
      renderWire();
    });

    var currency = $('currencyFilter');
    if (currency) currency.addEventListener('change', function () {
      state.currency = currency.value;
      state.visible = pageSize();
      renderWire();
    });

    var tabs = $('newsTabs');
    if (tabs) tabs.addEventListener('click', function (e) {
      var btn = e.target.closest('button[data-section]');
      if (!btn) return;
      state.filter = btn.dataset.section;
      state.visible = pageSize();
      renderTabs();
      renderWire();
    });

    var sections = $('newsSections');
    if (sections) sections.addEventListener('click', function (e) {
      var btn = e.target.closest('button[data-view]');
      if (btn) { setView(btn.dataset.view, true); return; }
      var jump = e.target.closest('button[data-scroll]');
      if (jump) {
        var el = document.getElementById(jump.getAttribute('data-scroll'));
        if (el) el.scrollIntoView({ block: 'start', behavior: 'smooth' });
      }
    });

    document.addEventListener('click', function (e) {
      var a = e.target.closest('a[href^="#"]');
      var view = a && HASH_VIEW[a.getAttribute('href')];
      if (view && phone()) { state.view = view; applyView(); }
    });

    var prev = $('hotPrev');
    if (prev) prev.addEventListener('click', function () { goHot(state.hotIdx - 1, true); });
    var next = $('hotNext');
    if (next) next.addEventListener('click', function () { goHot(state.hotIdx + 1, true); });
    var pager = $('hotPager');
    if (pager) pager.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-i]');
      if (btn) goHot(Number(btn.dataset.i), true);
    });

    var slide = $('hotSlide');
    if (slide) {
      var sx = null, sy = null;
      slide.addEventListener('touchstart', function (e) {
        var t = e.touches[0]; sx = t.clientX; sy = t.clientY;
      }, { passive: true });
      slide.addEventListener('touchend', function (e) {
        if (sx === null) return;
        var t = e.changedTouches[0], dx = t.clientX - sx, dy = t.clientY - sy;
        sx = null;
        if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy) * 1.5) goHot(state.hotIdx + (dx < 0 ? 1 : -1), true);
      }, { passive: true });
    }

    /* trackpad two-finger swipe: horizontal wheel gestures move the hot rail */
    var hotRail = document.querySelector('.ff-hot');
    if (hotRail) {
      var wheelX = 0, wheelReset = null, wheelCool = 0;
      hotRail.addEventListener('wheel', function (e) {
        if (e.ctrlKey) return;
        if (Math.abs(e.deltaX) <= Math.abs(e.deltaY)) return;
        e.preventDefault();
        var now = Date.now();
        if (now < wheelCool) return;
        var scale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 100 : 1;
        wheelX += e.deltaX * scale;
        clearTimeout(wheelReset);
        wheelReset = setTimeout(function () { wheelX = 0; }, 220);
        if (Math.abs(wheelX) >= 60) {
          goHot(state.hotIdx + (wheelX > 0 ? 1 : -1), true);
          wheelX = 0;
          wheelCool = now + 600;
        }
      }, { passive: false });
    }

    var more = $('loadMoreBtn');
    if (more) more.addEventListener('click', function () {
      state.visible += pageSize();
      renderWire();
      if (hasMorePosts && state.visible >= currentFiltered().length) {
        more.disabled = true;
        more.textContent = 'Loading stories…';
        loadAdminPosts(false).then(function (added) {
          more.disabled = false;
          more.textContent = 'Load more stories';
          state.lastFetch = new Date().toISOString();
          mergeAll();
          renderTabs();
          renderWire();
          if (added) {
            renderSections();
            renderHotStories();
            buildTicker();
          }
          tickClock();
        });
      }
    });

    var stream = $('streamToggle');
    if (stream) {
      stream.checked = streamOn;
      stream.addEventListener('change', function () {
        streamOn = stream.checked;
        try { localStorage.setItem('dt_news_stream', streamOn ? '1' : '0'); } catch (e) {}
        scheduleRefresh();
        if (streamOn) refreshAll(false);
      });
    }

    if (window.matchMedia) {
      var mq = window.matchMedia('(max-width: 700px)');
      var onMq = function () { state.visible = pageSize(); applyView(); renderWire(); };
      if (mq.addEventListener) mq.addEventListener('change', onMq);
    }

    var alertBtn = $('alertToggle');
    if (alertBtn) alertBtn.addEventListener('click', function () {
      alertsOn = !alertsOn;
      localStorage.setItem('deskterminal-news-alerts', alertsOn ? 'on' : 'off');
      updateAlertUI();
      if (alertsOn) playTone();
    });

    var tickerNext = $('breakingNext');
    if (tickerNext) tickerNext.addEventListener('click', function () {
      tickerIndex += 1;
      renderTicker();
    });

    /* nav drawer */
    var hamburger = $('hamburgerBtn');
    var drawer = $('navDrawer');
    var overlay = $('navOverlay');
    var drawerClose = $('drawerClose');
    function openDrawer() {
      if (drawer) { drawer.classList.add('open'); drawer.setAttribute('aria-hidden', 'false'); }
      if (overlay) overlay.classList.add('open');
    }
    function closeDrawer() {
      if (drawer) { drawer.classList.remove('open'); drawer.setAttribute('aria-hidden', 'true'); }
      if (overlay) overlay.classList.remove('open');
    }
    if (hamburger) hamburger.addEventListener('click', openDrawer);
    if (drawerClose) drawerClose.addEventListener('click', closeDrawer);
    if (overlay) overlay.addEventListener('click', closeDrawer);

    /* submission removed — publishing happens in the /admin newsroom */

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        closeDrawer();
        var panel = $('deskaiPanel');
        if (panel) panel.classList.remove('open');
      }
    });
  }

  /* --------------------------------- boot --------------------------------- */

  // A dead thumbnail URL must never leave a broken-image icon in the feed.
  document.addEventListener('error', function (e) {
    var img = e.target;
    if (img && img.tagName === 'IMG' && img.classList.contains('ff-thumb')) {
      img.classList.add('is-blank-img');
    }
  }, true);

  function boot() {
    if (!$('newsContainer')) return;
    state.visible = pageSize();
    bindEvents();
    initDeskAi();
    applyView();
    renderTabs();
    updateAlertUI();
    tickClock();
    setInterval(tickClock, 30000);
    setInterval(function () { updateRelativeTimes(document); }, 60000);
    setInterval(function () { if (!tickerItems.length) return; tickerIndex += 1; renderTicker(); }, 9000);

    loadEditorial()
      .then(function () { return refreshAll(true); })
      .then(loadRates);

    setInterval(loadRates, 60 * 1000);
    scheduleRefresh();

    initAuth();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();