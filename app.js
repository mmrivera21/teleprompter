/* Teleprompter + video recorder. Static, no backend, no login.
   PRIVACY/INTEGRITY: the recording comes straight from the camera MediaStream (getUserMedia ->
   MediaRecorder). The script text, colours, cues and every other overlay are plain DOM on top of the
   preview <video>; they are never drawn to a canvas and are never part of the recorded file. */
(function () {
  'use strict';
  var M = window.TPMarkup;
  var $ = function (id) { return document.getElementById(id); };
  var DEF = { wpm: 160, font: 34, height: 44, bg: 55, mirror: false, colors: true, dirs: true, cues: 'on',
              prompterOnly: false, facing: 'user', camId: '', micId: '', fmt: 'auto', br: 10, count: 3, fit: 'contain' };
  var S = Object.assign({}, DEF, load('tp.settings', {}));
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
  var P = { pos: 0, paused: true, last: 0, raf: 0, cueEls: [], cueY: [], flashed: -1, contentH: 0, programmatic: 0, userScrolling: false };
  var sc, content;

  function applyLook() {
    var root = document.documentElement.style;
    root.setProperty('--font', S.font + 'px');
    root.setProperty('--ph', S.height + '%');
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
    P.pos = 0; sc.scrollTop = 0; P.flashed = -1;
    measure();
  }
  function measure() {
    if (!content || !current) return;
    P.cueEls = [].slice.call(content.querySelectorAll('.cue'));
    var top = content.getBoundingClientRect().top - sc.scrollTop;
    P.cueY = P.cueEls.map(function (e) { return e.getBoundingClientRect().top - content.getBoundingClientRect().top; });
    var pad = parseFloat(getComputedStyle(content).paddingTop) || 0;
    var padB = parseFloat(getComputedStyle(content).paddingBottom) || 0;
    P.contentH = Math.max(1, content.scrollHeight - pad - padB);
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
    P.paused = p; P.last = 0; if (!p) P.endHit = false;
    $('pausedTag').hidden = !p;
    $('btnPlay').textContent = p ? '▶' : '⏸';
    if (S.prompterOnly) { $('btnRec').classList.toggle('on', !p); }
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
    return next().then(function (stream) {
      C.stream = stream; cam.srcObject = stream;
      var vt = stream.getVideoTracks()[0];
      var fm = vt && vt.getSettings && vt.getSettings().facingMode;
      cam.classList.toggle('front', fm ? fm === 'user' : S.facing === 'user');
      $('nocam').hidden = true; hideWarn();
      var p = cam.play(); if (p && p.catch) p.catch(function () {});
      setupMeter(stream); setupZoom(vt); applyFit(); updateInfo(); listDevices();
      if (vt) vt.addEventListener('ended', function () { showWarn('Camera stopped (another app may be using it).'); });
    }).catch(function (err) {
      var msg = err && err.name === 'NotAllowedError' ? 'Camera/mic permission was blocked. Allow it in the browser/site settings, or use Prompter only.' : 'Couldn\'t start the camera: ' + (err && err.message || err);
      showWarn(msg, true);
    });
  }
  function stopCamera() {
    if (C.recording) return;
    if (C.stream) { C.stream.getTracks().forEach(function (t) { t.stop(); }); C.stream = null; }
    if (cam) cam.srcObject = null;
    stopMeter();
  }
  function showWarn(msg, offerPrompter) {
    var w = $('warn'); w.textContent = msg; w.hidden = false;
    if (offerPrompter) { var b = document.createElement('button'); b.textContent = 'Use prompter only'; b.onclick = function () { S.prompterOnly = true; saveS(); syncMode(); }; w.appendChild(document.createElement('br')); w.appendChild(b); }
  }
  function hideWarn() { $('warn').hidden = true; }

  function updateInfo(extra) {
    var el = $('info');
    if (S.prompterOnly) { el.textContent = 'prompter only · no camera'; return; }
    if (!C.stream) { el.textContent = 'camera off'; return; }
    var vt = C.stream.getVideoTracks()[0], at = C.stream.getAudioTracks()[0];
    var vs = vt ? vt.getSettings() : {}, as = at ? at.getSettings() : {};
    var mime = C.recording || C.mime ? (C.mime || '') : pickMime();
    var codec = mime ? mime.replace('video/', '').replace('codecs=', '').replace(/;/g, ' ') : 'no MediaRecorder';
    var zoomBit = (vs.zoom != null && isFinite(vs.zoom)) ? ' · ' + fmtZoom(vs.zoom) : '';
    el.textContent = (vs.width || '?') + '×' + (vs.height || '?') + ' @' + Math.round(vs.frameRate || 0) + 'fps' + zoomBit + ' · ' + codec +
      ' · mic ' + (as.sampleRate ? Math.round(as.sampleRate / 1000) + 'kHz' : '?') +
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
    navigator.mediaDevices.enumerateDevices().then(fillCamSelects).catch(function () {});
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
    if (S.prompterOnly) { setPaused(!P.paused); return; }
    if (C.busy) return;
    if (C.recording) { stopRecording(); return; }
    if (!C.stream) { startCamera().then(function () { if (C.stream) beginCountdown(); }); return; }
    beginCountdown();
  }
  function beginCountdown() {
    C.busy = true;
    setRefreshBusy(false, true);
    if (C.ac && C.ac.state === 'suspended') C.ac.resume();
    var n = +S.count;
    var box = $('count');
    function step() {
      if (n <= 0) { box.hidden = true; C.busy = false; startRecording(); return; }
      box.textContent = n; box.hidden = false; n--; setTimeout(step, 1000);
    }
    step();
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
    // scroll starts together with the recording
    P.pos = Math.min(P.pos, P.maxScroll); setPaused(false);
    lockWake(); updateInfo('REC');
  }
  function stopRecording() {
    if (!C.rec || C.rec.state === 'inactive') return;
    try { C.rec.requestData(); } catch (e) {}
    C.rec.stop();
    setPaused(true);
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
    idbPut(take).then(function () { refreshTakeCount(); }).catch(function () { toast('Couldn\'t store the take locally — save it now!'); });
    openReview(take);
    $('timer').textContent = '0:00';
    updateInfo();
  }

  /* ================= review / save ================= */
  function ext(type) { return /mp4/.test(type) ? 'mp4' : /webm/.test(type) ? 'webm' : 'mov'; }
  function fileName(t) {
    var d = new Date(t.ts), p = function (n) { return String(n).padStart(2, '0'); };
    var base = (t.title || 'take').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'take';
    return base + '-' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) + '.' + ext(t.type);
  }
  var reviewURL = null, reviewTake = null;
  function openReview(t) {
    reviewTake = t;
    if (reviewURL) URL.revokeObjectURL(reviewURL);
    reviewURL = URL.createObjectURL(t.blob);
    var v = $('revVideo'); v.src = reviewURL; v.load();
    $('revInfo').textContent = (t.w || '?') + '×' + (t.h || '?') + ' @' + t.fps + 'fps · ' + t.mime + ' · ' + (t.size / 1048576).toFixed(1) + ' MB · ' + fmtT(t.duration) + (t.saved ? ' · saved ✓' : '');
    $('revNote').textContent = isIOS ? 'On iPhone choose “Save Video” in the share sheet to put it in Photos.' : 'Share or download the file; it stays here until you delete it.';
    $('review').hidden = false;
    unlockWake();
  }
  function closeReview() { $('review').hidden = true; $('revVideo').pause(); if (!$('rec').hidden) lockWake(); }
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
        li.querySelector('.sv').textContent = t.saved ? 'SAVED' : 'NOT SAVED YET';
        li.querySelector('.tm').textContent = new Date(t.ts).toLocaleString() + ' · ' + fmtT(t.duration) + ' · ' + (t.size / 1048576).toFixed(1) + ' MB · ' + (t.w || '?') + '×' + (t.h || '?') + ' ' + t.type.replace('video/', '');
        var tb = li.querySelector('.tb');
        function btn(txt, fn) { var b = document.createElement('button'); b.textContent = txt; b.onclick = fn; tb.appendChild(b); }
        btn('▶ Review', function () { $('takes').hidden = true; openReview(t); });
        btn('Save / Share', function () { shareTake(t); });
        btn('Delete', function () { if (confirm('Delete this take from the phone?' + (t.saved ? '' : '\n\nIt has NOT been saved yet.'))) idbDel(t.id).then(function () { openTakes(); refreshTakeCount(); }); });
        ul.appendChild(li);
      });
      $('takes').hidden = false;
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
    if (C.recording) { stopRecording(); }
    stopLoop(); stopCamera(); unlockWake();
  }
  function syncMode(initial) {
    $('nocam').hidden = !S.prompterOnly;
    cam.hidden = S.prompterOnly;
    $('timer').hidden = S.prompterOnly; $('meter').hidden = S.prompterOnly; $('btnFlip').hidden = S.prompterOnly;
    if ($('framebar')) $('framebar').hidden = S.prompterOnly;
    $('btnRec').classList.toggle('nocamplay', S.prompterOnly);
    $('inPrompterOnly').checked = S.prompterOnly;
    if (S.prompterOnly) { stopCamera(); updateInfo(); hideWarn(); } else if (!$('rec').hidden) startCamera();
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
    $('selFmt').value = S.fmt; $('selCount').value = String(S.count);
    $('selFmt').onchange = function () { S.fmt = this.value; saveS(); };
    $('selCount').onchange = function () { S.count = +this.value; saveS(); };
    $('selCam').onchange = function () { S.camId = this.value; saveS(); if ($('selLens')) $('selLens').value = this.value; };
    $('selMic').onchange = function () { S.micId = this.value; saveS(); };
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
    $('btnSettings').onclick = $('btnRecSettings').onclick = function () { $('settings').hidden = false; listDevices(); };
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
    if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) navigator.mediaDevices.addEventListener('devicechange', listDevices);
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(function () {});
    refreshTakeCount();
    loadScripts().then(function () { route(); });
    if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(function () {});
  }
  // test hook (read-only helpers for the headless tests)
  window.__tp = { state: function () { return { S: S, C: { recording: C.recording, mime: C.mime, busy: C.busy }, P: { pos: P.pos, paused: P.paused }, hidden: Array.from(hiddenLocal), showHidden: showHidden }; }, takes: idbAll, hide: hideScript, unhide: unhideScript, refresh: refreshApp };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
