// ==UserScript==
// @name         Threads Bot-Cleaner (Beta: Wellen)
// @namespace    https://github.com/DieDaddelecke/threads-bot-cleaner
// @author       DieDaddelecke
// @homepageURL  https://github.com/DieDaddelecke/threads-bot-cleaner
// @supportURL   https://github.com/DieDaddelecke/threads-bot-cleaner/issues
// @updateURL    https://raw.githubusercontent.com/DieDaddelecke/threads-bot-cleaner/feature/wellen/threads-bot-cleaner.user.js
// @downloadURL  https://raw.githubusercontent.com/DieDaddelecke/threads-bot-cleaner/feature/wellen/threads-bot-cleaner.user.js
// @license      MIT
// @version      0.15.0-wellen.5
// @description  Bot-Follower auf Threads finden, prüfen und gedrosselt blockieren / Find, review and throttled-block bot followers on Threads.
// @match        https://www.threads.com/*
// @match        https://www.threads.net/*
// @run-at       document-start
// @grant        none
// @inject-into  page
// @noframes
// ==/UserScript==

/*
 * Funktionsweise
 * 1. Das Script liest die Anfragen mit, die die Threads-Weboberfläche selbst schickt.
 * 2. Lernschritt 1: Du öffnest die Follower-Liste deines Profils und scrollst etwas → die
 *    Follower-Abfrage wird gemerkt.
 * 3. „Follower scannen“ lädt damit alle Follower und bewertet sie (Bot-Score).
 * 4. Lernschritt 2: Du blockst einen Bot einmal per Hand → die Block-Aktion wird gemerkt.
 * 5. Danach blockt das Script per Klick oder Bulk, gedrosselt über eine Warteschlange.
 * Sitzungs-Tokens (fb_dtsg, lsd …) werden NIE gespeichert, nur im Speicher der offenen Seite gehalten.
 */

(function () {
  'use strict';

  const W = window;
  if (W.__TBC__) return;

  const VERSION = '0.15.0-wellen.5';
  const NS = 'tbc:';
  const PH = '__TBC_TARGET__';
  const API_RE = /\/(api\/)?graphql|\/api\/v1\//i;
  const TOKEN_KEYS = ['fb_dtsg', 'lsd', 'jazoest'];
  const META_PARAM_RE = /^(doc_id|__.*|fb_.*|jazoest|lsd|server_timestamps|variables|av|dpr)$/;
  const DEFAULT_PIC_RE = /44884218_345707102882519_2446069589734326272_n|anonymous_profile|default_profile/i;
  const SPAM_RE = /(crypto|bitcoin|\bbtc\b|forex|trading|investor|onlyfans|giveaway|airdrop|\bnft\b|sugar ?(daddy|mommy|baby)|dm me|whatsapp|telegram|cash ?app|💰|📈|🔞)/i;
  // Gewichte der Merkmale (Punkte) – vom Nutzer anpassbar
  const WEIGHTS = {
    noPic: [30, 'kein Profilbild'], noPosts: [25, 'keine Beiträge'], noReplies: [10, 'keine Antworten (bei 0 Posts)'], followers0: [20, '0 Follower'], followersFew: [12, 'unter 5 Follower'],
    digitsEnd: [20, 'Ziffern am Namensende'], digitsMany: [12, 'viele Ziffern im Namen'], digitsStart: [10, 'Ziffern am Namensanfang'],
    randomName: [12, 'Zufallsname'], noName: [8, 'kein Anzeigename'], nameSchema: [10, 'Schema Vorname.Nachname'],
    followsMany: [15, 'folgt vielen, kaum Follower'], bioEmpty: [10, 'leere Bio ohne Links'], noIg: [10, 'kein Instagram (öffentlich)'],
    spam: [20, 'Spam-Begriffe'], private: [10, 'privat'], privateEmpty: [15, 'privat & leer'],
  };
  const DEFAULT_W = Object.fromEntries(Object.entries(WEIGHTS).map(([k, v]) => [k, v[0]]));
  const PRESETS = {
    vorsichtig: { label: 'Vorsichtig', dailyLimit: 100, minDelay: 30, maxDelay: 60, checkParallel: 1 },
    normal: { label: 'Normal', dailyLimit: 150, minDelay: 20, maxDelay: 40, checkParallel: 2 },
    zuegig: { label: 'Zügig', dailyLimit: 250, minDelay: 8, maxDelay: 16, checkParallel: 3 },
  };
  const STRICT = {
    nachsichtig: { label: 'Nachsichtig', threshold: 60, scale: 0.85 },
    ausgewogen: { label: 'Ausgewogen', threshold: 50, scale: 1 },
    streng: { label: 'Streng', threshold: 40, scale: 1.15 },
  };
  const DEFAULTS = {
    waveGap: 15, waveMin: 5, threshold: 50, minDelay: 20, maxDelay: 40, dailyLimit: 150, autoResume: true, autoCheck: true, checkParallel: 2, checkDelay: 1,
    skipClear: true, scanBatch: 1000, checkLimit: 300,
    strict: 'ausgewogen', weights: Object.assign({}, DEFAULT_W), spamWords: '', protectWords: '',
    protectIg: false, protectPrivate: false, protectFollowersOn: false, protectFollowers: 100,
    activeOn: true, activeFrom: 8, activeTo: 23, breaksOn: true,
    autopilot: false, autopilotScore: 85, dailyCheck: false, dailyBatch: 200,
  };

  /* ---------------------------------------------------------------- storage */

  const store = {
    get(k, d) {
      try { const v = localStorage.getItem(NS + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; }
    },
    set(k, v) {
      try { localStorage.setItem(NS + k, JSON.stringify(v)); } catch (e) { console.warn('[TBC] Speichern fehlgeschlagen', k, e); }
    },
  };

  const S = {
    settings: (() => { const st = Object.assign({}, DEFAULTS, store.get('settings', {})); st.weights = Object.assign({}, DEFAULT_W, st.weights || {}); return st; })(),
    followerTpl: store.get('followerTpl', null),
    blockTpl: store.get('blockTpl', null),
    users: store.get('users', {}),
    followNames: store.get('followNames', {}),
    followTimes: store.get('followTimes', {}), // id → Zeitpunkt (ms), aus „Aktivität → Follows“
    actStats: (() => { const a = store.get('actStats', { reqs: 0, events: 0, last: 0 }); if (a.v !== 5) { delete a.samples; delete a.sample; delete a.htmlFollows; a.byName = {}; a.v = 5; } return a; })(),
    waveFilter: null, waveKey: 0,
    whitelist: new Set(store.get('whitelist', [])),
    blocked: store.get('blocked', {}),
    removed: store.get('removed', {}),       // als Follower entfernt
    removeTpl: store.get('removeTpl', null),
    removeIssue: store.get('removeIssue', null),
    queueAct: store.get('queueAct', {}),     // id → 'remove' (sonst blocken)
    failed: store.get('failed', {}),
    queue: store.get('queue', []),
    queueActive: store.get('queueActive', false),
    stats: store.get('stats', { day: '', count: 0 }),
    pausedUntil: store.get('pausedUntil', 0),
    lastScan: store.get('lastScan', null),
    scanCursor: store.get('scanCursor', null),
    blockIssue: store.get('blockIssue', null),   // letzter Grund, warum ein Block nicht gelernt wurde
    pendingTest: store.get('pendingTest', null), // { username, at } – Testkonto, das gerade blockiert werden soll
    showPick: false,
    prevScanTs: store.get('prevScanTs', 0),
    log: store.get('log', []),
    tokens: {},
    captured: [],
    selected: new Set(),
    filter: { q: '', onlySus: true, onlyNew: false, showDone: false },
    running: false,
    scanning: false,
    stopScan: false,
    scanInfo: '',
    setTab: 'tempo',
    inBreak: false,
    sinceBreak: 0,
    nextBreakAfter: 0,
    hoursOverrideDay: '',
    limitOverrideDay: store.get('limitOverrideDay', ''),
    checking: false,
    stopCheck: false,
    checkInfo: '',
    nextAt: 0,
    warnedOtherProfile: false,
    resumeTimer: null,
  };

  // Einmalige Umstellung auf die neuen, vorsichtigeren Grenzen (v0.9.0)
  if (!store.get('mig090', false)) {
    if (S.settings.dailyLimit > 150) S.settings.dailyLimit = 150;
    if (S.settings.checkParallel > 2) S.settings.checkParallel = 2;
    store.set('settings', S.settings); store.set('mig090', true);
  }

  const saveUsersSoon = debounce(() => store.set('users', S.users), 800);

  function persist(...keys) {
    for (const k of keys) {
      if (k === 'whitelist') store.set(k, [...S.whitelist]);
      else if (k === 'users') saveUsersSoon();
      else store.set(k, S[k]);
    }
  }

  /* ---------------------------------------------------------------- helpers */

  function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
  function rand(a, b) { return a + Math.random() * (b - a); }
  function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function getCookie(name) {
    const m = document.cookie.match(new RegExp('(?:^|; )' + name.replace(/[.$?*|{}()[\]\\/+^]/g, '\\$&') + '=([^;]*)'));
    return m ? decodeURIComponent(m[1]) : '';
  }
  function today() { const d = new Date(); return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate(); }
  function nextMidnight() { const d = new Date(); d.setHours(24, 0, 0, 0); return d.getTime() + Math.round(rand(5, 35) * 60e3); }
  function fmtTime(ts) {
    return new Date(ts).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  }
  function fmtN(n) { return n == null ? '–' : n >= 10000 ? Math.round(n / 1000) + 'k' : String(n); }
  function absUrl(u) { try { return new URL(u, location.href).toString(); } catch (e) { return String(u); } }
  function shortUrl(u) { try { return new URL(u).pathname; } catch (e) { return String(u).split('?')[0]; } }
  function currentProfile() {
    const m = location.pathname.match(/^\/@([^/?#]+)/);
    return m ? decodeURIComponent(m[1]).toLowerCase() : null;
  }
  function safeJSON(s) { if (s == null) return null; try { return JSON.parse(s); } catch (e) { return null; } }
  function num(v) { if (v == null || v === '') return null; const n = Number(v); return Number.isFinite(n) ? n : null; }
  function isJsonBody(b) { return typeof b === 'string' && /^\s*[{[]/.test(b); }
  function jazoest(t) { let s = 0; for (let i = 0; i < t.length; i++) s += t.charCodeAt(i); return '2' + s; }

  function log(msg, level) {
    S.log.push({ t: Date.now(), m: msg, l: level || 'info' });
    if (S.log.length > 150) S.log.splice(0, S.log.length - 150);
    persist('log');
    console.log('[TBC]', msg);
    UI.dirty('log');
  }

  function parseJSONLoose(text) {
    if (!text || typeof text !== 'string') return null;
    const t = text.replace(/^\s*for\s*\(;;\);/, '').trim();
    if (!t) return null;
    const one = safeJSON(t);
    if (one) return one;
    const out = [];
    for (const line of t.split(/\r?\n/)) {
      const l = line.trim();
      if (!l.startsWith('{')) continue;
      const j = safeJSON(l);
      if (j) out.push(j);
    }
    if (!out.length) return null;
    return out.length === 1 ? out[0] : { __multi: out };
  }

  function walk(root, visit, maxNodes) {
    const limit = maxNodes || 60000;
    const stack = [root];
    const seen = new Set();
    let n = 0;
    while (stack.length && n++ < limit) {
      const o = stack.pop();
      if (!o || typeof o !== 'object' || seen.has(o)) continue;
      seen.add(o);
      if (visit(o) === false) continue;
      const keys = Object.keys(o);
      for (let i = keys.length - 1; i >= 0; i--) {
        const v = o[keys[i]];
        if (v && typeof v === 'object') stack.push(v);
      }
    }
  }

  /* ------------------------------------------------------- request hooks */

  const origFetch = W.fetch ? W.fetch.bind(W) : null;

  function bodyToString(body) {
    if (body == null) return '';
    if (typeof body === 'string') return body;
    if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) return body.toString();
    if (typeof FormData !== 'undefined' && body instanceof FormData) {
      const p = new URLSearchParams();
      for (const [k, v] of body.entries()) if (typeof v === 'string') p.append(k, v);
      return p.toString();
    }
    return '';
  }

  function headersToObj(h) {
    const o = {};
    if (!h) return o;
    if (typeof Headers !== 'undefined' && h instanceof Headers) h.forEach((v, k) => { o[k.toLowerCase()] = v; });
    else if (Array.isArray(h)) h.forEach(([k, v]) => { o[String(k).toLowerCase()] = v; });
    else for (const k of Object.keys(h)) o[k.toLowerCase()] = h[k];
    return o;
  }

  if (origFetch) {
    W.fetch = function (input, init) {
      let url = '';
      let method = 'GET';
      let headers = {};
      let bodyP = Promise.resolve('');
      try {
        if (typeof Request !== 'undefined' && input instanceof Request) {
          url = input.url; method = input.method; headers = headersToObj(input.headers);
          if (!(init && init.body) && method !== 'GET' && method !== 'HEAD') bodyP = input.clone().text().catch(() => '');
        } else {
          url = String(input);
        }
        if (init) {
          if (init.method) method = init.method;
          if (init.headers) headers = Object.assign(headers, headersToObj(init.headers));
          if (init.body != null) bodyP = Promise.resolve(bodyToString(init.body));
        }
      } catch (e) { /* ignore */ }
      const p = origFetch(input, init);
      if (url && API_RE.test(url)) {
        p.then((res) => Promise.all([res.clone().text(), bodyP]).then(([text, body]) => {
          onCaptured({ url: absUrl(url), method: String(method).toUpperCase(), headers, body: body || '' }, res.status, text);
        })).catch(() => {});
      }
      return p;
    };
  }

  if (W.XMLHttpRequest) {
    const XP = W.XMLHttpRequest.prototype;
    const xOpen = XP.open; const xSend = XP.send; const xSet = XP.setRequestHeader;
    XP.open = function (m, u) {
      this.__tbc = { method: String(m).toUpperCase(), url: String(u), headers: {} };
      return xOpen.apply(this, arguments);
    };
    XP.setRequestHeader = function (k, v) {
      if (this.__tbc) this.__tbc.headers[String(k).toLowerCase()] = v;
      return xSet.apply(this, arguments);
    };
    XP.send = function (body) {
      const meta = this.__tbc;
      if (meta && API_RE.test(meta.url)) {
        meta.body = bodyToString(body);
        this.addEventListener('load', () => {
          try {
            let text = '';
            if (this.responseType === '' || this.responseType === 'text') text = this.responseText;
            else if (this.responseType === 'json') text = JSON.stringify(this.response);
            onCaptured({ url: absUrl(meta.url), method: meta.method, headers: meta.headers, body: meta.body }, this.status, text);
          } catch (e) { console.warn('[TBC] xhr', e); }
        });
      }
      return xSend.apply(this, arguments);
    };
  }

  function onCaptured(req, status, text) {
    try {
      const p = req.body && !isJsonBody(req.body) ? new URLSearchParams(req.body) : null;
      if (p && p.get('fb_dtsg')) {
        S.tokens.fb_dtsg = p.get('fb_dtsg');
        S.tokens.jazoest = p.get('jazoest') || jazoest(S.tokens.fb_dtsg);
      }
      if (p && p.get('lsd')) S.tokens.lsd = p.get('lsd');
      if (req.headers['x-fb-lsd']) S.tokens.lsd = req.headers['x-fb-lsd'];

      const fname = req.headers['x-fb-friendly-name'] || (p && p.get('fb_api_req_friendly_name')) || '';
      S.captured.unshift({
        t: Date.now(), method: req.method, url: req.url, friendly: fname, status, req,
        text: text && text.length < 3e6 ? text : '',
      });
      if (S.captured.length > 40) S.captured.length = 40;

      if (isFollowerReq(req, fname)) handleFollowerResponse(req, fname, text, false);
      if (isBlockReq(req, fname)) handleActionRequest(req, fname, status, text, false, 'block');
      else if (isRemoveReq(req, fname)) handleActionRequest(req, fname, status, text, false, 'remove');
      else if (!isFollowerReq(req, fname) && isActivityReq(req, fname)) handleActivity(text, fname);
      UI.dirty('setup', 'debug');
    } catch (e) {
      console.warn('[TBC] capture', e);
    }
  }

  function scrapeTokensFromHtml() {
    try {
      const html = document.documentElement ? document.documentElement.innerHTML : '';
      const d = html.match(/"DTSGInitialData",\[\],\{"token":"([^"]+)"/) || html.match(/"dtsg":\{"token":"([^"]+)"/);
      const l = html.match(/"LSD",\[\],\{"token":"([^"]+)"/);
      if (d && !S.tokens.fb_dtsg) { S.tokens.fb_dtsg = d[1]; S.tokens.jazoest = jazoest(d[1]); }
      if (l && !S.tokens.lsd) S.tokens.lsd = l[1];
      UI.dirty('setup');
    } catch (e) { /* ignore */ }
  }

  /* ------------------------------------------------------ Wellen (Beta) */

  const FOLLOW_TXT = /follow|folgt|folgen|suit|abonn|segu|volg/i;
  function isActivityReq(req, fname) {
    if (/Badge|PostCounts|TeenWarning|LikeMutation|Promotion|LiveChat|ProfileCompletion/i.test(fname)) return false;
    return /activity|notif|inbox|newsfeed/i.test(fname + ' ' + req.url) || /^\/activity/.test(location.pathname);
  }
  function toMs(v) {
    const n = typeof v === 'string' && /^\d+(\.\d+)?$/.test(v) ? Number(v) : v;
    if (typeof n !== 'number' || !isFinite(n)) return 0;
    if (n > 1.4e9 && n < 2.5e9) return Math.round(n * 1000);
    if (n > 1.4e12 && n < 2.5e12) return Math.round(n);
    return 0;
  }
  const TS_KEYS = ['timestamp', 'notif_timestamp', 'created_at', 'creation_time', 'time', 'event_time', 'story_time'];
  // Sucht in einer Antwort Benachrichtigungen vom Typ „folgt dir“ mit Zeitpunkt und Konto(s).
  function extractFollows(j) {
    const out = [];
    walk(j, (o) => {
      if (Array.isArray(o)) return true;
      let ts = 0;
      for (const k of TS_KEYS) if (k in o) { ts = toMs(o[k]); if (ts) break; }
      if (!ts) return true;
      let isFollow = false; const users = []; let txt = '';
      walk(o, (x) => {
        if (Array.isArray(x)) return true;
        for (const [k, v] of Object.entries(x)) {
          if (typeof v === 'string' && v.length < 400 && FOLLOW_TXT.test(v) && !/request|anfrage|demande/i.test(v)) { isFollow = true; if (!txt) txt = v; }
        }
        if (typeof x.username === 'string' && (x.pk || x.id || x.pk_id)) { users.push(x); return false; }
        // Instagram-artiges Format: args.profile_id / profile_name, Links vom Typ „user“
        if (x.profile_id && (x.profile_name || x.profile_username)) users.push({ pk: String(x.profile_id), username: String(x.profile_name || x.profile_username) });
        if (x.type === 'user' && x.id && /^\d+$/.test(String(x.id))) users.push({ pk: String(x.id), username: x.username || '' });
        return true;
      }, 3000);
      if (isFollow && users.length) { const seen = new Set(); const nums = (txt.match(/\d+/g) || []).map(Number).filter((x) => x < 100000); out.push({ ts, users: users.filter((u) => !seen.has(u.pk) && seen.add(u.pk)), nums }); return false; }
      return true;
    });
    return out;
  }
  function handleActivity(text, fname) {
    if (!text) return;
    let n = 0; let found = 0; let first = null;
    for (const part of String(text).split(/\n(?=\{)/)) {
      const j = safeJSON(part.replace(/^for \(;;\);/, ''));
      if (!j) continue;
      if (!first) first = j;
      const ev = extractFollows(j);
      found += ev.reduce((a, e) => a + e.users.length, 0);
      n += recordFollows(ev);
    }
    S.actStats.reqs++; S.actStats.last = Date.now(); S.actStats.lastName = fname || '';
    const by = S.actStats.byName || (S.actStats.byName = {});
    const k = (fname || 'ohne Name').slice(0, 80);
    const b = by[k] || (by[k] = { reqs: 0, follows: 0, neu: 0, page: '' });
    b.reqs++; b.follows += found; b.neu += n; b.page = location.pathname.split('/')[1] || '/';
    const sm = S.actStats.samples || (S.actStats.samples = {});
    if (first && !sm[k] && /Activity/i.test(k) && Object.keys(sm).length < 4) sm[k] = skeleton(first);
    persist('actStats');
    if (n) persist('followTimes', 'followNames');
    UI.dirty('waves');
  }
  function recordFollows(evs) {
    const self = ((S.followerTpl && S.followerTpl.profile) || '').toLowerCase();
    let n = 0;
    const es = S.actStats.evStats || (S.actStats.evStats = {});
    for (const ev of evs) {
      const key = ev.ts + ':' + ev.users.length;
      if (!S._seenEv) S._seenEv = new Set();
      if (!S._seenEv.has(key)) {
        S._seenEv.add(key);
        es.events = (es.events || 0) + 1;
        const b = 'u' + Math.min(ev.users.length, 5); es[b] = (es[b] || 0) + 1;
        if (ev.nums && ev.nums.length) { es.withNum = (es.withNum || 0) + 1; es.numSum = (es.numSum || 0) + Math.max(...ev.nums); es.numMax = Math.max(es.numMax || 0, ...ev.nums); }
      }
    }
    for (const ev of evs) for (const x of ev.users) {
      if (self && String(x.username).toLowerCase() === self) continue;
      const id = String(x.pk || x.pk_id || x.id);
      const key = S.users[id] ? id : x.username ? Object.keys(S.users).find((k) => S.users[k].username === x.username) : null;
      const k2 = key || id; // unbekannte Konten auch merken – passen nach dem nächsten Scan
      if (!key && /^\d+$/.test(id)) { S.followNames[id] = x.username || S.followNames[id] || ''; } else if (!key) continue;
      if (!S.followTimes[k2]) n++;
      if (!S.followTimes[k2] || ev.ts < S.followTimes[k2]) S.followTimes[k2] = ev.ts;
    }
    S.actStats.events += n;
    return n;
  }
  // Seite /activity: Erstdaten stecken als JSON im HTML
  let lastActHtml = 0;
  function scanActivityPage() {
    if (!/^\/activity/.test(location.pathname) || Date.now() - lastActHtml < 5000) return;
    lastActHtml = Date.now();
    let n = 0;
    document.querySelectorAll('script[type="application/json"]').forEach((el) => {
      const t = el.textContent || '';
      if (t.length < 200 || !FOLLOW_TXT.test(t)) return;
      const hk = t.length + ':' + t.slice(0, 60);
      if (!S._htmlSeen) S._htmlSeen = new Set();
      if (S._htmlSeen.has(hk)) return; S._htmlSeen.add(hk);
      const j = safeJSON(t); if (!j) return;
      const ev = extractFollows(j);
      S.actStats.htmlFollows = (S.actStats.htmlFollows || 0) + ev.reduce((a, e) => a + e.users.length, 0);
      if (!S.actStats.htmlSample && ev.length) S.actStats.htmlSample = skeleton(j);
      n += recordFollows(ev);
    });
    persist('actStats');
    if (n) { persist('followTimes', 'followNames', 'actStats'); UI.dirty('waves'); }
  }
  // Nur Struktur (Schlüssel und Typen), keine Werte – für die Diagnose
  function skeleton(o, d) {
    d = d || 0;
    if (o == null || d > 8) return null;
    if (Array.isArray(o)) return o.length ? [skeleton(o[0], d + 1), o.length] : [];
    if (typeof o !== 'object') return typeof o === 'string' ? (FOLLOW_TXT.test(o) && o.length < 40 && !/\s/.test(o) ? 's:' + o : 's') : typeof o;
    const r = {}; let i = 0;
    for (const k of Object.keys(o)) { if (i++ > 30) break; r[k] = skeleton(o[k], d + 1); }
    return r;
  }
  function computeWaves() {
    const gap = (S.settings.waveGap || 15) * 60e3, min = S.settings.waveMin || 5;
    const arr = Object.entries(S.followTimes).sort((a, b) => a[1] - b[1]);
    const waves = []; let cur = [];
    const flush = () => { if (cur.length >= min) waves.push({ ids: cur.map((x) => x[0]), from: cur[0][1], to: cur[cur.length - 1][1] }); cur = []; };
    for (const e of arr) { if (cur.length && e[1] - cur[cur.length - 1][1] > gap) flush(); cur.push(e); }
    flush();
    for (const w of waves) {
      w.inList = w.ids.filter((id) => S.users[id]).length;
      const sc = w.ids.filter((id) => S.users[id]).map((id) => score(S.users[id]).s);
      w.avg = sc.length ? Math.round(sc.reduce((a, b) => a + b, 0) / sc.length) : null;
      w.sus = sc.filter((x) => x >= S.settings.threshold).length;
      w.done = w.ids.filter((id) => S.users[id] && isDone(id)).length;
    }
    return waves.reverse();
  }

  /* --------------------------------------------------------- templates */

  function makeTemplate(req, fname) {
    const headers = {};
    for (const [k, v] of Object.entries(req.headers || {})) {
      if (/^(cookie|content-length|host|origin|referer|user-agent)$/.test(k)) continue;
      headers[k] = (k === 'x-fb-lsd' || k === 'x-csrftoken') ? '' : v; // Tokens nicht speichern
    }
    let body = req.body || '';
    const form = !!body && !isJsonBody(body);
    const tokenKeys = [];
    if (form) {
      const p = new URLSearchParams(body);
      for (const k of TOKEN_KEYS) if (p.has(k)) { tokenKeys.push(k); p.delete(k); }
      body = p.toString();
    }
    return { url: req.url, method: req.method || 'POST', headers, body, form, tokenKeys, friendly: fname || '', learnedAt: Date.now() };
  }

  function getVars(tpl) {
    if (tpl.form) return safeJSON(new URLSearchParams(tpl.body).get('variables'));
    if (isJsonBody(tpl.body)) {
      const b = safeJSON(tpl.body);
      if (!b || b.variables == null) return null;
      return typeof b.variables === 'string' ? safeJSON(b.variables) : b.variables;
    }
    try { return safeJSON(new URL(tpl.url).searchParams.get('variables')); } catch (e) { return null; }
  }

  function withVars(tpl, vars) {
    const t = Object.assign({}, tpl);
    if (tpl.form) {
      const p = new URLSearchParams(tpl.body); p.set('variables', JSON.stringify(vars)); t.body = p.toString();
    } else if (isJsonBody(tpl.body)) {
      const b = safeJSON(tpl.body);
      b.variables = typeof b.variables === 'string' ? JSON.stringify(vars) : vars;
      t.body = JSON.stringify(b);
    } else {
      const u = new URL(tpl.url); u.searchParams.set('variables', JSON.stringify(vars)); t.url = u.toString();
    }
    return t;
  }

  async function replay(tpl) {
    if (!origFetch) throw new Error('fetch nicht verfügbar');
    const headers = Object.assign({}, tpl.headers);
    if ('x-csrftoken' in headers) {
      const csrf = getCookie('csrftoken');
      if (csrf) headers['x-csrftoken'] = csrf; else delete headers['x-csrftoken'];
    }
    if ('x-fb-lsd' in headers) {
      if (!S.tokens.lsd) return { ok: false, status: 0, text: '', json: null, notoken: true };
      headers['x-fb-lsd'] = S.tokens.lsd;
    }
    let body = tpl.body;
    if (tpl.form && tpl.tokenKeys && tpl.tokenKeys.length) {
      const p = new URLSearchParams(body);
      for (const k of tpl.tokenKeys) {
        let v = S.tokens[k];
        if (!v && k === 'jazoest' && S.tokens.fb_dtsg) v = jazoest(S.tokens.fb_dtsg);
        if (!v) return { ok: false, status: 0, text: '', json: null, notoken: true };
        p.set(k, v);
      }
      body = p.toString();
    }
    const init = { method: tpl.method || 'POST', headers, credentials: 'include' };
    if (init.method !== 'GET' && init.method !== 'HEAD') init.body = body;
    const res = await origFetch(tpl.url, init);
    const text = await res.text();
    return { ok: res.ok, status: res.status, text, json: parseJSONLoose(text) };
  }

  function hasErrors(j) {
    const check = (x) => x && Array.isArray(x.errors) && x.errors.length > 0 && !x.data;
    return j.__multi ? j.__multi.some(check) : check(j);
  }

  function classify(res) {
    if (res.notoken) return 'notoken';
    const t = (res.text || '').slice(0, 20000).toLowerCase();
    const j = res.json;
    const failish = !res.ok || !!(j && (j.status === 'fail' || hasErrors(j)));
    if (res.status === 429) return 'ratelimit';
    if (failish && /feedback_required|rate.?limit|too many|try again later|wait a few minutes|spam|checkpoint|challenge_required/.test(t)) return 'ratelimit';
    if (res.status === 401 || res.status === 403 || (failish && /login_required|not logged|please log in|csrf/.test(t))) return 'auth';
    if (!res.ok) return 'http';
    if (failish) return 'apierror';
    if (!j) return 'nojson';
    return 'ok';
  }

  /* ------------------------------------------------ follower extraction */

  function isFollowerReq(req, fname) {
    return /follower/i.test(fname) || /\/friendships\/\d+\/followers/i.test(req.url);
  }

  function findUser(node) {
    if (!node || typeof node !== 'object') return null;
    if (typeof node.username === 'string') return node;
    let f = null;
    walk(node, (o) => {
      if (f) return false;
      if (typeof o.username === 'string' && (o.pk != null || o.id != null || o.pk_id != null)) { f = o; return false; }
      return true;
    }, 300);
    return f;
  }

  function normUser(u) {
    if (!u || typeof u.username !== 'string') return null;
    const pk = u.pk != null ? u.pk : (u.pk_id != null ? u.pk_id : null);
    const gid = u.id != null ? u.id : null;
    const id = String(pk != null ? pk : (gid != null ? gid : ''));
    if (!id) return null;
    const pic = u.profile_pic_url || (u.hd_profile_pic_versions && u.hd_profile_pic_versions[0] && u.hd_profile_pic_versions[0].url) || '';
    let bio = null;
    if (typeof u.biography === 'string') bio = u.biography;
    else if (u.text_app_biography && typeof u.text_app_biography === 'object') {
      const parts = [];
      walk(u.text_app_biography, (o) => { if (typeof o.plaintext === 'string') parts.push(o.plaintext); return true; }, 500);
      bio = parts.join('');
    }
    const fs = u.friendship_status || null;
    const out = {
      id,
      pk: pk != null ? String(pk) : null,
      gid: gid != null ? String(gid) : null,
      username: u.username,
      name: u.full_name || '',
      pic,
      anonPic: u.has_anonymous_profile_picture === true || (!!pic && DEFAULT_PIC_RE.test(pic)) || ('profile_pic_url' in u && !u.profile_pic_url),
      verified: !!(u.is_verified || u.text_post_app_is_verified),
      private: !!(u.text_post_app_is_private != null ? u.text_post_app_is_private : u.is_private),
      followers: num(u.follower_count),
      following: num(u.following_count),
      posts: num(u.text_post_app_thread_count != null ? u.text_post_app_thread_count : u.thread_count),
      bio,
      links: Array.isArray(u.bio_links) ? u.bio_links.length : null,
      iFollow: fs ? !!fs.following : null,
    };
    return out;
  }

  function extractPage(json) {
    const roots = json && json.__multi ? json.__multi : [json];
    const raw = [];
    let cursor = null; let hasNext = null; let mode = null;
    for (const r of roots) {
      if (!r || typeof r !== 'object') continue;
      if (Array.isArray(r.users)) {
        raw.push(...r.users);
        mode = 'rest';
        if (r.next_max_id != null && r.next_max_id !== '') { cursor = String(r.next_max_id); hasNext = true; } else hasNext = false;
        continue;
      }
      walk(r, (o) => {
        if (Array.isArray(o.edges) && (o.page_info || o.pageInfo)) {
          const pi = o.page_info || o.pageInfo;
          for (const e of o.edges) { const u = findUser(e && (e.node || e)); if (u) raw.push(u); }
          const c = pi.end_cursor != null ? pi.end_cursor : pi.endCursor;
          const h = pi.has_next_page != null ? pi.has_next_page : pi.hasNextPage;
          if (c != null) cursor = c;
          if (h != null) hasNext = !!h;
          mode = 'relay';
          return false;
        }
        return true;
      });
    }
    const users = raw.map(normUser).filter(Boolean);
    return { users, cursor, hasNext, mode };
  }

  function mergeUsers(list, seenSet) {
    const now = Date.now();
    let added = 0;
    for (const nu of list) {
      if (!nu) continue;
      const old = S.users[nu.id];
      if (old) {
        for (const k of Object.keys(nu)) if (nu[k] !== null && nu[k] !== undefined) old[k] = nu[k];
        old.gone = false;
      } else {
        nu.firstSeen = now; nu.gone = false;
        S.users[nu.id] = nu;
        added++;
      }
      if (seenSet) seenSet.add(nu.id);
    }
    persist('users');
    UI.dirty('table');
    return added;
  }

  function detectPaging(tpl, page) {
    if (page.mode === 'rest') return { mode: 'rest', key: 'max_id', hasKey: true };
    const vars = getVars(tpl);
    if (!vars || typeof vars !== 'object') return { mode: 'relay', key: 'after', hasKey: false };
    const key = ['after', 'cursor', 'end_cursor', 'max_id'].find((k) => Object.prototype.hasOwnProperty.call(vars, k));
    return { mode: 'relay', key: key || 'after', hasKey: !!key };
  }

  function handleFollowerResponse(req, fname, text, manual) {
    const json = parseJSONLoose(text);
    if (!json) return false;
    const page = extractPage(json);
    if (!page.users.length) return false;
    const prof = currentProfile();
    const cur = S.followerTpl;
    if (!manual && cur && cur.profile && prof && prof !== cur.profile) {
      if (!S.warnedOtherProfile) {
        log('Follower-Liste von @' + prof + ' ignoriert (gelernt ist @' + cur.profile + ').', 'warn');
        S.warnedOtherProfile = true;
      }
      return false;
    }
    mergeUsers(page.users);
    const tpl = makeTemplate(req, fname);
    tpl.profile = prof || (cur && cur.profile) || null;
    tpl.paging = detectPaging(tpl, page);
    const curPaging = !!(cur && cur.paging && cur.paging.hasKey);
    const better = manual || !cur
      || (tpl.paging.hasKey && !curPaging)
      || (cur.friendly === tpl.friendly && cur.url === tpl.url && (tpl.paging.hasKey || !curPaging));
    if (better) {
      const isNew = !cur || manual || cur.friendly !== tpl.friendly || curPaging !== tpl.paging.hasKey;
      S.followerTpl = tpl;
      persist('followerTpl');
      if (isNew) {
        log('Follower-Abfrage gelernt (' + (tpl.friendly || shortUrl(tpl.url)) + ')' +
          (tpl.paging.hasKey ? ' – bereit zum Scannen.' : ' – Blättern noch unklar, bitte in der Liste weiter nach unten scrollen.'), 'ok');
      }
    }
    return true;
  }

  function buildFollowerReq(tpl, cursor) {
    const pg = tpl.paging || {};
    if (pg.mode === 'rest') {
      const u = new URL(tpl.url);
      if (cursor) u.searchParams.set('max_id', cursor); else u.searchParams.delete('max_id');
      return Object.assign({}, tpl, { url: u.toString() });
    }
    const vars = getVars(tpl);
    if (!vars || typeof vars !== 'object') return tpl;
    const key = pg.key || 'after';
    if (cursor) vars[key] = cursor;
    else if (Object.prototype.hasOwnProperty.call(vars, key)) vars[key] = null;
    return withVars(tpl, vars);
  }

  /* ------------------------------------------------------------ scoring */

  function looksRandom(username) {
    const letters = username.toLowerCase().replace(/[^a-z]/g, '');
    if (letters.length < 6) return false;
    const vowels = (letters.match(/[aeiouy]/g) || []).length;
    return vowels / letters.length < 0.2 || /[bcdfghjklmnpqrstvwxz]{5,}/.test(letters);
  }

  function translit(s, umlautAsE) {
    let t = String(s || '').toLowerCase();
    t = umlautAsE ? t.replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue') : t.replace(/ä/g, 'a').replace(/ö/g, 'o').replace(/ü/g, 'u');
    return t.replace(/ß/g, 'ss').normalize('NFD').replace(/[̀-ͯ]/g, '');
  }

  // „Max Mustermann“ ↔ max.mustermann / maxmustermann / max_mustermann – typisches Muster von Bot-Farmen
  function nameSchema(u) {
    const parts = (u.name || '').trim().split(/\s+/);
    if (parts.length !== 2 || !parts.every((p) => /^\p{Lu}\p{Ll}+(-\p{Lu}\p{Ll}+)?$/u.test(p))) return false;
    const un = (u.username || '').toLowerCase().replace(/[._\d]/g, '');
    return [true, false].some((e) => translit(parts.join(''), e).replace(/[^a-z]/g, '') === translit(un, e).replace(/[^a-z]/g, ''));
  }

  function wordList(str) {
    return String(str || '').split(/[,\n;]+/).map((x) => x.trim().toLowerCase()).filter((x) => x.length >= 2);
  }

  function score(u) {
    const st = S.settings;
    if (u.verified) return { s: 0, r: ['verifiziert'] };
    if (u.iFollow) return { s: 0, r: ['du folgst zurück'] };
    const text = ((u.username || '') + ' ' + (u.name || '') + ' ' + (u.bio || '')).toLowerCase();
    const prot = wordList(st.protectWords).find((w) => text.includes(w));
    if (prot) return { s: 0, r: ['Schutz-Wort „' + prot + '“'] };
    if (st.protectPrivate && u.private) return { s: 0, r: ['privat (geschützt)'] };
    if (st.protectFollowersOn && u.followers != null && u.followers >= st.protectFollowers) return { s: 0, r: ['ab ' + st.protectFollowers + ' Follower geschützt'] };

    const scale = (STRICT[st.strict] || STRICT.ausgewogen).scale;
    const w = (k) => Math.round((st.weights[k] != null ? st.weights[k] : DEFAULT_W[k]) * scale);
    const r = [];
    let s = 0;
    const add = (k, label, f) => { const v = Math.round(w(k) * (f || 1)); if (v > 0) { s += v; r.push(label); } };
    const name = u.username || '';
    const digits = (name.match(/\d/g) || []).length;
    if (u.anonPic) add('noPic', 'kein Bild');
    if (/\d{4,}$/.test(name)) add('digitsEnd', 'Ziffern hinten');
    else if (digits >= 4) add('digitsMany', digits + ' Ziffern');
    if (/^\d{3,}/.test(name)) add('digitsStart', 'Ziffern vorne');
    if (looksRandom(name)) add('randomName', 'Zufallsname');
    if (!u.name) add('noName', 'kein Name');
    else if (nameSchema(u)) add('nameSchema', 'Vorname.Nachname');
    if (u.posts === 0) add('noPosts', 'keine Posts');
    if (u.posts === 0 && u.replies === 0) add('noReplies', 'keine Antworten');
    if (u.followers != null) {
      if (u.followers === 0) add('followers0', '0 Follower');
      else if (u.followers < 5) add('followersFew', '<5 Follower');
      if (u.following != null && u.following > 300 && u.followers * 20 < u.following) add('followsMany', 'folgt vielen');
    }
    if (u.bio === '') add('bioEmpty', 'Bio leer', u.links === 0 ? 1 : 0.5);
    // Bei privaten Profilen ist unklar, ob Threads den Link nur ausblendet – dort zählt es nicht
    if (u.ig === '' && !u.private) add('noIg', 'kein Instagram');
    const custom = wordList(st.spamWords);
    if (SPAM_RE.test(text) || custom.some((x) => text.includes(x))) add('spam', 'Spam');
    if (u.private) {
      add('private', 'privat');
      const empty = u.posts === 0 || u.posts == null; // bei privaten Konten sind Beiträge meist nicht sichtbar
      if (empty && u.followers != null && u.followers < 5) add('privateEmpty', 'privat & leer');
      else if (u.posts === 0) add('privateEmpty', 'privat, 0 Posts', 0.67);
    } else if (u.postsHidden) { r.push('Posts unsichtbar'); }
    if (!u.checkedAt) r.push('ungeprüft');
    s = Math.min(100, s);
    if (st.protectIg && u.ig && s >= st.threshold) { s = Math.max(0, st.threshold - 1); r.unshift('IG → manuell prüfen'); }
    return { s, r };
  }


  /* ---------------------------------------------- profile check (enrich) */

  // Liest die öffentliche Profilseite (dieselbe, die du im Browser siehst) – keine interne API.
  function parseProfileHtml(html, username) {
    const re = /<script type="application\/json"[^>]*>([\s\S]*?)<\/script>/g;
    const uname = String(username).toLowerCase();
    let m; let user = null; let posts = null; let lastPost = null; let hidden = false;
    while ((m = re.exec(html))) {
      const txt = m[1];
      const isProfile = !user && txt.includes('follower_count') && txt.toLowerCase().includes('"username":"' + uname + '"');
      const isThreads = txt.includes('ProfileThreadsTab');
      if (!isProfile && !isThreads) continue;
      const j = safeJSON(txt);
      if (!j) continue;
      if (isProfile) {
        walk(j, (o) => {
          if (user) return false;
          if (typeof o.username === 'string' && o.username.toLowerCase() === uname && 'follower_count' in o) { user = o; return false; }
          return true;
        });
      }
      if (isThreads) {
        walk(j, (o) => {
          if (o.mediaData && Array.isArray(o.mediaData.edges)) posts = (posts || 0) + o.mediaData.edges.length;
          if (Array.isArray(o.errors) && o.errors.some((e) => e && Array.isArray(e.path) && e.path.includes('mediaData'))) hidden = true;
          if (typeof o.taken_at === 'number') lastPost = Math.max(lastPost || 0, o.taken_at * 1000);
          return true;
        });
      }
    }
    // Instagram-Symbol im Profilkopf: <a href="https://www.instagram.com/<name>/" … target="_blank">
    let ig = null;
    if (user) {
      const m2 = html.match(/href="https:\/\/www\.instagram\.com\/([A-Za-z0-9._]{1,30})\/?"[^>]*target="_blank"/);
      ig = m2 && !/^(threads|accounts|oauth|explore|about|legal|developer|p|reel)$/i.test(m2[1]) ? m2[1] : '';
    }
    return { user, posts, lastPost, hidden, ig };
  }

  // Antworten-Tab (/@name/replies): zählt Einträge der ersten Seite. null = nicht erkennbar.
  function parseRepliesHtml(html) {
    const re = /<script type="application\/json"[^>]*>([\s\S]*?)<\/script>/g;
    let m; let n = null;
    while ((m = re.exec(html))) {
      const txt = m[1];
      if (!txt.includes('mediaData') || txt.includes('ProfileThreadsTab')) continue;
      const j = safeJSON(txt);
      if (!j) continue;
      walk(j, (o) => { if (o.mediaData && Array.isArray(o.mediaData.edges)) n = (n || 0) + o.mediaData.edges.length; return true; });
    }
    return n;
  }

  async function fetchReplies(username) {
    try {
      const res = await origFetch('/@' + encodeURIComponent(username) + '/replies', {
        credentials: 'include', headers: { accept: 'text/html,application/xhtml+xml' },
      });
      if (!res.ok) return null;
      return parseRepliesHtml(await res.text());
    } catch (e) { return null; }
  }

  async function fetchProfile(username) {
    const res = await origFetch('/@' + encodeURIComponent(username), {
      credentials: 'include', headers: { accept: 'text/html,application/xhtml+xml' },
    });
    if (res.status === 429) return { rate: true, status: 429 };
    if (!res.ok) return { error: true, status: res.status };
    return parseProfileHtml(await res.text(), username);
  }

  async function sleepUnless(ms, stopFn) {
    const end = Date.now() + ms;
    while (Date.now() < end && !stopFn()) await sleep(500);
  }

  async function checkProfiles(onlyIds) {
    if (S.checking) return;
    S.checking = true; S.stopCheck = false;
    const st = S.settings;
    const maxAge = 14 * 864e5;
    let skipped = 0;
    const ids = (onlyIds || Object.keys(S.users)).filter((id) => {
      const u = S.users[id];
      if (!u || isDone(id) || u.verified || u.iFollow) return false;
      if (onlyIds) return true;
      if (u.gone || (u.checkedAt && Date.now() - u.checkedAt <= maxAge)) return false;
      // Eindeutige Bots (Score ≥ 80 schon ohne Prüfung) brauchen keinen Seitenabruf
      if (st.skipClear && score(u).s >= 80) { skipped++; return false; }
      return true;
    });
    ids.sort((a, b) => score(S.users[b]).s - score(S.users[a]).s);
    const lim = Math.max(10, st.checkLimit || 300);
    const later = onlyIds ? 0 : Math.max(0, ids.length - lim);
    if (later) ids.length = lim;
    const total = ids.length;
    let done = 0; let ok = 0; let errs = 0; let pauseUntil = 0; let aborted = false;
    const t0 = Date.now();

    const handle = (u, r) => {
      if (r.error || !r.user) {
        errs++;
        u.checkFail = (u.checkFail || 0) + 1;
        if (errs >= 8 && errs > done / 2) { aborted = true; log('Profil-Prüfung: zu viele Fehler (HTTP ' + (r.status || '?') + ') – abgebrochen.', 'err'); }
        return;
      }
      const nu = normUser(r.user);
      if (nu) for (const k of Object.keys(nu)) if (k !== 'id' && nu[k] !== null && nu[k] !== undefined) u[k] = nu[k];
      if (r.posts !== null) u.posts = r.posts;
      u.postsHidden = !!r.hidden && r.posts === null;
      if (r.lastPost) u.lastPost = r.lastPost;
      if (typeof r.replies === 'number') u.replies = r.replies;
      if (r.ig !== null && r.ig !== undefined) u.ig = r.ig; // '' = kein Instagram verknüpft
      u.checkedAt = Date.now();
      u.checkFail = 0;
      ok++;
    };

    const worker = async () => {
      while (ids.length && !S.stopCheck && !aborted) {
        if (Date.now() < pauseUntil) { await sleepUnless(pauseUntil - Date.now(), () => S.stopCheck); continue; }
        const id = ids.shift();
        const u = S.users[id];
        let r;
        try { r = await fetchProfile(u.username); } catch (e) { r = { error: true, status: 0 }; }
        if (r.rate) {
          ids.unshift(id); // später nochmal
          if (Date.now() >= pauseUntil) { pauseUntil = Date.now() + 10 * 60e3; log('Meta bremst beim Profil-Prüfen – 10 Min. Pause, danach geht es weiter.', 'warn'); }
          continue;
        }
        // Nur bei öffentlichen Konten ohne Posts lohnt der zweite Abruf
        if (r.user && r.posts === 0 && !r.user.text_post_app_is_private && !r.user.is_private) {
          await sleep(rand(0.4, 0.9) * 1000);
          r.replies = await fetchReplies(u.username);
        }
        handle(u, r);
        done++;
        const rate = done / Math.max(1, (Date.now() - t0) / 60000);
        const rest = Math.round((total - done) / Math.max(rate, 1));
        S.checkInfo = 'Profile prüfen: ' + done + '/' + total + ' · ' + Math.round(rate) + '/Min. · noch ca. ' + rest + ' Min.';
        persist('users');
        UI.dirty('bar', 'table');
        await sleep(rand(0.6, 1.4) * Math.max(0.2, st.checkDelay) * 1000);
      }
    };

    const n = Math.min(Math.max(1, Math.round(st.checkParallel || 1)), 6, Math.max(1, total));
    await Promise.all(Array.from({ length: n }, (_, k) => sleep(k * 300).then(worker)));

    S.checking = false; S.checkInfo = '';
    persist('users');
    if (!onlyIds) setTimeout(autopilotEnqueue, 1000);
    if (total > 1 || errs) {
      log('Profil-Prüfung: ' + ok + ' geprüft' + (skipped ? ', ' + skipped + ' eindeutige übersprungen' : '') +
        (errs ? ', ' + errs + ' nicht abrufbar' : '') + ' · ' + countSuspicious() + ' verdächtig.' +
        (later ? ' ' + later + ' weitere warten – nach dem Blocken erneut „Profile prüfen“.' : ''), ok ? 'ok' : 'warn');
    }
    UI.dirty('bar', 'table');
  }


  function isDone(id) { return !!S.blocked[id] || !!S.removed[id] || S.whitelist.has(id); }

  function filteredRows() {
    const th = S.settings.threshold;
    const F = S.filter;
    const qset = new Set(S.queue);
    const q = F.q.trim().toLowerCase().replace(/^@/, '');
    const rows = [];
    for (const id of Object.keys(S.users)) {
      const u = S.users[id];
      if (S.waveFilter && !S.waveFilter.has(id)) continue;
      if (!F.showDone && (isDone(id) || u.gone)) continue;
      const sc = score(u);
      if (!S.waveFilter && F.onlySus && sc.s < th && !qset.has(id)) continue;
      if (F.onlyNew && !(u.firstSeen > S.prevScanTs)) continue;
      if (q && !(u.username.toLowerCase().includes(q) || (u.name || '').toLowerCase().includes(q))) continue;
      rows.push([u, sc]);
    }
    rows.sort((a, b) => b[1].s - a[1].s || a[0].username.localeCompare(b[0].username));
    return rows;
  }

  function countSuspicious() {
    let n = 0;
    for (const id of Object.keys(S.users)) {
      const u = S.users[id];
      if (!u.gone && !isDone(id) && score(u).s >= S.settings.threshold) n++;
    }
    return n;
  }

  /* -------------------------------------------------------------- scan */

  async function scan(cont, batchOverride) {
    if (S.scanning) return;
    if (!S.followerTpl) { log('Erst Lernschritt 1: Follower-Liste deines Profils öffnen und etwas scrollen.', 'warn'); return; }
    S.scanning = true; S.stopScan = false; S.scanInfo = 'Scan startet …';
    UI.dirty('bar');
    const seen = new Set();
    const scanStart = Date.now();
    let cursor = cont && S.scanCursor ? S.scanCursor : null; let pages = 0; let complete = false; let added = 0; let batchFull = false;
    let abortReason = ''; let retries = 0; let tokenWaits = 0;
    const batch = Math.max(50, batchOverride || S.settings.scanBatch || 1000);
    const prevCount = cont && S.lastScan ? (S.lastScan.count || 0) : 0; // Fortsetzung: weiterzählen
    try {
      while (!S.stopScan) {
        let res;
        try { res = await replay(buildFollowerReq(S.followerTpl, cursor)); } catch (e) { res = { ok: false, status: 0, text: String(e), json: null }; }
        const c = classify(res);
        if (c === 'notoken') {
          if (++tokenWaits > 20) { abortReason = 'keine Sitzungs-Tokens – Seite neu laden'; break; }
          S.scanInfo = 'Warte auf Sitzungs-Tokens …'; UI.dirty('bar'); await sleep(3000); continue;
        }
        if (c === 'ratelimit') { abortReason = 'Meta bremst (HTTP ' + res.status + ')'; break; }
        if (c === 'auth') { abortReason = 'Sitzung ungültig (HTTP ' + res.status + ') – Seite neu laden'; break; }
        if (c !== 'ok') {
          // Kurzzeitige Fehler: bis zu 3 Versuche mit wachsender Pause
          if (++retries <= 3) {
            const wait = [5, 15, 45][retries - 1];
            log('Scan: Seite ' + (pages + 1) + ' fehlgeschlagen (' + c + ', HTTP ' + res.status + ') – neuer Versuch in ' + wait + ' s.', 'warn');
            S.scanInfo = 'Seite ' + (pages + 1) + ': neuer Versuch in ' + wait + ' s …'; UI.dirty('bar');
            await sleep(wait * 1000);
            continue;
          }
          abortReason = c + ', HTTP ' + res.status;
          break;
        }
        retries = 0; tokenWaits = 0;
        const pg = extractPage(res.json);
        const before = seen.size;
        added += mergeUsers(pg.users, seen);
        pages++;
        S.scanInfo = 'Seite ' + pages + ' · ' + seen.size + ' Follower geladen';
        UI.dirty('bar');
        if (seen.size === before) {
          if (pages === 1) log('Die Antwort enthielt keine Follower – Lernschritt 1 wiederholen.', 'warn');
          else abortReason = 'Blättern liefert nur Bekanntes – Follower-Abfrage evtl. neu lernen';
          break;
        }
        if (!pg.hasNext || !pg.cursor) { complete = true; break; }
        if (pg.cursor === cursor) { abortReason = 'Blättern hängt (gleicher Cursor)'; break; }
        cursor = pg.cursor;
        if (seen.size >= batch) { batchFull = true; break; }
        await sleep(rand(1500, 3500));
      }
    } catch (e) {
      abortReason = e.message;
    }
    // Abbruch: Stand und Fortsetzungspunkt sichtbar speichern statt alte Anzeige stehen zu lassen
    if (!complete && !batchFull && !S.stopScan && (abortReason || seen.size)) {
      if (cursor) { S.scanCursor = cursor; persist('scanCursor'); }
      S.lastScan = { ts: scanStart, count: prevCount + seen.size, partial: true, error: abortReason || 'unbekannt' };
      persist('lastScan', 'users');
      log('Scan abgebrochen nach ' + seen.size + ' Followern (Seite ' + (pages + 1) + '): ' + (abortReason || 'unbekannt') +
        (cursor ? '. Mit „Weiter laden“ an dieser Stelle fortsetzen.' : '.'), 'err');
      if (seen.size && S.settings.autoCheck) setTimeout(() => checkProfiles(), 1500);
    }
    if (batchFull) {
      S.scanCursor = cursor; persist('scanCursor', 'users');
      S.lastScan = { ts: scanStart, count: prevCount + seen.size, partial: true }; persist('lastScan');
      log('Scan: ' + seen.size + ' Follower geladen (Block à ' + batch + '), ' + added + ' neu, ' + countSuspicious() + ' verdächtig. Weitere mit „Nächste ' + batch + ' laden“.', 'ok');
      if (S.settings.autoCheck) setTimeout(() => checkProfiles(), 1500);
    }
    if (complete) S.scanCursor = null, persist('scanCursor');
    if (complete && !cont) {
      const stillThere = [];
      for (const id of Object.keys(S.users)) {
        const u = S.users[id];
        if (!seen.has(id)) u.gone = true;
        else if (S.blocked[id]) stillThere.push(u.username);
      }
      if (stillThere.length) {
        log(stillThere.length + ' als blockiert markierte Konten folgen dir noch (z. B. @' + stillThere.slice(0, 3).join(', @') +
          '). Block-Aktion ggf. neu lernen.', 'warn');
      }
      S.prevScanTs = S.lastScan ? S.lastScan.ts : 0;
      S.lastScan = { ts: scanStart, count: seen.size };
      persist('users', 'lastScan', 'prevScanTs');
      log('Scan fertig: ' + seen.size + ' Follower, ' + added + ' neu, ' + countSuspicious() + ' verdächtig.', 'ok');
      if (S.settings.autoCheck) setTimeout(() => checkProfiles(), 1500);
    } else if (complete && cont) {
      S.lastScan = { ts: scanStart, count: prevCount + seen.size }; persist('lastScan');
      log('Scan: Ende der Follower-Liste erreicht (' + seen.size + ' in diesem Block, ' + added + ' neu).', 'ok');
      if (S.settings.autoCheck) setTimeout(() => checkProfiles(), 1500);
    } else if (S.stopScan) {
      if (cursor && !complete) { S.scanCursor = cursor; persist('scanCursor'); }
      S.lastScan = { ts: scanStart, count: prevCount + seen.size, partial: true, error: 'von dir gestoppt' }; persist('lastScan');
      log('Scan gestoppt nach ' + seen.size + ' Followern.', 'warn');
    }
    S.scanning = false; S.scanInfo = '';
    if (!S.settings.autoCheck) setTimeout(autopilotEnqueue, 1000);
    UI.dirty('bar', 'table', 'setup');
  }

  /* -------------------------------------------------------- block learn */

  function isRemoveReq(req, fname) {
    if ((req.method || 'GET') === 'GET') return false;
    return /remove.?follower|removefollower|remove_follower/i.test(fname + ' ' + req.url);
  }

  function isBlockReq(req, fname) {
    if ((req.method || 'GET') === 'GET') return false;
    const s = (fname + ' ' + req.url).toLowerCase();
    return /block/.test(s) && !/unblock|blocked_?(list|accounts|users)|blocklist|blocking_?status|block_?status/.test(s);
  }

  function idHaystack(tpl) {
    let path = '';
    try { path = decodeURIComponent(new URL(tpl.url).pathname); } catch (e) { /* ignore */ }
    const vars = getVars(tpl);
    let extra = '';
    if (tpl.form) {
      for (const [k, v] of new URLSearchParams(tpl.body)) if (!META_PARAM_RE.test(k)) extra += k + '=' + v + '\n';
    } else if (isJsonBody(tpl.body) && !vars) {
      extra = tpl.body;
    }
    return path + '\n' + (vars ? JSON.stringify(vars) : '') + '\n' + extra;
  }

  function containsId(hay, v) {
    return new RegExp('(^|\\D)' + String(v).replace(/[^\w]/g, '\\$&') + '(?!\\d)').test(hay);
  }

  function replaceId(s, v) {
    if (!s) return s;
    return s.replace(new RegExp('(^|\\D)' + String(v).replace(/[^\w]/g, '\\$&') + '(?!\\d)', 'g'), '$1' + PH);
  }

  // Ersetzt die Ziel-ID in den *dekodierten* Werten (URL-Kodierung wie %22 würde sonst die Ziffern-Grenze stören).
  function placeTarget(tpl, value) {
    const t = Object.assign({}, tpl);
    try {
      const u = new URL(tpl.url);
      u.pathname = replaceId(decodeURIComponent(u.pathname), value);
      const q = new URLSearchParams();
      for (const [k, v] of u.searchParams) q.append(k, META_PARAM_RE.test(k) && k !== 'variables' ? v : replaceId(v, value));
      u.search = q.toString();
      t.url = u.toString().split(encodeURIComponent(PH)).join(PH);
    } catch (e) { t.url = replaceId(tpl.url, value); }
    if (tpl.form) {
      const p = new URLSearchParams();
      for (const [k, v] of new URLSearchParams(tpl.body)) p.append(k, META_PARAM_RE.test(k) && k !== 'variables' ? v : replaceId(v, value));
      t.body = p.toString();
    } else {
      t.body = replaceId(tpl.body, value);
    }
    return t;
  }

  function findTarget(tpl, manual) {
    const hay = idHaystack(tpl);
    const own = getCookie('ds_user_id');
    const hits = new Map();
    for (const id of Object.keys(S.users)) {
      const u = S.users[id];
      for (const f of ['pk', 'gid']) {
        const v = u[f];
        if (v && v !== own && containsId(hay, v)) { hits.set(id, { userId: id, field: f, value: v, username: u.username }); break; }
      }
    }
    if (hits.size === 1) return [...hits.values()][0];
    const cands = [...new Set(hay.match(/\d{6,21}/g) || [])].filter((x) => x !== own);
    if (hits.size === 0 && cands.length === 1) return { userId: null, field: 'pk', value: cands[0], username: null };
    if (manual && cands.length) {
      const pick = W.prompt('Welche ID gehört zum blockierten Konto?\n' + cands.join('\n'), cands[0]);
      if (pick && cands.includes(pick.trim())) {
        const v = pick.trim();
        const hit = [...hits.values()].find((h) => h.value === v);
        return hit || { userId: null, field: 'pk', value: v, username: null };
      }
    }
    return null;
  }

  // Lernen einer Aktion: 'block' (Blockieren) oder 'remove' (Follower entfernen)
  const ACT = {
    block: { tpl: 'blockTpl', done: 'blocked', issue: 'blockIssue', step: 2, noun: 'Block', verb: 'blockieren', menu: 'Blockieren', okMsg: '✓ Block-Aktion gelernt! Öffne das Panel und blocke den Rest.' },
    remove: { tpl: 'removeTpl', done: 'removed', issue: 'removeIssue', step: 3, noun: 'Entfernen', verb: 'als Follower entfernen', menu: 'Follower entfernen', okMsg: '✓ „Follower entfernen“ gelernt! In der Liste gibt es jetzt den Button „Entfernen“.' },
  };

  function handleActionRequest(req, fname, status, text, manual, kind) {
    const A = ACT[kind || 'block'];
    if (status < 200 || status >= 300) return false;
    const res = { ok: true, status, text, json: parseJSONLoose(text) };
    const issue = (reason) => { S[A.issue] = { reason, at: Date.now() }; persist(A.issue); UI.dirty('setup'); };
    if (!manual && classify(res) !== 'ok') {
      log(A.noun + '-Anfrage erkannt, aber die Antwort war ein Fehler – nicht gelernt.', 'warn');
      issue('Threads hat beim ' + (kind === 'remove' ? 'Entfernen' : 'Blocken') + ' einen Fehler gemeldet. Bitte nochmal versuchen – oder ein anderes Konto nehmen.');
      return false;
    }
    const raw = makeTemplate(req, fname);
    const found = findTarget(raw, manual);
    if (!found) {
      log(A.noun + '-Aktion erkannt, aber das Zielkonto ist unklar.', 'warn');
      issue(Object.keys(S.users).length
        ? A.noun + ' erkannt, aber das Konto steht nicht in deiner gescannten Follower-Liste. Nimm ein Konto aus der Liste (Button „Testkonto öffnen“).'
        : A.noun + ' erkannt, aber es wurde noch nicht gescannt. Erst „Follower scannen“, dann ein Konto aus der Liste ' + A.verb + '.');
      return false;
    }
    const tpl = placeTarget(raw, found.value);
    if (!(tpl.url + tpl.body).includes(PH)) { log(A.noun + '-Aktion: Ziel-ID nicht ersetzbar – nicht gelernt.', 'err'); issue(A.noun + ' erkannt, aber nicht auswertbar. Bitte „Diagnose-Info kopieren“ und als Issue melden.'); return false; }
    tpl.idField = found.field;
    tpl.sample = found.username ? '@' + found.username : found.value;
    S[A.tpl] = tpl;
    persist(A.tpl);
    if (found.userId) {
      S[A.done][found.userId] = Date.now();
      S.queue = S.queue.filter((x) => x !== found.userId);
      delete S.queueAct[found.userId];
      persist(A.done, 'queue', 'queueAct');
    }
    log(A.noun + '-Aktion gelernt (' + (tpl.friendly || shortUrl(tpl.url)) + ') – Testkonto ' + tpl.sample + '.', 'ok');
    S[A.issue] = null; persist(A.issue);
    if (S.pendingTest && (S.pendingTest.kind || 'block') === kind) { S.pendingTest = null; persist('pendingTest'); }
    if (S.showPick === kind) S.showPick = false;
    UI.flashHint(A.okMsg);
    UI.dirty('setup', 'table', 'queue');
    return true;
  }

  function handleBlockRequest(req, fname, status, text, manual) { return handleActionRequest(req, fname, status, text, manual, 'block'); }


  function pickTestAccount() {
    let best = null; let bestS = -1;
    for (const id of Object.keys(S.users)) {
      const u = S.users[id];
      if (u.gone || isDone(id) || S.queue.includes(id)) continue;
      const sc = score(u).s + (u.checkedAt ? 5 : 0);
      if (sc > bestS) { best = u; bestS = sc; }
    }
    return best && score(best).s >= Math.min(80, S.settings.threshold + 20) ? best : (best && score(best).s >= S.settings.threshold ? best : null);
  }

  function fillTarget(tpl, u) {
    const v = String((tpl.idField && u[tpl.idField]) || u.pk || u.id);
    return Object.assign({}, tpl, { url: tpl.url.split(PH).join(v), body: (tpl.body || '').split(PH).join(v) });
  }

  /* -------------------------------------------------------------- queue */

  function rollDay() {
    if (S.stats.day !== today()) { S.stats = { day: today(), count: 0 }; persist('stats'); }
  }

  function enqueue(ids, front, action) {
    let n = 0;
    const qset = new Set(S.queue);
    const list = front ? [...ids].reverse() : ids;
    for (const id of list) {
      if (isDone(id) || qset.has(id)) continue;
      if (front) S.queue.unshift(id); else S.queue.push(id);
      if (action === 'remove') S.queueAct[id] = 'remove'; else delete S.queueAct[id];
      qset.add(id); n++;
    }
    persist('queue', 'queueAct');
    UI.dirty('queue', 'table');
    return n;
  }

  function startQueue() {
    const needRemove = S.queue.some((id) => S.queueAct[id] === 'remove');
    const needBlock = S.queue.some((id) => S.queueAct[id] !== 'remove');
    if (needBlock && !S.blockTpl) { log('Erst Lernschritt 2: einen Bot einmal per Hand blockieren.', 'warn'); return; }
    if (needRemove && !S.removeTpl) { log('Erst Lernschritt 3: einmal ein Konto per Hand als Follower entfernen.', 'warn'); return; }
    S.queueActive = true;
    persist('queueActive');
    runQueue();
  }

  function pauseQueue() {
    S.queueActive = false; S.running = false;
    clearTimeout(S.resumeTimer);
    persist('queueActive');
    log('Warteschlange pausiert.');
    UI.dirty('queue');
  }

  // Aktive Uhrzeiten (z. B. 8–23 Uhr); über Mitternacht (22–6) funktioniert auch
  function inActiveHours(d) {
    const st = S.settings;
    if (!st.activeOn || st.activeFrom === st.activeTo || S.hoursOverrideDay === today()) return true;
    const h = (d || new Date()).getHours();
    return st.activeFrom < st.activeTo ? (h >= st.activeFrom && h < st.activeTo) : (h >= st.activeFrom || h < st.activeTo);
  }
  function nextActiveStart() {
    const d = new Date(); d.setMinutes(Math.round(rand(2, 25)), 0, 0); d.setHours(S.settings.activeFrom);
    if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
    return d.getTime();
  }
  function newBreakTarget() { S.nextBreakAfter = Math.round(rand(20, 40)); S.sinceBreak = 0; }

  function autopilotEnqueue() {
    const st = S.settings;
    if (!st.autopilot || !S.blockTpl) return 0;
    const qset = new Set(S.queue);
    const ids = Object.keys(S.users).filter((id) => {
      const u = S.users[id];
      return !u.gone && !isDone(id) && !qset.has(id) && score(u).s >= Math.max(st.autopilotScore, st.threshold);
    });
    if (!ids.length) return 0;
    const n = enqueue(ids);
    log('Autopilot: ' + n + ' Konten ab Score ' + st.autopilotScore + ' in die Warteschlange gelegt.', 'ok');
    startQueue();
    return n;
  }

  function scheduleResume(extraMs) {
    clearTimeout(S.resumeTimer);
    if (!S.queueActive || !S.queue.length) return;
    const delay = Math.max(0, S.pausedUntil - Date.now()) + (extraMs || 5000);
    S.resumeTimer = setTimeout(() => { if (S.queueActive && !S.running) runQueue(); }, delay);
  }

  async function waitMs(ms) {
    S.nextAt = Date.now() + ms;
    while (S.running && Date.now() < S.nextAt) { await sleep(500); UI.dirty('queue'); }
    S.nextAt = 0;
  }

  async function runQueue() {
    if (S.running) return;
    S.running = true;
    UI.dirty('queue');
    let errStreak = 0; let tokenWaits = 0; let keepActive = true;
    while (S.running && S.queue.length) {
      if (Date.now() < S.pausedUntil) { log('Pausiert bis ' + fmtTime(S.pausedUntil) + ' – geht dann automatisch weiter.', 'warn'); break; }
      if (!inActiveHours()) {
        S.pausedUntil = nextActiveStart(); S.pauseReason = 'Ruhezeit'; persist('pausedUntil');
        log('Ruhezeit (' + S.settings.activeFrom + '–' + S.settings.activeTo + ' Uhr aktiv) – weiter ab ' + fmtTime(S.pausedUntil) + '.');
        break;
      }
      rollDay();
      if (S.stats.count >= S.settings.dailyLimit && S.limitOverrideDay !== today()) {
        S.pausedUntil = nextMidnight(); S.pauseReason = 'Tageslimit'; persist('pausedUntil');
        log('Tageslimit (' + S.settings.dailyLimit + ') erreicht – weiter ab ' + fmtTime(S.pausedUntil) + '.', 'warn');
        break;
      }
      const id = S.queue[0];
      const u = S.users[id] || { id, pk: id, username: id };
      if (isDone(id)) { S.queue.shift(); persist('queue'); continue; }

      let res;
      const act = S.queueAct[id] === 'remove' ? 'remove' : 'block';
      const actTpl = act === 'remove' ? S.removeTpl : S.blockTpl;
      if (!actTpl) { log('Für „' + (act === 'remove' ? 'Entfernen' : 'Blocken') + '“ fehlt der Lernschritt – Warteschlange gestoppt.', 'warn'); keepActive = false; break; }
      try { res = await replay(fillTarget(actTpl, u)); } catch (e) { res = { ok: false, status: 0, text: String(e), json: null }; }
      const c = classify(res);

      if (c === 'ok') {
        S[act === 'remove' ? 'removed' : 'blocked'][id] = Date.now(); S.queue.shift(); S.stats.count++;
        delete S.queueAct[id]; persist('queueAct', 'removed');
        errStreak = 0; tokenWaits = 0;
        persist('blocked', 'queue', 'stats');
        log((act === 'remove' ? 'Als Follower entfernt: @' : 'Blockiert: @') + u.username, 'ok');
      } else if (c === 'notoken') {
        if (++tokenWaits > 24) { log('Keine Sitzungs-Tokens – bitte die Threads-Seite neu laden.', 'err'); keepActive = false; break; }
        await sleep(5000);
        continue;
      } else if (c === 'ratelimit') {
        S.pausedUntil = Date.now() + 24 * 3600e3; S.pauseReason = 'Meta bremst'; persist('pausedUntil');
        log('Meta bremst (HTTP ' + res.status + ') – automatische Pause bis ' + fmtTime(S.pausedUntil) + '.', 'err');
        break;
      } else if (c === 'auth') {
        log('Sitzung ungültig (HTTP ' + res.status + ') – Seite neu laden, ggf. neu einloggen.', 'err');
        keepActive = false;
        break;
      } else {
        errStreak++;
        S.failed[id] = (S.failed[id] || 0) + 1;
        log('Fehler beim Blocken von @' + u.username + ' (' + c + ', HTTP ' + res.status + ').', 'err');
        if (S.failed[id] >= 2) { S.queue.shift(); log('@' + u.username + ' nach 2 Fehlversuchen übersprungen.', 'warn'); }
        persist('failed', 'queue');
        if (errStreak >= 3) {
          log('3 Fehler in Folge – Warteschlange gestoppt. Block-Aktion evtl. neu lernen (siehe Diagnose).', 'err');
          keepActive = false;
          break;
        }
      }
      UI.dirty('queue', 'table');
      if (c === 'ok') {
        if (!S.nextBreakAfter) newBreakTarget();
        S.sinceBreak++;
        if (S.settings.breaksOn && S.sinceBreak >= S.nextBreakAfter && S.queue.length && S.running) {
          const mins = rand(5, 15);
          log('Kaffeepause nach ' + S.sinceBreak + ' Blocks: ' + Math.round(mins) + ' Min.');
          S.inBreak = true;
          await waitMs(mins * 60e3);
          S.inBreak = false;
          newBreakTarget();
          continue;
        }
      }
      if (S.queue.length && S.running) await waitMs(rand(S.settings.minDelay, S.settings.maxDelay) * 1000);
    }
    const wasRunning = S.running;
    S.running = false; S.nextAt = 0;
    if (!keepActive) { S.queueActive = false; persist('queueActive'); }
    if (!S.queue.length && S.queueActive) {
      S.queueActive = false; persist('queueActive');
      log('Warteschlange abgearbeitet.', 'ok');
    }
    if (wasRunning && S.queueActive) scheduleResume(rand(2, 10) * 60e3);
    UI.dirty('queue', 'table');
  }

  /* ----------------------------------------------------------------- UI */

  const CSS = `
  :host { all: initial;
    --bg: #f2f1ee; --raised: #faf9f7; --sunken: #e9e8e4; --ink: #101014; --muted: #1010149e; --faint: #1010146b;
    --line: #10101429; --line-strong: #10101466; --accent: #2d81ff; --accent-ink: #1659c4; --danger: #b3261e;
    --f-head: Archivo, "Archivo Fallback", "Helvetica Neue", Arial, sans-serif;
    --f-body: Inter, "Inter Fallback", system-ui, -apple-system, "Segoe UI", sans-serif;
    --f-mono: "Geist Mono", "Geist Mono Fallback", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  * { box-sizing: border-box; border-radius: 0 !important; font-family: var(--f-body); }
  .mono, button, .tag, .new, summary, thead th, .lbl, .tok, .more, .fab, header .ver { font-family: var(--f-mono); }

  .fab { position: fixed; right: 18px; bottom: 18px; z-index: 2147483646; background: var(--ink); color: var(--bg); border: 0;
    padding: 12px 16px; font-size: 11px; font-weight: 700; letter-spacing: .12em; text-transform: uppercase; cursor: pointer;
    box-shadow: 4px 4px 0 var(--accent); }
  .fab:hover { box-shadow: 2px 2px 0 var(--accent); transform: translate(2px, 2px); }
  .fab .badge { background: var(--accent); color: #fff; padding: 2px 6px; margin-left: 10px; letter-spacing: .04em; }

  .panel { position: fixed; top: 14px; right: 14px; bottom: 74px; width: min(1240px, calc(100vw - 28px)); z-index: 2147483647;
    background: var(--bg); color: var(--ink); border: .5px solid var(--line-strong); box-shadow: 10px 10px 0 rgba(16,16,20,.06);
    display: flex; flex-direction: column; font-size: 13.5px; overflow: hidden;
    background-image: repeating-linear-gradient(0deg, #10101408 0 1px, transparent 1px 3px); }
  .panel[hidden] { display: none; }
  .grip { position: absolute; left: 0; top: 0; bottom: 0; width: 8px; cursor: ew-resize; z-index: 3; }
  .grip::after { content: ''; position: absolute; left: 2px; top: 50%; width: 2px; height: 48px; margin-top: -24px; background: var(--line-strong); }
  .grip:hover::after, .grip.drag::after { background: var(--accent); }

  header { display: flex; align-items: stretch; border-bottom: .5px solid var(--line-strong); background: var(--raised); min-height: 54px; }
  header .mark { display: flex; align-items: center; justify-content: center; width: 54px; background: var(--ink); color: var(--bg);
    font-family: var(--f-head); font-weight: 800; font-size: 22px; }
  header b { display: flex; align-items: center; padding: 0 18px; font-family: var(--f-head); font-weight: 620; font-size: 22px; letter-spacing: -.03em; border-right: .5px solid var(--line); }
  header .ver { display: flex; align-items: center; padding: 0 16px; color: var(--muted); font-size: 10.5px; letter-spacing: .14em; text-transform: uppercase; }
  header .gear { margin-left: auto; border: 0; border-left: .5px solid var(--line); width: 54px; font-size: 18px; background: transparent; }
  header .gear:hover, header .gear.on { background: var(--ink); color: var(--bg); }
  header .gear + .x { margin-left: 0; }
  .modal { position: absolute; left: 0; right: 0; top: 54px; bottom: 0; z-index: 10; background: rgba(242,241,238,.72); backdrop-filter: blur(2px);
    display: flex; justify-content: center; align-items: flex-start; padding: 18px; overflow: auto; }
  .modal[hidden] { display: none; }
  .dlg { width: 100%; max-width: 980px; background: var(--raised); border: .5px solid var(--ink); box-shadow: 10px 10px 0 rgba(16,16,20,.10); container-type: inline-size; container-name: pnl; }
  .dlg-h { display: flex; align-items: center; gap: 14px; padding: 0 0 0 18px; border-bottom: .5px solid var(--line-strong); min-height: 50px; }
  .dlg-h b { font-family: var(--f-head); font-weight: 620; font-size: 20px; letter-spacing: -.02em; }
  .dlg-h .muted { font-size: 12px; }
  .dlg-h .x { margin-left: auto; border: 0; border-left: .5px solid var(--line); width: 50px; align-self: stretch; background: transparent; font-size: 15px; }
  .dlg-h .x:hover { background: var(--ink); color: var(--bg); }
  .dlg .settings-box { border: 0; }
  header .x { margin-left: auto; border: 0; border-left: .5px solid var(--line); width: 54px; font-size: 16px; background: transparent; }
  header .x:hover { background: var(--ink); color: var(--bg); }

  .body { overflow-y: auto; padding: 18px 22px 22px; display: flex; flex-direction: column; gap: 14px; }
  .body > * { flex-shrink: 0; }
  .lbl { font-size: 10.5px; font-weight: 600; letter-spacing: .16em; text-transform: uppercase; color: var(--muted);
    display: flex; align-items: center; gap: 10px; margin-top: 4px; }
  .lbl::after { content: ''; flex: 1; height: .5px; background: var(--line-strong); }
  .lbl em { font-style: normal; color: var(--ink); }
  section { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }

  .setup { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 0; border: .5px solid var(--line-strong); background: var(--raised); }
  .step { display: flex; gap: 12px; align-items: flex-start; line-height: 1.5; padding: 12px 14px; }
  .step + .step { border-left: .5px solid var(--line); }
  .step .n { flex: 0 0 auto; font-family: var(--f-mono); font-size: 11px; font-weight: 700; padding: 2px 6px; border: .5px solid var(--line-strong); color: var(--muted); }
  .step.ok .n { background: var(--ink); color: var(--bg); border-color: var(--ink); }
  .tok { grid-column: 1 / -1; border-top: .5px solid var(--line); padding: 7px 14px; color: var(--muted); font-size: 10.5px; letter-spacing: .12em; text-transform: uppercase; }
  @media (max-width: 760px) { .setup { grid-template-columns: 1fr; } .step + .step { border-left: 0; border-top: .5px solid var(--line); } }

  button { background: var(--raised); color: var(--ink); border: .5px solid var(--line-strong); padding: 9px 13px; font-size: 11px; font-weight: 700;
    letter-spacing: .1em; text-transform: uppercase; cursor: pointer; transition: background .12s, color .12s, border-color .12s; }
  button:hover:not([disabled]) { border-color: var(--ink); background: var(--sunken); }
  button[disabled] { opacity: .35; cursor: default; }
  button.primary { background: var(--ink); color: var(--bg); border-color: var(--ink); }
  button.primary:hover:not([disabled]) { background: var(--accent); border-color: var(--accent); color: #fff; }
  button.danger { background: var(--danger); color: #fff; border-color: var(--danger); }
  button.danger:hover:not([disabled]) { background: #8f1d17; }
.waves table.wv { width: 100%; border-collapse: collapse; margin-top: 8px; font-size: 13px; }
  .waves table.wv th, .waves table.wv td { text-align: left; padding: 6px 8px; border-bottom: .5px solid var(--line); }
  .waves table.wv tr.on td { background: var(--sunken); }
  button.rem { background: #c2700f; color: #fff; border-color: #c2700f; }
  button.rem:hover:not([disabled]) { background: #9a5808; border-color: #9a5808; }
  .limo { display: inline-flex; align-items: center; gap: 6px; margin-top: 6px; font-size: 12.5px; }
  button.link { background: none; border: none; color: var(--accent-ink); padding: 0 4px; font-family: var(--f-body); font-size: 12.5px; font-weight: 500;
    letter-spacing: 0; text-transform: none; text-decoration: underline; text-underline-offset: 3px; }
  button.link:hover:not([disabled]) { background: none; color: var(--accent); }
  button.sm { padding: 3px 8px; font-size: 9.5px; margin-left: 4px; }
  input[type=search], input[type=number] { background: var(--raised); color: var(--ink); border: .5px solid var(--line-strong); padding: 8px 10px; font-size: 13px; outline: none; }
  input[type=search]:focus, input[type=number]:focus { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
  input[type=number] { width: 84px; font-family: var(--f-mono); }
  input[type=checkbox], input[type=range] { accent-color: var(--ink); }
  label { display: inline-flex; align-items: center; gap: 6px; color: var(--ink); }
  .thv { font-family: var(--f-mono); }
  .muted { color: var(--muted); }

  .queue { display: grid; grid-template-columns: 1fr auto; align-items: center; gap: 4px 16px; padding: 12px 14px; border: .5px solid var(--line-strong);
    background: var(--raised); border-left: 2px solid var(--accent); }
  .queue > div:last-child { grid-column: 2; grid-row: 1 / span 2; }

  .tablewrap { border: .5px solid var(--line-strong); background: var(--raised); overflow: auto; height: 46vh; min-height: 220px; }
  table { width: 100%; border-collapse: collapse; }
  thead th { position: sticky; top: 0; background: var(--ink); color: var(--bg); text-align: left; font-weight: 600; padding: 9px 8px; font-size: 10px;
    letter-spacing: .14em; text-transform: uppercase; z-index: 1; }
  td { padding: 4px 8px; border-top: .5px solid var(--line); vertical-align: middle; }
  tbody tr:first-child td { border-top: none; }
  tr.gone { opacity: .45; }
  tbody tr { user-select: none; cursor: default; } tbody tr:hover td { background: var(--bg); }
  tbody td.who, tbody td.who * { user-select: text; }
  tbody tr:has(input[data-sel]:checked) td { background: #2d81ff14; }
  tbody tr:has(input[data-sel]:checked) td:first-child { box-shadow: inset 2px 0 0 var(--accent); }
  .av { width: 24px; height: 24px; object-fit: cover; background: var(--sunken); display: block; border: .5px solid var(--line); }
  .who a { color: var(--ink); text-decoration: none; font-family: var(--f-head); font-weight: 620; font-size: 13px; letter-spacing: -.01em; line-height: 1.25; }
  .who a:hover { color: var(--accent-ink); }
  .who a.ig { font-family: var(--f-mono); font-size: 9.5px; font-weight: 700; letter-spacing: .08em; color: var(--muted); border: .5px solid var(--line-strong); padding: 0 4px; margin-left: 4px; vertical-align: 2px; }
  .who a.ig:hover { color: #fff; background: var(--ink); border-color: var(--ink); }
  .sub { color: var(--muted); font-size: 11px; line-height: 1.25; max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .new { background: var(--accent); color: #fff; font-size: 9px; font-weight: 700; letter-spacing: .1em; text-transform: uppercase; padding: 1px 5px; margin-left: 6px; vertical-align: 2px; }
  .sc { display: inline-block; min-width: 34px; text-align: center; padding: 1px 5px; font-family: var(--f-mono); font-size: 13px; font-weight: 700; }
  .sc.hi { background: var(--danger); color: #fff; } .sc.mid { background: #f2b33d; color: var(--ink); } .sc.lo { background: var(--sunken); color: var(--muted); }
  .sc.top { background: #7a120d; color: #fff; }
  .why { line-height: 1.5; }
  .chip { display: inline-block; background: var(--bg); border: .5px solid var(--line); color: var(--ink); padding: 0 6px; margin: 0 4px 0 0; font-size: 11px; white-space: nowrap; line-height: 16px; }
  .chip.dim { color: var(--faint); border-style: dashed; background: transparent; }
  .who { min-width: 170px; }
  td.av-td { width: 34px; } td.sc-td { width: 48px; } td.cb { width: 28px; }
  .num { color: var(--muted); font-family: var(--f-mono); font-size: 12px; white-space: nowrap; text-align: center; }
  .act { white-space: nowrap; text-align: right; padding-right: 12px; }
  .tag { border: .5px solid var(--ink); padding: 2px 6px; font-size: 9.5px; font-weight: 700; letter-spacing: .12em; text-transform: uppercase; }
  .tag.ok { background: var(--ink); color: var(--bg); } .tag.q { border-color: var(--accent); color: var(--accent-ink); }
  .empty { text-align: center; color: var(--muted); padding: 32px; font-family: var(--f-head); font-size: 16px; }
  .more { color: var(--muted); font-size: 10.5px; letter-spacing: .1em; text-transform: uppercase; padding: 2px 0; }
  details { border: .5px solid var(--line); background: var(--raised); padding: 0; }
  summary { cursor: pointer; color: var(--ink); font-weight: 700; font-size: 10.5px; letter-spacing: .14em; text-transform: uppercase; list-style: none; padding: 11px 14px; }
  summary::-webkit-details-marker { display: none; }
  summary::before { content: '+'; display: inline-block; width: 18px; color: var(--accent); }
  details[open] summary::before { content: '−'; }
  details[open] summary { border-bottom: .5px solid var(--line); }
  details > :not(summary) { margin-left: 14px; margin-right: 14px; }
  details > :last-child { margin-bottom: 12px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); gap: 10px; margin-top: 12px; }
  pre.log { white-space: pre-wrap; margin-top: 10px; max-height: 200px; overflow: auto; font: 12px/1.65 var(--f-mono); color: var(--ink); }
  .l-ok { color: var(--ink); } .l-warn { color: #8a5a00; } .l-err { color: var(--danger); font-weight: 600; }
  .cap { margin-top: 8px; font: 12px var(--f-mono); display: flex; flex-direction: column; gap: 3px; max-height: 220px; overflow: auto; }
  .cap code { color: var(--muted); font-family: var(--f-mono); }
  .settings-box { display: block; border: .5px solid var(--line-strong); background: var(--raised); }
  .tabs { display: flex; border-bottom: .5px solid var(--line-strong); }
  .tabs button { border: 0; border-right: .5px solid var(--line); background: transparent; padding: 11px 16px; }
  .tabs button.on { background: var(--ink); color: var(--bg); }
  .setpane { padding: 16px; display: flex; flex-direction: column; gap: 16px; }
  .setrow { display: grid; grid-template-columns: 190px 1fr auto; gap: 14px; align-items: center; }
  .setrow > .k { font-weight: 600; } .setrow > .k small { display: block; font-weight: 400; color: var(--muted); font-size: 11.5px; margin-top: 2px; }
  .setrow input[type=range] { width: 100%; }
  .setrow .v { font-family: var(--f-mono); font-size: 12px; min-width: 120px; text-align: right; }
  .seg { display: inline-flex; } .seg button + button { border-left: 0; }
  .seg button.on { background: var(--ink); color: var(--bg); border-color: var(--ink); }
  .amp { display: inline-block; font-family: var(--f-mono); font-size: 10px; font-weight: 700; letter-spacing: .1em; text-transform: uppercase; padding: 2px 7px; margin-left: 8px; }
  .amp.g { background: #1f7a3f; color: #fff; } .amp.y { background: #f2b33d; color: var(--ink); } .amp.r { background: var(--danger); color: #fff; }
  .note { font-size: 12.5px; color: var(--muted); line-height: 1.5; }
  .note b { color: var(--ink); }
  .wgrid { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 6px 22px; }
  .wrow { display: grid; grid-template-columns: 1fr 110px 34px; gap: 10px; align-items: center; font-size: 12.5px; }
  .wrow .v { font-family: var(--f-mono); text-align: right; }
  .wrow.off span:first-child { color: var(--faint); text-decoration: line-through; }
  textarea { width: 100%; min-height: 58px; background: #fff; color: var(--ink); border: .5px solid var(--line-strong); padding: 8px 10px; font: 12.5px var(--f-mono); resize: vertical; outline: none; }
  textarea:focus { border-color: var(--accent); }
  .sub-h { font: 700 10.5px var(--f-mono); letter-spacing: .14em; text-transform: uppercase; color: var(--muted); border-top: .5px solid var(--line); padding-top: 14px; }
  .sub-h:first-child { border-top: 0; padding-top: 0; }
  .inline { display: flex; flex-wrap: wrap; gap: 8px 18px; align-items: center; }
  .hours input[type=number], .hours input.int { width: 64px; }
  input.int { background: var(--raised); color: var(--ink); border: .5px solid var(--line-strong); padding: 8px 10px; font: 12.5px var(--f-mono); width: 96px; outline: none; }
  input.int:focus { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
  @container pnl (max-width: 640px) { .setrow { grid-template-columns: 1fr; gap: 6px; } .setrow .v { text-align: left; } }
  .s2row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; margin-top: 8px; }
  .s2issue { margin-top: 8px; padding: 7px 10px; border-left: 2px solid var(--danger); background: #b3261e0f; color: var(--danger); font-size: 12.5px; }
  .pick { margin-top: 8px; padding: 10px; border: .5px solid var(--line-strong); background: var(--bg); display: flex; flex-direction: column; gap: 6px; font-size: 12.5px; }
  .pick-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; } .pick-row code { font-family: var(--f-mono); font-size: 11.5px; }
  .hint { position: fixed; right: 18px; bottom: 74px; z-index: 2147483646; max-width: 340px; background: var(--ink); color: var(--bg); padding: 12px 14px;
    font: 13px/1.45 var(--f-body); box-shadow: 4px 4px 0 var(--accent); }
  .hint[hidden] { display: none; }
  .hint b { color: #fff; }
  .warnbox { border: .5px solid var(--danger); color: var(--danger); padding: 5px 10px; }
  /* Anpassung an die Panel-Breite (nicht ans Fenster) */
  .body { container-type: inline-size; container-name: pnl; }
  td.why { white-space: nowrap; overflow: hidden; width: 100%; max-width: 0; }
  .why-in { overflow: hidden;
    -webkit-mask-image: linear-gradient(90deg, #000 calc(100% - 28px), transparent); mask-image: linear-gradient(90deg, #000 calc(100% - 28px), transparent); }
  .chip.more-chip, .nums-inline { display: none; }
  .nums-inline { color: var(--muted); font-family: var(--f-mono); font-size: 10px; margin-top: 0; line-height: 1.3; }
  .act button.sm { min-width: 0; }
  @container pnl (max-width: 980px) {
    .why .chip.x { display: none; } .why .chip.m2 { display: inline-block; color: var(--muted); }
  }
  @container pnl (max-width: 820px) {
    td.av-td, th.av-th { display: none; }
    td.num, th.num-th { display: none; } .nums-inline { display: block; }
    .who { min-width: 0; } .sub { max-width: 160px; }
  }
  @container pnl (max-width: 640px) {
    .why .chip.x2, .why .chip.m2 { display: none !important; } .why .chip.m1 { display: inline-block; color: var(--muted); }
    td, thead th { padding-left: 5px; padding-right: 5px; }
    .act button.sm { padding: 5px 6px; font-size: 9.5px; letter-spacing: .06em; margin-left: 2px; }
    .setup { grid-template-columns: 1fr; } .step + .step { border-left: 0; border-top: .5px solid var(--line); }
    .queue { grid-template-columns: 1fr; } .queue > div:last-child { grid-column: 1; grid-row: auto; }
    header b { font-size: 18px; padding: 0 12px; } header .ver { display: none; }
  }
  @container pnl (max-width: 480px) {
    td.why, th.why-th { display: none; }
    .who .nums-inline::before { content: attr(data-why); display: block; color: var(--ink); font-family: var(--f-body); font-size: 11px; white-space: normal; }
  }
  `;

  const SKELETON = `
  <div class="hint" hidden></div>
  <button class="fab" data-act="toggle">Bots<span class="badge" hidden></span></button>
  <div class="panel" hidden>
    <div class="grip" title="Ziehen = Breite ändern · Doppelklick = Standardbreite"></div>
    <header><span class="mark">@</span><b>Threads Bot-Cleaner</b><span class="ver">v${VERSION}</span><button class="gear" data-act="settings" title="Einstellungen">⚙</button><button class="x" data-act="toggle">✕</button></header>
    <div class="body">
      <div class="lbl"><em>01</em> / Einrichtung</div>
      <section class="setup"></section>
      <div class="lbl"><em>02</em> / Follower</div>
      <section class="bar"></section>
      <section class="filters">
        <label>Schwelle <input type="range" min="0" max="100" step="5" data-set="threshold"> <b class="thv"></b></label>
        <input type="search" placeholder="@name suchen" data-filter="q">
        <label><input type="checkbox" data-filter="onlySus"> nur Verdächtige</label>
        <label><input type="checkbox" data-filter="onlyNew"> nur neue</label>
        <label><input type="checkbox" data-filter="showDone"> Erledigte zeigen</label>
      </section>
      <section class="bulk">
        <button class="danger" data-act="blocksel">Blockieren (<span class="seln">0</span>)</button>
        <button class="rem" data-act="removesel" title="Nur als Follower entfernen – sie können dir wieder folgen">Entfernen (<span class="seln">0</span>)</button>
        <button data-act="wlsel">Als echt markieren</button>
      </section>
      <div class="lbl"><em>03</em> / Verdächtige Konten</div>
      <div class="tablewrap"><table>
        <thead><tr><th class="cb"><input type="checkbox" data-selall title="Sichtbare auswählen"></th><th class="av-th"></th><th>Konto</th><th>Score</th><th class="why-th">Gründe</th><th class="num-th" title="Posts / Follower / Folgt" style="text-align:center;white-space:nowrap">Posts · Fol. · Folgt</th><th></th></tr></thead>
        <tbody></tbody></table></div>
      <div class="more"></div>
      <div class="lbl"><em>04</em> / Warteschlange</div>
      <section class="queue"></section>
      <div class="lbl"><em>05</em> / Wellen · Beta</div>
      <section class="waves"></section>
      <details class="logbox" open><summary>Protokoll</summary><pre class="log"></pre></details>
      <details class="debug"><summary>Diagnose</summary>
        <p class="muted">Zuletzt mitgelesene Anfragen. Falls etwas nicht automatisch erkannt wurde, kannst du es hier manuell zuordnen.</p>
        <div class="cap"></div>
        <p><button data-act="copydebug">Diagnose-Info kopieren</button> <button class="danger" data-act="resetall">Alles zurücksetzen</button></p>
      </details>
    </div>
    <div class="modal" hidden>
      <div class="dlg">
        <div class="dlg-h"><b>Einstellungen</b><span class="muted">Änderungen werden sofort gespeichert</span><button class="x" data-act="settings-close" title="Schließen">✕</button></div>
        <section class="settings-box">
          <nav class="tabs">
            <button data-tab="tempo">Tempo</button><button data-tab="score">Bewertung</button><button data-tab="auto">Automatik</button><button data-tab="adv">Erweitert</button>
          </nav>
          <div class="setpane"></div>
        </section>
      </div>
    </div>
  </div>`;

  const UI = {
    host: null, root: null, open: false, parts: new Set(), timer: null, visibleIds: [],
    q(sel) { return this.root ? this.root.querySelector(sel) : null; },
    qa(sel) { return this.root ? [...this.root.querySelectorAll(sel)] : []; },

    dirty(...p) {
      p.forEach((x) => this.parts.add(x));
      if (!this.root || this.timer) return;
      this.timer = setTimeout(() => { this.timer = null; this.render(); }, 200);
    },

    mount() {
      if (this.host) { if (!document.documentElement.contains(this.host)) document.documentElement.appendChild(this.host); return; }
      this.host = document.createElement('div');
      this.host.id = 'tbc-host';
      this.root = this.host.attachShadow({ mode: 'open' });
      this.root.innerHTML = '<style>' + CSS + '</style>' + SKELETON;
      document.documentElement.appendChild(this.host);
      this.bind();
      this.bindResize();
      this.syncInputs();
      this.dirty('all');
      setInterval(() => { this.mount(); this.updateHint(); scanActivityPage(); }, 3000);
      // Gelernt in einem anderen Tab? Übernehmen.
      W.addEventListener('storage', (e) => {
        if (e.key === NS + 'blockTpl' || e.key === NS + 'followerTpl' || e.key === NS + 'removeTpl') {
          S.blockTpl = store.get('blockTpl', null); S.followerTpl = store.get('followerTpl', null); S.removeTpl = store.get('removeTpl', null);
          S.blockIssue = store.get('blockIssue', null); S.pendingTest = store.get('pendingTest', null);
          this.dirty('setup', 'queue', 'bar');
        }
      });
    },

    syncInputs() {
      const st = S.settings;
      this.root.querySelectorAll('[data-set]').forEach((el) => {
        const k = el.dataset.set;
        if (el.type === 'checkbox') el.checked = !!st[k]; else el.value = st[k];
      });
      this.root.querySelectorAll('[data-filter]').forEach((el) => {
        const k = el.dataset.filter;
        if (el.type === 'checkbox') el.checked = !!S.filter[k]; else el.value = S.filter[k];
      });
      this.q('.thv').textContent = st.threshold;
    },

    bind() {
      this.root.addEventListener('click', (e) => {
        // Auswahl: Checkbox oder Klick auf die Zeile; mit Shift den Bereich seit dem letzten Klick
        const row = e.target.closest('tbody tr');
        if (row && !e.target.closest('button, a')) {
          const cb = row.querySelector('input[data-sel]');
          if (cb) {
            if (e.target !== cb) cb.checked = !cb.checked;
            this.selectRange(cb, e.shiftKey);
            return;
          }
        }
        const b = e.target.closest('[data-wave],[data-wavesel],[data-act],[data-block],[data-remove],[data-wl],[data-unwl],[data-unq],[data-capf],[data-capb],[data-chk],[data-tab],[data-preset],[data-strict]');
        if (!b) return;
        const d = b.dataset;
        if (d.wave != null || d.wavesel != null) {
          const w = (this.wavesCache || [])[Number(d.wave != null ? d.wave : d.wavesel)]; if (!w) return;
          if (d.wave != null) { S.waveFilter = new Set(w.ids); S.waveKey = w.from; try { this.q('.tablewrap').scrollIntoView({ block: 'start' }); } catch (e) {} }
          else { for (const id of w.ids) if (S.users[id] && !isDone(id)) S.selected.add(id); log('Welle ' + fmtTime(w.from) + ': ' + w.ids.filter((id) => S.users[id] && !isDone(id)).length + ' Konten ausgewählt.'); }
          this.dirty('table', 'waves'); return;
        }
        if (d.block) { enqueue([d.block], true); startQueue(); return; }
        if (d.remove) {
          if (!S.removeTpl) { this.flashHint('Für „Entfernen“ zuerst Lernschritt 3: einmal ein Konto per Hand als Follower entfernen.'); log('Erst Lernschritt 3 (Follower entfernen) ausführen.', 'warn'); return; }
          enqueue([d.remove], true, 'remove'); startQueue(); return;
        }
        if (d.tab) { S.setTab = d.tab; this.dirty('settings'); return; }
        if (d.preset) {
          const pr = PRESETS[d.preset];
          Object.assign(S.settings, { dailyLimit: pr.dailyLimit, minDelay: pr.minDelay, maxDelay: pr.maxDelay, checkParallel: pr.checkParallel });
          persist('settings'); log('Voreinstellung „' + pr.label + '“ gesetzt.'); this.dirty('settings', 'queue'); return;
        }
        if (d.strict) {
          const sp = STRICT[d.strict];
          S.settings.strict = d.strict; S.settings.threshold = sp.threshold;
          persist('settings'); this.syncInputs(); this.dirty('settings', 'table'); return;
        }
        if (d.chk) { if (S.checking) log('Profil-Prüfung läuft bereits.', 'warn'); else checkProfiles([d.chk]); return; }
        if (d.wl) { S.whitelist.add(d.wl); S.selected.delete(d.wl); persist('whitelist'); this.dirty('table'); return; }
        if (d.unwl) { S.whitelist.delete(d.unwl); persist('whitelist'); this.dirty('table'); return; }
        if (d.unq) { S.queue = S.queue.filter((x) => x !== d.unq); persist('queue'); this.dirty('queue', 'table'); return; }
        if (d.capf) {
          const c = S.captured[+d.capf];
          if (c && !handleFollowerResponse(c.req, c.friendly, c.text, true)) log('In dieser Antwort wurden keine Follower gefunden.', 'warn');
          this.dirty('setup'); return;
        }
        if (d.capb) {
          const c = S.captured[+d.capb];
          if (c) handleActionRequest(c.req, c.friendly, c.status, c.text, true, d.kind === 'remove' ? 'remove' : 'block');
          return;
        }
        switch (d.act) {
          case 'toggle':
            this.open = !this.open;
            this.q('.panel').hidden = !this.open;
            if (this.open) this.dirty('all');
            break;
          case 'scan': scan(false); break;
          case 'scanmore': scan(true); break;
          case 'stopscan': S.stopScan = true; break;
          case 'check': checkProfiles(); break;
          case 'stopcheck': S.stopCheck = true; break;
          case 'selsus': {
            const th = S.settings.threshold; const qset = new Set(S.queue);
            for (const [u, sc] of filteredRows()) if (sc.s >= th && !isDone(u.id) && !qset.has(u.id)) S.selected.add(u.id);
            this.dirty('table'); break;
          }
          case 'selnone': S.selected.clear(); this.dirty('table'); break;
          case 'blocksel': {
            if (!S.selected.size) break;
            const n = enqueue([...S.selected]);
            S.selected.clear();
            log(n + ' Konten zum Blocken in die Warteschlange gelegt.');
            startQueue();
            break;
          }
          case 'removesel': {
            if (!S.selected.size) break;
            if (!S.removeTpl) { this.flashHint('Für „Entfernen“ zuerst Lernschritt 3: einmal ein Konto per Hand als Follower entfernen.'); break; }
            const n = enqueue([...S.selected], false, 'remove');
            S.selected.clear();
            log(n + ' Konten zum Entfernen in die Warteschlange gelegt.');
            startQueue();
            break;
          }
          case 'wlsel':
            for (const id of S.selected) S.whitelist.add(id);
            S.queue = S.queue.filter((x) => !S.whitelist.has(x));
            S.selected.clear();
            persist('whitelist', 'queue');
            this.dirty('table', 'queue');
            break;
          case 'qstart': startQueue(); break;
          case 'qpause': pauseQueue(); break;
          case 'wavesoff': S.waveFilter = null; S.waveKey = 0; this.dirty('table', 'waves'); break;
          case 'qclear': S.queue = []; persist('queue'); this.dirty('queue', 'table'); break;
          case 'unpause':
            if (S.pauseReason === 'Ruhezeit') S.hoursOverrideDay = today();
            S.pausedUntil = 0; S.pauseReason = ''; persist('pausedUntil'); this.dirty('queue'); break;
          case 'resetf': S.followerTpl = null; S.warnedOtherProfile = false; persist('followerTpl'); log('Follower-Abfrage zurückgesetzt.'); this.dirty('setup', 'bar'); break;
          case 'resetb': S.blockTpl = null; persist('blockTpl'); log('Block-Aktion zurückgesetzt.'); this.dirty('setup', 'queue'); break;
          case 'resetr': S.removeTpl = null; persist('removeTpl'); log('„Follower entfernen“ zurückgesetzt.'); this.dirty('setup', 'queue'); break;
          case 'copydebug': copyDebug(); break;
          case 'opentest': {
            const un = b.dataset.user; const kind = b.dataset.kind === 'remove' ? 'remove' : 'block';
            S.pendingTest = { username: un, at: Date.now(), kind }; persist('pendingTest');
            log('Testkonto @' + un + ' geöffnet – jetzt dort „…“ → ' + ACT[kind].menu + '.');
            location.assign('/@' + encodeURIComponent(un));
            break;
          }
          case 'pick': { const k = d.kind === 'remove' ? 'remove' : 'block'; S.showPick = S.showPick === k ? false : k; this.dirty('setup'); break; }
          case 'settings': this.toggleSettings(); break;
          case 'settings-close': this.toggleSettings(false); break;
          case 'resetw': S.settings.weights = Object.assign({}, DEFAULT_W); persist('settings'); this.dirty('settings', 'table'); break;
          case 'resetall':
            if (W.confirm('Alle gespeicherten Daten des Bot-Cleaners löschen (Follower, Whitelist, Warteschlange, gelernte Anfragen)?')) {
              Object.keys(localStorage).filter((k) => k.startsWith(NS)).forEach((k) => localStorage.removeItem(k));
              location.reload();
            }
            break;
          default: break;
        }
      });

      this.root.addEventListener('mousedown', (e) => { if (e.target.classList && e.target.classList.contains('modal')) this.toggleSettings(false); });
      W.addEventListener('keydown', (e) => { if (e.key === 'Escape' && this.root && !this.q('.modal').hidden) this.toggleSettings(false); });

      this.root.addEventListener('change', (e) => {
        const t = e.target; const d = t.dataset;
        if (d.sel) {
          /* über click → selectRange */
        } else if ('limo' in d) {
          S.limitOverrideDay = t.checked ? today() : ''; persist('limitOverrideDay');
          if (t.checked) {
            log('Tageslimit für heute manuell aufgehoben.', 'warn');
            if (S.pauseReason === 'Tageslimit') { S.pausedUntil = 0; S.pauseReason = ''; persist('pausedUntil'); }
          } else log('Tageslimit gilt wieder.');
          this.dirty('queue');
        } else if ('selall' in d) {
          for (const id of this.visibleIds) { if (t.checked) S.selected.add(id); else S.selected.delete(id); }
          this.dirty('table');
        } else if (d.set) {
          const k = d.set;
          if (t.type === 'checkbox') S.settings[k] = t.checked;
          else {
            // Ganzzahlen: Tausenderpunkte/-kommas/Leerzeichen erlauben („5.000“ → 5000)
            let v = 'int' in d ? parseInt(String(t.value).replace(/[^\d]/g, ''), 10) : Number(t.value);
            if (!Number.isFinite(v) || t.value.trim() === '') {
              v = S.settings[k];
              log('„' + t.value + '“ ist keine gültige Zahl – Wert bleibt ' + v + '.', 'warn');
            }
            if (t.min !== '') v = Math.max(Number(t.min), v);
            if (t.max !== '') v = Math.min(Number(t.max), v);
            S.settings[k] = v;
          }
          if (S.settings.maxDelay < S.settings.minDelay) S.settings.maxDelay = S.settings.minDelay;
          persist('settings');
          this.syncInputs();
          this.dirty('table', 'queue', 'settings');
        } else if (d.text) {
          S.settings[d.text] = t.value;
          persist('settings');
          this.dirty('table', 'queue');
        } else if (d.w || 'delay' in d) {
          persist('settings');
          this.dirty('settings', 'table', 'queue');
        } else if (d.filter && t.type === 'checkbox') {
          S.filter[d.filter] = t.checked;
          this.dirty('table');
        }
      });

      this.root.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.matches && e.target.matches('input.int')) e.target.blur(); });

      this.root.addEventListener('input', (e) => {
        const t = e.target; const d = t.dataset;
        if (t.type === 'range' && d.set && d.set !== 'threshold') {
          S.settings[d.set] = Number(t.value);
          this.updateOutputs();
          return;
        }
        if ('delay' in d) {
          const avg = Number(t.value);
          S.settings.minDelay = Math.max(5, Math.round(avg * 0.67)); S.settings.maxDelay = Math.round(avg * 1.33);
          this.updateOutputs();
          return;
        }
        if (d.w) {
          S.settings.weights[d.w] = Number(t.value);
          const o = this.q('[data-wout="' + d.w + '"]'); if (o) o.textContent = t.value;
          t.closest('.wrow').classList.toggle('off', !Number(t.value));
          this.dirty('table');
          return;
        }
        if (d.set === 'threshold') {
          S.settings.threshold = Number(t.value);
          this.q('.thv').textContent = t.value;
          persist('settings');
          this.dirty('table');
        } else if (d.filter === 'q') {
          S.filter.q = t.value;
          this.dirty('table');
        }
      });
    },

    applyWidth() {
      const p = this.q('.panel');
      const w = S.settings.panelWidth;
      p.style.width = w ? Math.min(Math.max(480, w), W.innerWidth - 28) + 'px' : '';
    },

    bindResize() {
      const grip = this.q('.grip');
      const panel = this.q('.panel');
      this.applyWidth();
      W.addEventListener('resize', () => this.applyWidth());
      grip.addEventListener('dblclick', () => { delete S.settings.panelWidth; persist('settings'); this.applyWidth(); });
      grip.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        grip.setPointerCapture(e.pointerId);
        grip.classList.add('drag');
        const right = W.innerWidth - panel.getBoundingClientRect().right;
        const move = (ev) => {
          const w = Math.min(Math.max(480, W.innerWidth - ev.clientX - right), W.innerWidth - 28);
          panel.style.width = w + 'px';
        };
        const up = () => {
          grip.removeEventListener('pointermove', move);
          grip.classList.remove('drag');
          S.settings.panelWidth = Math.round(panel.getBoundingClientRect().width);
          persist('settings');
        };
        grip.addEventListener('pointermove', move);
        grip.addEventListener('pointerup', up, { once: true });
        grip.addEventListener('pointercancel', up, { once: true });
      });
    },

    selectRange(cb, shift) {
      const all = [...this.root.querySelectorAll('tbody input[data-sel]')];
      const idx = all.indexOf(cb);
      const last = this.lastSel ? all.findIndex((x) => x.dataset.sel === this.lastSel) : -1;
      const targets = shift && last >= 0 ? all.slice(Math.min(idx, last), Math.max(idx, last) + 1) : [cb];
      for (const x of targets) {
        x.checked = cb.checked;
        if (cb.checked) S.selected.add(x.dataset.sel); else S.selected.delete(x.dataset.sel);
      }
      this.lastSel = cb.dataset.sel;
      this.qa('.seln').forEach((x) => { x.textContent = S.selected.size; });
    },

    render() {
      if (!this.root) return;
      const parts = this.parts; this.parts = new Set();
      const all = parts.has('all');
      if (all || parts.has('table') || parts.has('queue')) {
        const badge = this.q('.fab .badge');
        const n = S.queue.length || countSuspicious();
        badge.hidden = !n;
        badge.textContent = S.queue.length ? '⏳ ' + S.queue.length : n;
      }
      this.updateHint();
      if (!this.open) { parts.forEach((p) => this.parts.add(p)); return; }
      if (all || parts.has('setup')) this.renderSetup();
      if (all || parts.has('bar') || parts.has('setup')) this.renderBar();
      if (all || parts.has('queue')) this.renderQueue();
      if (all || parts.has('waves') || parts.has('table')) this.renderWaves();
      if (all || parts.has('table')) this.renderTable();
      if (all || parts.has('log')) this.renderLog();
      if (all || parts.has('debug')) this.renderDebug();
      if (all || parts.has('settings')) this.renderSettings();
      else if (parts.has('table') || parts.has('queue')) this.updateOutputs();
    },

    renderSetup() {
      const f = S.followerTpl; const b = S.blockTpl;
      const tok = !!(S.tokens.fb_dtsg || S.tokens.lsd);
      const nUsers = Object.keys(S.users).length;
      this.q('.setup').innerHTML =
        '<div class="step ' + (f ? 'ok' : '') + '"><span class="n">1</span><div><b>Follower-Abfrage:</b> ' +
        (f
          ? '✓ gelernt' + (f.profile ? ' auf @' + esc(f.profile) : '') +
            (f.paging && f.paging.hasKey ? '' : ' <span class="muted">(Blättern unklar – in der Liste weiter scrollen)</span>') +
            ' <button class="link" data-act="resetf">zurücksetzen</button>'
          : 'Öffne <b>dein eigenes</b> Profil → tippe auf „Follower“ und scrolle in der Liste ein Stück nach unten.') +
        '</div></div>' +
        '<div class="step ' + (b ? 'ok' : '') + '"><span class="n">2</span><div><b>Block-Aktion:</b> ' +
        (b ? '✓ gelernt (Test: ' + esc(b.sample) + ') <button class="link" data-act="resetb">zurücksetzen</button>' : this.learnHtml(nUsers, 'block')) +
        '</div></div>' +
        '<div class="step ' + (S.removeTpl ? 'ok' : '') + '"><span class="n">3</span><div><b>Follower entfernen</b> <span class="muted">(optional)</span>: ' +
        (S.removeTpl ? '✓ gelernt (Test: ' + esc(S.removeTpl.sample) + ') <button class="link" data-act="resetr">zurücksetzen</button>' : this.learnHtml(nUsers, 'remove')) +
        '</div></div>' +
        '<div class="tok">Sitzung: ' + (tok ? '✓ bereit' : '… warte auf Tokens (Seite kurz scrollen)') + '</div>';
    },

    learnHtml(nUsers, kind) {
      const A = ACT[kind];
      const isRm = kind === 'remove';
      if (!nUsers) return isRm ? 'Wer Konten lieber nur als Follower entfernt statt blockiert: nach dem ersten Scan einmal per Hand entfernen.' : 'Nach Schritt 1 und dem ersten Scan: einen eindeutigen Bot einmal per Hand blockieren.';
      const t = pickTestAccount();
      const pt = S.pendingTest && (S.pendingTest.kind || 'block') === kind ? S.pendingTest : null;
      const iss = S[A.issue];
      let h = (isRm
        ? 'Damit du Konten auch nur <b>als Follower entfernen</b> kannst (sie können dir wieder folgen): einmal ein Konto <b>hier im Browser</b> entfernen.'
        : 'Einmal einen Bot <b>hier im Browser auf threads.com</b> blockieren – <b>nicht in der Threads-App</b>, die sieht das Tool nicht.') +
        '<div class="s2row">' +
        (t ? '<button class="' + (isRm ? '' : 'primary ') + 'sm" data-act="opentest" data-kind="' + kind + '" data-user="' + esc(t.username) + '">Testkonto öffnen: @' + esc(t.username) + '</button>' : '') +
        '<span class="muted">dann oben rechts im Profil <b>„…“ → ' + A.menu + '</b> → bestätigen</span></div>';
      if (iss) h += '<div class="s2issue">⚠ ' + esc(iss.reason) + '</div>';
      if (iss || pt) {
        const re = isRm ? /remove|follower/i : /block/i;
        h += '<div class="s2row"><button class="link" data-act="pick" data-kind="' + kind + '">' + (S.showPick === kind ? 'Auswahl schließen' : A.noun + ' nicht erkannt? Anfrage auswählen') + '</button></div>';
        if (S.showPick === kind) {
          const cands = S.captured.filter((c) => c.method !== 'GET').sort((a, b) => (re.test(b.friendly + b.url) ? 1 : 0) - (re.test(a.friendly + a.url) ? 1 : 0)).slice(0, 8);
          h += '<div class="pick">' + (cands.length
            ? '<div class="muted">Zuletzt mitgelesene Aktionen – wähle die, die beim ' + (isRm ? 'Entfernen' : 'Blockieren') + ' entstanden ist:</div>' +
              cands.map((c) => '<div class="pick-row"><code>' + esc(c.friendly || shortUrl(c.url)) + '</code>' + (re.test(c.friendly + c.url) ? ' <span class="tag q">wahrscheinlich</span>' : '') +
                ' <button class="sm" data-capb="' + S.captured.indexOf(c) + '" data-kind="' + kind + '">Das war ' + (isRm ? 'das Entfernen' : 'der Block') + '</button></div>').join('')
            : '<div class="muted">In diesem Tab wurde noch keine Aktion mitgelesen. Führe die Aktion in <b>diesem</b> Browser-Tab aus und öffne dann die Auswahl erneut.</div>') + '</div>';
        }
      }
      return h;
    },


    flashHint(text) {
      const h = this.q('.hint'); if (!h) return;
      h.innerHTML = esc(text); h.hidden = false;
      clearTimeout(this._hintT); this._hintT = setTimeout(() => { h.hidden = true; this.updateHint(); }, 9000);
    },

    updateHint() {
      const h = this.q('.hint'); if (!h) return;
      const pt = S.pendingTest;
      const kind = pt && pt.kind === 'remove' ? 'remove' : 'block';
      if (pt && !S[ACT[kind].tpl] && currentProfile() === String(pt.username).toLowerCase() && Date.now() - pt.at < 3600e3) {
        h.innerHTML = kind === 'remove'
          ? '<b>Lernschritt 3:</b> Entferne jetzt <b>@' + esc(pt.username) + '</b> als Follower – oben rechts im Profil <b>„…“ → Follower entfernen</b> → bestätigen.'
          : '<b>Lernschritt 2:</b> Blockiere jetzt <b>@' + esc(pt.username) + '</b> – oben rechts im Profil <b>„…“ → Blockieren</b> → bestätigen.';
        h.hidden = false;
      } else if (!this._hintT) h.hidden = true;
    },

    renderBar() {
      const ls = S.lastScan;
      this.q('.bar').innerHTML =
        '<button class="primary" data-act="scan" ' + (S.followerTpl && !S.scanning ? '' : 'disabled') + '>Follower scannen</button>' +
        (S.scanning ? '<button data-act="stopscan">Scan stoppen</button>' : '') +
        (!S.scanning && S.scanCursor && S.followerTpl ? '<button data-act="scanmore">' + (ls && ls.error ? 'Weiter laden' : 'Nächste ' + Number(S.settings.scanBatch || 1000).toLocaleString('de-DE') + ' laden') + '</button>' : '') +
        (S.checking
          ? '<button data-act="stopcheck">Prüfung stoppen</button>'
          : '<button data-act="check" ' + (Object.keys(S.users).length && !S.scanning ? '' : 'disabled') + ' title="Ruft die Profilseiten langsam ab: Follower, Posts, Bio, Links">Profile prüfen</button>') +
        '<span class="muted">' + (S.scanning || S.checkInfo ? '' : 'bis ' + Number(S.settings.scanBatch).toLocaleString('de-DE') + ' pro Lauf · ') + esc(S.checkInfo || S.scanInfo || (ls ? 'Letzter Scan: ' + fmtTime(ls.ts) + ' · ' + ls.count + ' Follower' + (ls.error ? '' : (S.scanCursor ? ' (weitere vorhanden)' : '')) : 'Noch kein Scan')) +
        (ls && ls.error && !S.scanning ? ' <span class="l-err">· abgebrochen: ' + esc(ls.error) + '</span>' : '') + ('') + '</span>';
    },

    toggleSettings(force) {
      const m = this.q('.modal');
      const open = force === undefined ? m.hidden : force;
      m.hidden = !open;
      this.q('.gear').classList.toggle('on', open);
      if (open) this.renderSettings();
    },

    renderSettings() {
      if (this.q('.modal').hidden) return;
      const st = S.settings; const tab = S.setTab;
      this.root.querySelectorAll('[data-tab]').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
      const pane = this.q('.setpane');
      const chk = (k, label) => '<label><input type="checkbox" data-set="' + k + '"' + (st[k] ? ' checked' : '') + '> ' + label + '</label>';
      const num = (k, min, max) => '<input type="text" inputmode="numeric" class="int" data-set="' + k + '" data-int min="' + min + '" max="' + max + '" value="' + st[k] + '" title="' + min + '–' + max + '">';
      let h = '';
      if (tab === 'tempo') {
        const pre = Object.keys(PRESETS).find((k) => { const p = PRESETS[k]; return p.dailyLimit === st.dailyLimit && p.minDelay === st.minDelay && p.maxDelay === st.maxDelay && p.checkParallel === st.checkParallel; });
        h += '<div class="sub-h">Voreinstellung</div><div class="inline"><span class="seg">' +
          Object.keys(PRESETS).map((k) => '<button data-preset="' + k + '" class="' + (pre === k ? 'on' : '') + '">' + PRESETS[k].label + '</button>').join('') +
          '</span><span class="note">' + (pre ? (pre === 'normal' ? 'Bewährter Standard.' : '') : 'Eigene Einstellung.') + ' Vorsichtig: 100/Tag · ~45 s · Normal: 150/Tag · ~30 s · Zügig: 250/Tag · ~12 s</span></div>';
        h += '<div class="sub-h">Blocken</div>';
        h += '<div class="setrow"><div class="k">Blocks pro Tag</div><input type="range" min="75" max="250" step="25" data-set="dailyLimit" value="' + st.dailyLimit + '"><div class="v" data-out="dailyLimit"></div></div>';
        h += '<div class="setrow"><div class="k">Pause zwischen Blocks<small>zufällig ±33 %</small></div><input type="range" min="8" max="60" step="1" data-delay value="' + Math.round((st.minDelay + st.maxDelay) / 2) + '"><div class="v" data-out="delay"></div></div>';
        h += '<div class="note" data-out="eta"></div>';
        h += '<div class="sub-h">Menschlicher wirken</div>';
        h += '<div class="inline hours">' + chk('activeOn', 'Nur blocken zwischen') + num('activeFrom', 0, 23) + '<span>und</span>' + num('activeTo', 0, 24) + '<span>Uhr</span></div>';
        h += '<div class="inline">' + chk('breaksOn', 'Kaffeepausen') + '<span class="note">nach 20–40 Blocks eine zufällige Pause von 5–15 Minuten</span></div>';
      } else if (tab === 'score') {
        h += '<div class="sub-h">Strenge</div><div class="inline"><span class="seg">' +
          Object.keys(STRICT).map((k) => '<button data-strict="' + k + '" class="' + (st.strict === k ? 'on' : '') + '">' + STRICT[k].label + '</button>').join('') +
          '</span><span class="note">setzt Schwelle (60 / 50 / 40) und skaliert alle Punkte (×0,85 / ×1 / ×1,15)</span></div>';
        h += '<div class="sub-h">Punkte pro Merkmal <button class="link" data-act="resetw">zurücksetzen</button></div><div class="wgrid">' +
          Object.keys(WEIGHTS).map((k) => '<div class="wrow' + (st.weights[k] ? '' : ' off') + '"><span>' + WEIGHTS[k][1] + '</span><input type="range" min="0" max="40" step="1" data-w="' + k + '" value="' + st.weights[k] + '"><span class="v" data-wout="' + k + '">' + st.weights[k] + '</span></div>').join('') + '</div>';
        h += '<div class="sub-h">Wortlisten</div>';
        h += '<div class="setrow"><div class="k">Eigene Spam-Wörter<small>kommagetrennt, zählen wie „Spam“</small></div><textarea data-text="spamWords" placeholder="z. B. krypto, gewinnspiel, investment">' + esc(st.spamWords) + '</textarea><div></div></div>';
        h += '<div class="setrow"><div class="k">Schutz-Wörter<small>Name/Bio enthält eins → nie markiert</small></div><textarea data-text="protectWords" placeholder="z. B. Leipzig, Architektur, FC St. Pauli">' + esc(st.protectWords) + '</textarea><div></div></div>';
        h += '<div class="sub-h">Schutzregeln</div><div class="inline">' + chk('protectIg', 'Konten mit Instagram nie automatisch (nur manuell prüfen)') + '</div>' +
          '<div class="inline">' + chk('protectPrivate', 'Private Konten ausnehmen') + '</div>' +
          '<div class="inline">' + chk('protectFollowersOn', 'Konten ausnehmen ab') + num('protectFollowers', 1, 100000) + '<span>Followern</span></div>';
      } else if (tab === 'auto') {
        h += '<div class="sub-h">Autopilot</div><div class="inline">' + chk('autopilot', 'Eindeutige Bots automatisch in die Warteschlange') + '</div>';
        h += '<div class="setrow"><div class="k">ab Score</div><input type="range" min="60" max="100" step="5" data-set="autopilotScore" value="' + st.autopilotScore + '"><div class="v" data-out="autopilotScore"></div></div>';
        h += '<div class="note">Läuft nach jedem Scan bzw. jeder Profil-Prüfung. Alles darunter bleibt bei dir. Nutzt die Block-Aktion aus Lernschritt 2.</div>';
        h += '<div class="sub-h">Täglicher Check</div><div class="inline">' + chk('dailyCheck', 'Beim Öffnen von Threads (max. 1× pro Tag) die neuesten') + num('dailyBatch', 50, 1000, 50) + '<span>Follower scannen</span></div>';
        h += '<div class="sub-h">Sonstiges</div><div class="inline">' + chk('autoCheck', 'Nach dem Scan Profile prüfen') + chk('autoResume', 'Warteschlange nach Neuladen fortsetzen') + '</div>';
      } else {
        h += '<div class="sub-h">Profil-Prüfung</div>';
        h += '<div class="setrow"><div class="k">Parallele Abrufe</div><input type="range" min="1" max="4" step="1" data-set="checkParallel" value="' + st.checkParallel + '"><div class="v" data-out="checkParallel"></div></div>';
        h += '<div class="setrow"><div class="k">Pause pro Abruf</div><input type="range" min="0.5" max="5" step="0.5" data-set="checkDelay" value="' + st.checkDelay + '"><div class="v" data-out="checkDelay"></div></div>';
        h += '<div class="inline"><label>Profile pro Prüfung ' + num('checkLimit', 10, 2000, 10) + '</label><label>Follower pro Scan ' + num('scanBatch', 100, 10000, 100) + '</label>' + chk('skipClear', 'eindeutige Bots (≥ 80) nicht prüfen') + '</div>';
        h += '<div class="note">Tipp: Zeile anklicken = auswählen, Shift + Klick = alles dazwischen. Die Warteschlange läuft nur, solange ein Threads-Tab offen ist.</div>';
      }
      pane.innerHTML = h;
      this.updateOutputs();
    },

    updateOutputs() {
      const st = S.settings;
      if (this.q('.modal').hidden) return;
      const set = (k, v) => { const el = this.q('[data-out="' + k + '"]'); if (el) el.innerHTML = v; };
      const amp = st.dailyLimit <= 125 ? '<span class="amp g">geringes Risiko</span>' : st.dailyLimit <= 175 ? '<span class="amp y">mittel</span>' : '<span class="amp r">erhöht</span>';
      set('dailyLimit', st.dailyLimit + amp);
      set('delay', '≈ ' + Math.round((st.minDelay + st.maxDelay) / 2) + ' s <span class="muted">(' + st.minDelay + '–' + st.maxDelay + ' s)</span>');
      set('autopilotScore', st.autopilotScore);
      set('checkParallel', st.checkParallel + '×');
      set('checkDelay', '≈ ' + st.checkDelay + ' s');
      const todo = new Set(S.queue);
      for (const id of Object.keys(S.users)) { const u = S.users[id]; if (!u.gone && !isDone(id) && score(u).s >= st.threshold) todo.add(id); }
      const n = todo.size;
      const perDay = st.dailyLimit;
      const mins = Math.round(perDay * (st.minDelay + st.maxDelay) / 2 / 60 * (st.breaksOn ? 1.3 : 1));
      set('eta', n
        ? '<b>' + n + ' verdächtige Konten</b> → bei ' + perDay + ' pro Tag in ca. <b>' + Math.max(1, Math.ceil(n / perDay)) + ' Tag' + (Math.ceil(n / perDay) > 1 ? 'en' : '') + '</b> erledigt. Ein voller Tag dauert ca. ' + (mins >= 60 ? Math.floor(mins / 60) + ' h ' + (mins % 60) + ' min' : mins + ' min') + ' Laufzeit.'
        : 'Noch keine verdächtigen Konten – erst scannen. Ein voller Tag (' + perDay + ' Blocks) dauert ca. ' + mins + ' min Laufzeit.');
    },

    renderWaves() {
      const el = this.q('.waves'); if (!el) return;
      const allT = Object.keys(S.followTimes).length;
      const known = Object.keys(S.followTimes).filter((id) => S.users[id]).length;
      const st = S.actStats;
      let h = '<p class="muted">Zeigt, welche Follower kurz hintereinander gekommen sind. Öffne dafür auf threads.com die <b>Aktivität</b> (Herz-Symbol), wähle <b>„Follows“</b> und scrolle nach unten. Das Tool liest die Zeitpunkte mit.</p>' +
        '<p class="muted">Folge-Zeitpunkte erkannt: <b>' + allT + '</b>, davon <b>' + known + '</b> in deiner gescannten Liste (' + Object.keys(S.users).length + ' Follower)' +
        (st.reqs ? ' · ' + st.reqs + ' Aktivitäts-Abrufe gelesen' : '') + '</p>';
      if (allT > known + 20) h += '<p class="muted">Für die übrigen Konten fehlen Score und Auswahl – erst „Follower scannen“, dann werden sie zugeordnet.</p>';
      if (st.reqs >= 3 && !allT) h += '<p class="warnbox">Aktivität wurde gelesen, aber es wurden keine Folge-Zeitpunkte erkannt. Bitte unter „Diagnose“ die Info kopieren und melden.</p>';
      const waves = allT ? computeWaves() : [];
      if (allT && !waves.length) h += '<p class="muted">Noch keine Welle (mind. ' + S.settings.waveMin + ' Konten mit höchstens ' + S.settings.waveGap + ' Min. Abstand).</p>';
      if (waves.length) {
        h += '<table class="wv"><thead><tr><th>Zeitraum</th><th>Konten</th><th>Ø Score</th><th>verdächtig</th><th></th></tr></thead><tbody>' +
          waves.slice(0, 30).map((w, i) => '<tr' + (S.waveKey === w.from ? ' class="on"' : '') + '><td>' + fmtTime(w.from) +
            (w.to - w.from > 60e3 ? '–' + new Date(w.to).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' }) : '') + '</td><td>' + w.ids.length + (w.inList < w.ids.length ? ' <span class="muted">(' + w.inList + ' in Liste)</span>' : '') +
            (w.done ? ' <span class="muted">(' + w.done + ' erledigt)</span>' : '') + '</td><td>' + (w.avg == null ? '–' : w.avg) + '</td><td>' + w.sus + '</td>' +
            '<td><button class="link" data-wave="' + i + '">anzeigen</button> <button class="link" data-wavesel="' + i + '">auswählen</button></td></tr>').join('') + '</tbody></table>';
      }
      if (S.waveFilter) h += '<p><button data-act="wavesoff">Wellen-Filter aufheben</button></p>';
      this.wavesCache = waves;
      el.innerHTML = h;
    },

    renderQueue() {
      rollDay();
      const st = S.settings;
      const paused = Date.now() < S.pausedUntil;
      const avg = (st.minDelay + st.maxDelay) / 2;
      const left = Math.max(0, st.dailyLimit - S.stats.count);
      let eta = '';
      if (S.queue.length) {
        if (S.queue.length <= left && !paused) eta = 'ca. ' + Math.max(1, Math.round(S.queue.length * avg / 60)) + ' Min.';
        else eta = 'ca. ' + (1 + Math.ceil(Math.max(0, S.queue.length - left) / st.dailyLimit)) + ' Tage (Tageslimit)';
      }
      let state;
      const secs = Math.max(0, Math.ceil((S.nextAt - Date.now()) / 1000));
      if (S.running && S.inBreak) state = '☕ Kaffeepause – weiter in ' + Math.floor(secs / 60) + ':' + String(secs % 60).padStart(2, '0') + ' min';
      else if (S.running) state = S.nextAt ? 'läuft – nächster Block in ' + secs + ' s' : 'läuft …';
      else if (paused) state = (S.pauseReason ? S.pauseReason + ' – ' : '') + 'pausiert bis ' + fmtTime(S.pausedUntil) + ' <button class="link" data-act="unpause">' + (S.pauseReason === 'Ruhezeit' ? 'heute trotzdem weiter' : 'Pause aufheben') + '</button>';
      else state = S.queue.length ? 'gestoppt' : 'leer';
      this.q('.queue').innerHTML =
        '<div><b>Warteschlange:</b> ' + S.queue.length + ' · heute ' + S.stats.count + '/' + st.dailyLimit +
        ' erledigt · insgesamt ' + Object.keys(S.blocked).length + ' blockiert' + (Object.keys(S.removed).length ? ', ' + Object.keys(S.removed).length + ' entfernt' : '') + '</div>' +
        '<div class="muted">Status: ' + state + (eta ? ' · Rest ' + eta : '') + '</div>' +
        '<div>' +
        (S.running
          ? '<button data-act="qpause">Pausieren</button>'
          : '<button class="primary" data-act="qstart" ' + (S.queue.length && S.blockTpl ? '' : 'disabled') + '>Starten</button>') +
        ' <button data-act="qclear" ' + (S.queue.length ? '' : 'disabled') + '>Leeren</button>' +
        (!S.blockTpl && S.queue.length ? ' <span class="warnbox">Erst Lernschritt 2 ausführen.</span>' : '') +
        '</div>' +
        '<label class="limo" title="Gilt nur bis Mitternacht. Höheres Risiko, dass Meta bremst."><input type="checkbox" data-limo' + (S.limitOverrideDay === today() ? ' checked' : '') + '> Tageslimit heute ignorieren</label>';
    },

    renderTable() {
      const th = S.settings.threshold;
      const qset = new Set(S.queue);
      const rows = filteredRows();
      const LIMIT = 500;
      const shown = rows.slice(0, LIMIT);
      this.visibleIds = shown.map(([u]) => u.id).filter((id) => !isDone(id) && !qset.has(id));
      const prev = S.prevScanTs;
      const html = shown.map(([u, sc]) => {
        const id = u.id;
        const lvl = sc.s >= 80 && sc.s >= th ? 'top' : sc.s >= th ? 'hi' : sc.s >= th - 20 ? 'mid' : 'lo';
        let act;
        if (S.blocked[id]) act = '<span class="tag ok">blockiert</span>';
        else if (S.removed[id]) act = '<span class="tag ok">entfernt</span>';
        else if (S.whitelist.has(id)) act = '<span class="tag">echt</span><button class="link" data-unwl="' + esc(id) + '" title="rückgängig">↺</button>';
        else if (qset.has(id)) act = '<span class="tag q">wartet' + (S.queueAct[id] === 'remove' ? ' · entfernen' : '') + '</span><button class="link" data-unq="' + esc(id) + '" title="aus Warteschlange">✕</button>';
        else act = '<button class="sm danger" data-block="' + esc(id) + '">Blocken</button><button class="sm" data-remove="' + esc(id) + '" title="Nur als Follower entfernen – kann dir wieder folgen"' + (S.removeTpl ? '' : ' style="opacity:.55"') + '>Entfernen</button><button class="sm" data-wl="' + esc(id) + '">Echt</button>';
        const canSel = !isDone(id) && !qset.has(id);
        return '<tr class="' + (u.gone ? 'gone' : '') + '">' +
          '<td class="cb">' + (canSel ? '<input type="checkbox" data-sel="' + esc(id) + '"' + (S.selected.has(id) ? ' checked' : '') + '>' : '') + '</td>' +
          '<td class="av-td">' + (u.pic ? '<img class="av" loading="lazy" src="' + esc(u.pic) + '">' : '<div class="av"></div>') + '</td>' +
          '<td class="who"><a href="/@' + encodeURIComponent(u.username) + '" target="_blank" rel="noopener">@' + esc(u.username) + '</a>' +
          (u.ig ? ' <a class="ig" href="https://www.instagram.com/' + encodeURIComponent(u.ig) + '/" target="_blank" rel="noopener" title="Instagram-Profil öffnen">IG</a>' : '') +
          (prev && u.firstSeen > prev ? '<span class="new">neu</span>' : '') +
          (u.name ? '<div class="sub">' + esc(u.name) + '</div>' : '') +
          '<div class="nums-inline" data-why="' + esc(sc.r.slice(0, 3).join(' · ')) + '">' +
          (u.posts == null ? (u.postsHidden ? '🔒' : '?') : fmtN(u.posts)) + ' Posts · ' + fmtN(u.followers) + ' Fol.' +
          (u.checkedAt ? '' : ' · <button class="link" data-chk="' + esc(id) + '">prüfen</button>') + '</div></td>' +
          '<td class="sc-td"><span class="sc ' + lvl + '">' + sc.s + '</span></td>' +
          '<td class="why" title="' + esc(sc.r.join(' · ')) + '"><div class="why-in">' + sc.r.map((x, k) => '<span class="chip' + (x === 'ungeprüft' ? ' dim' : '') +
            (k >= 1 ? ' x2' : '') + (k >= 2 ? ' x' : '') + '">' + esc(x) + '</span>').join('') +
            (sc.r.length > 2 ? '<span class="chip more-chip m2">+' + (sc.r.length - 2) + '</span>' : '') +
            (sc.r.length > 1 ? '<span class="chip more-chip m1">+' + (sc.r.length - 1) + '</span>' : '') + '</div></td>' +
          '<td class="num">' + (u.posts == null ? (u.postsHidden ? '🔒' : '?') : fmtN(u.posts) + (u.posts >= 10 ? '+' : '')) + ' · ' + fmtN(u.followers) + ' · ' + fmtN(u.following) +
          (u.checkedAt ? '' : '<br><button class="link" data-chk="' + esc(id) + '">prüfen</button>') + '</td>' +
          '<td class="act">' + act + '</td></tr>';
      }).join('');
      const nUsers = Object.keys(S.users).length;
      this.q('tbody').innerHTML = html ||
        '<tr><td colspan="7" class="empty">' + (nUsers ? 'Keine Treffer für diesen Filter.' : 'Noch keine Follower geladen.') + '</td></tr>';
      this.q('.more').textContent = (rows.length > LIMIT ? 'Zeige ' + LIMIT + ' von ' + rows.length + ' – Filter eingrenzen. ' : rows.length + ' Konten angezeigt · ') +
        nUsers + ' Follower bekannt · ' + countSuspicious() + ' verdächtig';
      this.qa('.seln').forEach((x) => { x.textContent = S.selected.size; });
      const sa = this.q('[data-selall]');
      if (sa) sa.checked = this.visibleIds.length > 0 && this.visibleIds.every((id) => S.selected.has(id));
    },

    renderLog() {
      this.q('.log').innerHTML = S.log.slice(-80).reverse().map((l) =>
        '<span class="l-' + l.l + '">' + fmtTime(l.t) + '  ' + esc(l.m) + '</span>').join('\n') || '<span class="muted">Noch keine Einträge.</span>';
    },

    renderDebug() {
      const d = this.q('.debug');
      if (!d.open) return;
      this.q('.cap').innerHTML = S.captured.map((c, i) =>
        '<div><code>' + esc(c.method) + ' ' + c.status + '</code> ' + esc(c.friendly || shortUrl(c.url)) +
        ' <button class="link" data-capf="' + i + '">als Follower-Abfrage</button>' +
        (c.method !== 'GET' ? '<button class="link" data-capb="' + i + '">als Block-Aktion</button>' : '') + '</div>'
      ).join('') || '<span class="muted">Noch nichts mitgelesen.</span>';
    },
  };

  function sanitizeTpl(t) {
    if (!t) return null;
    let varKeys = null;
    try { const v = getVars(t); varKeys = v && typeof v === 'object' ? Object.keys(v) : null; } catch (e) { /* ignore */ }
    return {
      path: shortUrl(t.url), method: t.method, friendly: t.friendly, form: t.form, tokenKeys: t.tokenKeys,
      headers: Object.keys(t.headers || {}), varKeys, paging: t.paging || null, idField: t.idField || null,
      hasPlaceholder: ((t.url || '') + (t.body || '')).includes(PH),
    };
  }

  function copyDebug() {
    const info = {
      version: VERSION, ua: navigator.userAgent, path: location.pathname,
      tokens: { fb_dtsg: !!S.tokens.fb_dtsg, lsd: !!S.tokens.lsd, jazoest: !!S.tokens.jazoest },
      users: Object.keys(S.users).length, blocked: Object.keys(S.blocked).length, queue: S.queue.length,
      lastScan: S.lastScan, scanBatch: S.settings.scanBatch, hasScanCursor: !!S.scanCursor,
      followerTpl: sanitizeTpl(S.followerTpl), blockTpl: sanitizeTpl(S.blockTpl), removeTpl: sanitizeTpl(S.removeTpl),
      waves: { evStats: S.actStats.evStats, known: Object.keys(S.followTimes).filter((id) => S.users[id]).length, all: Object.keys(S.followTimes).length, reqs: S.actStats.reqs, events: S.actStats.events, lastName: S.actStats.lastName, byName: S.actStats.byName, htmlFollows: S.actStats.htmlFollows, samples: S.actStats.samples, htmlSample: S.actStats.htmlSample },
      captured: S.captured.map((c) => ({ m: c.method, s: c.status, path: shortUrl(c.url), f: c.friendly })),
      log: S.log.slice(-30).map((l) => l.l + ': ' + l.m),
    };
    const txt = JSON.stringify(info, null, 2);
    (navigator.clipboard ? navigator.clipboard.writeText(txt) : Promise.reject())
      .then(() => log('Diagnose-Info kopiert (ohne Tokens und ohne IDs).', 'ok'))
      .catch(() => { console.log('[TBC] Diagnose', txt); log('Kopieren nicht möglich – Diagnose steht in der Browser-Konsole.', 'warn'); });
  }

  /* --------------------------------------------------------------- init */

  function init() {
    UI.mount();
    scrapeTokensFromHtml();
    rollDay();
    if (S.settings.autoResume && S.queueActive && S.queue.length) {
      log('Setze Warteschlange fort (' + S.queue.length + ' offen) …');
      scheduleResume(15000);
    }
    // Täglicher Check: höchstens alle 20 h die neuesten Follower scannen
    setTimeout(() => {
      const st = S.settings;
      if (!st.dailyCheck || !S.followerTpl || S.scanning) return;
      if (S.lastScan && Date.now() - S.lastScan.ts < 20 * 3600e3) return;
      log('Täglicher Check: lade die neuesten ' + st.dailyBatch + ' Follower …');
      scan(false, st.dailyBatch);
    }, 20000);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
  W.addEventListener('load', scrapeTokensFromHtml, { once: true });

  W.__TBC__ = {
    version: VERSION, state: S, score, extractPage, normUser, makeTemplate, findTarget, fillTarget, classify,
    buildFollowerReq, handleFollowerResponse, handleBlockRequest, handleActionRequest, scan, runQueue, enqueue,
    checkProfiles, parseProfileHtml, nameSchema,
  };
})();
