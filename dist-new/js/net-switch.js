// Admin-only E2EE automatic LAN-first routing & WAN failover.
// Contains zero hardcoded IPs, domains, or server address hints.
(function() {
  var HANDOFF_COOLDOWN_KEY = 'kikoeru-net-handoff-at';
  var LAN_UNREACHABLE_UNTIL_KEY = 'kikoeru-lan-unreachable-until';
  var PENDING_TOAST_KEY = 'kikoeru-net-toast';
  var PLAYBACK_STATE_KEY = 'kikoeru-playback-state';
  var HANDOFF_COOLDOWN_MS = 12 * 1000;
  var LAN_UNREACHABLE_MS = 5 * 60 * 1000;
  var SYNC_LS_KEYS = [
    'kikoeru-theme',
    'kikoeru-cols',
    'kikoeru-tags',
    'kikoeru-sort',
    'kikoeru-sort-dir',
    'kikoeru-full-zh',
    'kikoeru-net-speed-enabled'
  ];

  var switching = false;
  var lastVisibilityCheckAt = 0;
  var pendingLanSwitch = false;
  var pendingLanTimer = 0;
  var standbyKey = null;
  var standbyIv = null;
  var standbyCt = null;
  var standbyLoading = false;
  var incomingTicket = '';

  function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, String(v)); } catch (e) {} }
  function ssGet(k) { try { return sessionStorage.getItem(k); } catch (e) { return null; } }
  function ssSet(k, v) { try { sessionStorage.setItem(k, String(v)); } catch (e) {} }
  function ssRemove(k) { try { sessionStorage.removeItem(k); } catch (e) {} }

  function bytesToB64u(bytes) {
    var bin = '';
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function b64uToBytes(b64u) {
    var b64 = String(b64u || '').replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4) b64 += '=';
    var bin = atob(b64);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  // RFC 8439 ChaCha20 matching OpenSSL 'chacha20' (iv16 = [counter32LE || nonce12]).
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

  function decodeJwtPayload(token) {
    try {
      var raw = String(token || '').replace(/^Bearer\s+/i, '');
      var parts = raw.split('.');
      if (parts.length !== 3) return null;
      var json = new TextDecoder().decode(b64uToBytes(parts[1]));
      return JSON.parse(json);
    } catch (e) { return null; }
  }

  function isAdminJwt() {
    var token = lsGet('jwt-token');
    if (!token) return false;
    var p = decodeJwtPayload(token);
    if (!p || p.group !== 'administrator') return false;
    if (p.exp && p.exp * 1000 <= Date.now()) return false;
    return true;
  }

  function isLocalDevHost(h) {
    h = String(h || location.hostname || '').toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1';
  }

  function isPrivateLanHost(h) {
    h = String(h || location.hostname || '').toLowerCase();
    return /^(192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)$/.test(h) || /\.local$/i.test(h);
  }

  function inCooldown() {
    var at = Number(ssGet(HANDOFF_COOLDOWN_KEY) || 0);
    return at > 0 && (Date.now() - at) < HANDOFF_COOLDOWN_MS;
  }

  function isLanMarkedUnreachable() {
    var until = Number(ssGet(LAN_UNREACHABLE_UNTIL_KEY) || 0);
    return until > 0 && Date.now() < until;
  }

  function waitForDomReady() {
    if (document.readyState !== 'loading') return Promise.resolve();
    return new Promise(function(resolve) {
      document.addEventListener('DOMContentLoaded', function() { resolve(); }, { once: true });
    });
  }

  function fetchWithTimeout(url, opts, timeoutMs) {
    var ctrl = null;
    try { ctrl = new AbortController(); } catch (e) {}
    var timer = 0;
    var reqOpts = Object.assign({ cache: 'no-store' }, opts || {});
    if (ctrl) reqOpts.signal = ctrl.signal;
    var timeoutP = new Promise(function(_, reject) {
      timer = setTimeout(function() {
        if (ctrl) { try { ctrl.abort(); } catch (e) {} }
        reject(new Error('timeout'));
      }, timeoutMs || 2500);
    });
    var reqP = fetch(url, reqOpts).then(function(res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res;
    });
    return Promise.race([reqP, timeoutP]).then(function(res) {
      clearTimeout(timer);
      return res;
    }, function(err) {
      clearTimeout(timer);
      throw err;
    });
  }

  // Strip one-time opaque handoff hash immediately on load (never carries JWT in URL).
  (function captureHash() {
    var hash = String(location.hash || '');
    if (!hash) return;
    var mTicket = hash.match(/(?:^#|&)kh=([A-Za-z0-9_-]{40,64})(?:&|$)/);
    var mWan = /(?:^#|&)kh_wan=1(?:&|$)/.test(hash);
    if (!mTicket && !mWan) return;
    try {
      history.replaceState(null, '', location.pathname + location.search);
    } catch (e) {}
    if (mTicket) incomingTicket = mTicket[1];
    if (mWan) {
      ssSet(HANDOFF_COOLDOWN_KEY, String(Date.now()));
      ssSet(PENDING_TOAST_KEY, '内网不可达，已切换至公网连接');
    }
  })();

  function redeemTicket(ticket) {
    if (!ticket || !window.crypto || !crypto.getRandomValues) return Promise.resolve(false);
    var key = new Uint8Array(32);
    var iv = new Uint8Array(16);
    crypto.getRandomValues(key);
    crypto.getRandomValues(iv);
    return fetchWithTimeout('/api/helper/api/net-redeem', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket: ticket, key: bytesToB64u(key), iv: bytesToB64u(iv) })
    }, 3000).then(function(res) { return res.json(); }).then(function(data) {
      if (!data || !data.ok || !data.ct) return false;
      var plain = chacha20(key, iv, b64uToBytes(data.ct));
      var handoff = JSON.parse(new TextDecoder().decode(plain));
      if (!handoff || typeof handoff !== 'object') return false;
      var ls = handoff.ls && typeof handoff.ls === 'object' ? handoff.ls : {};
      for (var i = 0; i < SYNC_LS_KEYS.length; i++) {
        var k = SYNC_LS_KEYS[i];
        if (Object.prototype.hasOwnProperty.call(ls, k) && ls[k] != null) lsSet(k, ls[k]);
      }
      if (ls['jwt-token']) lsSet('jwt-token', ls['jwt-token']);
      if (typeof handoff.ps === 'string' && handoff.ps) ssSet(PLAYBACK_STATE_KEY, handoff.ps);
      ssSet(HANDOFF_COOLDOWN_KEY, String(Date.now()));
      ssSet(PENDING_TOAST_KEY, '已检测到内网，切换至内网直连');
      return true;
    }).catch(function() { return false; });
  }

  function snapshotHandoff() {
    var ls = {};
    var token = lsGet('jwt-token');
    if (token) ls['jwt-token'] = token;
    for (var i = 0; i < SYNC_LS_KEYS.length; i++) {
      var k = SYNC_LS_KEYS[i];
      var v = lsGet(k);
      if (v != null) ls[k] = v;
    }
    var ps = ssGet(PLAYBACK_STATE_KEY) || '';
    return { ls: ls, ps: ps };
  }

  function initLanStandby() {
    if (standbyLoading || standbyCt || !isPrivateLanHost(location.hostname) || !isAdminJwt()) return;
    if (!window.crypto || !crypto.getRandomValues) return;
    standbyLoading = true;
    var key = new Uint8Array(32);
    var iv = new Uint8Array(16);
    crypto.getRandomValues(key);
    crypto.getRandomValues(iv);
    var token = lsGet('jwt-token') || '';
    fetchWithTimeout('/api/helper/api/net-check', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + token.replace(/^Bearer\s+/i, '')
      },
      body: JSON.stringify({ mode: 'lan-standby', key: bytesToB64u(key), iv: bytesToB64u(iv) })
    }, 3000).then(function(res) { return res.json(); }).then(function(data) {
      if (data && data.ok && data.m === 1 && data.ct) {
        standbyKey = key;
        standbyIv = iv;
        standbyCt = b64uToBytes(data.ct);
      }
    }).catch(function() {}).finally(function() { standbyLoading = false; });
  }

  function probeWanAlive(wanOrigin, timeoutMs) {
    var base = String(wanOrigin || '').replace(/\/+$/, '');
    if (!base) return Promise.resolve(false);
    return new Promise(function(resolve) {
      var done = false;
      var img = new Image();
      var timer = setTimeout(function() { finish(false); }, timeoutMs || 3000);
      function finish(ok) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        img.onload = null;
        img.onerror = null;
        resolve(ok);
      }
      img.onload = function() { finish(img.naturalWidth > 0); };
      img.onerror = function() { finish(false); };
      img.src = base + '/statics/app-logo-128x128.png?_=' + Date.now();
    });
  }

  function maybeFailoverToWan() {
    if (switching || !isPrivateLanHost(location.hostname) || inCooldown()) return Promise.resolve(false);
    if (!standbyKey || !standbyIv || !standbyCt) return Promise.resolve(false);
    var wanOrigin = '';
    try {
      var plain = chacha20(standbyKey, standbyIv, standbyCt);
      var parsed = JSON.parse(new TextDecoder().decode(plain));
      wanOrigin = parsed && parsed.wanOrigin ? String(parsed.wanOrigin).replace(/\/+$/, '') : '';
    } catch (e) { return Promise.resolve(false); }
    if (!wanOrigin || wanOrigin === String(location.origin).replace(/\/+$/, '')) return Promise.resolve(false);
    return probeWanAlive(wanOrigin, 3000).then(function(alive) {
      if (!alive) return false;
      switching = true;
      try {
        location.replace(wanOrigin + location.pathname + location.search + '#kh_wan=1');
        return true;
      } catch (e) {
        switching = false;
        return false;
      }
    });
  }

  function collectClientProbes() {
    var pTrace = fetchWithTimeout('/cdn-cgi/trace?_=' + Date.now(), {}, 1100)
      .then(function(res) { return res.text(); })
      .then(function(text) {
        var m = String(text || '').match(/(?:^|\n)ip=([^\r\n]+)/i);
        return m && m[1] ? m[1].trim() : '';
      }).catch(function() { return ''; });
    var pCn = fetchWithTimeout('https://myip.ipip.net', {}, 1200)
      .then(function(res) { return res.text(); })
      .then(function(text) {
        var m = String(text || '').match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/);
        return m && m[0] ? m[0] : '';
      }).catch(function() { return ''; });
    return Promise.all([pTrace, pCn]).then(function(list) {
      return list.filter(Boolean);
    });
  }

  function navigateToLanGuarded(targetUrl, timeoutMs) {
    if (switching) return Promise.resolve(false);
    return waitForDomReady().then(function() {
      if (switching) return false;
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
          ssSet(LAN_UNREACHABLE_UNTIL_KEY, String(Date.now() + LAN_UNREACHABLE_MS));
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
    });
  }

  function checkAndSwitchToLan(isSoftGate) {
    if (!isAdminJwt() || isPrivateLanHost(location.hostname) || isLocalDevHost(location.hostname)) {
      return Promise.resolve(false);
    }
    if (!window.crypto || !crypto.subtle || inCooldown() || isLanMarkedUnreachable()) {
      return Promise.resolve(false);
    }
    var token = lsGet('jwt-token') || '';
    return Promise.all([
      crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']),
      collectClientProbes()
    ]).then(function(pair) {
      var kp = pair[0];
      var probes = pair[1];
      return crypto.subtle.exportKey('raw', kp.publicKey).then(function(rawPub) {
        return fetchWithTimeout('/api/helper/api/net-check', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer ' + token.replace(/^Bearer\s+/i, '')
          },
          body: JSON.stringify({
            pub: bytesToB64u(new Uint8Array(rawPub)),
            probes: probes,
            handoff: snapshotHandoff()
          })
        }, 3000).then(function(res) { return res.json(); }).then(function(data) {
          if (!data || !data.ok || data.m !== 1 || !data.spub || !data.salt || !data.iv || !data.ct) {
            return false;
          }
          return crypto.subtle.importKey(
            'raw',
            b64uToBytes(data.spub),
            { name: 'ECDH', namedCurve: 'P-256' },
            false,
            []
          ).then(function(serverPubKey) {
            return crypto.subtle.deriveBits({ name: 'ECDH', public: serverPubKey }, kp.privateKey, 256);
          }).then(function(sharedBits) {
            return crypto.subtle.importKey('raw', sharedBits, 'HKDF', false, ['deriveKey']);
          }).then(function(hkdfKey) {
            return crypto.subtle.deriveKey(
              {
                name: 'HKDF',
                hash: 'SHA-256',
                salt: b64uToBytes(data.salt),
                info: new TextEncoder().encode('kikoeru-net-e2ee-v1')
              },
              hkdfKey,
              { name: 'AES-GCM', length: 256 },
              false,
              ['decrypt']
            );
          }).then(function(aesKey) {
            return crypto.subtle.decrypt(
              { name: 'AES-GCM', iv: b64uToBytes(data.iv) },
              aesKey,
              b64uToBytes(data.ct)
            );
          }).then(function(plainBuf) {
            var res = JSON.parse(new TextDecoder().decode(plainBuf));
            if (!res || !res.lanOrigin || !res.ticket) return false;
            var target = String(res.lanOrigin).replace(/\/+$/, '');
            if (!target || target === String(location.origin).replace(/\/+$/, '')) return false;
            var path = location.pathname === '/login' ? '/' : (location.pathname + location.search);
            var url = target + path + '#kh=' + res.ticket;
            if (!isSoftGate && isPlayerPlaying()) {
              scheduleDeferredLanSwitch(url);
              return false;
            }
            return navigateToLanGuarded(url, 950);
          });
        });
      });
    }).catch(function() { return false; });
  }

  function isPlayerPlaying() {
    try { return !!(window.Player && window.Player.isPlaying); } catch (e) { return false; }
  }

  function scheduleDeferredLanSwitch(url) {
    if (pendingLanTimer) return;
    pendingLanSwitch = true;
    pendingLanTimer = setInterval(function() {
      if (!pendingLanSwitch || !isAdminJwt()) {
        pendingLanSwitch = false;
        clearInterval(pendingLanTimer);
        pendingLanTimer = 0;
        return;
      }
      if (!isPlayerPlaying()) {
        pendingLanSwitch = false;
        clearInterval(pendingLanTimer);
        pendingLanTimer = 0;
        navigateToLanGuarded(url, 950);
      }
    }, 1500);
  }

  function startupGate() {
    if (incomingTicket) {
      var t = incomingTicket;
      incomingTicket = '';
      return redeemTicket(t).then(function() {
        if (isPrivateLanHost(location.hostname) && isAdminJwt()) initLanStandby();
        return false;
      });
    }
    if (!isAdminJwt()) return Promise.resolve(false);
    if (isPrivateLanHost(location.hostname)) {
      initLanStandby();
      return Promise.resolve(false);
    }
    if (isLocalDevHost(location.hostname) || inCooldown() || isLanMarkedUnreachable()) {
      return Promise.resolve(false);
    }
    return new Promise(function(resolve) {
      var settled = false;
      var gateTimer = 0;
      function finish(val) {
        if (settled) return;
        settled = true;
        if (gateTimer) { clearTimeout(gateTimer); gateTimer = 0; }
        resolve(val);
      }
      waitForDomReady().then(function() {
        if (settled) return;
        gateTimer = setTimeout(function() { finish(false); }, 350);
      });
      checkAndSwitchToLan(true).then(function(switched) {
        finish(!!switched);
      });
    });
  }

  var ready = startupGate();

  function onAuthSuccess() {
    if (!isAdminJwt()) return;
    if (isPrivateLanHost(location.hostname)) {
      initLanStandby();
      return;
    }
    if (!isLocalDevHost(location.hostname)) {
      ssRemove(LAN_UNREACHABLE_UNTIL_KEY);
      checkAndSwitchToLan(false);
    }
  }

  window.addEventListener('online', function() {
    ssRemove(LAN_UNREACHABLE_UNTIL_KEY);
    if (isAdminJwt() && !isPrivateLanHost(location.hostname) && !isLocalDevHost(location.hostname)) {
      checkAndSwitchToLan(false);
    }
  });

  document.addEventListener('visibilitychange', function() {
    if (document.hidden || !isAdminJwt()) return;
    if (isPrivateLanHost(location.hostname) || isLocalDevHost(location.hostname)) return;
    var now = Date.now();
    if (now - lastVisibilityCheckAt < 20000) return;
    lastVisibilityCheckAt = now;
    checkAndSwitchToLan(false);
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
    isSwitching: function() { return switching; },
    maybeFailoverToWan: maybeFailoverToWan,
    consumePendingToast: consumePendingToast,
    onAuthSuccess: onAuthSuccess
  };
})();
