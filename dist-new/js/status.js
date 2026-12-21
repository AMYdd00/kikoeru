// Full-screen server status monitor: updating / server unavailable, with grace delay.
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
    var OFFLINE_AFTER = 4000;
    var CHECK_EVERY = 2000;
    var POLL_TIMEOUT = 2500;
    var UPDATE_SETTLE = 1200;
    var state = '';
    var inFlight = false;
    var failureSince = 0;
    var healthyStreak = 0;
    var mismatchSince = 0;
    var checkTimer = 0;
    var reloadScheduled = false;
    var actionBusy = false;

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
      var request = fetch(url, { cache: 'no-store', signal: ctrl ? ctrl.signal : undefined }).then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.text();
      });
      return Promise.race([request, timeout]).then(function (text) { clearTimeout(timer); return text; }, function (err) { clearTimeout(timer); throw err; });
    }
    function fetchJson(url) {
      return fetchText(url, POLL_TIMEOUT).then(function (text) { try { return JSON.parse(text); } catch (e) { return null; } }).catch(function () { return null; });
    }
    function schedule(ms) {
      if (reloadScheduled) return;
      if (checkTimer) clearTimeout(checkTimer);
      checkTimer = setTimeout(check, ms || CHECK_EVERY);
    }
    function maybeReload(key, delay) {
      if (reloadScheduled) return true;
      var last = storageGet(key);
      if (Date.now() - last < 15000) return false;
      storageSet(key, Date.now());
      reloadScheduled = true;
      if (checkTimer) { clearTimeout(checkTimer); checkTimer = 0; }
      setTimeout(function () { location.reload(); }, delay || 400);
      return true;
    }
    async function check() {
      if (inFlight || reloadScheduled) return;
      inFlight = true;
      if (checkTimer) { clearTimeout(checkTimer); checkTimer = 0; }
      var healthy = false;
      try {
        var text = await fetchText('/api/health?_=' + Date.now(), POLL_TIMEOUT);
        healthy = text.trim().toUpperCase().indexOf('OK') === 0;
      } catch (e) { healthy = false; }
      if (!healthy) {
        inFlight = false;
        healthyStreak = 0;
        if (!failureSince) failureSince = Date.now();
        if (state !== 'offline' && Date.now() - failureSince >= OFFLINE_AFTER) {
          setOverlay('offline', '服务器无响应', '暂时连不上 Kikoeru，正在自动重试…', '立即重试');
        }
        schedule();
        return;
      }
      failureSince = 0;
      healthyStreak += 1;
      var results = await Promise.all([
        fetchJson('/app-version.json?_=' + Date.now()),
        fetchJson('/updating.json?_=' + Date.now())
      ]);
      inFlight = false;
      var versionData = results[0] || {};
      var marker = results[1] || {};
      var serverVersion = versionData.version != null ? String(versionData.version) : '';
      var mismatch = !!(pageVersion && serverVersion && serverVersion !== pageVersion);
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
        if (mismatch && !updatingMarker && mismatchSince && Date.now() - mismatchSince >= UPDATE_SETTLE) {
          if (maybeReload('kikoeru-update-reload-at', 450)) {
            setOverlay('updating', '正在更新', '新版本已准备好，正在重新载入…', '刷新页面');
          } else {
            setOverlay('updating', '正在更新', '新版本已准备好，请点下方按钮刷新页面', '刷新页面');
          }
          return;
        }
        setOverlay('updating', '正在更新', updatingMarker ? '服务正在更新，完成后会自动刷新…' : '发现新版本，正在等待服务就绪…', '刷新页面');
        schedule();
        return;
      }
      if (state === 'updating') hideOverlay();
      schedule(CHECK_EVERY);
    }
    actionBtn.addEventListener('click', function () {
      if (state === 'updating' || actionBtn.textContent === '重新加载') { location.reload(); return; }
      if (actionBusy) return;
      actionBusy = true;
      actionBtn.disabled = true;
      descEl.textContent = '正在重新连接…';
      setTimeout(function () { actionBusy = false; actionBtn.disabled = false; }, 1200);
      if (checkTimer) { clearTimeout(checkTimer); checkTimer = 0; }
      check();
    });
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && !inFlight && !reloadScheduled) {
        if (checkTimer) clearTimeout(checkTimer);
        check();
      }
    });
    window.addEventListener('online', function () { if (!inFlight && !reloadScheduled) check(); });
    window.addEventListener('pageshow', function () { if (!inFlight && !reloadScheduled) check(); });
    check();
  })();
  