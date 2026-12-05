/* Teleprompter markup parser + renderer. No dependencies; also loadable in Node for tests.
   Markup (see README):
     {tense}..{/} {excited} {calm} {funny} {sad} {serious} {whisper}   emotion colour (auto-closes at a blank line)
     *word* or *a few words*     stress (bold + underline)
     ↑ ↓                         rise / drop, written right after a word
     /  and  //                  short pause / long beat (surrounded by spaces)
     {cue:lean-in}               performance cue chip at that exact word
     [free text direction]       kept as a dimmed direction; auto-turned into chips if the script has no {cue:} tags
*/
(function (root) {
  var CUES = {
    'lean-in':     ['👉', 'Lean in'],
    'scoot-back':  ['🔙', 'Scoot back'],
    'eyebrows':    ['🤨', 'Eyebrows up'],
    'point':       ['👆', 'Point'],
    'point-comments': ['💬', 'Point: comments'],
    'deadpan':     ['😐', 'Deadpan'],
    'hold-phone':  ['✋', 'Hold up phone'],
    'half-smile':  ['🙂', 'Half-smile'],
    'smile':       ['😄', 'Big smile'],
    'pause-stare': ['👀', 'Pause + stare'],
    'fingers':     ['🔢', 'Count fingers'],
    'shake-head':  ['🙅', 'Shake head'],
    'nod':         ['👍', 'Nod'],
    'shrug':       ['🤷', 'Shrug'],
    'palms-up':    ['🤲', 'Palms up'],
    'laugh':       ['😂', 'Laugh'],
    'wide-eyes':   ['😳', 'Eyes wide'],
    'squint':      ['🧐', 'Squint'],
    'slow-down':   ['🐢', 'Slow down'],
    'speed-up':    ['⚡', 'Speed up'],
    'lower-voice': ['🤫', 'Lower voice'],
    'hand-up':     ['🖐', 'Hand up'],
    'look-away':   ['↗️', 'Glance off'],
    'mime':        ['🎭', 'Mime it'],
    'note':        ['🎬', 'Direction']
  };
  var EMOS = ['tense', 'excited', 'calm', 'funny', 'sad', 'serious', 'whisper'];

  // keyword -> cue, used to turn free-text [directions] into chips for un-annotated scripts
  var KEYS = [
    [/lean (all the way )?in|toward the lens|into the lens|leans? in|closer/i, 'lean-in'],
    [/lean(s)? back|sit back|scoot|back off|step back/i, 'scoot-back'],
    [/eyebrow|brow/i, 'eyebrows'],
    [/point (at|to|toward|down|off)|point at|pointing|snap, point/i, 'point'],
    [/comments?\b/i, 'point-comments'],
    [/deadpan|flat stare|straight face|side-eye/i, 'deadpan'],
    [/hold up (your |the )?phone|phone (up|beside)|hold (the |your )?phone/i, 'hold-phone'],
    [/half[- ]?smile|smirk|small smile/i, 'half-smile'],
    [/big smile|grin|beam|warm smile/i, 'smile'],
    [/stare|hold eye contact|eyes locked|beat of silence|pause/i, 'pause-stare'],
    [/finger|count/i, 'fingers'],
    [/shake (your |the )?head|headshake|head shake/i, 'shake-head'],
    [/\bnod/i, 'nod'],
    [/shrug/i, 'shrug'],
    [/palms? up|open (hands|palms)|hands open|spread (your )?hands/i, 'palms-up'],
    [/laugh|chuckle/i, 'laugh'],
    [/eyes? (widen|wide)|widen/i, 'wide-eyes'],
    [/squint|narrow/i, 'squint'],
    [/slow(er)? (down|pace)|slow and|slowly|slow down/i, 'slow-down'],
    [/speed up|faster|quick pace|pick up (the )?pace/i, 'speed-up'],
    [/lower (your )?voice|drop (your )?voice|whisper|softer voice/i, 'lower-voice'],
    [/hand up|raise (one |a )?hand|palm out|stop gesture|one finger/i, 'hand-up'],
    [/glance|look off|off-camera|eyes flick/i, 'look-away']
  ];

  function cuesFromDirection(t) {
    var found = [];
    KEYS.forEach(function (k) {
      var m = t.match(k[0]);
      if (m && found.map(function (f) { return f.id; }).indexOf(k[1]) < 0) found.push({ id: k[1], at: m.index });
    });
    found.sort(function (a, b) { return a.at - b.at; });
    var ids = found.map(function (f) { return f.id; }).slice(0, 3);
    if (!ids.length) ids = ['note'];
    return ids;
  }

  function hasCueTags(text) { return /\{cue:[a-z0-9-]+\}/.test(text); }

  var TAG = /\{cue:([a-z0-9-]+)\}|\{(tense|excited|calm|funny|sad|serious|whisper)\}|\{\/\}|\*|\{|[^{*]+/g;

  /** text -> array of paragraphs; each paragraph is an array of nodes */
  function parse(text, opts) {
    opts = opts || {};
    var auto = opts.autoCues != null ? opts.autoCues : !hasCueTags(text);
    var paras = String(text || '').replace(/\r/g, '').split(/\n\s*\n/);
    var out = [];
    paras.forEach(function (p) {
      var nodes = [], emo = null, stress = false;
      // 1. split out [directions]
      var segs = [], last = 0, m, re = /\[[^\]]*\]/g;
      while ((m = re.exec(p))) {
        if (m.index > last) segs.push({ k: 't', s: p.slice(last, m.index) });
        segs.push({ k: 'd', s: m[0].slice(1, -1).trim() });
        last = re.lastIndex;
      }
      if (last < p.length) segs.push({ k: 't', s: p.slice(last) });
      segs.forEach(function (seg) {
        if (seg.k === 'd') {
          if (auto) cuesFromDirection(seg.s).forEach(function (id) { nodes.push({ t: 'cue', id: id, auto: true }); });
          nodes.push({ t: 'dir', s: seg.s });
          return;
        }
        seg.s.split(/\s+/).forEach(function (raw) {
          if (!raw) return;
          if (raw === '//') { nodes.push({ t: 'beat' }); return; }
          if (raw === '/') { nodes.push({ t: 'pause' }); return; }
          var parts = [], tm;
          TAG.lastIndex = 0;
          while ((tm = TAG.exec(raw))) {
            var tok = tm[0];
            if (tm[1]) { parts.push({ cue: tm[1] }); }
            else if (tm[2]) { emo = tm[2]; }
            else if (tok === '{/}') { emo = null; }
            else if (tok === '*') { stress = !stress; }
            else if (tok === '//' || tok === '/') { parts.push({ pz: tok }); }
            else { parts.push({ s: tok, emo: emo, stress: stress }); }
          }
          // cues first (chip sits right before the word), then the word
          parts.filter(function (x) { return x.cue; }).forEach(function (x) { nodes.push({ t: 'cue', id: x.cue }); });
          parts.filter(function (x) { return x.pz; }).forEach(function (x) { nodes.push({ t: x.pz === '//' ? 'beat' : 'pause' }); });
          var ws = parts.filter(function (x) { return x.s != null; });
          if (ws.length) nodes.push({ t: 'w', parts: ws });
        });
      });
      out.push(nodes);
    });
    return out;
  }

  function el(doc, tag, cls, txt) {
    var e = doc.createElement(tag);
    if (cls) e.className = cls;
    if (txt != null) e.textContent = txt;
    return e;
  }

  function partEl(doc, part) {
    var cls = 'p';
    if (part.emo) cls += ' e-' + part.emo;
    if (part.stress) cls += ' st';
    var span = el(doc, 'span', cls);
    // arrows are glyphs right after a word: split them out
    var bits = part.s.split(/([↑↓])/);
    bits.forEach(function (b) {
      if (b === '↑') span.appendChild(el(doc, 'i', 'ar up', '↑'));
      else if (b === '↓') span.appendChild(el(doc, 'i', 'ar dn', '↓'));
      else if (b) span.appendChild(doc.createTextNode(b));
    });
    return span;
  }

  function cueEl(doc, id, auto) {
    var d = CUES[id] || CUES.note;
    var c = el(doc, 'span', 'cue' + (auto ? ' auto' : ''));
    c.setAttribute('data-cue', id);
    c.appendChild(el(doc, 'b', 'ci', d[0]));
    c.appendChild(el(doc, 'span', 'cl', ' ' + d[1]));
    return c;
  }

  /** render parsed paragraphs into container (replaces content) */
  function render(container, text, opts) {
    var doc = container.ownerDocument;
    container.textContent = '';
    parse(text, opts).forEach(function (nodes) {
      var p = el(doc, 'p', 'para');
      nodes.forEach(function (n) {
        if (n.t === 'w') {
          var w = el(doc, 'span', 'w');
          n.parts.forEach(function (pt) { w.appendChild(partEl(doc, pt)); });
          p.appendChild(w);
        } else if (n.t === 'cue') p.appendChild(cueEl(doc, n.id, n.auto));
        else if (n.t === 'dir') p.appendChild(el(doc, 'span', 'dir', n.s));
        else if (n.t === 'pause') p.appendChild(el(doc, 'span', 'pz'));
        else if (n.t === 'beat') p.appendChild(el(doc, 'span', 'pz beat'));
        p.appendChild(doc.createTextNode(' '));
      });
      container.appendChild(p);
    });
  }

  /** words actually spoken (no markup, no [directions]) */
  function plain(text) {
    return String(text || '').replace(/\[[^\]]*\]/g, ' ').replace(/\{cue:[a-z0-9-]+\}|\{(?:tense|excited|calm|funny|sad|serious|whisper|\/)\}/g, '')
      .replace(/(^|\s)\/\/?(?=\s|$)/g, ' ').replace(/[*↑↓]/g, '');
  }
  function wordCount(text) { return (plain(text).match(/[\w'’]+/g) || []).length; }

  var api = { CUES: CUES, EMOS: EMOS, parse: parse, render: render, plain: plain, wordCount: wordCount, cuesFromDirection: cuesFromDirection, hasCueTags: hasCueTags };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.TPMarkup = api;
})(typeof window !== 'undefined' ? window : this);
