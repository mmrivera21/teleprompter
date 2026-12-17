/* Teleprompter + video recorder. Static, no backend, no login.
   PRIVACY/INTEGRITY: the recording comes straight from the camera MediaStream (getUserMedia ->
   MediaRecorder). The script text, colours, cues and every other overlay are plain DOM on top of the
   preview <video>; they are never drawn to a canvas and are never part of the recorded file. */
(function () {
  'use strict';
  var M = window.TPMarkup;
  var $ = function (id) { return document.getElementById(id); };
  var DEF = { wpm: 160, font: 34, height: 44, bg: 55, mirror: false, colors: true, dirs: true, cues: 'on',
              prompterOnly: false, facing: 'user', camId: '', micId: '', fmt: 'auto', br: 10, count: 3, fit: 'contain',
              lead: 28 };          // lead: blank space above line 1, % of the screen height (keeps line 1 below a top recording bubble)
  var S = Object.assign({}, DEF, load('tp.settings', {}));
  S.count = countdownSafe(S.count); S.lead = leadSafe(S.lead);
  function countdownSafe(v) { var n = Math.round(+v); return isFinite(n) && v !== null && v !== '' ? Math.max(0, Math.min(10, n)) : DEF.count; }
  function leadSafe(v) { var n = Math.round(+v); return isFinite(n) && v !== null && v !== '' ? Math.max(0, Math.min(60, n)) : DEF.lead; }
  function load(k, d) { try { var v = JSON.parse(localStorage.getItem(k)); return v == null ? d : v; } catch (e) { return d; } }
  function save(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
  function saveS() { save('tp.settings', S); }
  function toast(msg, ms) { var t = $('toast'); t.textContent = msg; t.hidden = false; clearTimeout(toast._t); toast._t = setTimeout(function () { t.hidden = true; }, ms || 2600); }
  var isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  /* ================= data ================= */
  var DATA = { scripts: [], generated: '' };
  var opened = new Set(load('tp.opened', []));
  var hiddenLocal = new Set(load('tp.hidden', []));
  var showHidden = false;
  var current = null;

  function persistHidden() { save('tp.hidden', Array.from(hiddenLocal)); }
  function hideScript(id, goBack) {
    hiddenLocal.add(id); persistHidden();
    toast('Hidden on this phone — use Show hidden to get it back');
    if (goBack) { if (location.hash) location.hash = '#/'; else renderList(); }
    else renderList();
  }
  function unhideScript(id) {
    hiddenLocal.delete(id); persistHidden();
    toast('Back in the library');
    renderList();
  }

  function loadScripts(bust) {
    var url = 'scripts.json' + (bust ? ('?t=' + Date.now()) : '');
    return fetch(url, { cache: 'no-store' }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (d) {
      if (!d || !Array.isArray(d.scripts)) throw new Error('bad scripts.json');
      DATA = d;
      try { localStorage.setItem('tp.cache', JSON.stringify(d)); } catch (e) {}
      return d;
    }).catch(function (err) {
      var c = load('tp.cache', null);
      if (c && Array.isArray(c.scripts)) DATA = c;
      if (bust) return Promise.reject(err);
    });
  }
  function scriptsSig(d) {
    return (d.generated || '') + '|' + (d.scripts || []).map(function (s) {
      return s.id + ':' + (s.words || 0) + ':' + ((s.text && s.text.length) || 0);
    }).join(',');
  }
  function setRefreshBusy(on, disabled) {
    ['btnRefresh', 'btnRecRefresh'].forEach(function (id) {
      var b = $(id);
      if (!b) return;
      b.classList.toggle('busy', !!on);
      b.disabled = disabled != null ? !!disabled : !!on;
    });
    var ptr = $('ptr');
    if (ptr) ptr.classList.toggle('busy', !!on);
  }
  function applyScriptsInPlace() {
    var lib = $('lib');
    var libScroll = lib ? lib.scrollTop : 0;
    var mid = current && !$('rec').hidden;
    var keepId = mid ? current.id : null;
    var keepPos = mid ? P.pos : null;
    var keepPaused = mid ? P.paused : null;
    var keepText = mid ? current.text : null;
    renderList();
    if (lib) lib.scrollTop = libScroll;
    if (!keepId) return;
    var s = DATA.scripts.filter(function (x) { return x.id === keepId; })[0];
    if (!s) return;
    current = s;
    $('rTitle').textContent = s.title;
    updateMeta();
    if (s.text !== keepText) {
      renderScriptText();
      P.pos = Math.max(0, Math.min(keepPos || 0, P.maxScroll || 0));
      sc.scrollTop = P.pos;
      setPaused(keepPaused);
    }
  }
  var refreshing = false;
  function updateServiceWorker() {
    if (!('serviceWorker' in navigator) || !navigator.serviceWorker.getRegistration) return Promise.resolve(false);
    return navigator.serviceWorker.getRegistration().then(function (reg) {
      if (!reg) return false;
      return Promise.resolve(reg.update()).then(function () {
        var waiting = reg.waiting;
        if (!waiting) return false;
        // Mid-script: let the new worker take over later, but don't reload and lose place.
        if (!$('rec').hidden) {
          try { waiting.postMessage('SKIP_WAITING'); } catch (e) {}
          return false;
        }
        return new Promise(function (res) {
          var done = false;
          var finish = function (reloaded) { if (done) return; done = true; res(reloaded); };
          navigator.serviceWorker.addEventListener('controllerchange', function () {
            finish(true);
            location.reload();
          });
          try { waiting.postMessage('SKIP_WAITING'); } catch (e) { finish(false); }
          setTimeout(function () { finish(false); }, 2500);
        });
      });
    }).catch(function () { return false; });
  }
  function refreshApp() {
    if (refreshing) return Promise.resolve({ busy: true });
    if (C.recording || C.busy) {
      toast("Can't refresh while recording");
      return Promise.resolve({ blocked: true });
    }
    refreshing = true;
    setRefreshBusy(true, true);
    var prevIds = {};
    (DATA.scripts || []).forEach(function (s) { prevIds[s.id] = true; });
    var prevSig = scriptsSig(DATA);
    return loadScripts(true).then(function () {
      var added = 0;
      (DATA.scripts || []).forEach(function (s) { if (!prevIds[s.id]) added++; });
      var changed = scriptsSig(DATA) !== prevSig;
      return updateServiceWorker().then(function (reloaded) {
        if (reloaded) return { reloaded: true, added: added, total: DATA.scripts.length, changed: changed };
        applyScriptsInPlace();
        var total = DATA.scripts.length;
        if (added > 0) toast('Updated, ' + total + ' scripts (' + added + ' new)');
        else if (changed) toast('Updated, ' + total + ' scripts');
        else toast('Already up to date');
        return { reloaded: false, added: added, total: total, changed: changed };
      });
    }).catch(function () {
      toast("Couldn't refresh — try again when you're online");
      return { error: true };
    }).then(function (out) {
      refreshing = false;
      if (!out || !out.reloaded) setRefreshBusy(false, C.recording || C.busy);
      return out;
    });
  }
  function bindPullToRefresh() {
    var lib = $('lib');
    var ptr = $('ptr');
    var label = $('ptrLabel');
    if (!lib || !ptr) return;
    var startY = 0, armed = false, pulling = false, dy = 0;
    function resetPtr() {
      pulling = false; armed = false; dy = 0;
      ptr.hidden = true; ptr.classList.remove('ready'); ptr.style.height = '';
      if (label) label.textContent = 'Pull to refresh';
    }
    lib.addEventListener('touchstart', function (e) {
      if (e.touches.length !== 1) { armed = false; return; }
      if (lib.scrollTop <= 0) { startY = e.touches[0].clientY; armed = true; pulling = false; dy = 0; }
      else armed = false;
    }, { passive: true });
    lib.addEventListener('touchmove', function (e) {
      if (!armed || refreshing || C.recording || C.busy) return;
      dy = e.touches[0].clientY - startY;
      if (dy > 16 && lib.scrollTop <= 0) {
        pulling = true;
        ptr.hidden = false;
        ptr.style.height = Math.min(80, dy) + 'px';
        var ready = dy > 64;
        ptr.classList.toggle('ready', ready);
        if (label) label.textContent = ready ? 'Release to refresh' : 'Pull to refresh';
      }
    }, { passive: true });
    lib.addEventListener('touchend', function () {
      var go = pulling && dy > 64 && !refreshing && !C.recording && !C.busy;
      resetPtr();
      if (go) refreshApp();
    });
    lib.addEventListener('touchcancel', resetPtr);
  }
  function isNew(s) {
    if (opened.has(s.id)) return false;
    var ref = Date.parse(DATA.generated) || Date.now();
    return (ref - Date.parse(s.added || s.date)) < 5 * 864e5;
  }
  function fmtDate(d) { var p = d.split('-'); return new Date(+p[0], +p[1] - 1, +p[2]).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }); }

  /* ================= library ================= */
  function renderList() {
    var q = $('search').value.trim().toLowerCase();
    var list = DATA.scripts.slice().sort(function (a, b) { return a.date < b.date ? 1 : a.date > b.date ? -1 : 0; });
    var ul = $('list'); ul.textContent = '';
    var n = 0, nHid = 0;
    list.forEach(function (s) {
      var isHid = hiddenLocal.has(s.id);
      if (isHid) nHid++;
      if (isHid && !showHidden) return;
      if (q && (s.title + ' ' + M.plain(s.text)).toLowerCase().indexOf(q) < 0) return;
      n++;
      var li = document.createElement('li'); li.className = 'item' + (isNew(s) ? ' hasnew' : '') + (isHid ? ' ishidden' : ''); li.tabIndex = 0;
      var t = document.createElement('div'); t.className = 't';
      var tt = document.createElement('span'); tt.className = 'tt'; tt.textContent = s.title; t.appendChild(tt);
      if (isNew(s)) { var b = document.createElement('span'); b.className = 'badge'; b.textContent = 'NEW'; t.appendChild(b); }
      var m = document.createElement('div'); m.className = 'm';
      var secs = Math.round(s.words / S.wpm * 60);
      m.innerHTML = '<span>' + fmtDate(s.date) + '</span><span>' + s.words + ' words</span><span>≈ ' + Math.floor(secs / 60) + ':' + String(secs % 60).padStart(2, '0') + '</span>' +
        (/\{(tense|excited|calm|funny|sad|serious|whisper|cue:[a-z-]+)/.test(s.text) ? '<span class="tagc">● colour &amp; cues</span>' : '');
      var hb = document.createElement('button'); hb.type = 'button'; hb.className = 'hidebtn';
      hb.textContent = isHid ? 'Unhide' : 'Hide';
      hb.addEventListener('click', function (e) { e.stopPropagation(); if (isHid) unhideScript(s.id); else hideScript(s.id, false); });
      m.appendChild(hb);
      li.appendChild(t); li.appendChild(m);
      li.addEventListener('click', function () { openScript(s.id); });
      ul.appendChild(li);
    });
    $('libEmpty').hidden = n > 0;
    $('libCount').textContent = n + ' of ' + DATA.scripts.length + ' scripts';
    $('libUpdated').textContent = DATA.generated ? '· synced ' + new Date(DATA.generated).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '';
    var sh = $('btnShowHidden');
    if (sh) {
      sh.hidden = nHid === 0;
      sh.textContent = showHidden ? 'Hide hidden (' + nHid + ')' : 'Show hidden (' + nHid + ')';
    }
  }

  /* ================= routing ================= */
  function show(view) {
    ['lib', 'rec'].forEach(function (v) { $(v).hidden = v !== view; });
  }
  function route() {
    var h = location.hash;
    var m = h.match(/^#\/s\/(.+)$/);
    if (m) { var s = DATA.scripts.filter(function (x) { return x.id === decodeURIComponent(m[1]); })[0]; if (s) { enterRecord(s); return; } }
    leaveRecord(); show('lib'); renderList();
  }
  function openScript(id) { location.hash = '#/s/' + encodeURIComponent(id); }

  /* ================= prompter ================= */
  var SC = { active: false, timer: 0, token: 0 };   // countdown before the scroll starts (see scrollCountdown)
  var P = { pos: 0, paused: true, last: 0, raf: 0, cueEls: [], cueY: [], flashed: -1, contentH: 0, programmatic: 0, userScrolling: false };
  var sc, content;

  function applyLook() {
    var root = document.documentElement.style;
    root.setProperty('--font', S.font + 'px');
    root.setProperty('--ph', S.height + '%');   // layoutLead() may extend it so the opening lines fit below the top space
    root.setProperty('--panel', (S.bg / 100).toString());
    $('prompt').className = 'prompt ' + (S.colors ? 'colors' : 'plain') + (S.mirror ? ' mirror' : '') + (S.dirs ? '' : ' nodirs') + ' cues-' + S.cues;
    $('sVal').textContent = S.wpm + ' wpm';
    applyFit();
    updateMeta();
    measure();
  }
  function updateMeta() {
    if (!current) return;
    var secs = Math.round(current.words / S.wpm * 60);
    $('rMeta').textContent = current.words + ' words · read time ≈ ' + Math.floor(secs / 60) + ':' + String(secs % 60).padStart(2, '0') + ' @ ' + S.wpm + ' wpm';
  }
  function renderScriptText() {
    M.render(content, current.text);
    ensureLead();
    P.pos = 0; sc.scrollTop = 0; P.flashed = -1;
    measure();
  }
  /* ----- top space before line 1 (blank lead-in) -----
     S.lead = where line 1 starts, in % of the screen height measured from the top of the screen.
     The spacer is the first child of #content, so it scrolls away with the text. */
  var leadEl = null;
  function ensureLead() {
    if (!content) return null;
    if (!leadEl) { leadEl = $('lead') || document.createElement('div'); leadEl.id = 'lead'; leadEl.className = 'lead'; leadEl.setAttribute('aria-hidden', 'true'); }
    if (content.firstChild !== leadEl) content.insertBefore(leadEl, content.firstChild);
    return leadEl;
  }
  /* top edge of the lowest controls (bottom bar, and the voice-only mic bar when shown) */
  function controlsTop(H) {
    var bottom = document.querySelector('.bottom');
    var limit = bottom ? bottom.getBoundingClientRect().top : H * 0.75;
    if ($('voicebar') && !$('voicebar').hidden) limit = Math.min(limit, $('voicebar').getBoundingClientRect().top);
    return limit - 12;
  }
  function screenH() { return window.innerHeight || document.documentElement.clientHeight || 800; }
  function layoutLead() {
    var el = ensureLead(); if (!el) return;
    var prompt = $('prompt');
    var H = screenH();
    var pct = leadSafe(S.lead);
    updateLeadPreview(pct);
    if (!prompt || $('rec').hidden) return;
    var pr = prompt.getBoundingClientRect();
    var panelTop = pr.top;                                // top of the text panel on screen (the panel itself doesn't scroll)
    var pad = parseFloat(getComputedStyle(content).paddingTop) || 0;
    var limit = controlsTop(H);
    P.limit = limit;
    // never push line 1 so low that fewer than ~2 lines stay visible above the controls
    var maxLineY = Math.max(panelTop + pad, limit - 2.2 * S.font * 1.32);
    var target = Math.min(H * pct / 100, maxLineY);
    el.style.height = Math.max(0, Math.round(target - panelTop - pad)) + 'px';
    prompt.classList.toggle('haslead', el.offsetHeight > 0);
    // with a top space, stretch the text panel down to just above the controls so the opening
    // lines (and the lines that follow) are fully visible below it; top space 0 = old layout
    var baseH = H * S.height / 100;
    // keep room under the panel for the big countdown number (none when the countdown is 0)
    var cd = countdownBoxSize();
    var minSlot = cd ? Math.round(Math.min(76, cd.h * 0.55)) + 12 : 0;   // smallest countdown number + gap
    // keep at least ~3 lines visible below line 1 ...
    var need = target + 6.5 * S.font * 1.32 - panelTop;
    var room = limit - minSlot - panelTop;
    var ph = el.offsetHeight > 0 ? Math.max(baseH, Math.min(need, room)) : baseH;
    ph = Math.min(ph, limit - panelTop);
    // ... and never push line 1 so low that fewer than ~2.5 lines fit above the panel bottom
    var maxT = panelTop + ph - 2.6 * S.font * 1.32;
    if (target > maxT) {
      target = Math.max(panelTop + pad, maxT);
      el.style.height = Math.max(0, Math.round(target - panelTop - pad)) + 'px';
    }
    document.documentElement.style.setProperty('--ph', (ph / H * 100).toFixed(2) + '%');
  }
  function updateLeadPreview(pct) {
    var m = $('leadPreviewMark'); if (m) m.style.top = pct + '%';
    var t = document.querySelector('.leadpreview span'); if (t) { t.style.top = pct + '%'; }
  }

  function measure() {
    layoutLead();
    if (!content || !current) return;
    P.cueEls = [].slice.call(content.querySelectorAll('.cue'));
    var top = content.getBoundingClientRect().top - sc.scrollTop;
    P.cueY = P.cueEls.map(function (e) { return e.getBoundingClientRect().top - content.getBoundingClientRect().top; });
    var pad = parseFloat(getComputedStyle(content).paddingTop) || 0;
    var padB = parseFloat(getComputedStyle(content).paddingBottom) || 0;
    var leadH = leadEl ? leadEl.offsetHeight : 0;
    P.contentH = Math.max(1, content.scrollHeight - pad - padB - leadH);   // spacer doesn't count as script
    P.maxScroll = Math.max(0, sc.scrollHeight - sc.clientHeight);
  }
  function pxPerSec() { return (P.contentH / Math.max(1, current.words)) * (S.wpm / 60); }

  function tick(ts) {
    P.raf = requestAnimationFrame(tick);
    var dt = P.last ? Math.min(0.1, (ts - P.last) / 1000) : 0; P.last = ts;
    if (!P.paused && !P.userScrolling) {
      P.pos += pxPerSec() * dt;
      if (P.pos >= P.maxScroll) { P.pos = P.maxScroll; if (!P.endHit) { P.endHit = true; toast('End of script'); setPaused(true); } }
      P.programmatic++; sc.scrollTop = P.pos;
      setTimeout(function () { P.programmatic--; }, 50);
    }
    checkCues();
  }
  function checkCues() {
    if (S.cues !== 'on' || !P.cueY.length) return;
    var line = sc.clientHeight * 0.30 + 4;                 // "reading line" a little below the top of the panel
    var y = sc.scrollTop + line, idx = -1;
    for (var i = 0; i < P.cueY.length; i++) { if (P.cueY[i] <= y) idx = i; else break; }
    if (idx < P.flashed) P.flashed = idx;                  // scrolled back
    if (idx > P.flashed) {
      // flash the most recent cue we passed (skip stale ones if a jump happened)
      if (!P.paused) flashCue(P.cueEls[idx]);
      P.flashed = idx;
    }
  }
  function flashCue(e) {
    if (!e) return;
    var id = e.getAttribute('data-cue'), d = M.CUES[id] || M.CUES.note;
    var f = $('flash'); f.hidden = true; void f.offsetWidth;
    f.innerHTML = ''; var b = document.createElement('b'); b.textContent = d[0]; f.appendChild(b); f.appendChild(document.createTextNode(d[1]));
    f.hidden = false;
    clearTimeout(flashCue._t); flashCue._t = setTimeout(function () { f.hidden = true; }, 1450);
  }
  function setPaused(p) {
    if (!p && SC.active) p = true;          // countdown running: the scroll stays still until it ends
    P.paused = p; P.last = 0; if (!p) P.endHit = false;
    $('pausedTag').hidden = !p;
    $('btnPlay').textContent = p ? '▶' : '⏸';
  }
  function startLoop() { if (!P.raf) { P.last = 0; P.raf = requestAnimationFrame(tick); } }
  function stopLoop() { cancelAnimationFrame(P.raf); P.raf = 0; }

  function bindPrompterTouch() {
    var down = null;
    sc.addEventListener('pointerdown', function (e) { down = { x: e.clientX, y: e.clientY, t: Date.now() }; });
    sc.addEventListener('pointerup', function (e) {
      if (down && Math.abs(e.clientX - down.x) < 10 && Math.abs(e.clientY - down.y) < 10 && Date.now() - down.t < 450) {
        setPaused(!P.paused);
      }
      down = null;
    });
    sc.addEventListener('scroll', function () {
      if (P.programmatic > 0) return;
      P.pos = sc.scrollTop;                                 // user dragged: continue from there
      P.userScrolling = true; clearTimeout(bindPrompterTouch._t);
      bindPrompterTouch._t = setTimeout(function () { P.userScrolling = false; }, 350);
    }, { passive: true });
    document.addEventListener('keydown', function (e) {
      if ($('rec').hidden) return;
      if (e.code === 'Space') { e.preventDefault(); setPaused(!P.paused); }
    });
  }

  /* ================= camera ================= */
  var C = { stream: null, rec: null, chunks: [], t0: 0, timer: 0, mime: '', ac: null, an: null, meterRaf: 0, peak: 0, recording: false, busy: false };
  var cam = null;

  function pickMime() {
    var mp4 = ['video/mp4;codecs=avc1.640028,mp4a.40.2', 'video/mp4;codecs=avc1.4d0028,mp4a.40.2', 'video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4;codecs=avc1', 'video/mp4'];
    var webm = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm;codecs=h264,opus', 'video/webm'];
    var order = S.fmt === 'mp4' ? mp4.concat(webm) : S.fmt === 'webm' ? webm.concat(mp4) : mp4.concat(webm);
    if (!window.MediaRecorder) return '';
    for (var i = 0; i < order.length; i++) { try { if (MediaRecorder.isTypeSupported(order[i])) return order[i]; } catch (e) {} }
    return '';
  }

  /* Do not request 1080x1920 or aspectRatio 9/16. On iOS that forces a center crop of
     the (typically 4:3 or 16:9) sensor, which looks like a digital zoom in both the
     preview AND the recorded file. Ask for a native high-res mode (1920x1080 ideal)
     and let the browser pick; iOS may rotate the track itself. */
  function videoConstraints(level) {
    var v = { frameRate: { ideal: 30 } };
    if (S.camId) v.deviceId = { exact: S.camId }; else v.facingMode = { ideal: S.facing };
    // Both dimensions "ideal 1920" (or 1280) ask for a high-res mode without preferring
    // 16:9 or 9:16, so the browser can keep the sensor's native aspect (no center crop).
    if (level === 0) { v.width = { ideal: 1920 }; v.height = { ideal: 1920 }; }
    else if (level === 1) { v.width = { ideal: 1280 }; v.height = { ideal: 1280 }; }
    // level 2+: device/facing only, no size
    return v;
  }
  function audioConstraints(exact) {
    var a = { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: { ideal: 1 }, sampleRate: { ideal: 48000 } };
    if (S.micId) a.deviceId = exact ? { exact: S.micId } : { ideal: S.micId };
    return a;
  }

  function startCamera() {
    if (S.prompterOnly) { stopCamera(); return Promise.resolve(); }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { showWarn('This browser can\'t open the camera (needs HTTPS and a modern browser). Use Prompter only mode.'); return Promise.resolve(); }
    stopCamera();
    var attempts = [[0, true], [1, true], [2, true], [0, false], [2, false]];
    var i = 0;
    function next() {
      var a = attempts[i++];
      if (!a) return Promise.reject(new Error('Could not start camera'));
      var c = { video: videoConstraints(a[0]), audio: audioConstraints(a[1]) };
      return navigator.mediaDevices.getUserMedia(c).catch(function (err) {
        if (err && (err.name === 'NotAllowedError' || err.name === 'SecurityError')) throw err;
        return next();
      });
    }
    MICUI.fellBack = false;
    return next().then(function (stream) {
      VOICE.noCamera = false;
      var at0 = stream.getAudioTracks()[0], as0 = {};
      try { as0 = (at0 && at0.getSettings && at0.getSettings()) || {}; } catch (e) {}
      if (S.micId && as0.deviceId && as0.deviceId !== S.micId && S.micId !== 'default') MICUI.fellBack = true;
      C.stream = stream; cam.srcObject = stream;
      var vt = stream.getVideoTracks()[0];
      var fm = vt && vt.getSettings && vt.getSettings().facingMode;
      cam.classList.toggle('front', fm ? fm === 'user' : S.facing === 'user');
      $('nocam').hidden = true; hideWarn();
      var p = cam.play(); if (p && p.catch) p.catch(function () {});
      setupMeter(stream); setupZoom(vt); applyFit(); updateInfo(); listDevices(); updateActiveMic();
      if (MICUI.fellBack) { MICUI.fellBack = false; toast('The selected mic was not available, so the default mic is being used. Tap ↻ Refresh mics and pick it again.', 4500); }
      if (vt) vt.addEventListener('ended', function () { showWarn('Camera stopped (another app may be using it).'); });
    }).catch(function (err) {
      var msg = err && err.name === 'NotAllowedError' ? 'Camera/mic permission was blocked. Allow it in the browser/site settings, or use Prompter only.' : 'Couldn\'t start the camera: ' + (err && err.message || err);
      if (!$('rec').hidden) { VOICE.noCamera = true; syncMode(); }
      showWarn(msg + ' The big button records voice only (WAV) meanwhile.', true);
    });
  }
  function stopCamera() {
    if (C.recording) return;
    if (C.stream) { C.stream.getTracks().forEach(function (t) { t.stop(); }); C.stream = null; }
    if (cam) cam.srcObject = null;
    stopMeter();
    updateActiveMic();
  }
  function showWarn(msg, offerPrompter) {
    var w = $('warn'); w.textContent = msg; w.hidden = false;
    if (offerPrompter) { var b = document.createElement('button'); b.textContent = 'Use prompter only'; b.onclick = function () { S.prompterOnly = true; saveS(); syncMode(); }; w.appendChild(document.createElement('br')); w.appendChild(b); }
  }
  function hideWarn() { $('warn').hidden = true; }

  function updateInfo(extra) {
    var el = $('info');
    if (voiceOnly()) { updateVoiceInfo(); return; }
    if (!C.stream) { el.textContent = 'camera off'; return; }
    var vt = C.stream.getVideoTracks()[0], at = C.stream.getAudioTracks()[0];
    var vs = vt ? vt.getSettings() : {}, as = at ? at.getSettings() : {};
    var mime = C.recording || C.mime ? (C.mime || '') : pickMime();
    var codec = mime ? mime.replace('video/', '').replace('codecs=', '').replace(/;/g, ' ') : 'no MediaRecorder';
    var zoomBit = (vs.zoom != null && isFinite(vs.zoom)) ? ' · ' + fmtZoom(vs.zoom) : '';
    el.textContent = (vs.width || '?') + '×' + (vs.height || '?') + ' @' + Math.round(vs.frameRate || 0) + 'fps' + zoomBit + ' · ' + codec +
      ' · mic ' + (at && at.label ? shortMicLabel(at.label) + ' ' : '') + (as.sampleRate ? Math.round(as.sampleRate / 1000) + 'kHz' : '?') +
      (as.echoCancellation === false && as.noiseSuppression === false && as.autoGainControl === false ? ' raw' : ' (processing on!)') + (extra ? ' · ' + extra : '');
  }

  function cameraLabel(label, i) {
    var l = (label || '').trim(), low = l.toLowerCase();
    if (!l) return 'Camera ' + i;
    var face = /front|user|facetime/.test(low) ? 'Front' : /back|rear|environment/.test(low) ? 'Back' : '';
    var lens = /ultra/.test(low) ? 'Ultra Wide' : /tele/.test(low) ? 'Telephoto' : /\bwide\b/.test(low) ? 'Wide' : /dual|triple|quad/.test(low) ? 'Wide' : '';
    if (face && lens) return face + ' · ' + lens;
    if (face) return face + (l && l.toLowerCase() !== face.toLowerCase() + ' camera' ? ' · ' + l : '');
    if (lens) return lens;
    return l;
  }
  function cameraSortKey(label) {
    var low = (label || '').toLowerCase();
    var face = /front|user|facetime/.test(low) ? 0 : /back|rear|environment/.test(low) ? 1 : 2;
    var lens = /ultra/.test(low) ? 0 : /tele/.test(low) ? 2 : 1;
    return face * 10 + lens;
  }
  function fillCamSelects(ds) {
    var cams = $('selCam'), lens = $('selLens'), mics = $('selMic');
    if (cams) cams.textContent = ''; if (lens) lens.textContent = ''; if (mics) mics.textContent = '';
    function opt(sel, v, t, cur) { if (!sel) return; var o = document.createElement('option'); o.value = v; o.textContent = t; if (v === cur) o.selected = true; sel.appendChild(o); }
    opt(cams, '', 'Auto (' + (S.facing === 'user' ? 'front' : 'back') + ')', S.camId);
    opt(lens, '', 'Auto (' + (S.facing === 'user' ? 'front' : 'back') + ')', S.camId);
    opt(mics, '', 'Default microphone', S.micId);
    var vids = ds.filter(function (d) { return d.kind === 'videoinput'; }).sort(function (a, b) { return cameraSortKey(a.label) - cameraSortKey(b.label); });
    var vi = 0, ai = 0;
    vids.forEach(function (d) {
      var name = cameraLabel(d.label, ++vi);
      opt(cams, d.deviceId, name, S.camId); opt(lens, d.deviceId, name, S.camId);
    });
    ds.forEach(function (d) { if (d.kind === 'audioinput') opt(mics, d.deviceId, d.label || ('Microphone ' + (++ai)), S.micId); });
  }
  function listDevices() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
    navigator.mediaDevices.enumerateDevices().then(function (ds) { fillCamSelects(ds); fillVoiceMicSelect(ds); updateActiveMic(); }).catch(function () {});
  }

  function fmtZoom(z) { return (Math.round(z * 10) / 10).toFixed(1).replace(/\.0$/, '') + '×'; }
  function capsOf(track) { try { return (track && track.getCapabilities && track.getCapabilities()) || {}; } catch (e) { return {}; } }
  function applyZoomValue(track, z) {
    return track.applyConstraints({ advanced: [{ zoom: z }] }).catch(function () { return track.applyConstraints({ zoom: z }); });
  }
  function setZoom(z, fromUser) {
    if (!C.stream) return;
    var vt = C.stream.getVideoTracks()[0], caps = capsOf(vt).zoom;
    if (!vt || !caps) return;
    var step = caps.step || 0.01;
    z = Math.max(caps.min, Math.min(caps.max, z));
    if (step) z = Math.round(z / step) * step;
    C.zoom = z;
    var inp = $('inZoom'), out = $('oZoom');
    if (inp) inp.value = z;
    if (out) out.textContent = fmtZoom(z);
    applyZoomValue(vt, z).then(function () { updateInfo(); }).catch(function () {});
  }
  function setupZoom(vt) {
    var wrap = $('zoomWrap');
    var caps = capsOf(vt).zoom, settings = {};
    try { settings = (vt && vt.getSettings && vt.getSettings()) || {}; } catch (e) {}
    if (!caps || caps.min === caps.max) {
      if (wrap) wrap.hidden = true; C.zoomCaps = null; return;
    }
    C.zoomCaps = caps;
    if (wrap) wrap.hidden = false;
    var inp = $('inZoom');
    if (inp) { inp.min = caps.min; inp.max = caps.max; inp.step = caps.step || 0.01; }
    var z = settings.zoom != null ? +settings.zoom : 1;
    z = Math.max(caps.min, Math.min(caps.max, z));
    C.zoom = z;
    if (inp) inp.value = z;
    if ($('oZoom')) $('oZoom').textContent = fmtZoom(z);
  }
  function applyFit() {
    if (!cam) return;
    var fit = S.fit === 'cover' ? 'cover' : 'contain';
    cam.classList.toggle('fill', fit === 'cover');
    var seg = $('segFit');
    if (seg) [].forEach.call(seg.children, function (b) { b.classList.toggle('on', b.getAttribute('data-v') === fit); });
  }
  function bindFraming() {
    var seg = $('segFit');
    if (seg) seg.addEventListener('click', function (e) {
      var v = e.target && e.target.getAttribute && e.target.getAttribute('data-v');
      if (!v) return;
      S.fit = v; saveS(); applyFit();
    });
    var lens = $('selLens');
    if (lens) lens.addEventListener('change', function () {
      if (C.recording) { lens.value = S.camId; return; }
      S.camId = lens.value;
      if (lens.value && lens.options[lens.selectedIndex]) {
        var t = lens.options[lens.selectedIndex].text.toLowerCase();
        if (/front/.test(t)) S.facing = 'user';
        else if (/back/.test(t)) S.facing = 'environment';
      }
      saveS(); startCamera();
    });
    var inp = $('inZoom');
    if (inp) inp.addEventListener('input', function () { setZoom(+inp.value, true); });
    // pinch-to-zoom on the record view (two fingers), including over the script
    var rec = $('rec'), startDist = 0, startZ = 1;
    function dist(a, b) { var dx = a.clientX - b.clientX, dy = a.clientY - b.clientY; return Math.sqrt(dx * dx + dy * dy); }
    rec.addEventListener('touchstart', function (e) {
      if (e.touches.length === 2 && C.zoomCaps) { startDist = dist(e.touches[0], e.touches[1]); startZ = C.zoom || 1; }
    }, { passive: true });
    rec.addEventListener('touchmove', function (e) {
      if (e.touches.length === 2 && C.zoomCaps && startDist) {
        e.preventDefault();
        setZoom(startZ * (dist(e.touches[0], e.touches[1]) / startDist), true);
      }
    }, { passive: false });
  }

  /* ----- audio level meter (reads the same track; never routed to speakers or recording) ----- */
  function setupMeter(stream) {
    stopMeter();
    if (!stream.getAudioTracks().length) return;
    try {
      var AC = window.AudioContext || window.webkitAudioContext;
      C.ac = new AC(); C.an = C.ac.createAnalyser(); C.an.fftSize = 1024; C.an.smoothingTimeConstant = 0.3;
      C.ac.createMediaStreamSource(new MediaStream(stream.getAudioTracks())).connect(C.an);
      if (C.ac.state === 'suspended') C.ac.resume();
      var buf = new Float32Array(C.an.fftSize);
      (function loop() {
        C.meterRaf = requestAnimationFrame(loop);
        C.an.getFloatTimeDomainData(buf);
        var s = 0, pk = 0; for (var i = 0; i < buf.length; i++) { var v = buf[i]; s += v * v; if (Math.abs(v) > pk) pk = Math.abs(v); }
        var db = 20 * Math.log10(Math.sqrt(s / buf.length) + 1e-6);          // -60..0 dB window
        var pct = Math.max(0, Math.min(100, (db + 60) / 60 * 100));
        $('meterBar').style.width = pct + '%';
        C.peak = Math.max(pct, C.peak - 0.8); $('meterPeak').style.left = Math.min(98, C.peak) + '%';
      })();
    } catch (e) {}
  }
  function stopMeter() {
    cancelAnimationFrame(C.meterRaf); C.meterRaf = 0;
    if (C.ac) { try { C.ac.close(); } catch (e) {} C.ac = null; }
    $('meterBar').style.width = '0%';
  }

  /* ================= voice-only recording (WAV) + silence guard =================
     Used when "Prompter only (no camera)" is on, or when no camera could be opened.
     Captures raw PCM (echo cancel / noise suppression / auto-gain OFF) through an
     AudioWorklet (ScriptProcessor fallback) and saves 16-bit mono WAV at the
     AudioContext's sample rate (48 kHz when the device allows).
     Silence guard: a pre-check before the countdown, and a 3-second check after the
     recording starts. "Silent" = every sample exactly 0, or peak below -70 dBFS. */
  var VOICE = {
    SILENCE_DB: -70,
    PRECHECK_MS: 2500,      // how long the pre-check listens for a real signal
    GUARD_MS: 3000,         // silence allowed after the recording starts
    ctx: null, stream: null, src: null, node: null, sink: null, workletReady: null, captureMode: '',
    chunks: [], samples: 0, recording: false, peak: 0, nonzero: 0, heardSound: false, silentRun: 0,
    recStart: 0, lastPcmAt: 0, guardTimer: 0, pre: null, phase: 'idle', countdownTimer: 0, countdownLeft: 0, guardExtra: 0,
    meterPeak: 0, noCamera: false, lastTrack: null, silentTake: null
  };
  var SILENCE_LIN = Math.pow(10, VOICE.SILENCE_DB / 20);
  var VOICE_WORKLET_SRC = [
    'class TPVoiceCapture extends AudioWorkletProcessor {',
    '  process(inputs) {',
    '    var inp = inputs[0];',
    '    if (inp && inp.length && inp[0] && inp[0].length) {',
    '      var n = inp[0].length, out = new Float32Array(n), chs = 0;',
    '      for (var c = 0; c < inp.length; c++) { var ch = inp[c]; if (!ch) continue; chs++; for (var i = 0; i < n; i++) out[i] += ch[i]; }',
    '      if (chs > 1) for (var j = 0; j < n; j++) out[j] /= chs;',
    '      this.port.postMessage(out, [out.buffer]);',
    '    } else {',
    '      this.port.postMessage(new Float32Array(128));',   // keep the watchdog honest: blocks still arrive
    '    }',
    '    return true;',
    '  }',
    '}',
    "registerProcessor('tp-voice-capture', TPVoiceCapture);"
  ].join('\n');

  function voiceOnly() { return !!S.prompterOnly || !!VOICE.noCamera; }
  function dbOf(lin) { return lin > 0 ? 20 * Math.log10(lin) : -Infinity; }
  function fmtDb(db) { return isFinite(db) ? (db <= -99 ? '-∞' : db.toFixed(1)) + ' dBFS' : '-∞ dBFS'; }

  /* Must be called synchronously inside the tap handler (Chrome autoplay policy:
     an AudioContext created/left without a user gesture stays suspended and a
     suspended graph never runs the capture processor). */
  function unlockVoiceCtx() {
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    if (!VOICE.ctx || VOICE.ctx.state === 'closed') {
      try { VOICE.ctx = new AC({ sampleRate: 48000, latencyHint: 'interactive' }); }
      catch (e) { VOICE.ctx = new AC(); }
      VOICE.workletReady = null;
    }
    if (VOICE.ctx.state !== 'running') { try { var p = VOICE.ctx.resume(); if (p && p.catch) p.catch(function () {}); } catch (e) {} }
    return VOICE.ctx;
  }

  function voiceAudioConstraints(exact) {
    var a = { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: { ideal: 1 }, sampleRate: { ideal: 48000 } };
    if (S.micId) a.deviceId = exact ? { exact: S.micId } : { ideal: S.micId };
    return a;
  }
  function openVoiceMic() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return Promise.reject(new Error('This browser cannot use the microphone (needs HTTPS).'));
    var tries = [true, false], i = 0;
    function next() {
      var exact = tries[i++];
      if (exact === undefined) {
        if (S.micId) {
          // The saved mic is gone or refuses to open (e.g. USB-C receiver unplugged): use the default mic instead of failing.
          var plain = { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: { ideal: 1 }, sampleRate: { ideal: 48000 } };
          MICUI.fellBack = true;
          return navigator.mediaDevices.getUserMedia({ audio: plain, video: false }).catch(function () {
            return navigator.mediaDevices.getUserMedia({ audio: true, video: false });
          });
        }
        return navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      }
      return navigator.mediaDevices.getUserMedia({ audio: voiceAudioConstraints(exact), video: false }).catch(function (err) {
        if (err && (err.name === 'NotAllowedError' || err.name === 'SecurityError')) throw err;
        return next();
      });
    }
    return next();
  }

  function voiceDisconnectGraph() {
    try { if (VOICE.src) VOICE.src.disconnect(); } catch (e) {}
    try { if (VOICE.node) { VOICE.node.disconnect(); if (VOICE.node.port) VOICE.node.port.onmessage = null; VOICE.node.onaudioprocess = null; } } catch (e) {}
    try { if (VOICE.sink) VOICE.sink.disconnect(); } catch (e) {}
    VOICE.src = null; VOICE.node = null; VOICE.sink = null;
  }
  function stopVoiceMic() { setTimeout(updateActiveMic, 0);
    voiceDisconnectGraph();
    if (VOICE.stream) { VOICE.stream.getTracks().forEach(function (t) { try { t.stop(); } catch (e) {} }); VOICE.stream = null; }
  }

  function mixScriptProcessorInput(ev) {
    var ib = ev.inputBuffer, n = ib.length, chs = ib.numberOfChannels, out = new Float32Array(n);
    for (var c = 0; c < chs; c++) { var ch = ib.getChannelData(c); for (var i = 0; i < n; i++) out[i] += ch[i]; }
    if (chs > 1) for (var j = 0; j < n; j++) out[j] /= chs;
    onVoicePcm(out);
  }

  function attachVoiceGraph(stream) {
    var ctx = unlockVoiceCtx();
    voiceDisconnectGraph();
    VOICE.src = ctx.createMediaStreamSource(new MediaStream(stream.getAudioTracks()));
    VOICE.sink = ctx.createGain(); VOICE.sink.gain.value = 0;   // keeps the graph pulled without playing the mic back
    VOICE.sink.connect(ctx.destination);
    var ready = Promise.resolve(false);
    if (ctx.audioWorklet && ctx.audioWorklet.addModule && window.AudioWorkletNode) {
      if (!VOICE.workletReady) {
        var url = URL.createObjectURL(new Blob([VOICE_WORKLET_SRC], { type: 'application/javascript' }));
        VOICE.workletReady = ctx.audioWorklet.addModule(url).then(function () { return true; }, function () {
          // some browsers refuse blob: worklets; try a data: URL
          var durl = 'data:application/javascript;charset=utf-8,' + encodeURIComponent(VOICE_WORKLET_SRC);
          return ctx.audioWorklet.addModule(durl).then(function () { return true; }, function () { return false; });
        });
      }
      ready = VOICE.workletReady;
    }
    return ready.then(function (ok) {
      if (ok) {
        try {
          VOICE.node = new AudioWorkletNode(ctx, 'tp-voice-capture', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
          VOICE.node.port.onmessage = function (ev) { onVoicePcm(ev.data); };
          VOICE.captureMode = 'AudioWorklet';
        } catch (e) { ok = false; }
      }
      if (!ok) {
        var sp = ctx.createScriptProcessor(4096, 1, 1);
        sp.onaudioprocess = mixScriptProcessorInput;
        VOICE.node = sp; VOICE.captureMode = 'ScriptProcessor';
      }
      VOICE.src.connect(VOICE.node);
      VOICE.node.connect(VOICE.sink);
      if (ctx.state !== 'running') { try { ctx.resume(); } catch (e) {} }
      return VOICE.captureMode;
    });
  }

  function floatToInt16(f) {
    var out = new Int16Array(f.length);
    for (var i = 0; i < f.length; i++) {
      var s = f[i];
      if (s > 1) s = 1; else if (s < -1) s = -1;
      out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
    }
    return out;
  }

  function onVoicePcm(buf) {
    if (!buf || !buf.length) return;
    var peak = 0, nz = 0;
    for (var i = 0; i < buf.length; i++) { var v = buf[i], a = v < 0 ? -v : v; if (a > peak) peak = a; if (v !== 0) nz++; }
    VOICE.lastPcmAt = performance.now();
    voiceMeter(peak);
    if (VOICE.pre) {
      VOICE.pre.samples += buf.length; VOICE.pre.blocks++;
      if (peak > VOICE.pre.peak) VOICE.pre.peak = peak;
      VOICE.pre.nonzero += nz;
    }
    if (!VOICE.recording) return;
    VOICE.chunks.push(floatToInt16(buf));
    VOICE.samples += buf.length;
    if (peak > VOICE.peak) VOICE.peak = peak;
    VOICE.nonzero += nz;
    if (peak >= SILENCE_LIN) { VOICE.heardSound = true; VOICE.silentRun = 0; }
    else VOICE.silentRun += buf.length;
  }

  function voiceMeter(peak) {
    VOICE.meterPeak = Math.max(peak, VOICE.meterPeak * 0.85);
    var db = dbOf(VOICE.meterPeak);
    var pct = Math.max(0, Math.min(100, (db + 80) / 80 * 100));
    var bar = $('meterBar'); if (bar) bar.style.width = pct.toFixed(1) + '%';
    var cb = $('micCheckBar'); if (cb) cb.style.width = pct.toFixed(1) + '%';
    var cd = $('micCheckDb'); if (cd) cd.textContent = fmtDb(dbOf(peak)) + ' now';
  }

  function voiceTrackInfo() {
    var t = VOICE.stream && VOICE.stream.getAudioTracks()[0];
    var s = {};
    try { s = (t && t.getSettings && t.getSettings()) || {}; } catch (e) {}
    return { track: t, label: (t && t.label) || '', muted: !!(t && t.muted), enabled: t ? t.enabled !== false : false, settings: s };
  }

  function updateVoiceInfo(extra) {
    if (!voiceOnly()) return;
    var el = $('info');
    var ti = voiceTrackInfo();
    var rate = VOICE.ctx ? Math.round(VOICE.ctx.sampleRate / 1000) + 'kHz' : '';
    var parts = ['🎙 voice only · WAV 16-bit' + (rate ? ' ' + rate + ' mono' : '')];
    if (ti.label) parts.push(ti.label);
    if (VOICE.stream) {
      var s = ti.settings;
      parts.push(s.echoCancellation === false && s.noiseSuppression === false && s.autoGainControl === false ? 'raw' : 'processing?');
      if (ti.muted) parts.push('MIC MUTED');
    }
    if (extra) parts.push(extra);
    el.textContent = parts.join(' · ');
  }

  function fillVoiceMicSelect(ds) {
    var sel = $('selVoiceMic'), wrap = $('voiceMicWrap');
    if (!sel) return;
    var ins = ds.filter(function (d) { return d.kind === 'audioinput'; });
    // Chrome lists virtual "Default - X" / "Communications - X" entries; they duplicate a real device
    var real = ins.filter(function (d) { return d.deviceId !== 'default' && d.deviceId !== 'communications' && !/^(default|communications)\b/i.test(d.label || ''); });
    sel.textContent = '';
    var o = document.createElement('option'); o.value = ''; o.textContent = 'Default microphone'; sel.appendChild(o);
    ins.forEach(function (d, i) { var op = document.createElement('option'); op.value = d.deviceId; op.textContent = d.label || ('Microphone ' + (i + 1)); if (d.deviceId === S.micId) op.selected = true; sel.appendChild(op); });
    var missing = !!(S.micId && ins.length && !ins.some(function (d) { return d.deviceId === S.micId; }));
    if (missing) {
      // Keep the choice visible (ids can change when a USB mic is replugged) instead of silently resetting to Default
      var mo = document.createElement('option'); mo.value = S.micId; mo.textContent = (S.micLabel ? S.micLabel + ' ' : 'Saved mic ') + '(not connected?)';
      sel.appendChild(mo);
    }
    sel.value = S.micId || '';
    if (wrap) wrap.hidden = !voiceOnly();
    void real;
  }
  /* ----- mic list refresh + "which mic is live" status -----
     Android Chrome labels audio inputs by type ("Default", "Wired headset", "USB audio"...),
     not by brand, so a USB-C DJI receiver rarely shows up as "DJI". Labels are also blank
     until mic permission is granted. So: re-scan on plug/unplug, offer a manual refresh
     (which asks for mic permission if labels are still hidden), and always show the label
     of the audio track Chrome actually opened. */
  var MICUI = { fellBack: false, busy: false };
  function shortMicLabel(l) { l = String(l || '').trim(); return l.length > 28 ? l.slice(0, 27) + '…' : l; }
  function isAndroid() { return /Android/i.test(navigator.userAgent || ''); }
  function liveAudioTrack() {
    var st = voiceOnly() ? VOICE.stream : C.stream;
    var t = st && st.getAudioTracks && st.getAudioTracks()[0];
    return t && t.readyState !== 'ended' ? t : null;
  }
  function updateActiveMic() {
    var t = liveAudioTrack(), txt = '', warn = false;
    if (t) {
      var s = {}; try { s = (t.getSettings && t.getSettings()) || {}; } catch (e) {}
      var bits = ['🎙 Live mic: ' + (t.label || '(unnamed)')];
      if (s.sampleRate) bits.push((Math.round(s.sampleRate / 100) / 10) + ' kHz');
      if (s.channelCount) bits.push(s.channelCount === 1 ? 'mono' : s.channelCount + ' ch');
      if (t.muted) { bits.push('MUTED'); warn = true; }
      txt = bits.join(' · ');
    } else if (voiceOnly() && !$('rec').hidden) {
      txt = 'Mic opens when you tap the red button — then this shows which mic is live.';
    }
    ['activeMic', 'activeMicSet'].forEach(function (id) {
      var el = $(id); if (!el) return;
      el.textContent = txt; el.hidden = !txt; el.classList.toggle('warn', warn);
    });
    var hint = $('micAndroidHint'); if (hint) hint.hidden = !isAndroid();
  }
  function micLabelsHidden(ds) {
    var ins = ds.filter(function (d) { return d.kind === 'audioinput'; });
    return !ins.length || ins.every(function (d) { return !d.label; });
  }
  function refreshMics(manual) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) { if (manual) toast('This browser cannot list microphones.'); return Promise.resolve(); }
    if (MICUI.busy) return Promise.resolve();
    MICUI.busy = true;
    ['btnMicRefresh', 'btnMicRefreshSet'].forEach(function (id) { var b = $(id); if (b) b.classList.add('busy'); });
    var asked = false;
    return navigator.mediaDevices.enumerateDevices().then(function (ds) {
      // Labels are blank until the mic has been allowed. A manual refresh is a user tap, so it may ask.
      var recording = C.recording || VOICE.recording || VOICE.phase === 'precheck' || VOICE.phase === 'countdown';
      if (!manual || !micLabelsHidden(ds) || recording || liveAudioTrack()) return ds;
      asked = true;
      return navigator.mediaDevices.getUserMedia({ audio: true, video: false }).then(function (tmp) {
        tmp.getTracks().forEach(function (t) { t.stop(); });
        return navigator.mediaDevices.enumerateDevices();
      }).catch(function () { return ds; });
    }).then(function (ds) {
      fillCamSelects(ds); fillVoiceMicSelect(ds); updateActiveMic();
      if (!manual) return;
      var ins = ds.filter(function (d) { return d.kind === 'audioinput'; });
      var names = ins.map(function (d) { return d.label; }).filter(Boolean);
      if (micLabelsHidden(ds)) toast(asked ? 'Mic names are still hidden — allow the microphone for this site, then refresh again.' : 'Mic names are hidden until the mic is allowed.', 4000);
      else toast('Found ' + ins.length + ' mic input' + (ins.length === 1 ? '' : 's') + ': ' + names.slice(0, 4).join(', '), 4000);
    }).catch(function () { if (manual) toast('Could not refresh the mic list.'); }).then(function () {
      MICUI.busy = false;
      ['btnMicRefresh', 'btnMicRefreshSet'].forEach(function (id) { var b = $(id); if (b) b.classList.remove('busy'); });
    });
  }
  function rememberMicLabel(sel) {
    var o = sel && sel.options[sel.selectedIndex];
    S.micLabel = S.micId && o ? o.textContent : '';
  }

  function listVoiceMics() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
    navigator.mediaDevices.enumerateDevices().then(fillVoiceMicSelect).catch(function () {});
  }

  /* ----- pre-check: open the mic and make sure real (non-zero) audio arrives ----- */
  function precheckMic() {
    VOICE.phase = 'precheck';
    C.busy = true; setRefreshBusy(false, true);
    var box = $('micCheck'); box.hidden = false;
    box.querySelector('.miccheck-title').textContent = 'Checking mic…';
    stopVoiceMic();
    unlockVoiceCtx();
    return openVoiceMic().then(function (stream) {
      VOICE.stream = stream;
      var t = stream.getAudioTracks()[0];
      if (t) {
        t.addEventListener('mute', function () { updateVoiceInfo(); });
        t.addEventListener('unmute', function () { updateVoiceInfo(); });
        t.addEventListener('ended', function () { if (VOICE.recording) voiceGuardTrip('The microphone disconnected.'); });
      }
      return attachVoiceGraph(stream);
    }).then(function () {
      listDevices(); listVoiceMics(); updateVoiceInfo(); updateActiveMic();
      if (MICUI.fellBack) { MICUI.fellBack = false; toast('The selected mic could not be opened, so the default mic is being used. Tap ↻ Refresh mics and pick it again.', 4500); }
      VOICE.pre = { samples: 0, blocks: 0, peak: 0, nonzero: 0, t0: performance.now() };
      return new Promise(function (resolve) {
        (function poll() {
          if (VOICE.phase !== 'precheck') { resolve(null); return; }   // cancelled
          var pre = VOICE.pre, el = performance.now() - pre.t0;
          var ctxRunning = VOICE.ctx && VOICE.ctx.state === 'running';
          if (!ctxRunning && VOICE.ctx) { try { VOICE.ctx.resume(); } catch (e) {} }
          var good = pre.nonzero > 0 && pre.peak >= SILENCE_LIN;
          if (good && el >= 400) { resolve({ ok: true }); return; }
          if (el >= VOICE.PRECHECK_MS) { resolve({ ok: false, reason: precheckReason(pre, ctxRunning) }); return; }
          setTimeout(poll, 100);
        })();
      });
    }).catch(function (err) {
      var name = err && err.name;
      var msg = name === 'NotAllowedError' ? 'Microphone permission was blocked. Allow the mic for this site, then try again.'
        : name === 'NotFoundError' ? 'No microphone found. Plug in the mic and try again.'
        : name === 'NotReadableError' ? 'The microphone could not be opened (another app may be using it).'
        : (err && err.message) || 'Could not open the microphone.';
      return { ok: false, reason: msg };
    }).then(function (res) {
      $('micCheck').hidden = true;
      if (VOICE.pre) VOICE.pre = null;
      return res;
    });
  }
  function precheckReason(pre, ctxRunning) {
    var ti = voiceTrackInfo();
    if (!pre.blocks) {
      if (!ctxRunning) return 'The browser paused the audio engine. Tap Try again.';
      return 'No audio is arriving from the microphone.';
    }
    if (ti.muted) return 'The microphone is muted by the phone (another app may be using it).';
    if (pre.nonzero === 0) return 'The microphone is sending pure digital silence (every sample is 0).';
    return 'The microphone signal is below ' + VOICE.SILENCE_DB + ' dBFS (peak ' + fmtDb(dbOf(pre.peak)) + ').';
  }

  function showSilenceWarn(detail, opts) {
    opts = opts || {};
    var w = $('silenceWarn');
    $('silenceMsg').textContent = 'No sound is reaching the mic: check the mic or close other apps using it';
    var d = $('silenceDetail');
    if (!d) { d = document.createElement('p'); d.id = 'silenceDetail'; d.className = 'silencedetail'; $('silenceMsg').parentNode.insertBefore(d, $('silenceMsg').nextSibling); }
    d.textContent = detail || '';
    $('btnSilenceRetry').hidden = !!opts.noRetry;
    w.hidden = false;
    try { if (navigator.vibrate) navigator.vibrate([200, 100, 200]); } catch (e) {}
  }
  function hideSilenceWarn() { $('silenceWarn').hidden = true; }

  /* ----- mic check passed: start recording now, then count down before the scroll starts ----- */
  function voiceCountdown() {
    startVoiceRecording();
    if (VOICE.recording) scrollCountdown();
  }

  function beginVoiceFlow() {
    hideSilenceWarn(); hideWarn();
    precheckMic().then(function (res) {
      if (!res) { C.busy = false; setRefreshBusy(false, false); return; }   // cancelled
      if (!res.ok) {
        C.busy = false; setRefreshBusy(false, false); VOICE.phase = 'idle';
        showSilenceWarn(res.reason);
        updateVoiceInfo('mic check failed');
        return;
      }
      voiceCountdown();
    });
  }

  function startVoiceRecording() {
    if (!VOICE.stream || !VOICE.ctx) { C.busy = false; VOICE.phase = 'idle'; showSilenceWarn('The microphone is not open.'); return; }
    if (VOICE.ctx.state !== 'running') { try { VOICE.ctx.resume(); } catch (e) {} }
    VOICE.chunks = []; VOICE.samples = 0; VOICE.peak = 0; VOICE.nonzero = 0; VOICE.heardSound = false; VOICE.silentRun = 0;
    VOICE.recStart = performance.now(); VOICE.lastPcmAt = performance.now();
    VOICE.recording = true; VOICE.phase = 'recording'; C.recording = true; C.busy = false;
    VOICE.guardExtra = countdownSecs() * 1000;
    $('btnRec').classList.add('on'); $('timer').classList.add('rec');
    C.timer = setInterval(function () { $('timer').textContent = fmtT(performance.now() - VOICE.recStart); voiceWatchdog(); }, 250);
    $('btnRecSettings').disabled = true;
    if ($('selVoiceMic')) $('selVoiceMic').disabled = true;
    setRefreshBusy(false, true);
    P.pos = Math.min(P.pos, P.maxScroll); setPaused(true);   // scroll waits for the countdown
    lockWake(); updateVoiceInfo('REC');
  }

  /* 3-second guard after the start: if nothing above -70 dBFS (or no blocks at all) for 3 s, stop. */
  function voiceWatchdog() {
    if (!VOICE.recording) return;
    if (VOICE.ctx && VOICE.ctx.state !== 'running') { try { VOICE.ctx.resume(); } catch (e) {} }
    var rate = VOICE.ctx ? VOICE.ctx.sampleRate : 48000;
    var sinceStart = performance.now() - VOICE.recStart;
    // the countdown before scrolling is time he may be waiting silently, so the 3 s guard starts after it
    if (!VOICE.heardSound && sinceStart >= VOICE.GUARD_MS + VOICE.guardExtra) {
      var ti = voiceTrackInfo();
      var why = VOICE.samples === 0 ? 'No audio arrived from the microphone in the first 3 seconds.'
        : VOICE.nonzero === 0 ? 'The first 3 seconds are pure digital silence (every sample is 0).'
        : 'The first 3 seconds are below ' + VOICE.SILENCE_DB + ' dBFS.';
      if (ti.muted) why += ' The mic is muted by the phone.';
      voiceGuardTrip(why);
      return;
    }
  }

  function voiceGuardTrip(detail) {
    if (!VOICE.recording) return;
    cancelScrollCountdown(true);
    var take = finishVoiceRecording(true);
    setPaused(true);
    showSilenceWarn(detail + (take ? ' This silent take was kept in 🎞 Saved takes, marked SILENT, in case you want to check it.' : ''));
  }

  function stopVoiceRecording() {
    cancelScrollCountdown(true);
    if (!VOICE.recording) return;
    finishVoiceRecording(false);
    setPaused(true);
  }

  function encodeWav16(chunks, rate) {
    var total = 0, i;
    for (i = 0; i < chunks.length; i++) total += chunks[i].length;
    var buf = new ArrayBuffer(44 + total * 2), v = new DataView(buf);
    function ws(off, s) { for (var k = 0; k < s.length; k++) v.setUint8(off + k, s.charCodeAt(k)); }
    ws(0, 'RIFF'); v.setUint32(4, 36 + total * 2, true); ws(8, 'WAVE'); ws(12, 'fmt ');
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    ws(36, 'data'); v.setUint32(40, total * 2, true);
    var pcm = new Int16Array(buf, 44, total), o = 0;
    for (i = 0; i < chunks.length; i++) { pcm.set(chunks[i], o); o += chunks[i].length; }
    return new Blob([buf], { type: 'audio/wav' });
  }

  /* ----- bandwidth hint: compare energy above ~8.5 kHz with 200 Hz-8 kHz on the loudest windows ----- */
  function fftRadix2(re, im) {
    var n = re.length, i, j = 0, k;
    for (i = 1; i < n; i++) {
      var bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) { var tr = re[i]; re[i] = re[j]; re[j] = tr; var ti = im[i]; im[i] = im[j]; im[j] = ti; }
    }
    for (var len = 2; len <= n; len <<= 1) {
      var ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
      for (i = 0; i < n; i += len) {
        var cr = 1, ci = 0;
        for (k = 0; k < len / 2; k++) {
          var a = i + k, b = a + len / 2;
          var vr = re[b] * cr - im[b] * ci, vi = re[b] * ci + im[b] * cr;
          re[b] = re[a] - vr; im[b] = im[a] - vi; re[a] += vr; im[a] += vi;
          var ncr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = ncr;
        }
      }
    }
  }
  function analyzeVoiceBandwidth(chunks, rate) {
    var res = { limited: false, silent: false, cutoffHz: 0, highRatio: 0, sampleRate: rate };
    if (rate < 32000) { res.limited = true; res.cutoffHz = rate / 2; return res; }
    var total = 0, i;
    for (i = 0; i < chunks.length; i++) total += chunks[i].length;
    var N = 4096;
    if (total < N) { res.tooShort = true; return res; }
    // pick up to 40 windows spread over the take, keep the loudest 12
    var cand = [], step = Math.max(N, Math.floor((total - N) / 40));
    // prefix offsets so locating a window is O(log chunks) (chunks are 128-sample worklet blocks)
    var offs = new Float64Array(chunks.length + 1);
    for (i = 0; i < chunks.length; i++) offs[i + 1] = offs[i] + chunks[i].length;
    function chunkOf(idx) {
      var lo = 0, hi = chunks.length - 1;
      while (lo < hi) { var mid = (lo + hi + 1) >> 1; if (offs[mid] <= idx) lo = mid; else hi = mid - 1; }
      return lo;
    }
    function sampleAt(idx0) {
      var c = chunkOf(idx0), idx = idx0 - offs[c];
      var out = new Float64Array(N), o = 0;
      while (o < N && c < chunks.length) { var ch = chunks[c]; while (idx < ch.length && o < N) out[o++] = ch[idx++] / 32768; c++; idx = 0; }
      return out;
    }
    for (var start = 0; start + N <= total; start += step) {
      var w = sampleAt(start), e = 0;
      for (i = 0; i < N; i++) e += w[i] * w[i];
      cand.push({ start: start, e: e, w: w });
    }
    cand.sort(function (a, b) { return b.e - a.e; });
    var use = cand.slice(0, 12).filter(function (x) { return x.e > N * SILENCE_LIN * SILENCE_LIN; });
    if (!use.length) { res.silent = true; return res; }
    var acc = new Float64Array(N / 2), re = new Float64Array(N), im = new Float64Array(N);
    use.forEach(function (x) {
      for (i = 0; i < N; i++) { re[i] = x.w[i] * 0.5 * (1 - Math.cos(2 * Math.PI * i / (N - 1))); im[i] = 0; }
      fftRadix2(re, im);
      for (i = 0; i < N / 2; i++) acc[i] += re[i] * re[i] + im[i] * im[i];
    });
    function band(lo, hi) { var s = 0; for (var k = 1; k < acc.length; k++) { var f = k * rate / N; if (f >= lo && f < hi) s += acc[k]; } return s; }
    var below = band(200, 8000), above = band(8500, Math.min(20000, rate / 2));
    res.highRatio = below > 0 ? above / below : 0;
    // spectral roll-off: highest bin within 50 dB of the loudest bin
    var mx = 0; for (i = 1; i < acc.length; i++) if (acc[i] > mx) mx = acc[i];
    var cut = 0; for (i = 1; i < acc.length; i++) if (acc[i] >= mx * 1e-5) cut = i * rate / N;
    res.cutoffHz = cut;
    res.limited = below > 0 && res.highRatio < 0.002 && cut <= 9000;
    return res;
  }

  function finishVoiceRecording(silentAborted) {
    clearInterval(C.timer); C.timer = 0;
    VOICE.recording = false; C.recording = false; VOICE.phase = 'idle';
    $('btnRec').classList.remove('on'); $('timer').classList.remove('rec');
    $('btnRecSettings').disabled = false;
    if ($('selVoiceMic')) $('selVoiceMic').disabled = false;
    setRefreshBusy(false, false);
    var rate = VOICE.ctx ? VOICE.ctx.sampleRate : 48000;
    var chunks = VOICE.chunks; VOICE.chunks = [];
    var durMs = performance.now() - VOICE.recStart;
    var blob = encodeWav16(chunks, rate);
    var bw = analyzeVoiceBandwidth(chunks, rate);
    var ti = voiceTrackInfo();
    var silent = silentAborted || VOICE.nonzero === 0 || VOICE.peak < SILENCE_LIN;
    var take = {
      id: 't' + Date.now(), ts: Date.now(), title: current ? current.title : 'Take', scriptId: current ? current.id : '',
      kind: 'voice', mime: 'audio/wav', type: 'audio/wav', size: blob.size, duration: VOICE.samples / rate * 1000 || durMs,
      sampleRate: rate, bits: 16, channels: 1, peakDb: dbOf(VOICE.peak), silent: silent, bandwidth: bw,
      mic: ti.label || '', capture: VOICE.captureMode, saved: false, blob: blob
    };
    lastTake = take;
    idbPut(take).then(function () { refreshTakeCount(); }).catch(function () { toast('Couldn\'t store the take locally — save it now!'); });
    $('timer').textContent = '0:00';
    if (!silentAborted) openReview(take);
    updateVoiceInfo();
    return take;
  }

  /* ================= recording ================= */
  var wake = null;
  function lockWake() {
    if (!('wakeLock' in navigator)) return;
    navigator.wakeLock.request('screen').then(function (l) { wake = l; l.addEventListener('release', function () { wake = null; }); }).catch(function () {});
  }
  function unlockWake() { if (wake) { try { wake.release(); } catch (e) {} wake = null; } }
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible' && !$('rec').hidden) lockWake(); });

  function fmtT(ms) { var s = Math.floor(ms / 1000); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); }

  function onRecordButton() {
    unlockVoiceCtx();                                   // inside the tap: Chrome autoplay policy
    if (voiceOnly()) { onVoiceRecordButton(); return; }
    if (C.busy) return;
    if (C.recording) { stopRecording(); return; }
    if (!C.stream) {
      startCamera().then(function () {
        if (C.stream) beginCountdown();
        else if (voiceOnly()) { toast('No camera — recording voice only'); beginVoiceFlow(); }   // camera failed -> voice-only
      });
      return;
    }
    beginCountdown();
  }
  function onVoiceRecordButton() {
    if (VOICE.phase === 'precheck' || VOICE.phase === 'countdown') { cancelVoicePending(); return; }
    if (VOICE.recording) { stopVoiceRecording(); return; }
    if (!$('silenceWarn').hidden) return;
    beginVoiceFlow();
  }
  function cancelVoicePending() {
    clearTimeout(VOICE.countdownTimer); VOICE.phase = 'idle'; VOICE.pre = null;
    $('count').hidden = true; $('micCheck').hidden = true;
    C.busy = false; setRefreshBusy(false, false);
    stopVoiceMic(); updateVoiceInfo('cancelled');
  }

  /* ================= countdown before the SCROLL starts (recording already running) =================
     Recording starts as soon as the big button is tapped (after the mic check in voice-only mode).
     The script stays still, with line 1 below the top space, while big numbers count down; when they
     reach 0 the scroll starts. The numbers are a plain DOM overlay on top of the preview and the file
     is recorded straight from the camera stream, so they are never in the recorded video. */
  function countdownSecs() { return countdownSafe(S.count); }
  function isLandscape() { return window.innerWidth > screenH(); }
  /* natural size of the big countdown number, smaller in landscape */
  function countdownBoxSize() {
    if (countdownSafe(S.count) <= 0) return null;
    var H = screenH(), k = isLandscape() ? 0.6 : 1;
    var num = Math.min(120 * k, H * 0.15);
    return { num: num, h: num + 20 };    // number + its border/padding
  }
  /* Start the countdown right under the text panel (never on the opening lines) and shrink it if the
     space down to the controls is small. If there is almost no space, it becomes see-through. */
  function placeCountdown(box) {
    var prompt = $('prompt'), cd = countdownBoxSize();
    if (!prompt || !cd) return;
    var H = screenH();
    var panelBottom = prompt.getBoundingClientRect().bottom;
    var limit = controlsTop(H);
    var top = panelBottom + 8;
    var gap = limit - top;
    var scale = Math.max(0.4, Math.min(1, (gap - 4) / cd.h));
    box.classList.toggle('seethru', gap < cd.h * 0.6);
    box.style.paddingTop = Math.max(0, Math.round(top)) + 'px';
    box.style.paddingBottom = '0px';
    box.style.setProperty('--cdn', Math.round(cd.num * scale) + 'px');
  }

  function scrollCountdown() {
    cancelScrollCountdown(false);
    var n = countdownSecs(), box = $('count'), token = ++SC.token;
    setPaused(true);
    if (n <= 0) { box.hidden = true; setPaused(false); return; }
    SC.active = true;
    box.classList.add('scrollhold');
    placeCountdown(box);
    function step() {
      if (token !== SC.token) return;
      if (n <= 0) {
        SC.active = false; box.hidden = true; box.classList.remove('scrollhold');
        if (C.recording || VOICE.recording) setPaused(false);
        return;
      }
      box.innerHTML = '';
      var num = document.createElement('b'); num.textContent = String(n);
      box.appendChild(num);
      box.hidden = false;
      n--;
      SC.timer = setTimeout(step, 1000);
    }
    step();
  }
  function cancelScrollCountdown(pause) {
    SC.token++; clearTimeout(SC.timer); SC.timer = 0;
    if (SC.active) { SC.active = false; if (pause) setPaused(true); }
    var box = $('count'); box.hidden = true; box.classList.remove('scrollhold');
  }

  function beginCountdown() {
    if (C.ac && C.ac.state === 'suspended') C.ac.resume();
    startRecording();
    if (C.recording) scrollCountdown();
  }
  function startRecording() {
    if (!C.stream || !window.MediaRecorder) { showWarn('Recording isn\'t supported in this browser. Use a recorder app and Prompter only.'); return; }
    var mime = pickMime(); C.mime = mime; C.chunks = [];
    var opts = { videoBitsPerSecond: S.br * 1e6, audioBitsPerSecond: 192000 };
    if (mime) opts.mimeType = mime;
    var r;
    try { r = new MediaRecorder(C.stream, opts); } catch (e) { try { r = new MediaRecorder(C.stream); } catch (e2) { showWarn('MediaRecorder failed: ' + e2.message); return; } }
    C.rec = r; C.mime = r.mimeType || mime || 'video/mp4';
    r.ondataavailable = function (e) { if (e.data && e.data.size) C.chunks.push(e.data); };
    r.onstop = onRecorderStop;
    r.onerror = function (e) { showWarn('Recording error: ' + ((e.error && e.error.message) || 'unknown')); };
    // iOS Safari writes one piece at stop; elsewhere ask for 1 s pieces so memory use stays flat
    if (isIOS) r.start(); else r.start(1000);
    C.t0 = performance.now(); C.recording = true;
    $('btnRec').classList.add('on'); $('timer').classList.add('rec');
    C.timer = setInterval(function () { $('timer').textContent = fmtT(performance.now() - C.t0); }, 250);
    $('btnFlip').disabled = true; $('btnRecSettings').disabled = true;
    setRefreshBusy(false, true);
    // recording starts now; the scroll starts after the countdown (scrollCountdown)
    P.pos = Math.min(P.pos, P.maxScroll); setPaused(true);
    lockWake(); updateInfo('REC');
  }
  function stopRecording() {
    cancelScrollCountdown(true);
    if (!C.rec || C.rec.state === 'inactive') return;
    try { C.rec.requestData(); } catch (e) {}
    C.rec.stop();
    setPaused(true);
  }
  /* ================= MP4 duration fix (Android Chrome fragmented MP4) =================
     Chrome on Android writes MP4 as fragments (moov + moof/mdat pairs) and leaves the
     header durations wrong: mvhd says 0 and tkhd/mdhd hold only the FIRST fragment
     (~3.4 s). Players that scan the fragments (desktop, ffprobe) show the full length,
     but the Android gallery / Google Drive read the header and show ~3 seconds.
     Fix: read only the small moov/moof boxes, add up every sample duration in the
     fragments (tfdt + trun), and write the real totals into mvhd / tkhd / mdhd
     (plus mehd if present). The media itself is not touched or re-encoded: the patched
     file is the original bytes with a new moov spliced in. */
  function mp4Read(blob, start, len) {
    return blob.slice(start, start + len).arrayBuffer().then(function (b) { return new DataView(b); });
  }
  function mp4Type(dv, o) { return String.fromCharCode(dv.getUint8(o), dv.getUint8(o + 1), dv.getUint8(o + 2), dv.getUint8(o + 3)); }
  /* list child boxes inside a DataView range */
  function mp4Children(dv, start, end) {
    var out = [], p = start;
    while (p + 8 <= end) {
      var sz = dv.getUint32(p), type = mp4Type(dv, p + 4), hdr = 8;
      if (sz === 1) { if (p + 16 > end) break; sz = dv.getUint32(p + 8) * 4294967296 + dv.getUint32(p + 12); hdr = 16; }
      else if (sz === 0) sz = end - p;
      if (sz < hdr || p + sz > end) break;
      out.push({ type: type, start: p, size: sz, body: p + hdr, end: p + sz });
      p += sz;
    }
    return out;
  }
  function mp4Find(list, type) { for (var i = 0; i < list.length; i++) if (list[i].type === type) return list[i]; return null; }
  /* walk top-level boxes by reading 16-byte headers only */
  function mp4TopLevel(blob) {
    var out = [], p = 0, size = blob.size;
    function step() {
      if (p + 8 > size) return Promise.resolve(out);
      return mp4Read(blob, p, 16).then(function (dv) {
        if (dv.byteLength < 8) return out;
        var sz = dv.getUint32(0), type = mp4Type(dv, 4), hdr = 8;
        if (sz === 1) { if (dv.byteLength < 16) return out; sz = dv.getUint32(8) * 4294967296 + dv.getUint32(12); hdr = 16; }
        else if (sz === 0) sz = size - p;
        if (sz < hdr || p + sz > size) return out;
        out.push({ type: type, start: p, size: sz, body: p + hdr, end: p + sz });
        p += sz;
        return step();
      });
    }
    return step();
  }
  function mp4U64(dv, o) { return dv.getUint32(o) * 4294967296 + dv.getUint32(o + 4); }

  /* Returns { blob, changed, seconds } . Never rejects: on anything unexpected the original blob comes back. */
  function fixMp4Durations(blob) {
    var same = { blob: blob, changed: false };
    if (!blob || !blob.size || blob.size < 16) return Promise.resolve(same);
    var top;
    return mp4Read(blob, 0, 12).then(function (dv) {
      if (dv.byteLength < 12 || mp4Type(dv, 4) !== 'ftyp') return same;
      return mp4TopLevel(blob).then(function (t) {
        top = t;
        var moov = mp4Find(top, 'moov');
        var frags = top.filter(function (b) { return b.type === 'moof'; });
        if (!moov || !frags.length || moov.size > 8 * 1048576) return same;   // not fragmented: leave as is
        return mp4Read(blob, moov.start, moov.size).then(function (mv) {
          var kids = mp4Children(mv, moov.body - moov.start, mv.byteLength);
          var mvhd = mp4Find(kids, 'mvhd');
          if (!mvhd) return same;
          var movieTs = mv.getUint8(mvhd.body) === 1 ? mv.getUint32(mvhd.body + 20) : mv.getUint32(mvhd.body + 12);
          if (!movieTs) return same;
          var tracks = {}, trex = {};
          kids.forEach(function (k) {
            if (k.type === 'trak') {
              var tk = mp4Children(mv, k.body, k.end), tkhd = mp4Find(tk, 'tkhd'), mdia = mp4Find(tk, 'mdia');
              if (!tkhd || !mdia) return;
              var mdhd = mp4Find(mp4Children(mv, mdia.body, mdia.end), 'mdhd');
              if (!mdhd) return;
              var id = mv.getUint8(tkhd.body) === 1 ? mv.getUint32(tkhd.body + 20) : mv.getUint32(tkhd.body + 12);
              var ts = mv.getUint8(mdhd.body) === 1 ? mv.getUint32(mdhd.body + 20) : mv.getUint32(mdhd.body + 12);
              tracks[id] = { ts: ts, end: 0, tkhd: tkhd, mdhd: mdhd };
            } else if (k.type === 'mvex') {
              mp4Children(mv, k.body, k.end).forEach(function (x) {
                if (x.type === 'trex') trex[mv.getUint32(x.body + 4)] = mv.getUint32(x.body + 12);
              });
            }
          });
          // read each moof
          var chain = Promise.resolve();
          frags.forEach(function (fr) {
            chain = chain.then(function () {
              return mp4Read(blob, fr.start, fr.size).then(function (mf) {
                mp4Children(mf, fr.body - fr.start, mf.byteLength).forEach(function (traf) {
                  if (traf.type !== 'traf') return;
                  var id = null, base = null, ddur = null, total = 0;
                  mp4Children(mf, traf.body, traf.end).forEach(function (x) {
                    var o = x.body;
                    if (x.type === 'tfhd') {
                      var fl = mf.getUint32(o) & 0xffffff; id = mf.getUint32(o + 4); o += 8;
                      if (fl & 1) o += 8;
                      if (fl & 2) o += 4;
                      if (fl & 8) ddur = mf.getUint32(o);
                    } else if (x.type === 'tfdt') {
                      base = mf.getUint8(o) === 1 ? mp4U64(mf, o + 4) : mf.getUint32(o + 4);
                    } else if (x.type === 'trun') {
                      var f2 = mf.getUint32(o) & 0xffffff, cnt = mf.getUint32(o + 4); o += 8;
                      if (f2 & 1) o += 4;
                      if (f2 & 4) o += 4;
                      for (var i = 0; i < cnt; i++) {
                        if (f2 & 0x100) { total += mf.getUint32(o); o += 4; }
                        else total += (ddur != null ? ddur : (trex[id] || 0));
                        if (f2 & 0x200) o += 4;
                        if (f2 & 0x400) o += 4;
                        if (f2 & 0x800) o += 4;
                      }
                    }
                  });
                  var tr = tracks[id];
                  if (!tr) return;
                  var st = base != null ? base : tr.end;
                  tr.end = Math.max(tr.end, st + total);
                });
              });
            });
          });
          return chain.then(function () {
            var movieDur = 0, ids = Object.keys(tracks);
            ids.forEach(function (id) {
              var tr = tracks[id];
              if (!tr.ts || !tr.end) return;
              tr.movieDur = Math.round(tr.end / tr.ts * movieTs);
              movieDur = Math.max(movieDur, tr.movieDur);
            });
            if (!movieDur) return same;
            var out = new Uint8Array(mv.byteLength); out.set(new Uint8Array(mv.buffer, mv.byteOffset, mv.byteLength));
            var w = new DataView(out.buffer), changed = false;
            function putDur(box, off, val) {
              var v1 = w.getUint8(box.body) === 1;
              if (v1) { if (mp4U64(w, box.body + off) !== val) { w.setUint32(box.body + off, Math.floor(val / 4294967296)); w.setUint32(box.body + off + 4, val >>> 0); changed = true; } }
              else { if (val > 0xffffffff) return; if (w.getUint32(box.body + off) !== val) { w.setUint32(box.body + off, val); changed = true; } }
            }
            // mvhd: v0 duration at +16, v1 at +24 (after ver/flags)
            putDur(mvhd, mvhd && w.getUint8(mvhd.body) === 1 ? 24 : 16, movieDur);
            ids.forEach(function (id) {
              var tr = tracks[id];
              if (!tr.movieDur) return;
              putDur(tr.tkhd, w.getUint8(tr.tkhd.body) === 1 ? 28 : 20, tr.movieDur);
              putDur(tr.mdhd, w.getUint8(tr.mdhd.body) === 1 ? 24 : 16, tr.end);
            });
            var mvex = mp4Find(kids, 'mvex'), mehd = mvex && mp4Find(mp4Children(mv, mvex.body, mvex.end), 'mehd');
            if (mehd) {
              if (w.getUint8(mehd.body) === 1) { w.setUint32(mehd.body + 4, Math.floor(movieDur / 4294967296)); w.setUint32(mehd.body + 8, movieDur >>> 0); }
              else if (movieDur <= 0xffffffff) w.setUint32(mehd.body + 4, movieDur);
              changed = true;
            }
            if (!changed) return { blob: blob, changed: false, seconds: movieDur / movieTs };
            var parts = [], pos = 0;
            top.forEach(function (b) {
              if (b.start > pos) parts.push(blob.slice(pos, b.start));
              parts.push(b === moov ? new Blob([out]) : blob.slice(b.start, b.end));
              pos = b.end;
            });
            if (pos < blob.size) parts.push(blob.slice(pos));
            return { blob: new Blob(parts, { type: blob.type || 'video/mp4' }), changed: true, seconds: movieDur / movieTs };
          });
        });
      });
    }).catch(function () { return same; });
  }
  /* Patch a video take in place (also repairs older takes still in Saved takes). */
  function fixTakeDuration(t) {
    if (!t || t.kind === 'voice' || !t.blob || t.durFixed) return Promise.resolve(t);
    if (!/mp4/i.test(t.type || t.mime || '')) return Promise.resolve(t);
    return fixMp4Durations(t.blob).then(function (res) {
      t.durFixed = true;
      if (res.changed) { t.blob = res.blob; t.size = res.blob.size; t.durPatched = true; idbPut(t).catch(function () {}); }
      return t;
    }).catch(function () { return t; });
  }

  var lastTake = null;
  function onRecorderStop() {
    clearInterval(C.timer); C.recording = false;
    $('btnRec').classList.remove('on'); $('timer').classList.remove('rec');
    $('btnFlip').disabled = false; $('btnRecSettings').disabled = false;
    setRefreshBusy(false, false);
    var dur = performance.now() - C.t0;
    var type = (C.mime || 'video/mp4').split(';')[0];
    var blob = new Blob(C.chunks, { type: type });
    C.chunks = [];
    var vt = C.stream && C.stream.getVideoTracks()[0], vs = vt ? vt.getSettings() : {};
    var take = {
      id: 't' + Date.now(), ts: Date.now(), title: current ? current.title : 'Take', scriptId: current ? current.id : '',
      mime: C.mime, type: type, size: blob.size, duration: dur, w: vs.width, h: vs.height, fps: Math.round(vs.frameRate || 0),
      saved: false, blob: blob
    };
    lastTake = take;
    // Save the raw take first so nothing is lost, then fix the MP4 header duration
    // (Android Chrome leaves ~3 s in the header of its fragmented MP4 files).
    var stored = idbPut(take).catch(function () { toast('Couldn\'t store the take locally — save it now!'); });
    stored.then(function () { return fixTakeDuration(take); }).then(function () { refreshTakeCount(); openReview(take); }, function () { openReview(take); });
    $('timer').textContent = '0:00';
    updateInfo();
  }

  /* ================= review / save ================= */
  function ext(type) { return /mp4/.test(type) ? 'mp4' : /webm/.test(type) ? 'webm' : 'mov'; }
  function fileName(t) {
    var d = new Date(t.ts), p = function (n) { return String(n).padStart(2, '0'); };
    if (t.kind === 'voice') {
      // '<script title> - voice - <date time>.wav'
      var vt = (t.title || 'take').replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'take';
      return vt + ' - voice - ' + d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + '-' + p(d.getMinutes()) + '.wav';
    }
    var base = (t.title || 'take').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'take';
    return base + '-' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) + '.' + ext(t.type);
  }
  var reviewURL = null, reviewTake = null;
  function openReview(t) {
    reviewTake = t;
    if (reviewURL) URL.revokeObjectURL(reviewURL);
    reviewURL = URL.createObjectURL(t.blob);
    var v = $('revVideo'), au = $('revAudio'), stats = $('revStats');
    if (t.kind === 'voice') {
      v.hidden = true; try { v.pause(); } catch (e) {} v.removeAttribute('src');
      au.hidden = false; au.src = reviewURL; au.load();
      showVoiceStats(t, stats);
      $('revInfo').textContent = 'WAV · ' + Math.round((t.sampleRate || 0) / 1000 * 10) / 10 + ' kHz · 16-bit mono · ' + (t.size / 1048576).toFixed(1) + ' MB' + (t.mic ? ' · ' + t.mic : '') + (t.saved ? ' · saved ✓' : '');
      $('revNote').textContent = 'Tap Save / Share and pick Google Drive (or Files) to put the WAV in your Voice Studio folder. Download file saves it to Downloads. It stays in 🎞 Saved takes until you delete it.';
      $('review').hidden = false;
      unlockWake();
      return;
    }
    v.hidden = false; au.hidden = true; au.removeAttribute('src'); stats.hidden = true;
    v.src = reviewURL; v.load();
    $('revInfo').textContent = (t.w || '?') + '×' + (t.h || '?') + ' @' + t.fps + 'fps · ' + t.mime + ' · ' + (t.size / 1048576).toFixed(1) + ' MB · ' + fmtT(t.duration) + (t.saved ? ' · saved ✓' : '');
    $('revNote').textContent = isIOS ? 'On iPhone choose “Save Video” in the share sheet to put it in Photos.' : 'Share or download the file; it stays here until you delete it.';
    $('review').hidden = false;
    unlockWake();
  }
  function showVoiceStats(t, el) {
    var bw = t.bandwidth || {};
    var lines = [];
    lines.push('<div><b>Length:</b> ' + fmtT(t.duration) + '</div>');
    lines.push('<div><b>Peak level:</b> ' + fmtDb(t.peakDb == null ? -Infinity : t.peakDb) + '</div>');
    var cls = '';
    if (t.silent) {
      cls = 'bad';
      lines.push('<div><b>⚠️ SILENT TAKE.</b> No sound was captured. Do not upload this for training — check the mic and record again.</div>');
    } else if (bw.tooShort) {
      lines.push('<div><b>Bandwidth:</b> too short to judge.</div>');
    } else if (bw.limited) {
      cls = 'warn';
      lines.push('<div><b>⚠️ Bandwidth: looks band-limited.</b> Very little energy above 8 kHz (sound fades out around ' + (Math.round((bw.cutoffHz || 0) / 100) / 10) + ' kHz). Check the mic / recording path before doing more sections.</div>');
    } else {
      lines.push('<div><b>Bandwidth:</b> full range ✓ (energy above 8 kHz present, content up to about ' + (Math.round((bw.cutoffHz || 0) / 100) / 10) + ' kHz).</div>');
    }
    el.className = 'revstats' + (cls ? ' ' + cls : '');
    el.innerHTML = lines.join('');
    el.hidden = false;
  }
  function closeReview() { $('review').hidden = true; $('revVideo').pause(); if ($('revAudio')) { try { $('revAudio').pause(); } catch (e) {} } if (!$('rec').hidden) lockWake(); }
  function downloadTake(t) {
    var a = document.createElement('a'); a.href = URL.createObjectURL(t.blob); a.download = fileName(t); document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
    markSaved(t);
  }
  function shareTake(t) {
    var file = new File([t.blob], fileName(t), { type: t.type });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      return navigator.share({ files: [file], title: t.title }).then(function () { markSaved(t); toast('Shared / saved ✓'); }).catch(function (e) {
        if (e && e.name === 'AbortError') return;       // user closed the sheet; take stays
        downloadTake(t); toast('Share failed — downloaded instead');
      });
    }
    downloadTake(t); toast('Downloaded ✓'); return Promise.resolve();
  }
  function markSaved(t) { t.saved = true; idbPut(t).then(refreshTakeCount); if (reviewTake === t) $('revInfo').textContent += ' · saved ✓'; }

  /* ================= IndexedDB takes ================= */
  var dbp = null;
  function db() {
    if (dbp) return dbp;
    dbp = new Promise(function (res, rej) {
      var r = indexedDB.open('teleprompter', 1);
      r.onupgradeneeded = function () { r.result.createObjectStore('takes', { keyPath: 'id' }); };
      r.onsuccess = function () { res(r.result); }; r.onerror = function () { rej(r.error); };
    });
    return dbp;
  }
  function tx(mode, fn) { return db().then(function (d) { return new Promise(function (res, rej) { var t = d.transaction('takes', mode); var out = fn(t.objectStore('takes')); t.oncomplete = function () { res(out && out.result); }; t.onerror = function () { rej(t.error); }; t.onabort = function () { rej(t.error); }; }); }); }
  function idbPut(t) { return tx('readwrite', function (s) { return s.put(t); }); }
  function idbDel(id) { return tx('readwrite', function (s) { return s.delete(id); }); }
  function idbAll() { return tx('readonly', function (s) { return s.getAll(); }).then(function (a) { return (a || []).sort(function (x, y) { return y.ts - x.ts; }); }); }
  function refreshTakeCount() {
    idbAll().then(function (a) {
      var n = a.filter(function (t) { return !t.saved; }).length;
      $('takeCount').hidden = n === 0; $('btnTakes').title = n + ' unsaved takes';
    }).catch(function () {});
  }
  function openTakes() {
    idbAll().then(function (all) {
      var ul = $('takeList'); ul.textContent = '';
      if (!all.length) { var li = document.createElement('li'); li.className = 'empty'; li.textContent = 'No takes yet.'; ul.appendChild(li); }
      all.forEach(function (t) {
        var li = document.createElement('li'); li.className = 'take';
        li.innerHTML = '<div><b></b> <span class="sv"></span></div><div class="tm"></div><div class="tb"></div>';
        li.querySelector('b').textContent = t.title;
        li.querySelector('.sv').textContent = (t.saved ? 'SAVED' : 'NOT SAVED YET') + (t.silent ? ' · ⚠️ SILENT' : (t.bandwidth && t.bandwidth.limited ? ' · ⚠️ band-limited?' : ''));
        li.querySelector('.tm').textContent = t.kind === 'voice'
          ? new Date(t.ts).toLocaleString() + ' · ' + fmtT(t.duration) + ' · ' + (t.size / 1048576).toFixed(1) + ' MB · 🎙 voice WAV ' + Math.round((t.sampleRate || 0) / 1000) + ' kHz · peak ' + fmtDb(t.peakDb == null ? -Infinity : t.peakDb)
          : new Date(t.ts).toLocaleString() + ' · ' + fmtT(t.duration) + ' · ' + (t.size / 1048576).toFixed(1) + ' MB · ' + (t.w || '?') + '×' + (t.h || '?') + ' ' + t.type.replace('video/', '');
        var tb = li.querySelector('.tb');
        function btn(txt, fn) { var b = document.createElement('button'); b.textContent = txt; b.onclick = fn; tb.appendChild(b); }
        btn('▶ Review', function () { $('takes').hidden = true; fixTakeDuration(t).then(function () { openReview(t); }); });
        btn('Save / Share', function () { shareTake(t); });   // already duration-fixed when the list opened
        btn('Delete', function () { if (confirm('Delete this take from the phone?' + (t.saved ? '' : '\n\nIt has NOT been saved yet.'))) idbDel(t.id).then(function () { openTakes(); refreshTakeCount(); }); });
        ul.appendChild(li);
      });
      $('takes').hidden = false;
      // Repair header durations of older video takes in the background (no re-recording needed).
      all.reduce(function (p, t) { return p.then(function () { return fixTakeDuration(t); }); }, Promise.resolve()).catch(function () {});
    });
  }

  /* ================= record view lifecycle ================= */
  function enterRecord(s) {
    current = s; opened.add(s.id); save('tp.opened', Array.from(opened));
    show('rec');
    $('rTitle').textContent = s.title;
    syncMode(true);
    renderScriptText(); applyLook(); setPaused(true); startLoop(); lockWake();
    $('timer').textContent = '0:00';
    // fonts/layout settle after a frame
    setTimeout(measure, 120);
  }
  function leaveRecord() {
    cancelScrollCountdown(true);
    if (VOICE.recording) stopVoiceRecording();
    else if (C.recording) { stopRecording(); }
    if (VOICE.phase === 'precheck' || VOICE.phase === 'countdown') cancelVoicePending();
    stopVoiceMic(); hideSilenceWarn();
    stopLoop(); stopCamera(); unlockWake();
  }
  function syncMode(initial) {
    var vo = voiceOnly();
    $('nocam').hidden = !vo;
    $('nocam').textContent = '';   // the voice bar carries the hint; avoids text peeking out behind the controls
    cam.hidden = vo;
    $('timer').hidden = false; $('meter').hidden = false; $('btnFlip').hidden = vo;
    if ($('framebar')) $('framebar').hidden = vo;
    if ($('voicebar')) $('voicebar').hidden = !vo;
    $('btnRec').classList.remove('nocamplay');
    $('btnRec').classList.toggle('voicemode', vo);
    $('btnRec').setAttribute('aria-label', vo ? 'Record voice only' : 'Record');
    $('inPrompterOnly').checked = S.prompterOnly;
    if (vo) {
      if (S.prompterOnly) { VOICE.noCamera = false; stopCamera(); }
      updateVoiceInfo(); listVoiceMics(); hideWarn(); updateActiveMic();
    } else {
      if (VOICE.recording) stopVoiceRecording();
      if (VOICE.phase === 'precheck' || VOICE.phase === 'countdown') cancelVoicePending();
      stopVoiceMic();
      if (!$('rec').hidden) startCamera();
    }
  }

  /* ================= settings UI ================= */
  function bindSettings() {
    function range(id, out, key, fmt, apply) {
      var i = $(id); i.value = S[key]; $(out).textContent = fmt(S[key]);
      i.addEventListener('input', function () { S[key] = +i.value; $(out).textContent = fmt(S[key]); saveS(); applyLook(); if (apply) apply(); });
    }
    range('inWpm', 'oWpm', 'wpm', function (v) { return v + ' wpm'; });
    range('inFont', 'oFont', 'font', function (v) { return v + ' px'; });
    range('inHeight', 'oHeight', 'height', function (v) { return v + '%'; });
    range('inBg', 'oBg', 'bg', function (v) { return v + '%'; });
    range('inBr', 'oBr', 'br', function (v) { return v + ' Mbps'; });
    function chk(id, key, apply) { var i = $(id); i.checked = !!S[key]; i.addEventListener('change', function () { S[key] = i.checked; saveS(); applyLook(); if (apply) apply(); }); }
    chk('inMirror', 'mirror'); chk('inColors', 'colors'); chk('inDirs', 'dirs');
    chk('inPrompterOnly', 'prompterOnly', function () { syncMode(); });
    var seg = $('segCues');
    function segSync() { [].forEach.call(seg.children, function (b) { b.classList.toggle('on', b.getAttribute('data-v') === S.cues); }); }
    seg.addEventListener('click', function (e) { var v = e.target.getAttribute && e.target.getAttribute('data-v'); if (v) { S.cues = v; saveS(); segSync(); applyLook(); } });
    segSync();
    $('selFmt').value = S.fmt;
    $('selFmt').onchange = function () { S.fmt = this.value; saveS(); };
    range('inCount', 'oCount', 'count', function (v) { return v > 0 ? v + ' s' : 'none'; });
    range('inLead', 'oLead', 'lead', function (v) { return v + '% of screen'; });
    $('selCam').onchange = function () { S.camId = this.value; saveS(); if ($('selLens')) $('selLens').value = this.value; };
    $('selMic').onchange = function () { S.micId = this.value; rememberMicLabel(this); saveS(); listVoiceMics(); };
    ['btnMicRefresh', 'btnMicRefreshSet'].forEach(function (id) { var b = $(id); if (b) b.onclick = function () { refreshMics(true); }; });
    if ($('selVoiceMic')) $('selVoiceMic').onchange = function () {
      S.micId = this.value; rememberMicLabel(this); saveS();
      if ($('selMic')) $('selMic').value = S.micId;
      if (VOICE.recording) { toast('Mic change applies to the next take'); return; }
      stopVoiceMic(); updateVoiceInfo('mic changed');
    };
    $('btnSilenceRetry').onclick = function () { hideSilenceWarn(); if (voiceOnly() && !$('rec').hidden) beginVoiceFlow(); };
    $('btnSilenceClose').onclick = function () { hideSilenceWarn(); stopVoiceMic(); };
    $('btnApplyCam').onclick = function () { $('settings').hidden = true; if (!$('rec').hidden) startCamera(); };
    [].forEach.call(document.querySelectorAll('.closeSheet'), function (b) { b.onclick = function () { b.closest('.sheet').hidden = true; }; });
    [].forEach.call(document.querySelectorAll('.sheet'), function (s) { s.addEventListener('click', function (e) { if (e.target === s) s.hidden = true; }); });
  }

  function buildLegend() {
    var b = $('legendBody'); b.textContent = '';
    function h(t) { var d = document.createElement('div'); d.className = 'lgh'; d.textContent = t; b.appendChild(d); }
    function line(html, small) { var d = document.createElement('div'); d.className = 'lg colors'; d.innerHTML = html + (small ? ' <small>' + small + '</small>' : ''); b.appendChild(d); }
    h('Emotion colours');
    line('<span class="p e-tense">Tense</span>', 'red · {tense}…{/}');
    line('<span class="p e-excited">Excited</span>', 'orange · {excited}');
    line('<span class="p e-funny">Funny</span>', 'yellow · {funny}');
    line('<span class="p e-calm">Calm</span>', 'light blue · {calm}');
    line('<span class="p e-sad">Sad</span>', 'violet · {sad}');
    line('<span class="p e-serious">Serious</span>', 'white bold · {serious}');
    line('<span class="p e-whisper">Whisper</span>', 'gray italic · {whisper}');
    h('Inflection');
    line('<span class="p st">stress</span>', '*word*');
    line('rise<span class="ar up">↑</span> &nbsp; drop<span class="ar dn">↓</span>', 'land it / lift the question');
    line('short<span class="pz"></span>pause <span class="pz beat"></span> long beat', '  /   and   //');
    h('Performance cues (green chips)');
    var d = document.createElement('div'); d.className = 'lgcues colors cues-on';
    Object.keys(M.CUES).filter(function (k) { return k !== 'note'; }).forEach(function (k) {
      var s = document.createElement('span'); s.className = 'cue'; s.innerHTML = '<b class="ci"></b><span class="cl"></span>';
      s.querySelector('.ci').textContent = M.CUES[k][0]; s.querySelector('.cl').textContent = ' ' + M.CUES[k][1]; d.appendChild(s);
    });
    b.appendChild(d);
    var n = document.createElement('p'); n.className = 'note'; n.textContent = 'While you read, the next cue flashes big near the top of the screen as the text reaches it. Everything here is for your eyes only — none of it is in the recorded video.'; b.appendChild(n);
  }

  /* ================= wiring ================= */
  function init() {
    cam = $('cam'); sc = $('scroller'); content = $('content');
    bindPrompterTouch(); bindSettings(); bindFraming(); buildLegend(); bindPullToRefresh();
    if ($('btnRefresh')) $('btnRefresh').onclick = function () { refreshApp(); };
    if ($('btnRecRefresh')) $('btnRecRefresh').onclick = function () { refreshApp(); };
    $('search').addEventListener('input', renderList);
    if ($('btnShowHidden')) $('btnShowHidden').onclick = function () { showHidden = !showHidden; renderList(); };
    // Voice Studio filter chip: toggles the search to show only the voice-training sections
    if ($('btnVoiceStudio')) $('btnVoiceStudio').onclick = function () {
      var on = $('search').value.trim().toLowerCase() === 'voice studio';
      $('search').value = on ? '' : 'Voice Studio';
      this.setAttribute('aria-pressed', on ? 'false' : 'true');
      renderList();
    };
    $('search').addEventListener('input', function () {
      var b = $('btnVoiceStudio'); if (b) b.setAttribute('aria-pressed', $('search').value.trim().toLowerCase() === 'voice studio' ? 'true' : 'false');
    });
    if ($('btnHideScript')) $('btnHideScript').onclick = function () {
      if (!current) return;
      if (confirm('Hide this script on this phone? It stays in the files; use Show hidden to bring it back.')) hideScript(current.id, true);
    };
    $('btnBack').onclick = function () { history.length > 1 ? history.back() : (location.hash = '#/'); };
    $('btnSettings').onclick = $('btnRecSettings').onclick = function () { $('settings').hidden = false; listDevices(); updateActiveMic(); };
    $('btnLegend').onclick = function () { $('legend').hidden = false; };
    $('btnTakes').onclick = openTakes;
    $('btnRec').onclick = onRecordButton;
    $('btnPlay').onclick = function () { setPaused(!P.paused); };
    $('btnTop').onclick = function () { P.pos = 0; sc.scrollTop = 0; P.flashed = -1; P.endHit = false; };
    $('btnFlip').onclick = function () { S.facing = S.facing === 'user' ? 'environment' : 'user'; S.camId = ''; saveS(); startCamera(); };
    $('fMinus').onclick = function () { S.font = Math.max(18, S.font - 2); $('inFont').value = S.font; $('oFont').textContent = S.font + ' px'; saveS(); applyLook(); };
    $('fPlus').onclick = function () { S.font = Math.min(64, S.font + 2); $('inFont').value = S.font; $('oFont').textContent = S.font + ' px'; saveS(); applyLook(); };
    $('sMinus').onclick = function () { S.wpm = Math.max(60, S.wpm - 10); $('inWpm').value = S.wpm; $('oWpm').textContent = S.wpm + ' wpm'; saveS(); applyLook(); };
    $('sPlus').onclick = function () { S.wpm = Math.min(260, S.wpm + 10); $('inWpm').value = S.wpm; $('oWpm').textContent = S.wpm + ' wpm'; saveS(); applyLook(); };
    $('btnShare').onclick = function () { shareTake(reviewTake); };
    $('btnDownload').onclick = function () { downloadTake(reviewTake); toast('Downloaded ✓'); };
    $('btnRetake').onclick = function () { closeReview(); P.pos = 0; sc.scrollTop = 0; P.flashed = -1; setPaused(true); toast('Ready — take kept in Saved takes'); };
    $('btnRevClose').onclick = closeReview;
    window.addEventListener('hashchange', route);
    window.addEventListener('resize', function () { measure(); });
    window.addEventListener('pagehide', function () { stopCamera(); });
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible' && VOICE.ctx && VOICE.ctx.state !== 'running' && (VOICE.recording || VOICE.phase === 'precheck')) { try { VOICE.ctx.resume(); } catch (e) {} }
    });
    if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) navigator.mediaDevices.addEventListener('devicechange', function () {
      listDevices();
      // USB-C mic plugged/unplugged: some phones fire this before the new input is ready, so scan again shortly after.
      setTimeout(listDevices, 700); setTimeout(function () { listDevices(); updateActiveMic(); }, 2000);
    });
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(function () {});
    refreshTakeCount();
    loadScripts().then(function () { route(); });
    if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(function () {});
  }
  // test hook (read-only helpers for the headless tests)
  window.__tp = { state: function () { return { S: S, C: { recording: C.recording, mime: C.mime, busy: C.busy }, P: { pos: P.pos, paused: P.paused }, hidden: Array.from(hiddenLocal), showHidden: showHidden }; },
    voice: function () { return { phase: VOICE.phase, recording: VOICE.recording, captureMode: VOICE.captureMode, ctxState: VOICE.ctx && VOICE.ctx.state, sampleRate: VOICE.ctx && VOICE.ctx.sampleRate, samples: VOICE.samples, peak: VOICE.peak, nonzero: VOICE.nonzero, heardSound: VOICE.heardSound, voiceOnly: voiceOnly(), noCamera: VOICE.noCamera, track: voiceTrackInfo().settings, trackMuted: voiceTrackInfo().muted }; },
    takes: idbAll, hide: hideScript, unhide: unhideScript, refresh: refreshApp };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
