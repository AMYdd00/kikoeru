// Full-screen server status monitor: updating / server unavailable, with fast LAN->WAN failover.
(function () {
  var overlay = document.getElementById('serverStatus');
  if (!overlay) return;
  var appRoot = document.getElementById('app');
  var titleEl = document.getElementById('serverStatusTitle');
  var descEl = document.getElementById('serverStatusDesc');
  var actionBtn = document.getElementById('serverStatusAction');
  var versionEl = document.querySelector('link[href*="/css/app.css"]') || document.querySelector('script[src*="/js/app.js"]');
  var versionText = versionEl ? String(versionEl.getAttribute('href') || versionEl.getAttribute('src') || '') : '';
  var versionMatch = versionText.match(/[?&]v=(\d+)/);
  var pageVersion = versionMatch ? versionMatch[1] : '';
  var OFFLINE_AFTER = 3500;
  var HEALTHY_WAN_INTERVAL = 60000;
  var HEALTHY_LAN_INTERVAL = 15000;
  var FAST_RETRY_INTERVAL = 2000;
  var POLL_TIMEOUT = 1800;
  var state = '';
  var inFlight = false;
  var failureSince = 0;
  var lanFailStreak = 0;
  var healthyStreak = 0;
  var mismatchSince = 0;
  var checkTimer = 0;
  var lastCheckAt = 0;
  var lastNudgeAt = 0;
  var reloadScheduled = false;
  var actionBusy = false;
  var dismissedUpdateVersion = '';
  var noticePillEl = null;

  function reloadWithFreshHtml() {
    var p = (window.NetSwitch && window.NetSwitch.refreshHtmlCache)
      ? window.NetSwitch.refreshHtmlCache()
      : Promise.resolve();
    p.finally(function () {
      location.reload();
    });
  }

  function showUpdateNotice(serverVersion) {
    if (dismissedUpdateVersion && dismissedUpdateVersion === serverVersion) return;
    if (!noticePillEl) {
      noticePillEl = document.createElement('div');
      noticePillEl.id = 'updateNoticePill';
      noticePillEl.className = 'update-notice-pill liquid-glass';
      noticePillEl.setAttribute('data-glass-variant', 'pill');
      noticePillEl.setAttribute('role', 'status');
      noticePillEl.innerHTML = '<button type="button" class="update-notice-main">发现新版本 · 点击刷新</button><button type="button" class="update-notice-close" aria-label="稍后提醒">×</button>';
      noticePillEl.querySelector('.update-notice-main').addEventListener('click', function () {
        reloadWithFreshHtml();
      });
      noticePillEl.querySelector('.update-notice-close').addEventListener('click', function () {
        dismissedUpdateVersion = serverVersion || dismissedUpdateVersion || '1';
        if (noticePillEl) noticePillEl.classList.remove('show');
      });
      document.body.appendChild(noticePillEl);
    }
    noticePillEl.setAttribute('data-version', serverVersion || '');
    requestAnimationFrame(function () {
      if (noticePillEl) noticePillEl.classList.add('show');
    });
  }
  function hideUpdateNotice() {
    if (noticePillEl) noticePillEl.classList.remove('show');
  }

  function storageGet(key) { try { return Number(sessionStorage.getItem(key) || 0); } catch (e) { return 0; } }
  function storageSet(key, value) { try { sessionStorage.setItem(key, String(value)); } catch (e) {} }

  function setOverlay(kind, title, desc, action) {
    if (state !== kind) overlay.setAttribute('data-state', kind);
    state = kind;
    titleEl.textContent = title;
    descEl.textContent = desc;
    actionBtn.textContent = action;
    if (overlay.hidden) {
      overlay.hidden = false;
      if (appRoot) appRoot.inert = true;
    }
  }
  function hideOverlay() {
    if (!overlay.hidden) overlay.hidden = true;
    if (appRoot) appRoot.inert = false;
    state = '';
    mismatchSince = 0;
  }
  function resolveProbeUrl(path) {
    return (window.NetSwitch && window.NetSwitch.resolveUrl) ? window.NetSwitch.resolveUrl(path) : path;
  }

  function fetchText(url, timeoutMs) {
    var ctrl = null;
    try { ctrl = new AbortController(); } catch (e) {}
    var timer = 0;
    var timeout = new Promise(function (_, reject) {
      timer = setTimeout(function () {
        if (ctrl) { try { ctrl.abort(); } catch (e) {} }
        reject(new Error('timeout'));
      }, timeoutMs);
    });
    var fullUrl = resolveProbeUrl(url);
    var isCross = /^https?:\/\//i.test(fullUrl) && fullUrl.indexOf(location.origin) !== 0;
    var request = fetch(fullUrl, {
      cache: 'no-store',
      mode: isCross ? 'cors' : 'same-origin',
      signal: ctrl ? ctrl.signal : undefined
    }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.text();
    });
    return Promise.race([request, timeout]).then(function (text) { clearTimeout(timer); return text; }, function (err) { clearTimeout(timer); throw err; });
  }
  function fetchJson(url) {
    return fetchText(url, POLL_TIMEOUT).then(function (text) { try { return JSON.parse(text); } catch (e) { return null; } }).catch(function () { return null; });
  }
  function healthyInterval() {
    var isLan = !!(window.NetSwitch && window.NetSwitch.isLanHost && window.NetSwitch.isLanHost());
    return isLan ? HEALTHY_LAN_INTERVAL : HEALTHY_WAN_INTERVAL;
  }
  function schedule(ms) {
    if (reloadScheduled) return;
    if (checkTimer) { clearTimeout(checkTimer); checkTimer = 0; }
    if (document.hidden && !state && !failureSince && !mismatchSince) return;
    checkTimer = setTimeout(check, ms || healthyInterval());
  }
  function maybeReload(key, delay) {
    if (reloadScheduled) return true;
    var last = storageGet(key);
    if (Date.now() - last < 15000) return false;
    storageSet(key, Date.now());
    reloadScheduled = true;
    if (checkTimer) { clearTimeout(checkTimer); checkTimer = 0; }
    setTimeout(function () { reloadWithFreshHtml(); }, delay || 400);
    return true;
  }
  async function check() {
    if (inFlight || reloadScheduled) return;
    if (window.NetSwitch && window.NetSwitch.isSwitching && window.NetSwitch.isSwitching()) return;
    inFlight = true;
    lastCheckAt = Date.now();
    if (checkTimer) { clearTimeout(checkTimer); checkTimer = 0; }
    var healthy = false;
    var versionData = null;
    try {
      var verText = await fetchText('/app-version.json', POLL_TIMEOUT);
      var parsed = JSON.parse(verText);
      if (parsed && typeof parsed === 'object') {
        versionData = parsed;
        healthy = true;
      }
    } catch (e) { healthy = false; }
    if (!healthy) {
      try {
        var text = await fetchText('/api/health', POLL_TIMEOUT);
        healthy = text.trim().toUpperCase().indexOf('OK') === 0;
      } catch (e) { healthy = false; }
    }
    if (!healthy) {
      inFlight = false;
      healthyStreak = 0;
      lanFailStreak += 1;
      if (!failureSince) failureSince = Date.now();
      // Immediately attempt in-place line switch before showing any offline overlay
      if (lanFailStreak >= 1 && window.NetSwitch && window.NetSwitch.failoverOnRequestError) {
        var switched = false;
        try { switched = await window.NetSwitch.failoverOnRequestError(); } catch (e) {}
        if (switched) {
          schedule(300);
          return;
        }
      }
      if (state !== 'offline' && Date.now() - failureSince >= OFFLINE_AFTER) {
        setOverlay('offline', '服务器无响应', '暂时连不上当前节点，正在自动重试…', '立即重试');
      }
      schedule(FAST_RETRY_INTERVAL);
      return;
    }
    failureSince = 0;
    lanFailStreak = 0;
    healthyStreak += 1;
    var serverVersion = versionData && versionData.version != null ? String(versionData.version) : '';
    var mismatch = !!(pageVersion && serverVersion && serverVersion !== pageVersion);
    var marker = {};
    if (mismatch || state === 'updating') {
      marker = (await fetchJson('/updating.json')) || {};
    }
    inFlight = false;
    var updatingMarker = marker.updating === true || marker.active === true || !!marker.version;
    if (mismatch) {
      if (!mismatchSince) mismatchSince = Date.now();
    } else {
      mismatchSince = 0;
    }
    if (state === 'offline') {
      if (healthyStreak >= 2) {
        setOverlay('offline', '服务器无响应', '已重新连接，正在刷新页面…', '立即重试');
        if (!maybeReload('kikoeru-reconnect-reload-at', 350)) {
          setOverlay('offline', '服务器无响应', '服务器已恢复，请点下方按钮重新加载', '重新加载');
        }
        return;
      }
      setOverlay('offline', '服务器无响应', '已检测到服务器，正在确认连接…', '立即重试');
      schedule(1200);
      return;
    }
    if (mismatch || updatingMarker) {
      if (updatingMarker) {
        hideUpdateNotice();
        setOverlay('updating', '正在更新', '服务正在更新，完成后会自动刷新…', '刷新页面');
        schedule(FAST_RETRY_INTERVAL);
        return;
      }
      window.__kikoeruPendingVersionReload = true;
      if (window.NetSwitch && window.NetSwitch.refreshHtmlCache) {
        window.NetSwitch.refreshHtmlCache();
      }
      if (state === 'updating') hideOverlay();
      showUpdateNotice(serverVersion);
      return;
    }
    window.__kikoeruPendingVersionReload = false;
    hideUpdateNotice();
    if (state === 'updating') hideOverlay();
  }
  window.__kikoeruStatusNudge = function () {
    if (reloadScheduled || inFlight) return;
    var now = Date.now();
    if (now - lastNudgeAt < 1500) return;
    lastNudgeAt = now;
    if (checkTimer) { clearTimeout(checkTimer); checkTimer = 0; }
    check();
  };
  actionBtn.addEventListener('click', function () {
    if (state === 'updating' || actionBtn.textContent === '重新加载') { reloadWithFreshHtml(); return; }
    if (actionBusy) return;
    actionBusy = true;
    actionBtn.disabled = true;
    descEl.textContent = '正在重新连接…';
    setTimeout(function () { actionBusy = false; actionBtn.disabled = false; }, 1200);
    if (checkTimer) { clearTimeout(checkTimer); checkTimer = 0; }
    check();
  });
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) {
      if (!state && !failureSince && !mismatchSince && checkTimer) {
        clearTimeout(checkTimer);
        checkTimer = 0;
      }
      return;
    }
    if (!inFlight && !reloadScheduled && (state || Date.now() - lastCheckAt >= 30000)) {
      if (checkTimer) { clearTimeout(checkTimer); checkTimer = 0; }
      check();
    }
  });
  window.addEventListener('online', function () { if (!inFlight && !reloadScheduled) check(); });
  window.addEventListener('offline', function () {
    if (reloadScheduled) return;
    if (checkTimer) { clearTimeout(checkTimer); checkTimer = 0; }
    if (!inFlight) check();
  });
  window.addEventListener('pageshow', function () {
    if (!inFlight && !reloadScheduled && (state || Date.now() - lastCheckAt >= 30000)) check();
  });
  (window.NetSwitch && window.NetSwitch.ready ? window.NetSwitch.ready : Promise.resolve(false)).then(function (redirecting) {
    if (!redirecting) check();
  });
})();
