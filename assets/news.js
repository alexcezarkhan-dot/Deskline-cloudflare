/* DeskTerminal — News page
   ------------------------------------------------------------------
   One file drives the wire, the Hot Stories rail, the editorial desks,
   the central-bank board and DeskAi.

   Data sources, all read-only on load:
     /api/news-feed              live cached headlines (Supabase-backed)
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

  var SECTION_ORDER = ['hot', 'wire', 'fundamental', 'analysis', 'industry', 'education', 'bonus'];
  var SECTION_LABELS = {
    hot: 'Hot Stories',
    wire: 'Market Wire',
    fundamental: 'Fundamental',
    analysis: 'Analysis',
    industry: 'Forex Industry',
    education: 'Education',
    bonus: 'Forex Bonus'
  };
  var DESK_LABELS = {
    hot: 'Hot Stories',
    wire: 'Market Wire',
    fundamental: 'Fundamental News',
    analysis: 'Analysis',
    industry: 'Forex Industry',
    education: 'Education',
    bonus: 'Forex Bonus'
  };
  var EDITORIAL_DESKS = ['hot', 'fundamental', 'analysis', 'industry', 'education', 'bonus'];
  var PAGE_SIZE = 30;

  var state = {
    items: [],
    filter: 'all',
    query: '',
    impact: 'all',
    currency: 'all',
    visible: PAGE_SIZE,
    openId: null,
    lastFetch: null
  };

  var liveItems = [];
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
    if (days < 7) return days + (days === 1 ? ' day ago' : ' days ago');
    return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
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
    if (days < 7) return days + (days === 1 ? ' day' : ' days');
    return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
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
    if (v.indexOf('hot') !== -1) return 'hot';
    if (v.indexOf('bonus') !== -1) return 'bonus';
    if (v.indexOf('educat') !== -1) return 'education';
    if (v.indexOf('industr') !== -1 || v.indexOf('broker') !== -1) return 'industry';
    if (v.indexOf('fundamental') !== -1 || v.indexOf('macro') !== -1) return 'fundamental';
    if (v.indexOf('analy') !== -1) return 'analysis';
    return 'wire';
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
        : timeAgo(el.getAttribute('data-ts'));
    });
  }

  /* ------------------------------ normalise ------------------------------ */

  function normaliseLive(item, index) {
    var link = safeHttpUrl(item.link);
    var title = stripTags(item.title);
    if (!title) return null;
    return {
      id: 'live-' + index + '-' + (link || title).slice(-24),
      kind: 'live',
      title: title,
      description: stripTags(item.description),
      link: link,
      image: safeHttpUrl(item.image),
      source: stripTags(item.source) || 'Market wire',
      timestamp: item.pubDate || null,
      impact: normImpact(item.impact),
      currency: normCurrency(item.currency),
      effect: (item.effect === 'strengthen' || item.effect === 'weaken') ? item.effect : null,
      category: 'wire',
      featured: false,
      breaking: false
    };
  }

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
    var counts = { all: state.items.length };
    state.items.forEach(function (item) {
      counts[item.category] = (counts[item.category] || 0) + 1;
    });
    var order = ['all'].concat(SECTION_ORDER);
    tabs.innerHTML = order.map(function (key) {
      var label = key === 'all' ? 'All News' : SECTION_LABELS[key];
      var count = counts[key] || 0;
      return '<button type="button" role="tab" data-section="' + key + '"' +
        ' class="' + (state.filter === key ? 'active' : '') + '"' +
        ' aria-selected="' + (state.filter === key ? 'true' : 'false') + '">' +
        escapeHtml(label) + '<span class="tab-count">' + count + '</span></button>';
    }).join('');
  }

  /* -------------------------------- wire --------------------------------- */

  function currentFiltered() {
    var query = state.query.trim().toLowerCase();
    return state.items.filter(function (item) {
      if (state.filter !== 'all' && item.category !== state.filter) return false;
      if (state.impact !== 'all' && item.impact !== state.impact) return false;
      if (state.currency !== 'all') {
        if (!item.currency) return false;
        if (state.currency === 'XAU') { if (item.currency !== 'XAU') return false; }
        else if (item.currency !== state.currency) return false;
      }
      if (query) {
        var haystack = (item.title + ' ' + item.description + ' ' + item.source + ' ' + DESK_LABELS[item.category]).toLowerCase();
        if (haystack.indexOf(query) === -1) return false;
      }
      return true;
    });
  }

  function impactBadge(item) {
    if (item.breaking) return '<span class="nr-impact-badge breaking">Breaking</span>';
    if (item.impact === 'high') return '<span class="nr-impact-badge high">High</span>';
    if (item.impact === 'medium') return '<span class="nr-impact-badge medium">Med</span>';
    if (item.impact === 'low') return '<span class="nr-impact-badge low">Low</span>';
    return '';
  }

  function detailHtml(item) {
    var img = item.image
      ? '<img class="wire-detail-img" src="' + escapeHtml(item.image) + '" alt="" loading="lazy" referrerpolicy="no-referrer">'
      : '';
    var effect = (item.currency && item.effect)
      ? '<div class="wire-detail-effect ' + item.effect + '">' +
          (item.effect === 'strengthen' ? '▲' : '▼') + ' ' +
          escapeHtml(item.currency) + ' likely to ' + (item.effect === 'strengthen' ? 'strengthen' : 'weaken') +
        '</div>'
      : '';
    var sourceLine = item.kind === 'editorial'
      ? '<span>Published by DeskTerminal</span>'
      : '<span>Via ' + escapeHtml(item.source) + '</span>';
    var link = item.url
      ? '<a class="wire-detail-link" href="' + escapeHtml(item.url) + '">Read the full story →</a>'
      : (item.link
        ? '<a class="wire-detail-link" href="' + escapeHtml(item.link) + '" target="_blank" rel="noopener noreferrer">Read at source →</a>'
        : '');
    return '<div class="wire-detail" id="detail-' + escapeHtml(item.id) + '">' +
      '<div class="wire-detail-inner">' +
        img +
        '<div class="wire-detail-copy">' +
          '<div class="wire-detail-meta">' + sourceLine +
            '<span>' + escapeHtml(dayLabel(item.timestamp)) + ' · ' + escapeHtml(timeAgo(item.timestamp)) + '</span>' +
          '</div>' +
          (item.description
            ? '<p class="wire-detail-text">' + escapeHtml(item.description) + '</p>'
            : '<p class="wire-detail-text muted">No summary supplied. Open the source for the full story.</p>') +
          effect +
          link +
        '</div>' +
      '</div>' +
    '</div>';
  }

  function renderWire() {
    var container = $('newsContainer');
    var loadWrap = $('loadMoreWrap');
    if (!container) return;

    var filtered = currentFiltered();
    var visible = filtered.slice(0, state.visible);
    var highCount = filtered.filter(function (i) { return i.impact === 'high' || i.breaking; }).length;

    var status = $('wireStatus');
    if (status) {
      status.textContent = filtered.length
        ? filtered.length + ' ' + (filtered.length === 1 ? 'story' : 'stories') + ' · ' +
          (highCount ? highCount + ' high impact · ' : '') + 'updated ' + timeAgo(state.lastFetch)
        : 'No stories match these filters';
    }
    var countEl = $('newsResultCount');
    if (countEl) countEl.textContent = String(filtered.length);

    if (!filtered.length) {
      container.innerHTML = '<div class="wire-empty">' +
        '<strong>Nothing on this desk yet.</strong>' +
        '<span>Try another section or clear the search.</span>' +
        '</div>';
      if (loadWrap) loadWrap.hidden = true;
      return;
    }

    var html = '';
    var lastDay = '';
    visible.forEach(function (item) {
      var day = dayLabel(item.timestamp);
      if (day !== lastDay) {
        html += '<div class="wire-day"><span>' + escapeHtml(day) + '</span></div>';
        lastDay = day;
      }
      var open = state.openId === item.id;
      var fav = faviconFor(item.link);
      var letter = (item.source || '?').trim().charAt(0).toUpperCase() || '?';
      var deskTag = item.kind === 'editorial'
        ? '<span class="feed-desk">' + escapeHtml(SECTION_LABELS[item.category]) + '</span><span>·</span>'
        : '';
      html += '<article class="wire-item' + (open ? ' open' : '') + '" data-id="' + escapeHtml(item.id) + '">' +
        '<button class="feed-main" type="button" aria-expanded="' + (open ? 'true' : 'false') + '">' +
          '<span class="feed-badge"><span class="fb-letter">' + escapeHtml(letter) + '</span>' +
            (fav ? '<img src="' + escapeHtml(fav) + '" alt="" loading="lazy" referrerpolicy="no-referrer">' : '') +
          '</span>' +
          '<span class="feed-content">' +
            '<span class="feed-title">' + escapeHtml(item.title) + '</span>' +
            '<span class="feed-meta">' +
              '<span class="feed-src">' + escapeHtml(item.source || 'DeskTerminal') + '</span><span>·</span>' +
              deskTag +
              '<time datetime="' + escapeHtml(item.timestamp || '') + '" data-ts="' + escapeHtml(item.timestamp || '') + '" data-fmt="short">' + escapeHtml(shortTimeAgo(item.timestamp)) + '</time>' +
            '</span>' +
          '</span>' +
          '<span class="feed-tags">' + impactBadge(item) +
            '<svg class="wire-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>' +
          '</span>' +
        '</button>' +
        (open ? detailHtml(item) : '') +
      '</article>';
    });
    container.innerHTML = html;

    container.querySelectorAll('.wire-detail-img').forEach(function (img) {
      img.addEventListener('error', function () { img.remove(); });
    });
    container.querySelectorAll('.feed-badge img').forEach(function (img) {
      img.addEventListener('error', function () { img.remove(); });
    });

    if (loadWrap) {
      loadWrap.hidden = visible.length >= filtered.length;
      var remaining = filtered.length - visible.length;
      var btn = $('loadMoreBtn');
      if (btn) btn.textContent = 'Load ' + Math.min(PAGE_SIZE, remaining) + ' more stories';
    }
    updateRelativeTimes(container);
  }

  function toggleItem(id) {
    state.openId = state.openId === id ? null : id;
    renderWire();
    if (state.openId) {
      var el = document.querySelector('.wire-item[data-id="' + (window.CSS && CSS.escape ? CSS.escape(state.openId) : state.openId) + '"]');
      if (el) {
        var rect = el.getBoundingClientRect();
        if (rect.top < 70 || rect.bottom > window.innerHeight) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      }
    }
  }

  /* ------------------------------ hot rail -------------------------------- */

  function buildHotStories() {
    var editors = editorialPosts.concat(publishedPosts);
    var picks = editors.filter(function (p) { return p.featured || p.breaking || p.category === 'hot'; })
      .slice().sort(function (a, b) { return (validDate(b.timestamp) || 0) - (validDate(a.timestamp) || 0); });
    var rest = editors.filter(function (p) { return !p.featured && !p.breaking; })
      .concat(legacyHot)
      .sort(function (a, b) { return (validDate(b.timestamp) || 0) - (validDate(a.timestamp) || 0); });

    var latest = liveItems[0];
    var auto = latest ? {
      id: 'auto-latest',
      kind: 'auto',
      title: latest.title,
      description: latest.description,
      link: latest.link,
      image: latest.image,
      source: latest.source,
      timestamp: latest.timestamp,
      category: 'wire',
      impact: latest.impact,
      currency: latest.currency,
      effect: latest.effect,
      breaking: latest.impact === 'high',
      featured: false
    } : null;

    var merged = dedupe(picks.concat(auto ? [auto] : []).concat(rest));
    return merged.slice(0, 12);
  }

  function hotCard(item) {
    var label = item.breaking ? 'Breaking' : (item.kind === 'editorial' ? SECTION_LABELS[item.category] : 'Latest');
    var badgeClass = item.breaking ? ' breaking' : '';
    var link = item.url || item.link || '#latest';
    var external = !item.url && !!item.link;
    var media = item.image
      ? '<img src="' + escapeHtml(item.image) + '" alt="" loading="lazy" referrerpolicy="no-referrer">'
      : '<span class="hot-fallback">' + escapeHtml((item.category === 'wire' ? 'FX' : SECTION_LABELS[item.category].slice(0, 3)).toUpperCase()) + '</span>';
    return '<a class="hot-card' + (item.image ? '' : ' no-image') + '" href="' + escapeHtml(link) + '"' +
      (external ? ' target="_blank" rel="noopener noreferrer"' : '') +
      (item.url ? '' : ' data-open-id="' + escapeHtml(item.id) + '"') + '>' +
      '<div class="hot-card-media">' + media +
        '<span class="hot-badge' + badgeClass + '">' + escapeHtml(label) + '</span>' +
      '</div>' +
      '<div class="hot-card-body">' +
        '<h3 class="hot-card-title">' + escapeHtml(item.title) + '</h3>' +
        '<div class="hot-card-meta"><span class="hot-source">' + escapeHtml(item.source) + '</span>' +
          '<span class="hot-dot">·</span>' +
          '<time datetime="' + escapeHtml(item.timestamp || '') + '" data-ts="' + escapeHtml(item.timestamp || '') + '">' + escapeHtml(timeAgo(item.timestamp)) + '</time>' +
        '</div>' +
      '</div>' +
    '</a>';
  }

  function renderHotStories() {
    var rail = $('hotStoriesRail');
    if (!rail) return;
    var stories = buildHotStories();
    if (!stories.length) {
      rail.innerHTML = '<div class="story-empty">Hot Stories will appear as soon as the wire publishes.</div>';
      return;
    }
    rail.innerHTML = stories.map(hotCard).join('');
    rail.querySelectorAll('.hot-card-media img').forEach(function (img) {
      img.addEventListener('error', function () {
        img.parentElement.classList.add('no-img');
        img.remove();
      });
    });
    updateRelativeTimes(rail);
  }

  function scrollRail(direction) {
    var rail = $('hotStoriesRail');
    if (!rail) return;
    var card = rail.querySelector('.hot-card');
    var step = card ? card.getBoundingClientRect().width + 16 : 320;
    rail.scrollBy({ left: direction * step, behavior: 'smooth' });
  }

  /* ---------------------------- breaking ticker --------------------------- */

  function buildTicker() {
    var breaking = editorialPosts.concat(publishedPosts).filter(function (p) { return p.breaking; })
      .sort(function (a, b) { return (validDate(b.timestamp) || 0) - (validDate(a.timestamp) || 0); });
    var high = liveItems.filter(function (i) { return i.impact === 'high'; });
    var pool = breaking.concat(high, liveItems.slice(0, 3));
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
      link.textContent = 'The wire is quiet — check the latest stories below.';
      meta.textContent = 'Live feed';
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

  function renderEditorial() {
    var wrap = $('editorialSections');
    if (!wrap) return;
    var html = EDITORIAL_DESKS.map(function (desk) {
      var posts = editorialPosts.concat(publishedPosts).filter(function (p) { return p.category === desk; })
        .sort(function (a, b) { return (validDate(b.timestamp) || 0) - (validDate(a.timestamp) || 0); });
      var cards = posts.length
        ? posts.slice(0, 8).map(function (post) {
            var tag = post.url ? 'a' : 'button';
            var attrs = post.url
              ? ' href="' + escapeHtml(post.url) + '"'
              : ' type="button" data-desk="' + desk + '" data-open-id="' + escapeHtml(post.id) + '"';
            return '<' + tag + ' class="editorial-card"' + attrs + '>' +
              (post.image ? '<span class="editorial-thumb"><img src="' + escapeHtml(post.image) + '" alt="" loading="lazy" referrerpolicy="no-referrer"></span>' : '') +
              '<span class="editorial-card-body">' +
                '<span class="editorial-title">' + escapeHtml(post.title) + '</span>' +
                (post.description ? '<span class="editorial-dek">' + escapeHtml(post.description.slice(0, 150)) + (post.description.length > 150 ? '…' : '') + '</span>' : '') +
                '<span class="editorial-meta"><time datetime="' + escapeHtml(post.timestamp || '') + '" data-ts="' + escapeHtml(post.timestamp || '') + '">' + escapeHtml(timeAgo(post.timestamp)) + '</time>' +
                  (post.breaking ? ' · <em>Breaking</em>' : '') +
                '</span>' +
              '</span>' +
              '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M9 18l6-6-6-6"/></svg>' +
            '</' + tag + '>';
          }).join('')
        : '<div class="editorial-empty">No stories published on this desk yet — it is open and waiting for the first one.</div>';
      return '<div class="editorial-block">' +
        '<div class="editorial-block-head">' +
          '<h3>' + escapeHtml(DESK_LABELS[desk]) + '</h3>' +
          '<span>' + posts.length + (posts.length === 1 ? ' story' : ' stories') + '</span>' +
        '</div>' +
        '<div class="editorial-scroller">' + cards + '</div>' +
      '</div>';
    }).join('');
    wrap.innerHTML = html;
    wrap.querySelectorAll('.editorial-thumb img').forEach(function (img) {
      img.addEventListener('error', function () { img.parentElement.remove(); });
    });
    updateRelativeTimes(wrap);
  }

  function openFromDesk(desk, id) {
    state.filter = desk === 'wire' ? 'all' : desk;
    state.query = '';
    state.impact = 'all';
    state.currency = 'all';
    state.visible = PAGE_SIZE;
    state.openId = id;
    var search = $('newsSearch'); if (search) search.value = '';
    var impact = $('impactFilter'); if (impact) impact.value = 'all';
    var currency = $('currencyFilter'); if (currency) currency.value = 'all';
    renderTabs();
    renderWire();
    var target = $('latest');
    if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  /* --------------------------------- rates -------------------------------- */

  function renderRates(data) {
    var grid = $('centralBankRates');
    var stamp = $('ratesStamp');
    if (!grid) return;
    if (!data || !Array.isArray(data.rates) || !data.rates.length) {
      grid.innerHTML = '<div class="rail-empty">Rate board is not connected yet.</div>';
      if (stamp) stamp.textContent = 'Unavailable';
      return;
    }
    if (stamp) {
      var d = validDate(data.updated);
      stamp.textContent = d ? 'Reviewed ' + d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) : 'Policy';
    }
    grid.innerHTML = data.rates.map(function (row) {
      return '<div class="cb-item">' +
        '<div class="cb-left">' +
          '<span class="cb-bank">' + escapeHtml(row.bank) + '</span>' +
          '<span class="cb-ccy">' + escapeHtml(row.currency || '') + '</span>' +
        '</div>' +
        '<div class="cb-right">' +
          '<span class="cb-rate">' + escapeHtml(row.rate) + '</span>' +
          (row.asOf ? '<span class="cb-date">' + escapeHtml(row.asOf) + '</span>' : '') +
        '</div>' +
      '</div>';
    }).join('');
  }

  /* ------------------------------- brief ---------------------------------- */

  function renderBrief() {
    var el = $('marketBrief');
    var stamp = $('briefStamp');
    if (!el) return;
    if (!state.items.length) {
      el.innerHTML = '<div class="rail-empty">The brief appears once the wire loads.</div>';
      return;
    }
    var high = state.items.filter(function (i) { return i.impact === 'high' || i.breaking; }).length;
    var counts = {};
    state.items.forEach(function (i) {
      if (!i.currency) return;
      counts[i.currency] = (counts[i.currency] || 0) + 1;
    });
    var busiest = Object.keys(counts).sort(function (a, b) { return counts[b] - counts[a]; })[0];
    var latest = state.items.slice().sort(function (a, b) {
      return (validDate(b.timestamp) || 0) - (validDate(a.timestamp) || 0);
    })[0];
    if (stamp) stamp.textContent = 'Updated ' + timeAgo(state.lastFetch);

    el.innerHTML =
      '<div class="brief-row"><span>Stories on the wire</span><strong>' + state.items.length + '</strong></div>' +
      '<div class="brief-row"><span>High impact</span><strong class="' + (high ? 'brief-hot' : '') + '">' + high + '</strong></div>' +
      '<div class="brief-row"><span>Busiest market</span><strong>' + (busiest ? escapeHtml(busiest) + ' · ' + counts[busiest] : '—') + '</strong></div>' +
      (latest ? '<div class="brief-latest"><span>Latest</span><a href="' + escapeHtml(latest.link || '#latest') + '"' + (latest.link ? ' target="_blank" rel="noopener noreferrer"' : '') + '>' + escapeHtml(latest.title) + '</a></div>' : '');
  }

  /* ------------------------------- loading -------------------------------- */

  function loadLiveFeed() {
    return fetchJSON('/api/news-feed', null).then(function (data) {
      if (!data || !Array.isArray(data.items)) return false;
      liveItems = data.items.map(normaliseLive).filter(Boolean);
      state.lastFetch = new Date().toISOString();
      return true;
    });
  }

  function loadAdminPosts() {
    if (!sb) return Promise.resolve();
    return sb.from('news_posts').select('id,slug,title,description,category,source_name,source_url,image_url,impact,currency,effect,featured,breaking,published_at')
      .eq('status', 'published')
      .order('published_at', { ascending: false }).limit(60)
      .then(function (res) {
        if (res.error || !res.data) return;
        publishedPosts = res.data.map(normaliseEditorial).filter(Boolean);
      })
      .catch(function () {});
  }

  function mergeAll() {
    state.items = dedupe(liveItems.concat(editorialPosts, publishedPosts));
    state.items.sort(function (a, b) {
      return (validDate(b.timestamp) || 0) - (validDate(a.timestamp) || 0);
    });
    rebuildIndex();
  }

  function refreshAll(showSkeleton) {
    var container = $('newsContainer');
    if (showSkeleton && container) {
      container.innerHTML = '<div class="wire-skeleton"></div><div class="wire-skeleton"></div><div class="wire-skeleton"></div><div class="wire-skeleton"></div><div class="wire-skeleton"></div>';
    }
    return loadLiveFeed()
      .then(loadAdminPosts)
      .then(function () {
        mergeAll();
        playNewHighImpactAlert();
        renderTabs();
        renderWire();
        renderHotStories();
        renderEditorial();
        renderBrief();
        buildTicker();
        updateRelativeTimes(document);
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
          category: 'wire',
          featured: true,
          breaking: false
        };
      }).filter(Boolean);
    });
  }

  function loadRates() {
    return fetchJSON('news/central-bank-rates.json', null).then(function (data) {
      renderRates(data);
    });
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
    liveItems.forEach(function (item) {
      if (item.impact !== 'high') return;
      var key = item.link || item.title;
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
    var el = $('deskClock');
    if (el) {
      var now = new Date();
      var abbr = window.DTTime ? window.DTTime.abbr() : '';
      el.innerHTML = '<span class="live-dot"></span>' +
        now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + (abbr ? ' · ' + escapeHtml(abbr) : '');
    }
    var stamp = $('wireStamp');
    if (stamp && state.lastFetch) {
      var d = validDate(state.lastFetch);
      stamp.textContent = d ? 'Updated ' + timeAgo(d) : 'Live';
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

  /* -------------------------------- events -------------------------------- */

  function bindEvents() {
    var search = $('newsSearch');
    if (search) {
      var searchTimer = null;
      search.addEventListener('input', function () {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(function () {
          state.query = search.value;
          state.visible = PAGE_SIZE;
          state.openId = null;
          renderWire();
        }, 140);
      });
    }

    var impact = $('impactFilter');
    if (impact) impact.addEventListener('change', function () {
      state.impact = impact.value;
      state.visible = PAGE_SIZE;
      state.openId = null;
      renderWire();
    });

    var currency = $('currencyFilter');
    if (currency) currency.addEventListener('change', function () {
      state.currency = currency.value;
      state.visible = PAGE_SIZE;
      state.openId = null;
      renderWire();
    });

    var tabs = $('newsTabs');
    if (tabs) tabs.addEventListener('click', function (e) {
      var btn = e.target.closest('button[data-section]');
      if (!btn) return;
      state.filter = btn.dataset.section;
      state.visible = PAGE_SIZE;
      state.openId = null;
      renderTabs();
      renderWire();
    });

    var container = $('newsContainer');
    if (container) container.addEventListener('click', function (e) {
      if (e.target.closest('a')) return;
      var row = e.target.closest('.feed-main');
      if (!row) return;
      var item = row.closest('.wire-item');
      if (item) toggleItem(item.dataset.id);
    });

    var rail = $('hotStoriesRail');
    if (rail) {
      rail.addEventListener('click', function (e) {
        var card = e.target.closest('.hot-card[data-open-id]');
        if (!card) return;
        var item = byId.get(card.dataset.openId);
        // Auto and legacy stories are not part of the wire list; leave those
        // as direct links so the original article still opens.
        if (item && item.kind !== 'auto' && item.kind !== 'legacy') {
          e.preventDefault();
          state.filter = 'all';
          state.query = '';
          state.visible = PAGE_SIZE;
          state.openId = item.id;
          renderTabs();
          renderWire();
          var wire = $('latest');
          if (wire) wire.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      });
    }

    var prev = $('hotPrev');
    if (prev) prev.addEventListener('click', function () { scrollRail(-1); });
    var next = $('hotNext');
    if (next) next.addEventListener('click', function () { scrollRail(1); });

    var editorial = $('editorialSections');
    if (editorial) editorial.addEventListener('click', function (e) {
      var card = e.target.closest('.editorial-card');
      if (!card || card.tagName === 'A') return;
      openFromDesk(card.dataset.desk, card.dataset.openId);
    });

    var more = $('loadMoreBtn');
    if (more) more.addEventListener('click', function () {
      state.visible += PAGE_SIZE;
      renderWire();
    });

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

    window.addEventListener('scroll', function () {
      var bar = $('mobileSubnav');
      if (bar) bar.classList.toggle('stuck', window.scrollY > 90);
    }, { passive: true });
  }

  /* --------------------------------- boot --------------------------------- */

  function boot() {
    if (!$('newsContainer')) return;
    bindEvents();
    initDeskAi();
    renderTabs();
    updateAlertUI();
    tickClock();
    setInterval(tickClock, 30000);
    setInterval(function () { updateRelativeTimes(document); }, 60000);
    setInterval(function () { tickerIndex += 1; renderTicker(); }, 9000);

    loadEditorial()
      .then(function () { return refreshAll(true); })
      .then(loadRates);

    setInterval(function () {
      refreshAll(false);
    }, 10 * 60 * 1000);

    initAuth();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();