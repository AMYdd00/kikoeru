// Demand-driven timeout failover & PWA-safe in-place multi-line routing (asmr.one-style).
// - ZERO periodic background polling timers!
// - Switches lines automatically ONLY when an actual API request, image load, or media stream
//   times out or errors (plus one-shot check on initial startup / app resume from background).
// - iOS/Android Home Screen PWA safe: never navigates window.location out of the installed PWA origin.
(function() {
  var DEFAULT_WAN_ORIGIN = '';
  var HANDOFF_COOLDOWN_KEY = 'kikoeru-net-handoff-at';
  var LAN_UNREACHABLE_UNTIL_KEY = 'kikoeru-lan-unreachable-until';
  var PENDING_TOAST_KEY = 'kikoeru-net-toast';
  var PLAYBACK_STATE_KEY = 'kikoeru-playback-state';
  var WAN_ORIGIN_CACHE_KEY = 'kikoeru-wan-origin';
  var LAN_ORIGIN_CACHE_KEY = 'kikoeru-lan-origin';
  var LAN_HTTPS_ORIGIN_CACHE_KEY = 'kikoeru-lan-https-origin';
  var HANDOFF_COOLDOWN_MS = 10 * 1000;
  var LAN_UNREACHABLE_MS = 5 * 60 * 1000;
  var DEFAULT_LAN_REQ_TIMEOUT_MS = 2200;
  var DEFAULT_WAN_REQ_TIMEOUT_MS = 12000;
  var WAN_TO_LAN_SCAN_MS = 25000;
  var WAN_ACTIVITY_PROBE_THROTTLE_MS = 15000;
  var SYNC_LS_KEYS = [
    'kikoeru-theme',
    'kikoeru-cols',
    'kikoeru-tags',
    'kikoeru-sort',
    'kikoeru-sort-dir',
    'kikoeru-books-sort',
    'kikoeru-books-sort-dir',
    'kikoeru-tg-sort',
    'kikoeru-tg-sort-dir',
    'kikoeru-recordings-sort',
    'kikoeru-recordings-sort-dir',
    'kikoeru-collection-sort',
    'kikoeru-collection-sort-dir',
    'kikoeru-full-chinese-v2',
    'kikoeru-net-speed-enabled',
    'kikoeru-media-artwork-mode',
    'kikoeru-smart-path',
    'kikoeru-se-pref',
    'kikoeru-fwd-seek',
    'kikoeru-rew-seek',
    'kikoeru-filter-kw',
    'kikoeru-subtitle-off',
    'kikoeru-format-prefs'
  ];

  var switching = false;
  var activeApiBase = ''; // '' means current window.location.origin; otherwise full origin
  var incomingTicket = '';
  var incomingFragmentKey = '';
  var incomingFromWan = false;
  var detectedLanOrigin = '';
  var detectedLanHttpsOrigin = '';
  var detectedWanOrigin = '';
  var checkingLanAvailable = false;
  var inPlaceProbing = null;
  var pendingLanSwitchWhenIdle = false;
  var lastResumeCheckAt = 0;
  var lastImgErrorProbeAt = 0;
  var lastLanUpgradeProbeAt = 0;
  var wanToLanTimer = 0;
  var warmedPaths = new Set();
  var baseChangeListeners = [];

  function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, String(v)); } catch (e) {} }
  function ssGet(k) { try { return sessionStorage.getItem(k); } catch (e) { return null; } }
  function ssSet(k, v) { try { sessionStorage.setItem(k, String(v)); } catch (e) {} }
  function ssRemove(k) { try { sessionStorage.removeItem(k); } catch (e) {} }

  function sanitizeHttpOrigin(raw, requireHttps) {
    if (!raw) return '';
    try {
      var u = new URL(String(raw).trim());
      if (requireHttps && u.protocol !== 'https:') return '';
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
      return u.origin;
    } catch (e) {
      return '';
    }
  }

  function isStandalonePwa() {
    try {
      if (window.navigator && window.navigator.standalone === true) return true;
      if (window.matchMedia) {
        if (window.matchMedia('(display-mode: standalone)').matches) return true;
        if (window.matchMedia('(display-mode: fullscreen)').matches) return true;
        if (window.matchMedia('(display-mode: minimal-ui)').matches) return true;
      }
    } catch (e) {}
    return false;
  }

  function isLocalDevHost(h) {
    h = String(h || location.hostname || '').toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1';
  }

  function isPrivateLanHost(h) {
    h = String(h || location.hostname || '').toLowerCase();
    return /^(192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)$/.test(h) || /\.local$/i.test(h);
  }

  function getWanOrigin() {
    return sanitizeHttpOrigin(detectedWanOrigin || lsGet(WAN_ORIGIN_CACHE_KEY) || DEFAULT_WAN_ORIGIN, true);
  }

  function getLanHttpsOrigin() {
    return sanitizeHttpOrigin(detectedLanHttpsOrigin || lsGet(LAN_HTTPS_ORIGIN_CACHE_KEY), true);
  }

  function isUsingLanLine() {
    if (isPrivateLanHost(location.hostname) && !activeApiBase) return true;
    var lh = getLanHttpsOrigin();
    if (lh && activeApiBase === lh) return true;
    return false;
  }

  function canUpgradeToLan() {
    if (isLocalDevHost(location.hostname) || isUsingLanLine()) return false;
    if (isPrivateLanHost(location.hostname)) return true; // currently on HTTP LAN host using WAN fallback
    if (getLanHttpsOrigin()) return true; // HTTPS page with HTTPS LAN endpoint available
    if (!isStandalonePwa()) return true; // regular browser tab on WAN can switch to HTTP LAN
    return false;
  }

  function stopWanToLanScan() {
    if (wanToLanTimer) {
      clearTimeout(wanToLanTimer);
      wanToLanTimer = 0;
    }
  }

  function tryUpgradeToLan() {
    if (!canUpgradeToLan() || switching) return Promise.resolve(false);
    lastLanUpgradeProbeAt = Date.now();
    if (isPrivateLanHost(location.hostname) || getLanHttpsOrigin()) {
      return checkInPlaceLines(false);
    }
    return probeAndMaybeSwitchToLan();
  }

  // Asymmetric timer: ONLY active while currently on WAN (and page visible) to discover returning home.
  // Once on LAN, this timer stops completely (LAN -> WAN relies purely on request/stream timeout).
  function syncWanToLanScan(delayMs) {
    stopWanToLanScan();
    if (document.hidden || !canUpgradeToLan()) return;
    wanToLanTimer = setTimeout(function() {
      wanToLanTimer = 0;
      if (document.hidden || !canUpgradeToLan()) return;
      tryUpgradeToLan().finally(function() {
        syncWanToLanScan(WAN_TO_LAN_SCAN_MS);
      });
    }, delayMs || WAN_TO_LAN_SCAN_MS);
  }

  function getCurrentThemeParam() {
    var t = lsGet('kikoeru-theme') || document.documentElement.getAttribute('data-theme') || 'light';
    return (t === 'dark' || t === 'oled') ? t : 'light';
  }

  function showLineToast(msg) {
    if (!msg) return;
    if (window.app && typeof window.app.toast === 'function') {
      window.app.toast(msg);
    } else {
      ssSet(PENDING_TOAST_KEY, msg);
    }
  }

  function rewriteBrokenDomImages(prevBase, nextBase) {
    if (typeof document === 'undefined') return;
    var curOrigin = location.origin;
    var fromPrefix = prevBase || curOrigin;
    var toPrefix = nextBase || '';
    var imgs = document.querySelectorAll('img');
    for (var i = 0; i < imgs.length; i++) {
      var img = imgs[i];
      var pending = img.getAttribute('data-cover-src');
      if (pending && pending.indexOf('/api/') >= 0) {
        var relPending = pending.replace(/^https?:\/\/[^/]+/i, '');
        img.setAttribute('data-cover-src', toPrefix + relPending);
      }
      var rawSrc = img.getAttribute('src') || '';
      if (!rawSrc || rawSrc.indexOf('/api/') < 0) continue;
      var failedOrIncomplete = !img.complete || img.naturalWidth === 0;
      if (failedOrIncomplete || (prevBase && rawSrc.indexOf(fromPrefix) === 0)) {
        var rel = rawSrc.replace(/^https?:\/\/[^/]+/i, '');
        img.src = toPrefix + rel;
        var rawSrcset = img.getAttribute('srcset') || '';
        if (rawSrcset && rawSrcset.indexOf('/api/') >= 0) {
          img.setAttribute('srcset', rawSrcset.replace(/(?:https?:\/\/[^/\s]+)?(\/api\/[^\s,]+)/gi, function(_, p1) {
            return toPrefix + p1;
          }));
        }
      }
    }
  }

  function setActiveApiBase(nextOrigin, toastMsg) {
    var normalized = sanitizeHttpOrigin(nextOrigin, false);
    if (normalized === sanitizeHttpOrigin(location.origin, false)) {
      normalized = '';
    }
    if (normalized === activeApiBase) return false;
    var prev = activeApiBase;
    activeApiBase = normalized;
    rewriteBrokenDomImages(prev, activeApiBase);
    for (var i = 0; i < baseChangeListeners.length; i++) {
      try { baseChangeListeners[i](activeApiBase, prev); } catch (e) {}
    }
    syncWanToLanScan(WAN_TO_LAN_SCAN_MS);
    if (toastMsg) showLineToast(toastMsg);
    return true;
  }

  function resolveUrl(path) {
    var s = String(path || '');
    if (!s) return activeApiBase || '';
    if (/^https?:\/\//i.test(s)) return s;
    if (!activeApiBase) return s;
    return activeApiBase + (s.charAt(0) === '/' ? s : ('/' + s));
  }

  function bytesToB64u(bytes) {
    var bin = '';
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function b64uToBytes(b64u) {
    var s = String(b64u || '');
    if (!s || !/^[A-Za-z0-9_-]+$/.test(s)) return null;
    var b64 = s.replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4) b64 += '=';
    try {
      var bin = atob(b64);
      var out = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    } catch (e) {
      return null;
    }
  }

  function concatBytes(a, b) {
    var out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
  }

  var SHA256_K = new Uint32Array([
    0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
    0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
    0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
    0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
    0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
    0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
    0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
    0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
  ]);

  function rotr(v, n) { return ((v >>> n) | (v << (32 - n))) >>> 0; }

  function sha256(msgBytes) {
    var len = msgBytes.length;
    var bitLenHi = Math.floor((len * 8) / 0x100000000);
    var bitLenLo = (len * 8) >>> 0;
    var padLen = ((len + 9 + 63) & ~63);
    var buf = new Uint8Array(padLen);
    buf.set(msgBytes);
    buf[len] = 0x80;
    var dv = new DataView(buf.buffer);
    dv.setUint32(padLen - 8, bitLenHi, false);
    dv.setUint32(padLen - 4, bitLenLo, false);

    var h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
    var h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
    var w = new Uint32Array(64);

    for (var off = 0; off < padLen; off += 64) {
      for (var i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false);
      for (var j = 16; j < 64; j++) {
        var s0 = rotr(w[j - 15], 7) ^ rotr(w[j - 15], 18) ^ (w[j - 15] >>> 3);
        var s1 = rotr(w[j - 2], 17) ^ rotr(w[j - 2], 19) ^ (w[j - 2] >>> 10);
        w[j] = (w[j - 16] + s0 + w[j - 7] + s1) >>> 0;
      }
      var a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
      for (var t = 0; t < 64; t++) {
        var S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
        var ch = (e & f) ^ ((~e) & g);
        var temp1 = (h + S1 + ch + SHA256_K[t] + w[t]) >>> 0;
        var S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
        var maj = (a & b) ^ (a & c) ^ (b & c);
        var temp2 = (S0 + maj) >>> 0;
        h = g; g = f; f = e; e = (d + temp1) >>> 0;
        d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
      }
      h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
      h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
    }
    var out = new Uint8Array(32);
    var odv = new DataView(out.buffer);
    odv.setUint32(0, h0, false); odv.setUint32(4, h1, false); odv.setUint32(8, h2, false); odv.setUint32(12, h3, false);
    odv.setUint32(16, h4, false); odv.setUint32(20, h5, false); odv.setUint32(24, h6, false); odv.setUint32(28, h7, false);
    return out;
  }

  function hmacSha256(keyBytes, dataBytes) {
    var k = keyBytes.length > 64 ? sha256(keyBytes) : keyBytes;
    var ipad = new Uint8Array(64), opad = new Uint8Array(64);
    for (var i = 0; i < 64; i++) {
      var kb = i < k.length ? k[i] : 0;
      ipad[i] = kb ^ 0x36;
      opad[i] = kb ^ 0x5c;
    }
    return sha256(concatBytes(opad, sha256(concatBytes(ipad, dataBytes))));
  }

  function constantTimeBytesEq(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    var diff = 0;
    for (var i = 0; i < a.length; i++) diff |= (a[i] ^ b[i]);
    return diff === 0;
  }

  function chacha20(key, iv16, input) {
    function rotl(v, c) { return ((v << c) | (v >>> (32 - c))) >>> 0; }
    function qr(s, a, b, c, d) {
      s[a] = (s[a] + s[b]) >>> 0; s[d] = rotl(s[d] ^ s[a], 16);
      s[c] = (s[c] + s[d]) >>> 0; s[b] = rotl(s[b] ^ s[c], 12);
      s[a] = (s[a] + s[b]) >>> 0; s[d] = rotl(s[d] ^ s[a], 8);
      s[c] = (s[c] + s[d]) >>> 0; s[b] = rotl(s[b] ^ s[c], 7);
    }
    var dvKey = new DataView(key.buffer, key.byteOffset, 32);
    var dvIv = new DataView(iv16.buffer, iv16.byteOffset, 16);
    var base = new Uint32Array(16);
    base[0] = 0x61707865; base[1] = 0x3320646e; base[2] = 0x79622d32; base[3] = 0x6b206574;
    for (var i = 0; i < 8; i++) base[4 + i] = dvKey.getUint32(i * 4, true);
    var counter = dvIv.getUint32(0, true);
    base[13] = dvIv.getUint32(4, true);
    base[14] = dvIv.getUint32(8, true);
    base[15] = dvIv.getUint32(12, true);
    var out = new Uint8Array(input.length);
    var block = new Uint8Array(64);
    var blockDv = new DataView(block.buffer);
    for (var off = 0; off < input.length; off += 64) {
      var st = new Uint32Array(base);
      st[12] = counter;
      counter = (counter + 1) >>> 0;
      var w = new Uint32Array(st);
      for (var r = 0; r < 10; r++) {
        qr(w,0,4,8,12); qr(w,1,5,9,13); qr(w,2,6,10,14); qr(w,3,7,11,15);
        qr(w,0,5,10,15); qr(w,1,6,11,12); qr(w,2,7,8,13); qr(w,3,4,9,14);
      }
      for (var j = 0; j < 16; j++) blockDv.setUint32(j * 4, (w[j] + st[j]) >>> 0, true);
      var end = Math.min(64, input.length - off);
      for (var k = 0; k < end; k++) out[off + k] = input[off + k] ^ block[k];
    }
    return out;
  }

  function inCooldown() {
    var at = Number(ssGet(HANDOFF_COOLDOWN_KEY) || 0);
    return at > 0 && (Date.now() - at) < HANDOFF_COOLDOWN_MS;
  }

  function isLanMarkedUnreachable() {
    var until = Number(ssGet(LAN_UNREACHABLE_UNTIL_KEY) || 0);
    return until > 0 && Date.now() < until;
  }

  function markLanUnreachable() {
    ssSet(LAN_UNREACHABLE_UNTIL_KEY, String(Date.now() + LAN_UNREACHABLE_MS));
  }

  function isMediaActivelyPlaying() {
    if (window.Player && window.Player.isPlaying) return true;
    if (window.app && window.app.isRecordingSessionActive && window.app.isRecordingSessionActive()) return true;
    return false;
  }

  // Raw fetch with AbortController timeout (resolves Response without throwing on 4xx/5xx HTTP status)
  function rawFetchWithTimeout(url, opts, timeoutMs) {
    var ctrl = null;
    try { ctrl = new AbortController(); } catch (e) {}
    var timer = 0;
    var reqOpts = Object.assign({}, opts || {});
    if (ctrl && !reqOpts.signal) reqOpts.signal = ctrl.signal;
    return new Promise(function(resolve, reject) {
      timer = setTimeout(function() {
        var err = new Error('Request timeout');
        err.isTimeout = true;
        if (ctrl) { try { ctrl.abort(); } catch (e) {} }
        reject(err);
      }, timeoutMs || DEFAULT_WAN_REQ_TIMEOUT_MS);
      fetch(url, reqOpts).then(function(res) {
        clearTimeout(timer);
        resolve(res);
      }, function(err) {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  function fetchOkWithTimeout(url, opts, timeoutMs) {
    var reqOpts = Object.assign({ cache: 'no-store' }, opts || {});
    return rawFetchWithTimeout(url, reqOpts, timeoutMs).then(function(res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res;
    });
  }

  function probeOriginAlive(originOrEmpty, timeoutMs) {
    var prefix = originOrEmpty ? String(originOrEmpty).replace(/\/+$/, '') : '';
    var opts = prefix ? { method: 'GET', mode: 'cors' } : { method: 'GET' };
    return fetchOkWithTimeout(prefix + '/app-version.json?_=' + Date.now(), opts, timeoutMs || 950)
      .then(function(res) { return res.json(); })
      .then(function(data) { return !!(data && typeof data === 'object'); })
      .catch(function() { return false; });
  }

  // Core request wrapper: executes fetch with line-appropriate timeout; if it times out or fails
  // due to network error, automatically fails over to the backup line and retries once transparently!
  function fetchWithFailover(urlOrBuilder, init, timeoutOpts) {
    var getUrl = typeof urlOrBuilder === 'function' ? urlOrBuilder : function() { return resolveUrl(urlOrBuilder); };
    var customTimeout = timeoutOpts && Number(timeoutOpts.timeoutMs) > 0 ? Number(timeoutOpts.timeoutMs) : 0;
    var firstTimeout = customTimeout || (isUsingLanLine() ? DEFAULT_LAN_REQ_TIMEOUT_MS : DEFAULT_WAN_REQ_TIMEOUT_MS);

    // If currently on WAN, piggyback a non-blocking LAN upgrade check on user requests (15s throttle)
    if (canUpgradeToLan() && (Date.now() - lastLanUpgradeProbeAt >= WAN_ACTIVITY_PROBE_THROTTLE_MS)) {
      lastLanUpgradeProbeAt = Date.now();
      setTimeout(function() { tryUpgradeToLan(); }, 60);
    }

    return rawFetchWithTimeout(getUrl(), init, firstTimeout).catch(function(netErr) {
      return failoverOnRequestError().then(function(recovered) {
        if (!recovered) {
          if (typeof window.__kikoeruStatusNudge === 'function') {
            try { window.__kikoeruStatusNudge(); } catch (e) {}
          }
          throw netErr;
        }
        var retryTimeout = customTimeout || (isUsingLanLine() ? DEFAULT_LAN_REQ_TIMEOUT_MS : DEFAULT_WAN_REQ_TIMEOUT_MS);
        return rawFetchWithTimeout(getUrl(), init, retryTimeout);
      });
    });
  }

  function registerAppShellServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    if (location.protocol !== 'https:' && !isLocalDevHost()) return;
    window.addEventListener('load', function() {
      navigator.serviceWorker.register('/sw.js').catch(function() {});
    });
  }
  registerAppShellServiceWorker();

  function warmRouteHtmlCache(routePath) {
    if (!isPrivateLanHost() || activeApiBase) return;
    var p = String(routePath || (location.pathname + location.search) || '/').split('#')[0] || '/';
    if (warmedPaths.has(p)) return;
    warmedPaths.add(p);
    if (warmedPaths.size > 40) {
      warmedPaths.delete(warmedPaths.values().next().value);
    }
    setTimeout(function() {
      fetch(p, {
        method: 'GET',
        credentials: 'same-origin',
        headers: { 'Accept': 'text/html,application/xhtml+xml' }
      }).catch(function() {});
    }, 80);
  }

  function refreshHtmlCache() {
    var tasks = [];
    if (!activeApiBase) {
      var cur = location.pathname + location.search;
      tasks.push(fetch(cur, {
        method: 'GET',
        cache: 'reload',
        credentials: 'same-origin',
        headers: { 'Accept': 'text/html,application/xhtml+xml' }
      }).catch(function() {}));
      if (cur !== '/') {
        tasks.push(fetch('/', {
          method: 'GET',
          cache: 'reload',
          credentials: 'same-origin',
          headers: { 'Accept': 'text/html,application/xhtml+xml' }
        }).catch(function() {}));
      }
    }
    if ('serviceWorker' in navigator) {
      tasks.push(navigator.serviceWorker.getRegistration().then(function(reg) {
        if (reg) return reg.update().catch(function() {});
      }).catch(function() {}));
    }
    return Promise.race([
      Promise.all(tasks),
      new Promise(function(resolve) { setTimeout(resolve, 1500); })
    ]);
  }

  // Capture & strip handoff hash immediately on load
  (function captureHash() {
    var hash = String(location.hash || '');
    if (!hash) return;
    var mTicket = hash.match(/(?:^#|&)kh=([A-Za-z0-9_-]{40,64})(?:\.([A-Za-z0-9_-]{40,64}))?(?:&|$)/);
    var mFromWan = /(?:^#|&)kh_from=wan(?:&|$)/.test(hash);
    var mWan = /(?:^#|&)kh_wan=1(?:&|$)/.test(hash);
    var mBounce = /(?:^#|&)kh_wan_bounce=1(?:&|$)/.test(hash);
    var mTheme = hash.match(/(?:^#|&)th=(light|dark|oled)(?:&|$)/);
    if (!mTicket && !mWan && !mBounce && !mTheme) return;
    if (mTheme && mTheme[1]) {
      lsSet('kikoeru-theme', mTheme[1]);
      document.documentElement.setAttribute('data-theme', mTheme[1]);
    }
    try {
      history.replaceState(null, '', location.pathname + location.search);
    } catch (e) {}
    if (mTicket) {
      incomingTicket = mTicket[1];
      incomingFragmentKey = mTicket[2] || '';
      incomingFromWan = mFromWan;
    }
    if (mBounce) {
      markLanUnreachable();
      ssSet(HANDOFF_COOLDOWN_KEY, String(Date.now()));
    } else if (mWan) {
      ssSet(HANDOFF_COOLDOWN_KEY, String(Date.now()));
      ssSet(PENDING_TOAST_KEY, '已自动切换至公网线路');
    }
  })();

  if (!isPrivateLanHost() && !isLocalDevHost() && location.protocol === 'https:') {
    var curWan = sanitizeHttpOrigin(location.origin, true);
    if (curWan) {
      detectedWanOrigin = curWan;
      lsSet(WAN_ORIGIN_CACHE_KEY, curWan);
    }
    detectedLanOrigin = sanitizeHttpOrigin(lsGet(LAN_ORIGIN_CACHE_KEY), false);
    detectedLanHttpsOrigin = sanitizeHttpOrigin(lsGet(LAN_HTTPS_ORIGIN_CACHE_KEY), true);
  } else {
    detectedWanOrigin = sanitizeHttpOrigin(lsGet(WAN_ORIGIN_CACHE_KEY), true) || DEFAULT_WAN_ORIGIN;
    detectedLanHttpsOrigin = sanitizeHttpOrigin(lsGet(LAN_HTTPS_ORIGIN_CACHE_KEY), true);
    if (isPrivateLanHost()) {
      var curLan = sanitizeHttpOrigin(location.origin, false);
      if (curLan) {
        detectedLanOrigin = curLan;
        lsSet(LAN_ORIGIN_CACHE_KEY, curLan);
      }
    }
  }

  function applySyncedPreferencesToDom() {
    var savedTheme = lsGet('kikoeru-theme') || 'light';
    document.documentElement.setAttribute('data-theme', savedTheme);
    var tcMeta = document.querySelector('meta[name="theme-color"]');
    if (tcMeta) {
      tcMeta.setAttribute('content', savedTheme === 'oled' ? '#000000' : (savedTheme === 'dark' ? '#1e1e1e' : '#ffffff'));
    }
    if (window.app && typeof window.app.syncPreferencesFromStorage === 'function') {
      try { window.app.syncPreferencesFromStorage(); } catch (e) {}
    }
  }

  function redeemTicket(ticket, fragKeyB64u, toastText) {
    if (!ticket || !fragKeyB64u) return Promise.resolve(false);
    var fragKey = b64uToBytes(fragKeyB64u);
    if (!fragKey || fragKey.length !== 32) return Promise.resolve(false);
    return fetchOkWithTimeout(resolveUrl('/api/helper/api/net-redeem'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket: ticket })
    }, 2500).then(function(res) { return res.json(); }).then(function(data) {
      if (!data || !data.ok || !data.iv || !data.mac || !data.ct) return false;
      var ivBytes = b64uToBytes(data.iv);
      var macBytes = b64uToBytes(data.mac);
      var ctBytes = b64uToBytes(data.ct);
      if (!ivBytes || ivBytes.length !== 16 || !macBytes || macBytes.length !== 32 || !ctBytes) return false;

      var encPrefix = new TextEncoder().encode('enc:');
      var macPrefix = new TextEncoder().encode('mac:');
      var encKey = sha256(concatBytes(encPrefix, fragKey));
      var macKey = sha256(concatBytes(macPrefix, fragKey));
      var expectedMac = hmacSha256(macKey, concatBytes(ivBytes, ctBytes));
      if (!constantTimeBytesEq(expectedMac, macBytes)) return false;

      var plain = chacha20(encKey, ivBytes, ctBytes);
      var handoff = JSON.parse(new TextDecoder().decode(plain));
      if (!handoff || typeof handoff !== 'object') return false;
      var ls = handoff.ls && typeof handoff.ls === 'object' ? handoff.ls : {};
      for (var i = 0; i < SYNC_LS_KEYS.length; i++) {
        var k = SYNC_LS_KEYS[i];
        if (Object.prototype.hasOwnProperty.call(ls, k) && ls[k] != null) lsSet(k, ls[k]);
      }
      if (ls[WAN_ORIGIN_CACHE_KEY]) {
        var safeW = sanitizeHttpOrigin(ls[WAN_ORIGIN_CACHE_KEY], true);
        if (safeW) { detectedWanOrigin = safeW; lsSet(WAN_ORIGIN_CACHE_KEY, safeW); }
      }
      if (ls[LAN_ORIGIN_CACHE_KEY]) {
        var safeL = sanitizeHttpOrigin(ls[LAN_ORIGIN_CACHE_KEY], false);
        if (safeL) { detectedLanOrigin = safeL; lsSet(LAN_ORIGIN_CACHE_KEY, safeL); }
      }
      if (ls[LAN_HTTPS_ORIGIN_CACHE_KEY]) {
        var safeLH = sanitizeHttpOrigin(ls[LAN_HTTPS_ORIGIN_CACHE_KEY], true);
        if (safeLH) { detectedLanHttpsOrigin = safeLH; lsSet(LAN_HTTPS_ORIGIN_CACHE_KEY, safeLH); }
      }
      if (ls['jwt-token']) lsSet('jwt-token', ls['jwt-token']);
      if (typeof handoff.ps === 'string' && handoff.ps) ssSet(PLAYBACK_STATE_KEY, handoff.ps);
      applySyncedPreferencesToDom();
      ssSet(HANDOFF_COOLDOWN_KEY, String(Date.now()));
      if (toastText) ssSet(PENDING_TOAST_KEY, toastText);
      return true;
    }).catch(function() { return false; });
  }

  function snapshotHandoff() {
    if (window.Player && typeof window.Player.savePlaybackSnapshot === 'function') {
      try { window.Player.savePlaybackSnapshot(); } catch (e) {}
    }
    var ls = {};
    var token = lsGet('jwt-token');
    if (token) ls['jwt-token'] = token;
    var wan = getWanOrigin();
    if (wan) ls[WAN_ORIGIN_CACHE_KEY] = wan;
    var lan = detectedLanOrigin || (isPrivateLanHost() ? sanitizeHttpOrigin(location.origin, false) : sanitizeHttpOrigin(lsGet(LAN_ORIGIN_CACHE_KEY), false));
    if (lan) ls[LAN_ORIGIN_CACHE_KEY] = lan;
    var lanHttps = getLanHttpsOrigin();
    if (lanHttps) ls[LAN_HTTPS_ORIGIN_CACHE_KEY] = lanHttps;
    for (var i = 0; i < SYNC_LS_KEYS.length; i++) {
      var k = SYNC_LS_KEYS[i];
      var v = lsGet(k);
      if (v != null) ls[k] = v;
    }
    var ps = ssGet(PLAYBACK_STATE_KEY) || '';
    return { ls: ls, ps: ps };
  }

  function refreshEndpointConfig() {
    fetchOkWithTimeout(resolveUrl('/api/helper/api/net-wan'), { method: 'GET' }, 2500)
      .then(function(res) { return res.json(); })
      .then(function(data) {
        var safeW = sanitizeHttpOrigin(data && data.wanOrigin, true);
        if (safeW) {
          detectedWanOrigin = safeW;
          lsSet(WAN_ORIGIN_CACHE_KEY, safeW);
        }
        var safeLH = sanitizeHttpOrigin(data && data.lanHttpsOrigin, true);
        if (safeLH) {
          detectedLanHttpsOrigin = safeLH;
          lsSet(LAN_HTTPS_ORIGIN_CACHE_KEY, safeLH);
        }
      }).catch(function() {});
  }

  // On-demand line probe & in-place switch (triggered ONLY by request/media timeout, error, or app resume)
  function checkInPlaceLines(isErrorRecovery) {
    if (inPlaceProbing) return inPlaceProbing;

    // Case A: Page is on HTTP LAN (e.g. http://192.168.1.10:28888)
    if (isPrivateLanHost(location.hostname)) {
      inPlaceProbing = probeOriginAlive('', isErrorRecovery ? 800 : 1000).then(function(lanAlive) {
        if (lanAlive) {
          var switchedBack = setActiveApiBase('', activeApiBase ? '已自动切回内网直连' : '');
          return switchedBack;
        }
        var wan = getWanOrigin();
        if (!wan) return false;
        return probeOriginAlive(wan, 2800).then(function(wanAlive) {
          if (!wanAlive) return false;
          var switchedToWan = setActiveApiBase(wan, !activeApiBase ? '已自动切换至公网线路' : '');
          return switchedToWan || activeApiBase === wan;
        });
      }).finally(function() {
        inPlaceProbing = null;
      });
      return inPlaceProbing;
    }

    // Case B: Page is on HTTPS WAN and an HTTPS LAN endpoint is configured
    var lanHttps = getLanHttpsOrigin();
    if (lanHttps && !isLocalDevHost(location.hostname)) {
      inPlaceProbing = probeOriginAlive(lanHttps, isErrorRecovery ? 800 : 950).then(function(lanHttpsAlive) {
        if (lanHttpsAlive) {
          var toLan = setActiveApiBase(lanHttps, !activeApiBase ? '已自动切换至内网直连' : '');
          return toLan || activeApiBase === lanHttps;
        }
        if (activeApiBase === lanHttps) {
          return probeOriginAlive('', 2800).then(function(wanAlive) {
            if (!wanAlive) return false;
            return setActiveApiBase('', '已自动切换至公网线路') || true;
          });
        }
        return false;
      }).finally(function() {
        inPlaceProbing = null;
      });
      return inPlaceProbing;
    }

    // Case C: HTTPS WAN (e.g. iOS Home Screen PWA during Wi-Fi <-> 5G radio switch).
    // Wait 350ms for OS cellular/Wi-Fi socket handoff and verify WAN reachability for automatic retry.
    if (isErrorRecovery) {
      inPlaceProbing = new Promise(function(resolve) { setTimeout(resolve, 350); }).then(function() {
        return probeOriginAlive('', 2500);
      }).finally(function() {
        inPlaceProbing = null;
      });
      return inPlaceProbing;
    }

    return Promise.resolve(false);
  }

  function failoverOnRequestError() {
    return checkInPlaceLines(true);
  }

  function navigateToLanGuarded(targetUrl, timeoutMs) {
    if (switching || isStandalonePwa()) return Promise.resolve(false);
    switching = true;
    var committed = false;
    var onHide = function() { committed = true; };
    window.addEventListener('pagehide', onHide, { once: true });
    return new Promise(function(resolve) {
      var timer = setTimeout(function() {
        window.removeEventListener('pagehide', onHide);
        if (committed) {
          resolve(true);
          return;
        }
        try { window.stop(); } catch (e) {}
        switching = false;
        markLanUnreachable();
        resolve(false);
      }, timeoutMs || 950);
      try {
        location.replace(targetUrl);
      } catch (e) {
        clearTimeout(timer);
        window.removeEventListener('pagehide', onHide);
        switching = false;
        resolve(false);
      }
    });
  }

  function requestLanHandoff(mintTicket) {
    if (isPrivateLanHost(location.hostname) || isLocalDevHost(location.hostname)) {
      return Promise.resolve(null);
    }
    if (!window.crypto || !crypto.subtle) return Promise.resolve(null);
    return crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits'])
      .then(function(kp) {
        return crypto.subtle.exportKey('raw', kp.publicKey).then(function(rawPub) {
          var headers = { 'Content-Type': 'application/json' };
          var token = lsGet('jwt-token') || '';
          if (token) headers['Authorization'] = 'Bearer ' + token.replace(/^Bearer\s+/i, '');
          return fetchOkWithTimeout('/api/helper/api/net-check', {
            method: 'POST',
            headers: headers,
            body: JSON.stringify({
              pub: bytesToB64u(new Uint8Array(rawPub)),
              mintTicket: !!mintTicket,
              handoff: mintTicket ? snapshotHandoff() : undefined
            })
          }, 2500).then(function(res) { return res.json(); }).then(function(data) {
            if (!data || !data.ok || data.m !== 1 || !data.spub || !data.salt || !data.iv || !data.ct) {
              return null;
            }
            var spubBytes = b64uToBytes(data.spub);
            var saltBytes = b64uToBytes(data.salt);
            var ivBytes = b64uToBytes(data.iv);
            var ctBytes = b64uToBytes(data.ct);
            if (!spubBytes || !saltBytes || !ivBytes || !ctBytes) return null;
            return crypto.subtle.importKey('raw', spubBytes, { name: 'ECDH', namedCurve: 'P-256' }, false, [])
              .then(function(serverPubKey) {
                return crypto.subtle.deriveBits({ name: 'ECDH', public: serverPubKey }, kp.privateKey, 256);
              }).then(function(sharedBits) {
                return crypto.subtle.importKey('raw', sharedBits, 'HKDF', false, ['deriveKey']);
              }).then(function(hkdfKey) {
                return crypto.subtle.deriveKey(
                  { name: 'HKDF', hash: 'SHA-256', salt: saltBytes, info: new TextEncoder().encode('kikoeru-net-e2ee-v1') },
                  hkdfKey,
                  { name: 'AES-GCM', length: 256 },
                  false,
                  ['decrypt']
                );
              }).then(function(aesKey) {
                return crypto.subtle.decrypt({ name: 'AES-GCM', iv: ivBytes }, aesKey, ctBytes);
              }).then(function(plainBuf) {
                var parsed = JSON.parse(new TextDecoder().decode(plainBuf));
                if (!parsed) return null;
                if (parsed.wanOrigin) {
                  var safeWan = sanitizeHttpOrigin(parsed.wanOrigin, true);
                  if (safeWan) { detectedWanOrigin = safeWan; lsSet(WAN_ORIGIN_CACHE_KEY, safeWan); }
                }
                if (parsed.lanHttpsOrigin) {
                  var safeLH = sanitizeHttpOrigin(parsed.lanHttpsOrigin, true);
                  if (safeLH) { detectedLanHttpsOrigin = safeLH; lsSet(LAN_HTTPS_ORIGIN_CACHE_KEY, safeLH); }
                }
                var safeLan = sanitizeHttpOrigin(parsed.lanOrigin, false);
                if (safeLan) {
                  detectedLanOrigin = safeLan;
                  lsSet(LAN_ORIGIN_CACHE_KEY, safeLan);
                  parsed.lanOrigin = safeLan;
                }
                return parsed;
              });
          });
        });
      }).catch(function() { return null; });
  }

  function probeAndMaybeSwitchToLan() {
    if (checkingLanAvailable || switching) return Promise.resolve(false);
    if (isPrivateLanHost(location.hostname) || isLocalDevHost(location.hostname)) {
      return Promise.resolve(false);
    }
    if (getLanHttpsOrigin()) {
      return checkInPlaceLines(false);
    }
    if (isStandalonePwa()) {
      return Promise.resolve(false);
    }
    if (inCooldown() || isLanMarkedUnreachable()) {
      return Promise.resolve(false);
    }
    if (isMediaActivelyPlaying()) {
      pendingLanSwitchWhenIdle = true;
      return Promise.resolve(false);
    }
    pendingLanSwitchWhenIdle = false;
    checkingLanAvailable = true;
    return requestLanHandoff(true).then(function(info) {
      checkingLanAvailable = false;
      if (!info) return false;
      if (info.lanHttpsOrigin) {
        return checkInPlaceLines(false);
      }
      if (!info.lanOrigin || !info.ticket || !info.key || isStandalonePwa()) {
        return false;
      }
      if (isMediaActivelyPlaying()) {
        pendingLanSwitchWhenIdle = true;
        return false;
      }
      var path = location.pathname + location.search;
      var th = encodeURIComponent(getCurrentThemeParam());
      return navigateToLanGuarded(
        info.lanOrigin + path + '#kh=' + info.ticket + '.' + info.key + '&kh_from=wan&th=' + th,
        950
      );
    }).catch(function() {
      checkingLanAvailable = false;
      return false;
    });
  }

  function startupGate() {
    lastResumeCheckAt = Date.now();
    if (isPrivateLanHost(location.hostname)) {
      return probeOriginAlive('', 1000).then(function(lanAlive) {
        if (!lanAlive) {
          var wan = getWanOrigin();
          if (wan) setActiveApiBase(wan, '已自动切换至公网线路');
          syncWanToLanScan(WAN_TO_LAN_SCAN_MS);
          return false;
        }
        var toastMsg = incomingFromWan ? '已自动切换至内网直连' : '';
        var p = incomingTicket ? redeemTicket(incomingTicket, incomingFragmentKey, toastMsg) : Promise.resolve(false);
        incomingTicket = '';
        incomingFragmentKey = '';
        return p.then(function() {
          applySyncedPreferencesToDom();
          warmRouteHtmlCache('/');
          warmRouteHtmlCache(location.pathname + location.search);
          refreshEndpointConfig();
          syncWanToLanScan();
          return false;
        });
      });
    }

    var redeemP = incomingTicket
      ? redeemTicket(incomingTicket, incomingFragmentKey, '已自动切换至公网线路')
      : Promise.resolve(false);
    incomingTicket = '';
    incomingFragmentKey = '';
    return redeemP.then(function() {
      applySyncedPreferencesToDom();
      if (!isLocalDevHost(location.hostname)) {
        refreshEndpointConfig();
        setTimeout(function() {
          probeAndMaybeSwitchToLan().finally(function() {
            syncWanToLanScan(WAN_TO_LAN_SCAN_MS);
          });
        }, 120);
      }
      return false;
    });
  }

  var ready = startupGate();

  function onAuthSuccess() {
    refreshEndpointConfig();
    if (isPrivateLanHost(location.hostname)) {
      checkInPlaceLines(false);
      return;
    }
    if (!isLocalDevHost(location.hostname)) {
      ssRemove(LAN_UNREACHABLE_UNTIL_KEY);
      probeAndMaybeSwitchToLan();
    }
  }

  // Trigger failover automatically if any /api/* image (cover, book page, recording thumb) fails
  window.addEventListener('error', function(e) {
    var t = e && e.target;
    if (!t || t.tagName !== 'IMG') return;
    var src = t.getAttribute('src') || '';
    if (src.indexOf('/api/') < 0) return;
    var now = Date.now();
    if (now - lastImgErrorProbeAt < 2000) return;
    lastImgErrorProbeAt = now;
    failoverOnRequestError();
  }, true);

  // Event-driven recovery (NO periodic timer!)
  window.addEventListener('online', function() {
    ssRemove(LAN_UNREACHABLE_UNTIL_KEY);
    if (isPrivateLanHost(location.hostname) || getLanHttpsOrigin()) {
      checkInPlaceLines(false);
    } else if (!isLocalDevHost(location.hostname)) {
      probeAndMaybeSwitchToLan();
    }
  });

  if (navigator.connection && typeof navigator.connection.addEventListener === 'function') {
    navigator.connection.addEventListener('change', function() {
      ssRemove(LAN_UNREACHABLE_UNTIL_KEY);
      if (isPrivateLanHost(location.hostname) || getLanHttpsOrigin()) {
        checkInPlaceLines(false);
      } else if (!isLocalDevHost(location.hostname)) {
        probeAndMaybeSwitchToLan();
      }
    });
  }

  document.addEventListener('visibilitychange', function() {
    if (document.hidden) {
      stopWanToLanScan();
      return;
    }
    var now = Date.now();
    if (now - lastResumeCheckAt >= 10000) {
      lastResumeCheckAt = now;
      tryUpgradeToLan().finally(function() {
        syncWanToLanScan(WAN_TO_LAN_SCAN_MS);
      });
    } else {
      syncWanToLanScan(WAN_TO_LAN_SCAN_MS);
    }
  });

  window.addEventListener('pageshow', function(e) {
    if (e && e.persisted) {
      applySyncedPreferencesToDom();
      if (isPrivateLanHost(location.hostname) || getLanHttpsOrigin()) {
        checkInPlaceLines(false);
      }
    }
  });

  function consumePendingToast() {
    var msg = ssGet(PENDING_TOAST_KEY) || '';
    if (msg) ssRemove(PENDING_TOAST_KEY);
    return msg;
  }

  window.NetSwitch = {
    ready: ready,
    isLanHost: isPrivateLanHost,
    isLocalHost: isLocalDevHost,
    isStandalonePwa: isStandalonePwa,
    isUsingLanLine: isUsingLanLine,
    isSwitching: function() { return switching; },
    getApiBase: function() { return activeApiBase; },
    resolveUrl: resolveUrl,
    getWanOrigin: getWanOrigin,
    getLanOrigin: function() { return detectedLanOrigin; },
    fetchWithFailover: fetchWithFailover,
    maybeFailoverToWan: function() { return failoverOnRequestError(); },
    failoverOnRequestError: failoverOnRequestError,
    notifyNetworkError: function() { failoverOnRequestError(); },
    warmRouteHtmlCache: warmRouteHtmlCache,
    refreshHtmlCache: refreshHtmlCache,
    onBaseChange: function(fn) { if (typeof fn === 'function') baseChangeListeners.push(fn); },
    onMediaIdle: function() {
      if (pendingLanSwitchWhenIdle && !isPrivateLanHost() && !isLocalDevHost()) {
        probeAndMaybeSwitchToLan();
      }
    },
    consumePendingToast: consumePendingToast,
    onAuthSuccess: onAuthSuccess
  };
})();
