/* DeskTerminal Newsroom — /admin */
(function () {
  'use strict';

  var sb = window.dtSb;
  var MAX_IMAGE_BYTES = 5 * 1024 * 1024;
  var IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
  var DESK_LABELS = {
    general: 'Latest News',
    hot: 'Hot Stories',
    fundamental: 'Fundamental Analysis',
    technical: 'Technical Analysis',
    education: 'Educational News',
    bonus: 'Forex Bonuses'
  };

  var state = { user: null, admin: false, busy: false, editingId: null, editImageUrl: '', listPage: 0, listQuery: '', listSeq: 0 };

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

  function withDefaultScheme(value) {
    var v = String(value == null ? '' : value).trim();
    if (!v) return '';
    // "deskterminal.com" is what people type; add https:// unless a scheme is present.
    return /^[a-z][a-z0-9+.-]*:/i.test(v) ? v : 'https://' + v;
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

  /* ------------------------------ editor --------------------------------- */

  var savedRange = null;

  function editorEl() { return $('pBody'); }

  function saveEditorRange() {
    var editor = editorEl();
    var sel = window.getSelection();
    if (!editor || !sel || !sel.rangeCount) return;
    var range = sel.getRangeAt(0);
    if (editor.contains(range.commonAncestorContainer)) savedRange = range.cloneRange();
  }

  function restoreEditorRange() {
    var editor = editorEl();
    if (!editor) return;
    editor.focus();
    if (!savedRange) return;
    var sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(savedRange);
  }

  /* Link dialog — replaces the browser prompt. Works both ways: select text
     and give it an address, or type the display text as you add the link. */

  var linkCtx = { range: null, anchor: null };

  function linkNote(message) {
    var note = $('linkModalNote');
    if (!note) return;
    note.textContent = message || '';
    note.hidden = !message;
  }

  function isLinkModalOpen() {
    var modal = $('linkModal');
    return !!modal && !modal.hidden;
  }

  function anchorAtRange(editor, range) {
    if (!range) return null;
    var node = range.startContainer;
    if (node && node.nodeType === 3) node = node.parentNode;
    var anchor = node && node.closest ? node.closest('a') : null;
    return anchor && editor.contains(anchor) ? anchor : null;
  }

  function openLinkDialog() {
    var editor = editorEl();
    var modal = $('linkModal');
    if (!editor || !modal) return;

    saveEditorRange();
    var range = savedRange ? savedRange.cloneRange() : null;
    var anchor = anchorAtRange(editor, range);
    linkCtx.range = range;
    linkCtx.anchor = anchor;

    var picked = anchor ? anchor.textContent : (range ? range.toString() : '');
    picked = String(picked || '').replace(/\s+/g, ' ').trim();
    if (picked.length > 120) picked = picked.slice(0, 120);

    $('linkText').value = picked;
    $('linkUrl').value = anchor ? (anchor.getAttribute('href') || '') : '';
    $('linkRemove').hidden = !anchor;
    $('linkModalTitle').textContent = anchor ? 'Edit link' : 'Add link';
    $('linkApply').textContent = anchor ? 'Update link' : 'Add link';
    linkNote('');

    modal.hidden = false;
    document.body.classList.add('link-modal-open');
    $('linkUrl').focus();
    $('linkUrl').select();
  }

  function closeLinkDialog() {
    var modal = $('linkModal');
    if (modal) modal.hidden = true;
    document.body.classList.remove('link-modal-open');
    linkNote('');
    linkCtx.range = null;
    linkCtx.anchor = null;
  }

  function cancelLinkDialog() {
    closeLinkDialog();
    restoreEditorRange();
  }

  function applyLink() {
    var editor = editorEl();
    if (!editor) return;

    var safe = safeHttpUrl(withDefaultScheme($('linkUrl').value));
    if (!safe) { linkNote('Enter a web address like deskterminal.com'); $('linkUrl').focus(); return; }

    var typed = $('linkText').value.replace(/\s+/g, ' ').trim();
    var range = linkCtx.range;
    var anchor = linkCtx.anchor;
    var picked = range ? range.toString().replace(/\s+/g, ' ').trim() : '';
    var label = typed || picked || safe;

    closeLinkDialog();
    editor.focus();

    if (anchor && editor.contains(anchor)) {
      anchor.setAttribute('href', safe);
      if (label !== anchor.textContent.replace(/\s+/g, ' ').trim()) anchor.textContent = label;
      var after = document.createRange();
      after.selectNodeContents(anchor);
      after.collapse(false);
      var sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(after);
      savedRange = after.cloneRange();
      return;
    }

    if (range) {
      var live = window.getSelection();
      live.removeAllRanges();
      live.addRange(range);
    }
    document.execCommand('insertHTML', false,
      '<a href="' + escapeHtml(safe) + '">' + escapeHtml(label) + '</a>');
    savedRange = null;
    editor.focus();
  }

  function removeLink() {
    var editor = editorEl();
    var anchor = linkCtx.anchor;
    if (!editor || !anchor || !editor.contains(anchor)) { cancelLinkDialog(); return; }

    var replacement = document.createTextNode(anchor.textContent);
    anchor.parentNode.replaceChild(replacement, anchor);
    closeLinkDialog();
    editor.focus();

    var after = document.createRange();
    after.setStart(replacement, replacement.length);
    after.collapse(true);
    var sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(after);
    savedRange = after.cloneRange();
  }

  function insertBodyImage(file) {
    var problem = validateFile(file);
    if (problem) { status(problem, 'err'); return; }
    status('Uploading image…', 'busy');
    uploadImage(file)
      .then(function (url) {
        if (!url) throw new Error('Upload returned no image URL.');
        restoreEditorRange();
        document.execCommand('insertImage', false, url);
        var editor = editorEl();
        if (editor) editor.focus();
        status('Image inserted.', 'ok');
      })
      .catch(function (err) {
        status(err.message || 'Could not insert the image.', 'err');
      });
  }

  function initEditor() {
    var editor = editorEl();
    if (!editor) return;

    document.querySelectorAll('.editor-btn[data-cmd], .editor-btn[data-block]').forEach(function (btn) {
      btn.addEventListener('mousedown', function (e) { e.preventDefault(); });
      btn.addEventListener('click', function () {
        var editorNow = editorEl();
        if (!editorNow) return;
        editorNow.focus();
        if (btn.dataset.block) {
          document.execCommand('formatBlock', false, '<' + btn.dataset.block + '>');
        } else if (btn.dataset.cmd) {
          document.execCommand(btn.dataset.cmd, false, null);
        }
        editorNow.focus();
        saveEditorRange();
      });
    });

    var linkBtn = $('editorLinkBtn');
    if (linkBtn) {
      linkBtn.addEventListener('mousedown', function (e) { e.preventDefault(); });
      linkBtn.addEventListener('click', openLinkDialog);
    }

    editor.addEventListener('keydown', function (e) {
      if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'K') && !isLinkModalOpen()) {
        e.preventDefault();
        openLinkDialog();
      }
    });

    var linkModal = $('linkModal');
    if (linkModal) {
      $('linkApply').addEventListener('click', applyLink);
      $('linkRemove').addEventListener('click', removeLink);
      $('linkCancel').addEventListener('click', cancelLinkDialog);
      linkModal.addEventListener('mousedown', function (e) {
        if (e.target === linkModal) cancelLinkDialog();
      });
      linkModal.addEventListener('keydown', function (e) {
        if (e.key === 'Escape') {
          e.preventDefault();
          cancelLinkDialog();
        } else if (e.key === 'Enter' && e.target && e.target.tagName === 'INPUT') {
          e.preventDefault();
          applyLink();
        }
      });
    }

    var imageBtn = $('editorImageBtn');
    var imageInput = $('pBodyImage');
    if (imageBtn && imageInput) {
      imageBtn.addEventListener('mousedown', function (e) { e.preventDefault(); });
      imageBtn.addEventListener('click', function () {
        saveEditorRange();
        imageInput.value = '';
        imageInput.click();
      });
    }
    if (imageInput) imageInput.addEventListener('change', function () {
      var file = this.files ? this.files[0] : null;
      if (file) insertBodyImage(file);
    });

    // Keep pasted content plain so articles never inherit foreign styles.
    editor.addEventListener('paste', function (e) {
      e.preventDefault();
      var text = (e.clipboardData || window.clipboardData).getData('text/plain') || '';
      if (!text) return;
      text.split(/\r?\n/).forEach(function (line, i) {
        if (i) document.execCommand('insertParagraph');
        if (line) document.execCommand('insertText', false, line);
      });
    });

    document.addEventListener('selectionchange', saveEditorRange);
  }

  /* ------------------------------- form ---------------------------------- */

  function setWhenNow() {
    var el = $('pWhen');
    if (!el) return;
    el.value = localInput(new Date());
  }

  function localInput(d) {
    var pad = function (n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
      'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function setEditMode(post) {
    state.editingId = post.id;
    state.editImageUrl = post.image_url || '';
    $('adminFormTitle').textContent = 'Edit story';
    $('adminFormDek').textContent = 'Editing “' + post.title + '”. Saving updates the live story and keeps its URL.';
    $('pPublish').textContent = 'Update story';
    $('pDraft').textContent = 'Save as draft';
    $('pCancel').hidden = false;
  }

  function exitEditMode() {
    state.editingId = null;
    state.editImageUrl = '';
    $('adminFormTitle').textContent = 'New story';
    $('adminFormDek').textContent = 'Stories published here appear on the news page immediately, with a live “x ago” timestamp.';
    $('pPublish').textContent = 'Publish story';
    $('pDraft').textContent = 'Save draft';
    $('pCancel').hidden = true;
  }

  function fillForm(row) {
    $('pTitle').value = row.title || '';
    $('pDesk').value = row.category || 'general';
    $('pImpact').value = row.impact || '';
    $('pCurrency').value = row.currency || '';
    $('pEffect').value = row.effect || '';
    $('pDesc').value = row.description || '';
    $('pSource').value = row.source_name || '';
    $('pSourceUrl').value = row.source_url || '';
    $('pFeatured').checked = !!row.featured;
    $('pBreaking').checked = !!row.breaking;

    var editor = editorEl();
    if (editor) editor.innerHTML = row.body || '';

    var when = row.published_at ? new Date(row.published_at) : null;
    if (when && !isNaN(when.getTime())) $('pWhen').value = localInput(when);
    else setWhenNow();

    if (row.image_url) {
      setImageTab('url');
      $('pImageUrl').value = row.image_url;
      previewImage(row.image_url);
    } else {
      setImageTab('upload');
      $('pImageUrl').value = '';
      previewImage('');
    }
    var file = $('pImageFile');
    if (file) file.value = '';

    setEditMode(row);
  }

  function loadPost(id) {
    if (!sb || !id) return;
    status('Loading story…', 'busy');
    sb.from('news_posts').select('*').eq('id', id).single()
      .then(function (res) {
        if (res.error || !res.data) throw new Error(res.error ? res.error.message : 'Story not found.');
        fillForm(res.data);
        status('Editing “' + res.data.title + '”.', 'ok');
        var form = $('postForm');
        if (form) form.scrollIntoView({ behavior: 'smooth', block: 'start' });
      })
      .catch(function (err) {
        status(err.message || 'Could not load the story.', 'err');
      });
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

  var THUMB_WIDTHS = [200, 400, 800];

  function thumbPathFor(path, width) {
    var slash = path.lastIndexOf('/');
    var dir = slash >= 0 ? path.slice(0, slash + 1) : '';
    var name = slash >= 0 ? path.slice(slash + 1) : path;
    return dir + name.replace(/\.[^.]+$/, '') + '-w' + width + '.webp';
  }

  function loadImageElement(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('Could not read that image.')); };
      img.src = url;
    });
  }

  function loadRemoteImage(src) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.crossOrigin = 'anonymous';
      img.referrerPolicy = 'no-referrer';
      img.onload = function () { resolve(img); };
      img.onerror = function () { reject(new Error('Could not load the image.')); };
      img.src = src;
    });
  }

  // Resize to a fixed width and encode WebP, which is roughly a tenth of the
  // original JPEG at card size.
  function renderThumb(img, width) {
    return new Promise(function (resolve) {
      var srcW = img.naturalWidth || img.width;
      var srcH = img.naturalHeight || img.height;
      if (!srcW || !srcH) { resolve(null); return; }
      var scale = Math.min(1, width / srcW);
      var canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(srcW * scale));
      canvas.height = Math.max(1, Math.round(srcH * scale));
      var ctx = canvas.getContext('2d');
      if (!ctx) { resolve(null); return; }
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      if (!canvas.toBlob) { resolve(null); return; }
      canvas.toBlob(function (blob) {
        resolve(blob && blob.type === 'image/webp' ? blob : null);
      }, 'image/webp', 0.8);
    });
  }

  function uploadThumbSet(img, path) {
    var bucket = sb.storage.from('news-submissions');
    return Promise.all(THUMB_WIDTHS.map(function (width) {
      return renderThumb(img, width).then(function (blob) {
        if (!blob) return false;
        return bucket.upload(thumbPathFor(path, width), blob, { contentType: 'image/webp', upsert: true })
          .then(function (res) { return !res.error; });
      });
    })).then(function (oks) {
      return oks.filter(Boolean).length;
    });
  }

  function publicImagePath(url) {
    var m = String(url || '').match(/\/storage\/v1\/object\/public\/news-submissions\/([^?#]+)/);
    if (!m) return '';
    try { return decodeURIComponent(m[1]); } catch (e) { return m[1]; }
  }

  function thumbPublicUrl(url, width) {
    var clean = String(url || '').split('?')[0].split('#')[0];
    if (!/\/storage\/v1\/object\/public\/news-submissions\//.test(clean)) return '';
    if (!/\.(png|jpe?g|webp)$/i.test(clean)) return '';
    return clean.replace(/\.[^.]+$/, '') + '-w' + width + '.webp';
  }

  function headOk(url) {
    return fetch(url, { method: 'HEAD', cache: 'no-store' })
      .then(function (res) { return res.ok; })
      .catch(function () { return false; });
  }

  function backfillThumbs(button) {
    if (!sb || !state.admin || button.disabled) return;
    var label = button.textContent;
    button.disabled = true;
    button.textContent = 'Checking images…';
    sb.from('news_posts')
      .select('image_url')
      .not('image_url', 'is', null)
      .order('published_at', { ascending: false })
      .limit(200)
      .then(function (res) {
        if (res.error) throw new Error(res.error.message);
        var urls = [];
        (res.data || []).forEach(function (row) {
          var u = String(row.image_url || '');
          if (thumbPublicUrl(u, 800) && urls.indexOf(u) === -1) urls.push(u);
        });
        var index = 0, made = 0, skipped = 0, failed = 0;
        function next() {
          if (index >= urls.length) {
            button.disabled = false;
            button.textContent = label;
            status('Thumbnails: ' + made + ' generated, ' + skipped + ' already there' +
              (failed ? ', ' + failed + ' skipped' : '') + '.', 'ok');
            return;
          }
          var url = urls[index++];
          button.textContent = 'Images ' + index + '/' + urls.length;
          headOk(thumbPublicUrl(url, 800)).then(function (exists) {
            if (exists) { skipped += 1; next(); return; }
            loadRemoteImage(url)
              .then(function (img) { return uploadThumbSet(img, publicImagePath(url)); })
              .then(function (count) { if (count) made += 1; else skipped += 1; })
              .catch(function () { failed += 1; })
              .then(next);
          });
        }
        next();
      })
      .catch(function (err) {
        button.disabled = false;
        button.textContent = label;
        status('Could not prepare thumbnails: ' + (err && err.message ? err.message : 'unknown error'), 'err');
      });
  }

  function uploadImage(file) {
    if (!file) return Promise.resolve('');
    if (!sb) return Promise.reject(new Error('Storage is not configured.'));
    var safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-60);
    var path = state.user.id + '/admin-' + Date.now() + '_' + safeName;
    return sb.storage.from('news-submissions').upload(path, file, { upsert: false })
      .then(function (res) {
        if (res.error) throw new Error('Image upload failed: ' + res.error.message);
        // Thumbnails are an optimisation: if the browser cannot make them the
        // original still displays, so this never fails the upload.
        return loadImageElement(file)
          .then(function (img) { return uploadThumbSet(img, path); })
          .catch(function () { return 0; });
      })
      .then(function () {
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
    if (!file && state.editingId && state.editImageUrl) return Promise.resolve(state.editImageUrl);
    var problem = validateFile(file);
    if (problem) return Promise.reject(new Error(problem));
    return uploadImage(file);
  }

  function buildRow(statusValue) {
    var title = ($('pTitle').value || '').trim();
    var description = ($('pDesc').value || '').trim();
    var sourceUrl = ($('pSourceUrl').value || '').trim();
    var when = $('pWhen').value;
    var editor = editorEl();
    var body = editor && editor.textContent.trim() ? editor.innerHTML.trim() : '';

    if (title.length < 8) throw new Error('Add a headline of at least 8 characters.');
    if (!description) throw new Error('Add a summary for the story.');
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
      body: body || null,
      category: $('pDesk').value || 'general',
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
    var editor = editorEl();
    if (editor) editor.innerHTML = '';
    var file = $('pImageFile');
    if (file) file.value = '';
    $('pFeatured').checked = false;
    $('pBreaking').checked = false;
    $('pDesk').value = 'general';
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
    var editingId = state.editingId;
    if (button) { button.disabled = true; button.textContent = editingId ? 'Updating…' : (statusValue === 'draft' ? 'Saving…' : 'Publishing…'); }
    status(statusValue === 'draft' ? 'Saving draft…' : 'Publishing…', 'busy');

    if (editingId) {
      // Keep the existing public URL and original author on edits.
      delete row.slug;
    } else {
      row.author_id = state.user.id;
    }

    resolveImage()
      .then(function (imageUrl) {
        row.image_url = imageUrl || null;
        var query = editingId
          ? sb.from('news_posts').update(row).eq('id', editingId).select('id,slug').single()
          : sb.from('news_posts').insert(row).select('id,slug').single();
        return query;
      })
      .then(function (res) {
        if (res.error) {
          var msg = res.error.message || 'Could not save the story.';
          if (/relation .*news_posts.* does not exist|Could not find the table/i.test(msg)) {
            msg = 'The news_posts table is missing. Run supabase-news-posts.sql in the Supabase SQL editor first.';
          }
          throw new Error(msg);
        }
        var savedSlug = (res.data && res.data.slug) || row.slug || '';
        status(editingId ? 'Story updated.' : (statusValue === 'draft' ? 'Draft saved.' : 'Published — live at /news/' + row.slug), 'ok');
        if (statusValue === 'published' && savedSlug) {
          fetch('/api/indexnow', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ slug: savedSlug })
          }).catch(function () {});
        }
        exitEditMode();
        clearForm();
        if (!editingId) state.listPage = 0;
        loadList();
      })
      .catch(function (err) {
        status(err.message || 'Could not save the story.', 'err');
      })
      .then(function () {
        state.busy = false;
        if (button) {
          button.disabled = false;
          button.textContent = state.editingId
            ? (statusValue === 'draft' ? 'Save as draft' : 'Update story')
            : (statusValue === 'draft' ? 'Save draft' : 'Publish story');
        }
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
    if (days < 3) return days + (days === 1 ? ' day ago' : ' days ago');
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  }

  var LIST_PAGE_SIZE = 40;

  function loadList() {
    var list = $('adminList');
    if (!list || !sb || !state.admin) return;
    var seq = ++state.listSeq;
    list.innerHTML = '<div class="admin-empty">Loading…</div>';
    var searchEl = $('adminSearch');
    var query = searchEl ? searchEl.value.trim() : '';
    state.listQuery = query;
    var start = state.listPage * LIST_PAGE_SIZE;
    var base = sb.from('news_posts')
      .select('id,slug,title,category,status,published_at,featured,breaking', { count: 'exact' });
    if (query) base = base.ilike('title', '%' + query.replace(/[\\%_]/g, '\\$&') + '%');
    base.order('published_at', { ascending: false })
      .range(start, start + LIST_PAGE_SIZE - 1)
      .then(function (res) {
        if (seq !== state.listSeq) return;
        if (res.error) {
          list.innerHTML = '<div class="admin-empty">Could not load posts: ' + escapeHtml(res.error.message) + '</div>';
          return;
        }
        var rows = res.data || [];
        var total = typeof res.count === 'number' ? res.count : rows.length;
        if (!rows.length && state.listPage > 0) {
          state.listPage = Math.max(0, Math.ceil(total / LIST_PAGE_SIZE) - 1);
          loadList();
          return;
        }
        var countEl = $('adminListCount');
        if (countEl) {
          countEl.textContent = total ? (start + 1) + '–' + (start + rows.length) + ' of ' + total : '';
        }
        var pager = $('adminPager');
        if (pager) {
          var pages = Math.max(1, Math.ceil(total / LIST_PAGE_SIZE));
          pager.hidden = total <= LIST_PAGE_SIZE;
          var prev = $('adminPrev'), next = $('adminNext'), info = $('adminPageInfo');
          if (prev) prev.disabled = state.listPage <= 0;
          if (next) next.disabled = state.listPage >= pages - 1;
          if (info) info.textContent = 'Page ' + (state.listPage + 1) + ' of ' + pages;
        }
        if (!rows.length) {
          list.innerHTML = '<div class="admin-empty">' + (query ? 'No headlines match “' + escapeHtml(query) + '”.' : 'No stories yet. Publish the first one on the left.') + '</div>';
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
                '<span>' + escapeHtml(DESK_LABELS[row.category] || row.category || 'Latest News') + '</span>' +
                '<span>·</span><span>' + escapeHtml(timeAgo(row.published_at)) + '</span>' +
              '</div>' +
            '</div>' +
            '<div class="admin-item-actions">' +
              (row.status === 'published' && row.slug ? '<a class="admin-view" href="/news/' + escapeHtml(encodeURIComponent(row.slug)) + '" target="_blank" rel="noopener">View</a>' : '') +
              '<button type="button" class="admin-edit" data-edit="' + escapeHtml(row.id) + '">Edit</button>' +
              '<button type="button" class="admin-del" data-del="' + escapeHtml(row.id) + '">Delete</button>' +
              '<span class="admin-del-note" role="status"></span>' +
            '</div>' +
          '</div>';
        }).join('');
      })
      .catch(function () {
        if (seq !== state.listSeq) return;
        list.innerHTML = '<div class="admin-empty">Could not load posts.</div>';
      });
  }

  function removePost(button) {
    var id = button.dataset.del;
    if (!id || !sb) return;
    var item = button.closest('.admin-item');
    var note = item ? item.querySelector('.admin-del-note') : null;

    // Two-step inline confirmation: native dialogs can be suppressed by the
    // browser, which made Delete look dead.
    if (button.dataset.confirm !== '1') {
      button.dataset.confirm = '1';
      button.textContent = 'Confirm delete';
      button.classList.add('is-confirm');
      if (note) note.textContent = '';
      clearTimeout(button.dtConfirmTimer);
      button.dtConfirmTimer = setTimeout(function () {
        delete button.dataset.confirm;
        button.classList.remove('is-confirm');
        button.textContent = 'Delete';
      }, 5000);
      return;
    }

    clearTimeout(button.dtConfirmTimer);
    delete button.dataset.confirm;
    button.disabled = true;
    button.classList.remove('is-confirm');
    button.textContent = 'Deleting…';

    // select('id') makes the response say whether a row was really removed;
    // a policy-blocked delete returns no rows instead of an error.
    sb.from('news_posts').delete().eq('id', id).select('id').then(function (res) {
      var removed = !res.error && Array.isArray(res.data) && res.data.length > 0;
      if (!removed) {
        button.disabled = false;
        button.textContent = 'Delete';
        if (note) {
          note.textContent = res.error
            ? 'Delete failed: ' + (res.error.message || 'unknown error')
            : 'Delete was blocked — no story was removed.';
        }
        return;
      }
      if (item) item.remove();
      if (state.editingId === id) {
        exitEditMode();
        clearForm();
        status('Story deleted.', 'ok');
      }
    }).catch(function (err) {
      button.disabled = false;
      button.textContent = 'Delete';
      if (note) note.textContent = 'Delete failed: ' + (err && err.message ? err.message : 'connection error');
    });
  }

  /* ------------------------------- boot ---------------------------------- */

  document.addEventListener('DOMContentLoaded', function () {
    if (!$('postForm')) return;
    bootAuth();
    setWhenNow();
    initEditor();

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

    var adminSearchEl = $('adminSearch');
    if (adminSearchEl) {
      var searchTimer = null;
      adminSearchEl.addEventListener('input', function () {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(function () { state.listPage = 0; loadList(); }, 250);
      });
    }
    var prevBtn = $('adminPrev');
    if (prevBtn) prevBtn.addEventListener('click', function () {
      if (state.listPage > 0) { state.listPage--; loadList(); }
    });
    var nextBtn = $('adminNext');
    if (nextBtn) nextBtn.addEventListener('click', function () {
      state.listPage++; loadList();
    });

    var thumbsBtn = $('adminThumbs');
    if (thumbsBtn) thumbsBtn.addEventListener('click', function () { backfillThumbs(thumbsBtn); });

    $('adminList').addEventListener('click', function (e) {
      var del = e.target.closest('[data-del]');
      if (del) { removePost(del); return; }
      var edit = e.target.closest('[data-edit]');
      if (edit) loadPost(edit.dataset.edit);
    });

    var cancel = $('pCancel');
    if (cancel) cancel.addEventListener('click', function () {
      exitEditMode();
      clearForm();
      status('Edit cancelled.', '');
    });

    setInterval(function () {
      if (state.admin) loadList();
    }, 120000);
  });
})();