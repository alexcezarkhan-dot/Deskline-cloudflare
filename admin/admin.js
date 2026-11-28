/* DeskTerminal Newsroom — /admin */
(function () {
  'use strict';

  var sb = window.dtSb;
  var MAX_IMAGE_BYTES = 5 * 1024 * 1024;
  var IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
  var DESK_LABELS = {
    hot: 'Hot Stories',
    wire: 'Market Wire',
    fundamental: 'Fundamental News',
    analysis: 'Analysis',
    industry: 'Forex Industry',
    education: 'Education',
    bonus: 'Forex Bonus'
  };

  var state = { user: null, admin: false, busy: false };

  function $(id) { return document.getElementById(id); }

  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function slugify(value) {
    var base = String(value || '').toLowerCase()
      .normalize('NFKD').replace(/[̀-ͯ]/g, '')
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 70);
    if (!base) base = 'story';
    return base + '-' + Math.random().toString(36).slice(2, 7);
  }

  function safeHttpUrl(value) {
    if (!value) return '';
    try {
      var u = new URL(String(value).trim());
      return (u.protocol === 'http:' || u.protocol === 'https:') ? u.href : '';
    } catch (e) { return ''; }
  }

  function setView(view) {
    $('adminGate').hidden = view !== 'gate';
    $('adminDenied').hidden = view !== 'denied';
    $('adminDash').hidden = view !== 'dash';
  }

  function status(message, kind) {
    var box = $('pStatus');
    if (!box) return;
    box.textContent = message || '';
    box.className = 'admin-status ' + (kind || '');
  }

  function renderTop(user) {
    var slot = $('adminTopActions');
    if (!slot) return;
    if (!user) { slot.innerHTML = ''; return; }
    var meta = user.user_metadata || {};
    var photo = meta.avatar_url || meta.picture;
    var name = meta.full_name || meta.name || user.email || 'Admin';
    slot.innerHTML =
      (photo
        ? '<span class="admin-avatar"><img src="' + escapeHtml(photo) + '" alt=""></span>'
        : '<span class="admin-avatar">' + escapeHtml(String(name).charAt(0).toUpperCase()) + '</span>') +
      '<span class="admin-who"><strong>' + escapeHtml(name) + '</strong></span>' +
      '<button type="button" class="admin-textbtn" id="adminSignout">Sign out</button>';
    var out = $('adminSignout');
    if (out) out.addEventListener('click', signOut);
  }

  function signOut() {
    if (!sb) return;
    sb.auth.signOut().finally(function () { window.location.reload(); });
  }

  function handleSession(session) {
    state.user = session && session.user ? session.user : null;
    if (!state.user) {
      state.admin = false;
      renderTop(null);
      setView('gate');
      return;
    }
    renderTop(state.user);
    if (!sb) { setView('denied'); return; }
    sb.from('profiles').select('role').eq('id', state.user.id).single()
      .then(function (res) {
        state.admin = !res.error && res.data && res.data.role === 'admin';
        if (!state.admin) {
          setView('denied');
          return;
        }
        setView('dash');
        setWhenNow();
        loadList();
      })
      .catch(function () { setView('denied'); });
  }

  function gateNote(message) {
    var note = $('adminGateNote');
    if (!note) return;
    note.hidden = !message;
    note.textContent = message || '';
  }

  function bootAuth() {
    if (!sb) {
      gateNote('Supabase did not load. Check your connection and reload.');
      return;
    }
    sb.auth.getSession().then(function (res) {
      handleSession(res && res.data ? res.data.session : null);
    });
    sb.auth.onAuthStateChange(function (_event, session) { handleSession(session); });

    var signin = $('adminSignin');
    if (signin) signin.addEventListener('click', function () {
      if (window.dtOpenAuth) window.dtOpenAuth('signin');
    });

    var form = $('adminPasswordForm');
    if (form) form.addEventListener('submit', function (e) {
      e.preventDefault();
      var email = ($('adminEmail').value || '').trim();
      var password = $('adminPassword').value || '';
      if (!email || !password) {
        gateNote('Enter the newsroom email and password.');
        return;
      }
      var btn = $('adminPwSubmit');
      if (btn) { btn.disabled = true; btn.textContent = 'Signing in…'; }
      gateNote('');
      sb.auth.signInWithPassword({ email: email, password: password })
        .then(function (res) {
          if (res && res.error) {
            gateNote('That email and password did not match. Check them and try again.');
            return;
          }
          $('adminPassword').value = '';
        })
        .catch(function () {
          gateNote('Sign-in failed. Check your connection and try again.');
        })
        .then(function () {
          if (btn) { btn.disabled = false; btn.textContent = 'Sign in with email'; }
        });
    });

    var swap = $('adminSwitch');
    if (swap) swap.addEventListener('click', function () {
      signOut();
    });
    var deniedOut = $('adminSignoutDenied');
    if (deniedOut) deniedOut.addEventListener('click', signOut);
  }

  /* ------------------------------- form ---------------------------------- */

  function setWhenNow() {
    var el = $('pWhen');
    if (!el) return;
    var d = new Date();
    var pad = function (n) { return String(n).padStart(2, '0'); };
    el.value = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
      'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function selectedImageTab() {
    var tab = document.querySelector('.admin-imgtab.active');
    return tab ? tab.dataset.tab : 'upload';
  }

  function setImageTab(tab) {
    document.querySelectorAll('.admin-imgtab').forEach(function (btn) {
      var active = btn.dataset.tab === tab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    $('pImageFile').hidden = tab !== 'upload';
    $('pImageUrl').hidden = tab !== 'url';
  }

  function previewImage(src) {
    var box = $('pImagePreview');
    var img = $('pImagePreviewImg');
    if (!box || !img) return;
    if (!src) { box.hidden = true; img.removeAttribute('src'); return; }
    img.src = src;
    box.hidden = false;
  }

  function validateFile(file) {
    if (!file) return '';
    if (IMAGE_TYPES.indexOf(file.type) === -1) return 'Use a PNG, JPEG, WebP or GIF image.';
    if (file.size > MAX_IMAGE_BYTES) return 'Image must be 5 MB or smaller.';
    return '';
  }

  function uploadImage(file) {
    if (!file) return Promise.resolve('');
    if (!sb) return Promise.reject(new Error('Storage is not configured.'));
    var safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-60);
    var path = state.user.id + '/admin-' + Date.now() + '_' + safeName;
    return sb.storage.from('news-submissions').upload(path, file, { upsert: false })
      .then(function (res) {
        if (res.error) throw new Error('Image upload failed: ' + res.error.message);
        var pub = sb.storage.from('news-submissions').getPublicUrl(path);
        return pub && pub.data ? pub.data.publicUrl : '';
      });
  }

  function resolveImage() {
    if (selectedImageTab() === 'url') {
      var value = ($('pImageUrl').value || '').trim();
      if (!value) return Promise.resolve('');
      var safe = safeHttpUrl(value);
      if (!safe) return Promise.reject(new Error('The image link must start with http:// or https://'));
      return Promise.resolve(safe);
    }
    var input = $('pImageFile');
    var file = input && input.files ? input.files[0] : null;
    var problem = validateFile(file);
    if (problem) return Promise.reject(new Error(problem));
    return uploadImage(file);
  }

  function buildRow(statusValue) {
    var title = ($('pTitle').value || '').trim();
    var description = ($('pDesc').value || '').trim();
    var sourceUrl = ($('pSourceUrl').value || '').trim();
    var when = $('pWhen').value;

    if (title.length < 8) throw new Error('Add a headline of at least 8 characters.');
    if (!description) throw new Error('Add a description for the story.');
    if (sourceUrl && !safeHttpUrl(sourceUrl)) throw new Error('The source URL must start with http:// or https://');

    var currency = $('pCurrency').value || '';
    var effect = $('pEffect').value || '';
    if (!currency || !effect) {
      currency = currency || null;
      effect = effect || null;
    }

    return {
      title: title,
      slug: slugify(title),
      description: description,
      category: $('pDesk').value || 'wire',
      source_name: ($('pSource').value || '').trim() || null,
      source_url: sourceUrl ? safeHttpUrl(sourceUrl) : null,
      impact: $('pImpact').value || null,
      currency: currency,
      effect: effect,
      featured: $('pFeatured').checked,
      breaking: $('pBreaking').checked,
      status: statusValue,
      published_at: when ? new Date(when).toISOString() : new Date().toISOString()
    };
  }

  function clearForm() {
    ['pTitle', 'pDesc', 'pSource', 'pSourceUrl', 'pImageUrl'].forEach(function (id) {
      var el = $(id); if (el) el.value = '';
    });
    var file = $('pImageFile');
    if (file) file.value = '';
    $('pFeatured').checked = false;
    $('pBreaking').checked = false;
    $('pImpact').value = '';
    $('pCurrency').value = '';
    $('pEffect').value = '';
    setImageTab('upload');
    previewImage('');
    setWhenNow();
  }

  function submitPost(statusValue, button) {
    if (state.busy) return;
    var row;
    try {
      row = buildRow(statusValue);
    } catch (err) {
      status(err.message, 'err');
      return;
    }
    if (!sb) { status('Supabase is not loaded — reload the page.', 'err'); return; }

    state.busy = true;
    var label = button ? button.textContent : '';
    if (button) { button.disabled = true; button.textContent = statusValue === 'draft' ? 'Saving…' : 'Publishing…'; }
    status(statusValue === 'draft' ? 'Saving draft…' : 'Publishing…', 'busy');

    row.author_id = state.user.id;

    resolveImage()
      .then(function (imageUrl) {
        row.image_url = imageUrl || null;
        return sb.from('news_posts').insert(row).select('id').single();
      })
      .then(function (res) {
        if (res.error) {
          var msg = res.error.message || 'Could not save the story.';
          if (/relation .*news_posts.* does not exist|Could not find the table/i.test(msg)) {
            msg = 'The news_posts table is missing. Run supabase-news-posts.sql in the Supabase SQL editor first.';
          }
          throw new Error(msg);
        }
        status(statusValue === 'draft' ? 'Draft saved.' : 'Published — live at /news/' + row.slug, 'ok');
        clearForm();
        loadList();
      })
      .catch(function (err) {
        status(err.message || 'Could not save the story.', 'err');
      })
      .then(function () {
        state.busy = false;
        if (button) { button.disabled = false; button.textContent = label; }
      });
  }

  /* ------------------------------- list ---------------------------------- */

  function timeAgo(value) {
    var d = new Date(value);
    if (isNaN(d.getTime())) return '';
    var s = Math.floor((Date.now() - d.getTime()) / 1000);
    if (s < 60) return 'just now';
    var m = Math.floor(s / 60);
    if (m < 60) return m + (m === 1 ? ' min ago' : ' mins ago');
    var h = Math.floor(m / 60);
    if (h < 24) return h + (h === 1 ? ' hr ago' : ' hrs ago');
    var days = Math.floor(h / 24);
    if (days < 7) return days + (days === 1 ? ' day ago' : ' days ago');
    return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  }

  function loadList() {
    var list = $('adminList');
    if (!list || !sb || !state.admin) return;
    list.innerHTML = '<div class="admin-empty">Loading…</div>';
    sb.from('news_posts')
      .select('id,slug,title,category,status,published_at,featured,breaking')
      .order('published_at', { ascending: false })
      .limit(40)
      .then(function (res) {
        if (res.error) {
          list.innerHTML = '<div class="admin-empty">Could not load posts: ' + escapeHtml(res.error.message) + '</div>';
          return;
        }
        var rows = res.data || [];
        if (!rows.length) {
          list.innerHTML = '<div class="admin-empty">No stories yet. Publish the first one on the left.</div>';
          return;
        }
        list.innerHTML = rows.map(function (row) {
          var pills = '<span class="admin-pill ' + (row.status === 'draft' ? 'draft' : 'live') + '">' +
            (row.status === 'draft' ? 'Draft' : 'Live') + '</span>' +
            (row.breaking ? '<span class="admin-pill breaking">Breaking</span>' : '') +
            (row.featured ? '<span class="admin-pill">Hot</span>' : '');
          return '<div class="admin-item" data-id="' + escapeHtml(row.id) + '">' +
            '<div>' +
              '<div class="admin-item-title">' + escapeHtml(row.title) + '</div>' +
              '<div class="admin-item-meta">' + pills +
                '<span>' + escapeHtml(DESK_LABELS[row.category] || row.category || 'Wire') + '</span>' +
                '<span>·</span><span>' + escapeHtml(timeAgo(row.published_at)) + '</span>' +
              '</div>' +
            '</div>' +
            '<div class="admin-item-actions">' +
              (row.status === 'published' && row.slug ? '<a class="admin-view" href="/news/' + escapeHtml(encodeURIComponent(row.slug)) + '" target="_blank" rel="noopener">View</a>' : '') +
              '<button type="button" class="admin-del" data-del="' + escapeHtml(row.id) + '">Delete</button>' +
            '</div>' +
          '</div>';
        }).join('');
      })
      .catch(function () {
        list.innerHTML = '<div class="admin-empty">Could not load posts.</div>';
      });
  }

  function removePost(button) {
    var id = button.dataset.del;
    if (!id || !sb) return;
    if (!window.confirm('Delete this story permanently?')) return;
    button.disabled = true;
    button.textContent = 'Deleting…';
    sb.from('news_posts').delete().eq('id', id).then(function (res) {
      if (res.error) {
        button.disabled = false;
        button.textContent = 'Delete';
        window.alert('Could not delete: ' + res.error.message);
        return;
      }
      var item = button.closest('.admin-item');
      if (item) item.remove();
    });
  }

  /* ------------------------------- boot ---------------------------------- */

  document.addEventListener('DOMContentLoaded', function () {
    if (!$('postForm')) return;
    bootAuth();
    setWhenNow();

    $('postForm').addEventListener('submit', function (e) {
      e.preventDefault();
      submitPost('published', $('pPublish'));
    });
    $('pDraft').addEventListener('click', function () {
      submitPost('draft', $('pDraft'));
    });

    document.querySelectorAll('.admin-imgtab').forEach(function (btn) {
      btn.addEventListener('click', function () { setImageTab(btn.dataset.tab); });
    });

    $('pImageFile').addEventListener('change', function () {
      var file = this.files ? this.files[0] : null;
      var problem = validateFile(file);
      if (problem) { status(problem, 'err'); this.value = ''; previewImage(''); return; }
      status('');
      previewImage(file ? URL.createObjectURL(file) : '');
    });
    $('pImageUrl').addEventListener('change', function () {
      previewImage(safeHttpUrl(this.value));
    });

    $('adminRefresh').addEventListener('click', loadList);

    $('adminList').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-del]');
      if (btn) removePost(btn);
    });

    setInterval(function () {
      if (state.admin) loadList();
    }, 120000);
  });
})();