// Main application controller - masonry waterfall layout
const App = (function() {
  var self = {};
  var $ = function(s) { return document.querySelector(s); };
  var currentPage = 1, totalPages = 1, loading = false;
  var currentUser = {};
  var authCheckedAt = 0;
  var SORT_VALUES = ['release', 'dl_count', 'rate_average_2dp', 'price', 'review_count', 'created_at'];
  var AUDIO_SORT_OPTIONS = [
    { key: 'release', label: '发售日' },
    { key: 'dl_count', label: '下载量' },
    { key: 'rate_average_2dp', label: '评分' },
    { key: 'price', label: '价格' },
    { key: 'review_count', label: '评论数' },
    { key: 'created_at', label: '入库时间' },
  ];
  var COLLECTION_SORT_OPTIONS = [{ key: 'updated_at', label: '最近更新' }].concat(AUDIO_SORT_OPTIONS);
  var BOOK_SORT_OPTIONS = [
    { key: 'favorite', label: '收藏顺序' },
    { key: 'num_pages', label: '页数' },
    { key: 'title', label: '标题' },
    { key: 'upload_date', label: '发售日' },
    { key: 'synced_at', label: '入库时间' },
    { key: 'id', label: '本子号' },
  ];
  var TELEGRAM_SORT_OPTIONS = [
    { key: 'source_date', label: '收藏时间' },
    { key: 'pages', label: '页数' },
    { key: 'title', label: '标题' },
    { key: 'created_at', label: '入库时间' },
    { key: 'id', label: '编号' },
  ];
  var RECORDING_SORT_OPTIONS = [
    { key: 'date', label: '录播日期' },
    { key: 'duration', label: '时长' },
    { key: 'size', label: '文件大小' },
    { key: 'mtime', label: '入库时间' },
    { key: 'title', label: '标题' },
  ];
  var savedSort = localStorage.getItem('kikoeru-sort');
  var currentSort = SORT_VALUES.indexOf(savedSort) !== -1 ? savedSort : 'release';
  var savedSortDir = localStorage.getItem('kikoeru-sort-dir');
  var currentSortDir = savedSortDir === 'asc' || savedSortDir === 'desc' ? savedSortDir : 'desc';
  function defaultSortDirection(context, sort) {
    return context === 'books' && sort === 'favorite' ? 'asc' : 'desc';
  }
  function toggledSortDirection(dir) {
    return dir === 'asc' ? 'desc' : 'asc';
  }
var currentCols = parseInt(localStorage.getItem('kikoeru-cols'));
if (isNaN(currentCols)) currentCols = (window.innerWidth <= 768 ? 2 : 6);
var currentTagLimit = parseInt(localStorage.getItem('kikoeru-tags'));
if (isNaN(currentTagLimit)) currentTagLimit = 4;
var allWorks = [];

  // Loading-speed meter: tracks API fetches, image loads and audio buffering.
  // The pill is intentionally independent from any one page so route changes,
  // book previews and the mini/full player can all reuse it.
  var netSpeedState = {
    fetchTasks: new Set(),
    pageLoading: 0,
    activeImages: new Set(),
    imageSamples: [],
  };
  var NET_SPEED_KEY = 'kikoeru-net-speed-enabled';
  var netSpeedEnabled = localStorage.getItem(NET_SPEED_KEY) === '1';
  var netAudioState = { active: false, text: '', speed: 0, timer: 0, hash: '', size: 0, lastSec: 0, lastAt: 0, showUntil: 0 };

  function netFormatSpeed(bytesPerSec) {
    if (!isFinite(bytesPerSec) || bytesPerSec <= 0) return '…';
    if (bytesPerSec >= 1024 * 1024) return (bytesPerSec / 1024 / 1024).toFixed(1) + ' MB/s';
    if (bytesPerSec >= 1024) return (bytesPerSec / 1024).toFixed(0) + ' KB/s';
    return Math.round(bytesPerSec) + ' B/s';
  }
  function netFetchLabel(url) {
    return /\/api\/(?:helper-books|helper-telegram)(?:\/|\?|$)/.test(String(url || '')) ? '本子加载' : '页面加载';
  }
  function netImageLabel(url) {
    return /\/api\/(?:helper-books|helper-telegram)(?:\/|\?|$)/.test(String(url || '')) ? '本子加载' : '页面加载';
  }
  function netTaskSpeed(task, now) {
    if (!task || task.bytes < 4096) return 0;
    var bytes = 0;
    for (var i = task.samples.length - 1; i >= 0; i--) {
      var sample = task.samples[i];
      if (now - sample.t > 1200) break;
      bytes += sample.n;
    }
    if (!bytes) return 0;
    var windowSec = Math.max(0.25, Math.min(1.2, (now - task.startedAt) / 1000));
    return bytes / windowSec;
  }
  function netImageSpeed(label, now) {
    var bytes = 0, ms = 0;
    for (var i = netSpeedState.imageSamples.length - 1; i >= 0; i--) {
      var sample = netSpeedState.imageSamples[i];
      if (now - sample.t > 1800) break;
      if (label && sample.label !== label) continue;
      bytes += sample.bytes;
      ms += sample.ms;
    }
    return ms > 0 ? bytes / (ms / 1000) : 0;
  }
  function netFinishFetch(task) {
    if (!task || task.done) return;
    task.done = true;
    setTimeout(function() { netSpeedState.fetchTasks.delete(task); }, 400);
  }
  function netStartFetch(label, response) {
    if (!response || !response.body) return null;
    var total = Number(response.headers.get('content-length')) || 0;
    if (total > 0 && total < 8192) return null;
    var task = { label: label, startedAt: performance.now(), samples: [], bytes: 0, done: false, total: total };
    netSpeedState.fetchTasks.add(task);
    try {
      var reader = response.clone().body.getReader();
      (function pump() {
        reader.read().then(function(chunk) {
          if (chunk.done) { netFinishFetch(task); return; }
          var n = chunk.value ? chunk.value.byteLength : 0;
          if (n) {
            task.bytes += n;
            task.samples.push({ t: performance.now(), n: n });
            if (task.samples.length > 160) task.samples.splice(0, task.samples.length - 160);
          }
          return pump();
        }).catch(function() { netFinishFetch(task); });
      })();
    } catch (e) { netFinishFetch(task); }
    return task;
  }
  function netPageStart() { netSpeedState.pageLoading++; netUpdateSpeedUI(); }
  function netPageEnd() { if (netSpeedState.pageLoading > 0) netSpeedState.pageLoading--; netUpdateSpeedUI(); }

  function netTrackImage(img) {
    if (!img || img.loading === 'lazy') return;
    if (!img.getAttribute('src') || img.complete) {
      netSpeedState.activeImages.delete(img);
      return;
    }
    if (netSpeedState.activeImages.has(img)) return;
    netSpeedState.activeImages.add(img);
    var done = function() {
      netSpeedState.activeImages.delete(img);
      img.removeEventListener('load', done);
      img.removeEventListener('error', done);
      netUpdateSpeedUI();
    };
    img.addEventListener('load', done);
    img.addEventListener('error', done);
  }
  function netScanImages(root) {
    if (!root || root.nodeType !== 1) return;
    if (root.tagName === 'IMG') netTrackImage(root);
    if (root.querySelectorAll) root.querySelectorAll('img').forEach(netTrackImage);
  }
  function isBackgroundProbeUrl(url) {
    return /\/(?:app-version\.json|updating\.json|net-info\.json|api\/health|cdn-cgi\/trace|api\/auth\/me|api\/translate\/status|api\/zh\/status|api\/zh\/prefetch|api\/helper\/api\/asmrone\/status|api\/helper-books\/settings|api\/helper-books\/sync\/status|api\/helper-telegram\/status|api\/net-check)(?:[?#]|$)|myip\.ipip\.net/i.test(String(url || ''));
  }
  function netInstallFetchMeter() {
    if (!window.fetch || window.fetch.__netSpeedWrapped) return;
    var nativeFetch = window.fetch.bind(window);
    var wrapped = function(input, init) {
      var method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
      var url = typeof input === 'string' ? input : (input && input.url) || '';
      if (isBackgroundProbeUrl(url)) return nativeFetch(input, init);
      var pending = nativeFetch(input, init);
      if (method !== 'GET') {
        return pending.catch(function(err) {
          if (err && err.name !== 'AbortError' && window.__kikoeruStatusNudge) {
            try { window.__kikoeruStatusNudge(); } catch (e) {}
          }
          throw err;
        });
      }
      return pending.then(function(response) {
        try {
          if (netSpeedEnabled && response && response.body && !response.bodyUsed) netStartFetch(netFetchLabel(url), response);
        } catch (e) {}
        return response;
      }, function(err) {
        if (err && err.name !== 'AbortError' && window.__kikoeruStatusNudge) {
          try { window.__kikoeruStatusNudge(); } catch (e) {}
        }
        throw err;
      });
    };
    wrapped.__netSpeedWrapped = true;
    window.fetch = wrapped;
  }
  var netSpeedPerfObserver = null;
  var netSpeedImageObserver = null;
  var netSpeedIntervalTimer = 0;

  function netEnableHeavySpeedTrackers() {
    if (!netSpeedEnabled) return;
    if (!netSpeedPerfObserver && 'PerformanceObserver' in window) {
      try {
        netSpeedPerfObserver = new PerformanceObserver(function(list) {
          if (!netSpeedEnabled) return;
          list.getEntries().forEach(function(entry) {
            if (entry.entryType !== 'resource' || entry.initiatorType !== 'img') return;
            var bytes = Number(entry.transferSize || entry.encodedBodySize || 0);
            if (bytes > 0 && entry.duration > 0) {
              netSpeedState.imageSamples.push({ t: performance.now(), bytes: bytes, ms: entry.duration, label: netImageLabel(entry.name) });
            }
          });
          if (netSpeedState.imageSamples.length > 400) netSpeedState.imageSamples.splice(0, netSpeedState.imageSamples.length - 400);
        });
        netSpeedPerfObserver.observe({ type: 'resource', buffered: true });
      } catch (e) { netSpeedPerfObserver = null; }
    }
    if (!netSpeedImageObserver && 'MutationObserver' in window && document.body) {
      try {
        netSpeedImageObserver = new MutationObserver(function(mutations) {
          if (!netSpeedEnabled) return;
          mutations.forEach(function(mutation) {
            if (mutation.type === 'attributes' && mutation.target && mutation.target.tagName === 'IMG') netTrackImage(mutation.target);
            if (mutation.type === 'childList') {
              mutation.addedNodes.forEach(function(node) { if (node.nodeType === 1) netScanImages(node); });
            }
          });
        });
        netSpeedImageObserver.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });
      } catch (e) { netSpeedImageObserver = null; }
    }
    document.querySelectorAll('img').forEach(netTrackImage);
    if (!netSpeedIntervalTimer) netSpeedIntervalTimer = setInterval(netUpdateSpeedUI, 250);
  }

  function netDisableHeavySpeedTrackers() {
    if (netSpeedIntervalTimer) { clearInterval(netSpeedIntervalTimer); netSpeedIntervalTimer = 0; }
    if (netSpeedImageObserver) { try { netSpeedImageObserver.disconnect(); } catch (e) {} netSpeedImageObserver = null; }
    if (netSpeedPerfObserver) { try { netSpeedPerfObserver.disconnect(); } catch (e) {} netSpeedPerfObserver = null; }
    netSpeedState.activeImages.clear();
  }

  function netInstallSpeedObservers() {
    if (window.__netSpeedObserversReady) return;
    window.__netSpeedObserversReady = true;
    netInstallFetchMeter();
    if (netSpeedEnabled) {
      netEnableHeavySpeedTrackers();
      netUpdateSpeedUI();
    }
  }
  function netUpdateSpeedUI() {
    var el = document.getElementById('netSpeed');
    if (!el) return;
    if (!netSpeedEnabled) {
      el.classList.add('hidden');
      return;
    }
    var labelEl = document.getElementById('netSpeedLabel');
    var valueEl = document.getElementById('netSpeedValue');
    var now = performance.now();
    var active = false, label = '', speed = 0;

    if (netAudioState.active || now < netAudioState.showUntil) {
      active = true; label = '音频缓冲'; speed = netAudioState.speed;
    } else {
      var fetchLabel = '', fetchSpeed = 0;
      netSpeedState.fetchTasks.forEach(function(task) {
        if (task.bytes < 4096 && netSpeedState.pageLoading <= 0) return;
        if (task.label === '本子加载') fetchLabel = '本子加载';
        else if (!fetchLabel) fetchLabel = task.label;
        fetchSpeed += netTaskSpeed(task, now);
      });
      var imageCount = 0, hasBookImage = false, hasOtherImage = false;
      netSpeedState.activeImages.forEach(function(img) {
        if (!img.isConnected) { netSpeedState.activeImages.delete(img); return; }
        imageCount++;
        var src = img.currentSrc || img.src || '';
        if (netImageLabel(src) === '本子加载') hasBookImage = true; else hasOtherImage = true;
      });
      var imageLabel = hasBookImage ? '本子加载' : (hasOtherImage ? '页面加载' : '');
      var imageSpeed = netImageSpeed(imageLabel, now) || netImageSpeed('', now);
      if (netSpeedState.pageLoading > 0) {
        active = true; label = imageLabel || fetchLabel || '页面加载';
        speed = Math.max(fetchSpeed, imageSpeed);
      } else if (fetchLabel) {
        active = true; label = fetchLabel; speed = Math.max(fetchSpeed, imageSpeed);
      } else if (imageLabel) {
        active = true; label = imageLabel; speed = imageSpeed;
      } else if (netSpeedState.imageSamples.length) {
        var lastSample = netSpeedState.imageSamples[netSpeedState.imageSamples.length - 1];
        if (now - lastSample.t < 800) {
          active = true; label = lastSample.label; speed = netImageSpeed(label, now);
        }
      }
    }
    if (!active) {
      el.classList.add('hidden');
      return;
    }
    el.classList.remove('hidden');
    if (labelEl) labelEl.textContent = label || '加载中';
    if (valueEl) valueEl.textContent = netFormatSpeed(speed);
  }

  function renderNetSpeedToggle() {
    var btn = document.getElementById('netSpeedMenuBtn');
    if (!btn) return;
    btn.classList.toggle('on', netSpeedEnabled);
    btn.setAttribute('aria-pressed', netSpeedEnabled ? 'true' : 'false');
  }

  self.toggleNetSpeed = function() {
    netSpeedEnabled = !netSpeedEnabled;
    localStorage.setItem(NET_SPEED_KEY, netSpeedEnabled ? '1' : '0');
    renderNetSpeedToggle();
    if (netSpeedEnabled) {
      netEnableHeavySpeedTrackers();
      netUpdateSpeedUI();
    } else {
      netDisableHeavySpeedTrackers();
      var el = document.getElementById('netSpeed');
      if (el) el.classList.add('hidden');
    }
    toast(netSpeedEnabled ? '已开启加载网速' : '已关闭加载网速');
  };

  function getMediaArtworkMode() {
    if (window.Player && Player.getArtworkMode) return Player.getArtworkMode();
    try { return localStorage.getItem('kikoeru-media-artwork-mode') === 'icon' ? 'icon' : 'cover'; } catch (e) { return 'cover'; }
  }
  function renderMediaArtworkToggle() {
    var btn = document.getElementById('mediaArtworkMenuBtn');
    if (!btn) return;
    var showCover = getMediaArtworkMode() !== 'icon';
    btn.classList.toggle('on', showCover);
    btn.setAttribute('aria-pressed', showCover ? 'true' : 'false');
    var desc = document.getElementById('mediaArtworkMenuDesc');
    if (desc) desc.textContent = showCover ? '后台显示音声封面' : '后台显示网站图标';
  }
  self.toggleMediaArtwork = function() {
    var next = getMediaArtworkMode() === 'icon' ? 'cover' : 'icon';
    if (window.Player && Player.setArtworkMode) {
      Player.setArtworkMode(next);
    } else {
      try { localStorage.setItem('kikoeru-media-artwork-mode', next); } catch (e) {}
    }
    renderMediaArtworkToggle();
    if (recordingUiActive()) {
      recordingApplyMediaSession(recordingSession);
    } else if (window.Player && Player.refreshMediaSession) {
      Player.refreshMediaSession();
    }
    toast(next === 'cover' ? '锁屏与后台将显示音声封面' : '锁屏与后台将显示网站图标');
  };

  function netAudioStreamUrl(track) {
    var token = API.getToken();
    return '/api/media/stream/' + track.hash + (token ? '?token=' + encodeURIComponent(token.replace('Bearer ', '')) : '');
  }
  function netEnsureAudioSpeed() {
    if (!(netAudioState.active || performance.now() < netAudioState.showUntil) || !Player.currentTrack) {
      if (netAudioState.timer) { clearInterval(netAudioState.timer); netAudioState.timer = 0; }
      return;
    }
    var track = Player.currentTrack;
    if (netAudioState.hash !== track.hash) {
      if (netAudioState.timer) { clearInterval(netAudioState.timer); netAudioState.timer = 0; }
      netAudioState.hash = track.hash;
      netAudioState.size = 0;
      netAudioState.lastSec = 0;
      netAudioState.lastAt = 0;
      netAudioState.speed = 0;
      netLoadAudioSize(track);
    }
    if (!netAudioState.timer) netAudioState.timer = setInterval(netSampleAudioSpeed, 100);
    netSampleAudioSpeed();
  }
  function netLoadAudioSize(track) {
    var url = netAudioStreamUrl(track);
    var hash = track.hash;
    fetch(url, { method: 'HEAD' }).then(function(response) {
      if (!response.ok) throw new Error('HEAD failed');
      var size = Number(response.headers.get('content-length')) || 0;
      if (!size) throw new Error('no content length');
      return size;
    }).catch(function() {
      return fetch(url, { headers: { Range: 'bytes=0-0' } }).then(function(response) {
        var range = response.headers.get('content-range') || '';
        var match = range.match(/\/(\d+)\s*$/);
        return match ? Number(match[1]) : 0;
      }).catch(function() { return 0; });
    }).then(function(size) {
      if (netAudioState.hash === hash) netAudioState.size = size || 0;
    }).catch(function() {});
  }
  function netSampleAudioSpeed() {
    if (!(netAudioState.active || performance.now() < netAudioState.showUntil) || !Player.currentTrack) {
      if (netAudioState.timer) { clearInterval(netAudioState.timer); netAudioState.timer = 0; }
      return;
    }
    var track = Player.currentTrack;
    if (netAudioState.hash !== track.hash) { netEnsureAudioSpeed(); return; }
    var now = performance.now();
    var ranges = Player.bufferedRanges || [];
    var seconds = 0;
    for (var i = 0; i < ranges.length; i++) seconds += Math.max(0, ranges[i].end - ranges[i].start);
    if (!netAudioState.lastAt) {
      netAudioState.lastSec = seconds;
      netAudioState.lastAt = now;
      return;
    }
    var dt = (now - netAudioState.lastAt) / 1000;
    var delta = seconds - netAudioState.lastSec;
    netAudioState.lastSec = seconds;
    netAudioState.lastAt = now;
    if (dt <= 0) return;
    if (delta < -0.25) { netAudioState.speed = 0; return; }
    var duration = Number(Player.duration) || Number(track.duration) || 0;
    if (duration > 0 && netAudioState.size > 0) {
      var instant = delta * (netAudioState.size / duration) / dt;
      if (instant >= 0 && instant < 5e9) netAudioState.speed = netAudioState.speed ? netAudioState.speed * 0.55 + instant * 0.45 : instant;
      else netAudioState.speed = 0;
    }
  }
  function netSetAudioLoading(active, text) {
    netAudioState.active = !!active;
    netAudioState.text = text || '';
    if (active) {
      netAudioState.showUntil = performance.now() + 1500;
      if (/定位|加载/.test(netAudioState.text)) netAudioState.lastAt = 0;
      netEnsureAudioSpeed();
    } else {
      if (performance.now() >= netAudioState.showUntil && netAudioState.timer) {
        clearInterval(netAudioState.timer);
        netAudioState.timer = 0;
        netAudioState.speed = 0;
      }
    }
    netUpdateSpeedUI();
  }
  function netAudioTrackChanged() {
    if (netAudioState.timer) { clearInterval(netAudioState.timer); netAudioState.timer = 0; }
    netAudioState.hash = '';
    netAudioState.size = 0;
    netAudioState.lastSec = 0;
    netAudioState.lastAt = 0;
    netAudioState.speed = 0;
    if (netAudioState.active) netEnsureAudioSpeed();
    netUpdateSpeedUI();
  }

  var colHeights = []; // track heights for masonry
  // Home feed view cache: preserves masonry DOM + scroll position across SPA route changes
  var homeSnapshot = null;
  var viewSnapshots = new Map();
  var homeViewMode = 'feed'; // 'feed' | 'search'
  var currentViewPath = null;
  var currentViewRoute = null;
  var routeScrollMemory = new Map();
  var forceWorkRoot = false; // one-shot: show /work/:id root even when smart-path is enabled
  var activeRenderSeq = 0; // ignore stale async renders after a newer navigation
  var FULL_ZH_KEY = 'kikoeru-full-chinese-v2';
  var storedFullChinese = localStorage.getItem(FULL_ZH_KEY);
  var fullChinese = storedFullChinese === '1';
  // First visit: cache an explicit "off" choice. After that the toggle is
  // remembered exactly like the homepage sort preference.
  if (storedFullChinese === null) localStorage.setItem(FULL_ZH_KEY, '0');
  var zhObserver = null;
  var zhFlushTimer = 0;
  var zhPending = new Map();      // base text -> Set<Text>
  var zhPriority = new Map();     // base text -> priority
  var zhInFlight = new Set();
  var zhTextCache = new Map();
  var zhOriginalNodes = new WeakMap();
  var zhApplyingDom = false;
  var zhFailedTexts = new Set();
  var zhRetryCounts = new Map();
  var zhSubtitlePending = new Set();
  var zhSubtitleReveal = null;
  var zhSubtitlePrefetchCursor = 0;
  var zhAnimateCached = false;
  var zhRenderedTexts = new Set();
  var zhPrefetchQueue = new Set();
  var zhPrefetchTimer = 0;
  var zhScrollTimer = 0;
  var zhLoadingHoldUntil = 0;
  var zhServiceWarned = false;
  var zhLoadingHideTimer = 0;
  var ZH_FLASH_SELECTOR = '.work-title, .work-detail-info h1, .track-title, .file-name, .folder-name, .collection-title, #pageTitle, .title-seg, #playerSubtitle, #miniSubtitle, .book-card-title, .book-detail-title, .book-tag-name, .book-reader-title, .recording-card-title, .recording-player-title';
  var ZH_SELECTOR = [
    '.work-title',
    '.work-detail-info h1',
    '.track-title', '.file-name', '.folder-name', '.path-crumb',
    '.collection-title',
    '#pageTitle', '#playerTopTitle', '#playerTrackTitle', '#miniTitle', '.title-seg',
    '.book-card-title', '.book-detail-title', '.book-tag-name', '.book-reader-title',
    '.recording-card-title', '.recording-player-title'
  ].join(',');

  function helperAuthHeaders(extra) {
    var h = Object.assign({}, extra || {});
    var token = API.getToken();
    if (token) h['Authorization'] = 'Bearer ' + token.replace(/^Bearer\s+/i, '');
    return h;
  }

  function helperFetchWithRetry(buildUrl, init, timeoutMs) {
    if (window.NetSwitch && window.NetSwitch.fetchWithFailover) {
      return window.NetSwitch.fetchWithFailover(buildUrl, init, { timeoutMs: timeoutMs });
    }
    return fetch(buildUrl(), init);
  }

  function zhEndpoint() {
    return translateEndpoint() + '/api/zh/translate';
  }

  function zhRequest(texts) {
    return helperFetchWithRetry(zhEndpoint, {
      method: 'POST',
      headers: helperAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ texts: texts })
    }, 60000).then(function(res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }).then(function(data) {
      var translations = Array.isArray(data.translations) ? data.translations : [];
      translations.failed = Array.isArray(data.failed) ? data.failed : [];
      return translations;
    });
  }

  function zhPrefetchTexts(texts) {
    if (!fullChinese || !texts || !texts.length) return;
    texts.forEach(function(text) {
      var prepared = zhPrepareText(text);
      if (!prepared) return;
      var base = prepared.base;
      if (zhTextCache.has(base) || zhFailedTexts.has(base)) return;
      if (zhPrefetchQueue.size >= 240) return;
      zhPrefetchQueue.add(base);
    });
    if (zhPrefetchQueue.size && !zhPrefetchTimer) {
      // Do not compete with foreground translation while the page is open.
      // The queue is flushed when leaving the page (navigate/pagehide).
      zhPrefetchTimer = -1;
    }
  }

  function zhPrefetchNow(texts) {
    if (!fullChinese || !texts || !texts.length) return;
    var bases = [];
    var seen = new Set();
    texts.forEach(function(text) {
      var prepared = zhPrepareText(text);
      if (!prepared) return;
      var base = prepared.base;
      if (seen.has(base) || zhTextCache.has(base) || zhFailedTexts.has(base)) return;
      seen.add(base);
      bases.push(base);
    });
    for (var i = 0; i < bases.length; i += 80) {
      fetch(translateEndpoint() + '/api/zh/prefetch', {
        method: 'POST',
        headers: helperAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ texts: bases.slice(i, i + 80) })
      }).catch(function() {});
    }
  }

  function flushZhPrefetch() {
    if (zhPrefetchTimer) { clearTimeout(zhPrefetchTimer); zhPrefetchTimer = 0; }
    zhPrefetchTimer = 0;
    if (!fullChinese) { zhPrefetchQueue.clear(); return; }
    var texts = [];
    zhPrefetchQueue.forEach(function(text) {
      if (zhTextCache.has(text) || zhFailedTexts.has(text) || zhInFlight.has(text)) return;
      texts.push(text);
    });
    zhPrefetchQueue.clear();
    if (!texts.length) return;
    texts.sort(function(a, b) { return (zhPriority.get(b) || 0) - (zhPriority.get(a) || 0); });
    for (var i = 0; i < texts.length; i += 80) {
      var chunk = texts.slice(i, i + 80);
      fetch(translateEndpoint() + '/api/zh/prefetch', {
        method: 'POST',
        headers: helperAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ texts: chunk }),
        keepalive: true
      }).catch(function() {});
    }
  }

  function zhPrepareText(raw) {
    var text = String(raw || '').trim();
    if (!text) return null;
    if (!/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7afA-Za-z0-9]/.test(text)) return null;
    // Keep media/subtitle extensions untouched; translating "track.wav" as a
    // whole can otherwise make the extension disappear.
    var extMatch = text.match(/^(.*?)(\.(?:wav|mp3|flac|m4a|aac|ogg|wma|opus|mp4|mkv|avi|mov|webm|flv|wmv|srt|lrc|vtt|ass|ssa))$/i);
    var base = extMatch ? extMatch[1] : text;
    var ext = extMatch ? extMatch[2] : '';
    if (!base.trim()) return null;
    return { base: base, ext: ext };
  }

  function zhApplyNode(node, translated, immediate) {
    if (!node || !node.isConnected) return;
    if (node.parentElement && node.parentElement.closest && node.parentElement.closest('.title-seg[aria-hidden="true"]')) return;
    var base = node.__zhBase || '';
    var ext = node.__zhExt || '';
    var full = (ext && translated.slice(-ext.length).toLowerCase() === ext.toLowerCase())
      ? translated : translated + ext;
    if (node._zhApplyPending === full) return;
    if (node._zhApplyTimer) { clearTimeout(node._zhApplyTimer); node._zhApplyTimer = 0; }

    var host = node.parentElement;
    var flashHost = host && host.closest ? host.closest(ZH_FLASH_SELECTOR) : null;
    var titleHost = host && host.closest ? host.closest('#playerTopTitle, #playerTrackTitle, #miniTitle') : null;
    var wasPending = !!(host && host.classList && host.classList.contains('zh-pending'));
    var changed = full !== (node.__zhOriginal || node.nodeValue);

    if (host) host.classList.remove('zh-pending');

    function commit() {
      if (!node.isConnected || !fullChinese) return;
      zhApplyingDom = true;
      try {
        node.nodeValue = full;
      } finally {
        zhApplyingDom = false;
      }
      node.__zhTranslated = full;
      node._zhApplyPending = '';
      if (node.__zhBase) zhRenderedTexts.add(node.__zhBase);
      if (titleHost) {
        var inner = titleHost.querySelector('.title-scroll-inner');
        if (inner) inner.querySelectorAll('.title-seg[aria-hidden="true"]').forEach(function(el) { el.remove(); });
        requestAnimationFrame(function() { refreshTitleScrollers(); });
      }
    }

    if (!changed || !flashHost || immediate || wasPending) {
      node._zhApplyPending = '';
      commit();
      return;
    }

    // Play the rainbow animation on the original text first; replace the text
    // at roughly the halfway point. Items that were already shimmering while
    // pending are committed immediately, since the wait itself was the effect.
    node._zhApplyPending = full;
    if (titleHost) {
      var inner = titleHost.querySelector('.title-scroll-inner');
      if (inner) inner.querySelectorAll('.title-seg[aria-hidden="true"]').forEach(function(el) { el.remove(); });
    }
    zhFlash(flashHost);
    node._zhApplyTimer = setTimeout(function() {
      node._zhApplyTimer = 0;
      commit();
    }, 450);
  }

  function isZhUiText(el, text) {
    if (!el || el.id !== 'pageTitle') return false;
    var value = String(text || '').trim();
    if (/^Kikoeru$/i.test(value)) return true;
    return /^(我的收藏|搜索结果|管理后台|设置|登录|注册|首页|收藏|本子|阅读|TG本子|录播)$/.test(value);
  }

  function zhEnqueueTextNode(node) {
    if (!node || node.nodeType !== 3 || !node.isConnected) return;
    // The marquee scroller clones .title-seg with aria-hidden. Translating the
    // clone causes: remove clone -> refresh scroller -> clone again -> repeat.
    if (node.parentElement && node.parentElement.closest && node.parentElement.closest('.title-seg[aria-hidden="true"]')) return;
    var raw = node.nodeValue;
    if (!raw || !raw.trim()) return;
    if (isZhUiText(node.parentElement, raw)) return;
    if (node.__zhTranslated && raw === node.__zhTranslated) return;
    var prepared = zhPrepareText(raw);
    if (!prepared) return;
    if (node.__zhOriginal !== raw || node.__zhBase !== prepared.base || node.__zhExt !== prepared.ext) {
      node.__zhOriginal = raw;
      node.__zhBase = prepared.base;
      node.__zhExt = prepared.ext;
      node.__zhTranslated = '';
      zhOriginalNodes.set(node, raw);
    }
    var cached = zhTextCache.get(prepared.base);
    if (cached) {
      // First time a cached string is shown, animate it. A duplicate of the
      // same string (for example Mini player copy of a track title) is shown
      // immediately so it doesn't replay the animation.
      var alreadyRendered = zhRenderedTexts.has(prepared.base);
      zhApplyNode(node, cached, !zhAnimateCached && alreadyRendered);
      return;
    }
    if (zhFailedTexts.has(prepared.base)) return;
    if (node.parentElement) node.parentElement.classList.add('zh-pending');
    var set = zhPending.get(prepared.base);
    if (!set) { set = new Set(); zhPending.set(prepared.base, set); }
    set.add(node);
    var host = node.parentElement;
    var priority = 20;
    if (host && host.closest) {
      if (host.closest('.track-title')) priority = 100;
      else if (host.closest('.work-detail-info h1, .recording-player-title, #pageTitle, #playerTopTitle, #playerTrackTitle, #miniTitle, .title-seg, #playerSubtitle, #miniSubtitle')) priority = 90;
      else if (host.closest('.work-title, .collection-title, .recording-card-title, .book-card-title, .folder-name, .file-name')) priority = 70;
    }
    zhPriority.set(prepared.base, Math.max(priority, zhPriority.get(prepared.base) || 0));
    updateZhLoading();
    if (!zhFlushTimer) zhFlushTimer = setTimeout(flushZhQueue, 90);
  }

  function applyCachedToPending() {
    zhPending.forEach(function(nodes, text) {
      var translated = zhTextCache.get(text);
      if (!translated) return;
      nodes.forEach(function(node) { zhApplyNode(node, translated); });
      zhPending.delete(text);
      zhPriority.delete(text);
    });
  }

  function flushZhQueue() {
    zhFlushTimer = 0;
    if (!fullChinese) return;
    // The observer may run before masonry layout is complete. Re-check the
    // viewport here, after layout, and drop far-away nodes from this batch;
    // scrolling will enqueue them again when they come near the viewport.
    zhPending.forEach(function(nodes, text) {
      var near = new Set();
      nodes.forEach(function(node) {
        if (node.isConnected && node.parentElement && zhNearViewport(node.parentElement)) near.add(node);
      });
      if (!near.size) {
        zhPending.delete(text);
        zhPriority.delete(text);
      } else {
        zhPending.set(text, near);
      }
    });
    applyCachedToPending();
    updateZhLoading();
    var texts = [];
    zhPending.forEach(function(nodes, text) {
      if (!zhTextCache.has(text) && !zhInFlight.has(text) && !zhFailedTexts.has(text)) texts.push(text);
    });
    if (!texts.length) { updateZhLoading(); return; }
    zhPrefetchTexts(texts);
    function sortInfo(text) {
      var nodes = zhPending.get(text);
      var top = 1e9, left = 1e9;
      if (nodes) {
        nodes.forEach(function(node) {
          if (!node.isConnected || !node.parentElement) return;
          var rect = node.parentElement.getBoundingClientRect();
          if (rect.width || rect.height) {
            if (rect.top < top) { top = rect.top; left = rect.left; }
            else if (rect.top === top && rect.left < left) left = rect.left;
          }
        });
      }
      return { top: top, left: left };
    }
    var sortInfoCache = new Map();
    texts.forEach(function(t) { sortInfoCache.set(t, sortInfo(t)); });
    texts.sort(function(a, b) {
      var pd = (zhPriority.get(b) || 0) - (zhPriority.get(a) || 0);
      if (pd) return pd;
      var pa = sortInfoCache.get(a), pb = sortInfoCache.get(b);
      if (Math.abs(pa.top - pb.top) > 4) return pa.top - pb.top;
      return pa.left - pb.left;
    });
    // Titles/tracks get very small batches so the first few rows update
    // immediately. Tags can use a slightly larger batch.
    var topPriority = zhPriority.get(texts[0]) || 0;
    texts = texts.slice(0, topPriority >= 90 ? 6 : 12);
    texts.forEach(function(t) { zhInFlight.add(t); });
    updateZhLoading();
    zhRequest(texts).then(function(translations) {
      var failedIndexes = new Set(translations.failed || []);
      var retryLater = false;
      texts.forEach(function(text, i) {
        var translated = translations[i];
        var failed = failedIndexes.has(i) || typeof translated !== 'string' || !translated.trim();
        if (!failed) {
          zhRetryCounts.delete(text);
          zhTextCache.set(text, translated.trim());
          if (zhTextCache.size > 3000) zhTextCache.delete(zhTextCache.keys().next().value);
        } else {
          var retries = (zhRetryCounts.get(text) || 0) + 1;
          zhRetryCounts.set(text, retries);
          if (retries <= 2) {
            retryLater = true;
          } else {
            zhFailedTexts.add(text);
            var failedNodes = zhPending.get(text);
            if (failedNodes) failedNodes.forEach(function(n) { if (n.parentElement) n.parentElement.classList.remove('zh-pending'); });
            zhPending.delete(text);
            zhPriority.delete(text);
          }
        }
      });
      applyCachedToPending();
      texts.forEach(function(t) { zhInFlight.delete(t); });
      updateZhLoading();
      if (zhPending.size) {
        zhFlushTimer = setTimeout(flushZhQueue, retryLater ? 1800 : 120);
      }
    }).catch(function() {
      texts.forEach(function(t) {
        zhInFlight.delete(t);
        zhFailedTexts.add(t);
        var nodes = zhPending.get(t);
        if (nodes) nodes.forEach(function(n) { if (n.parentElement) n.parentElement.classList.remove('zh-pending'); });
        zhPending.delete(t);
        zhPriority.delete(t);
      });
      updateZhLoading();
      if (fullChinese && !zhServiceWarned) {
        zhServiceWarned = true;
        toast('汉化模型暂不可用，请确认 LM Studio 与 translate-helper 正在运行', 'error');
      }
    });
  }

  function zhNearViewport(el) {
    if (!el || !el.isConnected) return false;
    if (el.closest('[data-zh-skip]')) return false;
    // Player chrome and the top bar may be hidden or transformed; always
    // translate those because they are immediately relevant when shown.
    if (el.closest('#topbar, #fullPlayer, #miniPlayer')) return true;
    var rect = el.getBoundingClientRect();
    var vh = window.innerHeight || document.documentElement.clientHeight || 800;
    // Translate the viewport plus at most ~1.5 screens below it. When the user
    // scrolls, this window follows them; content far below is left untouched.
    return rect.bottom >= -vh * 0.5 && rect.top <= vh * 1.5;
  }

  function translateZhElement(el) {
    if (!el || !el.childNodes || !zhNearViewport(el)) return;
    for (var i = 0; i < el.childNodes.length; i++) {
      if (el.childNodes[i].nodeType === 3) zhEnqueueTextNode(el.childNodes[i]);
    }
  }

  function scheduleZhVisibleScan() {
    if (!fullChinese || zhScrollTimer) return;
    zhScrollTimer = setTimeout(function() {
      zhScrollTimer = 0;
      scanZh(document.getElementById('content'));
    }, 120);
  }

  function scanZh(root) {
    if (!fullChinese || !root) return;
    if (root.nodeType === 3) {
      if (root.parentElement) translateZhElement(root.parentElement);
      return;
    }
    if (root.nodeType !== 1) return;
    if (root.matches && root.matches(ZH_SELECTOR)) translateZhElement(root);
    if (root.querySelectorAll) {
      var els = root.querySelectorAll(ZH_SELECTOR);
      for (var i = 0; i < els.length; i++) translateZhElement(els[i]);
    }
  }

  function startFullChinese() {
    if (zhObserver) return;
    zhObserver = new MutationObserver(function(mutations) {
      if (!fullChinese || zhApplyingDom) return;
      mutations.forEach(function(m) {
        if (m.type === 'characterData') {
          if (m.target && m.target.__zhTranslated && m.target.nodeValue === m.target.__zhTranslated) return;
          if (m.target.parentElement) translateZhElement(m.target.parentElement);
        } else {
          for (var i = 0; i < m.addedNodes.length; i++) {
            var node = m.addedNodes[i];
            scanZh(node.nodeType === 1 ? node : node.parentElement);
          }
        }
      });
    });
    var app = document.getElementById('app');
    if (app) zhObserver.observe(app, { subtree: true, childList: true, characterData: true });
    scanZh(app);
  }

  function stopFullChinese() {
    if (zhObserver) { zhObserver.disconnect(); zhObserver = null; }
    if (zhFlushTimer) { clearTimeout(zhFlushTimer); zhFlushTimer = 0; }
    zhPending.clear();
    zhPriority.clear();
    zhInFlight.clear();
    zhSubtitleReveal = null;
    zhSubtitlePrefetchCursor = 0;
    zhPrefetchQueue.clear();
    if (zhPrefetchTimer) { clearTimeout(zhPrefetchTimer); zhPrefetchTimer = 0; }
    var appRoot = document.getElementById('app');
    if (appRoot && document.createTreeWalker) {
      var walker = document.createTreeWalker(appRoot, NodeFilter.SHOW_TEXT, null);
      var curNode;
      while ((curNode = walker.nextNode())) {
        if (curNode._zhApplyTimer) { clearTimeout(curNode._zhApplyTimer); curNode._zhApplyTimer = 0; }
        curNode._zhApplyPending = '';
        var orig = curNode.__zhOriginal || zhOriginalNodes.get(curNode);
        if (orig !== undefined) {
          curNode.nodeValue = orig;
          curNode.__zhTranslated = '';
        }
      }
    }
    zhOriginalNodes = new WeakMap();
    zhRenderedTexts.clear();
    document.querySelectorAll('.zh-pending').forEach(function(el) { el.classList.remove('zh-pending'); });
    document.querySelectorAll('.zh-rainbow, .zh-rainbow-fast').forEach(function(el) {
      if (el._zhRainbowTimer) clearTimeout(el._zhRainbowTimer);
      el._zhRainbowTimer = 0;
      if (el._zhRainbowEnd) {
        el.removeEventListener('animationend', el._zhRainbowEnd);
        el._zhRainbowEnd = null;
      }
      el.classList.remove('zh-rainbow', 'zh-rainbow-fast');
    });
    var loadingEl = document.getElementById('zhLoading');
    if (loadingEl) loadingEl.classList.remove('show');
    requestAnimationFrame(function() { refreshTitleScrollers(); });
  }

  function renderFullZhToggle() {
    var btn = document.getElementById('fullZhMenuBtn');
    if (!btn) return;
    btn.classList.toggle('on', !!fullChinese);
    btn.setAttribute('aria-pressed', fullChinese ? 'true' : 'false');
  }

  function updateZhLoading() {
    var el = document.getElementById('zhLoading');
    if (!el) return;
    if (zhLoadingHideTimer) { clearTimeout(zhLoadingHideTimer); zhLoadingHideTimer = 0; }
    var hasPending = false;
    zhPending.forEach(function(nodes, text) {
      if (!zhTextCache.has(text) && !zhFailedTexts.has(text)) hasPending = true;
    });
    var busy = fullChinese && (hasPending || zhInFlight.size > 0 || Date.now() < zhLoadingHoldUntil);
    if (busy) {
      el.classList.add('show');
      if (Date.now() < zhLoadingHoldUntil) {
        setTimeout(updateZhLoading, Math.max(60, zhLoadingHoldUntil - Date.now() + 20));
      }
      return;
    }
    zhLoadingHideTimer = setTimeout(function() {
      zhLoadingHideTimer = 0;
      var stillPending = false;
      zhPending.forEach(function(nodes, text) {
        if (!zhTextCache.has(text) && !zhFailedTexts.has(text)) stillPending = true;
      });
      if (!fullChinese || (!stillPending && !zhInFlight.size)) el.classList.remove('show');
    }, 220);
  }

  function zhFlash(el, fast) {
    if (!el || !fullChinese) return;
    if (el._zhRainbowTimer) { clearTimeout(el._zhRainbowTimer); el._zhRainbowTimer = 0; }
    if (el._zhRainbowEnd) { el.removeEventListener('animationend', el._zhRainbowEnd); el._zhRainbowEnd = null; }
    el.classList.remove('zh-rainbow', 'zh-rainbow-fast');
    void el.offsetWidth;
    el.classList.add('zh-rainbow');
    if (fast) el.classList.add('zh-rainbow-fast');
    if (el._zhRainbowTimer) clearTimeout(el._zhRainbowTimer);
    function cleanup() {
      if (el._zhRainbowTimer) { clearTimeout(el._zhRainbowTimer); el._zhRainbowTimer = 0; }
      if (el._zhRainbowEnd) {
        el.removeEventListener('animationend', el._zhRainbowEnd);
        el._zhRainbowEnd = null;
      }
      el.classList.remove('zh-rainbow', 'zh-rainbow-fast');
    }
    function onAnimationEnd(e) {
      if (e.target !== el) return;
      cleanup();
    }
    el._zhRainbowEnd = onAnimationEnd;
    el.addEventListener('animationend', onAnimationEnd);
    // Fallback only; normal cleanup happens exactly at animationend.
    el._zhRainbowTimer = setTimeout(cleanup, fast ? 900 : 1600);
  }

  self.toggleFullChinese = function() {
    fullChinese = !fullChinese;
    localStorage.setItem(FULL_ZH_KEY, fullChinese ? '1' : '0');
    renderFullZhToggle();
    if (fullChinese) {
      zhFailedTexts.clear();
      zhServiceWarned = false;
      zhLoadingHoldUntil = Date.now() + 900;
      zhAnimateCached = true;
      try {
        startFullChinese();
        scanZh(document.getElementById('app'));
      } finally {
        zhAnimateCached = false;
      }
      updateZhLoading();
      if (currentLyric && currentLyric.length) {
        zhSubtitlePrefetchCursor = Math.max(0, lyricActiveIndex);
        prefetchSubtitleWindow(zhSubtitlePrefetchCursor);
      }
      fetch(translateEndpoint() + '/api/zh/status', { headers: helperAuthHeaders() }).then(function(r) { return r.json(); }).then(function(s) {
        if (!s.ready) toast('LM Studio 的 Gemma 模型尚未就绪', 'error');
      }).catch(function() {});
      toast('已开启全面汉化');
    } else {
      stopFullChinese();
      toast('已关闭全面汉化');
    }
    closeMenuNow();
  };

  function zhSubtitleText(text, activeIndex) {
    if (!fullChinese || !text) return text;
    var cached = zhTextCache.get(text);
    if (cached) return cached;
    if (zhSubtitlePending.has(text) || zhFailedTexts.has(text)) return text;
    var prepared = zhPrepareText(text);
    if (!prepared) return text;
    zhSubtitlePending.add(text);
    zhRequest([prepared.base]).then(function(translations) {
      zhSubtitlePending.delete(text);
      var translated = translations && translations[0];
      if (!translated) { zhFailedTexts.add(text); return; }
      zhTextCache.set(text, translated);
      if (!fullChinese || lyricActiveIndex !== activeIndex) return;
      if (!currentLyric[activeIndex] || currentLyric[activeIndex].text !== text) return;
      var subEl = document.getElementById('playerSubtitle');
      var miniSubEl = document.getElementById('miniSubtitle');
      if (translated === text) {
        if (subEl) { subEl.textContent = translated + prepared.ext; subEl.classList.add('show'); }
        if (miniSubEl) { miniSubEl.textContent = translated + prepared.ext; miniSubEl.classList.add('show'); }
        return;
      }
      // Keep the original line visible while the rainbow animation starts,
      // then reveal the translated line at roughly the halfway point.
      zhFlash(subEl, true);
      zhFlash(miniSubEl, true);
      var reveal = { index: activeIndex, text: text, translated: translated + prepared.ext, until: Date.now() + 180 };
      zhSubtitleReveal = reveal;
      setTimeout(function() {
        if (zhSubtitleReveal !== reveal) return;
        zhSubtitleReveal = null;
        syncLyric(Player.currentTime);
      }, 190);
    }).catch(function() {
      zhSubtitlePending.delete(text);
      zhFailedTexts.add(text);
    });
    return text;
  }

  function zhCueText(line) {
    return String((line && line.text) || '')
      .replace(/\[[\d:.,]+\]\s*/g, '')
      .replace(/^\s*\d{1,2}:\d{2}:\d{2}[,.]\d{3}\s*-->\s*\d{1,2}:\d{2}:\d{2}[,.]\d{3}\s*/, '')
      .trim();
  }

  function prefetchSubtitleWindow(start) {
    if (!fullChinese || !currentLyric || !currentLyric.length) return;
    var from = Math.max(0, Math.min(currentLyric.length, start | 0));
    var to = Math.min(currentLyric.length, from + 12);
    var texts = [];
    for (var i = from; i < to; i++) {
      var text = zhCueText(currentLyric[i]);
      if (text) texts.push(text);
    }
    if (texts.length) zhPrefetchNow(texts);
    zhSubtitlePrefetchCursor = Math.max(zhSubtitlePrefetchCursor, to);
  }

  var themeColorMap = { light: '#ffffff', dark: '#1e1e1e', oled: '#000000' };
  function updateThemeColor() {
    var t = document.documentElement.getAttribute('data-theme') || 'light';
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', themeColorMap[t] || themeColorMap.light);
  }

  function initTheme() {
    var saved = localStorage.getItem('kikoeru-theme') || 'light';
    document.documentElement.setAttribute('data-theme', saved);
    updateThemeColor();
  }
  self.setTheme = function(t) {
    document.documentElement.setAttribute('data-theme', t);
    localStorage.setItem('kikoeru-theme', t);
    updateThemeColor();
    renderThemeSwitchers();
  };
  function renderThemeSwitchers() {
    var ct = localStorage.getItem('kikoeru-theme') || 'light';
    var names = { light: '浅色', dark: '暗色', oled: '深黑' };
    var html = Object.keys(names).map(function(t) {
      return '<button class="theme-dot' + (t === ct ? ' active' : '') + '" onclick="window.app.setTheme(\'' + t + '\')">' + names[t] + '</button>';
    }).join('');
    var dock = document.getElementById('themeDock');
    if (dock) dock.innerHTML = html;
  }

  function matchRoute(path) {
    if (path === '/' || path === '') return ['/', showWorksPage, []];
    if (path === '/login') return ['/login', showLoginPage, []];
    if (path === '/register') return ['/register', showRegisterPage, []];
    if (path === '/admin') return ['/admin', showAdminPage, []];
    if (path === '/settings') return ['/settings', showSettingsPage, []];
    if (path === '/collection') return ['/collection', showCollectionPage, []];
    if (path === '/books') return ['/books', showBooksPage, []];
    var btag = path.match(/^\/books\/tag\/([^/]+)$/);
    if (btag) return ['/books/tag/:slug', showBookTagSearchPage, [decodeURIComponent(btag[1])]];
    if (path === '/telegram') return ['/telegram', showTelegramPage, []];
    if (path === '/recordings') return ['/recordings', showRecordingsPage, []];
    var recordingMatch = path.match(/^\/recordings\/([^/]+)$/);
    if (recordingMatch) return ['/recordings/:id', showRecordingPlayerPage, [decodeURIComponent(recordingMatch[1])]];
    var tgTag = path.match(/^\/telegram\/tag\/([^/]+)$/);
    if (tgTag) return ['/telegram/tag/:canonical', showTelegramTagSearchPage, [decodeURIComponent(tgTag[1])]];
    if (path === '/search') return ['/search', showGlobalSearchPage, []];
    var tm = path.match(/^\/telegram\/(\d+)(?:\/(read))?$/);
    if (tm) {
      if (tm[2] === 'read') return ['/telegram/:id/read', showTelegramReaderPage, [tm[1]]];
      return ['/telegram/:id', showTelegramDetailPage, [tm[1]]];
    }
    var bm = path.match(/^\/books\/(\d+)(?:\/(read))?$/);
    if (bm) {
      if (bm[2] === 'read') return ['/books/:id/read', showBookReaderPage, [bm[1]]];
      return ['/books/:id', showBookDetailPage, [bm[1]]];
    }
    var m = path.match(/^\/work\/(\d+)(?:\/(.*))?$/);
    if (m) return ['/work/:id', showWorkPage, [m[1], m[2] || null]];
    return null;
  }

  function setPageTitle(title) {
    var t = String(title || '').trim() || 'Kikoeru';
    var el = document.getElementById('pageTitle');
    if (el) el.textContent = t;
    document.title = t === 'Kikoeru' ? 'Kikoeru' : (t + ' · Kikoeru');
  }

  async function navigate(path, opts) {
    opts = opts || {};
    if (window.__kikoeruPendingVersionReload && !(window.Player && window.Player.isPlaying) && !recordingUiActive()) {
      try {
        if (window.NetSwitch && window.NetSwitch.refreshHtmlCache) {
          await window.NetSwitch.refreshHtmlCache();
        }
        location.assign(path);
        return;
      } catch (e) {}
    }
    if (fullChinese) flushZhPrefetch();
    if (menuOpen) closeMenuNow();
    forceWorkRoot = !!opts.workRoot;
    // Remember the explicit-root intent on the history entry. Without this, going
    // forward/back to /work/:id re-runs the smart-path auto selection.
    history.pushState({ workRoot: forceWorkRoot }, '', path);
    var shouldRestore = opts.restore !== undefined ? !!opts.restore : (path === '/');
    await render(path, { restore: shouldRestore, preserveScroll: !!opts.preserveScroll, tabDir: opts.tabDir || 0 });
  }
  self.goBack = function(fallback) {
    if (window.history.length > 1) { history.back(); return; }
    if (fallback) navigate(fallback);
  };
  async function replaceAndRender(path) {
    history.replaceState(null, '', path);
    await render(path, { restore: path === '/' });
  }
  function isGenericScrollRoute(route) {
    var pathname = String(route || '').split('?')[0];
    if (!pathname) return false;
    if (pathname === '/' || pathname === '/books' || pathname === '/telegram' || pathname === '/admin' || pathname === '/login' || pathname === '/register') return false;
    if (/^\/work\/\d+/.test(pathname)) return false;
    return true;
  }
  var topbarDockHidden = false;
  var bottomDockCompact = false;
  var topbarScrollLast = 0;
  var topbarScrollDir = 0;
  var topbarScrollDistance = 0;
  var topbarScrollRaf = 0;
  var bottomDockPillTimer = 0;
  var bottomDockPillRaf = 0;
  var bottomDockTransitioning = false;
  var bottomDockScrubbing = false;
  var cancelBottomDockScrubFn = null;
  function stopBottomDockPillTrack() {
    if (bottomDockPillRaf) { cancelAnimationFrame(bottomDockPillRaf); bottomDockPillRaf = 0; }
  }
  function trackBottomDockPill(durationMs) {
    stopBottomDockPillTrack();
    var endAt = Date.now() + (durationMs || 460);
    function step() {
      bottomDockPillRaf = 0;
      if (bottomDockCompact || bottomDockScrubbing) return;
      syncBottomTabPill(false);
      if (Date.now() < endAt) bottomDockPillRaf = requestAnimationFrame(step);
    }
    bottomDockPillRaf = requestAnimationFrame(step);
  }
  function setTopbarDockHidden(hidden) {
    var bar = document.getElementById('topbar');
    if (!bar) return;
    hidden = !!hidden;
    if (topbarDockHidden === hidden) return;
    topbarDockHidden = hidden;
    bar.classList.toggle('topbar-dock-hidden', hidden);
    bar.setAttribute('aria-hidden', hidden ? 'true' : 'false');
    bar.inert = hidden;
  }
  function setBottomDockCompact(compact) {
    var appEl = document.getElementById('app');
    if (!appEl) return;
    compact = !!compact;
    if (compact && (miniDragged || miniSeekActive || miniExpandGesture || bottomDockScrubbing)) return;
    if (bottomDockCompact === compact) return;
    bottomDockCompact = compact;
    bottomDockTransitioning = true;
    appEl.classList.toggle('bottom-dock-compact', compact);
    if (bottomDockPillTimer) { clearTimeout(bottomDockPillTimer); bottomDockPillTimer = 0; }
    if (!compact) {
      if (!bottomDockScrubbing) trackBottomDockPill(480);
      bottomDockPillTimer = setTimeout(function() {
        bottomDockPillTimer = 0;
        bottomDockTransitioning = false;
        stopBottomDockPillTrack();
        if (!bottomDockScrubbing) syncBottomTabPill(false);
        scheduleGlassLensRefresh();
      }, 480);
    } else {
      stopBottomDockPillTrack();
      bottomDockPillTimer = setTimeout(function() {
        bottomDockPillTimer = 0;
        bottomDockTransitioning = false;
        scheduleGlassLensRefresh();
      }, 450);
    }
  }
  // Resync after our own programmatic scroll restores so they never count as a user scroll direction.
  function syncTopbarScrollPosition() {
    if (topbarScrollRaf) { cancelAnimationFrame(topbarScrollRaf); topbarScrollRaf = 0; }
    var content = document.getElementById('content');
    topbarScrollLast = content ? content.scrollTop : 0;
    topbarScrollDir = 0;
    topbarScrollDistance = 0;
  }
  function resetTopbarDock() {
    setTopbarDockHidden(false);
    setBottomDockCompact(false);
    syncTopbarScrollPosition();
  }
  async function render(path, opts) {
    opts = opts || {};
    var renderSeq = ++activeRenderSeq;
    var preserveScroll = !!opts.preserveScroll;
    var pathOnly = String(path || '').split('?')[0];
    var targetRoute = String(path || '');
    cancelBackToTopAnim();
    closeSearchOverlayNow();
    var isReaderRoute = /^\/(?:books|telegram)\/\d+\/read$/.test(pathOnly);
    if (!isReaderRoute) {
      bookReaderState = null;
    }
    setBookReaderZoomViewport(isReaderRoute);
    if (pathOnly !== '/admin') {
      stopAdminStoragePoll();
    }
    if ('mediaSession' in navigator) {
      try { navigator.mediaSession.metadata = null; } catch (e) {}
    }
    if (path !== '/login' && path !== '/register') {
      var authAge = Date.now() - authCheckedAt;
      var hasCachedUser = !!(currentUser && currentUser.name && API.getToken() && pathOnly !== '/admin');
      if (hasCachedUser && authAge < 600000) {
        if (authAge > 60000) {
          API.getMe().then(function(me) {
            if (me && me.user && me.user.name) {
              currentUser = me.user;
              authCheckedAt = Date.now();
              updateSideMenu();
            }
          }).catch(function(err) {
            if (err && err.status === 401) {
              authCheckedAt = 0;
              currentUser = {};
              navigate('/login');
            }
          });
        }
      } else {
        try {
          var me = await API.getMe();
          if (renderSeq !== activeRenderSeq) return;
          if (!me.user || !me.user.name) { authCheckedAt = 0; currentUser = {}; navigate('/login'); return; }
          currentUser = me.user;
          authCheckedAt = Date.now();
          updateSideMenu();
        } catch (e) {
          if (renderSeq !== activeRenderSeq) return;
          // On network failure (!e.status), trigger in-place line switch and retry getMe() once
          // instead of wiping the user's route to /login!
          if (!e || !e.status) {
            if (window.NetSwitch && window.NetSwitch.failoverOnRequestError) {
              var switchedLine = await window.NetSwitch.failoverOnRequestError();
              if (switchedLine) {
                try {
                  var meRetry = await API.getMe();
                  if (renderSeq !== activeRenderSeq) return;
                  if (meRetry && meRetry.user && meRetry.user.name) {
                    currentUser = meRetry.user;
                    authCheckedAt = Date.now();
                    updateSideMenu();
                  }
                } catch (e2) {
                  if (renderSeq !== activeRenderSeq) return;
                  if (e2 && (e2.status === 401 || e2.status === 403)) {
                    authCheckedAt = 0; currentUser = {}; navigate('/login'); return;
                  }
                }
              }
            }
            if (!currentUser || !currentUser.name) {
              if (API.getToken()) {
                var contentErr = document.getElementById('content');
                if (contentErr) contentErr.innerHTML = '<div class="books-empty">网络连接中断，正在自动重连切换线路…</div>';
                return;
              }
              authCheckedAt = 0;
              currentUser = {};
              navigate('/login');
              return;
            }
          } else {
            authCheckedAt = 0;
            currentUser = {};
            navigate('/login');
            return;
          }
        }
      }
    }
    if (pathOnly === '/admin' && currentUser.group !== 'administrator') {
      navigate('/'); toast('仅管理员可访问', 'error'); return;
    }
    var content = $('#content');
    parkRecordingMedia();
    resetTopbarDock();
    updateBottomTabBar(pathOnly);
    if (window.NetSwitch && window.NetSwitch.warmRouteHtmlCache) {
      window.NetSwitch.warmRouteHtmlCache(targetRoute);
    }
    var outgoingSnapshot = null;
    if (currentViewRoute && currentViewRoute !== targetRoute && isCachedViewRoute(currentViewRoute)) {
      outgoingSnapshot = captureViewSnapshot(currentViewRoute, content);
    }
    var isWorkDetail = /^\/work\//.test(pathOnly);
    var isBookDetail = /^\/books\/\d+$/.test(pathOnly);
    var isTelegramDetail = /^\/telegram\/\d+$/.test(pathOnly);
    var isRecordingDetail = /^\/recordings\/[^/]+$/.test(pathOnly);
    content.classList.toggle('work-detail-active', isWorkDetail || isBookDetail || isTelegramDetail);
    content.classList.toggle('recording-detail-active', isRecordingDetail);
    content.classList.remove('reading-active');
    if (!isWorkDetail && !isBookDetail && !isTelegramDetail) {
      content.style.removeProperty('--work-color');
      content.style.removeProperty('--work-rgb');
    }
    var savedScrollTop = preserveScroll ? content.scrollTop : 0;
    // The books grid is rebuilt from the API, so remember its scroll position
    // and loaded-page count before leaving for a book detail.
    if (currentViewPath === '/books' && pathOnly !== '/books') {
      var booksAnchorId = null;
      var booksAnchorOffset = 0;
      var booksContentTop = content.getBoundingClientRect().top;
      var bookCards = content.querySelectorAll('.book-card[data-book-id]');
      for (var bci = 0; bci < bookCards.length; bci++) {
        var bookRect = bookCards[bci].getBoundingClientRect();
        if (bookRect.bottom > booksContentTop + 1) {
          booksAnchorId = bookCards[bci].getAttribute('data-book-id');
          booksAnchorOffset = bookRect.top - booksContentTop;
          break;
        }
      }
      booksLastView = { scrollTop: content.scrollTop, offset: booksState.offset || 0, anchorId: booksAnchorId, anchorOffset: booksAnchorOffset };
    }
    if (currentViewPath === '/telegram' && pathOnly !== '/telegram') {
      var tgAnchorId = null;
      var tgAnchorOffset = 0;
      var tgContentTop = content.getBoundingClientRect().top;
      var tgCards = content.querySelectorAll('#tgBooksGrid .book-card[data-book-id]');
      for (var tgi = 0; tgi < tgCards.length; tgi++) {
        var tgRect = tgCards[tgi].getBoundingClientRect();
        if (tgRect.bottom > tgContentTop + 1) {
          tgAnchorId = tgCards[tgi].getAttribute('data-book-id');
          tgAnchorOffset = tgRect.top - tgContentTop;
          break;
        }
      }
      tgLastView = { scrollTop: content.scrollTop, anchorId: tgAnchorId, anchorOffset: tgAnchorOffset };
    }
    if (currentViewRoute && currentViewRoute !== targetRoute && isGenericScrollRoute(currentViewRoute)) {
      routeScrollMemory.set(currentViewRoute, content.scrollTop);
    }
    // Leaving the home feed: keep its real DOM + scroll state so going back is instant and exact.
    if (currentViewPath === '/' && pathOnly !== '/' && !location.search && homeViewMode !== 'search') saveHomeSnapshot();
    if (outgoingSnapshot) storeViewSnapshot(outgoingSnapshot, content);
    if (opts.restore && isCachedViewRoute(targetRoute) && restoreViewSnapshot(targetRoute, content)) {
      currentViewPath = location.pathname;
      currentViewRoute = location.pathname + location.search;
      resetTopbarDock();
      updateBottomTabBar(location.pathname);
      if (opts.tabDir) playContentTransition(opts.tabDir);
      return;
    }
    if (pathOnly === '/' && opts.restore && !location.search && restoreHomeSnapshot()) {
      currentViewPath = '/';
      currentViewRoute = location.pathname + location.search;
      resetTopbarDock();
      updateBottomTabBar('/');
      if (opts.tabDir) playContentTransition(opts.tabDir);
      return;
    }
    if (!opts.restore) viewSnapshots.delete(targetRoute);
    // A new view owns the scroll container; stale home handlers must not run on other pages.
    content.onscroll = null;
    var route = matchRoute(pathOnly);
    if (route) {
      if (!preserveScroll) content.innerHTML = '<div class="loading">加载中...</div>';
      if (!preserveScroll) netPageStart();
      try {
        await route[1].apply(null, route[2]);
      } finally {
        if (!preserveScroll) netPageEnd();
      }
    } else {
      content.innerHTML = '<div class="error">404</div>';
    }
    if (renderSeq !== activeRenderSeq) return;
    if (preserveScroll) {
      // The route is rendered synchronously enough for heights to be known here;
      // restore on the next frame so the new content can lay out first.
      requestAnimationFrame(function() { content.scrollTop = savedScrollTop; syncTopbarScrollPosition(); });
    } else if (isGenericScrollRoute(targetRoute) && routeScrollMemory.has(targetRoute)) {
      var rememberedScrollTop = routeScrollMemory.get(targetRoute);
      var restoreGenericScroll = function() {
        if (renderSeq !== activeRenderSeq) return;
        content.scrollTop = rememberedScrollTop;
        syncTopbarScrollPosition();
      };
      requestAnimationFrame(restoreGenericScroll);
      setTimeout(restoreGenericScroll, 250);
      setTimeout(restoreGenericScroll, 800);
    }
    currentViewPath = location.pathname;
    currentViewRoute = location.pathname + location.search;
    resetTopbarDock();
    updateBottomTabBar(location.pathname);
    if (!preserveScroll && (opts.tabDir || !opts.restore)) playContentTransition(opts.tabDir || 0);
  }

  var contentTransitionTimer = 0;
  var contentTransitionRaf = 0;
  function playContentTransition(tabDir) {
    var content = document.getElementById('content');
    if (!content || content.classList.contains('reading-active')) return;
    if (contentTransitionTimer) { clearTimeout(contentTransitionTimer); contentTransitionTimer = 0; }
    if (contentTransitionRaf) { cancelAnimationFrame(contentTransitionRaf); contentTransitionRaf = 0; }
    content.classList.remove('page-enter', 'tab-enter-right', 'tab-enter-left');
    var cls = tabDir > 0 ? 'tab-enter-right' : (tabDir < 0 ? 'tab-enter-left' : 'page-enter');
    contentTransitionRaf = requestAnimationFrame(function() {
      contentTransitionRaf = 0;
      content.classList.add(cls);
      contentTransitionTimer = setTimeout(function() {
        contentTransitionTimer = 0;
        content.classList.remove('page-enter', 'tab-enter-right', 'tab-enter-left');
      }, 320);
    });
  }

  function bottomTabKeyForPath(pathname) {
    var p = String(pathname || '').split('?')[0];
    if (p === '/books' || p.indexOf('/books/') === 0) return 'books';
    if (p === '/telegram' || p.indexOf('/telegram/') === 0) return 'telegram';
    if (p === '/collection') return 'collection';
    if (p === '/recordings' || p.indexOf('/recordings/') === 0) return 'recordings';
    if (p === '/' || p === '' || p.indexOf('/work/') === 0 || p === '/search') return 'audio';
    return '';
  }

  var lastBottomTabKey = '';
  var bottomTabJellyTimer = 0;

  function syncBottomTabPill(animate) {
    if (bottomDockScrubbing) return;
    var bar = document.getElementById('bottomTabBar');
    var pill = document.getElementById('bottomTabPill');
    if (!bar || !pill || bar.classList.contains('hidden')) return;
    var activeBtn = bar.querySelector('.bottom-tab.active');
    if (!activeBtn || activeBtn.offsetWidth <= 0) {
      pill.classList.remove('visible', 'jelly');
      return;
    }
    var x = activeBtn.offsetLeft;
    var w = activeBtn.offsetWidth;
    pill.style.removeProperty('--pill-scale-x');
    pill.style.removeProperty('--pill-scale-y');
    if (animate && pill.classList.contains('visible')) {
      pill.classList.add('animate');
      pill.style.width = w + 'px';
      pill.style.transform = 'translate3d(' + x + 'px, 0, 0)';
      pill.classList.remove('jelly');
      void pill.offsetWidth;
      pill.classList.add('jelly');
      if (bottomTabJellyTimer) clearTimeout(bottomTabJellyTimer);
      bottomTabJellyTimer = setTimeout(function() {
        bottomTabJellyTimer = 0;
        pill.classList.remove('jelly');
      }, 600);
    } else {
      pill.classList.remove('animate', 'jelly');
      pill.style.width = w + 'px';
      pill.style.transform = 'translate3d(' + x + 'px, 0, 0)';
      pill.classList.add('visible');
    }
  }

  function setActiveBottomTabVisual(tabKey, animate) {
    var bar = document.getElementById('bottomTabBar');
    if (!bar) return;
    var changed = !!(lastBottomTabKey && tabKey && lastBottomTabKey !== tabKey);
    var tabs = bar.querySelectorAll('.bottom-tab');
    for (var i = 0; i < tabs.length; i++) {
      var isActive = tabs[i].getAttribute('data-tab') === tabKey;
      tabs[i].classList.toggle('active', isActive);
      tabs[i].setAttribute('aria-current', isActive ? 'page' : 'false');
    }
    lastBottomTabKey = tabKey || '';
    syncBottomTabPill(!!(animate && changed));
  }

  function updateBottomTabBar(pathname) {
    var bar = document.getElementById('bottomTabBar');
    if (!bar) return;
    var p = String(pathname || location.pathname || '').split('?')[0];
    var isHiddenRoute = p === '/login' || p === '/register' || /^\/(?:books|telegram)\/\d+\/read$/.test(p);
    var wasHidden = bar.classList.contains('hidden');
    bar.classList.toggle('hidden', isHiddenRoute);
    if (isHiddenRoute) {
      lastBottomTabKey = '';
      var pill = document.getElementById('bottomTabPill');
      if (pill) pill.classList.remove('visible', 'animate', 'jelly');
      return;
    }
    var activeKey = bottomTabKeyForPath(p);
    setActiveBottomTabVisual(activeKey, !wasHidden);
    if (wasHidden) {
      requestAnimationFrame(function() { syncBottomTabPill(false); });
    }
    if (typeof scheduleGlassLensRefresh === 'function') scheduleGlassLensRefresh();
  }

  window.addEventListener('resize', function() { syncBottomTabPill(false); }, { passive: true });

  var BOTTOM_TAB_ORDER = ['books', 'telegram', 'audio', 'collection', 'recordings'];

  // Apple Music (iOS 26 Liquid Glass) Bottom Dock interaction:
  // 1. In compact playing mode, tapping the left circular tab bubble expands the dock;
  //    pressing & sliding right seamlessly expands the dock and tracks the Liquid Glass pill
  //    across every tab so releasing selects any page in one fluid gesture.
  // 2. In expanded mode, sliding horizontally across the dock also scrubs the Liquid Glass pill
  //    across tabs and releases directly onto the target page.
  (function bindBottomDockGestures() {
    var bar = document.getElementById('bottomTabBar');
    if (!bar || bar.dataset.compactExpandBound) return;
    bar.dataset.compactExpandBound = '1';

    var scrubState = null;
    var scrubRaf = 0;
    var pendingMoveX = 0;
    var pendingMoveY = 0;
    var suppressNextBarClick = false;
    var suppressClickTimer = 0;

    function getVisibleTabs() {
      var all = bar.querySelectorAll('.bottom-tab');
      var out = [];
      for (var i = 0; i < all.length; i++) {
        var el = all[i];
        if (el.style.display === 'none') continue;
        if (window.getComputedStyle && getComputedStyle(el).display === 'none') continue;
        out.push(el);
      }
      return out;
    }

    function computeFullDockGeometry(fromCompactWithMini) {
      var barRect = bar.getBoundingClientRect();
      var fullLeft = barRect.left;
      var fullWidth = barRect.width;
      if (fromCompactWithMini) {
        var mini = document.getElementById('miniPlayer');
        var miniRect = (mini && !mini.classList.contains('hidden')) ? mini.getBoundingClientRect() : null;
        if (miniRect && miniRect.right > barRect.left + barRect.width + 20) {
          fullWidth = miniRect.right - barRect.left;
        } else {
          var vw = window.innerWidth || 390;
          fullWidth = vw <= 480 ? Math.max(240, vw - 20) : Math.min(560, Math.max(260, vw - 28));
        }
      }
      return { left: fullLeft, top: barRect.top, width: fullWidth, height: barRect.height };
    }

    function clearTabHoverClasses() {
      var tabs = bar.querySelectorAll('.bottom-tab.scrub-hover');
      for (var i = 0; i < tabs.length; i++) tabs[i].classList.remove('scrub-hover');
    }

    function rubberBand(overshoot, limit) {
      if (!overshoot) return 0;
      var sign = overshoot < 0 ? -1 : 1;
      var abs = Math.abs(overshoot);
      var cap = limit || 16;
      return sign * (cap * (1 - Math.exp(-abs / (cap * 2.2))));
    }

    function renderScrubFrame(clientX, clientY) {
      var st = scrubState;
      if (!st || !st.active) return;
      var pill = document.getElementById('bottomTabPill');
      if (!pill || !st.tabs.length) return;

      var cancelled = clientY < st.geom.top - 96;
      st.cancelled = cancelled;
      bar.classList.toggle('dock-scrub-cancelled', cancelled);

      var pad = st.pad;
      var innerW = Math.max(1, st.geom.width - pad * 2);
      var count = st.tabs.length;
      var slotW = innerW / count;
      var relX = clientX - (st.geom.left + pad);

      var idx = Math.floor(relX / slotW);
      if (idx < 0) idx = 0;
      if (idx >= count) idx = count - 1;

      if (cancelled) {
        clearTabHoverClasses();
        st.hoveredIndex = -1;
        var origIdx = st.startIndex >= 0 ? st.startIndex : 0;
        var origX = pad + origIdx * slotW;
        pill.style.width = slotW.toFixed(1) + 'px';
        pill.style.transform = 'translate3d(' + origX.toFixed(1) + 'px, 0, 0)';
        pill.style.setProperty('--pill-scale-x', '0.96');
        pill.style.setProperty('--pill-scale-y', '0.96');
        return;
      }

      if (idx !== st.hoveredIndex) {
        st.hoveredIndex = idx;
        clearTabHoverClasses();
        st.tabs[idx].classList.add('scrub-hover');
        if (st.lastVibeIndex !== idx && navigator.vibrate) {
          st.lastVibeIndex = idx;
          try { navigator.vibrate(6); } catch (e) {}
        }
      }

      // Smoothly blend direct finger tracking with gentle magnetic pull toward the hovered slot center
      var maxPillX = innerW - slotW;
      var rawPillX = relX - slotW / 2;
      var slotX = idx * slotW;
      var blendedX;
      if (rawPillX < 0) {
        blendedX = rubberBand(rawPillX, 10);
      } else if (rawPillX > maxPillX) {
        blendedX = maxPillX + rubberBand(rawPillX - maxPillX, 10);
      } else {
        blendedX = rawPillX * 0.72 + slotX * 0.28;
      }
      var finalX = pad + blendedX;

      // Subtle velocity-responsive Liquid Glass stretch
      var now = performance.now();
      var dt = Math.max(8, now - (st.lastTime || now));
      var vx = (clientX - (st.lastX != null ? st.lastX : clientX)) / dt;
      st.lastX = clientX;
      st.lastTime = now;
      var speed = Math.min(1.6, Math.abs(vx));
      var stretchX = 1.05 + speed * 0.085;
      var stretchY = 1.07 - speed * 0.04;

      pill.classList.remove('animate', 'jelly');
      pill.classList.add('visible', 'scrubbing');
      pill.style.width = slotW.toFixed(1) + 'px';
      pill.style.transform = 'translate3d(' + finalX.toFixed(1) + 'px, 0, 0)';
      pill.style.setProperty('--pill-scale-x', stretchX.toFixed(3));
      pill.style.setProperty('--pill-scale-y', stretchY.toFixed(3));
    }

    function activateScrub(st, clientX, clientY) {
      var appEl = document.getElementById('app');
      var pill = document.getElementById('bottomTabPill');
      st.active = true;
      bottomDockScrubbing = true;
      stopBottomDockPillTrack();
      if (bottomDockPillTimer) { clearTimeout(bottomDockPillTimer); bottomDockPillTimer = 0; }
      if (appEl) appEl.classList.add('dock-scrubbing');
      bar.classList.add('dock-scrubbing');
      if (st.fromCompactWithMini && bottomDockCompact) {
        bottomDockCompact = false;
        bottomDockTransitioning = true;
        if (appEl) appEl.classList.remove('bottom-dock-compact');
      }
      if (pill) {
        pill.classList.remove('animate', 'jelly');
        pill.classList.add('visible', 'scrubbing');
      }
      st.lastX = clientX;
      st.lastTime = performance.now();
      renderScrubFrame(clientX, clientY);
    }

    function cleanupScrubDom(commit) {
      var st = scrubState;
      scrubState = null;
      if (scrubRaf) { cancelAnimationFrame(scrubRaf); scrubRaf = 0; }
      document.removeEventListener('pointermove', onBarPointerMove);
      document.removeEventListener('pointerup', onBarPointerUp);
      document.removeEventListener('pointercancel', onBarPointerCancel);

      var appEl = document.getElementById('app');
      var pill = document.getElementById('bottomTabPill');
      clearTabHoverClasses();
      if (appEl) appEl.classList.remove('dock-scrubbing');
      bar.classList.remove('dock-scrubbing', 'dock-scrub-cancelled');
      if (pill) {
        pill.classList.remove('scrubbing');
        pill.style.removeProperty('--pill-scale-x');
        pill.style.removeProperty('--pill-scale-y');
      }
      var wasActive = !!(st && st.active);
      bottomDockScrubbing = false;

      if (!st) return;

      if (wasActive) {
        suppressNextBarClick = true;
        clearTimeout(suppressClickTimer);
        suppressClickTimer = setTimeout(function() { suppressNextBarClick = false; }, 350);

        var targetTab = (commit && !st.cancelled && st.hoveredIndex >= 0 && st.tabs[st.hoveredIndex])
          ? st.tabs[st.hoveredIndex].getAttribute('data-tab')
          : '';
        var currentKey = lastBottomTabKey || bottomTabKeyForPath(location.pathname);

        if (targetTab && targetTab !== currentKey) {
          self.switchBottomTab(targetTab);
        } else {
          // Settle pill smoothly back onto the active tab slot
          requestAnimationFrame(function() {
            if (!bottomDockCompact && !bottomDockScrubbing) syncBottomTabPill(true);
          });
        }
        bottomDockPillTimer = setTimeout(function() {
          bottomDockPillTimer = 0;
          bottomDockTransitioning = false;
          if (!bottomDockCompact && !bottomDockScrubbing) syncBottomTabPill(false);
          scheduleGlassLensRefresh();
        }, 420);
      } else if (commit && st.fromCompactWithMini && bottomDockCompact) {
        // Simple tap on compact circular bubble -> expand full dock
        suppressNextBarClick = true;
        clearTimeout(suppressClickTimer);
        suppressClickTimer = setTimeout(function() { suppressNextBarClick = false; }, 350);
        setBottomDockCompact(false);
      }
    }

    cancelBottomDockScrubFn = function() {
      if (scrubState) cleanupScrubDom(false);
    };

    function onBarPointerMove(e) {
      var st = scrubState;
      if (!st || e.pointerId !== st.pointerId) return;
      var dx = e.clientX - st.startX;
      var dy = e.clientY - st.startY;
      if (!st.active) {
        if (st.fromCompactWithMini) {
          // In compact left-bubble mode, sliding right (or deliberate horizontal drag) opens and scrubs immediately
          if (dx >= 7 || (Math.abs(dx) >= 10 && Math.abs(dx) > Math.abs(dy))) {
            activateScrub(st, e.clientX, e.clientY);
          } else if (Math.abs(dy) > 18 && Math.abs(dy) > Math.abs(dx) * 1.4) {
            cleanupScrubDom(false);
            return;
          } else {
            return;
          }
        } else {
          // In expanded dock mode, horizontal drag scrubs across tabs
          if (Math.abs(dx) >= 8 && Math.abs(dx) > Math.abs(dy) * 1.1) {
            activateScrub(st, e.clientX, e.clientY);
          } else if (Math.abs(dy) > 16 && Math.abs(dy) > Math.abs(dx) * 1.4) {
            cleanupScrubDom(false);
            return;
          } else {
            return;
          }
        }
      }
      e.preventDefault();
      pendingMoveX = e.clientX;
      pendingMoveY = e.clientY;
      if (!scrubRaf) {
        scrubRaf = requestAnimationFrame(function() {
          scrubRaf = 0;
          renderScrubFrame(pendingMoveX, pendingMoveY);
        });
      }
    }

    function onBarPointerUp(e) {
      if (!scrubState || e.pointerId !== scrubState.pointerId) return;
      cleanupScrubDom(true);
    }

    function onBarPointerCancel(e) {
      if (!scrubState || e.pointerId !== scrubState.pointerId) return;
      cleanupScrubDom(false);
    }

    bar.addEventListener('pointerdown', function(e) {
      if (e.button !== 0 || bar.classList.contains('hidden')) return;
      var mini = document.getElementById('miniPlayer');
      var fromCompactWithMini = !!(bottomDockCompact && mini && !mini.classList.contains('hidden'));
      var visibleTabs = getVisibleTabs();
      if (!visibleTabs.length) return;
      var activeKey = lastBottomTabKey || bottomTabKeyForPath(location.pathname);
      var startIdx = -1;
      for (var i = 0; i < visibleTabs.length; i++) {
        if (visibleTabs[i].getAttribute('data-tab') === activeKey) { startIdx = i; break; }
      }
      scrubState = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        fromCompactWithMini: fromCompactWithMini,
        geom: computeFullDockGeometry(fromCompactWithMini),
        pad: 4,
        tabs: visibleTabs,
        startIndex: startIdx,
        hoveredIndex: -1,
        lastVibeIndex: startIdx,
        active: false,
        cancelled: false,
        lastX: e.clientX,
        lastTime: performance.now(),
      };
      document.addEventListener('pointermove', onBarPointerMove, { passive: false });
      document.addEventListener('pointerup', onBarPointerUp);
      document.addEventListener('pointercancel', onBarPointerCancel);
    });

    bar.addEventListener('click', function(e) {
      if (suppressNextBarClick) {
        suppressNextBarClick = false;
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (!bottomDockCompact) return;
      var mini = document.getElementById('miniPlayer');
      if (!mini || mini.classList.contains('hidden')) return;
      e.preventDefault();
      e.stopPropagation();
      setBottomDockCompact(false);
    }, true);

    bar.addEventListener('transitionend', function(e) {
      if (e.target !== bar || (e.propertyName !== 'width' && e.propertyName !== 'height')) return;
      bottomDockTransitioning = false;
      stopBottomDockPillTrack();
      if (!bottomDockCompact && !bottomDockScrubbing) syncBottomTabPill(false);
      scheduleGlassLensRefresh();
    });
  })();

  self.switchBottomTab = function(tab) {
    var p = location.pathname;
    var content = document.getElementById('content');
    var scrollTop = function() {
      if (!content) return;
      if (content.scrollTo) content.scrollTo({ top: 0, behavior: 'smooth' });
      else content.scrollTop = 0;
    };
    var prevKey = lastBottomTabKey || bottomTabKeyForPath(p);
    var prevIdx = BOTTOM_TAB_ORDER.indexOf(prevKey);
    var nextIdx = BOTTOM_TAB_ORDER.indexOf(tab);
    var dir = (prevIdx >= 0 && nextIdx >= 0 && prevIdx !== nextIdx) ? (nextIdx > prevIdx ? 1 : -1) : 0;
    setActiveBottomTabVisual(tab, true);
    if (tab === 'books') {
      if (p === '/books') { scrollTop(); return; }
      navigate('/books', { restore: true, tabDir: dir });
    } else if (tab === 'telegram') {
      if (p === '/telegram') { scrollTop(); return; }
      navigate('/telegram', { restore: true, tabDir: dir });
    } else if (tab === 'audio') {
      if (p === '/' && !location.search) { scrollTop(); return; }
      navigate('/', { restore: true, tabDir: dir });
    } else if (tab === 'collection') {
      if (p === '/collection') { scrollTop(); return; }
      navigate('/collection', { restore: true, tabDir: dir });
    } else if (tab === 'recordings') {
      if (p === '/recordings') { scrollTop(); return; }
      navigate('/recordings', { restore: true, tabDir: dir });
    }
  };

  function setMenuAccountExpanded(expanded) {
    var account = document.getElementById('menuAccount');
    var el = document.getElementById('menuUser');
    if (!account || !el) return;
    var userName = String(currentUser.name || '用户').trim() || '用户';
    var initial = Array.from(userName)[0] || '?';
    account.classList.toggle('expanded', !!expanded);
    el.textContent = expanded ? userName : initial.toUpperCase();
    el.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    el.title = expanded ? userName : '点击展开账号';
    el.setAttribute('aria-label', '当前账号：' + userName + (expanded ? '，点击收起' : '，点击展开'));
  }

  self.toggleMenuAccount = function() {
    var account = document.getElementById('menuAccount');
    if (!account) return;
    setMenuAccountExpanded(!account.classList.contains('expanded'));
  };

  function updateSideMenu() {
    var el = $('#menuUser');
    if (el) setMenuAccountExpanded(false);
    var isAdmin = currentUser.group === 'administrator';
    var adminBtn = document.getElementById('adminMenuBtn');
    if (adminBtn) adminBtn.style.display = isAdmin ? '' : 'none';
    var recordingsBtn = document.getElementById('recordingsMenuBtn');
    if (recordingsBtn) recordingsBtn.style.display = isAdmin ? '' : 'none';
    var recordingsTab = document.getElementById('recordingsTabBtn');
    if (recordingsTab) recordingsTab.style.display = isAdmin ? '' : 'none';
    requestAnimationFrame(function() { syncBottomTabPill(false); });
    var colBtn = document.getElementById('collectionMenuBtn');
    if (colBtn) colBtn.style.display = '';
  }

  // Move the live home feed into a fragment so route changes do not destroy images/layout/scroll.
  function saveHomeSnapshot() {
    if (homeSnapshot || homeViewMode !== 'feed') return;
    var content = document.getElementById('content');
    if (!content || !document.getElementById('worksGrid')) return;
    var savedScrollTop = content.scrollTop;
    var fragment = document.createDocumentFragment();
    while (content.firstChild) fragment.appendChild(content.firstChild);
    // Avoid replaying the initial card fade-in when the snapshot is re-attached.
    fragment.querySelectorAll('.work-card').forEach(function(card) { card.style.animation = 'none'; });
    homeSnapshot = {
      fragment: fragment,
      scrollTop: savedScrollTop,
      page: currentPage,
      totalPages: totalPages,
      works: allWorks,
      heights: colHeights,
      sort: currentSort,
      sortDir: currentSortDir,
      cols: currentCols,
      tags: currentTagLimit,
      title: $('#pageTitle').textContent || 'Kikoeru',
      onscroll: content.onscroll
    };
    content.onscroll = null;
  }

  function restoreHomeSnapshot() {
    if (!homeSnapshot) return false;
    if (homeSnapshot.sort !== currentSort || homeSnapshot.sortDir !== currentSortDir || homeSnapshot.cols !== currentCols || homeSnapshot.tags !== currentTagLimit) {
      homeSnapshot = null;
      return false;
    }
    var content = document.getElementById('content');
    if (!content) return false;
    var snap = homeSnapshot;
    homeSnapshot = null;
    currentPage = snap.page;
    totalPages = snap.totalPages;
    allWorks = snap.works;
    colHeights = snap.heights || [];
    loading = false;
    homeViewMode = 'feed';
    setPageTitle(snap.title);
    while (content.firstChild) content.removeChild(content.firstChild);
    content.appendChild(snap.fragment);
    content.onscroll = snap.onscroll;
    content.scrollTop = snap.scrollTop;
    return true;
  }

  // Only snapshot list/gallery views; never cache 100+ page book/TG detail DOM trees in RAM.
  function isCachedViewRoute(route) {
    var p = String(route || '').split('?')[0];
    if (p === '/books' || /^\/books\/tag\//.test(p)) return true;
    if (p === '/telegram' || /^\/telegram\/tag\//.test(p)) return true;
    if (p === '/recordings' || p === '/settings' || p === '/search' || p === '/collection') return true;
    return false;
  }
  function captureViewSnapshot(route, content) {
    if (!isCachedViewRoute(route) || !content || !content.firstChild) return null;
    var path = String(route || '').split('?')[0];
    var routeState = null;
    if (path === '/books' || /^\/books\/tag\//.test(path)) {
      routeState = { booksState: Object.assign({}, booksState) };
    } else if (path === '/collection') {
      routeState = {
        collectionFilter: collectionFilter,
        collectionSort: collectionSort,
        collectionSortDir: collectionSortDir,
        collectionAsmrPlaylistId: collectionAsmrPlaylistId,
        collectionAsmrScope: collectionAsmrScope
      };
    } else if (path === '/telegram') {
      routeState = { tgSort: tgSort, tgSortDir: tgSortDir };
    } else if (path === '/recordings') {
      routeState = {
        recQ: recordingsState.q,
        recSource: recordingsState.source,
        recDiet: recordingsState.diet,
        recSort: recordingsState.sort,
        recSortDir: recordingsState.sortDir,
      };
    }
    return {
      route: route,
      title: $('#pageTitle').textContent || '',
      contentClass: content.className,
      contentStyle: content.getAttribute('style') || '',
      scrollTop: content.scrollTop,
      onscroll: content.onscroll,
      routeState: routeState,
      savedAt: Date.now(),
    };
  }
  function storeViewSnapshot(meta, content) {
    if (!meta || !content || !content.firstChild) return;
    var savedScrollTop = content.scrollTop;
    var fragment = document.createDocumentFragment();
    while (content.firstChild) fragment.appendChild(content.firstChild);
    meta.fragment = fragment;
    meta.scrollTop = savedScrollTop;
    viewSnapshots.delete(meta.route);
    viewSnapshots.set(meta.route, meta);
    while (viewSnapshots.size > 6) {
      viewSnapshots.delete(viewSnapshots.keys().next().value);
    }
  }
  function restoreViewSnapshot(route, content) {
    var snap = viewSnapshots.get(route);
    if (!snap || !snap.fragment || Date.now() - (snap.savedAt || 0) > 5 * 60 * 1000) {
      if (snap) viewSnapshots.delete(route);
      return false;
    }
    viewSnapshots.delete(route);
    while (content.firstChild) content.removeChild(content.firstChild);
    content.appendChild(snap.fragment);
    content.className = snap.contentClass;
    if (snap.contentStyle) content.setAttribute('style', snap.contentStyle);
    else content.removeAttribute('style');
    setPageTitle(snap.title);
    content.onscroll = snap.onscroll;
    if (snap.routeState && snap.routeState.booksState) {
      Object.assign(booksState, snap.routeState.booksState, { loading: false });
    }
    if (snap.routeState && snap.routeState.collectionFilter !== undefined) {
      collectionFilter = snap.routeState.collectionFilter;
    }
    if (snap.routeState && snap.routeState.collectionSort !== undefined) {
      collectionSort = snap.routeState.collectionSort;
    }
    if (snap.routeState && snap.routeState.collectionSortDir !== undefined) {
      collectionSortDir = snap.routeState.collectionSortDir;
    }
    if (snap.routeState && snap.routeState.collectionAsmrPlaylistId !== undefined) {
      collectionAsmrPlaylistId = snap.routeState.collectionAsmrPlaylistId;
    }
    if (snap.routeState && snap.routeState.collectionAsmrScope !== undefined) {
      collectionAsmrScope = snap.routeState.collectionAsmrScope;
    }
    if (snap.routeState && snap.routeState.tgSort !== undefined) {
      tgSort = snap.routeState.tgSort;
      tgSortDir = snap.routeState.tgSortDir || tgSortDir;
    }
    if (snap.routeState && snap.routeState.recSort !== undefined) {
      recordingsState.q = snap.routeState.recQ != null ? snap.routeState.recQ : recordingsState.q;
      recordingsState.source = snap.routeState.recSource != null ? snap.routeState.recSource : recordingsState.source;
      recordingsState.diet = snap.routeState.recDiet != null ? snap.routeState.recDiet : recordingsState.diet;
      recordingsState.sort = snap.routeState.recSort;
      recordingsState.sortDir = snap.routeState.recSortDir || recordingsState.sortDir;
    }
    content.scrollTop = snap.scrollTop;
    applyBooksColumns();
    requestAnimationFrame(function() {
      if (content.firstChild && currentViewRoute === route) content.scrollTop = snap.scrollTop;
      syncTopbarScrollPosition();
    });
    return true;
  }

  // 登录
  async function showLoginPage() {
    setPageTitle('登录');
    $('#content').innerHTML = '<div class="auth-card fade-in"><h2>Kikoeru</h2><form id="authForm">' +
      '<input id="authName" placeholder="用户名" required minlength="1" maxlength="64">' +
      '<input id="authPass" type="password" placeholder="密码" required minlength="1" maxlength="128">' +
      '<button type="submit" class="btn-primary">登录</button></form>' +
      '<p class="auth-link">没有账号？<a href="#" onclick="window.app.navigate(\'/register\');return false">注册</a></p></div>';
    document.getElementById('authForm').addEventListener('submit', async function(e) {
      e.preventDefault();
      try { var r = await API.login($('#authName').value.trim(), $('#authPass').value); API.setToken(r.token); if (window.NetSwitch && window.NetSwitch.onAuthSuccess) window.NetSwitch.onAuthSuccess(); toast('登录成功'); navigate('/'); }
      catch(err) { toast(err.message || '登录失败', 'error'); }
    });
  }

  // 注册
  async function showRegisterPage() {
    setPageTitle('注册');
    $('#content').innerHTML = '<div class="auth-card fade-in"><h2>注册账号</h2><form id="regForm">' +
      '<input id="regName" placeholder="用户名（2~32位）" required minlength="2" maxlength="32">' +
      '<input id="regPass" type="password" placeholder="密码（至少3位）" required minlength="3" maxlength="64">' +
      '<button type="submit" class="btn-primary">注册</button></form>' +
      '<p class="auth-link">已有账号？<a href="#" onclick="window.app.navigate(\'/login\');return false">登录</a></p></div>';
    document.getElementById('regForm').addEventListener('submit', async function(e) {
      e.preventDefault();
      try { var r = await API.register($('#regName').value.trim(), $('#regPass').value); API.setToken(r.token); toast('注册成功'); navigate('/'); }
      catch(err) { toast(err.message || '注册失败', 'error'); }
    });
  }

  // Sample the cover's dominant colour for the page's ambient wash. The cover is
  // same-origin in normal deployments; failures keep the neutral fallback tint.
  function applyWorkCoverColor(coverUrl, rootSelector) {
    var content = document.getElementById('content');
    if (!content || !coverUrl) return;
    var heroEl = document.querySelector(rootSelector || '.work-detail-hero');
    content.style.setProperty('--work-rgb', '127,169,176');
    content.style.setProperty('--work-color', '#7fa9b0');
    var img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = function() {
      if (!heroEl || !document.body.contains(heroEl)) return;
      try {
        var canvas = document.createElement('canvas');
        canvas.width = 36; canvas.height = 36;
        var ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0, 36, 36);
        var data = ctx.getImageData(0, 0, 36, 36).data;
        var buckets = {}, best = null;
        for (var i = 0; i < data.length; i += 4) {
          if (data[i + 3] < 160) continue;
          var r = data[i], g = data[i + 1], b = data[i + 2];
          var max = Math.max(r, g, b), min = Math.min(r, g, b);
          var sat = max === 0 ? 0 : (max - min) / max;
          var lum = (max + min) / 510;
          if (lum < 0.06 || lum > 0.97) continue;
          var key = (r >> 4) + ',' + (g >> 4) + ',' + (b >> 4);
          var bucket = buckets[key];
          if (!bucket) bucket = buckets[key] = { w: 0, r: 0, g: 0, b: 0 };
          var weight = 0.2 + sat;
          bucket.w += weight;
          bucket.r += r * weight;
          bucket.g += g * weight;
          bucket.b += b * weight;
        }
        for (var k in buckets) {
          if (!best || buckets[k].w > best.w) best = buckets[k];
        }
        if (best && best.w > 0) {
          var cr = Math.round(best.r / best.w);
          var cg = Math.round(best.g / best.w);
          var cb = Math.round(best.b / best.w);
          var hex = '#' + [cr, cg, cb].map(function(v) {
            return ('0' + v.toString(16)).slice(-2);
          }).join('');
          content.style.setProperty('--work-rgb', cr + ',' + cg + ',' + cb);
          content.style.setProperty('--work-color', hex);
        }
      } catch (e) { /* tainted canvas or an unreadable cover: keep fallback */ }
    };
    img.src = coverUrl;
  }

  function renderPageHero(opts) {
    var extraClass = opts.className ? (' ' + opts.className) : '';
    var actionsHtml = opts.actions ? '<div class="page-header-actions">' + opts.actions + '</div>' : '';
    var countText = opts.count != null ? esc(String(opts.count)) : '—';
    return '<header class="page-header' + extraClass + '">' +
      '<div class="page-header-row">' +
        '<div class="page-header-title-wrap">' +
          '<h1 class="page-header-title">' + esc(opts.title) + '</h1>' +
          '<span class="page-header-count"><strong id="' + esc(opts.countId) + '">' + countText + '</strong>' + esc(opts.unit) + '</span>' +
        '</div>' +
        actionsHtml +
      '</div>' +
      (opts.subtitle ? '<p class="page-header-subtitle">' + esc(opts.subtitle) + '</p>' : '') +
    '</header>';
  }

  // 作品列表（原生瀑布流 + 先渲染前 2 页，后台预加载 3-5 页）
  var worksLoadSeq = 0;
  function showWorksPage() {
    var qp = new URLSearchParams(location.search);
    var searchField = qp.get('tag') ? 'tag' : qp.get('va') ? 'va' : qp.get('keyword') ? 'keyword' : '';
    if (searchField) {
      return showTagSearch(searchField, qp.get(searchField));
    }
    var seq = ++worksLoadSeq;
    setPageTitle('音声');
    homeViewMode = 'feed';
    homeSnapshot = null;
    currentPage = 1; allWorks = []; loading = false; colHeights = [];
    renderToolbar();
    updateSortFabVisibility(0);
    var bindWorksScroll = function() {
      var c = document.getElementById('content');
      if (!c) return;
      c.onscroll = function() {
        var el = document.getElementById('content');
        var backFab = document.getElementById('backToTopFab');
        if (backFab && !backToTopActive) {
          if (el.scrollTop > 500) backFab.classList.remove('hidden-fab');
          else backFab.classList.add('hidden-fab');
        }
        if (loading || currentPage >= totalPages) return;
        if (el.scrollTop + el.clientHeight >= el.scrollHeight - 2000) loadMore();
      };
    };
    Promise.all([
      API.getWorks({ page: 1, order: currentSort, sort: currentSortDir, nsfw: 0 }),
      API.getWorks({ page: 2, order: currentSort, sort: currentSortDir, nsfw: 0 })
    ]).then(function(firstPages) {
      if (seq !== worksLoadSeq || location.pathname !== '/' || location.search) return;
      var pag = (firstPages[0] && firstPages[0].pagination) || {};
      var totalCount = pag.totalCount != null ? Number(pag.totalCount) : 0;
      totalPages = Math.ceil(totalCount / (pag.pageSize || 12));
      currentPage = Math.min(2, totalPages || 2);
      allWorks = ((firstPages[0] && firstPages[0].works) || []).concat((firstPages[1] && firstPages[1].works) || []);
      var worksCountEl = document.getElementById('worksCount');
      if (worksCountEl) worksCountEl.textContent = (totalCount || allWorks.length).toLocaleString();
      var skel = document.getElementById('worksBootSkeleton');
      if (skel) skel.remove();
      renderMasonry(allWorks);
      updateSortFabVisibility(totalCount || allWorks.length);
      bindWorksScroll();
      if (totalPages > 2) {
        Promise.all([
          API.getWorks({ page: 3, order: currentSort, sort: currentSortDir, nsfw: 0 }).catch(function() { return { works: [] }; }),
          totalPages >= 4 ? API.getWorks({ page: 4, order: currentSort, sort: currentSortDir, nsfw: 0 }).catch(function() { return { works: [] }; }) : Promise.resolve({ works: [] }),
          totalPages >= 5 ? API.getWorks({ page: 5, order: currentSort, sort: currentSortDir, nsfw: 0 }).catch(function() { return { works: [] }; }) : Promise.resolve({ works: [] })
        ]).then(function(extraPages) {
          if (seq !== worksLoadSeq || location.pathname !== '/' || location.search || !document.getElementById('worksGrid')) return;
          var extra = (extraPages[0].works || []).concat(extraPages[1].works || []).concat(extraPages[2].works || []);
          if (extra.length) {
            var startIdx = allWorks.length;
            allWorks = allWorks.concat(extra);
            currentPage = Math.min(5, totalPages);
            appendMasonry(extra, startIdx);
          }
        });
      }
    }).catch(function(err) {
      if (seq !== worksLoadSeq || location.pathname !== '/' || location.search) return;
      $('#content').innerHTML = '<div class="error">加载失败: ' + esc(err.message) + '</div>';
    });
  }

  function updateSortFabVisibility(count) {
    var fab = document.getElementById('sortFab');
    if (!fab) return;
    var show = Number(count) > 1;
    fab.classList.toggle('hidden-fab', !show);
    if (!show) {
      var popup = document.getElementById('sortPopup');
      if (popup) popup.classList.remove('show');
    }
  }

  function renderFabToolbar(context, options, active, dir) {
    var sortDir = dir === 'asc' ? 'asc' : 'desc';
    var arrow = sortDir === 'asc' ? '↑' : '↓';
    var dirLabel = sortDir === 'asc' ? '升序' : '降序';
    var buttons = (options || []).map(function(opt) {
      var isActive = opt.key === active;
      return '<button type="button" data-sort="' + esc(opt.key) + '"' + (isActive ? ' class="active" aria-label="' + esc(opt.label) + '，当前' + dirLabel + '，再次点击切换方向"' : '') +
        ' onclick="window.app.changePageSort(\'' + context + '\',\'' + esc(opt.key) + '\')">' + esc(opt.label) + (isActive ? ' <span class="sort-dir" aria-hidden="true">' + arrow + '</span>' : '') + '</button>';
    }).join('');
    return '<div class="fab-container" id="fabContainer">' +
      '<button type="button" class="fab liquid-glass hidden-fab" data-glass-variant="pill" id="sortFab" aria-label="切换排序" title="切换排序" onclick="window.app.toggleSortPopup()"><span class="material-symbols-rounded">swap_vert</span></button>' +
      '<button type="button" class="fab liquid-glass hidden-fab" data-glass-variant="pill" id="backToTopFab" aria-label="回到顶部" title="回到顶部" onclick="window.app.pageBackToTop()"><span class="material-symbols-rounded">keyboard_arrow_up</span></button>' +
      '</div>' +
      '<div class="sort-popup liquid-glass" data-glass-variant="sheet" id="sortPopup" data-dir="' + sortDir + '">' + buttons + '</div>';
  }

  function renderToolbar() {
    $('#content').innerHTML = '<div class="works-page" id="worksPage">' +
      renderPageHero({
        className: 'audio-hero',
        icon: 'headphones',
        kicker: 'AUDIO LIBRARY',
        title: '音声作品',
        subtitle: '本地音声与字幕收藏',
        countId: 'worksCount',
        count: '—',
        unit: '部作品'
      }) +
      '<div id="worksBootSkeleton">' + collectionSkeletonHtml() + '</div>' +
      '</div>' + renderFabToolbar('home', AUDIO_SORT_OPTIONS, currentSort, currentSortDir);
  }

  self.toggleSortPopup = function() {
    var popup = document.getElementById('sortPopup');
    if (!popup) return;
    var opening = !popup.classList.contains('show');
    popup.classList.toggle('show');
    if (opening) {
      setTimeout(function() {
        document.addEventListener('click', self.closeSortPopup);
      }, 10);
    } else {
      document.removeEventListener('click', self.closeSortPopup);
    }
  };
  self.closeSortPopup = function(e) {
    var popup = document.getElementById('sortPopup');
    if (!popup) return;
    if (!popup.contains(e.target) && e.target.id !== 'sortFab' && !e.target.closest('#sortFab')) {
      popup.classList.remove('show');
      document.removeEventListener('click', self.closeSortPopup);
    }
  };

  var backToTopAnimRaf = 0;
  var backToTopActive = false;
  function cancelBackToTopAnim() {
    if (backToTopAnimRaf) {
      cancelAnimationFrame(backToTopAnimRaf);
      backToTopAnimRaf = 0;
    }
    backToTopActive = false;
  }

  self.pageBackToTop = function() {
    var content = document.getElementById('content');
    var fab = document.getElementById('backToTopFab');
    if (fab) fab.classList.add('hidden-fab');
    var popup = document.getElementById('sortPopup');
    if (popup && popup.classList.contains('show')) {
      popup.classList.remove('show');
      document.removeEventListener('click', self.closeSortPopup);
    }
    if (!content) return;
    cancelBackToTopAnim();
    var startTop = content.scrollTop || 0;
    if (startTop <= 2) {
      content.scrollTop = 0;
      resetTopbarDock();
      return;
    }
    backToTopActive = true;
    topbarScrollDir = 0;
    topbarScrollDistance = 0;
    setTopbarDockHidden(false);
    setBottomDockCompact(false);
    var maxTravel = Math.max(1400, (content.clientHeight || 800) * 2.4);
    if (startTop > maxTravel) {
      content.scrollTop = maxTravel;
      startTop = maxTravel;
    }
    var dur = 340;
    var t0 = (window.performance && performance.now) ? performance.now() : Date.now();
    var step = function(now) {
      if (!backToTopActive) { backToTopAnimRaf = 0; return; }
      var curNow = typeof now === 'number' ? now : ((window.performance && performance.now) ? performance.now() : Date.now());
      var u = Math.min(1, Math.max(0, (curNow - t0) / dur));
      var eased = u >= 1 ? 1 : evalCubicBezier(0.22, 1, 0.36, 1, u);
      var nextTop = Math.round(startTop * (1 - eased));
      content.scrollTop = nextTop;
      topbarScrollLast = nextTop;
      if (u < 1 && nextTop > 0) {
        backToTopAnimRaf = requestAnimationFrame(step);
      } else {
        content.scrollTop = 0;
        topbarScrollLast = 0;
        backToTopAnimRaf = 0;
        backToTopActive = false;
      }
    };
    backToTopAnimRaf = requestAnimationFrame(step);
  };

  self.changeSortFromFab = function(sort) { self.changePageSort('home', sort); };

  self.changePageSort = function(context, sort) {
    var popup = document.getElementById('sortPopup');
    if (popup) popup.classList.remove('show');
    document.removeEventListener('click', self.closeSortPopup);
    var content = document.getElementById('content');
    if (context === 'home') {
      if (SORT_VALUES.indexOf(sort) === -1) return;
      currentSortDir = currentSort === sort ? toggledSortDirection(currentSortDir) : defaultSortDirection('home', sort);
      currentSort = sort; currentPage = 1; allWorks = []; colHeights = [];
      localStorage.setItem('kikoeru-sort', currentSort);
      localStorage.setItem('kikoeru-sort-dir', currentSortDir);
      showWorksPage();
      return;
    }
    if (context === 'books') {
      var validBooksSort = BOOK_SORT_OPTIONS.some(function(opt) { return opt.key === sort; });
      if (!validBooksSort) return;
      booksState.sortDir = booksState.sort === sort ? toggledSortDirection(booksState.sortDir) : defaultSortDirection('books', sort);
      booksState.sort = sort;
      localStorage.setItem('kikoeru-books-sort', sort);
      localStorage.setItem('kikoeru-books-sort-dir', booksState.sortDir);
      booksLastView = null;
      if (content) content.scrollTop = 0;
      showBooksPage();
      return;
    }
    if (context === 'collection') {
      var validCollectionSort = COLLECTION_SORT_OPTIONS.some(function(opt) { return opt.key === sort; });
      if (!validCollectionSort) return;
      collectionSortDir = collectionSort === sort ? toggledSortDirection(collectionSortDir) : defaultSortDirection('collection', sort);
      collectionSort = sort;
      localStorage.setItem('kikoeru-collection-sort', collectionSort);
      localStorage.setItem('kikoeru-collection-sort-dir', collectionSortDir);
      if (content) content.scrollTop = 0;
      if (popup) updateSortPopupDom(popup, COLLECTION_SORT_OPTIONS, sort, collectionSortDir);
      var fab = document.getElementById('backToTopFab');
      if (fab) fab.classList.add('hidden-fab');
      loadCollection();
      return;
    }
    if (context === 'telegram') {
      var validTgSort = TELEGRAM_SORT_OPTIONS.some(function(opt) { return opt.key === sort; });
      if (!validTgSort) return;
      tgSortDir = tgSort === sort ? toggledSortDirection(tgSortDir) : defaultSortDirection('telegram', sort);
      tgSort = sort;
      localStorage.setItem('kikoeru-tg-sort', tgSort);
      localStorage.setItem('kikoeru-tg-sort-dir', tgSortDir);
      tgLastView = null;
      if (content) content.scrollTop = 0;
      if (popup) updateSortPopupDom(popup, TELEGRAM_SORT_OPTIONS, sort, tgSortDir);
      var tgFab = document.getElementById('backToTopFab');
      if (tgFab) tgFab.classList.add('hidden-fab');
      if (tgRawBooks.length) renderTelegramBooksFromCache();
      else loadTelegramBooks();
      return;
    }
    if (context === 'recordings') {
      var validRecSort = RECORDING_SORT_OPTIONS.some(function(opt) { return opt.key === sort; });
      if (!validRecSort) return;
      recordingsState.sortDir = recordingsState.sort === sort ? toggledSortDirection(recordingsState.sortDir) : defaultSortDirection('recordings', sort);
      recordingsState.sort = sort;
      localStorage.setItem('kikoeru-recordings-sort', recordingsState.sort);
      localStorage.setItem('kikoeru-recordings-sort-dir', recordingsState.sortDir);
      if (content) content.scrollTop = 0;
      if (popup) updateSortPopupDom(popup, RECORDING_SORT_OPTIONS, sort, recordingsState.sortDir);
      var recFab = document.getElementById('backToTopFab');
      if (recFab) recFab.classList.add('hidden-fab');
      renderRecordingsList();
    }
  };

  function updateSortPopupDom(popup, options, sort, sortDir) {
    if (!popup) return;
    var arrow = sortDir === 'asc' ? '↑' : '↓';
    var dirLabel = sortDir === 'asc' ? '升序' : '降序';
    popup.setAttribute('data-dir', sortDir);
    popup.querySelectorAll('button[data-sort]').forEach(function(b) {
      var key = b.getAttribute('data-sort');
      var active = key === sort;
      var opt = (options || []).find(function(o) { return o.key === key; }) || { label: key };
      b.classList.toggle('active', active);
      b.innerHTML = esc(opt.label) + (active ? ' <span class="sort-dir" aria-hidden="true">' + arrow + '</span>' : '');
      if (active) b.setAttribute('aria-label', opt.label + '，当前' + dirLabel + '，再次点击切换方向');
      else b.removeAttribute('aria-label');
    });
  }

self.setCols = function(n) {
    currentCols = parseInt(n);
    localStorage.setItem('kikoeru-cols', currentCols);
    var ml = document.getElementById('menuColLabel');
    if (ml) ml.textContent = currentCols;
    colHeights = [];
    if (location.pathname === '/' && homeViewMode === 'feed') renderMasonry(allWorks);
    else homeSnapshot = null;
    applyBooksColumns();
    applyRecordingsColumns();
    applyCollectionColumns();
  };

  self.setTagLimit = function(n) {
    currentTagLimit = parseInt(n);
    localStorage.setItem('kikoeru-tags', currentTagLimit);
    var tl = document.getElementById('menuTagLabel');
    if (tl) tl.textContent = currentTagLimit === 0 ? '全部' : currentTagLimit;
    colHeights = [];
    if (location.pathname === '/' && homeViewMode === 'feed') renderMasonry(allWorks);
    else homeSnapshot = null;
  };

  function buildWorkCard(w, i) {
    var isRemoteOnly = w.inLocal === false;
    var safeWorkId = Number(w.id) || 0;
    var cover = isRemoteOnly ? withHelperToken(asmroneEndpoint('/cover/' + safeWorkId)) : API.getCoverUrl(safeWorkId, '240x240');
    var coverAttrs = isRemoteOnly
      ? ('src="' + esc(cover) + '"')
      : ('src="' + esc(cover) + '" srcset="' + esc(API.getCoverSrcset(safeWorkId)) + '" sizes="' + esc(API.getCoverSizes(currentCols)) + '"');
    var circle = (w.circle || {}).name || '';
    var limit = parseInt(currentTagLimit);
    var tags = (w.tags || []);
    tags = limit > 0 ? tags.slice(0, limit) : tags;
    var vas = (w.vas || []);
    var rate = w.rate_average_2dp != null ? parseFloat(w.rate_average_2dp).toFixed(1) : (w.userRating != null && Number(w.userRating) > 0 ? Number(w.userRating).toFixed(1) : '');
    var rjcode = esc(String(safeWorkId ? idNumberToCode(safeWorkId) : ''));
    var release = w.release || '';
    var totalDur = w.memo && w.memo.totalDuration ? w.memo.totalDuration : (w.duration || 0);
    var durText = formatHours(totalDur);
    var dlText = w.dl_count ? '销量:' + (w.dl_count > 9999 ? (w.dl_count/10000).toFixed(1)+'万' : w.dl_count.toLocaleString()) : '';
    var cardClick = isRemoteOnly ? ('window.app.openAsmroneWork(' + safeWorkId + ')') : ('window.app.navigate(\'/work/' + safeWorkId + '\')');
    var html = '<div class="work-card' + (isRemoteOnly ? ' work-card-remote' : '') + '" onclick="' + cardClick + '">' +
      '<div class="work-cover-wrap">' +
      '<img class="work-cover" ' + coverAttrs + ' loading="lazy" decoding="async" alt="">' +
      '<span class="work-rj-badge">' + rjcode + '</span>' +
      (isRemoteOnly ? '<span class="work-remote-badge">asmr.one 未入库</span>' : '') +
      (durText ? '<span class="work-dur-badge">' + esc(durText) + '</span>' : '') +
      (dlText ? '<span class="work-dl-badge">' + esc(dlText) + '</span>' : '') +
      (rate ? '<span class="work-rating-badge">⭐' + esc(rate) + '</span>' : '') +
      '</div>' +
      '<div class="work-header">' +
      '<div class="work-title">' + esc(w.title) + '</div>' +
      '<div class="work-row">' +
      (circle ? '<a class="work-circle-line" href="#" data-search-type="keyword" data-search-val="' + esc(circle) + '" onclick="event.stopPropagation();window.app.searchTag(this.dataset.searchType,this.dataset.searchVal);return false">' + esc(circle) + '</a>' : '<span></span>') +
      (release ? '<span class="work-date">' + esc(release) + '</span>' : '') + '</div>';
    if (vas.length) {
      html += '<div class="work-vas">';
      vas.forEach(function(v) { html += '<span class="tag-chip va" data-search-type="va" data-search-val="' + esc(v.name) + '" onclick="event.stopPropagation();window.app.searchTag(this.dataset.searchType,this.dataset.searchVal)">' + esc(v.name) + '</span>'; });
      html += '</div>';
    }
    if (tags.length) {
      html += '<div class="work-tags">';
      tags.forEach(function(t) { html += '<span class="tag-chip" data-search-type="tag" data-search-val="' + esc(t.name) + '" onclick="event.stopPropagation();window.app.searchTag(this.dataset.searchType,this.dataset.searchVal)">' + esc(t.name) + '</span>'; });
      html += '</div>';
    }
    html += '</div></div>';
    return html;
  }

  function filterWorksByUserPrefs(works) {
    var kwRaw = String(self.getFilterKw ? self.getFilterKw() : '').trim();
    if (!kwRaw || !Array.isArray(works) || !works.length) return works || [];
    var kws = kwRaw.toLowerCase().split(/\s+/).filter(Boolean);
    if (!kws.length) return works;
    return works.filter(function(w) {
      var hay = (
        String(w.title || '') + ' ' +
        String((w.circle && w.circle.name) || '') + ' ' +
        (w.tags || []).map(function(t) { return t.name; }).join(' ') + ' ' +
        (w.vas || []).map(function(v) { return v.name; }).join(' ')
      ).toLowerCase();
      for (var i = 0; i < kws.length; i++) {
        if (hay.indexOf(kws[i]) !== -1) return false;
      }
      return true;
    });
  }

  // Native JS masonry: batch-parse & measure in a single pass (zero layout thrashing)
  function renderMasonry(rawWorks) {
    var works = filterWorksByUserPrefs(rawWorks);
    var container = document.getElementById('worksPage') || document.getElementById('content');
    if (!container) return;
    var oldGrid = document.getElementById('worksGrid');
    if (oldGrid) oldGrid.remove();
    var oldEmpty = container.querySelector(':scope > .empty');
    if (oldEmpty) oldEmpty.remove();
    if (!works.length) {
      var empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = '暂无作品';
      container.appendChild(empty);
      return;
    }

    var colW = 'calc((100% - ' + (currentCols - 1) + ' * 14px) / ' + currentCols + ')';
    var testEl = document.createElement('div');
    testEl.style.cssText = 'position:absolute;visibility:hidden;width:' + colW + ';pointer-events:none;top:0;left:0;';
    testEl.setAttribute('data-zh-skip', '1');
    var htmlParts = new Array(works.length);
    for (var k = 0; k < works.length; k++) htmlParts[k] = buildWorkCard(works[k], k);
    testEl.innerHTML = htmlParts.join('');
    container.appendChild(testEl);

    var cards = Array.prototype.slice.call(testEl.children);
    var heights = new Array(cards.length);
    for (var m = 0; m < cards.length; m++) {
      heights[m] = (cards[m].offsetHeight || 260) + 14;
    }

    var row = document.createElement('div');
    row.id = 'worksGrid';
    row.className = 'masonry-row';
    var cols = [];
    colHeights = [];
    for (var i = 0; i < currentCols; i++) {
      var col = document.createElement('div');
      col.className = 'masonry-col';
      col.style.width = colW;
      row.appendChild(col);
      cols.push(col);
      colHeights.push(0);
    }

    for (var ci = 0; ci < cards.length; ci++) {
      var idx = 0, minH = colHeights[0];
      for (var j = 1; j < currentCols; j++) { if (colHeights[j] < minH) { minH = colHeights[j]; idx = j; } }
      cols[idx].appendChild(cards[ci]);
      colHeights[idx] += heights[ci];
    }

    container.appendChild(row);
    container.removeChild(testEl);
  }

  function appendMasonry(rawWorks, startIdx) {
    var works = filterWorksByUserPrefs(rawWorks);
    if (!works.length) return;
    var row = document.getElementById('worksGrid');
    if (!row) return;
    var cols = row.querySelectorAll('.masonry-col');
    if (!cols.length) return;

    var colW2 = 'calc((100% - ' + (currentCols - 1) + ' * 14px) / ' + currentCols + ')';
    var testEl = document.createElement('div');
    testEl.style.cssText = 'position:absolute;visibility:hidden;width:' + colW2 + ';pointer-events:none;top:0;left:0;';
    testEl.setAttribute('data-zh-skip', '1');
    var htmlParts = new Array(works.length);
    for (var k = 0; k < works.length; k++) htmlParts[k] = buildWorkCard(works[k], startIdx + k);
    testEl.innerHTML = htmlParts.join('');
    document.getElementById('content').appendChild(testEl);

    var cards = Array.prototype.slice.call(testEl.children);
    var heights = new Array(cards.length);
    for (var m = 0; m < cards.length; m++) {
      heights[m] = (cards[m].offsetHeight || 260) + 14;
    }

    for (var ci = 0; ci < cards.length; ci++) {
      var minCol = 0, minH = colHeights[0];
      for (var j = 1; j < currentCols; j++) { if (colHeights[j] < minH) { minH = colHeights[j]; minCol = j; } }
      cols[minCol].appendChild(cards[ci]);
      colHeights[minCol] += heights[ci];
    }

    document.getElementById('content').removeChild(testEl);
  }

  async function loadMore() {
    if (loading || currentPage >= totalPages) return;
    loading = true;
    currentPage++;
    try {
      var data = await API.getWorks({ page: currentPage, order: currentSort, sort: currentSortDir, nsfw: 0 });
      var newWorks = data.works || [];
      allWorks = allWorks.concat(newWorks);
      appendMasonry(newWorks, allWorks.length - newWorks.length);
    } catch (e) { toast(e.message, 'error'); }
    loading = false;
    if (currentPage >= totalPages) {
      var row = document.getElementById('worksGrid');
      if (row) { var end = document.createElement('div'); end.className = 'end-indicator'; end.textContent = '已经到底了'; row.appendChild(end); }
    }
  }

  self.changeSort = function(sort) {
    currentSortDir = currentSort === sort ? toggledSortDirection(currentSortDir) : defaultSortDirection('home', sort);
    currentSort = sort; currentPage = 1; allWorks = []; colHeights = [];
    localStorage.setItem('kikoeru-sort', currentSort);
    localStorage.setItem('kikoeru-sort-dir', currentSortDir);
    showWorksPage();
  };

  function closeSearchOverlayNow() {
    var overlay = document.getElementById('searchOverlay');
    if (overlay && !overlay.classList.contains('closed')) {
      overlay.classList.add('closed');
      var input = document.getElementById('globalSearchInput');
      if (input) input.blur();
    }
  }
  self.closeSearchOverlay = function() {
    closeSearchOverlayNow();
  };
  self.submitSearchOverlay = function() {
    var input = document.getElementById('globalSearchInput');
    var kw = input ? input.value.trim() : '';
    closeSearchOverlayNow();
    if (kw) self.search();
  };
  self.toggleSearch = function() {
    var overlay = document.getElementById('searchOverlay');
    var input = document.getElementById('globalSearchInput');
    if (!overlay) return;
    if (overlay.classList.contains('closed')) {
      overlay.classList.remove('closed');
      if (input) {
        input.value = '';
        requestAnimationFrame(function() {
          try { input.focus(); } catch (e) {}
        });
      }
    } else {
      var kw = input ? input.value.trim() : '';
      closeSearchOverlayNow();
      if (kw) self.search();
    }
  };
  self.search = async function() {
    var kw = (document.getElementById('globalSearchInput') || document.getElementById('searchInput') || {}).value || '';
    kw = kw.trim();
    if (!kw) { navigate('/'); return; }
    navigate('/search?q=' + encodeURIComponent(kw));
  };

  async function showGlobalSearchPage() {
    var q = new URLSearchParams(location.search).get('q') || '';
    setPageTitle('搜索结果');
    var content = document.getElementById('content');
    content.innerHTML = '<div class="global-search-page fade-in">' +
      '<div class="global-search-head"><h1>搜索结果</h1><p id="globalSearchSummary">正在搜索“' + esc(q) + '”…</p></div>' +
      '<div id="globalBookResults"></div>' +
      '<div id="globalTelegramResults"></div>' +
      '<h2 class="global-section-title">音声作品</h2>' +
      '</div>';
    content.scrollTop = 0;
    try {
      var results = await Promise.all([
        booksApi('?q=' + encodeURIComponent(q) + '&limit=100').catch(function() { return { books: [], total: 0 }; }),
        API.getWorks({ keyword: q, page: 1 }).catch(function() { return { works: [], pagination: { totalCount: 0 } }; }),
        telegramTagsApi('/search?q=' + encodeURIComponent(q) + '&limit=100').catch(function() { return { books: [], total: 0 }; }),
      ]);
      var bookData = results[0] || { books: [], total: 0 };
      var audioData = results[1] || { works: [], pagination: {} };
      var tgData = results[2] || { books: [], total: 0 };
      var books = bookData.books || [];
      var audio = audioData.works || [];
      var tgBooks = tgData.books || [];
      var summary = document.getElementById('globalSearchSummary');
      if (summary) summary.textContent = '本子 ' + (bookData.total || books.length) + ' 本 · TG 本子 ' + (tgData.total || tgBooks.length) + ' 本 · 音声 ' + (audioData.pagination && audioData.pagination.totalCount != null ? audioData.pagination.totalCount : audio.length) + ' 个';
      var bookSection = document.getElementById('globalBookResults');
      if (bookSection) {
        if (books.length) {
          bookSection.innerHTML = '<div class="global-section-head"><h2>本子</h2><span>' + (bookData.total || books.length) + ' 本</span></div>' +
            '<div class="books-grid" id="globalBooksGrid"></div>';
          var searchGrid = document.getElementById('globalBooksGrid');
          var searchState = { cards: books.map(function(b) { return bookCardElement(b, true); }) };
          bookMasonryStates.set(searchGrid, searchState);
          await renderBookMasonry(searchGrid, true);
        } else {
          bookSection.innerHTML = '<div class="global-empty">没有找到匹配的本子</div>';
        }
      }
      var tgSection = document.getElementById('globalTelegramResults');
      if (tgSection && tgBooks.length) {
        tgSection.innerHTML = '<div class="global-section-head"><h2>TG 本子</h2><span>' + (tgData.total || tgBooks.length) + ' 本</span></div>' +
          '<div class="books-grid" id="globalTelegramGrid"></div>';
        var tgGrid = document.getElementById('globalTelegramGrid');
        var tgState = { cards: tgBooks.map(telegramCardElement) };
        bookMasonryStates.set(tgGrid, tgState);
        await renderBookMasonry(tgGrid, true);
      }
      renderMasonry(audio);
    } catch (err) {
      content.innerHTML = '<div class="error">搜索失败: ' + esc(err.message || '未知错误') + '</div>';
    }
  }

  self.searchTag = function(field, value) {
    // Keep the masonry feed and its scroll offset alive when leaving for a tag
    // result page; the back button can then restore the exact position.
    if (location.pathname === '/' && !location.search && homeViewMode === 'feed') saveHomeSnapshot();
    var key = field === 'tag' ? 'tag' : field === 'va' ? 'va' : 'keyword';
    navigate('/?' + key + '=' + encodeURIComponent(value));
  };

  async function showTagSearch(field, value) {
    var labels = { tag: '标签', va: '声优', keyword: '关键词' };
    var label = labels[field] || '搜索';
    setPageTitle('搜索结果');
    homeViewMode = 'search';
    var params = { page: 1 };
    params[field] = value;
    try {
      var d = await API.getWorks(params);
      var count = d.pagination && d.pagination.totalCount != null
        ? Number(d.pagination.totalCount)
        : (d.works || []).length;
      if (!isFinite(count)) count = (d.works || []).length;
      var displayValue = field === 'tag' ? '#' + value : value;
      $('#content').innerHTML = [
        '<div class="tag-search-page fade-in">',
        '  <div class="tag-search-hero">',
        '    <div class="tag-search-main">',
        '      <div class="tag-search-kicker"><span class="material-symbols-rounded">search</span><span>搜索结果</span></div>',
        '      <h1 class="tag-search-title"><span class="tag-search-kind">' + esc(label) + '</span><span class="tag-search-value">' + esc(displayValue) + '</span></h1>',
        '      <p class="tag-search-count">找到 ' + count.toLocaleString() + ' 个作品</p>',
        '    </div>',
        '    <button type="button" class="tag-search-back" onclick="history.back()"><span class="material-symbols-rounded">arrow_back</span>返回</button>',
        '  </div>',
        '</div>'
      ].join('');
      colHeights = [];
      renderMasonry(d.works || []);
    } catch (e) {
      $('#content').innerHTML = '<div class="error">搜索失败: ' + esc(e.message) + '</div>';
    }
  }

  // 作品详情 (path browser above, audio list below, old-style track items)
  async function showWorkPage(id, subpath) {
    var renderSeq = activeRenderSeq;
    var requestedRoot = forceWorkRoot;
    forceWorkRoot = false;
    try {
      var results = await Promise.all([API.getWork(id), API.getTracks(id)]);
      if (renderSeq !== activeRenderSeq) return;
      var work = results[0], tree = results[1];

      var rootFolders = tree.filter(function(n) { return n.type === 'folder'; });
      var rootAudio = tree.filter(function(n) { return n.type === 'audio'; });

      if (!subpath) {
        if (!requestedRoot && self.getSmartPath() && rootAudio.length === 0 && rootFolders.length >= 1) {
          var prefs = getFormatPrefs();
          var sePref = self.getSEPref();
          // Build a format→score map from user prefs. A 100-point step makes the
          // preferred format decisive instead of being overridden by file counts.
          var fmtScore = {};
          prefs.forEach(function(f, i) { fmtScore[f] = (prefs.length - i) * 100; });

          // Path-based content heuristics. These describe the intended entry, not
          // merely the folder with the most files (which is often an omake/bonus).
          var smartMainRe = /本編|本篇|本作/;
          var smartNormalRe = /通常|通常版|normal|main/i;
          var smartBonusRe = /おまけ|特典|体験|サンプル|限定|販促|プロモ|demo|trial|bonus|extra|NG集|切り抜き/i;
          var smartSePosRe = /SEあり|SE有|効果音あり|効果音有|with\s*SE|SE付き?/i;
          var smartSeNegRe = /SEなし|SE無し|SE無|効果音なし|効果音無し|nonSE|non-SE|効果音カット|SEカット/i;
          var smartVoiceRe = /ボイスのみ|voice[_ \s-]*only|声のみ/i;
          var smartReverseRe = /反転|reverse/i;

          // Collect all leaf folders (folders whose direct children include audio files)
          var allLeaves = [];
          function collectLeaves(nodes, ancestors, depth) {
            (nodes || []).forEach(function(n) {
              if (n.type !== 'folder') return;
              var children = n.children || [];
              var hasDirectAudio = false;
              var bestFmtScore = 0;
              for (var ci = 0; ci < children.length; ci++) {
                if (children[ci].type === 'audio') {
                  hasDirectAudio = true;
                  var ext = getAudioExt(children[ci].title);
                  if (fmtScore[ext] && fmtScore[ext] > bestFmtScore) bestFmtScore = fmtScore[ext];
                }
              }
              if (hasDirectAudio) {
                allLeaves.push({ node: n, ancestors: ancestors.slice(), depth: depth + 1, bestFmtScore: bestFmtScore });
              }
              // Recurse into subfolders
              var subFolders = children.filter(function(c) { return c.type === 'folder'; });
              if (subFolders.length > 0) {
                var newAncestors = ancestors.slice();
                newAncestors.push(n);
                collectLeaves(subFolders, newAncestors, depth + 1);
              }
            });
          }
          collectLeaves(rootFolders, [], 0);

          // Score each leaf. Format preference is primary; content labels refine it;
          // backend "important" is only a tie-breaker, never an override.
          function scoreLeaf(leaf) {
            var allNodes = leaf.ancestors.concat([leaf.node]);
            var pathText = allNodes.map(function(n) { return n.title; }).join('/');
            var s = leaf.bestFmtScore;
            if (smartMainRe.test(pathText)) s += 500;
            else if (smartNormalRe.test(pathText)) s += 150;
            if (smartBonusRe.test(pathText)) s -= 400;
            if (sePref) {
              if (smartSePosRe.test(pathText)) s += 200;
              if (smartSeNegRe.test(pathText)) s -= 200;
            }
            if (smartVoiceRe.test(pathText)) s -= 200;
            if (smartReverseRe.test(pathText)) s -= 150;
            s -= leaf.depth * 5;
            var onImportant = false;
            for (var ai = 0; ai < allNodes.length; ai++) {
              if (allNodes[ai].important) { onImportant = true; break; }
            }
            return { score: s, onImportant: onImportant };
          }

          var bestLeaf = null, bestScore = -1e9, bestImportant = false;
          for (var li = 0; li < allLeaves.length; li++) {
            var evaluated = scoreLeaf(allLeaves[li]);
            if (evaluated.score > bestScore ||
                (evaluated.score === bestScore && evaluated.onImportant && !bestImportant)) {
              bestScore = evaluated.score;
              bestLeaf = allLeaves[li];
              bestImportant = evaluated.onImportant;
            }
          }

          if (bestLeaf) {
            // Build path: traverse from root through ancestors to the chosen leaf
            // Then drill down through single-child folders until we have direct audio
            var pathNodes = bestLeaf.ancestors.concat([bestLeaf.node]);
            var drillPath = '';
            for (var pn = 0; pn < pathNodes.length; pn++) {
              drillPath += (drillPath ? '/' : '') + encodeURIComponent(pathNodes[pn].title);
            }
            // Drill down further if the leaf's children still have only a single audio-less folder
            var lastNode = bestLeaf.node;
            for (var dd = 0; dd < 5; dd++) {
              var dc2 = (lastNode.children || []).filter(function(n) { return n.type !== 'folder'; });
              var df2 = (lastNode.children || []).filter(function(n) { return n.type === 'folder'; });
              if (dc2.length > 0) break; // we have audio (or non-folder items)
              if (df2.length === 1 && folderHasAudio(df2[0])) {
                drillPath += '/' + encodeURIComponent(df2[0].title);
                lastNode = df2[0];
                continue;
              }
              break;
            }
            var smartState = history.state || {};
            smartState.workRoot = false;
            history.replaceState(smartState, '', '/work/' + id + '/' + drillPath);
            subpath = drillPath;
            // Fall through to continue rendering in the same call (avoids double API requests)
          }
        }
      }

      var currentNode = { type: 'folder', children: tree };
      if (subpath) {
        var rawParts = splitWorkPathParts(subpath);
        var resolution = resolveNodePath(tree, rawParts);
        currentNode = { type: 'folder', children: resolution.children };
        // Canonicalize the URL to the deepest folder that actually exists. This
        // prevents a stale/empty path segment from keeping the parent folder list
        // visible while every click appends another segment to the breadcrumb.
        var canonicalSubpath = rawParts.slice(0, resolution.resolved).join('/');
        if (canonicalSubpath !== subpath) {
          var canonicalState = history.state || {};
          canonicalState.workRoot = !canonicalSubpath;
          history.replaceState(canonicalState, '', '/work/' + id + (canonicalSubpath ? '/' + canonicalSubpath : ''));
          subpath = canonicalSubpath;
          if (resolution.resolved < rawParts.length) {
            toast('目录路径已失效，已返回最近的可用目录', 'error');
          }
        }
      }
      // Explicit subpaths are rendered as a standard folder browser: only the
      // selected folder's direct children. Do not silently drill into deeper
      // folders here, or the breadcrumb/URL no longer matches what is displayed.

      var safeId = Number(id) || 0;
      setPageTitle(work.title || '作品');
      var cover = API.getCoverUrl(safeId, 'main');
      var tagsHtml = (work.tags || []).map(function(t) { return '<span class="tag" data-search-type="tag" data-search-val="' + esc(t.name) + '" onclick="window.app.searchTag(this.dataset.searchType,this.dataset.searchVal)">' + esc(t.name) + '</span>'; }).join('');
      var vasHtml = (work.vas || []).map(function(v) { return '<span class="tag va" data-search-type="va" data-search-val="' + esc(v.name) + '" onclick="window.app.searchTag(this.dataset.searchType,this.dataset.searchVal)">' + esc(v.name) + '</span>'; }).join('');

      var heroStyle = 'style="--hero-cover:url(\'' + String(cover).replace(/'/g, '%27') + '\')"';
      var circleName = (work.circle || {}).name || '';
      var html = '<div class="work-detail fade-in">' +
        '<div class="work-detail-hero" ' + heroStyle + '>' +
        '<div class="work-detail-hero-bg"></div><div class="work-detail-hero-shade"></div>' +
        '<div class="work-detail-hero-inner">' +
        '<img class="work-detail-cover" src="' + esc(cover) + '" loading="eager">' +
        '<div class="work-detail-info">' +
        '<h1>' + esc(work.title) + '</h1>' +
'<div class="meta">' +
        '<a href="#" data-search-type="keyword" data-search-val="' + esc(circleName) + '" onclick="window.app.searchTag(this.dataset.searchType,this.dataset.searchVal);return false" style="color:#fff;text-decoration:none">' + esc(circleName) + '</a>' +
        ' &middot; ' + esc(String(work.id ? idNumberToCode(work.id) : '')) +
        ' &middot; ' + esc(work.release || '') +
        ' &middot; ' + (Number(work.dl_count) || 0).toLocaleString() + ' DL' +
        (work.rate_average_2dp != null ? ' &middot; ⭐' + parseFloat(work.rate_average_2dp).toFixed(1) : '') +
        (work.price != null ? ' &middot; ¥' + parseFloat(work.price).toLocaleString() : '') +
        (work.review_count != null ? ' &middot; ' + Number(work.review_count) + '评' : '') +
        '</div>' +
        (vasHtml ? '<div class="tags">' + vasHtml + '</div>' : '') +
        (tagsHtml ? '<div class="tags">' + tagsHtml + '</div>' : '') +
        '</div>' +
        '<div class="progress-bar" id="progressBar"><span class="progress-label">标记进度</span>' +
        '<span class="prog-capsule">' +
        '<span class="prog-btn" data-progress="marked" onclick="event.stopPropagation();window.app.setProgress(\'' + safeId + '\',\'marked\')">想听</span>' +
        '<span class="prog-btn" data-progress="listening" onclick="event.stopPropagation();window.app.setProgress(\'' + safeId + '\',\'listening\')">在听</span>' +
        '<span class="prog-btn" data-progress="listened" onclick="event.stopPropagation();window.app.setProgress(\'' + safeId + '\',\'listened\')">已听</span>' +
        '<span class="prog-btn" data-progress="postponed" onclick="event.stopPropagation();window.app.setProgress(\'' + safeId + '\',\'postponed\')">搁置</span>' +
        '<span class="prog-btn" data-progress="replay" onclick="event.stopPropagation();window.app.setProgress(\'' + safeId + '\',\'replay\')">重听</span>' +
        '</span></div>' +
        '<div class="work-action-row"><button class="btn-play-all" onclick="window.app.playAll()"><span class="material-symbols-rounded">play_arrow</span> 从头播放</button></div>' +
        '</div></div>' +
        '<div class="work-library-card">' +
        '<div class="path-browser">' +
        '<div class="path-nav" id="pathNav"></div>' +
        '<div class="folder-browser" id="folderBrowser"></div>' +
        '</div>' +
        '<div class="track-list" id="trackList"></div>' +
        '</div></div>';
      $('#content').innerHTML = html;
      applyWorkCoverColor(cover);

      var pathNavEl = document.getElementById('pathNav');
      renderPathNav(pathNavEl, id, subpath || '');
      var folderBrowserEl = document.getElementById('folderBrowser');
      renderFolderList(folderBrowserEl, id, currentNode, subpath || '');

      var list = document.getElementById('trackList');
      renderNodeList(list, currentNode.children || [], work, cover, id, subpath || '', tree);

      // Restore previously saved progress: 1) API response (backend LEFT JOIN t_review), 2) localStorage cache
      var savedProgress = work.progress || localStorage.getItem('kikoeru-progress-' + id) || '';
      if (savedProgress) {
        var pb = document.getElementById('progressBar');
        if (pb) {
          pb.querySelectorAll('.prog-btn').forEach(function(b) {
            if (b.getAttribute('data-progress') === savedProgress) b.classList.add('active');
          });
        }
      }
      // If a translation is already running in the background, show its progress
      // and ETA without requiring another click.
      setTimeout(function() {
        if (typeof self.checkTranslateStatus === 'function') self.checkTranslateStatus();
      }, 300);
    } catch (err) { $('#content').innerHTML = '<div class="error">加载失败: ' + esc(err.message) + '</div>'; }
  }

  function splitWorkPathParts(subpath) {
    return String(subpath || '').split('/').filter(function(p) { return p !== ''; });
  }

  // Exact match first. The trimmed fallback keeps older URLs working without
  // letting "wav" and "wav " resolve to the same sibling.
  function findChildFolder(nodes, name) {
    var trimmed = name.trim();
    var fallback = null;
    for (var i = 0; i < (nodes || []).length; i++) {
      var node = nodes[i];
      if (!node || node.type !== 'folder') continue;
      if (node.title === name) return node;
      if (!fallback && String(node.title).trim() === trimmed) fallback = node;
    }
    return fallback;
  }

  // Resolve as deep as possible and report how many URL segments were valid.
  function resolveNodePath(nodes, pathParts) {
    var children = (nodes || []).slice();
    var resolved = 0;
    for (var i = 0; i < pathParts.length; i++) {
      var found = findChildFolder(children, decodePathPart(pathParts[i]));
      if (!found) break;
      children = (found.children || []).slice();
      resolved++;
    }
    return { children: children, resolved: resolved };
  }

  function getAudioExt(title) {
    var m = title.match(/\.(wav|flac|mp3|aac|m4a|ogg|wma|opus)$/i);
    return m ? m[1].toLowerCase() : 'other';
  }

  function folderHasAudio(node) {
    if (!node.children || !node.children.length) return false;
    for (var i = 0; i < node.children.length; i++) {
      var c = node.children[i];
      if (c.type === 'audio') return true;
      if (c.type === 'folder' && folderHasAudio(c)) return true;
    }
    return false;
  }

  var KNOWN_AUDIO_FORMATS = ['wav','flac','mp3','aac','m4a','ogg','wma','opus'];
  function getFormatPrefs() {
    var fallback = ['wav','flac','mp3','aac','m4a','ogg'];
    try {
      var parsed = JSON.parse(localStorage.getItem('kikoeru-format-prefs') || 'null');
      if (!Array.isArray(parsed)) return fallback;
      var filtered = parsed.filter(function(x) { return KNOWN_AUDIO_FORMATS.indexOf(x) !== -1; });
      return filtered.length ? filtered : fallback;
    } catch(e) { return fallback; }
  }

  function decodePathPart(part) {
    try { return decodeURIComponent(part); } catch (e) { return part; }
  }

  function workRootLabel(workId) {
    var n = parseInt(workId, 10);
    if (!isNaN(n)) {
      try { return idNumberToCode(n); } catch (e) { /* fall through */ }
    }
    return '根目录';
  }

  function navigateWorkPath(workId, encodedPath, opts) {
    opts = opts || {};
    var cleanPath = splitWorkPathParts(encodedPath).join('/');
    var path = '/work/' + workId + (cleanPath ? '/' + cleanPath : '');
    // An empty path means the explicit work root, not the smart-path entry.
    navigate(path, { preserveScroll: true, workRoot: !!opts.root || !cleanPath });
  }

  // Current position breadcrumb: root + every ancestor + current folder.
  function renderPathNav(container, workId, subpath) {
    if (!container) return;
    container.innerHTML = '';
    var head = document.createElement('div');
    head.className = 'path-nav-head';
    var label = document.createElement('div');
    label.className = 'path-nav-label';
    label.textContent = '当前位置';
    head.appendChild(label);

    var translateBtn = document.createElement('button');
    translateBtn.type = 'button';
    translateBtn.className = 'path-translate';
    translateBtn.dataset.workId = String(workId);
    translateBtn.dataset.subpath = String(subpath || '');
    translateBtn.title = '使用 Faster-Whisper 翻译当前目录';
    translateBtn.innerHTML = '<span class="material-symbols-rounded">translate</span><span>翻译本目录</span>';
    translateBtn.addEventListener('click', function() {
      self.startTranslate(workId, subpath);
    });
    head.appendChild(translateBtn);
    container.appendChild(head);
    if (translateJobRunning && translateLastJob) translateSetButton(translateLastJob);

    var crumbs = document.createElement('div');
    crumbs.className = 'path-crumbs';
    var parts = (subpath || '').split('/').filter(Boolean);
    var rootLabel = workRootLabel(workId);

    var root = document.createElement(parts.length ? 'button' : 'span');
    root.className = 'path-crumb' + (parts.length ? '' : ' current');
    if (parts.length) {
      root.type = 'button';
      root.addEventListener('click', function() { navigateWorkPath(workId, '', { root: true }); });
    } else {
      root.setAttribute('aria-current', 'page');
    }
    var rootIcon = document.createElement('span');
    rootIcon.className = 'material-symbols-rounded path-crumb-icon';
    rootIcon.textContent = 'folder_open';
    root.appendChild(rootIcon);
    var rootText = document.createElement('span');
    rootText.textContent = rootLabel;
    root.appendChild(rootText);
    crumbs.appendChild(root);

    var built = '';
    parts.forEach(function(part, i) {
      // Capture the path for THIS crumb. Using the shared `built` variable in
      // the click handler would make every ancestor jump to the final crumb.
      var crumbPath = built + (built ? '/' : '') + part;
      built = crumbPath;
      var sep = document.createElement('span');
      sep.className = 'path-crumb-sep';
      sep.textContent = '›';
      crumbs.appendChild(sep);

      var isCurrent = i === parts.length - 1;
      var crumb = document.createElement(isCurrent ? 'span' : 'button');
      crumb.className = 'path-crumb' + (isCurrent ? ' current' : '');
      if (!isCurrent) {
        crumb.type = 'button';
        crumb.addEventListener('click', function() { navigateWorkPath(workId, crumbPath); });
      } else {
        crumb.setAttribute('aria-current', 'page');
      }
      crumb.textContent = decodePathPart(part);
      crumbs.appendChild(crumb);
    });

    // Parent-directory action belongs with the current location, not inside the
    // directory list. Keep it at the end of the breadcrumb bar.
    if (parts.length) {
      var up = document.createElement('button');
      up.type = 'button';
      up.className = 'path-up';
      up.title = '返回上一级';
      up.setAttribute('aria-label', '返回上一级');
      up.innerHTML = '<span class="material-symbols-rounded">arrow_upward</span><span>上一级</span>';
      up.addEventListener('click', function() {
        navigateWorkPath(workId, parts.slice(0, -1).join('/'));
      });
      crumbs.appendChild(up);
    }

    container.appendChild(crumbs);
  }

  // Standard folder browser: only the immediate child folders of the current path.
  function renderFolderList(container, workId, currentNode, subpath) {
    if (!container) return;
    container.innerHTML = '';
    var label = document.createElement('div');
    label.className = 'folder-browser-label';
    label.textContent = '目录';
    container.appendChild(label);

    var folders = (currentNode && currentNode.children ? currentNode.children : []).filter(function(n) {
      return n.type === 'folder';
    });
    var basePath = splitWorkPathParts(subpath).join('/');
    folders.forEach(function(folder) {
      var row = document.createElement('button');
      row.type = 'button';
      row.className = 'folder-row';
      row.innerHTML = '<span class="material-symbols-rounded folder-icon">folder</span>' +
        '<span class="folder-name"></span>' +
        '<span class="material-symbols-rounded folder-chevron">chevron_right</span>';
      row.querySelector('.folder-name').textContent = folder.title;
      row.addEventListener('click', function() {
        var childPath = (basePath ? basePath + '/' : '') + encodeURIComponent(folder.title);
        navigateWorkPath(workId, childPath);
      });
      container.appendChild(row);
    });

    if (!folders.length) {
      var empty = document.createElement('div');
      empty.className = 'folder-browser-empty';
      empty.textContent = '当前目录没有子文件夹';
      container.appendChild(empty);
    }
  }

  // ==================== 字幕翻译 ====================
  var translatePollTimer = 0;
  var translatePollToken = 0;
  var translateJobRunning = false;
  var translateClientId = (function() {
    try {
      var key = 'kikoeru-translate-client';
      var id = sessionStorage.getItem(key);
      if (!id) {
        id = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : ('c' + Date.now().toString(36) + Math.random().toString(36).slice(2));
        sessionStorage.setItem(key, id);
      }
      return id;
    } catch (e) {
      return 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2);
    }
  })();
  var translateLastJob = null;
  var translatePanelMinimized = false;
  var translateDoneTimer = 0;
  var translateDock = localStorage.getItem('kikoeru-translate-dock') === 'top' ? 'top' : 'bottom';
  var translateDragState = null;
  var translateBubbleDragState = null;
  var translateBubblePos = null;
  try {
    var savedBubblePos = JSON.parse(localStorage.getItem('kikoeru-translate-bubble') || 'null');
    if (savedBubblePos && isFinite(savedBubblePos.left) && isFinite(savedBubblePos.top)) {
      translateBubblePos = { left: Number(savedBubblePos.left), top: Number(savedBubblePos.top) };
    }
  } catch (e) { translateBubblePos = null; }

  function translateEndpoint() {
    return API.resolveUrl('/api/helper');
  }

  function translateUnwrapJob(data) {
    if (!data || typeof data !== 'object') return null;
    if (data.job && typeof data.job === 'object' && data.job.state) return data.job;
    if (data.state) return data;
    return null;
  }

  function translateEls() {
    return {
      panel: document.getElementById('translatePanel'),
      message: document.getElementById('translateMessage'),
      fill: document.getElementById('translateFill'),
      percent: document.getElementById('translatePercent'),
      eta: document.getElementById('translateEta'),
      minimize: document.getElementById('translateMinimize'),
      bubble: document.getElementById('translateBubble'),
      bubblePercent: document.getElementById('translateBubblePercent'),
      ring: document.getElementById('translateRingFill'),
      head: document.getElementById('translateHead'),
    };
  }

  function translateFmtEta(seconds) {
    seconds = Math.max(0, Math.round(seconds || 0));
    var h = Math.floor(seconds / 3600);
    var m = Math.floor((seconds % 3600) / 60);
    var s = seconds % 60;
    return h > 0 ? h + ':' + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0')
      : m + ':' + String(s).padStart(2, '0');
  }

  function translatePct(job) {
    return job && job.state === 'done' ? 100 : Math.max(0, Math.min(99, Number(job && job.percent) || 0));
  }

  function translateUpdateBubble(job) {
    var els = translateEls();
    if (!els.bubble || !els.ring) return;
    var isQueued = job && job.state === 'queued';
    var pct = isQueued ? 0 : translatePct(job);
    var circumference = 2 * Math.PI * 20;
    els.ring.style.strokeDashoffset = (circumference * (1 - pct / 100)).toFixed(2);
    if (els.bubblePercent) els.bubblePercent.textContent = isQueued ? '排队' : (pct + '%');
  }

  function translateShowBubble(job) {
    var els = translateEls();
    if (!els.bubble) return;
    translateApplyBubblePosition();
    translateUpdateBubble(job);
    els.bubble.classList.remove('hidden');
  }

  function translateHideBubble() {
    var els = translateEls();
    if (els.bubble) els.bubble.classList.add('hidden');
  }

  function translateSafeInsets() {
    var rootStyle = getComputedStyle(document.documentElement);
    return {
      top: parseFloat(rootStyle.getPropertyValue('--safe-top')) || 0,
      bottom: parseFloat(rootStyle.getPropertyValue('--safe-bottom')) || 0,
    };
  }

  function translateClampBubble(left, top) {
    var els = translateEls();
    var w = (els.bubble && els.bubble.offsetWidth) || 58;
    var h = (els.bubble && els.bubble.offsetHeight) || 58;
    var safe = translateSafeInsets();
    return {
      left: Math.max(8, Math.min(left, window.innerWidth - w - 8)),
      top: Math.max(safe.top + 8, Math.min(top, window.innerHeight - h - safe.bottom - 8)),
    };
  }

  function translateApplyBubblePosition() {
    var els = translateEls();
    if (!els.bubble) return;
    if (translateBubblePos) {
      var pos = translateClampBubble(translateBubblePos.left, translateBubblePos.top);
      els.bubble.classList.remove('bubble-top', 'bubble-bottom');
      els.bubble.style.left = pos.left + 'px';
      els.bubble.style.top = pos.top + 'px';
      els.bubble.style.right = 'auto';
      els.bubble.style.bottom = 'auto';
    } else {
      els.bubble.style.left = '';
      els.bubble.style.top = '';
      els.bubble.style.right = '';
      els.bubble.style.bottom = '';
      els.bubble.classList.toggle('bubble-top', translateDock === 'top');
      els.bubble.classList.toggle('bubble-bottom', translateDock === 'bottom');
    }
  }

  function translateApplyDock(dock, flipFromTop) {
    translateDock = dock === 'top' ? 'top' : 'bottom';
    var els = translateEls();
    if (els.panel) {
      els.panel.classList.toggle('dock-top', translateDock === 'top');
      els.panel.classList.toggle('dock-bottom', translateDock === 'bottom');
      if (typeof flipFromTop === 'number' && !els.panel.classList.contains('hidden')) {
        var nextRect = els.panel.getBoundingClientRect();
        var deltaY = flipFromTop - nextRect.top;
        if (Math.abs(deltaY) > 1) {
          els.panel.style.transition = 'none';
          els.panel.style.transform = 'translate3d(0,' + deltaY.toFixed(1) + 'px,0)';
          void els.panel.offsetHeight;
          els.panel.style.transition = '';
          els.panel.style.transform = '';
        }
      }
    }
    translateApplyBubblePosition();
    localStorage.setItem('kikoeru-translate-dock', translateDock);
  }

  function translateHideAll() {
    if (translateDoneTimer) { clearTimeout(translateDoneTimer); translateDoneTimer = 0; }
    translateStopPolling();
    translateJobRunning = false;
    translatePanelMinimized = false;
    translateLastJob = null;
    var els = translateEls();
    if (els.panel) {
      els.panel.classList.add('hidden');
      els.panel.classList.remove('dragging', 'is-error');
      els.panel.style.left = '';
      els.panel.style.right = '';
      els.panel.style.width = '';
      els.panel.style.top = '';
      els.panel.style.bottom = '';
      els.panel.style.transform = '';
      els.panel.style.transition = '';
    }
    translateHideBubble();
    translateApplyDock(translateDock);
    translateSetButton(null);
  }

  function translateScheduleHide(ms) {
    if (translateDoneTimer) clearTimeout(translateDoneTimer);
    translateDoneTimer = setTimeout(translateHideAll, ms);
  }

  function translatePanelDragMove(e) {
    var state = translateDragState;
    if (!state || e.pointerId !== state.id) return;
    var panel = translateEls().panel;
    if (!panel) return;
    var top = state.startTop + (e.clientY - state.startY);
    var maxTop = window.innerHeight - state.height - state.safeBottom - 8;
    top = Math.max(state.safeTop + 8, Math.min(top, maxTop));
    panel.style.top = top + 'px';
    e.preventDefault();
  }

  function translatePanelDragEnd(e) {
    var state = translateDragState;
    if (!state || e.pointerId !== state.id) return;
    var panel = translateEls().panel;
    var rect = panel ? panel.getBoundingClientRect() : null;
    translateDragState = null;
    document.removeEventListener('pointermove', translatePanelDragMove);
    document.removeEventListener('pointerup', translatePanelDragEnd);
    document.removeEventListener('pointercancel', translatePanelDragEnd);
    if (panel) {
      panel.classList.remove('dragging');
      panel.style.left = '';
      panel.style.right = '';
      panel.style.width = '';
      panel.style.top = '';
      panel.style.bottom = '';
    }
    var targetDock = rect && rect.top + rect.height / 2 < window.innerHeight / 2 ? 'top' : 'bottom';
    translateApplyDock(targetDock, rect ? rect.top : undefined);
  }

  function translateBindDrag() {
    var panelEl = translateEls().panel;
    if (!panelEl || panelEl.dataset.dragBound) return;
    panelEl.dataset.dragBound = '1';
    panelEl.addEventListener('pointerdown', function(e) {
      if (e.button !== 0 || e.target.closest('button')) return;
      var panel = translateEls().panel;
      if (!panel || panel.classList.contains('hidden')) return;
      var rect = panel.getBoundingClientRect();
      var safe = translateSafeInsets();
      translateDragState = {
        id: e.pointerId,
        startY: e.clientY,
        startTop: rect.top,
        height: rect.height,
        safeTop: safe.top,
        safeBottom: safe.bottom,
      };
      panel.classList.add('dragging');
      panel.classList.remove('dock-top', 'dock-bottom');
      panel.style.left = rect.left + 'px';
      panel.style.right = 'auto';
      panel.style.width = rect.width + 'px';
      panel.style.top = rect.top + 'px';
      panel.style.bottom = 'auto';
      document.addEventListener('pointermove', translatePanelDragMove, { passive: false });
      document.addEventListener('pointerup', translatePanelDragEnd);
      document.addEventListener('pointercancel', translatePanelDragEnd);
      e.preventDefault();
    });
  }

  function translateBubbleDragMove(e) {
    var state = translateBubbleDragState;
    if (!state || e.pointerId !== state.id) return;
    var dx = e.clientX - state.startX;
    var dy = e.clientY - state.startY;
    if (Math.abs(dx) + Math.abs(dy) > 3) state.moved = true;
    var pos = translateClampBubble(state.left + dx, state.top + dy);
    var bubble = translateEls().bubble;
    if (bubble) {
      bubble.style.left = pos.left + 'px';
      bubble.style.top = pos.top + 'px';
    }
    e.preventDefault();
  }

  function translateBubbleDragEnd(e) {
    var state = translateBubbleDragState;
    if (!state || e.pointerId !== state.id) return;
    translateBubbleDragState = null;
    document.removeEventListener('pointermove', translateBubbleDragMove);
    document.removeEventListener('pointerup', translateBubbleDragEnd);
    document.removeEventListener('pointercancel', translateBubbleDragEnd);
    var bubble = translateEls().bubble;
    if (bubble) {
      bubble.classList.remove('dragging');
      if (state.moved) {
        translateBubblePos = {
          left: parseFloat(bubble.style.left) || state.left,
          top: parseFloat(bubble.style.top) || state.top,
        };
        localStorage.setItem('kikoeru-translate-bubble', JSON.stringify(translateBubblePos));
        translateApplyBubblePosition();
      } else {
        self.restoreTranslatePanel();
      }
    }
  }

  function translateBindBubbleDrag() {
    var bubble = translateEls().bubble;
    if (!bubble || bubble.dataset.dragBound) return;
    bubble.dataset.dragBound = '1';
    bubble.addEventListener('pointerdown', function(e) {
      if (e.button !== 0 || bubble.classList.contains('hidden')) return;
      var rect = bubble.getBoundingClientRect();
      translateBubbleDragState = {
        id: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        left: rect.left,
        top: rect.top,
        moved: false,
      };
      bubble.classList.add('dragging');
      bubble.classList.remove('bubble-top', 'bubble-bottom');
      bubble.style.left = rect.left + 'px';
      bubble.style.top = rect.top + 'px';
      bubble.style.right = 'auto';
      bubble.style.bottom = 'auto';
      document.addEventListener('pointermove', translateBubbleDragMove, { passive: false });
      document.addEventListener('pointerup', translateBubbleDragEnd);
      document.addEventListener('pointercancel', translateBubbleDragEnd);
      e.preventDefault();
    });
    bubble.addEventListener('keydown', function(e) {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        self.restoreTranslatePanel();
      }
    });
  }

  function translateUpdatePanel(job) {
    var els = translateEls();
    if (!els.panel) return;
    if (!job || job.state === 'idle' || job.state === 'cancelled') {
      translateHideAll();
      return;
    }
    if (translateDoneTimer) { clearTimeout(translateDoneTimer); translateDoneTimer = 0; }
    var prevJob = translateLastJob;
    if (prevJob && prevJob.id && job.id && prevJob.id !== job.id &&
        (prevJob.state === 'running' || prevJob.state === 'starting') &&
        (job.state === 'running' || job.state === 'starting')) {
      toast('上一个目录字幕翻译完成，已开始翻译下一个');
      setTimeout(function() { translateRefreshWork(prevJob); }, 800);
    }
    translateLastJob = job;
    var isError = job.state === 'error';
    var isQueued = job.state === 'queued';
    var isRunning = job.state === 'starting' || job.state === 'running';
    var wasMinimized = translatePanelMinimized;
    var percent = translatePct(job);
    var message = job.message || '';
    if (isRunning && job.currentFile) message += ' · ' + job.currentFile;
    if (isError && job.error) message = job.error;
    els.fill.style.width = (isQueued ? 0 : percent) + '%';
    els.percent.textContent = isQueued ? '排队中' : (job.state === 'starting' && percent === 0 ? '准备中' : percent + '%');
    els.message.textContent = message;
    var qLen = Number(job.queueLength) || 0;
    if (isQueued) {
      els.eta.textContent = job.queuePosition ? '前面还有 ' + job.queuePosition + ' 个任务' : '等待开始';
    } else if (isRunning) {
      var etaText = job.etaSeconds != null && job.etaSeconds > 0
        ? '预计剩余 ' + translateFmtEta(job.etaSeconds)
        : '预计剩余计算中…';
      if (qLen > 0) etaText += ' · 排队 +' + qLen;
      els.eta.textContent = etaText;
    } else if (job.state === 'done') {
      els.eta.textContent = qLen > 0 ? ('队列中还有 ' + qLen + ' 个任务') : '已完成';
    } else {
      els.eta.textContent = '';
    }
    els.panel.classList.toggle('is-error', isError);

    if (isQueued) {
      translateJobRunning = true;
      if (wasMinimized) {
        els.panel.classList.add('hidden');
        translateShowBubble(job);
      } else {
        translateHideBubble();
        els.panel.classList.remove('hidden', 'is-error');
      }
      translateSetButton(job);
      return;
    }

    if (job.state === 'done' && qLen > 0) {
      translateJobRunning = true;
      if (wasMinimized) {
        els.panel.classList.add('hidden');
        translateShowBubble(job);
      } else {
        translateHideBubble();
        els.panel.classList.remove('hidden');
      }
      translateSetButton(job);
      return;
    }

    if (job.state === 'done') {
      translateJobRunning = false;
      translatePanelMinimized = false;
      translateSetButton(job);
      translateUpdateBubble(job);
      if (wasMinimized) {
        els.panel.classList.add('hidden');
        translateShowBubble(job);
        translateScheduleHide(900);
      } else {
        translateHideBubble();
        els.panel.classList.remove('hidden');
        translateScheduleHide(1800);
      }
      return;
    }

    if (isError) {
      translateJobRunning = false;
      translatePanelMinimized = false;
      translateHideBubble();
      els.panel.classList.remove('hidden');
      translateSetButton(null);
      return;
    }

    translateJobRunning = true;
    if (wasMinimized) {
      els.panel.classList.add('hidden');
      translateShowBubble(job);
    } else {
      translateHideBubble();
      els.panel.classList.remove('hidden');
    }
    translateSetButton(job);
  }

  function translateSetButton(job) {
    var btn = document.querySelector('.path-translate');
    if (!btn) return;
    var label = btn.querySelector('span:last-child');
    var active = !!(job && (job.state === 'starting' || job.state === 'running' || job.state === 'queued'));
    btn.disabled = false;
    if (!active) {
      btn.classList.remove('running');
      if (label) label.textContent = '翻译本目录';
      btn.title = '使用 Faster-Whisper 翻译当前目录';
      return;
    }
    var curWorkId = Number(btn.dataset.workId) || 0;
    var jobWorkId = Number(job.workId) || 0;
    var isCurrentWorkRunning = curWorkId > 0 && curWorkId === jobWorkId && (job.state === 'starting' || job.state === 'running');
    var queuedEntry = null;
    if (curWorkId > 0 && Array.isArray(job.queueItems)) {
      for (var qi = 0; qi < job.queueItems.length; qi++) {
        if (Number(job.queueItems[qi].workId) === curWorkId) { queuedEntry = job.queueItems[qi]; break; }
      }
    }
    if (!queuedEntry && curWorkId > 0 && curWorkId === jobWorkId && job.state === 'queued') {
      queuedEntry = { queuePosition: job.queuePosition || 1 };
    }

    if (isCurrentWorkRunning) {
      btn.classList.add('running');
      var pct = Math.max(0, Math.min(99, Number(job.percent) || 0));
      if (label) label.textContent = (job.state === 'starting' && pct === 0) ? '准备翻译…' : ('翻译中 ' + pct + '%');
      btn.title = '当前作品正在翻译中，点击查看进度';
    } else if (queuedEntry) {
      btn.classList.add('running');
      var pos = Number(queuedEntry.queuePosition) || 0;
      if (label) label.textContent = pos ? ('排队中 #' + pos) : '排队中';
      btn.title = '该作品已在翻译队列中';
    } else {
      btn.classList.remove('running');
      if (label) label.textContent = '加入翻译队列';
      btn.title = '已有其他作品正在翻译，点击将本目录加入队列';
    }
  }

  function translateSetError(message) {
    var els = translateEls();
    if (!els.panel) return;
    if (translateDoneTimer) { clearTimeout(translateDoneTimer); translateDoneTimer = 0; }
    translateJobRunning = false;
    translatePanelMinimized = false;
    translateHideBubble();
    els.panel.classList.remove('hidden');
    els.panel.classList.add('is-error');
    els.message.textContent = message;
    els.fill.style.width = '0%';
    els.percent.textContent = '—';
    els.eta.textContent = '点击右上角收起';
    translateSetButton(null);
  }

  function translateStopPolling() {
    translatePollToken++;
    if (translatePollTimer) { clearTimeout(translatePollTimer); translatePollTimer = 0; }
  }

  function translateRefreshWork(job) {
    if (!job || !job.workId) return;
    var m = location.pathname.match(/^\/work\/(\d+)/);
    if (!m || Number(m[1]) !== Number(job.workId)) return;
    self.render(location.pathname, { preserveScroll: true });
  }

  function translatePoll() {
    translateStopPolling();
    var myToken = translatePollToken;
    var failures = 0;
    function tick() {
      if (myToken !== translatePollToken) return;
      helperFetchWithRetry(function() {
        return translateEndpoint() + '/api/translate/status';
      }, {
        headers: helperAuthHeaders(),
        cache: 'no-store',
      }, 12000).then(function(res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      }).then(function(data) {
        if (myToken !== translatePollToken) return;
        failures = 0;
        var job = translateUnwrapJob(data) || { state: 'idle' };
        translateUpdatePanel(job);
        if (job.state === 'starting' || job.state === 'running' || job.state === 'queued' || (Number(job.queueLength) || 0) > 0) {
          translatePollTimer = setTimeout(tick, 1000);
        } else {
          if (job.state === 'done') {
            toast('字幕翻译完成');
            setTimeout(function() { translateRefreshWork(job); }, 800);
          } else if (job.state === 'error') {
            toast('字幕翻译失败: ' + (job.error || job.message || '未知错误'), 'error');
          }
        }
      }).catch(function() {
        if (myToken !== translatePollToken) return;
        failures++;
        if (failures >= 6) {
          translateSetError('暂时无法连接翻译服务，恢复网络后将自动重连。');
          // Keep gentle background retry instead of abandoning an active GPU job forever
          translatePollTimer = setTimeout(tick, 5000);
        } else {
          translatePollTimer = setTimeout(tick, Math.min(4000, 1200 * failures));
        }
      });
    }
    tick();
  }

  // Show a translation already running in the background when the app boots,
  // a detail page is opened, or the tab returns from background.
  self.checkTranslateStatus = function() {
    if (!API.getToken()) return;
    if (translateJobRunning && translatePollTimer) return;
    helperFetchWithRetry(function() {
      return translateEndpoint() + '/api/translate/status?clientId=' + encodeURIComponent(translateClientId);
    }, {
      headers: helperAuthHeaders(),
      cache: 'no-store',
    }, 10000).then(function(res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }).then(function(data) {
      var job = translateUnwrapJob(data);
      if (job && (job.state === 'starting' || job.state === 'running' || job.state === 'queued' || (Number(job.queueLength) || 0) > 0)) {
        translateUpdatePanel(job);
        translateJobRunning = true;
        translatePoll();
      } else if (translateJobRunning) {
        translateHideAll();
      }
    }).catch(function() { /* helper offline is reported when the button is used */ });
  };

  self.minimizeTranslatePanel = function() {
    if (translateJobRunning) {
      translatePanelMinimized = true;
      var els = translateEls();
      if (els.panel) els.panel.classList.add('hidden');
      if (translateLastJob) {
        translateShowBubble(translateLastJob);
        translateSetButton(translateLastJob);
      }
      return;
    }
    translateHideAll();
  };
  // Backwards-compatible alias for older markup/scripts.
  self.closeTranslatePanel = self.minimizeTranslatePanel;

  self.restoreTranslatePanel = function() {
    translatePanelMinimized = false;
    if (translateLastJob) translateUpdatePanel(translateLastJob);
    else self.checkTranslateStatus();
  };

  function translateInitUI() {
    translateApplyDock(translateDock);
    translateBindDrag();
    translateBindBubbleDrag();
    window.addEventListener('resize', function() {
      translateApplyBubblePosition();
    });
    if (window.NetSwitch && window.NetSwitch.onBaseChange) {
      window.NetSwitch.onBaseChange(function() {
        if (translateJobRunning) translatePoll();
      });
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', translateInitUI);
  else translateInitUI();

  self.startTranslate = async function(workId, subpath) {
    var wasRunning = translateJobRunning;
    var btn = document.querySelector('.path-translate');
    if (btn) btn.disabled = true;
    if (!wasRunning) {
      translateJobRunning = true;
      translatePanelMinimized = false;
      translateUpdatePanel({ state: 'starting', workId: Number(workId), message: '正在检查目录字幕…', percent: 0 });
    }
    try {
      var folders = String(subpath || '').split('/').filter(Boolean).map(decodePathPart);
      var res = await helperFetchWithRetry(function() {
        return translateEndpoint() + '/api/translate';
      }, {
        method: 'POST',
        headers: helperAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ workId: Number(workId), folders: folders }),
      }, 20000);
      var data = await res.json().catch(function() { return {}; });
      if (!res.ok) {
        if (btn) btn.disabled = false;
        if (res.status === 409 && data.code === 'BUSY') {
          var busyJob = translateUnwrapJob(data);
          if (busyJob) {
            translatePanelMinimized = false;
            translateUpdatePanel(busyJob);
            translatePoll();
          } else if (!wasRunning) {
            translateHideAll();
          }
          toast(data.error || '后台已有翻译进程正在运行，请等待完成', 'error');
          return;
        }
        if (res.status === 409 && data.code === 'HAS_SUBTITLE') {
          var names = (data.files || []).slice(0, 5).join('、');
          var suffix = (data.total || 0) > 5 ? ' 等' : '';
          var msg = '该目录已有字幕文件，无需翻译' + (names ? '：' + names + suffix : '');
          if (!wasRunning) translateHideAll();
          toast(msg);
          return;
        }
        if (res.status === 409 && data.code === 'ALREADY_QUEUED') {
          var existingJob = translateUnwrapJob(data);
          translatePanelMinimized = false;
          if (existingJob) {
            translateUpdatePanel(existingJob);
            translatePoll();
          } else if (!wasRunning) {
            translateJobRunning = false;
            self.checkTranslateStatus();
          } else if (translateLastJob) {
            translateUpdatePanel(translateLastJob);
          }
          toast('这个目录已经在翻译队列中');
          return;
        }
        if (res.status === 429 && data.code === 'QUEUE_FULL') {
          if (!wasRunning) translateHideAll();
          toast(data.error || '翻译队列已满，请等待前面的任务完成', 'error');
          return;
        }
        if (data.code === 'NO_AUDIO') {
          var noAudio = '该目录没有可翻译的音频文件';
          if (!wasRunning) translateHideAll();
          toast(noAudio, 'error');
          return;
        }
        var serverErr = new Error(data.error || ('HTTP ' + res.status));
        serverErr.serverMessage = data.error || '';
        throw serverErr;
      }
      var job = translateUnwrapJob(data) || { state: 'starting', workId: Number(workId), message: '翻译已启动' };
      if (btn) btn.disabled = false;
      if (job.state === 'queued') {
        var pos = Number(job.queuePosition) || Number(job.queueLength) || 0;
        toast(pos ? '已加入翻译队列（第 ' + pos + ' 位）' : '已加入翻译队列');
        if (!wasRunning) {
          translateJobRunning = true;
          translatePanelMinimized = false;
          translateUpdatePanel(job);
          translatePoll();
        } else {
          // Immediately refresh the active job status so the panel shows the updated queue count
          translatePoll();
        }
        return;
      }
      translatePanelMinimized = false;
      translateUpdatePanel(job);
      translatePoll();
    } catch (err) {
      if (btn) btn.disabled = false;
      if (err && err.serverMessage) {
        if (!wasRunning) translateHideAll();
        toast(err.serverMessage, 'error');
        return;
      }
      var msg2 = '无法连接翻译服务，请确认 translate-helper 正在运行。';
      if (err && err.message && err.message.indexOf('HTTP ') !== 0) {
        msg2 += '（' + err.message + '）';
      }
      if (!wasRunning) translateSetError(msg2);
      toast('翻译服务连接失败', 'error');
    }
  };

  var SUBTITLE_EXT_PRIORITY = { vtt: 4, srt: 3, lrc: 2, ass: 1, ssa: 1 };
  var AUDIO_EXT_SUFFIX_RE = /\.(wav|flac|mp3|aac|m4a|ogg|wma|opus)$/i;
  var SUB_EXT_SUFFIX_RE = /^(.+)\.(vtt|srt|lrc|ass|ssa)$/i;
  var SUB_FOLDER_HINT_RE = /sub|lyric|字幕|lrc|srt|vtt|caption|中字|汉化|中文|\bzh\b|\bcn\b/i;
  var BONUS_FOLDER_HINT_RE = /闹钟|目覚まし|alarm|おまけ|特典|bonus|extra|ng集?|フリートーク|カウントダウン|体験|サンプル|trial|demo/i;
  var SE_NEG_RE = /secut|se\s*なし|se\s*無し|se\s*無|se\s*无|无\s*se|無\s*se|non[\s_-]*se|効果音なし|効果音無し|効果音無|效果音消除|效果音剪辑|seカット/i;
  var SE_POS_RE = /se\s*あり|se\s*有|有\s*se|with\s*se|効果音あり|効果音有|有效果音/i;

  function normalizeMediaName(str) {
    var s = String(str || '');
    if (s.normalize) s = s.normalize('NFKC');
    return s.toLowerCase()
      .replace(/[\s\u3000_\-‐‑–—·・.。,，、!！?？:：;；'"“”‘’()（）\[\]【】{}「」『』《》〈〉~～…♪♡♥★☆]+/g, '')
      .trim();
  }

  function stripSeVariantTokens(str) {
    var s = String(str || '');
    if (s.normalize) s = s.normalize('NFKC');
    return s.toLowerCase()
      .replace(/[(\[（【_\s-]*(?:se\s*cut|se\s*なし|se\s*無し|se\s*無|se\s*无|无\s*se|無\s*se|non[\s_-]*se|se\s*あり|se\s*有|有\s*se|with\s*se|効果音なし|効果音あり|效果音消除|效果音剪辑|有效果音|无效果音)[)\]）】_\s-]*/gi, '')
      .trim();
  }

  function detectSeVariant(text) {
    var s = String(text || '');
    if (s.normalize) s = s.normalize('NFKC');
    if (SE_NEG_RE.test(s)) return 'no-se';
    if (SE_POS_RE.test(s)) return 'se';
    return '';
  }

  function extractLeadingTrackNumber(title) {
    var s = String(title || '');
    if (s.normalize) s = s.normalize('NFKC');
    s = s.trim();
    var m = /^(?:track|tr|トラック|#|no\.?|disc\s*\d+[\s_-]*track|chapter|ch|ep)?[\s._-]*0*(\d{1,3})(?=[\s._\-:：()（）\[\]【】]|$|[^\d])/i.exec(s);
    if (!m) return null;
    // Ignore sub-numbered tracks like "1-2H" to avoid colliding with track 1
    var after = s.slice(m[0].length);
    if (/^[-_.]\d/.test(after)) return null;
    return parseInt(m[1], 10);
  }

  function digitsDifferOnly(a, b) {
    if (!a || !b) return false;
    var da = a.replace(/\d/g, '');
    var db = b.replace(/\d/g, '');
    return /\d/.test(a) && /\d/.test(b) && da === db && a !== b;
  }

  function buildWorkSubtitleResolver(tree) {
    var subs = [];
    var audios = [];

    function walk(nodes, dirParts) {
      (nodes || []).forEach(function(item) {
        if (!item) return;
        if (item.type === 'folder') {
          walk(item.children || [], dirParts.concat([String(item.title || '')]));
          return;
        }
        var title = String(item.title || '');
        var folderKey = dirParts.join('/');
        var dirLower = folderKey.toLowerCase();
        if (item.type === 'audio') {
          var baseRaw = title.replace(AUDIO_EXT_SUFFIX_RE, '');
          var ext = getAudioExt(title);
          audios.push({
            hash: item.hash,
            title: title,
            ext: ext,
            folderKey: folderKey,
            dirLower: dirLower,
            isBonusDir: BONUS_FOLDER_HINT_RE.test(dirLower),
            baseLower: baseRaw.toLowerCase(),
            norm: normalizeMediaName(baseRaw),
            normNoVariant: normalizeMediaName(stripSeVariantTokens(baseRaw)),
            seVariant: detectSeVariant(baseRaw + ' ' + folderKey),
            trackNum: extractLeadingTrackNumber(baseRaw),
          });
          return;
        }
        var m = SUB_EXT_SUFFIX_RE.exec(title);
        if (!m) return;
        var stem = m[1].toLowerCase();
        var subExt = m[2].toLowerCase();
        var audioExtMatch = AUDIO_EXT_SUFFIX_RE.exec(stem);
        var audioExtHint = audioExtMatch ? audioExtMatch[1].toLowerCase() : '';
        var stemNoAudioExt = audioExtHint ? stem.slice(0, -audioExtHint.length - 1) : stem;
        subs.push({
          hash: item.hash,
          title: title,
          ext: subExt,
          extPriority: SUBTITLE_EXT_PRIORITY[subExt] || 1,
          folderKey: folderKey,
          dirLower: dirLower,
          isSubFolder: SUB_FOLDER_HINT_RE.test(dirLower),
          stem: stem,
          stemNoAudioExt: stemNoAudioExt,
          audioExtHint: audioExtHint,
          norm: normalizeMediaName(stemNoAudioExt),
          normNoVariant: normalizeMediaName(stripSeVariantTokens(stemNoAudioExt)),
          seVariant: detectSeVariant(stemNoAudioExt + ' ' + folderKey),
          trackNum: extractLeadingTrackNumber(stemNoAudioExt),
        });
      });
    }
    walk(tree, []);

    function scoreNameMatch(audio, sub) {
      var tier = 0;
      if (sub.stem === audio.baseLower + '.' + audio.ext) tier = 1000;
      else if (sub.stemNoAudioExt === audio.baseLower) tier = 950;
      else if (audio.norm && sub.norm === audio.norm) tier = 850;
      else if (audio.normNoVariant && sub.normNoVariant && sub.normNoVariant === audio.normNoVariant) tier = 750;
      else if (audio.normNoVariant && sub.normNoVariant &&
               audio.normNoVariant.length >= 4 && sub.normNoVariant.length >= 4 &&
               !digitsDifferOnly(audio.normNoVariant, sub.normNoVariant) &&
               (audio.normNoVariant.indexOf(sub.normNoVariant) !== -1 || sub.normNoVariant.indexOf(audio.normNoVariant) !== -1)) {
        if (audio.trackNum != null && sub.trackNum != null && audio.trackNum !== sub.trackNum) return -1;
        tier = 600;
      } else {
        return -1;
      }

      var score = tier;
      if (sub.folderKey === audio.folderKey) score += 220;
      else if (sub.isSubFolder) score += 140;
      else score += 60;

      if (audio.seVariant && sub.seVariant) {
        if (audio.seVariant === sub.seVariant) score += 90;
        else score -= 45;
      } else if (!audio.seVariant && !sub.seVariant) {
        score += 30;
      }
      if (sub.audioExtHint && sub.audioExtHint === audio.ext) score += 20;
      score += sub.extPriority * 5;
      return score;
    }

    var nameMatchedByHash = Object.create(null);
    var claimedSubStems = new Set();

    audios.forEach(function(audio) {
      var scored = [];
      for (var i = 0; i < subs.length; i++) {
        var sc = scoreNameMatch(audio, subs[i]);
        if (sc > 0) scored.push({ sub: subs[i], score: sc });
      }
      if (scored.length) {
        scored.sort(function(a, b) { return b.score - a.score; });
        var bestTierFloor = scored[0].score - 180;
        var hashes = [];
        for (var j = 0; j < scored.length && hashes.length < 4; j++) {
          if (scored[j].score < bestTierFloor && hashes.length > 0) break;
          if (hashes.indexOf(scored[j].sub.hash) === -1) hashes.push(scored[j].sub.hash);
        }
        nameMatchedByHash[String(audio.hash)] = hashes;
        claimedSubStems.add(scored[0].sub.stemNoAudioExt);
      }
    });

    // Safe track-number fallback for translated-title subtitle packs (e.g. Japanese audio + Chinese subs in Subtitles/zh/)
    var unclaimedSubs = subs.filter(function(s) {
      return !claimedSubStems.has(s.stemNoAudioExt) && s.trackNum != null;
    });
    var hasNonBonusUnmatched = audios.some(function(a) {
      return !nameMatchedByHash[String(a.hash)] && !a.isBonusDir && a.trackNum != null;
    });

    if (unclaimedSubs.length) {
      audios.forEach(function(audio) {
        if (nameMatchedByHash[String(audio.hash)] || audio.trackNum == null) return;
        if (audio.isBonusDir && hasNonBonusUnmatched) return;
        var cands = unclaimedSubs.filter(function(s) {
          return s.trackNum === audio.trackNum && (s.folderKey === audio.folderKey || s.isSubFolder);
        });
        if (!cands.length) return;
        cands.sort(function(a, b) {
          var sa = (a.folderKey === audio.folderKey ? 200 : 100) +
            (audio.seVariant && a.seVariant === audio.seVariant ? 80 : (!a.seVariant ? 20 : 0)) +
            a.extPriority * 5;
          var sb = (b.folderKey === audio.folderKey ? 200 : 100) +
            (audio.seVariant && b.seVariant === audio.seVariant ? 80 : (!b.seVariant ? 20 : 0)) +
            b.extPriority * 5;
          return sb - sa;
        });
        // Avoid ambiguous track numbers when multiple distinct stems share the same track number in one pool
        var topSub = cands[0];
        var distinctStems = new Set(cands.filter(function(c) { return c.seVariant === topSub.seVariant; }).map(function(c) { return c.normNoVariant || c.stemNoAudioExt; }));
        if (distinctStems.size > 1) return;
        var hashes = [];
        for (var k = 0; k < cands.length && hashes.length < 4; k++) {
          if (hashes.indexOf(cands[k].hash) === -1) hashes.push(cands[k].hash);
        }
        nameMatchedByHash[String(audio.hash)] = hashes;
      });
    }

    return {
      resolveHashes: function(track) {
        if (!track || track.hash == null) return [];
        return nameMatchedByHash[String(track.hash)] || [];
      },
      resolvePrimary: function(track) {
        var list = this.resolveHashes(track);
        return list.length ? list[0] : null;
      },
    };
  }

  function renderNodeList(list, nodes, work, cover, workId, baseSubpath, fullTree) {
    var formatOrder = getFormatPrefs();
    var subResolver = buildWorkSubtitleResolver(fullTree || nodes || []);
    var playAllAudio = [];
    function collectPreferredAudio(items) {
      var localAudio = [];
      var childFolders = [];
      (items || []).forEach(function(n) {
        if (n.type === 'audio') localAudio.push(n);
        else if (n.type === 'folder') childFolders.push(n);
      });
      if (localAudio.length) {
        var groups = {};
        localAudio.forEach(function(t) {
          var ext = getAudioExt(t.title);
          if (!groups[ext]) groups[ext] = [];
          groups[ext].push(t);
        });
        var chosen = null;
        for (var fi = 0; fi < formatOrder.length; fi++) {
          if (groups[formatOrder[fi]] && groups[formatOrder[fi]].length) {
            chosen = groups[formatOrder[fi]];
            break;
          }
        }
        if (!chosen) chosen = localAudio;
        chosen.forEach(function(t) {
          var subHashes = subResolver.resolveHashes(t);
          playAllAudio.push(Object.assign({}, t, {
            workTitle: work.title,
            coverUrl: cover,
            workId: workId,
            lyricHash: subHashes[0] || null,
            lyricHashes: subHashes
          }));
        });
      }
      childFolders.forEach(function(f) { collectPreferredAudio(f.children); });
    }
    collectPreferredAudio(nodes);
    globalPageAudio = playAllAudio;

    var audio = [], files = [];
    (nodes || []).forEach(function(n) {
      if (n.type === 'audio') audio.push(n);
      else if (n.type !== 'folder') files.push(n);
    });

    var formatGroups = {};
    audio.forEach(function(t) {
      var ext = getAudioExt(t.title);
      if (!formatGroups[ext]) formatGroups[ext] = [];
      formatGroups[ext].push(t);
    });

    var renderedFormats = [];
    formatOrder.forEach(function(ext) {
      if (formatGroups[ext]) {
        renderedFormats.push(ext);
        renderAudioGroup(list, formatGroups[ext], ext, formatGroups[ext], work, cover, workId, subResolver);
      }
    });
    Object.keys(formatGroups).forEach(function(ext) {
      if (renderedFormats.indexOf(ext) === -1) {
        renderAudioGroup(list, formatGroups[ext], ext, formatGroups[ext], work, cover, workId, subResolver);
      }
    });

    if (files.length) {
      var fileLabel = document.createElement('div');
      fileLabel.className = 'format-label';
      fileLabel.textContent = '📄 其他文件';
      list.appendChild(fileLabel);
      files.forEach(function(file) {
        var d = document.createElement('div');
        d.className = 'file-item';
        d.innerHTML = '<span class="material-symbols-rounded" style="font-size:18px;margin-right:8px;color:var(--text-dim)">description</span><span class="file-name">' + esc(file.title) + '</span>';
        list.appendChild(d);
      });
    }
    syncTrackPlayingState();
  }

  function renderAudioGroup(list, tracks, ext, groupQueue, work, cover, workId, subResolver) {
    if (!tracks.length) return;
    var labelMap = { wav:'WAV', flac:'FLAC', mp3:'MP3', aac:'AAC', m4a:'M4A', ogg:'OGG', wma:'WMA', opus:'OPUS', other:'其他' };
    var extLabel = document.createElement('div');
    extLabel.className = 'format-label';
    extLabel.textContent = labelMap[ext] || ext.toUpperCase();
    list.appendChild(extLabel);

    // Precompute each track's own subtitle candidates so auto-advancing never reuses Track 1's subtitle
    var preparedQueue = (groupQueue || tracks).map(function(t) {
      var subHashes = subResolver ? subResolver.resolveHashes(t) : [];
      return Object.assign({}, t, {
        workTitle: work.title,
        coverUrl: cover,
        workId: workId,
        lyricHash: subHashes[0] || null,
        lyricHashes: subHashes
      });
    });

    tracks.forEach(function(track, ti) {
      var d = document.createElement('div'); d.className = 'track-item';
      d.dataset.trackHash = String(track.hash);
      d._track = track;
      var hasDur = hasTrackDuration(track.duration);
      var seq = tracks.length > 1 ? '<span class="track-seq">' + ('0' + (ti + 1)).slice(-2) + '</span>' : '';
      d.innerHTML = seq + '<span class="track-title">' + esc(track.title) + '</span><span class="track-dur' + (hasDur ? '' : ' unknown') + '">' + fmtTrackDuration(track.duration) + '</span>';
      d.onclick = function() {
        document.querySelectorAll('.track-item.playing').forEach(function(el) { el.classList.remove('playing'); });
        d.classList.add('playing');
        var idx = preparedQueue.findIndex(function(t) { return t.hash === track.hash; });
        Player.setQueue(preparedQueue, idx >= 0 ? idx : 0);
      };
      list.appendChild(d);
      if (!hasDur) enqueueDurationProbe(d, track);
    });
  }

  self.playAll = function() {
    if (globalPageAudio.length) {
      Player.setQueue(globalPageAudio.map(function(t) {
        return Object.assign({}, t, {
          workTitle: t.workTitle || '',
          coverUrl: t.coverUrl || '',
          workId: t.workId || '',
          lyricHash: t.lyricHash || null,
          lyricHashes: Array.isArray(t.lyricHashes) ? t.lyricHashes.slice() : (t.lyricHash ? [t.lyricHash] : [])
        });
      }), 0);
    }
  };

  // Keep the detail list's .playing marker in sync with the global player.
  function syncTrackPlayingState() {
    var current = Player.currentTrack;
    var hash = current && current.hash != null ? String(current.hash) : '';
    var items = document.querySelectorAll('#trackList .track-item[data-track-hash]');
    items.forEach(function(el) {
      el.classList.toggle('playing', !!hash && el.dataset.trackHash === hash);
    });
  }

  // Some works have missing duration in the cached metadata. Render a placeholder
  // immediately, then probe the media metadata lazily and fill in the real value.
  var durationProbeCache = Object.create(null);
  var durationProbePending = Object.create(null);
  var durationProbeQueue = [];
  var durationProbeActive = 0;
  var DURATION_PROBE_MAX = 2;

  function hasTrackDuration(value) {
    return value !== null && value !== undefined && value !== '' &&
      isFinite(Number(value)) && Number(value) > 0;
  }

  function fmtTrackDuration(value) {
    return hasTrackDuration(value) ? fmt(Number(value)) : '--:--';
  }

  function probeStreamUrl(hash) {
    var token = API.getToken();
    return '/api/media/stream/' + hash + (token ? '?token=' + token.replace('Bearer ', '') : '');
  }

  function updateTrackDuration(row, track, duration) {
    var d = Number(duration);
    if (!hasTrackDuration(d)) return;
    track.duration = d;
    if (row && row.isConnected) {
      var durEl = row.querySelector('.track-dur');
      if (durEl) {
        durEl.textContent = fmt(d);
        durEl.classList.remove('unknown');
      }
    }
  }

  function probeTrackDuration(hash) {
    var key = String(hash);
    if (durationProbeCache[key] !== undefined) {
      return Promise.resolve(durationProbeCache[key]);
    }
    if (durationProbePending[key]) return durationProbePending[key];

    var pending = new Promise(function(resolve) {
      var audio = new Audio();
      var finished = false;
      var timer = 0;
      function finish(value) {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        durationProbeCache[key] = value;
        durationProbePending[key] = null;
        try {
          audio.pause();
          audio.removeAttribute('src');
          audio.load();
        } catch (e) { /* ignore cleanup errors */ }
        resolve(value);
      }
      audio.preload = 'metadata';
      audio.muted = true;
      audio.addEventListener('loadedmetadata', function() {
        var d = Number(audio.duration);
        finish(isFinite(d) && d > 0 ? d : null);
      });
      audio.addEventListener('error', function() { finish(null); });
      timer = setTimeout(function() { finish(null); }, 15000);
      audio.src = probeStreamUrl(key);
      try { audio.load(); } catch (e) { finish(null); }
    });
    durationProbePending[key] = pending;
    return pending;
  }

  function enqueueDurationProbe(row, track) {
    if (!row || !track || track.hash == null) return;
    if (hasTrackDuration(track.duration)) {
      updateTrackDuration(row, track, track.duration);
      return;
    }
    var key = String(track.hash);
    if (durationProbeCache[key] !== undefined) {
      if (hasTrackDuration(durationProbeCache[key])) {
        updateTrackDuration(row, track, durationProbeCache[key]);
      }
      return;
    }
    durationProbeQueue.push({ row: row, track: track, hash: key });
    pumpDurationProbes();
  }

  function pumpDurationProbes() {
    while (durationProbeActive < DURATION_PROBE_MAX && durationProbeQueue.length) {
      var item = durationProbeQueue.shift();
      if (!item.row || !item.row.isConnected) continue;
      if (hasTrackDuration(item.track.duration)) {
        updateTrackDuration(item.row, item.track, item.track.duration);
        continue;
      }
      durationProbeActive++;
      (function(probeItem) {
        probeTrackDuration(probeItem.hash).then(function(duration) {
          if (hasTrackDuration(duration)) updateTrackDuration(probeItem.row, probeItem.track, duration);
        }).catch(function() {
          /* leave --:-- when metadata cannot be loaded */
        }).then(function() {
          durationProbeActive--;
          pumpDurationProbes();
        });
      })(item);
    }
  }

  // --- 设置项存取 ---
  function getSetting(key, def) {
    var v = localStorage.getItem(key);
    if (v === null || v === undefined) return def;
    return v;
  }
  function setSetting(key, val) { localStorage.setItem(key, val); }
  function getBoolSetting(key, def) {
    var v = localStorage.getItem(key);
    if (v === null || v === undefined) return def;
    return v === 'true';
  }

  self.getSmartPath = function() { return getBoolSetting('kikoeru-smart-path', true); };
  self.setSmartPath = function(v) { setSetting('kikoeru-smart-path', v); };

  self.getSEPref = function() { return getBoolSetting('kikoeru-se-pref', true); };
  self.setSEPref = function(v) { setSetting('kikoeru-se-pref', v); };

  self.getHarmonizeTags = function() { return getBoolSetting('kikoeru-harmonize-tags', false); };
  self.setHarmonizeTags = function(v) { setSetting('kikoeru-harmonize-tags', v); };

  self.getFilterKw = function() { return getSetting('kikoeru-filter-kw', ''); };
  self.setFilterKw = function(v) { setSetting('kikoeru-filter-kw', v); };

  self.getForwardSeek = function() { return parseInt(getSetting('kikoeru-fwd-seek', '')) || 30; };
  self.setForwardSeek = function(v) { setSetting('kikoeru-fwd-seek', v); };

  self.getRewindSeek = function() { return parseInt(getSetting('kikoeru-rew-seek', '')) || 5; };
  self.setRewindSeek = function(v) { setSetting('kikoeru-rew-seek', v); };

  self.getSubtitleOff = function() { return getBoolSetting('kikoeru-subtitle-off', false); };
  self.setSubtitleOff = function(v) { setSetting('kikoeru-subtitle-off', v); };

  async function showSettingsPage() {
    setPageTitle('设置');
    // 尝试从后端加载默认的快进/倒带值
    try {
      var cfg = await API.getConfig();
      if (cfg && cfg.config) {
        var c = cfg.config;
        if (!localStorage.getItem('kikoeru-fwd-seek') && c.forwardSeekTime) {
          setSetting('kikoeru-fwd-seek', c.forwardSeekTime);
        }
        if (!localStorage.getItem('kikoeru-rew-seek') && c.rewindSeekTime) {
          setSetting('kikoeru-rew-seek', c.rewindSeekTime);
        }
      }
    } catch(e) { /* 后端不可达时使用默认值 */ }
    renderSettingsContent();
  }

  function renderSettingsContent() {
    var html = '<div class="settings-page fade-in">';
    html += renderSettingsGroup('通用', renderGeneralSettings());
    html += renderSettingsGroup('搜索', renderSearchSettings());
    html += renderSettingsGroup('字幕', renderSubtitleSettings());
    html += renderSettingsGroup('音频格式优先级', renderFormatSettings());
    html += renderSettingsGroup('账号', '<button type="button" class="settings-logout-btn" onclick="window.app.logout()"><span class="material-symbols-rounded">logout</span><span>退出登录</span></button>');
    html += '</div>';
    $('#content').innerHTML = html;
  }

  function renderSettingsGroup(title, body) {
    return '<div class="settings-group"><p class="settings-group-label">' + title + '</p>' + body + '</div>';
  }

  function renderToggleRow(label, desc, key, getter) {
    var checked = getter() ? ' checked' : '';
    var html = '<label class="cfg-row"><span>' + label + '</span><label class="cfg-switch"><input type="checkbox" data-setting="' + key + '"' + checked + ' onchange="window.app.toggleSetting(\'' + key + '\',this.checked)"><span class="cfg-slider"></span></label></label>';
    if (desc) html += '<p class="cfg-desc">' + desc + '</p>';
    return '<div class="cfg-unit">' + html + '</div>';
  }

  function renderSelectRow(label, key, options, currentVal) {
    var opts = options.map(function(o) {
      return '<option value="' + o.value + '"' + (o.value === currentVal ? ' selected' : '') + '>' + o.label + '</option>';
    }).join('');
    return '<label class="cfg-row"><span>' + label + '</span><select class="cfg-select" data-setting="' + key + '" onchange="window.app.setSettingSelect(\'' + key + '\',this.value)">' + opts + '</select></label>';
  }

  function renderInputRow(label, key, placeholder, currentVal) {
    return '<label class="cfg-row"><span>' + label + '</span><input type="text" class="cfg-input" data-setting="' + key + '" value="' + esc(currentVal) + '" placeholder="' + esc(placeholder) + '" onchange="window.app.setSettingInput(\'' + key + '\',this.value)"></label>';
  }

  self.toggleSetting = function(key, val) {
    setSetting(key, val);
    if (key === 'kikoeru-subtitle-off') {
      if (val) {
        currentLyric = [];
        lyricActiveIndex = -1;
        var s1 = document.getElementById('playerSubtitle'), s2 = document.getElementById('miniSubtitle');
        if (s1) s1.classList.remove('show');
        if (s2) s2.classList.remove('show');
      } else if (Player.currentTrack && Player.currentTrack.lyricHash) {
        loadSubtitle(Player.currentTrack.lyricHash);
      }
    }
  };

  self.setSettingSelect = function(key, val) {
    setSetting(key, val);
  };

  self.setSettingInput = function(key, val) {
    setSetting(key, val.trim());
    if (key === 'kikoeru-filter-kw') {
      homeSnapshot = null;
    }
  };

  function renderSettingsSection(section) {
    renderSettingsContent();
  }

  function renderGeneralSettings() {
    var html = '';
    html += renderToggleRow('智能路径', '打开作品后自动进入到包含音频的文件夹', 'kikoeru-smart-path', self.getSmartPath);
    html += renderToggleRow('效果音偏好', '优先进入包含效果音的文件夹', 'kikoeru-se-pref', self.getSEPref);
    var seekOpts = [5,10,15,30,60];
    html += renderSelectRow('快进秒数', 'kikoeru-fwd-seek', seekOpts.map(function(v){ return {value:String(v),label:v+' 秒'}; }), String(self.getForwardSeek()));
    html += renderSelectRow('快退秒数', 'kikoeru-rew-seek', seekOpts.map(function(v){ return {value:String(v),label:v+' 秒'}; }), String(self.getRewindSeek()));
    return html;
  }

  function renderSearchSettings() {
    return renderInputRow('全局排除关键词', 'kikoeru-filter-kw', '输入想隐藏的作品/标签关键词，用空格分隔', self.getFilterKw());
  }

  function renderSubtitleSettings() {
    return renderToggleRow('关闭字幕', '不再加载任何字幕文件', 'kikoeru-subtitle-off', self.getSubtitleOff);
  }

  function renderFormatSettings() {
    var prefs = getFormatPrefs();
    var labels = { wav:'WAV', flac:'FLAC', mp3:'MP3', aac:'AAC', m4a:'M4A', ogg:'OGG', wma:'WMA', opus:'OPUS' };
    var html = '<p class="settings-desc">音轨列表将按此顺序显示格式分组。拖拽排序。</p><div class="format-list" id="formatList">';
    prefs.forEach(function(ext, i) {
      var safeExt = esc(ext);
      html += '<div class="format-item" draggable="true" data-ext="' + safeExt + '" ondragstart="window.app.dragFormat(event)" ondragover="event.preventDefault()" ondrop="window.app.dropFormat(event)">' +
        '<span class="material-symbols-rounded drag-handle">drag_handle</span>' +
        '<span>' + esc(labels[ext] || ext) + '</span>' +
        '<span class="format-arrows">' +
        (i > 0 ? '<span class="material-symbols-rounded" data-ext="' + safeExt + '" onclick="window.app.moveFormat(this.dataset.ext,-1)" style="cursor:pointer;font-size:18px">keyboard_arrow_up</span>' : '') +
        (i < prefs.length - 1 ? '<span class="material-symbols-rounded" data-ext="' + safeExt + '" onclick="window.app.moveFormat(this.dataset.ext,1)" style="cursor:pointer;font-size:18px">keyboard_arrow_down</span>' : '') +
        '</span></div>';
    });
    html += '</div>';
    return html;
  }

  self.setProgress = async function(workId, progress) {
    try {
      await API.updateReview(parseInt(workId), null, progress);
      localStorage.setItem('kikoeru-progress-' + workId, progress);
      toast('进度已更新');
      var pb = document.getElementById('progressBar');
      if (pb) {
        pb.querySelectorAll('.prog-btn').forEach(function(b) {
          b.classList.toggle('active', b.getAttribute('data-progress') === progress);
        });
      }
    } catch (e) { toast(e.message, 'error'); }
  };

  var collectionFilter = '';
  var savedCollectionSort = localStorage.getItem('kikoeru-collection-sort');
  var collectionSort = COLLECTION_SORT_OPTIONS.some(function(opt) { return opt.key === savedCollectionSort; }) ? savedCollectionSort : 'updated_at';
  var savedCollectionSortDir = localStorage.getItem('kikoeru-collection-sort-dir');
  var collectionSortDir = savedCollectionSortDir === 'asc' || savedCollectionSortDir === 'desc' ? savedCollectionSortDir : 'desc';
  var collectionLoadSeq = 0;
  var COLLECTION_FILTERS = [
    { key: '', label: '全部' },
    { key: 'marked', label: '想听' },
    { key: 'listening', label: '在听' },
    { key: 'listened', label: '已听' },
    { key: 'replay', label: '重听' },
    { key: 'postponed', label: '搁置' },
  ];

  function collectionSkeletonHtml() {
    var row = '<div class="collection-skeleton"><span class="skeleton-cover"></span><span class="skeleton-lines"><i></i><i></i><i></i></span></div>';
    var out = '';
    for (var i = 0; i < 4; i++) out += row;
    return out;
  }

  function booksSkeletonHtml() {
    var cols = Math.max(2, Math.min(8, parseInt(currentCols) || 4));
    var count = Math.min(12, cols * 2);
    var card = '<div class="book-skeleton-card"><div class="book-skeleton-cover"></div><div class="book-skeleton-body"><i></i><i></i></div></div>';
    var out = '<div class="books-skeleton-grid" style="--skel-cols:' + cols + '" aria-hidden="true">';
    for (var i = 0; i < count; i++) out += card;
    return out + '</div>';
  }

  function collectionEmptyHtml() {
    return '<div class="collection-state">' +
      '<span class="material-symbols-rounded">bookmark_border</span>' +
      '<strong>还没有收藏作品</strong>' +
      '<p>在作品详情页标记“想听 / 在听 / 已听”，作品会出现在这里。</p>' +
      '<button type="button" class="collection-state-btn" onclick="window.app.navigate(\'/\')">去发现作品</button>' +
      '</div>';
  }

  function collectionErrorHtml(message) {
    return '<div class="collection-state collection-state-error">' +
      '<span class="material-symbols-rounded">cloud_off</span>' +
      '<strong>收藏加载失败</strong>' +
      '<p>' + esc(message || '请稍后重试') + '</p>' +
      '<button type="button" class="collection-state-btn" onclick="window.app.retryCollection()">重新加载</button>' +
      '</div>';
  }

  var collectionAsmrPlaylistId = '';
  var collectionAsmrScope = 'all';
  var asmroneState = {
    loaded: false,
    loggedIn: false,
    username: '',
    apiBase: 'auto',
    mirrors: ['https://api.asmr-200.com', 'https://api.asmr-300.com', 'https://api.asmr-100.com', 'https://api.asmr.one'],
    proxy: '',
    options: { syncReviews: true, syncPlaylists: true, markPlaylistWorks: true, includeLikedPlaylists: true },
    lastSyncAt: 0,
    summary: {},
    playlists: [],
    counts: { reviewsTotal: 0, reviewsLocal: 0, remoteOnlyCount: 0, uniqueSyncedTotal: 0 },
    panelOpen: false,
    syncTimer: 0,
    syncHideTimer: 0,
  };

  function asmroneEndpoint(path) {
    return API.resolveUrl('/api/helper/api/asmrone' + (path || ''));
  }

  function asmroneApi(path, options) {
    options = options || {};
    var method = options.method || 'GET';
    var slowTimeout = method !== 'GET' ? 45000 : 0;
    return helperFetchWithRetry(function() { return asmroneEndpoint(path); }, {
      method: method,
      headers: (function() {
        var h = { 'Content-Type': 'application/json' };
        var token = API.getToken();
        if (token) h.Authorization = 'Bearer ' + token;
        return h;
      })(),
      body: options.body ? JSON.stringify(options.body) : undefined,
      cache: 'no-store',
    }, slowTimeout).then(function(res) {
      return res.json().catch(function() { return {}; }).then(function(data) {
        if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
        return data;
      });
    });
  }

  function formatAsmroneTime(ts) {
    var n = Number(ts) || 0;
    if (!n) return '从未同步';
    var d = new Date(n);
    var pad = function(v) { return String(v).padStart(2, '0'); };
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function applyAsmroneStatusData(data) {
    if (!data) return;
    asmroneState.loaded = true;
    asmroneState.loggedIn = !!data.loggedIn;
    try {
      if (currentUser && currentUser.name) {
        localStorage.setItem('kikoeru-asmrone-logged-' + currentUser.name, asmroneState.loggedIn ? '1' : '0');
      }
    } catch (e) {}
    asmroneState.username = data.username || '';
    asmroneState.apiBase = data.apiBase || 'auto';
    if (Array.isArray(data.mirrors) && data.mirrors.length) asmroneState.mirrors = data.mirrors;
    if (data.proxy !== undefined) asmroneState.proxy = data.proxy || '';
    if (data.options) asmroneState.options = Object.assign({}, asmroneState.options, data.options);
    asmroneState.lastSyncAt = Number(data.lastSyncAt) || 0;
    asmroneState.summary = data.summary || {};
    asmroneState.playlists = Array.isArray(data.playlists) ? data.playlists : [];
    asmroneState.counts = data.counts || { reviewsTotal: 0, reviewsLocal: 0, remoteOnlyCount: 0, uniqueSyncedTotal: 0 };
    if (collectionAsmrPlaylistId && collectionAsmrPlaylistId !== '__remote_only__' &&
        !asmroneState.playlists.some(function(pl) { return pl.id === collectionAsmrPlaylistId; })) {
      collectionAsmrPlaylistId = '';
    }
    renderAsmroneHeaderBtn(data.job && data.job.state === 'running');
    renderAsmronePlaylistsBar();
    if (asmroneState.panelOpen) renderAsmronePanel();
  }

  function renderAsmroneHeaderBtn(running) {
    var btn = document.getElementById('asmroneSyncBtn');
    if (!btn) return;
    var label = btn.querySelector('span:last-child');
    var icon = btn.querySelector('.material-symbols-rounded');
    btn.disabled = !!running;
    if (running) {
      if (icon) icon.textContent = 'sync';
      if (label) label.textContent = '同步中…';
    } else if (asmroneState.loggedIn) {
      if (icon) icon.textContent = 'sync';
      if (label) label.textContent = '同步 asmr.one';
    } else {
      if (icon) icon.textContent = 'login';
      if (label) label.textContent = '登录 asmr.one';
    }
  }

  function hideAsmroneSyncBar() {
    if (asmroneState.syncHideTimer) { clearTimeout(asmroneState.syncHideTimer); asmroneState.syncHideTimer = 0; }
    var bar = document.getElementById('asmroneSyncBar');
    if (bar) { bar.innerHTML = ''; bar.classList.remove('show'); }
  }

  function renderAsmroneSyncBar(job) {
    var bar = document.getElementById('asmroneSyncBar');
    if (!bar) return;
    if (asmroneState.syncHideTimer) { clearTimeout(asmroneState.syncHideTimer); asmroneState.syncHideTimer = 0; }
    if (!job || job.state === 'idle') {
      bar.innerHTML = '';
      bar.classList.remove('show');
      return;
    }
    bar.classList.add('show');
    bar.classList.toggle('is-error', job.state === 'error');
    var text = job.message || (job.state === 'running' ? '正在同步 asmr.one…' : '');
    if (job.state === 'error' && job.error && text.indexOf(job.error) < 0) text = '同步失败：' + job.error;
    bar.innerHTML = '<span class="books-sync-text">' + esc(text) + '</span>';
    if (job.state !== 'running') {
      asmroneState.syncHideTimer = setTimeout(function() {
        asmroneState.syncHideTimer = 0;
        if (!bar) return;
        bar.innerHTML = '';
        bar.classList.remove('show', 'is-error');
      }, job.state === 'done' ? 3500 : 5000);
    }
  }

  function renderAsmronePanel() {
    var panel = document.getElementById('asmronePanel');
    if (!panel) return;
    if (!asmroneState.panelOpen) {
      panel.classList.add('hidden');
      return;
    }
    panel.classList.remove('hidden');
    var isAdmin = currentUser.group === 'administrator';
    var mirrors = asmroneState.mirrors || ['https://api.asmr-200.com', 'https://api.asmr-300.com', 'https://api.asmr-100.com', 'https://api.asmr.one'];
    var curBase = asmroneState.apiBase || 'auto';
    var mirrorOpts = '<option value="auto"' + (curBase === 'auto' ? ' selected' : '') + '>自动选择（推荐）</option>' +
      mirrors.map(function(m) {
        return '<option value="' + esc(m) + '"' + (curBase === m ? ' selected' : '') + '>' + esc(m.replace(/^https?:\/\//, '')) + '</option>';
      }).join('');
    var proxyField = isAdmin
      ? '<label>代理地址（可选，默认继承本机代理）<input id="asmroneProxy" type="text" placeholder="http://127.0.0.1:7890" value="' + esc(asmroneState.proxy || '') + '"></label>'
      : '';

    if (!asmroneState.loggedIn) {
      panel.innerHTML =
        '<h3>登录 asmr.one 同步收藏夹</h3>' +
        '<p class="books-hint" style="margin:0 0 10px">登录后可自动把 asmr.one 上的「想听 / 在听 / 已听 / 评分」与所有自定义播放列表同步到当前账号的收藏页。</p>' +
        '<label>asmr.one 用户名<input id="asmroneUser" type="text" autocomplete="username" placeholder="输入 asmr.one 账号用户名"></label>' +
        '<label>密码<input id="asmronePass" type="password" autocomplete="current-password" placeholder="输入密码（仅用于换取 Token，不保存明文）"></label>' +
        '<label>或直接粘贴 Bearer Token（可选，填写后可留空账号密码）<input id="asmroneToken" type="password" autocomplete="off" placeholder="选填：已有 JWT Token"></label>' +
        '<label>API 线路<select id="asmroneApiBase" class="asmrone-select">' + mirrorOpts + '</select></label>' +
        proxyField +
        '<div class="books-settings-actions">' +
          '<button type="button" id="asmroneLoginSubmitBtn" class="btn-primary" onclick="window.app.asmroneLogin()">登录并同步</button>' +
          '<button type="button" class="btn-secondary" onclick="window.app.asmroneTogglePanel()">收起</button>' +
        '</div>' +
        '<p class="books-hint">登录 Token 按当前 Kikoeru 账号隔离保存在本机 sqlite，不会上传到第三方。</p>';
      var passEl = document.getElementById('asmronePass');
      if (passEl) passEl.addEventListener('keydown', function(e) { if (e.key === 'Enter') { e.preventDefault(); self.asmroneLogin(); } });
    } else {
      var opt = asmroneState.options || {};
      var s = asmroneState.summary || {};
      var stats = [];
      if (asmroneState.playlists.length) stats.push(asmroneState.playlists.length + ' 个播放列表');
      if (s.reviewsTotal) stats.push(s.reviewsTotal + ' 条进度/评分');
      if (s.localTotalMatched != null) stats.push('本地匹配 ' + s.localTotalMatched + ' 部');
      if (asmroneState.counts && asmroneState.counts.remoteOnlyCount) stats.push('未入库 ' + asmroneState.counts.remoteOnlyCount + ' 部');
      panel.innerHTML =
        '<div class="asmrone-account-head">' +
          '<div><h3>asmr.one 已登录：' + esc(asmroneState.username || '已认证') + '</h3>' +
          '<p class="asmrone-account-meta">上次同步：' + esc(formatAsmroneTime(asmroneState.lastSyncAt)) + (stats.length ? ' · ' + esc(stats.join(' · ')) : '') + '</p></div>' +
        '</div>' +
        '<label class="books-check"><input id="asmroneOptReviews" type="checkbox"' + (opt.syncReviews ? ' checked' : '') + '> 同步进度与评分（想听 / 在听 / 已听 / 重听 / 搁置）到本地收藏</label>' +
        '<label class="books-check"><input id="asmroneOptPlaylists" type="checkbox"' + (opt.syncPlaylists ? ' checked' : '') + '> 同步 asmr.one 播放列表（收藏夹）</label>' +
        '<label class="books-check"><input id="asmroneOptMarkPl" type="checkbox"' + (opt.markPlaylistWorks ? ' checked' : '') + '> 将播放列表里的本地作品自动标记为「想听」（不覆盖已有进度）</label>' +
        '<label class="books-check"><input id="asmroneOptLiked" type="checkbox"' + (opt.includeLikedPlaylists ? ' checked' : '') + '> 同时同步我收藏的公开播放列表（Liked）</label>' +
        '<label>API 线路<select id="asmroneApiBase" class="asmrone-select">' + mirrorOpts + '</select></label>' +
        proxyField +
        '<div class="books-settings-actions">' +
          '<button type="button" class="btn-primary" onclick="window.app.asmroneSaveAndSync()">保存并同步</button>' +
          '<button type="button" class="btn-secondary" onclick="window.app.asmroneTogglePanel()">收起</button>' +
          '<button type="button" class="btn-secondary asmrone-logout-btn" onclick="window.app.asmroneLogout()">退出 asmr.one</button>' +
        '</div>';
    }
  }

  function renderAsmronePlaylistsBar() {
    var wrap = document.getElementById('asmronePlaylistWrap');
    if (!wrap) return;
    var pls = asmroneState.playlists || [];
    var remoteOnlyCount = (asmroneState.counts && asmroneState.counts.remoteOnlyCount) || 0;
    if (!pls.length && !remoteOnlyCount) {
      wrap.classList.add('hidden');
      wrap.innerHTML = '';
      return;
    }
    var pills = pls.map(function(pl) {
      var active = collectionAsmrPlaylistId === pl.id;
      var countLabel = pl.localCount === pl.worksCount ? String(pl.worksCount) : (pl.localCount + '/' + pl.worksCount);
      return '<button type="button" class="collection-filter-btn asmrone-playlist-pill' + (active ? ' active' : '') + '" data-pl-id="' + esc(pl.id) + '" onclick="window.app.selectAsmronePlaylist(this.dataset.plId)">' +
        '<span class="material-symbols-rounded">queue_music</span>' +
        '<span>' + esc(pl.name) + '</span>' +
        '<span class="asmrone-pill-count">' + esc(countLabel) + '</span>' +
      '</button>';
    }).join('');
    if (remoteOnlyCount > 0) {
      var remoteActive = collectionAsmrPlaylistId === '__remote_only__';
      pills += '<button type="button" class="collection-filter-btn asmrone-playlist-pill' + (remoteActive ? ' active' : '') + '" data-pl-id="__remote_only__" onclick="window.app.selectAsmronePlaylist(\'__remote_only__\')">' +
        '<span class="material-symbols-rounded">cloud_queue</span>' +
        '<span>未入库</span>' +
        '<span class="asmrone-pill-count">' + remoteOnlyCount + '</span>' +
      '</button>';
    }
    wrap.classList.remove('hidden');
    wrap.innerHTML = '<div class="asmrone-playlist-row"><span class="asmrone-playlist-label">asmr.one 收藏夹</span><div class="collection-filters asmrone-playlist-list">' + pills + '</div></div>';
  }

  function renderAsmroneScopeBar(meta, counts) {
    var bar = document.getElementById('asmroneScopeBar');
    if (!bar) return;
    if (!collectionAsmrPlaylistId || !meta) {
      bar.classList.add('hidden');
      bar.innerHTML = '';
      return;
    }
    var isRemoteView = collectionAsmrPlaylistId === '__remote_only__';
    var scopeBtns = isRemoteView ? '' : (
      '<div class="asmrone-scope-btns">' +
        '<button type="button" class="asmrone-scope-btn' + (collectionAsmrScope === 'all' ? ' active' : '') + '" onclick="window.app.setAsmroneScope(\'all\')">全部 ' + (counts.totalCount || 0) + '</button>' +
        '<button type="button" class="asmrone-scope-btn' + (collectionAsmrScope === 'local' ? ' active' : '') + '" onclick="window.app.setAsmroneScope(\'local\')">本地已有 ' + (counts.localCount || 0) + '</button>' +
        '<button type="button" class="asmrone-scope-btn' + (collectionAsmrScope === 'remote' ? ' active' : '') + '" onclick="window.app.setAsmroneScope(\'remote\')">未入库 ' + (counts.remoteOnlyCount || 0) + '</button>' +
      '</div>'
    );
    bar.classList.remove('hidden');
    bar.innerHTML =
      '<div class="asmrone-scope-info">' +
        '<strong>' + esc(meta.name || '') + '</strong>' +
        (meta.description ? '<span>' + esc(meta.description) + '</span>' : '') +
      '</div>' + scopeBtns;
  }

  function asmronePollSync() {
    if (asmroneState.syncTimer) clearTimeout(asmroneState.syncTimer);
    asmroneState.syncTimer = 0;
    if (location.pathname !== '/collection') return;
    asmroneApi('/sync/status').then(function(job) {
      renderAsmroneSyncBar(job);
      renderAsmroneHeaderBtn(job && job.state === 'running');
      if (job && job.state === 'running') {
        asmroneState.syncTimer = setTimeout(asmronePollSync, 1000);
      } else {
        if (job && job.state === 'done') toast(job.message || 'asmr.one 收藏同步完成');
        else if (job && job.state === 'error') toast(job.error || 'asmr.one 同步失败', 'error');
        asmroneApi('/status').then(function(st) {
          applyAsmroneStatusData(st);
          loadCollection();
        }).catch(function() { loadCollection(); });
      }
    }).catch(function() {
      asmroneState.syncTimer = setTimeout(asmronePollSync, 1500);
    });
  }

  self.openAsmroneWork = function(workId) {
    var code = idNumberToCode(Number(workId));
    window.open('https://asmr.one/work/' + encodeURIComponent(code), '_blank', 'noopener,noreferrer');
  };

  self.asmroneTogglePanel = function() {
    asmroneState.panelOpen = !asmroneState.panelOpen;
    renderAsmronePanel();
    if (asmroneState.panelOpen) {
      asmroneApi('/status').then(function(st) { applyAsmroneStatusData(st); }).catch(function() {});
      setTimeout(function() {
        var inp = document.getElementById('asmroneUser');
        if (inp) inp.focus();
      }, 60);
    }
  };

  self.asmronePrimaryAction = function() {
    if (asmroneState.loggedIn) {
      self.asmroneSync();
    } else {
      asmroneState.panelOpen = true;
      renderAsmronePanel();
      setTimeout(function() {
        var inp = document.getElementById('asmroneUser');
        if (inp) inp.focus();
      }, 60);
    }
  };

  self.asmroneLogin = function() {
    var name = ((document.getElementById('asmroneUser') || {}).value || '').trim();
    var password = (document.getElementById('asmronePass') || {}).value || '';
    var token = ((document.getElementById('asmroneToken') || {}).value || '').trim();
    var apiBase = ((document.getElementById('asmroneApiBase') || {}).value || 'auto').trim();
    var proxyEl = document.getElementById('asmroneProxy');
    if (!token && (!name || !password)) {
      toast('请输入 asmr.one 用户名和密码（或粘贴 Token）', 'error');
      return;
    }
    var btn = document.getElementById('asmroneLoginSubmitBtn');
    if (btn) { btn.disabled = true; btn.textContent = '登录中…'; }
    var body = { name: name, password: password, token: token, apiBase: apiBase, autoSync: true };
    if (proxyEl) body.proxy = proxyEl.value.trim();
    asmroneApi('/login', { method: 'POST', body: body }).then(function(res) {
      toast('asmr.one 登录成功，开始同步收藏夹');
      asmroneState.loggedIn = true;
      asmroneState.username = res.username || name;
      asmroneState.apiBase = res.apiBase || apiBase;
      asmroneState.panelOpen = false;
      renderAsmronePanel();
      renderAsmroneHeaderBtn(true);
      renderAsmroneSyncBar(res.job || { state: 'running', message: '正在同步 asmr.one…' });
      asmronePollSync();
    }).catch(function(err) {
      if (btn) { btn.disabled = false; btn.textContent = '登录并同步'; }
      toast(err.message || 'asmr.one 登录失败', 'error');
    });
  };

  self.asmroneSaveAndSync = function() {
    var body = {
      syncReviews: !!(document.getElementById('asmroneOptReviews') || {}).checked,
      syncPlaylists: !!(document.getElementById('asmroneOptPlaylists') || {}).checked,
      markPlaylistWorks: !!(document.getElementById('asmroneOptMarkPl') || {}).checked,
      includeLikedPlaylists: !!(document.getElementById('asmroneOptLiked') || {}).checked,
      apiBase: ((document.getElementById('asmroneApiBase') || {}).value || 'auto').trim(),
    };
    var proxyEl = document.getElementById('asmroneProxy');
    if (proxyEl) body.proxy = proxyEl.value.trim();
    asmroneApi('/settings', { method: 'POST', body: body }).then(function() {
      asmroneState.options = {
        syncReviews: body.syncReviews,
        syncPlaylists: body.syncPlaylists,
        markPlaylistWorks: body.markPlaylistWorks,
        includeLikedPlaylists: body.includeLikedPlaylists,
      };
      asmroneState.apiBase = body.apiBase;
      if (proxyEl) asmroneState.proxy = body.proxy;
      asmroneState.panelOpen = false;
      renderAsmronePanel();
      self.asmroneSync();
    }).catch(function(err) {
      toast(err.message || '保存设置失败', 'error');
    });
  };

  self.asmroneSync = function() {
    if (!asmroneState.loggedIn) {
      self.asmronePrimaryAction();
      return;
    }
    renderAsmroneHeaderBtn(true);
    asmroneApi('/sync', { method: 'POST', body: {} }).then(function(res) {
      renderAsmroneSyncBar(res.job || { state: 'running', message: '正在同步 asmr.one…' });
      asmronePollSync();
    }).catch(function(err) {
      renderAsmroneHeaderBtn(false);
      toast(err.message || '启动同步失败', 'error');
    });
  };

  self.asmroneLogout = function() {
    asmroneApi('/logout', { method: 'POST', body: {} }).then(function() {
      if (asmroneState.syncTimer) { clearTimeout(asmroneState.syncTimer); asmroneState.syncTimer = 0; }
      asmroneState.loggedIn = false;
      asmroneState.username = '';
      asmroneState.playlists = [];
      asmroneState.counts = { reviewsTotal: 0, reviewsLocal: 0, remoteOnlyCount: 0, uniqueSyncedTotal: 0 };
      asmroneState.lastSyncAt = 0;
      asmroneState.summary = {};
      asmroneState.panelOpen = false;
      collectionAsmrPlaylistId = '';
      hideAsmroneSyncBar();
      renderAsmronePanel();
      renderAsmroneHeaderBtn(false);
      renderAsmronePlaylistsBar();
      renderAsmroneScopeBar(null, null);
      toast('已退出 asmr.one（本地收藏记录已保留）');
      loadCollection();
    }).catch(function(err) {
      toast(err.message || '退出失败', 'error');
    });
  };

  self.selectAsmronePlaylist = function(id) {
    id = String(id || '');
    if (collectionAsmrPlaylistId === id) {
      collectionAsmrPlaylistId = '';
    } else {
      collectionAsmrPlaylistId = id;
      collectionAsmrScope = 'all';
    }
    document.querySelectorAll('#collectionFilters .collection-filter-btn').forEach(function(b) {
      b.classList.toggle('active', !collectionAsmrPlaylistId && b.dataset.filter === collectionFilter);
    });
    renderAsmronePlaylistsBar();
    loadCollection();
  };

  self.setAsmroneScope = function(scope) {
    if (collectionAsmrScope === scope) return;
    collectionAsmrScope = scope;
    loadCollection();
  };

  async function showCollectionPage() {
    if (asmroneState.syncTimer) { clearTimeout(asmroneState.syncTimer); asmroneState.syncTimer = 0; }
    setPageTitle('我的收藏');
    var filterBtns = COLLECTION_FILTERS.map(function(f) {
      return '<button type="button" class="collection-filter-btn' + (!collectionAsmrPlaylistId && collectionFilter === f.key ? ' active' : '') + '" data-filter="' + f.key + '" onclick="window.app.filterCollection(\'' + f.key + '\')">' + f.label + '</button>';
    }).join('');
    $('#content').innerHTML = [
      '<div class="collection-page fade-in">',
      renderPageHero({
        className: 'collection-home-hero',
        icon: 'bookmarks',
        kicker: 'COLLECTION',
        title: '我的收藏',
        subtitle: '本地进度收藏与 asmr.one 同步收藏夹',
        countId: 'collectionCount',
        count: '—',
        unit: '部作品',
        actions: '<button type="button" class="hero-action-btn primary" id="asmroneSyncBtn" onclick="window.app.asmronePrimaryAction()"><span class="material-symbols-rounded">login</span><span>登录 asmr.one</span></button>' +
          '<button type="button" class="hero-action-icon" onclick="window.app.asmroneTogglePanel()" title="asmr.one 账号与同步设置" aria-label="asmr.one 账号与同步设置"><span class="material-symbols-rounded">tune</span></button>'
      }),
      '  <div id="asmroneSyncBar" class="books-sync-bar"></div>',
      '  <div id="asmronePanel" class="books-settings asmrone-panel hidden"></div>',
      '  <div class="collection-filter-wrap"><div class="collection-filters" id="collectionFilters">' + filterBtns + '</div></div>',
      '  <div id="asmronePlaylistWrap" class="collection-filter-wrap asmrone-playlist-wrap hidden"></div>',
      '  <div id="asmroneScopeBar" class="asmrone-scope-bar hidden"></div>',
      '  <div id="collectionList" class="collection-list">' + collectionSkeletonHtml() + '</div>',
      '</div>'
    ].join('') + renderFabToolbar('collection', COLLECTION_SORT_OPTIONS, collectionSort, collectionSortDir);

    if (asmroneState.loaded) {
      renderAsmroneHeaderBtn(false);
      renderAsmronePlaylistsBar();
    } else {
      try {
        if (currentUser && currentUser.name && localStorage.getItem('kikoeru-asmrone-logged-' + currentUser.name) === '1') {
          asmroneState.loggedIn = true;
        }
      } catch (e) {}
      renderAsmroneHeaderBtn(false);
    }
    asmroneApi('/status').then(function(st) {
      applyAsmroneStatusData(st);
      if (st.job && st.job.state === 'running') {
        renderAsmroneSyncBar(st.job);
        asmroneState.syncTimer = setTimeout(asmronePollSync, 1000);
      } else {
        hideAsmroneSyncBar();
      }
    }).catch(function() {
      renderAsmroneHeaderBtn(false);
    });
    loadCollection();
  }

  self.filterCollection = function(f) {
    f = f || '';
    if (!collectionAsmrPlaylistId && collectionFilter === f) return;
    collectionAsmrPlaylistId = '';
    collectionFilter = f;
    document.querySelectorAll('#collectionFilters .collection-filter-btn').forEach(function(b) {
      b.classList.toggle('active', b.dataset.filter === f);
    });
    renderAsmronePlaylistsBar();
    renderAsmroneScopeBar(null, null);
    var list = document.getElementById('collectionList');
    if (list) list.innerHTML = collectionSkeletonHtml();
    loadCollection();
  };

  self.retryCollection = function() {
    loadCollection();
  };

  function sortAsmroneWorks(works) {
    var list = works.slice();
    var dir = collectionSortDir === 'asc' ? 1 : -1;
    if (collectionSort === 'updated_at') {
      return collectionSortDir === 'asc' ? list.reverse() : list;
    }
    list.sort(function(a, b) {
      var av, bv;
      if (collectionSort === 'release') {
        av = String(a.release || ''); bv = String(b.release || '');
        return av.localeCompare(bv) * dir;
      }
      if (collectionSort === 'rating') {
        av = Number(a.userRating || a.rate_average_2dp || 0);
        bv = Number(b.userRating || b.rate_average_2dp || 0);
        return (av - bv) * dir;
      }
      if (collectionSort === 'dl_count') {
        av = Number(a.dl_count || 0); bv = Number(b.dl_count || 0);
        return (av - bv) * dir;
      }
      av = Number(a.id || 0); bv = Number(b.id || 0);
      return (av - bv) * dir;
    });
    return list;
  }

  function collectionProgressLabel(progress) {
    return { marked: '想听', listening: '在听', listened: '已听', postponed: '搁置', replay: '重听' }[progress] || '';
  }

  function buildCollectionCard(w) {
    var cover = API.getCoverUrl(w.id, '240x240');
    var coverSrcset = API.getCoverSrcset(w.id);
    var coverSizes = API.getCoverSizes(currentCols);
    var title = esc(w.title || '未命名作品');
    var circle = (w.circle || {}).name || '';
    var progressLabel = collectionProgressLabel(w.progress);
    var rating = w.userRating != null && Number(w.userRating) > 0
      ? '★ ' + Number(w.userRating).toFixed(1) : '';
    var meta = [];
    if (circle) meta.push('<span class="collection-circle">' + esc(circle) + '</span>');
    if (w.release) meta.push('<span>' + esc(w.release) + '</span>');
    if (w.id) meta.push('<span>' + esc(idNumberToCode(w.id)) + '</span>');

    var chips = [];
    var vas = w.vas || [];
    var tags = w.tags || [];
    var shownVas = vas.slice(0, 1);
    var shownTags = tags.slice(0, 2);
    shownVas.forEach(function(v) {
      chips.push('<span class="collection-va-chip" data-search-field="va" data-search-value="' + encodeURIComponent(v.name || '') + '">' + esc(v.name || '') + '</span>');
    });
    shownTags.forEach(function(t) {
      chips.push('<span class="collection-tag-chip" data-search-field="tag" data-search-value="' + encodeURIComponent(t.name || '') + '">' + esc(t.name || '') + '</span>');
    });
    var hiddenChips = Math.max(0, vas.length - shownVas.length) + Math.max(0, tags.length - shownTags.length);
    if (hiddenChips > 0) {
      chips.push('<span class="collection-more-chip">+' + hiddenChips + '</span>');
    }

    return '<div class="collection-item" data-work-id="' + w.id + '" role="button" tabindex="0">' +
      '<img class="collection-cover" src="' + cover + '" srcset="' + coverSrcset + '" sizes="' + coverSizes + '" loading="lazy" decoding="async" alt="">' +
      '<div class="collection-info">' +
        '<div class="collection-title">' + title + '</div>' +
        (meta.length ? '<div class="collection-meta-line">' + meta.join('<span class="collection-dot">·</span>') + '</div>' : '') +
        (chips.length ? '<div class="collection-tags-line">' + chips.join('') + '</div>' : '') +
        ((progressLabel || rating) ? '<div class="collection-bottom">' + (progressLabel ? '<span class="collection-prog">' + progressLabel + '</span>' : '') + (rating ? '<span class="collection-rating">' + rating + '</span>' : '') + '</div>' : '') +
      '</div>' +
      '<span class="material-symbols-rounded collection-chevron">chevron_right</span>' +
    '</div>';
  }

  var lastCollectionWorks = null;
  function renderCollectionMasonry(works) {
    lastCollectionWorks = works;
    var list = document.getElementById('collectionList');
    if (!list) return;
    list.classList.add('collection-list-works');
    var colsCount = Math.max(1, Math.min(8, parseInt(currentCols) || 2));
    var colW = 'calc((100% - ' + (colsCount - 1) + ' * 14px) / ' + colsCount + ')';
    var testEl = document.createElement('div');
    testEl.style.cssText = 'position:absolute;visibility:hidden;width:' + colW + ';pointer-events:none;top:0;left:0;';
    testEl.setAttribute('data-zh-skip', '1');
    // Batch-parse all cards in a single DOM write and measure in one layout pass (no per-card reflow thrashing)
    var htmlParts = new Array(works.length);
    for (var k = 0; k < works.length; k++) htmlParts[k] = buildWorkCard(works[k], k);
    testEl.innerHTML = htmlParts.join('');
    list.appendChild(testEl);
    var cards = Array.prototype.slice.call(testEl.children);
    var cardHeights = new Array(cards.length);
    for (var m = 0; m < cards.length; m++) {
      cardHeights[m] = cards[m].offsetHeight + 14;
    }
    var row = document.createElement('div');
    row.className = 'masonry-row collection-works';
    var cols = [];
    var heights = [];
    for (var i = 0; i < colsCount; i++) {
      var col = document.createElement('div');
      col.className = 'masonry-col';
      col.style.width = colW;
      row.appendChild(col);
      cols.push(col);
      heights.push(0);
    }
    for (var ci = 0; ci < cards.length; ci++) {
      var idx = 0, minH = heights[0];
      for (var j = 1; j < colsCount; j++) {
        if (heights[j] < minH) { minH = heights[j]; idx = j; }
      }
      cols[idx].appendChild(cards[ci]);
      heights[idx] += cardHeights[ci];
    }
    list.innerHTML = '';
    list.appendChild(row);
    list.dataset.masonryCols = String(colsCount);
  }

  async function loadCollection() {
    var list = document.getElementById('collectionList');
    if (!list) return;
    var seq = ++collectionLoadSeq;
    var countEl = document.getElementById('collectionCount');
    if (countEl) countEl.textContent = '—';
    list.classList.remove('collection-list-works');
    list.onclick = null;
    list.onkeydown = null;
    list.innerHTML = collectionSkeletonHtml();
    if (collectionAsmrPlaylistId) {
      try {
        var plData = await asmroneApi('/playlist-works?id=' + encodeURIComponent(collectionAsmrPlaylistId) + '&scope=' + encodeURIComponent(collectionAsmrScope));
        if (seq !== collectionLoadSeq || !document.getElementById('collectionList')) return;
        renderAsmroneScopeBar(plData.playlist, plData);
        var plWorks = sortAsmroneWorks(plData.works || []);
        if (countEl) countEl.textContent = plWorks.length.toLocaleString();
        if (!plWorks.length) {
          updateSortFabVisibility(0);
          list.innerHTML = '<div class="collection-state">' +
            '<span class="material-symbols-rounded">queue_music</span>' +
            '<strong>当前筛选下没有作品</strong>' +
            '<p>可以切换「全部 / 本地已有 / 未入库」查看，或重新同步 asmr.one 收藏夹。</p>' +
            '</div>';
          return;
        }
        updateSortFabVisibility(plWorks.length);
        renderCollectionMasonry(plWorks);
      } catch (e) {
        if (seq !== collectionLoadSeq) return;
        if (list) list.innerHTML = collectionErrorHtml(e.message);
      }
      return;
    }
    renderAsmroneScopeBar(null, null);
    var params = { page: 1, order: collectionSort, sort: collectionSortDir };
    if (collectionFilter) params.filter = collectionFilter;
    try {
      var d = await API.getReviews(params);
      if (seq !== collectionLoadSeq || !document.getElementById('collectionList')) return;
      var works = (d.works || []).slice();
      var pageSize = (d.pagination && Number(d.pagination.pageSize)) || 12;
      var total = d.pagination && d.pagination.totalCount != null
        ? Number(d.pagination.totalCount) : works.length;
      if (!isFinite(total)) total = works.length;
      if (total > works.length && pageSize > 0) {
        var maxPages = Math.min(20, Math.ceil(total / pageSize));
        var extraCalls = [];
        for (var pg = 2; pg <= maxPages; pg++) {
          extraCalls.push(API.getReviews(Object.assign({}, params, { page: pg })).catch(function() { return { works: [] }; }));
        }
        var extraPages = await Promise.all(extraCalls);
        if (seq !== collectionLoadSeq || !document.getElementById('collectionList')) return;
        extraPages.forEach(function(ep) {
          if (ep && Array.isArray(ep.works)) works = works.concat(ep.works);
        });
      }
      if (countEl) countEl.textContent = total.toLocaleString();
      if (!works.length) {
        updateSortFabVisibility(0);
        list.innerHTML = collectionEmptyHtml();
        return;
      }
      updateSortFabVisibility(works.length);
      renderCollectionMasonry(works);
    } catch (e) {
      if (seq !== collectionLoadSeq) return;
      if (list) list.innerHTML = collectionErrorHtml(e.message);
    }
  }

  self.moveFormat = function(ext, dir) {
    var prefs = getFormatPrefs();
    var idx = prefs.indexOf(ext);
    if (idx < 0) return;
    var newIdx = idx + dir;
    if (newIdx < 0 || newIdx >= prefs.length) return;
    prefs.splice(idx, 1);
    prefs.splice(newIdx, 0, ext);
    localStorage.setItem('kikoeru-format-prefs', JSON.stringify(prefs));
    showSettingsPage();
  };
  self.dragFormat = function(e) { e.dataTransfer.setData('text/plain', e.target.closest('.format-item').dataset.ext); };
  self.dropFormat = function(e) {
    var fromExt = e.dataTransfer.getData('text/plain');
    var toEl = e.target.closest('.format-item');
    if (!toEl) return;
    var toExt = toEl.dataset.ext;
    if (fromExt === toExt) return;
    var prefs = getFormatPrefs();
    var fromIdx = prefs.indexOf(fromExt), toIdx = prefs.indexOf(toExt);
    if (fromIdx < 0 || toIdx < 0) return;
    prefs.splice(fromIdx, 1);
    prefs.splice(toIdx, 0, fromExt);
    localStorage.setItem('kikoeru-format-prefs', JSON.stringify(prefs));
    showSettingsPage();
  };

  // ==================== 本子图库 / nhentai 收藏同步 ====================
  var savedBooksSort = localStorage.getItem('kikoeru-books-sort');
  var initialBooksSort = BOOK_SORT_OPTIONS.some(function(opt) { return opt.key === savedBooksSort; }) ? savedBooksSort : 'favorite';
  var savedBooksSortDir = localStorage.getItem('kikoeru-books-sort-dir');
  var initialBooksSortDir = savedBooksSortDir === 'asc' || savedBooksSortDir === 'desc' ? savedBooksSortDir : (initialBooksSort === 'favorite' ? 'asc' : 'desc');
  var booksState = { tag: '', q: '', settings: null, syncTimer: 0, offset: 0, total: 0, loading: false, listLoaded: false, sort: initialBooksSort, sortDir: initialBooksSortDir };
  var booksSyncHideTimer = 0;
  var booksLastView = null;
  var tgLastView = null;
  var bookReaderState = null;
  var bookReaderDragged = false;
  var bookReaderSuppressTapUntil = 0;
  var bookReaderLastCenterTap = 0;
  var bookReaderLastTapX = 0;
  var bookReaderLastTapY = 0;
  var bookReaderSingleTapTimer = 0;
  var bookReaderProgrammaticScrollUntil = 0;
  var bookReaderOrientationTimer = 0;
  var bookReaderOrientationFitTimer = 0;
  var bookReaderOrientationAnchor = -1;
  var bookReaderOrientationFrozen = false;
  var bookReaderRotationSettleTimer = 0;
  var bookReaderExpectedOrientation = '';
  var bookReaderOrientationSignalAt = 0;
  var bookReaderDockRaf = 0;
  var bookReaderDockShift = 0;
  var bookReaderInitialAlignIndex = -1;
  var bookReaderInitialAlignRaf = 0;
  var bookReaderUserInteracted = false;
  var BOOK_READER_ZOOM_MIN = 0.2;
  var BOOK_READER_ZOOM_MAX = 3;

  function withHelperToken(url) {
    var token = API.getToken();
    if (!token) return url;
    return url + (url.indexOf('?') >= 0 ? '&' : '?') + 'token=' + encodeURIComponent(token);
  }

  function booksEndpoint(path) {
    return API.resolveUrl('/api/helper-books' + (path || ''));
  }

  var bookMasonryStates = new WeakMap();
  var bookMasonryTimers = new WeakMap();

  function applyBooksColumns() {
    document.querySelectorAll('.books-grid').forEach(function(grid) {
      var state = bookMasonryStates.get(grid);
      if (state) renderBookMasonry(grid, state.fastLayout === true);
    });
    applyBookPreviewColumns();
    applyRecordingsColumns();
    applyCollectionColumns();
  }

  function applyBookPreviewColumns() {
    var cols = Math.max(1, parseInt(currentCols) || 4);
    document.querySelectorAll('.book-preview-grid').forEach(function(grid) {
      grid.style.gridTemplateColumns = 'repeat(' + cols + ', minmax(0, 1fr))';
    });
  }

  function applyRecordingsColumns(force) {
    var grid = document.getElementById('recordingsGrid');
    if (!grid || !Array.isArray(lastRenderedRecordingItems) || !lastRenderedRecordingItems.length) return;
    var colsCount = Math.max(1, Math.min(8, parseInt(currentCols) || 4));
    if (!force && grid.dataset.masonryCols === String(colsCount) && grid.querySelector('.masonry-row')) return;
    renderRecordingsMasonry(grid, lastRenderedRecordingItems);
  }

  function applyCollectionColumns(force) {
    var list = document.getElementById('collectionList');
    if (!list || !list.classList.contains('collection-list-works') || !Array.isArray(lastCollectionWorks) || !lastCollectionWorks.length) return;
    var colsCount = Math.max(1, Math.min(8, parseInt(currentCols) || 2));
    if (!force && list.dataset.masonryCols === String(colsCount) && list.querySelector('.masonry-row')) return;
    renderCollectionMasonry(lastCollectionWorks);
  }

  function bookCardElement(book) {
    var lazy = arguments[1] === true;
    var holder = document.createElement('div');
    holder.innerHTML = booksCardHtml(book, lazy);
    var card = holder.firstElementChild;
    var img = card && card.querySelector('.book-cover img');
    if (img) {
      img.loading = lazy ? 'lazy' : 'eager';
      img.decoding = 'async';
    }
    return card;
  }

  function bindBookPreviewGrid(id) {
    var grid = document.getElementById(id);
    if (!grid) return;
    bookMasonryStates.delete(grid);
    grid.classList.add('book-preview-grid');
    applyBookPreviewColumns();
  }

  function waitBookImages(cards, timeoutMs) {
    var imgs = [];
    cards.forEach(function(card) {
      card.querySelectorAll('img').forEach(function(img) { imgs.push(img); });
    });
    var waiters = imgs.map(function(img) {
      if (img.complete) return Promise.resolve();
      return new Promise(function(resolve) {
        function done() {
          img.removeEventListener('load', done);
          img.removeEventListener('error', done);
          resolve();
        }
        img.addEventListener('load', done);
        img.addEventListener('error', done);
      });
    });
    return Promise.race([
      Promise.all(waiters),
      new Promise(function(resolve) { setTimeout(resolve, timeoutMs || 6000); }),
    ]);
  }

  function activateBookCardImages(cards) {
    cards.forEach(function(card) {
      var img = card && card.querySelector('.book-cover img');
      if (!img) return;
      var pendingSrc = img.getAttribute('data-cover-src');
      if (pendingSrc) {
        img.removeAttribute('data-cover-src');
        img.src = pendingSrc;
      }
    });
  }

  function prepareBookCoverPlaceholders(cards) {
    cards.forEach(function(card) {
      var cover = card.querySelector('.book-cover');
      var img = cover && cover.querySelector('img');
      if (!cover || !img || (img.complete && img.getAttribute('src'))) return;
      cover.classList.add('book-cover-pending');
      if (cover.dataset.bookCoverListening) return;
      cover.dataset.bookCoverListening = '1';
      var clearPending = function() {
        cover.classList.remove('book-cover-pending');
        img.removeEventListener('load', clearPending);
        img.removeEventListener('error', clearPending);
        cover.dataset.bookCoverListening = '';
      };
      img.addEventListener('load', clearPending);
      img.addEventListener('error', clearPending);
    });
  }

  function scheduleBookMasonry(grid) {
    if (!grid || !bookMasonryStates.has(grid)) return;
    var old = bookMasonryTimers.get(grid);
    if (old) clearTimeout(old);
    bookMasonryTimers.set(grid, setTimeout(function() {
      bookMasonryTimers.delete(grid);
      var gridState = bookMasonryStates.get(grid);
      if (grid.isConnected) renderBookMasonry(grid, gridState && gridState.fastLayout === true);
    }, 140));
  }

  async function renderBookMasonry(grid, fastLayout) {
    var state = bookMasonryStates.get(grid);
    if (!state || !state.cards.length || !grid.isConnected) return;
    if (state.running) {
      state.pending = true;
      return state.running;
    }
    state.running = (async function() {
      do {
        state.pending = false;
        var fast = fastLayout === true || state.fastLayout === true;
        state.fastLayout = fast;
        var cards = state.cards.slice();
        var cols = Math.max(1, parseInt(currentCols) || 4);
        var gridWidth = grid.clientWidth || 1100;
        var gap = 14;
        var colWidth = Math.max(70, (gridWidth - (cols - 1) * gap) / cols);
        if (fast) prepareBookCoverPlaceholders(cards);
        var measure = document.createElement('div');
        measure.style.cssText = 'position:absolute;left:-99999px;top:0;visibility:hidden;pointer-events:none;width:' + colWidth + 'px;';
        measure.setAttribute('data-zh-skip', '1');
        var measureFrag = document.createDocumentFragment();
        cards.forEach(function(card) { measureFrag.appendChild(card); });
        measure.appendChild(measureFrag);
        document.body.appendChild(measure);
        if (!fast) {
          activateBookCardImages(cards);
          await waitBookImages(cards, 6000);
        }
        if (bookMasonryStates.get(grid) !== state || !grid.isConnected) {
          measure.remove();
          return;
        }
        var heights = cards.map(function(card) { return (card.offsetHeight || 240) + gap; });
        var row = document.createElement('div');
        row.className = 'masonry-row';
        var colWidthCss = 'calc((100% - ' + (cols - 1) + ' * ' + gap + 'px) / ' + cols + ')';
        var columns = [], colHeights = [];
        for (var c = 0; c < cols; c++) {
          var col = document.createElement('div');
          col.className = 'masonry-col';
          col.style.width = colWidthCss;
          row.appendChild(col);
          columns.push(col);
          colHeights.push(0);
        }
        cards.forEach(function(card, i) {
          var min = 0;
          for (var j = 1; j < cols; j++) {
            if (colHeights[j] < colHeights[min]) min = j;
          }
          columns[min].appendChild(card);
          colHeights[min] += heights[i];
        });
        grid.innerHTML = '';
        grid.appendChild(row);
        measure.remove();
        if (fast) activateBookCardImages(cards);
        state.colCount = cols;
        state.rendered = true;
        if (!fast) {
          cards.forEach(function(card) {
            card.querySelectorAll('img').forEach(function(img) {
              if (img.complete || img.dataset.bookMasonryBound) return;
              img.dataset.bookMasonryBound = '1';
              var onDone = function() {
                img.removeEventListener('load', onDone);
                img.removeEventListener('error', onDone);
                scheduleBookMasonry(grid);
              };
              img.addEventListener('load', onDone);
              img.addEventListener('error', onDone);
            });
          });
        }
      } while (state.pending);
    })().catch(function() {}).finally(function() { state.running = null; });
    return state.running;
  }

  async function appendBookCardsToMasonry(grid, cards) {
    var state = bookMasonryStates.get(grid);
    var cols = Math.max(1, parseInt(currentCols) || 4);
    if (!state || !state.rendered || state.running || state.colCount !== cols) return false;
    var row = grid.querySelector('.masonry-row');
    var columns = row ? Array.prototype.slice.call(row.children).filter(function(el) {
      return el.classList && el.classList.contains('masonry-col');
    }) : [];
    if (columns.length !== cols) return false;
    var gap = 14;
    var width = columns[0].getBoundingClientRect().width || 200;
    prepareBookCoverPlaceholders(cards);
    var measure = document.createElement('div');
    measure.style.cssText = 'position:absolute;left:-99999px;top:0;visibility:hidden;pointer-events:none;width:' + width + 'px;';
    measure.setAttribute('data-zh-skip', '1');
    var measureFrag = document.createDocumentFragment();
    cards.forEach(function(card) { measureFrag.appendChild(card); });
    measure.appendChild(measureFrag);
    document.body.appendChild(measure);
    if (bookMasonryStates.get(grid) !== state || !grid.isConnected || state.running) {
      measure.remove();
      return false;
    }
    var heights = cards.map(function(card) { return (card.offsetHeight || 240) + gap; });
    var colHeights = columns.map(function(col) { return col.getBoundingClientRect().height + gap; });
    cards.forEach(function(card, i) {
      var min = 0;
      for (var j = 1; j < cols; j++) {
        if (colHeights[j] < colHeights[min]) min = j;
      }
      columns[min].appendChild(card);
      colHeights[min] += heights[i];
    });
    measure.remove();
    activateBookCardImages(cards);
    return true;
  }

  function booksApi(path, options) {
    options = options || {};
    var method = options.method || 'GET';
    var slowTimeout = method !== 'GET' ? 60000 : 0;
    return helperFetchWithRetry(function() { return booksEndpoint(path); }, {
      method: method,
      headers: (function() {
        var h = { 'Content-Type': 'application/json' };
        var token = API.getToken();
        if (token) h.Authorization = 'Bearer ' + token;
        return h;
      })(),
      body: options.body ? JSON.stringify(options.body) : undefined,
      cache: 'no-store',
    }, slowTimeout).then(function(res) {
      return res.json().catch(function() { return {}; }).then(function(data) {
        if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
        return data;
      });
    });
  }

  function booksTagHtml(tag) {
    return '<button type="button" class="book-tag book-tag-clickable" data-tag-slug="' + esc(tag.slug || '') + '" data-tag-name="' + esc(tag.name || '') + '" data-tag-type="' + esc(tag.type || '') + '" onclick="event.stopPropagation();window.app.booksTagClick(this)"><span class="book-tag-name">' + esc(tag.name || '') + '</span></button>';
  }

  var BOOK_TAG_GROUPS = [
    { type: 'artist', title: '作者', always: true, empty: '未知' },
    { type: 'group', title: '团队', always: true, empty: '未知' },
    { type: 'parody', title: '原作', always: false },
    { type: 'character', title: '角色', always: false },
    { type: 'tag', title: '标签', always: true, empty: '无标签' },
    { type: 'language', title: '语言', always: false },
    { type: 'category', title: '类型', always: false },
  ];

  function bookTagSectionsHtml(allTags) {
    var tags = Array.isArray(allTags) ? allTags : [];
    var known = new Set(BOOK_TAG_GROUPS.map(function(g) { return g.type; }));
    var unknown = tags.filter(function(t) { return t && t.type && !known.has(t.type); });
    var groups = BOOK_TAG_GROUPS.map(function(group) {
      return { title: group.title, always: group.always, empty: group.empty, tags: tags.filter(function(t) { return t && t.type === group.type; }) };
    });
    if (unknown.length) groups.push({ title: '其他', always: false, tags: unknown });
    return '<div class="book-tag-sections">' + groups.map(function(group) {
      if (!group.always && !group.tags.length) return '';
      var body = group.tags.length ? group.tags.map(booksTagHtml).join('') :
        '<span class="book-tag-empty">' + esc(group.empty || '无') + '</span>';
      return '<section class="book-tag-section"><span class="book-tag-label">' + esc(group.title) + '：</span><div class="book-detail-tags">' + body + '</div></section>';
    }).join('') + '</div>';
  }

  function booksCardHtml(book, lazy) {
    var coverSrc = esc(withHelperToken(booksEndpoint('/' + book.id + '/cover')));
    var imgAttr = lazy ? ('loading="lazy" decoding="async" data-cover-src="' + coverSrc + '"') : ('loading="eager" decoding="async" src="' + coverSrc + '"');
    return '<article class="book-card" data-book-id="' + Number(book.id) + '" onclick="window.app.navigate(\'/books/' + Number(book.id) + '\')">' +
      '<div class="book-cover' + (lazy ? ' book-cover-pending' : '') + '"><img ' + imgAttr + ' alt="">' +
      '<span class="book-pages-badge">' + (Number(book.pages || book.num_pages) || 0) + ' 页</span></div>' +
      '<div class="book-card-body"><h3 class="book-card-title">' + esc(book.title || ('#' + book.id)) + '</h3></div></article>';
  }

  function booksFormatSpeed(bytes) {
    bytes = Number(bytes) || 0;
    if (bytes <= 0) return '';
    if (bytes < 1024) return Math.round(bytes) + ' B/s';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB/s';
    if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB/s';
    return (bytes / (1024 * 1024 * 1024)).toFixed(2) + ' GB/s';
  }

  function hideBooksSync() {
    if (booksSyncHideTimer) { clearTimeout(booksSyncHideTimer); booksSyncHideTimer = 0; }
    var el = document.getElementById('booksSyncBar');
    if (el) { el.innerHTML = ''; el.classList.remove('show'); }
  }

  function renderBooksSync(status) {
    var el = document.getElementById('booksSyncBar');
    if (!el) return;
    if (booksSyncHideTimer) { clearTimeout(booksSyncHideTimer); booksSyncHideTimer = 0; }
    if (!status || status.state === 'idle') { el.innerHTML = ''; el.classList.remove('show'); return; }
    el.classList.add('show');
    var text = '';
    var speed = 0;
    if (status.state === 'running') {
      text = (status.message || '同步中') + ' · ' + (status.processed || 0) + '/' + (status.total || 0) +
        (status.downloaded ? ' · 已下载 ' + status.downloaded : '') +
        (status.failed ? ' · 失败 ' + status.failed + (status.lastError ? '（' + status.lastError + '）' : '') : '');
      if (status.message && status.message.indexOf('下载本子') === 0) speed = Number(status.downloadSpeed) || 0;
    } else if (status.state === 'done') {
      text = (status.message || '收藏同步完成') +
        (status.failed ? ' · 失败 ' + status.failed + (status.lastError ? '（' + status.lastError + '）' : '') : '');
    } else if (status.state === 'error') {
      text = '同步失败：' + (status.error || '未知错误');
    } else {
      text = status.message || status.state;
    }
    el.innerHTML = '<span class="books-sync-text">' + esc(text) + '</span>' +
      (speed > 0 ? '<span class="books-sync-speed">' + esc(booksFormatSpeed(speed)) + '</span>' : '');
    if (status.state !== 'running') {
      // Completed / failed / cancelled jobs are only a transient notice; do not leave
      // the old job's status bar stuck on the page forever (the backend keeps the
      // last job snapshot for status polling).
      booksSyncHideTimer = setTimeout(function() {
        booksSyncHideTimer = 0;
        if (!el) return;
        el.innerHTML = '';
        el.classList.remove('show');
      }, status.state === 'done' ? 2600 : 4000);
    }
  }

  function booksHasCredentials() {
    var s = booksState.settings;
    return !!(s && (s.hasApiKey || s.hasUserToken));
  }

  function updateBooksSyncBtnState() {
    var btn = document.getElementById('booksSyncBtn');
    if (!btn) return;
    btn.style.display = (booksState.settings && !booksHasCredentials()) ? 'none' : '';
  }

  function booksEmptyStateHtml() {
    if (booksState.tag) return '<div class="books-empty">没有找到这个标签下的本子。</div>';
    if (booksState.q) return '<div class="books-empty">没有找到匹配的本子。</div>';
    var s = booksState.settings;
    if (!s) return '<div class="books-empty">还没有本子。</div>';
    if (!booksHasCredentials()) {
      return '<div class="books-empty sync-onboarding">' +
        '<span class="material-symbols-rounded sync-onboarding-icon" aria-hidden="true">auto_stories</span>' +
        '<h2>还没有同步过 nhentai 收藏</h2>' +
        '<p>先填写 nhentai API Key 或 User Token，即可同步收藏到当前账号的服务端书库（凭据仅保存在服务器本机配置中）。</p>' +
        '<button type="button" class="btn-primary sync-onboarding-btn" onclick="window.app.booksToggleSettings()">填写 nhentai 账号</button>' +
        '</div>';
    }
    return '<div class="books-empty sync-onboarding">' +
      '<span class="material-symbols-rounded sync-onboarding-icon" aria-hidden="true">cloud_download</span>' +
      '<h2>还没有同步过 nhentai 收藏</h2>' +
      '<p>账号已配置，点击下方按钮同步收藏；下载的本子会按当前账号隔离保存。</p>' +
      '<button type="button" class="btn-primary sync-onboarding-btn" onclick="window.app.booksSync()">同步收藏</button>' +
      '</div>';
  }

  function refreshBooksEmptyState() {
    updateBooksSyncBtnState();
    if (booksState.loading || !booksState.listLoaded) return;
    var grid = document.getElementById('booksGrid');
    if (!grid) return;
    var state = bookMasonryStates.get(grid);
    if (state && state.cards && state.cards.length) return;
    if (booksState.tag || booksState.q) return;
    if (!booksState.settings) return;
    grid.innerHTML = booksEmptyStateHtml();
  }

  async function loadBooksList(append) {
    var grid = document.getElementById('booksGrid');
    if (!grid || booksState.loading) return;
    booksState.loading = true;
    if (append) {
      var loadingHint = document.getElementById('booksLoadHint');
      if (loadingHint) loadingHint.textContent = '正在加载更多…';
    }
    try {
      var query = new URLSearchParams();
      if (booksState.q) query.set('q', booksState.q);
      if (booksState.tag) query.set('tag', booksState.tag);
      if (booksState.sort) query.set('order', booksState.sort);
      if (booksState.sortDir) query.set('sort', booksState.sortDir);
      query.set('limit', '100');
      query.set('offset', String(append ? booksState.offset : 0));
      var data = await booksApi('?' + query.toString());
      if (!document.getElementById('booksGrid')) return;
      var books = data.books || [];
      if (!append) booksState.listLoaded = true;
      var newCards = books.map(function(book) { return bookCardElement(book, true); });
      var state = bookMasonryStates.get(grid);
      if (!append) {
        state = { cards: newCards };
        bookMasonryStates.set(grid, state);
        if (!state.cards.length) {
          grid.innerHTML = (!booksState.tag && !booksState.q && !booksState.settings) ? booksSkeletonHtml() : booksEmptyStateHtml();
        } else {
          await renderBookMasonry(grid, true);
        }
      } else if (!state) {
        state = { cards: newCards };
        bookMasonryStates.set(grid, state);
        if (state.cards.length) await renderBookMasonry(grid, true);
      } else if (newCards.length) {
        state.cards.push.apply(state.cards, newCards);
        var appended = state.rendered && !state.running ? await appendBookCardsToMasonry(grid, newCards) : false;
        if (!appended) await renderBookMasonry(grid);
      }
      booksState.offset = append ? booksState.offset + books.length : books.length;
      booksState.total = data.total || 0;
      updateSortFabVisibility(booksState.total);
      var count = document.getElementById('booksCount');
      if (count) count.textContent = count.closest('.books-hero') ? String(booksState.total) : (booksState.total + ' 本');
      var hint = document.getElementById('booksLoadHint');
      if (hint) hint.textContent = booksState.offset < booksState.total ? '继续向下滚动，自动加载更多…' : (booksState.total ? '已经到底了' : '');
    } catch (err) {
      if (append) {
        var hint = document.getElementById('booksLoadHint');
        if (hint) hint.textContent = '加载更多失败：' + (err.message || '未知错误') + '，继续滑动重试';
      } else {
        grid.innerHTML = '<div class="books-empty">加载失败：' + esc(err.message || '未知错误') + '</div>';
      }
    } finally {
      booksState.loading = false;
    }
  }

  self.booksLoadMore = function() { loadBooksList(true); };

  function booksHandleScroll() {
    if ((location.pathname !== '/books' && !/^\/books\/tag\//.test(location.pathname)) || booksState.loading) return;
    if (!booksState.total || booksState.offset >= booksState.total) return;
    var content = document.getElementById('content');
    if (!content || !document.getElementById('booksGrid')) return;
    if (content.scrollHeight - content.scrollTop - content.clientHeight < 700) loadBooksList(true);
  }

  self.booksTagClick = function(el) {
    if (!el) return;
    var slug = el.getAttribute('data-tag-slug') || '';
    if (!slug) return;
    var query = new URLSearchParams();
    query.set('name', el.getAttribute('data-tag-name') || slug);
    query.set('type', el.getAttribute('data-tag-type') || 'tag');
    navigate('/books/tag/' + encodeURIComponent(slug) + '?' + query.toString());
  };

  async function showBookTagSearchPage(slug) {
    setPageTitle('搜索结果');
    var content = document.getElementById('content');
    if (booksState.syncTimer) { clearTimeout(booksState.syncTimer); booksState.syncTimer = 0; }
    var params = new URLSearchParams(location.search);
    var tagName = params.get('name') || slug;
    var tagType = params.get('type') || 'tag';
    var kindLabel = '标签';
    for (var ti = 0; ti < BOOK_TAG_GROUPS.length; ti++) {
      if (BOOK_TAG_GROUPS[ti].type === tagType) { kindLabel = BOOK_TAG_GROUPS[ti].title; break; }
    }
    content.innerHTML = '<div class="tag-search-page fade-in">' +
      '<div class="tag-search-hero"><div class="tag-search-main">' +
      '<div class="tag-search-kicker"><span class="material-symbols-rounded">search</span><span>本子搜索结果</span></div>' +
      '<h1 class="tag-search-title"><span class="tag-search-kind">' + esc(kindLabel) + '</span><span class="tag-search-value">' + esc(tagName) + '</span></h1>' +
      '<p class="tag-search-count">找到 <span id="booksCount">0 本</span></p>' +
      '</div><button type="button" class="tag-search-back" onclick="history.back()"><span class="material-symbols-rounded">arrow_back</span>返回</button></div>' +
      '<div class="books-grid" id="booksGrid"><div class="books-empty">加载中…</div></div>' +
      '<div id="booksLoadHint" class="books-load-hint"></div>' +
      '</div>';
    content.scrollTop = 0;
    if (!booksState.scrollBound) {
      booksState.scrollBound = true;
      content.addEventListener('scroll', booksHandleScroll, { passive: true });
    }
    booksState.q = '';
    booksState.tag = slug;
    booksState.offset = 0;
    booksState.total = 0;
    await loadBooksList(false);
  }

  function booksPollSync() {
    if (booksState.syncTimer) clearTimeout(booksState.syncTimer);
    booksState.syncTimer = 0;
    if (location.pathname !== '/books') return;
    booksApi('/sync/status').then(function(status) {
      renderBooksSync(status);
      if (status.state === 'running') {
        booksState.syncTimer = setTimeout(booksPollSync, 1000);
      } else {
        booksState.offset = 0;
        booksState.total = 0;
        loadBooksList(false);
      }
    }).catch(function() {
      booksState.syncTimer = setTimeout(booksPollSync, 1500);
    });
  }

  self.booksSync = function() {
    if (booksState.settings && !booksHasCredentials()) {
      toast('请先填写 nhentai API Key 或 User Token', 'error');
      var settingsPanel = document.getElementById('booksSettingsPanel');
      if (settingsPanel && settingsPanel.classList.contains('hidden')) self.booksToggleSettings();
      return;
    }
    var btn = document.getElementById('booksSyncBtn');
    if (btn) btn.disabled = true;
    booksApi('/sync', { method: 'POST', body: {} }).then(function(data) {
      if (btn) btn.disabled = false;
      renderBooksSync(data.job || { state: 'running', message: '同步中' });
      booksPollSync();
    }).catch(function(err) {
      if (btn) btn.disabled = false;
      toast(err.message || '同步失败', 'error');
    });
  };

  self.booksToggleSettings = function() {
    var panel = document.getElementById('booksSettingsPanel');
    if (!panel) return;
    panel.classList.toggle('hidden');
    if (!panel.classList.contains('hidden')) {
      try { panel.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (e) {}
      booksApi('/settings').then(function(s) {
        booksState.settings = s;
        refreshBooksEmptyState();
        var key = document.getElementById('booksApiKey');
        var token = document.getElementById('booksUserToken');
        if (key) key.placeholder = s.hasApiKey ? '已配置，留空保持不变' : '粘贴 nhentai API Key';
        if (token) token.placeholder = s.hasUserToken ? '已配置，留空保持不变' : '或粘贴 User Token';
        var root = document.getElementById('booksRoot');
        if (root) root.value = s.bookRoot || '';
        var coverRoot = document.getElementById('booksCoverRoot');
        if (coverRoot) coverRoot.value = s.coverRoot || '';
        var proxy = document.getElementById('booksProxy');
        if (proxy) proxy.value = s.proxy || '';
        var auto = document.getElementById('booksAutoDownload');
        if (auto) auto.checked = !!s.autoDownload;
        var base = document.getElementById('booksBase');
        if (base) base.value = s.nhentaiBase || '';
      }).catch(function() {});
    }
  };

  self.booksSaveSettings = function() {
    var body = { autoDownload: !!(document.getElementById('booksAutoDownload') || {}).checked };
    if (currentUser.group === 'administrator') {
      body.bookRoot = (document.getElementById('booksRoot') || {}).value || '';
      body.coverRoot = (document.getElementById('booksCoverRoot') || {}).value || '';
      body.proxy = (document.getElementById('booksProxy') || {}).value || '';
      body.nhentaiBase = (document.getElementById('booksBase') || {}).value || '';
    }
    var key = (document.getElementById('booksApiKey') || {}).value || '';
    var token = (document.getElementById('booksUserToken') || {}).value || '';
    if (key.trim()) body.apiKey = key.trim();
    if (token.trim()) body.userToken = token.trim();
    booksApi('/settings', { method: 'POST', body: body }).then(function() {
      toast('本子设置已保存');
      var panel = document.getElementById('booksSettingsPanel');
      if (panel) panel.classList.add('hidden');
      booksApi('/settings').then(function(s) { booksState.settings = s; refreshBooksEmptyState(); });
    }).catch(function(err) { toast(err.message || '保存失败', 'error'); });
  };

  function showNhentaiSearchResult(result) {
    var tags = (result.tags || []).slice(0, 14).map(function(tag) {
      return '<span class="nhentai-result-tag">' + esc(tag.name || '') + '</span>';
    }).join('');
    var coverSafe = result.cover_url ? safeExternalUrl(result.cover_url) : '#';
    var cover = coverSafe !== '#' ? '<div class="nhentai-result-cover"><img src="' + esc(coverSafe) + '" alt="" referrerpolicy="no-referrer" onerror="this.parentElement.style.display=\'none\'"></div>' : '';
    var status = result.readable ? '已在本子库并已下载' : (result.inLibrary ? '已在本子库，尚未下载' : '还不在本子库');
    var action = result.readable
      ? '<button id="nhentaiConfirmBtn" class="btn-primary" onclick="window.app.nhentaiOpen(' + Number(result.id) + ')">打开本子</button>'
      : '<button id="nhentaiConfirmBtn" class="btn-primary" onclick="window.app.nhentaiDownload(' + Number(result.id) + ')">确认下载</button>';
    showDialog('<div class="dialog-overlay" onclick="window.app.closeDialog()"><div class="dialog nhentai-result-dialog" onclick="event.stopPropagation()">' +
      '<h3>nhentai 搜索结果</h3>' +
      '<div class="nhentai-result">' + cover + '<div class="nhentai-result-info">' +
      '<div class="nhentai-result-id">#' + Number(result.id) + '</div>' +
      '<div class="nhentai-result-title">' + esc(result.title || '') + '</div>' +
      (result.title_ja && result.title_ja !== result.title ? '<div class="nhentai-result-sub">' + esc(result.title_ja) + '</div>' : '') +
      '<p class="nhentai-result-meta">' + (result.num_pages || 0) + ' 页 · ' + esc(status) + '</p>' +
      '<div class="nhentai-result-tags">' + tags + '</div>' +
      '</div></div>' +
      '<div class="dialog-btns">' + action + '<button type="button" class="btn-secondary" onclick="window.app.closeDialog()">取消</button></div>' +
      '<p class="books-hint">确认后会下载这个本子，并保存到当前账号的本子库。</p>' +
      '</div></div>');
  }

  self.nhentaiSearch = function() {
    var input = document.getElementById('nhentaiSearchInput');
    var btn = document.getElementById('nhentaiSearchBtn');
    var query = input ? input.value.trim() : '';
    if (!query) { toast('请输入 nhentai 本子号或链接', 'error'); return; }
    if (btn) { btn.disabled = true; btn.textContent = '搜索中…'; }
    booksApi('/lookup', { method: 'POST', body: { query: query } }).then(function(result) {
      if (btn) { btn.disabled = false; btn.textContent = '搜索本子'; }
      showNhentaiSearchResult(result);
    }).catch(function(err) {
      if (btn) { btn.disabled = false; btn.textContent = '搜索本子'; }
      toast(err.message || '搜索失败', 'error');
    });
  };

  self.nhentaiOpen = function(id) {
    self.closeDialog();
    navigate('/books/' + Number(id));
  };

  self.nhentaiDownload = function(id) {
    var btn = document.getElementById('nhentaiConfirmBtn');
    if (btn) { btn.disabled = true; btn.textContent = '下载中…'; }
    booksApi('/import', { method: 'POST', body: { id: Number(id) } }).then(function() {
      self.closeDialog();
      toast('下载完成，已加入本子库');
      navigate('/books/' + Number(id));
    }).catch(function(err) {
      if (btn) { btn.disabled = false; btn.textContent = '确认下载'; }
      toast(err.message || '下载失败', 'error');
    });
  };

  self.booksRead = function(id) {
    var card = document.getElementById('bookDetailRead');
    if (card && card.disabled) { toast('该本子还没有下载完成', 'error'); return; }
    navigate('/books/' + id + '/read');
  };

  self.booksDownload = function(id) {
    var btn = document.getElementById('bookDownloadBtn');
    if (btn) { btn.disabled = true; btn.textContent = '下载中…'; }
    booksApi('/' + id + '/download', { method: 'POST' }).then(function() {
      toast('下载完成');
      navigate('/books/' + id);
    }).catch(function(err) {
      if (btn) { btn.disabled = false; btn.textContent = '下载缺失本子'; }
      toast(err.message || '下载失败', 'error');
    });
  };

  async function showBooksPage() {
    if (booksState.syncTimer) { clearTimeout(booksState.syncTimer); booksState.syncTimer = 0; }
    setPageTitle('本子');
    var content = document.getElementById('content');
    var restore = booksLastView;
    booksLastView = null;
    var isAdmin = currentUser.group === 'administrator';
    booksState.q = '';
    booksState.tag = '';
    content.innerHTML = '<div class="books-page fade-in">' +
      renderPageHero({
        className: 'books-hero',
        icon: 'auto_stories',
        kicker: 'NHENTAI',
        title: '我的本子',
        subtitle: 'nhentai 收藏同步与在线阅读',
        countId: 'booksCount',
        count: '0',
        unit: '本子',
        actions: '<button type="button" class="hero-action-btn primary" id="booksSyncBtn" onclick="window.app.booksSync()"><span class="material-symbols-rounded">sync</span><span>同步收藏</span></button>' +
          '<button type="button" class="hero-action-icon" onclick="window.app.booksToggleSettings()" title="设置" aria-label="设置"><span class="material-symbols-rounded">tune</span></button>'
      }) +
      '<div class="tg-import-row books-search-row"><input id="nhentaiSearchInput" type="text" placeholder="输入 nhentai 本子号（如 177013）或链接直达导入" autocomplete="off"><button type="button" id="nhentaiSearchBtn" class="subbar-action-btn" onclick="window.app.nhentaiSearch()">搜索本子</button></div>' +
      '<div id="booksSyncBar" class="books-sync-bar"></div>' +
      '<div id="booksSettingsPanel" class="books-settings hidden">' +
      '<h3>nhentai 收藏设置</h3>' +
      '<label>API Key<input id="booksApiKey" type="password" autocomplete="off"></label>' +
      '<label>User Token（可选）<input id="booksUserToken" type="password" autocomplete="off"></label>' +
      (isAdmin ? '<label>本地仓库目录<input id="booksRoot" type="text"></label>' +
      '<label>封面目录<input id="booksCoverRoot" type="text"></label>' +
      '<label>代理（可选）<input id="booksProxy" type="text" placeholder="http://127.0.0.1:7890"></label>' +
      '<label>API 地址<input id="booksBase" type="text"></label>' : '') +
      '<label class="books-check"><input id="booksAutoDownload" type="checkbox"> 同步时自动下载缺失本子为 zip</label>' +
      '<div class="books-settings-actions"><button class="btn-primary" onclick="window.app.booksSaveSettings()">保存</button></div>' +
      '<p class="books-hint">API Key / Token 只保存在本机 sqlite 配置中，不会上传到 GitHub。API v2 的 API Key 可在 nhentai 账号设置中创建。</p>' +
      '</div>' +
      '<div class="books-grid" id="booksGrid">' + booksSkeletonHtml() + '</div>' +
      '<div id="booksLoadHint" class="books-load-hint"></div>' +
      '</div>' + renderFabToolbar('books', BOOK_SORT_OPTIONS, booksState.sort, booksState.sortDir);
    content.scrollTop = 0;
    booksState.offset = 0;
    booksState.total = 0;
    booksState.listLoaded = false;
    updateSortFabVisibility(0);
    updateBooksSyncBtnState();
    if (!booksState.scrollBound) {
      booksState.scrollBound = true;
      content.addEventListener('scroll', booksHandleScroll, { passive: true });
    }
    var nhentaiInput = document.getElementById('nhentaiSearchInput');
    if (nhentaiInput) nhentaiInput.addEventListener('keydown', function(e) {
      if (e.key === 'Enter') { e.preventDefault(); self.nhentaiSearch(); }
    });
    if (!restore) {
      booksApi('/settings').then(function(s) {
        booksState.settings = s;
        updateBooksSyncBtnState();
        refreshBooksEmptyState();
      }).catch(function() {});
      loadBooksList(false);
      return;
    }
    try { booksState.settings = await booksApi('/settings'); } catch (e) {}
    updateBooksSyncBtnState();
    await loadBooksList(false);
    if (restore) {
      var wanted = Math.max(0, Number(restore.offset) || 0);
      while (booksState.offset < wanted && booksState.offset < booksState.total) {
        await loadBooksList(true);
      }
      var applyBooksRestore = function() {
        var anchor = restore.anchorId && content.querySelector('.book-card[data-book-id="' + restore.anchorId + '"]');
        if (anchor) {
          var delta = (anchor.getBoundingClientRect().top - content.getBoundingClientRect().top) - (Number(restore.anchorOffset) || 0);
          content.scrollTop += delta;
        } else {
          content.scrollTop = Number(restore.scrollTop) || 0;
        }
        syncTopbarScrollPosition();
      };
      requestAnimationFrame(applyBooksRestore);
      [300, 800, 1600].forEach(function(ms) { setTimeout(applyBooksRestore, ms); });
    }
    booksApi('/sync/status').then(function(s) {
      if (s.state === 'running') {
        renderBooksSync(s);
        booksState.syncTimer = setTimeout(booksPollSync, 1000);
      } else {
        // The backend retains the last finished job; opening the page later must
        // not resurrect a stale “同步完成” notice.
        hideBooksSync();
      }
    }).catch(function() {});
  }

  async function showBookDetailPage(id) {
    setPageTitle('本子');
    var content = document.getElementById('content');
    content.innerHTML = '<div class="loading">加载本子…</div>';
    try {
      var book = await booksApi('/' + id);
      var tagSections = bookTagSectionsHtml(book.tags);
      var coverUrl = withHelperToken(booksEndpoint('/' + book.id + '/cover'));
      var previewHtml = '';
      if (book.readable) {
        var thumbs = '';
        for (var pi = 1; pi <= book.pages; pi++) {
          thumbs += '<button class="book-preview-item" onclick="window.app.booksOpenReader(' + Number(book.id) + ',' + pi + ')">' +
            '<img loading="lazy" decoding="async" src="' + esc(withHelperToken(booksEndpoint('/' + book.id + '/page/' + pi))) + '" alt="第 ' + pi + ' 页"></button>';
        }
        previewHtml = '<div class="book-preview"><div class="book-preview-head"><h2>预览</h2><span class="book-preview-tip">任意点击开始全屏阅读</span><span class="book-preview-count">' + (book.pages || 0) + ' 页</span></div>' +
          '<div class="books-grid book-preview-grid" id="bookPreviewGrid">' + thumbs + '</div></div>';
      }
      content.innerHTML = '<div class="book-detail fade-in">' +
        '<div class="book-detail-main"><div class="book-detail-cover"><img src="' + esc(coverUrl) + '" alt="" onload="this.parentElement.classList.toggle(\'cover-wide\', this.naturalWidth > this.naturalHeight)"></div>' +
        '<div class="book-detail-info"><h1 class="book-detail-title">' + esc(book.title || '') + '</h1>' +
        '<p class="books-sub">#' + Number(book.id) + ' · ' + (book.pages || 0) + ' 页 · ' +
        '<a class="tg-source-link" href="https://nhentai.net/g/' + Number(book.id) + '/" target="_blank" rel="noopener noreferrer">打开 nhentai 原帖</a></p>' +
        tagSections +
        (book.readable ? '' : '<div class="book-detail-actions">' +
        '<button class="btn-secondary" id="bookDownloadBtn" onclick="window.app.booksDownload(' + Number(book.id) + ')">下载缺失本子</button>' +
        '</div><p class="books-hint">点击下载会保存为 zip 并解压到本地仓库。</p>') +
        '</div></div>' + previewHtml + '</div>';
      applyWorkCoverColor(coverUrl, '.book-detail');
      bindBookPreviewGrid('bookPreviewGrid');
    } catch (err) {
      content.innerHTML = '<div class="books-empty">加载失败：' + esc(err.message || '未知错误') + '</div>';
    }
  }

  function bookReaderPagesHtml(count, urlFor) {
    var html = '';
    for (var n = 1; n <= count; n++) {
      html += '<img class="book-reader-page" data-page="' + n + '" loading="lazy" decoding="async" onload="window.app.booksReaderPageLoaded(this)" onerror="this.classList.add(\'is-loaded\')" src="' +
        esc(withHelperToken(urlFor(n))) + '" alt="第 ' + n + ' 页">';
    }
    return html;
  }

  function bookReaderUpdate() {
    if (!bookReaderState) return;
    var counter = document.getElementById('bookReaderCounter');
    if (counter) counter.textContent = (bookReaderState.index + 1) + ' / ' + bookReaderState.pages;
    var prev = document.getElementById('bookReaderPrev');
    var next = document.getElementById('bookReaderNext');
    if (prev) prev.disabled = bookReaderState.index <= 0;
    if (next) next.disabled = bookReaderState.index >= bookReaderState.pages - 1;
  }

  function bookReaderTopDockInset() {
    var reader = document.querySelector('.book-reader');
    if (!reader || reader.classList.contains('reader-docks-hidden')) return 0;
    var topDock = document.querySelector('.book-reader-bar-dock');
    return topDock ? Math.max(0, topDock.getBoundingClientRect().height) : 0;
  }

  function bookReaderScrollToPage(index, smooth) {
    if (!bookReaderState) return;
    bookReaderProgrammaticScrollUntil = Date.now() + (smooth ? 900 : 300);
    index = Math.max(0, Math.min(bookReaderState.pages - 1, Number(index) || 0));
    bookReaderState.index = index;
    if (smooth && bookReaderOrientationFrozen) bookReaderOrientationAnchor = index;
    var stage = document.querySelector('.book-reader-stage');
    var pages = document.getElementById('bookReaderPages');
    var target = pages && pages.children[index];
    if (stage && target) {
      var top = target.getBoundingClientRect().top - stage.getBoundingClientRect().top + stage.scrollTop;
      var topInset = bookReaderTopDockInset();
      if (topInset) top = Math.max(0, top - topInset);
      if (stage.scrollTo) stage.scrollTo({ top: Math.max(0, top), behavior: smooth ? 'smooth' : 'auto' });
      else stage.scrollTop = Math.max(0, top);
    }
    bookReaderUpdate();
  }

  function bookReaderBindScroll() {
    var stage = document.querySelector('.book-reader-stage');
    var pages = document.getElementById('bookReaderPages');
    if (!stage || !pages) return;
    if (bookReaderOrientationTimer) { clearTimeout(bookReaderOrientationTimer); bookReaderOrientationTimer = 0; }
    if (bookReaderRotationSettleTimer) { clearTimeout(bookReaderRotationSettleTimer); bookReaderRotationSettleTimer = 0; }
    bookReaderOrientationAnchor = -1;
    bookReaderOrientationFrozen = false;
    bookReaderExpectedOrientation = '';
    bookReaderOrientationSignalAt = 0;
    bookReaderDockShift = 0;
    if (bookReaderDockRaf) { cancelAnimationFrame(bookReaderDockRaf); bookReaderDockRaf = 0; }
    updateBookReaderDockInsets();
    if (bookReaderInitialAlignRaf) { cancelAnimationFrame(bookReaderInitialAlignRaf); bookReaderInitialAlignRaf = 0; }
    bookReaderUserInteracted = false;
    bookReaderInitialAlignIndex = bookReaderState ? bookReaderState.index : -1;
    var reader = document.querySelector('.book-reader');
    if (reader) {
      var cancelInitialAlign = function() {
        bookReaderUserInteracted = true;
        bookReaderInitialAlignIndex = -1;
      };
      ['touchstart', 'pointerdown', 'wheel'].forEach(function(ev) {
        reader.addEventListener(ev, cancelInitialAlign, { passive: true });
      });
    }
    if (bookReaderInitialAlignIndex >= 0) {
      setTimeout(function() {
        if (!bookReaderState || bookReaderUserInteracted || bookReaderInitialAlignIndex < 0) return;
        if (!document.getElementById('bookReaderPages')) return;
        bookReaderScrollToPage(bookReaderInitialAlignIndex, false);
      }, 220);
    }
    var raf = 0;
    var lastScrollTop = stage.scrollTop;
    var scrollDir = 0;
    var scrollDistance = 0;
    var update = function() {
      raf = 0;
      if (!bookReaderState || !stage.isConnected) return;
      if (!bookReaderOrientationTimer && !bookReaderRotationSettleTimer && !bookReaderOrientationFrozen && Date.now() >= bookReaderProgrammaticScrollUntil) {
        var stageTop = stage.getBoundingClientRect().top - (bookReaderDockShift || 0);
        var topInset = bookReaderTopDockInset();
        var probe = stageTop + Math.max(Math.min(80, stage.clientHeight * 0.25), topInset + 24);
        probe = Math.min(probe, stageTop + stage.clientHeight - 4);
        var items = pages.querySelectorAll('.book-reader-page');
        var index = 0;
        for (var i = 0; i < items.length; i++) {
          if (items[i].getBoundingClientRect().top <= probe) index = i;
          else break;
        }
        if (index !== bookReaderState.index) {
          bookReaderState.index = index;
          bookReaderUpdate();
        }
      }
      var currentTop = stage.scrollTop;
      var delta = currentTop - lastScrollTop;
      lastScrollTop = currentTop;
      if (Date.now() < bookReaderProgrammaticScrollUntil) {
        scrollDir = 0;
        scrollDistance = 0;
        return;
      }
      if (Math.abs(delta) < 1) return;
      if ((delta > 0 && scrollDir < 0) || (delta < 0 && scrollDir > 0)) {
        scrollDir = 0;
        scrollDistance = 0;
      }
      scrollDir = delta > 0 ? 1 : -1;
      scrollDistance += Math.abs(delta);
      if (scrollDistance < 4) return;
      scrollDistance = 0;
      setBookReaderDocksHidden(scrollDir > 0);
    };
    stage.addEventListener('scroll', function() {
      if (!raf) raf = requestAnimationFrame(update);
    }, { passive: true });
  }

  function setBookReaderZoomViewport(enabled) {
    if (!enabled && bookReaderSingleTapTimer) {
      clearTimeout(bookReaderSingleTapTimer);
      bookReaderSingleTapTimer = 0;
    }
    var meta = document.querySelector('meta[name="viewport"]');
    if (!meta) return;
    meta.setAttribute('content', enabled
      ? 'width=device-width,initial-scale=1,minimum-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover'
      : 'width=device-width,initial-scale=1,minimum-scale=1,viewport-fit=cover');
  }

  function updateBookReaderDockInsets() {
    var pages = document.getElementById('bookReaderPages');
    if (!pages) return;
    var topDock = document.querySelector('.book-reader-bar-dock');
    var footerDock = document.querySelector('.book-reader-footer-dock');
    if (topDock) pages.style.setProperty('--reader-dock-top', topDock.getBoundingClientRect().height + 'px');
    if (footerDock) pages.style.setProperty('--reader-dock-bottom', footerDock.getBoundingClientRect().height + 'px');
  }

  function setBookReaderDocksHidden(hidden, immediate) {
    var reader = document.querySelector('.book-reader');
    if (!reader) return;
    var next = !!hidden;
    var pages = document.getElementById('bookReaderPages');
    var currentlyHidden = reader.classList.contains('reader-docks-hidden');
    if (currentlyHidden === next && !immediate) return;
    if (bookReaderDockRaf) { cancelAnimationFrame(bookReaderDockRaf); bookReaderDockRaf = 0; }
    bookReaderDockShift = 0;
    if (pages) pages.style.removeProperty('transform');
    if (immediate) {
      reader.classList.add('reader-docks-instant');
      reader.classList.toggle('reader-docks-hidden', next);
      reader.getBoundingClientRect();
      requestAnimationFrame(function() { reader.classList.remove('reader-docks-instant'); });
      return;
    }
    reader.classList.toggle('reader-docks-hidden', next);
  }

  function bookReaderApplyZoom(nextZoom, anchorX, anchorY, skipScroll) {
    if (!bookReaderState) return;
    var stage = document.querySelector('.book-reader-stage');
    var pages = document.getElementById('bookReaderPages');
    if (!stage || !pages) return;
    var zoom = Number(nextZoom) || 1;
    zoom = Math.max(BOOK_READER_ZOOM_MIN, Math.min(BOOK_READER_ZOOM_MAX, zoom));
    var label = document.getElementById('bookReaderZoomLabel');
    var current = Number(bookReaderState.zoom) || 1;
    if (Math.abs(zoom - current) < 0.001) {
      if (label) label.textContent = Math.round(zoom * 100) + '%';
      return;
    }
    var ax = typeof anchorX === 'number' ? anchorX : stage.clientWidth / 2;
    var ay = typeof anchorY === 'number' ? anchorY : stage.clientHeight / 2;
    var oldW = pages.offsetWidth || 1;
    var oldH = pages.offsetHeight || 1;
    var ratioX = (stage.scrollLeft + ax - pages.offsetLeft) / oldW;
    var ratioY = (stage.scrollTop + ay - pages.offsetTop) / oldH;
    bookReaderState.zoom = zoom;
    bookReaderProgrammaticScrollUntil = Date.now() + 250;
    pages.style.width = (zoom * 100) + '%';
    if (label) label.textContent = Math.round(zoom * 100) + '%';
    if (skipScroll) return;
    var newW = pages.offsetWidth || 1;
    var newH = pages.offsetHeight || 1;
    var targetLeft = pages.offsetLeft + ratioX * newW - ax;
    var targetTop = pages.offsetTop + ratioY * newH - ay;
    var maxLeft = Math.max(0, stage.scrollWidth - stage.clientWidth);
    var maxTop = Math.max(0, stage.scrollHeight - stage.clientHeight);
    stage.scrollLeft = Math.max(0, Math.min(maxLeft, targetLeft));
    stage.scrollTop = Math.max(0, Math.min(maxTop, targetTop));
  }
  self.booksReaderZoomIn = function() {
    if (!bookReaderState) return;
    bookReaderApplyZoom((Number(bookReaderState.zoom) || 1) + 0.1);
  };
  self.booksReaderZoomOut = function() {
    if (!bookReaderState) return;
    bookReaderApplyZoom((Number(bookReaderState.zoom) || 1) - 0.1);
  };
  self.booksReaderZoomReset = function() {
    if (!bookReaderState) return;
    bookReaderApplyZoom(1);
  };

  function booksReaderMarkLoadedImages() {
    document.querySelectorAll('.book-reader-page').forEach(function(img) {
      if (img.complete && img.naturalWidth) img.classList.add('is-loaded');
    });
  }

  self.booksReaderPageLoaded = function(img) {
    if (!img) return;
    img.classList.add('is-loaded');
    if (bookReaderOrientationFrozen && bookReaderOrientationAnchor >= 0) {
      requestAnimationFrame(function() {
        if (bookReaderOrientationFrozen && bookReaderOrientationAnchor >= 0) {
          applyBookReaderOrientationFit(bookReaderOrientationAnchor);
        }
      });
      return;
    }
    if (!bookReaderState || bookReaderUserInteracted || bookReaderInitialAlignIndex < 0) return;
    if (bookReaderInitialAlignRaf) cancelAnimationFrame(bookReaderInitialAlignRaf);
    bookReaderInitialAlignRaf = requestAnimationFrame(function() {
      bookReaderInitialAlignRaf = 0;
      if (!bookReaderState || bookReaderUserInteracted || bookReaderInitialAlignIndex < 0) return;
      if (!document.getElementById('bookReaderPages')) return;
      bookReaderScrollToPage(bookReaderInitialAlignIndex, false);
    });
  };

  function booksReaderBindPinchZoom() {
    var stage = document.querySelector('.book-reader-stage');
    if (!stage) return;
    var pinch = null;
    var touchDistance = function(a, b) {
      var dx = a.clientX - b.clientX;
      var dy = a.clientY - b.clientY;
      return Math.sqrt(dx * dx + dy * dy) || 1;
    };
    stage.addEventListener('touchstart', function(e) {
      if (!e.touches || e.touches.length !== 2) return;
      var t1 = e.touches[0], t2 = e.touches[1];
      var rect = stage.getBoundingClientRect();
      pinch = {
        dist: touchDistance(t1, t2),
        zoom: Number(bookReaderState && bookReaderState.zoom) || 1,
        ax: (t1.clientX + t2.clientX) / 2 - rect.left,
        ay: (t1.clientY + t2.clientY) / 2 - rect.top,
      };
      bookReaderSuppressTapUntil = Date.now() + 400;
      if (e.cancelable) e.preventDefault();
    }, { passive: false });
    stage.addEventListener('touchmove', function(e) {
      if (!pinch || !e.touches || e.touches.length < 2) return;
      var t1 = e.touches[0], t2 = e.touches[1];
      if (e.cancelable) e.preventDefault();
      bookReaderSuppressTapUntil = Date.now() + 250;
      bookReaderApplyZoom(pinch.zoom * (touchDistance(t1, t2) / pinch.dist), pinch.ax, pinch.ay);
    }, { passive: false });
    var endPinch = function(e) {
      if (!pinch) return;
      if (!e.touches || e.touches.length < 2) {
        pinch = null;
        bookReaderSuppressTapUntil = Date.now() + 300;
      }
    };
    stage.addEventListener('touchend', endPinch, { passive: true });
    stage.addEventListener('touchcancel', endPinch, { passive: true });
    stage.addEventListener('dblclick', function(e) { e.preventDefault(); }, { passive: false });
  }

  function getBookReaderAngle() {
    var raw = 0;
    if (window.screen && screen.orientation && typeof screen.orientation.angle === 'number') {
      raw = screen.orientation.angle;
    } else if (typeof window.orientation === 'number') {
      raw = window.orientation;
    }
    return ((Math.round(raw) % 360) + 360) % 360;
  }

  function getBookReaderViewportOrientation() {
    var vv = window.visualViewport;
    var w = (vv && vv.width) ? vv.width : window.innerWidth;
    var h = (vv && vv.height) ? vv.height : window.innerHeight;
    return w > h ? 'landscape' : 'portrait';
  }

  function applyBookReaderOrientationFit(anchorIndex) {
    if (!bookReaderState) return;
    var reader = document.querySelector('.book-reader');
    var stage = document.querySelector('.book-reader-stage');
    var pages = document.getElementById('bookReaderPages');
    if (!reader || !stage || !pages) return;
    var finalOrientation = getBookReaderViewportOrientation();
    bookReaderState.orientation = finalOrientation;
    bookReaderState.angle = getBookReaderAngle();
    bookReaderState.lastW = window.innerWidth;
    bookReaderState.lastH = window.innerHeight;
    var idx = (typeof anchorIndex === 'number' && anchorIndex >= 0) ? anchorIndex : bookReaderState.index;
    idx = Math.max(0, Math.min(Math.max(0, bookReaderState.pages - 1), idx));
    var hideInLandscape = finalOrientation === 'landscape';
    setBookReaderDocksHidden(hideInLandscape, true);
    updateBookReaderDockInsets();
    var img = pages.children[idx] || pages.children[bookReaderState.index] || pages.children[0];
    var cs = getComputedStyle(stage);
    var padL = parseFloat(cs.paddingLeft) || 0;
    var padR = parseFloat(cs.paddingRight) || 0;
    var baseWidth = Math.max(1, stage.clientWidth - padL - padR);
    var targetZoom = 1;
    if (hideInLandscape && img && img.naturalWidth > 0 && img.naturalHeight > 0) {
      targetZoom = (reader.clientHeight * img.naturalWidth) / (baseWidth * img.naturalHeight);
      targetZoom = Math.max(BOOK_READER_ZOOM_MIN, Math.min(1, targetZoom));
    }
    bookReaderApplyZoom(targetZoom, undefined, undefined, true);
    stage.scrollLeft = 0;
    bookReaderScrollToPage(idx, false);
    bookReaderProgrammaticScrollUntil = Date.now() + 500;
  }

  function bookReaderFreezeOrientationAnchor() {
    if (!bookReaderState || !document.querySelector('.book-reader')) return;
    if (bookReaderOrientationAnchor < 0) bookReaderOrientationAnchor = bookReaderState.index;
    bookReaderOrientationFrozen = true;
    var reader = document.querySelector('.book-reader');
    if (reader) reader.classList.add('reader-rotating');
    bookReaderProgrammaticScrollUntil = Date.now() + 1500;
    bookReaderUserInteracted = true;
    bookReaderInitialAlignIndex = -1;
    if (bookReaderInitialAlignRaf) {
      cancelAnimationFrame(bookReaderInitialAlignRaf);
      bookReaderInitialAlignRaf = 0;
    }
  }

  function bookReaderScheduleRotationSettle(delayMs) {
    if (bookReaderRotationSettleTimer) clearTimeout(bookReaderRotationSettleTimer);
    bookReaderRotationSettleTimer = setTimeout(function() {
      bookReaderRotationSettleTimer = 0;
      if (!bookReaderState || !document.querySelector('.book-reader')) {
        bookReaderOrientationAnchor = -1;
        bookReaderOrientationFrozen = false;
        bookReaderExpectedOrientation = '';
        return;
      }
      var curOri = getBookReaderViewportOrientation();
      if (bookReaderExpectedOrientation && curOri !== bookReaderExpectedOrientation && (Date.now() - bookReaderOrientationSignalAt < 900)) {
        bookReaderScheduleRotationSettle(120);
        return;
      }
      applyBookReaderOrientationFit(bookReaderOrientationAnchor);
      bookReaderExpectedOrientation = '';
      requestAnimationFrame(function() {
        var reader = document.querySelector('.book-reader');
        if (reader) reader.classList.remove('reader-rotating');
        bookReaderOrientationAnchor = -1;
        bookReaderOrientationFrozen = false;
        bookReaderProgrammaticScrollUntil = Date.now() + 350;
      });
    }, delayMs || 450);
  }

  function bookReaderOnOrientationSignal() {
    if (!bookReaderState || !document.querySelector('.book-reader')) return;
    bookReaderFreezeOrientationAnchor();
    bookReaderOrientationSignalAt = Date.now();
    var angle = getBookReaderAngle();
    if (angle === 90 || angle === 270) bookReaderExpectedOrientation = 'landscape';
    else if (angle === 0 || angle === 180) bookReaderExpectedOrientation = 'portrait';
    else bookReaderExpectedOrientation = '';
    if (bookReaderExpectedOrientation && getBookReaderViewportOrientation() === bookReaderExpectedOrientation) {
      bookReaderHandleViewportResize(true);
    }
    bookReaderScheduleRotationSettle(480);
    setTimeout(function() { bookReaderHandleViewportResize(); }, 120);
    setTimeout(function() { bookReaderHandleViewportResize(); }, 280);
  }

  function bookReaderHandleViewportResize(force) {
    if (!bookReaderState) return;
    if (!document.querySelector('.book-reader')) return;
    var orientation = getBookReaderViewportOrientation();
    var angle = getBookReaderAngle();
    var timerPending = !!bookReaderOrientationTimer;
    var orientationChanged = bookReaderState.orientation !== orientation;
    var angleChanged = bookReaderState.angle !== undefined && bookReaderState.angle !== angle;
    var sizeChangedWhileFrozen = bookReaderOrientationFrozen && (
      Math.abs((window.innerWidth || 0) - (bookReaderState.lastW || 0)) > 1 ||
      Math.abs((window.innerHeight || 0) - (bookReaderState.lastH || 0)) > 1
    );
    if (force !== true && !orientationChanged && !angleChanged && !sizeChangedWhileFrozen && !timerPending) return;
    if (force !== true) bookReaderFreezeOrientationAnchor();
    else if (bookReaderOrientationAnchor < 0) bookReaderOrientationAnchor = bookReaderState.index;
    if (force !== true && bookReaderExpectedOrientation && orientation !== bookReaderExpectedOrientation && (Date.now() - bookReaderOrientationSignalAt < 700)) {
      bookReaderScheduleRotationSettle(480);
      return;
    }
    bookReaderExpectedOrientation = '';
    if (bookReaderOrientationTimer) clearTimeout(bookReaderOrientationTimer);
    if (bookReaderOrientationFitTimer) {
      clearTimeout(bookReaderOrientationFitTimer);
      bookReaderOrientationFitTimer = 0;
    }
    applyBookReaderOrientationFit(bookReaderOrientationAnchor);
    bookReaderOrientationTimer = setTimeout(function() {
      bookReaderOrientationTimer = 0;
      if (!bookReaderState || !document.querySelector('.book-reader')) return;
      applyBookReaderOrientationFit(bookReaderOrientationAnchor);
    }, 60);
    bookReaderScheduleRotationSettle(450);
  }
  window.addEventListener('resize', function() { bookReaderHandleViewportResize(); });
  window.addEventListener('orientationchange', bookReaderOnOrientationSignal);
  if (window.visualViewport && window.visualViewport.addEventListener) {
    window.visualViewport.addEventListener('resize', function() {
      if (bookReaderOrientationFrozen) bookReaderHandleViewportResize();
    });
  }
  if (screen.orientation && screen.orientation.addEventListener) {
    screen.orientation.addEventListener('change', bookReaderOnOrientationSignal);
  }

  self.booksReaderPrev = function() {
    if (!bookReaderState || bookReaderState.index <= 0) return;
    bookReaderScrollToPage(bookReaderState.index - 1, true);
  };
  self.booksReaderNext = function() {
    if (!bookReaderState || bookReaderState.index >= bookReaderState.pages - 1) return;
    bookReaderScrollToPage(bookReaderState.index + 1, true);
  };
  self.booksOpenReader = function(id, page) {
    navigate('/books/' + Number(id) + '/read' + (page ? '?page=' + Number(page) : ''));
  };
  self.booksReaderClick = function(e) {
    if (bookReaderDragged) { bookReaderDragged = false; return; }
    if (Date.now() < bookReaderSuppressTapUntil) return;
    if (!bookReaderState) return;
    var rect = e.currentTarget.getBoundingClientRect();
    var ax = e.clientX - rect.left;
    var ay = e.clientY - rect.top;
    var ratio = rect.width > 0 ? ax / rect.width : 0.5;
    if (ratio < 0.28) {
      if (bookReaderSingleTapTimer) { clearTimeout(bookReaderSingleTapTimer); bookReaderSingleTapTimer = 0; }
      self.booksReaderPrev();
      return;
    }
    if (ratio > 0.72) {
      if (bookReaderSingleTapTimer) { clearTimeout(bookReaderSingleTapTimer); bookReaderSingleTapTimer = 0; }
      self.booksReaderNext();
      return;
    }
    var now = Date.now();
    if (bookReaderSingleTapTimer && (now - bookReaderLastCenterTap < 280) && Math.hypot(ax - bookReaderLastTapX, ay - bookReaderLastTapY) < 40) {
      clearTimeout(bookReaderSingleTapTimer);
      bookReaderSingleTapTimer = 0;
      bookReaderLastCenterTap = 0;
      var curZ = Number(bookReaderState.zoom) || 1;
      bookReaderApplyZoom(curZ > 1.05 ? 1 : 2, ax, ay);
      return;
    }
    bookReaderLastCenterTap = now;
    bookReaderLastTapX = ax;
    bookReaderLastTapY = ay;
    if (bookReaderSingleTapTimer) clearTimeout(bookReaderSingleTapTimer);
    bookReaderSingleTapTimer = setTimeout(function() {
      bookReaderSingleTapTimer = 0;
      if (!bookReaderState) return;
      if (ax < rect.width / 2) self.booksReaderPrev();
      else self.booksReaderNext();
    }, 240);
  };

  function booksReaderBindDrag() {
    var stage = document.querySelector('.book-reader-stage');
    if (!stage) return;
    var drag = null;
    stage.addEventListener('pointerdown', function(e) {
      if (e.pointerType !== 'mouse' || e.button !== 0) return;
      bookReaderDragged = false;
      drag = { x: e.clientX, y: e.clientY, left: stage.scrollLeft, top: stage.scrollTop, moved: false };
      try { stage.setPointerCapture(e.pointerId); } catch (err) {}
      stage.classList.add('dragging');
    });
    stage.addEventListener('pointermove', function(e) {
      if (!drag) return;
      var dx = e.clientX - drag.x;
      var dy = e.clientY - drag.y;
      if (Math.abs(dx) > 4 || Math.abs(dy) > 4) drag.moved = true;
      if (drag.moved) {
        stage.scrollLeft = drag.left - dx;
        stage.scrollTop = drag.top - dy;
      }
    });
    function endDrag(e) {
      if (!drag) return;
      var moved = drag.moved;
      drag = null;
      try { stage.releasePointerCapture(e.pointerId); } catch (err) {}
      stage.classList.remove('dragging');
      if (moved) {
        bookReaderDragged = true;
        setTimeout(function() { bookReaderDragged = false; }, 80);
      }
    }
    stage.addEventListener('pointerup', endDrag);
    stage.addEventListener('pointercancel', endDrag);

  }

  async function showBookReaderPage(id) {
    setPageTitle('阅读');
    var content = document.getElementById('content');
    content.innerHTML = '<div class="loading">加载阅读器…</div>';
    try {
      var book = await booksApi('/' + id);
      if (!book.readable) { content.innerHTML = '<div class="books-empty">还没有下载整本，请先返回本子详情下载。</div>'; return; }
      var readerParams = new URLSearchParams(location.search);
      var startPage = Math.max(1, Math.min(Number(book.pages || 1), Number(readerParams.get('page')) || 1));
      bookReaderState = { id: Number(id), index: startPage - 1, pages: Number(book.pages || 0), zoom: 1, orientation: getBookReaderViewportOrientation(), angle: getBookReaderAngle(), lastW: window.innerWidth, lastH: window.innerHeight };
      content.classList.add('reading-active');
      var pageImages = bookReaderPagesHtml(bookReaderState.pages, function(page) {
        return booksEndpoint('/' + Number(id) + '/page/' + page);
      });
      content.innerHTML = '<div class="book-reader">' +
        '<div class="book-reader-bar-dock"><div class="book-reader-bar"><button class="book-back" onclick="window.app.goBack(\'/books/' + Number(id) + '\')">← 返回</button>' +
        '<span id="bookReaderCounter">' + startPage + ' / ' + bookReaderState.pages + '</span>' +
        '<span class="book-reader-title">' + esc(book.title || '') + '</span>' +
        '<div class="book-reader-zoom"><button type="button" onclick="window.app.booksReaderZoomOut()" aria-label="缩小">−</button><span id="bookReaderZoomLabel">100%</span><button type="button" onclick="window.app.booksReaderZoomIn()" aria-label="放大">＋</button><button type="button" class="book-reader-zoom-reset" onclick="window.app.booksReaderZoomReset()" aria-label="还原大小" title="还原大小（100%）">还原</button></div>' +
        '</div></div>' +
        '<div class="book-reader-stage" onclick="window.app.booksReaderClick(event)"><div class="book-reader-pages" id="bookReaderPages">' + pageImages + '</div></div>' +
        '<div class="book-reader-footer-dock"><div class="book-reader-footer">' +
        '<button id="bookReaderPrev" onclick="window.app.booksReaderPrev()">← 上一页</button>' +
        '<button id="bookReaderBack" onclick="window.app.goBack(\'/books/' + Number(id) + '\')">返回详情</button>' +
        '<button id="bookReaderNext" onclick="window.app.booksReaderNext()">下一页 →</button>' +
        '</div></div></div>';
      setBookReaderZoomViewport(true);
      booksReaderMarkLoadedImages();
      bookReaderUpdate();
      booksReaderBindDrag();
      booksReaderBindPinchZoom();
      bookReaderBindScroll();
      requestAnimationFrame(function() {
        bookReaderScrollToPage(startPage - 1, false);
        if (bookReaderState && bookReaderState.orientation === 'landscape') bookReaderHandleViewportResize(true);
      });
    } catch (err) {
      content.innerHTML = '<div class="books-empty">加载阅读器失败：' + esc(err.message || '未知错误') + '</div>';
    }
  }

  document.addEventListener('keydown', function(e) {
    if (!bookReaderState || !/^\/(?:books|telegram)\/\d+\/read$/.test(location.pathname)) return;
    var tgt = e.target;
    if (tgt && (tgt.tagName === 'INPUT' || tgt.tagName === 'TEXTAREA' || tgt.tagName === 'SELECT' || tgt.isContentEditable)) return;
    if (e.key === 'ArrowLeft') { e.preventDefault(); self.booksReaderPrev(); }
    if (e.key === 'ArrowRight') { e.preventDefault(); self.booksReaderNext(); }
  });

  // ==================== Telegram 本子 ====================
  var tgPollTimer = 0;
  var tgLastState = 'idle';
  var tgStatusData = null;
  var tgBooksCount = 0;
  var tgLoginStage = '';
  var tgLoginDraft = null;
  var tgLoginNotice = '';

  function telegramEndpoint(path) {
    return API.resolveUrl('/api/helper-telegram' + (path || ''));
  }

  function telegramApi(path, options) {
    options = options || {};
    var method = options.method || 'GET';
    var slowTimeout = method !== 'GET' ? 45000 : 0;
    return helperFetchWithRetry(function() { return telegramEndpoint(path); }, {
      method: method,
      headers: (function() {
        var h = { 'Content-Type': 'application/json' };
        var token = API.getToken();
        if (token) h.Authorization = 'Bearer ' + token;
        return h;
      })(),
      body: options.body ? JSON.stringify(options.body) : undefined,
      cache: 'no-store',
    }, slowTimeout).then(function(res) {
      return res.json().catch(function() { return {}; }).then(function(data) {
        if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
        return data;
      });
    });
  }

  function telegramTagsEndpoint(path) {
    return API.resolveUrl('/api/helper-telegram-tags' + (path || ''));
  }

  function telegramTagsApi(path, options) {
    options = options || {};
    return helperFetchWithRetry(function() { return telegramTagsEndpoint(path); }, {
      method: options.method || 'GET',
      headers: (function() {
        var h = { 'Content-Type': 'application/json' };
        var token = API.getToken();
        if (token) h.Authorization = 'Bearer ' + token;
        return h;
      })(),
      body: options.body ? JSON.stringify(options.body) : undefined,
      cache: 'no-store',
    }).then(function(res) {
      return res.json().catch(function() { return {}; }).then(function(data) {
        if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
        return data;
      });
    });
  }

  var TELEGRAM_TAG_LABELS = {
    language: '语言', parody: '原作', character: '角色', artist: '艺术家',
    group: '团队', female: '女性', male: '男性', mixed: '混合', other: '其他',
    tag: '标签', series: '系列'
  };
  var TELEGRAM_TAG_ORDER = ['language', 'parody', 'character', 'artist', 'group', 'female', 'male', 'mixed', 'other', 'tag', 'series'];

  function telegramTagButton(tag) {
    return '<button type="button" class="book-tag book-tag-clickable" data-tg-tag-canonical="' + esc(tag.canonical || '') +
      '" data-tg-tag-name="' + esc(tag.name || '') + '" data-tg-tag-type="' + esc(tag.type || 'tag') +
      '" onclick="event.stopPropagation();window.app.telegramTagClick(this)"><span class="book-tag-name">' +
      esc(tag.name || '') + '</span></button>';
  }

  function telegramTagSectionsHtml(allTags) {
    var tags = Array.isArray(allTags) ? allTags : [];
    if (!tags.length) return '';
    return '<div class="book-tag-sections">' + TELEGRAM_TAG_ORDER.map(function(type) {
      var group = tags.filter(function(t) { return t && (t.type || 'tag') === type; });
      if (!group.length) return '';
      return '<section class="book-tag-section"><span class="book-tag-label">' + esc(TELEGRAM_TAG_LABELS[type] || '标签') +
        '：</span><div class="book-detail-tags">' + group.map(telegramTagButton).join('') + '</div></section>';
    }).join('') + '</div>';
  }

  self.telegramTagClick = function(el) {
    if (!el) return;
    var canonical = el.getAttribute('data-tg-tag-canonical') || '';
    if (!canonical) return;
    var query = new URLSearchParams();
    query.set('name', el.getAttribute('data-tg-tag-name') || canonical);
    query.set('type', el.getAttribute('data-tg-tag-type') || 'tag');
    navigate('/telegram/tag/' + encodeURIComponent(canonical) + '?' + query.toString());
  };

  async function showTelegramTagSearchPage(canonical) {
    setPageTitle('搜索结果');
    var content = document.getElementById('content');
    var params = new URLSearchParams(location.search);
    var tagName = params.get('name') || canonical;
    var tagType = params.get('type') || 'tag';
    var kindLabel = TELEGRAM_TAG_LABELS[tagType] || '标签';
    content.innerHTML = '<div class="loading">搜索 TG 本子标签…</div>';
    try {
      var data = await telegramTagsApi('/search?tag=' + encodeURIComponent(canonical) + '&limit=100');
      var books = data.books || [];
      var total = data.total || books.length;
      content.innerHTML = '<div class="tag-search-page fade-in">' +
        '<div class="tag-search-hero"><div class="tag-search-main">' +
        '<div class="tag-search-kicker"><span class="material-symbols-rounded">search</span><span>TG 本子搜索结果</span></div>' +
        '<h1 class="tag-search-title"><span class="tag-search-kind">' + esc(kindLabel) + '</span><span class="tag-search-value">' + esc(tagName) + '</span></h1>' +
        '<p class="tag-search-count">找到 ' + total.toLocaleString() + ' 本 TG 本子</p>' +
        '</div><button type="button" class="tag-search-back" onclick="history.back()"><span class="material-symbols-rounded">arrow_back</span>返回</button></div>' +
        (books.length ? '<div class="books-grid" id="tgTagBooksGrid"></div>' : '<div class="global-empty">没有找到使用这个标签的 TG 本子</div>') +
        (total > books.length ? '<p class="books-hint">当前显示前 ' + books.length + ' 本</p>' : '') +
        '</div>';
      content.scrollTop = 0;
      if (books.length) {
        var grid = document.getElementById('tgTagBooksGrid');
        var state = { cards: books.map(telegramCardElement) };
        bookMasonryStates.set(grid, state);
        await renderBookMasonry(grid, true);
      }
    } catch (err) {
      content.innerHTML = '<div class="error">搜索失败: ' + esc(err.message || '未知错误') + '</div>';
    }
  }

  function telegramCardHtml(book) {
    var coverSrc = esc(withHelperToken(telegramEndpoint('/books/' + book.id + '/cover')));
    return '<article class="book-card" data-book-id="' + Number(book.id) + '" onclick="window.app.navigate(\'/telegram/' + Number(book.id) + '\')">' +
      '<div class="book-cover book-cover-pending"><img loading="lazy" decoding="async" data-cover-src="' + coverSrc + '" alt="">' +
      '<span class="book-pages-badge">' + (Number(book.pages) || 0) + ' 页</span></div>' +
      '<div class="book-card-body"><h3 class="book-card-title">' + esc(book.title || ('Telegram #' + book.id)) + '</h3></div></article>';
  }

  function telegramCardElement(book) {
    var holder = document.createElement('div');
    holder.innerHTML = telegramCardHtml(book);
    var card = holder.firstElementChild;
    var img = card && card.querySelector('.book-cover img');
    if (img) { img.loading = 'lazy'; img.decoding = 'async'; }
    return card;
  }

  var savedTgSort = localStorage.getItem('kikoeru-tg-sort');
  var tgSort = TELEGRAM_SORT_OPTIONS.some(function(opt) { return opt.key === savedTgSort; }) ? savedTgSort : 'source_date';
  var savedTgSortDir = localStorage.getItem('kikoeru-tg-sort-dir');
  var tgSortDir = savedTgSortDir === 'asc' || savedTgSortDir === 'desc' ? savedTgSortDir : 'desc';
  var tgRawBooks = [];
  var tgSortedBooks = [];
  var tgRenderedCount = 0;
  var tgAppending = false;
  var tgScrollBound = false;
  var tgBooksLoading = false;
  var tgBooksLoaded = false;
  var tgStatusLoaded = false;
  var TG_PAGE_SIZE = 60;

  function telegramBooksSignature(list) {
    if (!Array.isArray(list) || !list.length) return '0';
    var first = list[0] || {};
    var last = list[list.length - 1] || {};
    return list.length + ':' + (first.id || 0) + ':' + (first.pages || 0) + ':' + (last.id || 0);
  }

  function telegramUpdateLoadHint() {
    var hint = document.getElementById('tgLoadHint');
    if (!hint) return;
    if (!tgBooksCount) { hint.textContent = ''; return; }
    hint.textContent = tgRenderedCount < tgSortedBooks.length ? '继续向下滚动，自动加载更多…' : '已经到底了';
  }

  async function appendMoreTelegramBooks() {
    if (tgAppending || location.pathname !== '/telegram') return;
    var grid = document.getElementById('tgBooksGrid');
    if (!grid || tgRenderedCount >= tgSortedBooks.length) return;
    tgAppending = true;
    try {
      var slice = tgSortedBooks.slice(tgRenderedCount, tgRenderedCount + TG_PAGE_SIZE);
      if (!slice.length) return;
      var newCards = slice.map(telegramCardElement);
      var state = bookMasonryStates.get(grid);
      if (state) {
        state.cards.push.apply(state.cards, newCards);
        var appended = state.rendered && !state.running ? await appendBookCardsToMasonry(grid, newCards) : false;
        if (!appended) await renderBookMasonry(grid, true);
      } else {
        state = { cards: newCards };
        bookMasonryStates.set(grid, state);
        await renderBookMasonry(grid, true);
      }
      tgRenderedCount += slice.length;
      telegramUpdateLoadHint();
    } finally {
      tgAppending = false;
    }
  }

  function telegramHandleScroll() {
    if (location.pathname !== '/telegram' || tgAppending || tgBooksLoading) return;
    if (!tgSortedBooks.length || tgRenderedCount >= tgSortedBooks.length) return;
    var content = document.getElementById('content');
    if (!content || !document.getElementById('tgBooksGrid')) return;
    if (content.scrollHeight - content.scrollTop - content.clientHeight < 800) {
      appendMoreTelegramBooks();
    }
  }

  function sortTelegramBooks(books) {
    var list = (books || []).slice();
    var dir = tgSortDir === 'asc' ? 1 : -1;
    list.sort(function(a, b) {
      var diff = 0;
      if (tgSort === 'pages') {
        diff = (Number(a.pages) || 0) - (Number(b.pages) || 0);
      } else if (tgSort === 'title') {
        diff = String(a.title || '').localeCompare(String(b.title || ''), undefined, { numeric: true, sensitivity: 'base' });
      } else if (tgSort === 'created_at') {
        diff = (Number(a.created_at) || 0) - (Number(b.created_at) || 0);
      } else if (tgSort === 'id') {
        diff = (Number(a.id) || 0) - (Number(b.id) || 0);
      } else {
        diff = (Number(a.source_date || a.created_at) || 0) - (Number(b.source_date || b.created_at) || 0);
      }
      return diff * dir || ((Number(b.id) || 0) - (Number(a.id) || 0));
    });
    return list;
  }

  async function renderTelegramBooksFromCache(minCount) {
    var grid = document.getElementById('tgBooksGrid');
    if (!grid) return;
    tgSortedBooks = sortTelegramBooks(tgRawBooks);
    tgBooksCount = tgSortedBooks.length;
    var tgCount = document.getElementById('tgCount');
    if (tgCount) tgCount.textContent = String(tgBooksCount);
    updateSortFabVisibility(tgBooksCount);
    if (!tgBooksCount) {
      tgRenderedCount = 0;
      bookMasonryStates.delete(grid);
      if (tgStatusLoaded && tgStatusData && tgStatusData.loggedIn) {
        grid.innerHTML = '';
      } else if (tgStatusLoaded) {
        grid.innerHTML = '';
      }
      telegramUpdateLoadHint();
      return;
    }
    var initialCount = Math.min(tgSortedBooks.length, Math.max(TG_PAGE_SIZE, Number(minCount) || 0));
    var firstBatch = tgSortedBooks.slice(0, initialCount);
    tgRenderedCount = firstBatch.length;
    var state = { cards: firstBatch.map(telegramCardElement) };
    bookMasonryStates.set(grid, state);
    await renderBookMasonry(grid, true);
    telegramUpdateLoadHint();
  }

  async function loadTelegramBooks(minCount) {
    var grid = document.getElementById('tgBooksGrid');
    if (!grid) return;
    var hadCache = tgBooksLoaded && tgRawBooks.length > 0;
    var prevSig = hadCache ? telegramBooksSignature(tgRawBooks) : '';
    tgBooksLoading = !hadCache;
    try {
      var data = await telegramApi('/books');
      if (!document.getElementById('tgBooksGrid')) return;
      var nextBooks = (data.books || []).filter(function(book) { return !!book.readable; });
      var nextSig = telegramBooksSignature(nextBooks);
      tgRawBooks = nextBooks;
      tgBooksLoaded = true;
      tgBooksLoading = false;
      if (!hadCache || nextSig !== prevSig) {
        await renderTelegramBooksFromCache(minCount);
      } else {
        tgBooksCount = tgRawBooks.length;
        var tgCount = document.getElementById('tgCount');
        if (tgCount) tgCount.textContent = String(tgBooksCount);
        updateSortFabVisibility(tgBooksCount);
      }
      renderTelegramOnboarding();
    } catch (err) {
      tgBooksLoading = false;
      tgBooksLoaded = true;
      if (!hadCache) {
        grid.innerHTML = '<div class="books-empty">加载失败：' + esc(err.message || '未知错误') + '</div>';
      }
      renderTelegramOnboarding();
    }
  }

  function renderTelegramStatus(status) {
    var hint = document.getElementById('tgHint');
    if (hint) hint.textContent = '';
    var bar = document.getElementById('tgStatus');
    if (!bar) return;
    var job = status && status.job;
    var progress = document.getElementById('tgProgress');
    var fill = document.getElementById('tgProgressFill');
    if (!job || job.state === 'idle' || job.state === 'done') {
      bar.classList.remove('show');
      bar.textContent = '';
      if (progress) progress.classList.remove('show');
      if (fill) fill.style.width = '0%';
      return;
    }
    bar.classList.add('show');
    var fraction = 0;
    var totalLinks = Number(job.total) || 0;
    var processedLinks = Number(job.processed) || 0;
    var pagesTotal = Number(job.pagesTotal) || 0;
    var currentPage = Number(job.page) || 0;
    if (job.state === 'running' && totalLinks > 0) {
      fraction = (processedLinks + (pagesTotal > 0 ? Math.min(1, Math.max(0, currentPage / pagesTotal)) : 0)) / totalLinks;
      fraction = Math.min(1, Math.max(0, fraction));
    }
    if (progress) progress.classList.toggle('show', true);
    if (fill) fill.style.width = Math.round(fraction * 100) + '%';
    if (job.state === 'running') {
      var overall = totalLinks > 1 ? '整体 ' + processedLinks + '/' + totalLinks + ' 本' : '';
      if (pagesTotal > 0) overall += (overall ? ' · ' : '') + '当前 ' + currentPage + '/' + pagesTotal + ' 页';
      bar.textContent = (overall ? overall + ' · ' : '') + (job.message || '正在下载…');
    } else {
      bar.textContent = job.error ? '下载失败：' + job.error : (job.message || '同步失败：未知错误');
    }
  }

  function renderTelegramScanBtn(status) {
    var btn = document.getElementById('tgScanBtn');
    if (!btn) return;
    var loggedIn = !!(status && status.loggedIn);
    var busy = !!(status && status.importing);
    var scanning = busy && status && status.job && status.job.mode === 'scan';
    btn.classList.toggle('hidden', !loggedIn);
    btn.classList.toggle('is-spinning', !!scanning);
    btn.disabled = busy;
    var label = btn.querySelector('span:last-child');
    if (label) label.textContent = scanning ? '扫描中…' : '扫描收藏';
  }

  function telegramUpdateImportVisibility(loggedIn) {
    renderTelegramScanBtn(tgStatusData ? Object.assign({}, tgStatusData, { loggedIn: !!loggedIn }) : { loggedIn: !!loggedIn });
    var input = document.getElementById('tgLinkInput');
    if (input) input.placeholder = loggedIn
      ? '粘贴 t.me 频道帖子链接或 telegra.ph 链接'
      : '先登录 Telegram，再粘贴 t.me / telegra.ph 链接';
  }

  function telegramReadLoginDraft() {
    var draft = tgLoginDraft || {};
    function read(id, key) {
      var el = document.getElementById(id);
      if (el) draft[key] = el.value;
    }
    read('tgLoginApiId', 'apiId');
    read('tgLoginApiHash', 'apiHash');
    read('tgLoginPhone', 'phone');
    read('tgLoginCode', 'code');
    read('tgLoginPassword', 'password');
    tgLoginDraft = draft;
    return draft;
  }

  function renderTelegramOnboarding() {
    var host = document.getElementById('tgOnboarding');
    if (!host) return;
    var grid = document.getElementById('tgBooksGrid');
    if ((!tgStatusLoaded || !tgBooksLoaded || tgBooksLoading) && !tgLoginStage) {
      host.classList.add('hidden');
      host.innerHTML = '';
      return;
    }
    var count = Number(tgBooksCount) || 0;
    var status = tgStatusData;
    var jobState = status && status.job ? status.job.state : 'idle';
    var show = jobState !== 'running';
    var html = '';
    if (show) {
      if (!status) {
        show = false;
      } else if (status.loggedIn) {
        if (count > 0) {
          show = false;
        } else html = '<div class="books-settings tg-login-panel tg-login-done">' +
          '<h3>还没有同步过 TG 本子</h3>' +
          '<p class="books-hint">Telegram 账号已登录，但当前账号的书库还是空的。点击「扫描收藏」同步已保存消息里的 TG 本子；也可以在上方粘贴帖子链接单独下载。</p>' +
          '<div class="books-settings-actions"><button type="button" class="btn-primary" onclick="window.app.telegramScanSaved()">扫描收藏</button></div>' +
          '</div>';
      } else {
        var stage = tgLoginStage || status.loginStage || '';
        var draft = tgLoginDraft || {};
        var notice = tgLoginNotice ? '<p class="books-hint tg-login-notice">' + esc(tgLoginNotice) + '</p>' : '';
        if (!stage) {
          html = '<div class="books-settings tg-login-panel">' +
            '<h3>登录 Telegram 账号</h3>' +
            '<p class="books-hint">首次使用需要登录一次 Telegram 用户账号：打开 <a href="https://my.telegram.org/" target="_blank" rel="noopener noreferrer">my.telegram.org</a> → API development tools 创建应用，取得 API ID 和 API Hash，然后在这里填写手机号并接收验证码。登录信息只保存在本机。</p>' +
            '<label>API ID<input id="tgLoginApiId" type="text" inputmode="numeric" autocomplete="off" placeholder="' + (status.hasApiConfig ? '已保存可留空，填写可更换' : '例如 1234567') + '" value="' + esc(String(draft.apiId || '')) + '"></label>' +
            '<label>API Hash<input id="tgLoginApiHash" type="password" autocomplete="off" placeholder="' + (status.hasApiConfig ? '已保存可留空，填写可更换' : '在 my.telegram.org 取得') + '" value="' + esc(String(draft.apiHash || '')) + '"></label>' +
            '<label>手机号（含国际区号）<input id="tgLoginPhone" type="text" inputmode="tel" autocomplete="off" placeholder="例如 +86138..." value="' + esc(String(draft.phone || '')) + '"></label>' +
            notice +
            '<div class="books-settings-actions"><button type="button" id="tgLoginStartBtn" class="btn-primary" onclick="window.app.telegramLoginStart()">发送验证码</button></div>' +
            '<p class="books-hint">验证码会发送到你当前登录 Telegram 的设备；如果账号开启了两步验证，下一步还需要输入密码。</p>' +
            '</div>';
        } else {
          html = '<div class="books-settings tg-login-panel">' +
            '<h3>验证 Telegram 登录</h3>' +
            '<p class="books-hint">' + (stage === 'password'
              ? '该账号已开启两步验证，请输入两步验证密码后点击「验证并登录」。'
              : '验证码已发送到你的 Telegram' + (draft.phone ? '（' + esc(String(draft.phone)) + '）' : '') + '，请填入验证码。') + '</p>' +
            '<label>验证码<input id="tgLoginCode" type="text" inputmode="numeric" autocomplete="one-time-code" placeholder="Telegram 收到的验证码" value="' + esc(String(draft.code || '')) + '"></label>' +
            '<label>两步验证密码（如开启）<input id="tgLoginPassword" type="password" autocomplete="current-password" placeholder="没有设置两步验证可留空" value="' + esc(String(draft.password || '')) + '"></label>' +
            notice +
            '<div class="books-settings-actions"><button type="button" id="tgLoginVerifyBtn" class="btn-primary" onclick="window.app.telegramLoginVerify()">验证并登录</button><button type="button" class="btn-secondary" onclick="window.app.telegramLoginCancel()">重新开始</button></div>' +
            '<p class="books-hint">登录信息只保存在本机 translate-helper；请勿把 API Hash、验证码或会话文件发给他人。</p>' +
            '</div>';
        }
      }
    }
    if (!show) {
      host.classList.add('hidden');
      host.innerHTML = '';
      return;
    }
    host.innerHTML = html;
    host.classList.remove('hidden');
    if (grid && count === 0) {
      grid.innerHTML = '';
    }
  }

  function applyTelegramStatus(status) {
    tgStatusData = status || null;
    tgStatusLoaded = !!status;
    if (status) {
      try {
        if (currentUser && currentUser.name) {
          localStorage.setItem('kikoeru-tg-logged-' + currentUser.name, status.loggedIn ? '1' : '0');
        }
      } catch (e) {}
      if (status.loggedIn) tgLoginStage = '';
      else if (status.loginStage) tgLoginStage = status.loginStage;
      else if (!tgLoginStage) tgLoginStage = '';
      telegramUpdateImportVisibility(!!status.loggedIn);
    } else {
      telegramUpdateImportVisibility(false);
    }
    renderTelegramOnboarding();
  }

  self.telegramLoginStart = function() {
    var draft = telegramReadLoginDraft();
    var apiId = String(draft.apiId || '').trim();
    var apiHash = String(draft.apiHash || '').trim();
    var phone = String(draft.phone || '').trim();
    var existingApi = !!(tgStatusData && tgStatusData.hasApiConfig);
    if (!apiId && !existingApi) { tgLoginNotice = '请填写 Telegram API ID'; renderTelegramOnboarding(); toast(tgLoginNotice, 'error'); return; }
    if (!apiHash && !existingApi) { tgLoginNotice = '请填写 Telegram API Hash'; renderTelegramOnboarding(); toast(tgLoginNotice, 'error'); return; }
    if (!phone) { tgLoginNotice = '请填写手机号（含国际区号）'; renderTelegramOnboarding(); toast(tgLoginNotice, 'error'); return; }
    tgLoginNotice = '';
    var btn = document.getElementById('tgLoginStartBtn');
    if (btn) { btn.disabled = true; btn.textContent = '发送中…'; }
    telegramApi('/login/start', { method: 'POST', body: { apiId: apiId, apiHash: apiHash, phoneNumber: phone } }).then(function(data) {
      tgLoginDraft = draft;
      tgLoginStage = 'code';
      if (tgStatusData) {
        tgStatusData.loginStage = 'code';
        tgStatusData.hasApiConfig = true;
      }
      renderTelegramOnboarding();
      toast('验证码已发送' + (data && data.via ? '（' + data.via + '）' : ''));
    }).catch(function(err) {
      tgLoginNotice = err.message || '发送验证码失败';
      tgLoginDraft = draft;
      renderTelegramOnboarding();
      var again = document.getElementById('tgLoginStartBtn');
      if (again) { again.disabled = false; again.textContent = '发送验证码'; }
      toast(tgLoginNotice, 'error');
    });
  };

  self.telegramLoginVerify = function() {
    var draft = telegramReadLoginDraft();
    var stage = tgLoginStage || (tgStatusData && tgStatusData.loginStage) || '';
    var code = String(draft.code || '').trim();
    var password = String(draft.password || '');
    if (stage !== 'password' && !code) { tgLoginNotice = '请输入 Telegram 验证码'; renderTelegramOnboarding(); toast(tgLoginNotice, 'error'); return; }
    if (stage === 'password' && !password) { tgLoginNotice = '请输入两步验证密码'; renderTelegramOnboarding(); toast(tgLoginNotice, 'error'); return; }
    tgLoginNotice = '';
    var btn = document.getElementById('tgLoginVerifyBtn');
    if (btn) { btn.disabled = true; btn.textContent = '验证中…'; }
    telegramApi('/login/verify', { method: 'POST', body: { code: code, password: password } }).then(function(data) {
      if (!data || !data.ok) return;
      tgLoginStage = '';
      tgLoginNotice = '';
      tgLoginDraft = null;
      if (tgStatusData) {
        tgStatusData.loggedIn = true;
        tgStatusData.importing = false;
        tgStatusData.loginStage = '';
        tgStatusData.hint = '';
      }
      telegramUpdateImportVisibility(true);
      renderTelegramOnboarding();
      toast('Telegram 登录成功');
      loadTelegramBooks();
      telegramPoll();
    }).catch(function(err) {
      tgLoginNotice = err.message || '验证失败';
      tgLoginDraft = draft;
      if (/两步验证/.test(tgLoginNotice)) {
        tgLoginStage = 'password';
        if (tgStatusData) tgStatusData.loginStage = 'password';
      } else if (/过期|失效|重新发送/.test(tgLoginNotice)) {
        tgLoginStage = '';
        if (tgStatusData) tgStatusData.loginStage = '';
      }
      renderTelegramOnboarding();
      toast(tgLoginNotice, 'error');
    });
  };

  self.telegramLoginCancel = function() {
    telegramApi('/login/cancel', { method: 'POST', body: {} }).catch(function() {}).then(function() {
      tgLoginStage = '';
      tgLoginNotice = '';
      if (tgStatusData) tgStatusData.loginStage = '';
      if (tgLoginDraft) { tgLoginDraft.code = ''; tgLoginDraft.password = ''; }
      renderTelegramOnboarding();
    });
  };

  function telegramPoll() {
    if (tgPollTimer) clearTimeout(tgPollTimer);
    tgPollTimer = 0;
    if (location.pathname !== '/telegram') return;
    telegramApi('/status').then(function(status) {
      applyTelegramStatus(status);
      renderTelegramStatus(status);
      var state = status.job ? status.job.state : 'idle';
      var busy = !!status.importing;
      var importBtn = document.getElementById('tgImportBtn');
      if (importBtn) importBtn.disabled = busy;
      renderTelegramScanBtn(status);
      if (state === 'running') tgPollTimer = setTimeout(telegramPoll, 1000);
      else if (state === 'done' && tgLastState !== 'done') {
        loadTelegramBooks();
        if (tgLastState === 'running') toast((status.job && status.job.message) || 'Telegram 任务完成');
      }
      else if (state === 'error' && tgLastState !== 'error') {
        toast((status.job && (status.job.error || status.job.message)) || 'Telegram 任务失败', 'error');
      }
      tgLastState = state;
    }).catch(function() { tgPollTimer = setTimeout(telegramPoll, 1500); });
  }

  self.telegramImport = function() {
    if (!tgStatusData || !tgStatusData.loggedIn) {
      tgLoginNotice = '请先登录 Telegram 账号，再粘贴链接添加本子';
      renderTelegramOnboarding();
      var loginHost = document.getElementById('tgOnboarding');
      if (loginHost) { try { loginHost.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (e) {} }
      toast(tgLoginNotice, 'error');
      return;
    }
    var input = document.getElementById('tgLinkInput');
    var btn = document.getElementById('tgImportBtn');
    var link = input ? input.value.trim() : '';
    if (!link) { toast('请粘贴 Telegram 帖子链接', 'error'); return; }
    if (btn) { btn.disabled = true; btn.textContent = '读取中…'; }
    telegramApi('/import', { method: 'POST', body: { url: link } }).then(function(data) {
      if (btn) { btn.disabled = false; btn.textContent = '添加本子'; }
      if (input) input.value = '';
      tgLastState = 'running';
      var job = data && data.job ? data.job : { state: 'running', message: '连接 Telegram…' };
      renderTelegramStatus({ loggedIn: true, importing: true, job: job });
      if (tgStatusData) {
        tgStatusData.loggedIn = true;
        tgStatusData.importing = true;
        tgStatusData.job = job;
      }
      renderTelegramOnboarding();
      telegramPoll();
    }).catch(function(err) {
      if (btn) { btn.disabled = false; btn.textContent = '添加本子'; }
      toast(err.message || '下载失败', 'error');
    });
  };

  self.telegramScanSaved = function() {
    var btn = document.getElementById('tgScanBtn');
    if (btn) btn.disabled = true;
    telegramApi('/scan-saved', { method: 'POST', body: {} }).then(function(data) {
      tgLastState = 'running';
      var st = { loggedIn: true, importing: true, job: data.job || { state: 'running', mode: 'scan', message: '扫描收藏中…' } };
      renderTelegramStatus(st);
      renderTelegramScanBtn(st);
      if (tgStatusData) {
        tgStatusData.loggedIn = true;
        tgStatusData.importing = true;
        tgStatusData.job = st.job;
      }
      renderTelegramOnboarding();
      telegramPoll();
    }).catch(function(err) {
      if (btn) btn.disabled = false;
      toast(err.message || '扫描收藏失败', 'error');
    });
  };

  async function showTelegramPage() {
    setPageTitle('TG本子');
    var content = document.getElementById('content');
    var restore = tgLastView;
    tgLastView = null;
    var loggedHint = !!(tgStatusData && tgStatusData.loggedIn);
    if (!tgStatusData) {
      try {
        loggedHint = !!(currentUser && currentUser.name && localStorage.getItem('kikoeru-tg-logged-' + currentUser.name) === '1');
      } catch (e) {}
    }
    var hasCachedTg = tgBooksLoaded && tgRawBooks.length > 0;
    content.innerHTML = '<div class="books-page tg-page fade-in">' +
      renderPageHero({
        className: 'tg-hero',
        icon: 'send',
        kicker: 'TELEGRAM',
        title: 'TG 本子',
        subtitle: 'Telegram 收藏与导入',
        countId: 'tgCount',
        count: hasCachedTg ? String(tgRawBooks.length) : '—',
        unit: '本子',
        actions: '<button type="button" class="hero-action-btn primary' + (loggedHint ? '' : ' hidden') + '" id="tgScanBtn" onclick="window.app.telegramScanSaved()"><span class="material-symbols-rounded">sync</span><span>扫描收藏</span></button>'
      }) +
      '<div id="tgOnboarding" class="hidden"></div>' +
      '<div id="tgImportRow" class="tg-import-row"><input id="tgLinkInput" type="text" placeholder="' + (loggedHint ? '粘贴 t.me 频道帖子链接或 telegra.ph 链接' : '粘贴 t.me / telegra.ph 链接') + '" autocomplete="off"><button type="button" id="tgImportBtn" class="subbar-action-btn" onclick="window.app.telegramImport()">添加本子</button></div>' +
      '<div id="tgHint" class="books-hint"></div>' +
      '<div id="tgStatus" class="books-sync-bar"></div>' +
      '<div id="tgProgress" class="tg-progress"><div id="tgProgressFill" class="tg-progress-fill"></div></div>' +
      '<div class="books-grid" id="tgBooksGrid">' + (hasCachedTg ? '' : booksSkeletonHtml()) + '</div>' +
      '<div id="tgLoadHint" class="books-load-hint"></div>' +
      '</div>' + renderFabToolbar('telegram', TELEGRAM_SORT_OPTIONS, tgSort, tgSortDir);
    content.scrollTop = 0;
    if (!tgScrollBound) {
      tgScrollBound = true;
      content.addEventListener('scroll', telegramHandleScroll, { passive: true });
    }
    if (!hasCachedTg) {
      tgBooksCount = 0;
      tgRenderedCount = 0;
    }
    tgLoginStage = '';
    tgLoginNotice = '';
    var input = document.getElementById('tgLinkInput');
    if (input) input.addEventListener('keydown', function(e) { if (e.key === 'Enter') self.telegramImport(); });
    if (tgPollTimer) { clearTimeout(tgPollTimer); tgPollTimer = 0; }
    var restoreMinCount = 0;
    if (restore && restore.anchorId && tgRawBooks.length) {
      var sortedCheck = sortTelegramBooks(tgRawBooks);
      for (var ri = 0; ri < sortedCheck.length; ri++) {
        if (String(sortedCheck[ri].id) === String(restore.anchorId)) {
          restoreMinCount = ri + 20;
          break;
        }
      }
    }
    var cachedRenderPromise = hasCachedTg ? renderTelegramBooksFromCache(restoreMinCount) : Promise.resolve();
    var telegramListPromise = cachedRenderPromise.then(function() { return loadTelegramBooks(restoreMinCount); });
    telegramApi('/status').then(function(status) {
      if (location.pathname !== '/telegram') return;
      renderTelegramStatus(status);
      applyTelegramStatus(status);
      var running = !!(status.job && status.job.state === 'running');
      var importBtn = document.getElementById('tgImportBtn');
      var scanBtn = document.getElementById('tgScanBtn');
      if (importBtn) importBtn.disabled = !!status.importing;
      if (scanBtn) scanBtn.disabled = !!status.importing;
      if (running) { tgLastState = 'running'; tgPollTimer = setTimeout(telegramPoll, 1000); }
      else { tgLastState = status.job ? status.job.state : 'idle'; }
    }).catch(function() {});
    if (restore) {
      telegramListPromise.then(function() {
        if (location.pathname !== '/telegram') return;
        var applyTelegramRestore = function() {
          var anchor = restore.anchorId && content.querySelector('#tgBooksGrid .book-card[data-book-id="' + restore.anchorId + '"]');
          if (anchor) {
            var delta = (anchor.getBoundingClientRect().top - content.getBoundingClientRect().top) - (Number(restore.anchorOffset) || 0);
            content.scrollTop += delta;
          } else {
            content.scrollTop = Number(restore.scrollTop) || 0;
          }
          syncTopbarScrollPosition();
        };
        requestAnimationFrame(applyTelegramRestore);
        setTimeout(applyTelegramRestore, 300);
      });
    }
  }

  async function showTelegramDetailPage(id) {
    setPageTitle('TG本子');
    var content = document.getElementById('content');
    content.innerHTML = '<div class="loading">加载 Telegram 本子…</div>';
    try {
      var book = await telegramApi('/books/' + id);
      var tagData = { tags: [] };
      try { tagData = await telegramTagsApi('/book?id=' + encodeURIComponent(id)); } catch (tagErr) {}
      var tagSections = telegramTagSectionsHtml(tagData && tagData.tags);
      var coverUrl = withHelperToken(telegramEndpoint('/books/' + book.id + '/cover'));
      var previews = '';
      if (book.readable) {
        for (var i = 1; i <= book.pages; i++) {
          previews += '<button class="book-preview-item" onclick="window.app.navigate(\'/telegram/' + Number(book.id) + '/read?page=' + i + '\')">' +
            '<img loading="lazy" decoding="async" src="' + esc(withHelperToken(telegramEndpoint('/books/' + book.id + '/page/' + i))) + '" alt="第 ' + i + ' 页"></button>';
        }
        previews = '<div class="book-preview"><div class="book-preview-head"><h2>预览</h2><span class="book-preview-tip">任意点击开始全屏阅读</span><span class="book-preview-count">' + book.pages + ' 页</span></div><div class="books-grid book-preview-grid" id="tgPreviewGrid">' + previews + '</div></div>';
      }
      var safeTgSource = book.source_url ? safeExternalUrl(book.source_url) : '#';
      var tgMeta = (book.pages || 0) + ' 页' +
        (book.username ? ' · @' + esc(book.username) : '') +
        (safeTgSource !== '#' ? ' · <a class="tg-source-link" href="' + esc(safeTgSource) + '" target="_blank" rel="noopener noreferrer">打开 Telegram 原帖</a>' : '');
      content.innerHTML = '<div class="book-detail fade-in">' +
        '<div class="book-detail-main"><div class="book-detail-cover"><img src="' + esc(coverUrl) + '" alt="" onload="this.parentElement.classList.toggle(\'cover-wide\', this.naturalWidth > this.naturalHeight)"></div>' +
        '<div class="book-detail-info"><h1 class="book-detail-title">' + esc(book.title || '') + '</h1>' +
        '<p class="books-sub">' + tgMeta + '</p>' +
        (book.caption ? '<p class="tg-detail-caption">' + esc(book.caption) + '</p>' : '') +
        tagSections +
        '</div></div>' + previews + '</div>';
      applyWorkCoverColor(coverUrl, '.book-detail');
      bindBookPreviewGrid('tgPreviewGrid');
    } catch (err) {
      content.innerHTML = '<div class="books-empty">加载失败：' + esc(err.message || '未知错误') + '</div>';
    }
  }

  async function showTelegramReaderPage(id) {
    setPageTitle('TG本子');
    var content = document.getElementById('content');
    content.innerHTML = '<div class="loading">加载阅读器…</div>';
    try {
      var book = await telegramApi('/books/' + id);
      if (!book.readable) { content.innerHTML = '<div class="books-empty">还没有下载完成。</div>'; return; }
      var params = new URLSearchParams(location.search);
      var start = Math.max(1, Math.min(Number(book.pages || 1), Number(params.get('page')) || 1));
      bookReaderState = {
        id: Number(id), index: start - 1, pages: Number(book.pages || 0), zoom: 1,
        orientation: getBookReaderViewportOrientation(), angle: getBookReaderAngle(), lastW: window.innerWidth, lastH: window.innerHeight,
      };
      content.classList.add('reading-active');
      var pageImages = bookReaderPagesHtml(bookReaderState.pages, function(page) {
        return telegramEndpoint('/books/' + Number(id) + '/page/' + page);
      });
      content.innerHTML = '<div class="book-reader">' +
        '<div class="book-reader-bar-dock"><div class="book-reader-bar"><button class="book-back" onclick="window.app.goBack(\'/telegram/' + Number(id) + '\')">← 返回</button>' +
        '<span id="bookReaderCounter">' + start + ' / ' + bookReaderState.pages + '</span>' +
        '<span class="book-reader-title">' + esc(book.title || '') + '</span>' +
        '<div class="book-reader-zoom"><button type="button" onclick="window.app.booksReaderZoomOut()" aria-label="缩小">−</button><span id="bookReaderZoomLabel">100%</span><button type="button" onclick="window.app.booksReaderZoomIn()" aria-label="放大">＋</button><button type="button" class="book-reader-zoom-reset" onclick="window.app.booksReaderZoomReset()" aria-label="还原大小" title="还原大小（100%）">还原</button></div>' +
        '</div></div>' +
        '<div class="book-reader-stage" onclick="window.app.booksReaderClick(event)"><div class="book-reader-pages" id="bookReaderPages">' + pageImages + '</div></div>' +
        '<div class="book-reader-footer-dock"><div class="book-reader-footer">' +
        '<button id="bookReaderPrev" onclick="window.app.booksReaderPrev()">← 上一页</button>' +
        '<button onclick="window.app.goBack(\'/telegram/' + Number(id) + '\')">返回详情</button>' +
        '<button id="bookReaderNext" onclick="window.app.booksReaderNext()">下一页 →</button>' +
        '</div></div></div>';
      setBookReaderZoomViewport(true);
      booksReaderMarkLoadedImages();
      bookReaderUpdate();
      booksReaderBindDrag();
      booksReaderBindPinchZoom();
      bookReaderBindScroll();
      requestAnimationFrame(function() {
        bookReaderScrollToPage(start - 1, false);
        if (bookReaderState && bookReaderState.orientation === 'landscape') bookReaderHandleViewportResize(true);
      });
    } catch (err) {
      content.innerHTML = '<div class="books-empty">加载阅读器失败：' + esc(err.message || '未知错误') + '</div>';
    }
  }

  // ==================== 录播 ====================
  var savedRecSort = localStorage.getItem('kikoeru-recordings-sort');
  var initialRecSort = RECORDING_SORT_OPTIONS.some(function(opt) { return opt.key === savedRecSort; }) ? savedRecSort : 'date';
  var savedRecSortDir = localStorage.getItem('kikoeru-recordings-sort-dir');
  var initialRecSortDir = savedRecSortDir === 'asc' || savedRecSortDir === 'desc' ? savedRecSortDir : 'desc';
  var recordingsState = { items: null, sources: [], q: '', source: '', diet: '', sort: initialRecSort, sortDir: initialRecSortDir, loading: false, metaPending: 0, metaTimer: 0 };
  var lastRenderedRecordingItems = null;
  var recordingPlayerState = null;
  var recordingPlayResume = null;
  function recordingsEndpoint(path) {
    return API.resolveUrl('/api/helper-recordings' + (path || ''));
  }
  function recordingsApi(path, options) {
    options = options || {};
    return helperFetchWithRetry(function() { return recordingsEndpoint(path); }, {
      method: options.method || 'GET',
      headers: (function() {
        var h = { 'Content-Type': 'application/json' };
        var token = API.getToken();
        if (token) h.Authorization = 'Bearer ' + token;
        return h;
      })(),
      cache: 'no-store',
    }).then(function(res) {
      return res.json().catch(function() { return {}; }).then(function(data) {
        if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
        return data;
      });
    });
  }
  function recordingMime(ext) {
    return ({
      mp4: 'video/mp4', mkv: 'video/x-matroska', webm: 'video/webm', mov: 'video/quicktime',
      m4a: 'audio/mp4', mp3: 'audio/mpeg', aac: 'audio/aac', wav: 'audio/wav', flac: 'audio/flac',
      ogg: 'audio/ogg', opus: 'audio/ogg', wma: 'audio/x-ms-wma',
    })[String(ext || '').toLowerCase()] || 'application/octet-stream';
  }
  function recordingFormatSize(bytes) {
    var n = Number(bytes) || 0;
    if (n >= 1024 * 1024 * 1024) return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
    if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(0) + ' MB';
    return Math.max(1, Math.round(n / 1024)) + ' KB';
  }
  function recordingDurationText(seconds) {
    var total = Math.round(Number(seconds) || 0);
    if (!total) return '';
    var h = Math.floor(total / 3600);
    var m = Math.floor((total % 3600) / 60);
    var s = total % 60;
    if (h > 0) return h + ':' + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
    return m + ':' + String(s).padStart(2, '0');
  }
  function cleanRecordingDisplayTitle(raw) {
    var s = String(raw || '').trim();
    if (!s) return '';
    var stripped = s.replace(/^\s*(?:\[\s*20\d{2}[._-]?\d{2}[._-]?\d{2}\s*\]|20\d{2}[._-]\d{2}[._-]\d{2})\s*[-_:|·]?\s*/, '').trim();
    return stripped || s;
  }
  function recordingCardHtml(item) {
    var thumb = withHelperToken(recordingsEndpoint('/thumb?id=' + encodeURIComponent(item.id)));
    var durText = recordingDurationText(item.duration);
    var hasAudio = item.hasAudio !== false;
    var diet = item.diet === '荤' ? '荤' : '素';
    var rawTitle = String(item.title || '');
    var displayTitle = cleanRecordingDisplayTitle(rawTitle);
    var tip = (item.source ? item.source + ' · ' : '') + (item.date ? item.date + ' · ' : '') + rawTitle;
    var metaHtml = (item.source || item.date)
      ? '<div class="recording-card-meta" data-zh-skip="1">' +
          '<span class="recording-card-source">' + esc(item.source || '') + '</span>' +
          (item.date ? '<span class="recording-card-date">' + esc(item.date) + '</span>' : '') +
        '</div>'
      : '';
    return '<article class="recording-card" data-recording-id="' + esc(item.id) + '" title="' + esc(tip) + '" onclick="window.app.navigate(\'/recordings/\' + encodeURIComponent(this.dataset.recordingId))">' +
      '<div class="recording-thumb"><img loading="lazy" decoding="async" src="' + esc(thumb) + '" alt="">' +
      (!hasAudio ? '<span class="recording-badge recording-audio-badge no-audio" data-zh-skip="1">无音频</span>' : '') +
      '<span class="recording-badge recording-diet-badge ' + (diet === '荤' ? 'is-hun' : 'is-su') + '" data-zh-skip="1">' + diet + '</span>' +
      (durText ? '<span class="recording-badge recording-duration-badge" data-zh-skip="1">' + esc(durText) + '</span>' : '') +
      '</div>' +
      '<div class="recording-card-body"><h3 class="recording-card-title">' + esc(displayTitle) + '</h3>' + metaHtml + '</div></article>';
  }
  function renderRecordingsMasonry(grid, items) {
    lastRenderedRecordingItems = items;
    if (!grid || !Array.isArray(items) || !items.length) return;
    var colsCount = Math.max(1, Math.min(8, parseInt(currentCols) || 4));
    var colW = 'calc((100% - ' + (colsCount - 1) + ' * 14px) / ' + colsCount + ')';
    var testEl = document.createElement('div');
    testEl.style.cssText = 'position:absolute;visibility:hidden;width:' + colW + ';pointer-events:none;top:0;left:0;';
    testEl.setAttribute('data-zh-skip', '1');
    var htmlParts = new Array(items.length);
    for (var k = 0; k < items.length; k++) htmlParts[k] = recordingCardHtml(items[k]);
    testEl.innerHTML = htmlParts.join('');
    grid.appendChild(testEl);
    var cards = Array.prototype.slice.call(testEl.children);
    var cardHeights = new Array(cards.length);
    for (var m = 0; m < cards.length; m++) {
      cardHeights[m] = cards[m].offsetHeight + 14;
    }
    var row = document.createElement('div');
    row.className = 'masonry-row recordings-works';
    var cols = [];
    var heights = [];
    for (var i = 0; i < colsCount; i++) {
      var col = document.createElement('div');
      col.className = 'masonry-col';
      col.style.width = colW;
      row.appendChild(col);
      cols.push(col);
      heights.push(0);
    }
    for (var ci = 0; ci < cards.length; ci++) {
      var idx = 0, minH = heights[0];
      for (var j = 1; j < colsCount; j++) {
        if (heights[j] < minH) { minH = heights[j]; idx = j; }
      }
      cols[idx].appendChild(cards[ci]);
      heights[idx] += cardHeights[ci];
    }
    grid.innerHTML = '';
    grid.appendChild(row);
    grid.dataset.masonryCols = String(colsCount);
    if (fullChinese) scanZh(grid);
  }
  function renderRecordingSourceChips() {
    var wrap = document.getElementById('recordingSources');
    if (!wrap) return;
    var allActive = !recordingsState.diet && !recordingsState.source;
    var html = '<button type="button" class="recording-source-chip' + (allActive ? ' on' : '') + '" onclick="window.app.recordingsDiet(\'\')">全部</button>';
    ['素', '荤'].forEach(function(diet) {
      html += '<button type="button" class="recording-source-chip recording-diet-chip ' + (diet === '荤' ? 'is-hun' : 'is-su') + (recordingsState.diet === diet ? ' on' : '') + '" onclick="window.app.recordingsDiet(\'' + diet + '\')">' + diet + '</button>';
    });
    var validSources = (recordingsState.sources || []).filter(function(s) { return !!String(s || '').trim(); });
    if (validSources.length) {
      html += '<span class="recording-chip-divider" aria-hidden="true"></span>';
    }
    validSources.forEach(function(source) {
      html += '<button type="button" class="recording-source-chip' + (recordingsState.source === source ? ' on' : '') + '" data-recording-source="' + esc(source) + '" onclick="window.app.recordingsSource(this.getAttribute(\'data-recording-source\'))">' + esc(source) + '</button>';
    });
    wrap.innerHTML = html;
  }
  function sortRecordingItems(items) {
    var list = (items || []).slice();
    var sort = recordingsState.sort || 'date';
    var dir = recordingsState.sortDir === 'asc' ? 1 : -1;
    list.sort(function(a, b) {
      var diff = 0;
      if (sort === 'duration') {
        diff = (Number(a.duration) || 0) - (Number(b.duration) || 0);
      } else if (sort === 'size') {
        diff = (Number(a.size) || 0) - (Number(b.size) || 0);
      } else if (sort === 'mtime') {
        diff = (Number(a.mtime) || 0) - (Number(b.mtime) || 0);
      } else if (sort === 'title') {
        diff = String(a.title || '').localeCompare(String(b.title || ''), undefined, { numeric: true, sensitivity: 'base' });
      } else {
        diff = String(a.dateSort || a.date || '').localeCompare(String(b.dateSort || b.date || '')) || ((Number(a.mtime) || 0) - (Number(b.mtime) || 0));
      }
      return diff * dir || String(a.title || '').localeCompare(String(b.title || ''));
    });
    return list;
  }
  function renderRecordingsList() {
    var grid = document.getElementById('recordingsGrid');
    if (!grid) return;
    renderRecordingSourceChips();
    var all = recordingsState.items || [];
    var query = String(recordingsState.q || '').trim().toLowerCase();
    var items = all.filter(function(item) {
      if (recordingsState.diet && (item.diet || '素') !== recordingsState.diet) return false;
      if (recordingsState.source && item.source !== recordingsState.source) return false;
      if (!query) return true;
      return (String(item.title || '') + ' ' + String(item.source || '') + ' ' + String(item.diet || '') + ' ' + String(item.folder || '')).toLowerCase().indexOf(query) >= 0;
    });
    items = sortRecordingItems(items);
    var count = document.getElementById('recordingsCount');
    if (count) count.textContent = query || recordingsState.source || recordingsState.diet ? (items.length + '/' + all.length) : String(all.length);
    updateSortFabVisibility(items.length);
    if (!items.length) {
      lastRenderedRecordingItems = null;
      grid.innerHTML = '<div class="books-empty">' + (all.length ? '没有符合条件的录播' : '还没有录播') + '</div>';
      return;
    }
    renderRecordingsMasonry(grid, items);
  }
  function scheduleRecordingsMetaRefresh(delay) {
    if (recordingsState.metaTimer) clearTimeout(recordingsState.metaTimer);
    recordingsState.metaTimer = setTimeout(async function() {
      recordingsState.metaTimer = 0;
      if (!document.getElementById('recordingsGrid')) return;
      try {
        var data = await recordingsApi('/list');
        if (!document.getElementById('recordingsGrid')) return;
        recordingsState.items = data.items || [];
        recordingsState.sources = data.sources || recordingsState.sources;
        recordingsState.metaPending = Number(data.metaPending) || 0;
        renderRecordingsList();
        if (recordingsState.metaPending > 0) scheduleRecordingsMetaRefresh(1800);
      } catch (e) {
        scheduleRecordingsMetaRefresh(3000);
      }
    }, delay);
  }
  async function loadRecordingsData(refresh) {
    if (recordingsState.loading) return;
    recordingsState.loading = true;
    try {
      var data = await recordingsApi('/list' + (refresh ? '?refresh=1' : ''));
      recordingsState.items = data.items || [];
      recordingsState.sources = data.sources || [];
      recordingsState.metaPending = Number(data.metaPending) || 0;
      if (recordingsState.source && recordingsState.sources.indexOf(recordingsState.source) < 0) recordingsState.source = '';
      renderRecordingsList();
      if (recordingsState.metaPending > 0) scheduleRecordingsMetaRefresh(1500);
    } catch (err) {
      var grid = document.getElementById('recordingsGrid');
      if (grid) grid.innerHTML = '<div class="books-empty">加载录播失败：' + esc(err.message || '未知错误') + '</div>';
    } finally {
      recordingsState.loading = false;
    }
  }
  async function showRecordingsPage() {
    setPageTitle('录播');
    var content = document.getElementById('content');
    content.innerHTML = '<div class="books-page recordings-page fade-in">' +
      renderPageHero({
        className: 'recordings-hero',
        icon: 'video_library',
        kicker: 'RECORDINGS',
        title: '录播',
        subtitle: '按日期倒序 · 本地音视频回放',
        countId: 'recordingsCount',
        count: '—',
        unit: '个录播',
        actions: '<button type="button" class="hero-action-btn primary" onclick="window.app.recordingsRefresh()"><span class="material-symbols-rounded">refresh</span><span>刷新</span></button>'
      }) +
      '<div class="tg-import-row recordings-search-row"><input id="recordingSearchInput" type="text" placeholder="搜索录播标题" autocomplete="off"><button type="button" class="subbar-action-btn" onclick="window.app.recordingsSearch()">搜索</button></div>' +
      '<div class="recording-sources" id="recordingSources" data-zh-skip="1"></div>' +
      '<div class="recordings-grid" id="recordingsGrid"><div class="books-empty">加载中…</div></div>' +
      '</div>' + renderFabToolbar('recordings', RECORDING_SORT_OPTIONS, recordingsState.sort, recordingsState.sortDir);
    content.scrollTop = 0;
    var input = document.getElementById('recordingSearchInput');
    if (input) {
      var recSearchTimer = 0;
      input.value = recordingsState.q || '';
      input.addEventListener('keydown', function(e) { if (e.key === 'Enter') { e.preventDefault(); if (recSearchTimer) { clearTimeout(recSearchTimer); recSearchTimer = 0; } self.recordingsSearch(); } });
      input.addEventListener('input', function() {
        if (recSearchTimer) clearTimeout(recSearchTimer);
        recSearchTimer = setTimeout(function() {
          recSearchTimer = 0;
          if (!document.getElementById('recordingSearchInput')) return;
          self.recordingsSearch();
        }, 120);
      });
    }
    if (!recordingsState.items) {
      loadRecordingsData(false);
    } else {
      renderRecordingsList();
      if (recordingsState.metaPending > 0) scheduleRecordingsMetaRefresh(1200);
    }
  }
  self.recordingsSearch = function() {
    var input = document.getElementById('recordingSearchInput');
    recordingsState.q = input ? input.value.trim() : '';
    renderRecordingsList();
    var content = document.getElementById('content');
    if (content) content.scrollTop = 0;
  };
  self.recordingsDiet = function(diet) {
    var next = String(diet || '');
    if (!next) {
      recordingsState.diet = '';
      recordingsState.source = '';
    } else {
      recordingsState.diet = recordingsState.diet === next ? '' : next;
    }
    renderRecordingsList();
    var content = document.getElementById('content');
    if (content) content.scrollTop = 0;
  };
  self.recordingsSource = function(source) {
    var next = String(source || '');
    if (!next) {
      recordingsState.source = '';
      recordingsState.diet = '';
    } else {
      recordingsState.source = recordingsState.source === next ? '' : next;
    }
    renderRecordingsList();
    var content = document.getElementById('content');
    if (content) content.scrollTop = 0;
  };
  self.openRecordings = function() {
    recordingsState.q = '';
    recordingsState.source = '';
    recordingsState.diet = '';
    navigate('/recordings');
  };
  self.recordingsRefresh = function() {
    if (recordingsState.metaTimer) { clearTimeout(recordingsState.metaTimer); recordingsState.metaTimer = 0; }
    recordingsState.items = null;
    lastRenderedRecordingItems = null;
    var grid = document.getElementById('recordingsGrid');
    if (grid) grid.innerHTML = '<div class="books-empty">加载中…</div>';
    loadRecordingsData(true);
  };
  self.recordingSelectVariant = function(ext) {
    if (!recordingPlayerState) return;
    var media = document.getElementById('recordingMedia');
    recordingPlayResume = {
      id: recordingPlayerState.id,
      time: media ? media.currentTime : 0,
      playing: media ? (!media.paused && !media.ended) : false,
    };
    var audioFlag = recordingPlayerState.audioOnly ? '&audio=1' : '';
    navigate('/recordings/' + encodeURIComponent(recordingPlayerState.id) + '?variant=' + encodeURIComponent(String(ext || '')) + audioFlag);
  };
  self.recordingToggleAudioOnly = function() {
    if (!recordingPlayerState) return;
    var state = recordingPlayerState;
    var media = document.getElementById('recordingMedia');
    recordingPlayResume = {
      id: state.id,
      time: media ? media.currentTime : 0,
      playing: media ? (!media.paused && !media.ended) : false,
    };
    if (state.audioOnly) {
      var target = state.selectedVariant;
      if (target.kind !== 'video') target = (state.item.variants || []).find(function(v) { return v.kind === 'video'; }) || target;
      navigate('/recordings/' + encodeURIComponent(state.id) + '?variant=' + encodeURIComponent(target.ext) + '&audio=0');
    } else {
      navigate('/recordings/' + encodeURIComponent(state.id) + '?variant=' + encodeURIComponent(state.selectedVariant.ext) + '&audio=1');
    }
  };
  var recordingSession = null;

  function recordingUiActive() {
    return !!(recordingSession && recordingSession.media);
  }
  self.isRecordingSessionActive = recordingUiActive;

  function recordingGetHome() {
    var home = document.getElementById('recordingMediaHome');
    if (!home) {
      home = document.createElement('div');
      home.id = 'recordingMediaHome';
      home.className = 'recording-media-home';
      home.setAttribute('aria-hidden', 'true');
      document.body.appendChild(home);
    }
    return home;
  }

  // Keep the live <video>/<audio> element outside the route DOM so navigation
  // never destroys it or stops playback. It is re-attached when revisiting the
  // recording's own player page.
  function parkRecordingMedia() {
    var session = recordingSession;
    if (!session || !session.media) return;
    var content = document.getElementById('content');
    if (content && content.contains(session.media)) recordingGetHome().appendChild(session.media);
  }

  function recordingMediaUrl(id, ext, audioOnly, playKind) {
    var audioParam = (audioOnly && playKind === 'video') ? '&audio=1' : '';
    return withHelperToken(recordingsEndpoint('/media?id=' + encodeURIComponent(id) + '&ext=' + encodeURIComponent(ext) + audioParam));
  }

  function recordingLoadingText(session) {
    if (session.invalidSourceVideo) return '这个录播文件尚未处理完或已损坏，正在检查…';
    if (session.extractingAudioTrack) return '正在提取纯音轨…';
    return session.audioElementMode ? '正在加载音频…' : '正在加载视频…';
  }

  function recordingSetPageStatus(session, text) {
    if (!session) return;
    session.statusText = String(text || '');
    if (session !== recordingSession) return;
    var el = document.getElementById('recordingMediaStatus');
    if (!el) return;
    el.textContent = session.statusText;
    el.classList.toggle('show', !!session.statusText);
  }

  function recordingClearLoadGuard(session) {
    if (session && session.loadGuard) {
      clearTimeout(session.loadGuard);
      session.loadGuard = 0;
    }
  }

  function recordingClearStatusTimers(session) {
    if (!session) return;
    if (session.waitingTimer) { clearTimeout(session.waitingTimer); session.waitingTimer = 0; }
    if (session.stalledTimer) { clearTimeout(session.stalledTimer); session.stalledTimer = 0; }
  }

  function recordingMediaDuration(session) {
    if (!session || !session.media) return 0;
    var d = session.media.duration;
    if (isFinite(d) && d > 0) return d;
    var metaDur = Number(session.item && session.item.duration) || 0;
    return isFinite(metaDur) && metaDur > 0 ? metaDur : 0;
  }

  function recordingMediaTime(session) {
    if (!session || !session.media) return 0;
    var t = Number(session.media.currentTime) || 0;
    return isFinite(t) && t >= 0 ? t : 0;
  }

  function recordingBufferedRanges(session) {
    var out = [];
    try {
      var ranges = session && session.media && session.media.buffered;
      if (!ranges) return out;
      for (var i = 0; i < ranges.length; i++) {
        out.push({ start: ranges.start(i), end: ranges.end(i) });
      }
    } catch (e) {}
    return out;
  }

  function recordingSeekToTime(seconds) {
    var session = recordingSession;
    if (!session || !session.media) return;
    var dur = recordingMediaDuration(session);
    if (!isFinite(seconds) || dur <= 0) return;
    var target = Math.max(0, Math.min(seconds, Math.max(0, dur - 0.1)));
    try { session.media.currentTime = target; } catch (e) {}
    recordingMiniUpdateProgress(true, target, dur);
  }

  function recordingSeekPercent(pct) {
    var session = recordingSession;
    if (!session || !session.media) return;
    var dur = recordingMediaDuration(session);
    if (dur <= 0) return;
    recordingSeekToTime((Math.max(0, Math.min(100, Number(pct) || 0)) / 100) * dur);
  }

  function recordingTimeoutText(session) {
    if (session.invalidSourceVideo) return '这个录播文件尚未处理完或已损坏，暂时无法播放；请稍后刷新';
    if (session.audioElementMode) return '音频加载超时，请检查网络或切换其他格式';
    return '视频未能开始播放：可能是当前浏览器不支持此视频编码，或网络较慢；可以尝试「仅播放音频」';
  }

  function recordingStartLoadGuard(session) {
    recordingClearLoadGuard(session);
    var onLan = !!(window.NetSwitch && window.NetSwitch.isUsingLanLine && window.NetSwitch.isUsingLanLine());
    var timeoutMs = session.invalidSourceVideo ? 2500 : (session.extractingAudioTrack ? 45000 : (onLan && !session._netRetried ? 2500 : (session.audioElementMode ? 10000 : 8000)));
    session.loadGuard = setTimeout(function() {
      session.loadGuard = 0;
      if (session !== recordingSession || session.errorShown) return;
      var media = session.media;
      if (!media || media.readyState >= 1 || media.error) return;
      if (!session.invalidSourceVideo && !session._netRetried && window.NetSwitch && window.NetSwitch.failoverOnRequestError) {
        session._netRetried = true;
        var resumeAt = Number(media.currentTime) || session.startTime || 0;
        var wasPlaying = !media.paused;
        recordingSetPageStatus(session, '响应超时，正在自动切换线路…');
        window.NetSwitch.failoverOnRequestError().then(function(recovered) {
          if (session !== recordingSession) return;
          if (recovered) {
            var nextUrl = recordingMediaUrl(session.id, session.playVariant.ext, session.audioOnly, session.playVariant.kind);
            session.mediaUrl = nextUrl;
            session.startTime = resumeAt;
            session.shouldPlay = wasPlaying;
            session.started = false;
            session.media.src = nextUrl;
            session.media.load();
            recordingStartLoadGuard(session);
            return;
          }
          session.errorShown = true;
          recordingSetPageStatus(session, recordingTimeoutText(session));
        });
        return;
      }
      session.errorShown = true;
      recordingSetPageStatus(session, recordingTimeoutText(session));
    }, timeoutMs);
  }

  function recordingHandleMediaError(session) {
    if (!session || session !== recordingSession || session.errorShown) return;
    var code = session.media && session.media.error ? session.media.error.code : 0;
    if (code === 2 && !session._netRetried && window.NetSwitch && window.NetSwitch.failoverOnRequestError) {
      session._netRetried = true;
      var resumeAt = Number(session.media.currentTime) || session.startTime || 0;
      var wasPlaying = !session.media.paused;
      recordingSetPageStatus(session, '正在自动切换线路…');
      window.NetSwitch.failoverOnRequestError().then(function(recovered) {
        if (session !== recordingSession) return;
        if (recovered) {
          var nextUrl = recordingMediaUrl(session.id, session.playVariant.ext, session.audioOnly, session.playVariant.kind);
          session.mediaUrl = nextUrl;
          session.startTime = resumeAt;
          session.shouldPlay = wasPlaying;
          session.started = false;
          session.media.src = nextUrl;
          session.media.load();
          recordingStartLoadGuard(session);
          return;
        }
        session.errorShown = true;
        recordingClearLoadGuard(session);
        recordingSetPageStatus(session, '播放失败：网络读取失败');
      });
      return;
    }
    session.errorShown = true;
    recordingClearLoadGuard(session);
    var msg = '播放失败：' + (session.invalidSourceVideo ? '这个录播文件尚未处理完或已损坏' :
      (code === 2 ? '网络读取失败' : ((code === 3 || code === 4) ? '当前浏览器无法解码这个视频，可以点「仅播放音频」' : '文件损坏或格式不受支持')));
    recordingSetPageStatus(session, msg);
  }

  function recordingPauseOtherAudio() {
    if (typeof Player !== 'undefined' && Player && Player.isPlaying) {
      try { Player.togglePlay(); } catch (e) {}
    }
  }

  function recordingMiniSetIcon() {
    var session = recordingSession;
    if (!session || !session.media) return;
    var icon = (!session.media.paused && !session.media.ended) ? 'pause' : 'play_arrow';
    var btn = document.getElementById('miniPlay');
    if (btn) {
      var span = btn.querySelector('span');
      if (span) span.textContent = icon;
    }
    var fullBtn = document.getElementById('playerPlay');
    if (fullBtn) {
      var fullSpan = fullBtn.querySelector('span');
      if (fullSpan) fullSpan.textContent = icon;
    }
  }

  function recordingMiniUpdateProgress(force, overrideCur, overrideDur) {
    var session = recordingSession;
    if (!session || !session.media) return;
    if (!force && (miniDragged || seekDragging || Date.now() < seekHoldUntil)) return;
    var dur = (typeof overrideDur === 'number' && isFinite(overrideDur) && overrideDur > 0)
      ? overrideDur : recordingMediaDuration(session);
    var cur = (typeof overrideCur === 'number' && isFinite(overrideCur) && overrideCur >= 0)
      ? overrideCur : recordingMediaTime(session);
    var pct = dur > 0 ? Math.max(0, Math.min(100, (cur / dur) * 100)) : 0;
    var fill = document.getElementById('miniProgressFill');
    if (fill) fill.style.width = pct + '%';
    var ranges = recordingBufferedRanges(session);
    var buf = document.getElementById('miniBufferFill');
    if (buf) {
      buf.style.setProperty('--mini-progress-pct', pct + '%');
      buf.style.setProperty('--mini-buffer-gradient', bufferGradient('var(--mini-track-buffer)', ranges, dur));
    }
    var seekEl = document.getElementById('playerSeek');
    if (seekEl) {
      seekEl.value = pct;
      seekEl.style.setProperty('--progress-pct', pct + '%');
      seekEl.style.setProperty('--buffer-gradient', bufferGradient('var(--buffer-color)', ranges, dur));
    }
    var ct = document.getElementById('playerCurTime');
    if (ct) ct.textContent = formatTime(cur);
    var dt = document.getElementById('playerDurTime');
    if (dt) dt.textContent = formatTime(dur > 0 ? -(Math.max(0, dur - cur)) : 0);
  }

  function recordingSyncFullPlayerCover(session) {
    if (!session) return;
    var coverEl = document.getElementById('playerCover');
    var bgEl = document.getElementById('playerBg');
    if (!coverEl) return;
    var coverCss = session.thumbUrl ? ('url("' + session.thumbUrl + '")') : '';
    if (coverEl.dataset.recThumb !== (session.thumbUrl || '')) {
      coverEl.dataset.recThumb = session.thumbUrl || '';
      coverEl.style.backgroundImage = coverCss;
      if (bgEl) bgEl.style.backgroundImage = coverCss;
      var vw = window.innerWidth || 800;
      var vh = window.innerHeight || 800;
      var maxW = Math.min(vw * 0.88, 420);
      var maxH = Math.min(vh * 0.44, 420, Math.max(160, vh - 300));
      var defaultAr = 16 / 9;
      var defW = defaultAr * maxH <= maxW ? (maxH * defaultAr) : maxW;
      var defH = defW / defaultAr;
      coverEl.style.width = Math.round(defW) + 'px';
      coverEl.style.height = Math.round(defH) + 'px';
      coverEl.style.aspectRatio = String(defaultAr);
      if (session.thumbUrl) {
        var thumbSrc = session.thumbUrl;
        var probe = new Image();
        probe.onload = function() {
          if (recordingSession !== session) return;
          var curCover = document.getElementById('playerCover');
          if (!curCover || curCover.dataset.recThumb !== thumbSrc) return;
          var pvw = window.innerWidth || 800;
          var pvh = window.innerHeight || 800;
          var pMaxW = Math.min(pvw * 0.88, 420);
          var pMaxH = Math.min(pvh * 0.44, 420, Math.max(160, pvh - 300));
          var ar = (this.naturalWidth && this.naturalHeight) ? (this.naturalWidth / this.naturalHeight) : defaultAr;
          var w, h;
          if (ar * pMaxH <= pMaxW) { h = pMaxH; w = h * ar; }
          else { w = pMaxW; h = w / ar; }
          curCover.style.width = Math.round(w) + 'px';
          curCover.style.height = Math.round(h) + 'px';
          curCover.style.aspectRatio = String(ar);
          savedFullCoverRect = null;
        };
        probe.src = thumbSrc;
      }
    }
  }

  function recordingSyncFullPlayerUi() {
    var session = recordingSession;
    if (!session || !session.media) return;
    var fp = document.getElementById('fullPlayer');
    if (fp) fp.classList.add('recording-mode');
    var titleText = session.item.title || '录播';
    var topText = [session.item.source || '录播', session.item.date || ''].filter(Boolean).join(' · ') + (session.audioOnly ? ' · 仅音频' : '');
    var trackTitleEl = document.getElementById('playerTrackTitle');
    if (trackTitleEl && trackTitleEl.dataset.title !== titleText) setTitleText(trackTitleEl, titleText);
    var topTitleEl = document.getElementById('playerTopTitle');
    if (topTitleEl && topTitleEl.dataset.title !== topText) setTitleText(topTitleEl, topText);
    var subEl = document.getElementById('playerSubtitle');
    if (subEl) { subEl.classList.remove('show'); subEl.textContent = ''; }
    var miniSubEl = document.getElementById('miniSubtitle');
    if (miniSubEl) { miniSubEl.classList.remove('show'); miniSubEl.textContent = ''; }
    recordingSyncFullPlayerCover(session);
    recordingMiniSetIcon();
    recordingMiniUpdateProgress(true);
    requestAnimationFrame(refreshTitleScrollers);
  }

  function recordingMiniUpdateUi(closeNonRecordingFull) {
    var session = recordingSession;
    if (!session || !session.media) return;
    var mini = document.getElementById('miniPlayer');
    if (!mini) return;
    var fp = document.getElementById('fullPlayer');
    if (fp) {
      if (closeNonRecordingFull && !fp.classList.contains('recording-mode') && !fp.classList.contains('hidden')) {
        fp.classList.add('hidden');
      }
      fp.classList.add('recording-mode');
    }
    var fullOpen = !!(fp && !fp.classList.contains('hidden'));
    mini.classList.add('recording-mode');
    if (!fullOpen) mini.classList.remove('hidden');
    mini.style.transition = '';
    mini.style.opacity = '';
    mini.style.transform = '';
    mini.style.zIndex = '';
    if (mini._origBg !== undefined) mini.style.background = mini._origBg;
    var titleText = session.item.title || '录播';
    var title = document.getElementById('miniTitle');
    if (title) {
      if (title.dataset.title !== titleText) setTitleText(title, titleText);
      title.style.transition = '';
      title.style.opacity = '';
      title.style.transform = '';
    }
    var cover = document.getElementById('miniCover');
    if (cover) {
      cover.style.backgroundImage = 'url("' + session.thumbUrl + '")';
      cover.style.transition = '';
      cover.style.opacity = '';
      cover.style.transform = '';
      cover.style.width = '';
      cover.style.height = '';
      cover.style.overflow = '';
      cover.style.borderRadius = '';
    }
    var textEl = document.getElementById('miniText');
    if (textEl) {
      textEl.style.overflow = '';
      if (textEl._origPos !== undefined) textEl.style.position = textEl._origPos;
      if (textEl._origLeft !== undefined) textEl.style.left = textEl._origLeft;
      if (textEl._origTop !== undefined) textEl.style.top = textEl._origTop;
      if (textEl._origWidth !== undefined) textEl.style.width = textEl._origWidth;
    }
    recordingSyncFullPlayerUi();
  }

  function recordingTogglePlayback() {
    var session = recordingSession;
    if (!session || !session.media) return;
    var media = session.media;
    if (media.paused || media.ended) {
      recordingPauseOtherAudio();
      if (media.ended) { try { media.currentTime = 0; } catch (e) {} }
      try {
        var promise = media.play();
        if (promise && promise.catch) promise.catch(function() {});
      } catch (e) {}
    } else {
      try { media.pause(); } catch (e) {}
    }
  }

  function recordingStartPlayback(session) {
    if (!session || session !== recordingSession || session.started) return;
    var media = session.media;
    if (!media || media.readyState < 1) return;
    session.started = true;
    if (session.startTime > 0) {
      try {
        var t = session.startTime;
        if (isFinite(media.duration) && media.duration > 0) t = Math.min(t, Math.max(0, media.duration - 0.25));
        media.currentTime = t;
      } catch (e) {}
    }
    if (session.shouldPlay) {
      recordingPauseOtherAudio();
      try {
        var promise = media.play();
        if (promise && promise.catch) promise.catch(function() {});
      } catch (e) {}
    } else {
      try { media.pause(); } catch (e) {}
    }
  }

  function recordingApplyMediaSession(session) {
    if (!('mediaSession' in navigator) || !window.MediaMetadata) return;
    try {
      var recArtwork = (window.Player && Player.getMediaArtwork)
        ? Player.getMediaArtwork(session.thumbUrl, '', '640x360')
        : (session.thumbUrl ? [{ src: new URL(session.thumbUrl, window.location.href).href, sizes: '640x360', type: 'image/jpeg' }] : []);
      navigator.mediaSession.metadata = new MediaMetadata({
        title: session.item.title || '', artist: session.item.source || '录播', album: session.item.date || '',
        artwork: recArtwork,
      });
      navigator.mediaSession.setActionHandler('play', function() {
        if (recordingSession !== session) return;
        recordingPauseOtherAudio();
        try { session.media.play(); } catch (e) {}
      });
      navigator.mediaSession.setActionHandler('pause', function() {
        if (recordingSession !== session) return;
        try { session.media.pause(); } catch (e) {}
      });
      navigator.mediaSession.setActionHandler('seekto', function(details) {
        if (recordingSession !== session || !details || details.seekTime == null) return;
        try { session.media.currentTime = details.seekTime; } catch (e) {}
      });
      try { navigator.mediaSession.setActionHandler('previoustrack', null); } catch (e) {}
      try { navigator.mediaSession.setActionHandler('nexttrack', null); } catch (e) {}
    } catch (e) {}
  }

  function recordingBindMedia(session) {
    var media = session.media;
    var lastAdvTime = -1;
    function clearTransientStatus() {
      recordingClearStatusTimers(session);
      if (!session.errorShown && session.statusText) recordingSetPageStatus(session, '');
    }
    media.addEventListener('play', function() {
      if (session !== recordingSession) return;
      recordingPauseOtherAudio();
      recordingMiniSetIcon();
      try { if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing'; } catch (e) {}
      var fp = document.getElementById('fullPlayer');
      var mini = document.getElementById('miniPlayer');
      if (mini && (!fp || fp.classList.contains('hidden'))) mini.classList.remove('hidden');
    });
    media.addEventListener('pause', function() {
      if (session !== recordingSession) return;
      recordingMiniSetIcon();
      if (media.readyState >= 2) clearTransientStatus();
      try { if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused'; } catch (e) {}
    });
    media.addEventListener('ended', function() {
      if (session !== recordingSession) return;
      clearTransientStatus();
      recordingMiniSetIcon();
      try { if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'none'; } catch (e) {}
    });
    media.addEventListener('timeupdate', function() {
      if (session !== recordingSession) return;
      var cur = recordingMediaTime(session);
      var dur = recordingMediaDuration(session);
      if ((lastAdvTime >= 0 && cur !== lastAdvTime) || media.readyState >= 3) {
        recordingClearLoadGuard(session);
        clearTransientStatus();
      }
      lastAdvTime = cur;
      recordingMiniUpdateProgress();
      if ('mediaSession' in navigator && isFinite(dur) && dur > 0) {
        try {
          navigator.mediaSession.setPositionState({
            duration: dur,
            playbackRate: media.playbackRate || 1,
            position: Math.min(Math.max(0, cur), dur),
          });
        } catch (e) {}
      }
    });
    ['seeking', 'seeked', 'durationchange', 'progress'].forEach(function(ev) {
      media.addEventListener(ev, function() {
        if (session !== recordingSession) return;
        if ((ev === 'seeked' || ev === 'progress') && media.readyState >= 3) {
          clearTransientStatus();
        }
        recordingMiniUpdateProgress();
      });
    });
    media.addEventListener('loadstart', function() {
      if (session !== recordingSession || session.errorShown) return;
      recordingClearStatusTimers(session);
      recordingSetPageStatus(session, recordingLoadingText(session));
    });
    media.addEventListener('waiting', function() {
      if (session !== recordingSession || session.errorShown) return;
      if (media.paused || media.ended || media.readyState >= 3) return;
      if (session.waitingTimer) clearTimeout(session.waitingTimer);
      session.waitingTimer = setTimeout(function() {
        session.waitingTimer = 0;
        if (session !== recordingSession || session.errorShown) return;
        if (!media.paused && !media.ended && media.readyState < 3) {
          recordingSetPageStatus(session, '缓冲中…');
        }
      }, 600);
    });
    media.addEventListener('stalled', function() {
      if (session !== recordingSession || session.errorShown) return;
      // Browsers routinely fire `stalled` when their internal read-ahead buffer is
      // full or between HTTP range chunks even while playback continues smoothly.
      // Only show a slow-network notice if playback is genuinely starved.
      if (media.paused || media.ended || media.readyState >= 3) return;
      if (session.stalledTimer) clearTimeout(session.stalledTimer);
      var snapTime = recordingMediaTime(session);
      session.stalledTimer = setTimeout(function() {
        session.stalledTimer = 0;
        if (session !== recordingSession || session.errorShown) return;
        if (!media.paused && !media.ended && media.readyState < 3 && Math.abs(recordingMediaTime(session) - snapTime) < 0.05) {
          recordingSetPageStatus(session, '网络较慢，正在等待数据…');
        }
      }, 1800);
    });
    media.addEventListener('loadedmetadata', function() {
      if (session !== recordingSession) return;
      recordingClearLoadGuard(session);
      recordingStartPlayback(session);
      recordingMiniUpdateProgress(true);
    });
    ['loadeddata', 'canplay', 'canplaythrough', 'playing'].forEach(function(ev) {
      media.addEventListener(ev, function() {
        if (session !== recordingSession) return;
        recordingClearLoadGuard(session);
        clearTransientStatus();
      });
    });
    media.addEventListener('error', function() {
      recordingClearStatusTimers(session);
      recordingHandleMediaError(session);
    });
  }

  function recordingCreateSession(info) {
    var key = String(info.id) + '|' + String(info.playVariant.ext || '') + '|' + (info.audioElementMode ? 'a' : 'v') + '|' + (info.audioOnly ? '1' : '0');
    var media = document.createElement(info.audioElementMode ? 'audio' : 'video');
    media.id = 'recordingMedia';
    media.className = 'recording-media' + (info.audioElementMode ? ' recording-audio' : '');
    media.controls = true;
    media.preload = 'metadata';
    media.setAttribute('playsinline', '');
    media.setAttribute('webkit-playsinline', '');
    if (!info.audioElementMode) media.poster = info.thumbUrl;
    var session = {
      key: key, id: info.id, item: info.item, selectedExt: info.selectedVariant.ext,
      playVariant: info.playVariant, audioOnly: !!info.audioOnly, audioElementMode: !!info.audioElementMode,
      extractingAudioTrack: !!(info.audioOnly && info.playVariant && info.playVariant.kind === 'video'),
      invalidSourceVideo: !!info.invalidSourceVideo, thumbUrl: info.thumbUrl, mediaUrl: info.mediaUrl,
      media: media, started: false, startTime: Number(info.startTime) || 0, shouldPlay: info.shouldPlay !== false,
      statusText: '', errorShown: false, loadGuard: 0
    };
    recordingSession = session;
    recordingBindMedia(session);
    recordingApplyMediaSession(session);
    media.src = info.mediaUrl;
    return session;
  }

  function activateRecordingSession(info) {
    var key = String(info.id) + '|' + String(info.playVariant.ext || '') + '|' + (info.audioElementMode ? 'a' : 'v') + '|' + (info.audioOnly ? '1' : '0');
    var session = recordingSession;
    var reuse = !!(session && session.media && session.key === key);
    var slot;
    if (!reuse) {
      if (session) stopRecordingSession();
      session = recordingCreateSession(info);
      slot = document.getElementById('recordingMediaSlot');
      if (slot) slot.appendChild(session.media);
      recordingSetPageStatus(session, recordingLoadingText(session));
      recordingStartLoadGuard(session);
      if (session.shouldPlay) recordingPauseOtherAudio();
      if (session.media.readyState >= 1) recordingStartPlayback(session);
    } else {
      session.item = info.item;
      session.selectedExt = info.selectedVariant.ext;
      session.playVariant = info.playVariant;
      session.audioOnly = !!info.audioOnly;
      session.invalidSourceVideo = !!info.invalidSourceVideo;
      session.thumbUrl = info.thumbUrl;
      slot = document.getElementById('recordingMediaSlot');
      if (slot) slot.appendChild(session.media);
      recordingApplyMediaSession(session);
      if (info.resume) {
        session.startTime = Number(info.startTime) || 0;
        session.shouldPlay = !!info.shouldPlay;
        session.started = false;
        if (session.shouldPlay) recordingPauseOtherAudio();
        recordingStartPlayback(session);
      }
      if (session.errorShown) recordingSetPageStatus(session, session.statusText);
      else if (session.media.readyState >= 2) recordingSetPageStatus(session, '');
      else recordingSetPageStatus(session, session.statusText || recordingLoadingText(session));
    }
    recordingMiniUpdateUi(!reuse);
    return session;
  }

  function stopRecordingSession() {
    var session = recordingSession;
    if (!session) return;
    recordingSession = null;
    recordingClearLoadGuard(session);
    recordingClearStatusTimers(session);
    try { session.media.pause(); } catch (e) {}
    try { session.media.removeAttribute('src'); session.media.load(); } catch (e) {}
    if (session.media.parentNode) session.media.parentNode.removeChild(session.media);
    var mini = document.getElementById('miniPlayer');
    if (mini) {
      mini.classList.remove('recording-mode');
      if (!Player.currentTrack) mini.classList.add('hidden');
    }
    var fp = document.getElementById('fullPlayer');
    if (fp && fp.classList.contains('recording-mode')) {
      fp.classList.remove('recording-mode');
      if (!Player.currentTrack) fp.classList.add('hidden');
    }
    var coverEl = document.getElementById('playerCover');
    if (coverEl) delete coverEl.dataset.recThumb;
    if (window.NetSwitch && window.NetSwitch.onMediaIdle) window.NetSwitch.onMediaIdle();
  }

  async function showRecordingPlayerPage(id) {
    setPageTitle('录播');
    var content = document.getElementById('content');
    content.innerHTML = '<div class="loading">加载录播…</div>';
    try {
      var item = await recordingsApi('/item?id=' + encodeURIComponent(id));
      var params = new URLSearchParams(location.search);
      var hasExplicitVariant = params.has('variant');
      var hasExplicitAudio = params.has('audio');
      var wanted = String(params.get('variant') || '').toLowerCase();
      var variants = item.variants || [];
      var activeSameSession = (recordingSession && recordingSession.media && String(recordingSession.id) === String(item.id))
        ? recordingSession : null;
      if (activeSameSession && !hasExplicitVariant && !hasExplicitAudio && activeSameSession.selectedExt) {
        wanted = String(activeSameSession.selectedExt).toLowerCase();
      }
      var variant = variants.find(function(v) { return v.ext === wanted; }) ||
        variants.find(function(v) { return v.ext === item.primaryExt; }) || variants[0];
      if (!variant) throw new Error('没有可播放的格式');
      var hasVideo = variants.some(function(v) { return v.kind === 'video'; });
      var audioOnly;
      if (hasExplicitAudio) {
        audioOnly = params.get('audio') === '1' && hasVideo;
      } else if (activeSameSession && (!hasExplicitVariant || variant.ext === activeSameSession.selectedExt)) {
        audioOnly = !!(activeSameSession.audioOnly && hasVideo);
        if (audioOnly) {
          try {
            var keepUrl = '/recordings/' + encodeURIComponent(item.id) + '?variant=' + encodeURIComponent(variant.ext) + '&audio=1';
            if (location.pathname + location.search !== keepUrl) history.replaceState(history.state, '', keepUrl);
          } catch (e) {}
        }
      } else {
        audioOnly = false;
      }
      var videoCodec = String(item.videoCodec || '').toLowerCase();
      var invalidSourceVideo = variant.kind === 'video' && !audioOnly && videoCodec === 'invalid';
      var audioVariant = variants.find(function(v) { return v.kind === 'audio'; });
      var playVariant = audioOnly ? (variant.kind === 'audio' ? variant : (audioVariant || variant)) : variant;
      var audioElementMode = audioOnly || playVariant.kind === 'audio';
      var extractingAudioTrack = !!(audioOnly && playVariant.kind === 'video');
      var mediaUrl = recordingMediaUrl(item.id, playVariant.ext, audioOnly, playVariant.kind);
      var thumbUrl = withHelperToken(recordingsEndpoint('/thumb?id=' + encodeURIComponent(item.id)));
      var mediaHtml = '<div id="recordingMediaSlot"></div>';
      var variantsHtml = variants.map(function(v) {
        return '<button type="button" class="recording-variant-btn' + (v.ext === variant.ext ? ' on' : '') + '" data-variant-ext="' + esc(v.ext) + '" onclick="window.app.recordingSelectVariant(this.dataset.variantExt)">' +
          esc(String(v.ext).toUpperCase()) + ' · ' + recordingFormatSize(v.size) + '</button>';
      }).join('');
      var audioToggleHtml = '';
      if (audioOnly) {
        audioToggleHtml = '<button type="button" class="recording-audio-only-btn" onclick="window.app.recordingToggleAudioOnly()"><span class="material-symbols-rounded">videocam</span>显示视频</button>';
      } else if (variant.kind === 'video' && item.hasAudio !== false) {
        audioToggleHtml = '<button type="button" class="recording-audio-only-btn" onclick="window.app.recordingToggleAudioOnly()"><span class="material-symbols-rounded">headphones</span>仅播放音频</button>';
      }
      recordingPlayerState = { id: item.id, item: item, selectedVariant: variant, playVariant: playVariant, audioOnly: audioOnly };
      var backHtml = '<button class="book-back" onclick="window.app.goBack(\'/recordings\')">← 返回录播</button>';
      var titleHtml = '<h1 class="recording-player-title">' + esc(item.title || '') + '</h1>';
      var metaHtml = '<p class="recording-player-meta">' + esc([item.source || '', item.date || ''].filter(Boolean).join(' · ')) + (audioOnly ? ' · 仅音频' : '') + '</p>';
      var actionsHtml = audioToggleHtml ? '<div class="recording-player-actions">' + audioToggleHtml + '</div>' : '';
      var variantsRowHtml = variants.length > 1 ? '<div class="recording-variant-row">' + variantsHtml + '</div>' : '';
      var mediaBlockHtml = '<div class="recording-player-media">' + mediaHtml + '<div id="recordingMediaStatus" class="recording-media-status show">' +
        (invalidSourceVideo ? '这个录播文件尚未处理完或已损坏，正在检查…' : (extractingAudioTrack ? '正在提取纯音轨…' : (audioElementMode ? '正在加载音频…' : '正在加载视频…'))) + '</div></div>';
      if (audioElementMode) {
        content.innerHTML = '<div class="recording-player-page recording-player-audio fade-in">' +
          '<div class="recording-audio-hero">' +
          '<div class="recording-audio-hero-bg" style="background-image:url(\'' + esc(thumbUrl) + '\')"></div>' +
          '<div class="recording-audio-hero-shade"></div>' +
          '<div class="recording-audio-hero-inner">' +
          backHtml +
          '<img class="recording-player-cover" loading="eager" src="' + esc(thumbUrl) + '" alt="">' +
          titleHtml + metaHtml + actionsHtml + mediaBlockHtml + variantsRowHtml +
          '</div></div></div>';
      } else {
        content.innerHTML = '<div class="recording-player-page recording-player-video fade-in">' +
          '<div class="recording-player-content">' +
          backHtml + titleHtml + metaHtml + actionsHtml + mediaBlockHtml + variantsRowHtml +
          '</div></div>';
      }
      applyWorkCoverColor(thumbUrl, '.recording-player-page');
      content.scrollTop = 0;
      var resume = recordingPlayResume && recordingPlayResume.id === item.id ? recordingPlayResume : null;
      recordingPlayResume = null;
      var startTime = resume && isFinite(resume.time) ? Math.max(0, Number(resume.time) || 0) : 0;
      var shouldPlay = resume ? !!resume.playing : true;
      activateRecordingSession({
        id: item.id,
        item: item,
        selectedVariant: variant,
        playVariant: playVariant,
        audioOnly: audioOnly,
        audioElementMode: audioElementMode,
        mediaUrl: mediaUrl,
        thumbUrl: thumbUrl,
        invalidSourceVideo: invalidSourceVideo,
        startTime: startTime,
        shouldPlay: shouldPlay,
        resume: resume
      });
    } catch (err) {
      content.innerHTML = '<div class="books-empty">加载录播失败：' + esc(err.message || '未知错误') + '</div>';
    }
  }

  // ==================== 管理后台 ====================
  var adminTab = 'works', adminSocket = null, adminConfig = null, scanLogs = [], scanStatus = 'idle';
  var scanAutoScroll = localStorage.getItem('kikoeru-scan-autoscroll') !== 'false';
  async function showAdminPage() {
    setPageTitle('管理后台');
    ensureSocket();
    $('#content').innerHTML = '<div class="admin-page fade-in">' +
      '<header class="page-header admin-header">' +
        '<div class="page-header-row">' +
          '<div class="page-header-title-wrap"><h1 class="page-header-title">管理后台</h1></div>' +
          '<div class="admin-tabs" role="tablist">' +
            '<button type="button" class="admin-tab' + (adminTab==='works'?' active':'') + '" onclick="window.app.switchAdminTab(\'works\')">作品库</button>' +
            '<button type="button" class="admin-tab' + (adminTab==='members'?' active':'') + '" onclick="window.app.switchAdminTab(\'members\')">成员</button>' +
            '<button type="button" class="admin-tab' + (adminTab==='config'?' active':'') + '" onclick="window.app.switchAdminTab(\'config\')">配置</button>' +
          '</div>' +
        '</div>' +
      '</header>' +
      '<div id="adminTabContent" class="admin-tab-content"></div></div>';
    renderAdminTab();
  }
  self.switchAdminTab = function(tab) { stopAdminStoragePoll(); adminTab = tab; document.querySelectorAll('.admin-tab').forEach(function(el) { el.classList.remove('active'); }); var btn = document.querySelector('.admin-tab[onclick*="' + tab + '"]'); if (btn) btn.classList.add('active'); renderAdminTab(); };
  function renderAdminTab() { var c = document.getElementById('adminTabContent'); if (!c) return; if (adminTab==='works') renderWorksTab(c); else if (adminTab==='members') renderMembersTab(c); else if (adminTab==='config') renderConfigTab(c); }
  function ensureSocket() {
    if (adminSocket && adminSocket.connected) return Promise.resolve();
    if (adminSocket) {
      try { adminSocket.close(); } catch (e) {}
      adminSocket = null;
    }
    if (typeof io === 'undefined') return Promise.reject(new Error('socket.io 库未加载'));
    var token = API.getToken();
    scanLogs.push({time: new Date(), msg: '正在建立 WebSocket 连接...', level: 'info'}); renderScanLogs();
    return new Promise(function(resolve, reject) {
      var done = false;
      var timeout = setTimeout(function() { if (!done) { done = true; reject(new Error('连接超时')); } }, 10000);
      adminSocket = io(API.getBase() || window.location.origin, { query: 'auth_token=' + encodeURIComponent(token), transports: ['websocket', 'polling'] });
      adminSocket.on('connect', function() { if (done) return; done = true; clearTimeout(timeout); scanLogs.push({time: new Date(), msg: 'WebSocket 连接成功', level: 'success'}); renderScanLogs(); resolve(); });
      adminSocket.on('error', function(err) { if (done) return; done = true; clearTimeout(timeout); reject(new Error(err || '连接被拒绝')); });
      adminSocket.on('disconnect', function(r) { scanLogs.push({time: new Date(), msg: 'WebSocket 断开: ' + r, level: 'error'}); scanStatus = 'error'; renderScanLogs(); });
      adminSocket.on('SCAN_MAIN_LOGS', function(p) { var logs = p.mainLogs || []; (Array.isArray(logs)?logs:[logs]).forEach(function(log) { var text = typeof log==='string'?log:(log&&log.task?log.task+(log.msg?': '+log.msg:''):(log&&log.msg?log.msg:JSON.stringify(log))); scanLogs.push({time: new Date(), msg: text, level: /失败|错误|异常|ERROR|Traceback/i.test(text) ? 'error' : 'info'}); }); renderScanLogs(); });
      adminSocket.on('SCAN_TASKS', function(p) { var tasks = p.tasks || []; if (tasks.length) tasks.forEach(function(t) { scanLogs.push({time: new Date(), msg: typeof t==='string'?t:(t.task||JSON.stringify(t)), level: 'info'}); }); else scanLogs.push({time: new Date(), msg: '待处理任务: 0', level: 'info'}); renderScanLogs(); });
      adminSocket.on('SCAN_FINISHED', function() { scanStatus = 'done'; scanLogs.push({time: new Date(), msg: '扫描完成', level: 'success'}); renderScanLogs(); });
      adminSocket.on('SCAN_FAILED_TASKS', function(p) { var fails = p.failedTasks || []; scanStatus = 'error'; (Array.isArray(fails)?fails:[fails]).forEach(function(f) { scanLogs.push({time: new Date(), msg: '失败: ' + (typeof f==='string'?f:(f.task||f.msg||JSON.stringify(f))), level: 'error'}); }); renderScanLogs(); });
      adminSocket.on('SCAN_STARTED', function() { scanStatus = 'running'; renderScanLogs(); });
    });
  }
  function syncScanActionButtons() {
    var running = scanStatus === 'running';
    ['scanNewBtn', 'scanUpdateBtn', 'scanLyricBtn'].forEach(function(id) {
      var b = document.getElementById(id);
      if (b) b.disabled = running;
    });
    var killBtn = document.getElementById('scanKillBtn');
    if (killBtn) killBtn.classList.toggle('hidden', !running);
  }
  function renderScanLogs() {
    var el = document.getElementById('scanLogs');
    if (!el) return;
    var lines = scanLogs.slice(-800);
    if (!lines.length) {
      el.innerHTML = '<div class="scan-empty"><span class="material-symbols-rounded">terminal</span><p>点击上方扫描按钮后，实时日志会显示在这里</p></div>';
    } else {
      el.innerHTML = lines.map(function(l) {
        var level = l.level || (l.error ? 'error' : 'info');
        var t = l.time.toTimeString().slice(0, 8);
        return '<div class="scan-line level-' + level + '"><span class="scan-time">' + t + '</span><span class="scan-msg">' + esc(l.msg) + '</span></div>';
      }).join('');
    }
    var count = document.getElementById('scanLogCount');
    if (count) count.textContent = lines.length + ' 条';
    var badge = document.getElementById('scanStatusBadge');
    if (badge) {
      var map = { idle: ['空闲', 'idle'], running: ['扫描中', 'running'], done: ['已完成', 'done'], error: ['有错误', 'error'] };
      var st = map[scanStatus] || map.idle;
      badge.className = 'scan-status ' + st[1];
      badge.textContent = st[0];
    }
    syncScanActionButtons();
    if (scanAutoScroll) el.scrollTop = el.scrollHeight;
  }

  self.toggleScanAutoScroll = function(on) {
    scanAutoScroll = !!on;
    localStorage.setItem('kikoeru-scan-autoscroll', scanAutoScroll ? 'true' : 'false');
    if (scanAutoScroll) {
      var el = document.getElementById('scanLogs');
      if (el) el.scrollTop = el.scrollHeight;
    }
  };
  self.clearScanLogs = function() {
    scanLogs = [];
    scanStatus = 'idle';
    renderScanLogs();
  };
  self.copyScanLogs = function() {
    if (!scanLogs.length) { toast('暂无日志'); return; }
    var text = scanLogs.map(function(l) { return l.time.toTimeString().slice(0, 8) + ' ' + l.msg; }).join('\n');
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function() { toast('日志已复制'); }).catch(function() { toast('复制失败', 'error'); });
    } else {
      toast('当前浏览器不支持复制', 'error');
    }
  };

  function renderWorksTab(el) {
    var running = scanStatus === 'running';
    el.innerHTML = [
      '<div class="scan-workspace">',
      '<div class="scan-toolbar">',
      '<div class="scan-toolbar-group">',
      '<button type="button" id="scanNewBtn" class="scan-pill primary" onclick="window.app.startScan()"' + (running ? ' disabled' : '') + '><span class="material-symbols-rounded">radar</span><span>扫描新作品</span></button>',
      '<button type="button" id="scanUpdateBtn" class="scan-pill" onclick="window.app.startUpdate()"' + (running ? ' disabled' : '') + '><span>更新元数据</span></button>',
      '<button type="button" id="scanLyricBtn" class="scan-pill" onclick="window.app.startLyricScan()"' + (running ? ' disabled' : '') + '><span>扫描歌词</span></button>',
      '</div>',
      '<button type="button" id="scanKillBtn" class="scan-pill danger' + (running ? '' : ' hidden') + '" onclick="window.app.killScan()"><span class="material-symbols-rounded">stop_circle</span><span>中断</span></button>',
      '</div>',
      '<div class="scan-card">',
      '<div class="scan-card-head">',
      '<div class="scan-card-title"><span>运行日志</span><span id="scanStatusBadge" class="scan-status idle">空闲</span></div>',
      '<div class="scan-tools">',
      '<label class="scan-auto"><input type="checkbox"' + (scanAutoScroll ? ' checked' : '') + ' onchange="window.app.toggleScanAutoScroll(this.checked)"><span>自动滚动</span></label>',
      '<button type="button" class="scan-tool" onclick="window.app.copyScanLogs()" title="复制日志" aria-label="复制日志"><span class="material-symbols-rounded">content_copy</span></button>',
      '<button type="button" class="scan-tool" onclick="window.app.clearScanLogs()" title="清空日志" aria-label="清空日志"><span class="material-symbols-rounded">delete_sweep</span></button>',
      '</div></div>',
      '<div class="scan-log" id="scanLogs"></div>',
      '</div></div>',
    ].join('');
    renderScanLogs();
  }
  async function checkSocket() { try { await ensureSocket(); return true; } catch(e) { scanStatus = 'error'; renderScanLogs(); toast('WebSocket 连接失败: ' + (e.message || e), 'error'); return false; } }
  self.startScan = async function() { if (!(await checkSocket())) return; scanStatus = 'running'; scanLogs = [{time: new Date(), msg: '正在启动 Scanner...', level: 'info'}]; renderScanLogs(); adminSocket.emit('PERFORM_SCAN'); };
  self.startUpdate = async function() { if (!(await checkSocket())) return; scanStatus = 'running'; scanLogs = [{time: new Date(), msg: '正在启动 Updater...', level: 'info'}]; renderScanLogs(); adminSocket.emit('PERFORM_UPDATE'); };
  self.startLyricScan = async function() { if (!(await checkSocket())) return; scanStatus = 'running'; scanLogs = [{time: new Date(), msg: '正在启动歌词扫描...', level: 'info'}]; renderScanLogs(); adminSocket.emit('PERFORM_LYRIC_SCAN'); };
  self.killScan = async function() { if (!(await checkSocket())) return; scanLogs.push({time: new Date(), msg: '已请求中断当前扫描任务', level: 'warn'}); renderScanLogs(); adminSocket.emit('KILL_SCAN_PROCESS'); };
  var adminStoragePollTimer = 0;
  function stopAdminStoragePoll() {
    if (adminStoragePollTimer) {
      clearTimeout(adminStoragePollTimer);
      adminStoragePollTimer = 0;
    }
  }
  function formatStorageBytes(bytes) {
    var n = Number(bytes) || 0;
    if (n <= 0) return '0 B';
    var units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
    var i = 0;
    while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
    if (i === 0) return Math.round(n) + ' B';
    return (n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2)) + ' ' + units[i];
  }
  function formatStorageTime(ts) {
    if (!ts) return '尚未扫描';
    try {
      var d = new Date(ts);
      var pad = function(x) { return x < 10 ? '0' + x : String(x); };
      return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
    } catch (e) { return ''; }
  }
  function setStorageRefreshBusy(busy, progressText) {
    var btn = document.getElementById('adminStorageRefreshBtn');
    if (!btn) return;
    btn.disabled = !!busy;
    var label = btn.querySelector('.storage-refresh-label');
    if (label) label.textContent = busy ? (progressText || '统计中...') : '刷新容量';
    btn.classList.toggle('is-scanning', !!busy);
  }
  function renderAdminStorageOverview(report) {
    var wrap = document.getElementById('adminStorageOverview');
    if (!wrap || !report || !report.totals) return;
    var t = report.totals;
    var total = Math.max(0, Number(t.totalBytes) || 0);
    var segs = [
      { key: 'audio', label: '音声', count: t.audioCount || 0, unit: '部', bytes: Number(t.audioBytes) || 0 },
      { key: 'books', label: '本子', count: t.booksCount || 0, unit: '本', bytes: Number(t.booksBytes) || 0 },
      { key: 'tg', label: 'TG本子', count: t.tgCount || 0, unit: '本', bytes: Number(t.tgBytes) || 0 },
      { key: 'recordings', label: '录播', count: t.recordingsCount || 0, unit: '个', bytes: Number(t.recordingsBytes) || 0 },
    ];
    var barHtml = '';
    segs.forEach(function(s) {
      if (total <= 0 || s.bytes <= 0) return;
      var pct = Math.max(0.8, (s.bytes / total) * 100);
      barHtml += '<div class="storage-bar-seg seg-' + s.key + '" style="width:' + pct.toFixed(2) + '%" title="' + esc(s.label + ' ' + formatStorageBytes(s.bytes)) + '"></div>';
    });
    var legendHtml = segs.map(function(s) {
      return '<span class="storage-legend-item"><i class="storage-dot seg-' + s.key + '"></i>' + esc(s.label) + ' ' + esc(String(s.count)) + s.unit + ' · <strong>' + esc(formatStorageBytes(s.bytes)) + '</strong></span>';
    }).join('');
    var scanMeta = '';
    if (report.scanning) {
      var p = report.progress || {};
      var pt = p.total ? ('统计中 ' + (p.done || 0) + '/' + p.total) : '正在扫描磁盘...';
      scanMeta = '<span class="storage-scan-badge is-scanning">' + esc(pt) + '</span>';
    } else if (report.updatedAt) {
      scanMeta = '<span class="storage-scan-badge">更新于 ' + esc(formatStorageTime(report.updatedAt)) + '</span>';
    }
    wrap.innerHTML = '<div class="storage-overview-card">' +
      '<div class="storage-overview-head">' +
        '<div class="storage-overview-total"><span class="storage-overview-label">总磁盘占用</span><strong>' + esc(formatStorageBytes(total)) + '</strong></div>' +
        scanMeta +
      '</div>' +
      '<div class="storage-bar-track">' + barHtml + '</div>' +
      '<div class="storage-legend">' + legendHtml + '</div>' +
    '</div>';
  }
  function applyAdminUserStorage(report) {
    renderAdminStorageOverview(report);
    var map = {};
    (report && report.users || []).forEach(function(u) { map[u.name] = u; });
    document.querySelectorAll('[data-user-storage]').forEach(function(cell) {
      var name = cell.getAttribute('data-user-storage');
      var u = map[name];
      if (!u) {
        cell.innerHTML = '<span class="user-storage-total">—</span>';
        return;
      }
      var total = Number(u.totalBytes) || 0;
      var chips = [];
      if ((u.audioBytes || 0) > 0 || (u.audioCount || 0) > 0) {
        chips.push('<span class="storage-chip chip-audio">音声 ' + (u.audioCount || 0) + ' 部 · ' + esc(formatStorageBytes(u.audioBytes)) + '</span>');
      }
      if ((u.booksBytes || 0) > 0 || (u.booksCount || 0) > 0) {
        chips.push('<span class="storage-chip chip-books">本子 ' + (u.booksCount || 0) + ' 本 · ' + esc(formatStorageBytes(u.booksBytes)) + '</span>');
      }
      if ((u.tgBytes || 0) > 0 || (u.tgCount || 0) > 0) {
        chips.push('<span class="storage-chip chip-tg">TG本子 ' + (u.tgCount || 0) + ' 本 · ' + esc(formatStorageBytes(u.tgBytes)) + '</span>');
      }
      if ((u.recordingsBytes || 0) > 0 || (u.recordingsCount || 0) > 0) {
        chips.push('<span class="storage-chip chip-recordings">录播 ' + (u.recordingsCount || 0) + ' 个 · ' + esc(formatStorageBytes(u.recordingsBytes)) + '</span>');
      }
      if (!chips.length) {
        chips.push('<span class="storage-chip chip-empty">暂无独立下载数据</span>');
      }
      if ((u.favAudioCount || 0) > 0) {
        chips.push('<span class="storage-chip chip-fav">收藏音声 ' + u.favAudioCount + ' 部</span>');
      }
      cell.innerHTML = '<div class="user-storage-total">' + esc(formatStorageBytes(total)) + '</div>' +
        '<div class="user-storage-chips">' + chips.join('') + '</div>';
    });
  }
  async function fetchAdminUserStorage(force) {
    stopAdminStoragePoll();
    var headers = {};
    var token = API.getToken();
    if (token) headers['Authorization'] = 'Bearer ' + token;
    var relUrl = force ? '/api/helper/api/admin/user-storage/refresh' : '/api/helper/api/admin/user-storage';
    if (force) setStorageRefreshBusy(true, '启动中...');
    try {
      var res = await helperFetchWithRetry(function() { return API.resolveUrl(relUrl); }, { method: force ? 'POST' : 'GET', headers: headers });
      if (!res.ok) {
        var errBody = await res.json().catch(function() { return {}; });
        throw new Error(errBody.error || ('HTTP ' + res.status));
      }
      var report = await res.json();
      if (adminTab !== 'members' || !document.getElementById('adminStorageOverview')) return;
      applyAdminUserStorage(report);
      if (report.scanning) {
        var p = report.progress || {};
        setStorageRefreshBusy(true, p.total ? ('统计中 ' + (p.done || 0) + '/' + p.total) : '统计中...');
        adminStoragePollTimer = setTimeout(function() {
          if (adminTab !== 'members' || !document.getElementById('adminStorageOverview')) { stopAdminStoragePoll(); return; }
          fetchAdminUserStorage(false);
        }, 1500);
      } else {
        setStorageRefreshBusy(false);
      }
    } catch (e) {
      setStorageRefreshBusy(false);
      var ov = document.getElementById('adminStorageOverview');
      if (ov && !ov.querySelector('.storage-overview-card')) {
        ov.innerHTML = '<div class="storage-overview-error">容量统计暂不可用：' + esc(e.message || String(e)) + '</div>';
      }
    }
  }
  self.refreshUserStorage = function() {
    fetchAdminUserStorage(true);
  };
  async function renderMembersTab(el) {
    stopAdminStoragePoll();
    el.innerHTML = '<div class="admin-section">' +
      '<div class="admin-members-head">' +
        '<div><p class="admin-section-label">成员管理</p><p class="admin-section-desc">查看各账号添加的音声、本子、TG 本子与录播磁盘占用</p></div>' +
        '<div class="admin-members-actions">' +
          '<button type="button" id="adminStorageRefreshBtn" class="btn-secondary storage-refresh-btn" onclick="window.app.refreshUserStorage()"><span class="material-symbols-rounded">refresh</span><span class="storage-refresh-label">刷新容量</span></button>' +
          '<button type="button" class="btn-primary" onclick="window.app.showAddUserDialog()">新增用户</button>' +
        '</div>' +
      '</div>' +
      '<div id="adminStorageOverview" class="admin-storage-overview"></div>' +
      '<div id="userTableWrap"><div class="loading">加载中...</div></div>' +
    '</div>';
    try {
      var data = await API.getUsers();
      var users = data.users || [];
      var html = '<table class="user-table user-storage-table"><thead><tr><th>用户名</th><th>用户组</th><th>数据大小</th><th>操作</th></tr></thead><tbody>';
      users.forEach(function(u) {
        html += '<tr>' +
          '<td data-label="用户名"><span class="user-name">' + esc(u.name) + '</span>' + (u.name==='admin'?' <span class="badge-admin">admin</span>':'') + '</td>' +
          '<td data-label="用户组"><span class="badge-group">' + esc(u.group||'user') + '</span></td>' +
          '<td data-label="数据大小" class="user-storage-cell" data-user-storage="' + esc(u.name) + '"><span class="storage-chip chip-empty">统计中...</span></td>' +
          '<td class="user-actions">' + '<button class="btn-small" data-user-name="' + esc(u.name) + '" onclick="window.app.showChangePwdDialog(this.dataset.userName)">修改密码</button>' + (u.name!=='admin'?'<button class="btn-small btn-danger" data-user-name="' + esc(u.name) + '" onclick="window.app.confirmDeleteUser(this.dataset.userName)">删除</button>':'<span style="color:var(--text-dim);font-size:0.82rem;margin-left:4px">受保护</span>') + '</td>' +
        '</tr>';
      });
      html += '</tbody></table>';
      if (!users.length) html = '<p class="empty">暂无用户</p>';
      var wrap = document.getElementById('userTableWrap');
      if (wrap) wrap.innerHTML = html;
      fetchAdminUserStorage(false);
    } catch (e) {
      var errWrap = document.getElementById('userTableWrap');
      if (errWrap) errWrap.innerHTML = '<div class="error">加载用户失败: ' + esc(e.message) + '</div>';
    }
  }
  var pendingDialogUserName = '';
  self.showAddUserDialog = function() { showDialog('<div class="dialog-overlay" onclick="window.app.closeDialog()"><div class="dialog" onclick="event.stopPropagation()"><h3>新增用户</h3><form onsubmit="window.app.submitAddUser();return false"><label>用户名<input id="newUserName" placeholder="2~32 个字符" required minlength="2" maxlength="32"></label><label>密码<input id="newUserPass" type="password" placeholder="至少 3 个字符" required minlength="3" maxlength="64"></label><label>用户组<select id="newUserGroup"><option value="user">user</option><option value="guest">guest</option></select></label><div class="dialog-btns"><button type="submit" class="btn-primary">创建</button><button type="button" class="btn-secondary" onclick="window.app.closeDialog()">取消</button></div></form></div></div>'); };
  self.submitAddUser = async function() { var n = document.getElementById('newUserName').value.trim(), p = document.getElementById('newUserPass').value.trim(), g = document.getElementById('newUserGroup').value; if (!n||n.length<2||!p||p.length<3) { toast('用户名至少 2 位，密码至少 3 位','error'); return; } try { await API.createUser(n,p,g); toast('用户 '+n+' 创建成功'); self.closeDialog(); renderMembersTab(document.getElementById('adminTabContent')); } catch(e) { toast(e.message,'error'); } };
  self.showChangePwdDialog = function(name) { pendingDialogUserName = String(name || ''); showDialog('<div class="dialog-overlay" onclick="window.app.closeDialog()"><div class="dialog" onclick="event.stopPropagation()"><h3>修改 ' + esc(pendingDialogUserName) + ' 的密码</h3><form onsubmit="window.app.submitChangePwd();return false"><label>新密码<input id="chPwdInput" type="password" placeholder="至少 3 个字符" required minlength="3" maxlength="64"></label><div class="dialog-btns"><button type="submit" class="btn-primary">确认</button><button type="button" class="btn-secondary" onclick="window.app.closeDialog()">取消</button></div></form></div></div>'); };
  self.submitChangePwd = async function(name) { var target = name != null ? String(name) : pendingDialogUserName; var p = document.getElementById('chPwdInput').value.trim(); if (!p||p.length<3) { toast('密码至少 3 位','error'); return; } try { await API.updateUserPassword(target,p); toast('密码修改成功'); self.closeDialog(); } catch(e) { toast(e.message,'error'); } };
  self.confirmDeleteUser = function(name) { pendingDialogUserName = String(name || ''); showDialog('<div class="dialog-overlay" onclick="window.app.closeDialog()"><div class="dialog" onclick="event.stopPropagation()"><h3>确认删除</h3><p>确定要删除用户 <strong>' + esc(pendingDialogUserName) + '</strong> 吗？此操作不可撤销。</p><div class="dialog-btns"><button class="btn-danger" onclick="window.app.submitDeleteUser()">删除</button><button class="btn-secondary" onclick="window.app.closeDialog()">取消</button></div></div></div>'); };
  self.submitDeleteUser = async function(name) { var target = name != null ? String(name) : pendingDialogUserName; try { await API.deleteUser([{name:target}]); toast('已删除 '+target); self.closeDialog(); renderMembersTab(document.getElementById('adminTabContent')); } catch(e) { toast(e.message,'error'); } };
  async function renderConfigTab(el) {
    el.innerHTML = '<div id="configFormWrap"><div class="loading">加载中...</div></div>';
    try {
      var d = await API.getConfig();
      adminConfig = d.config || {};
      var h = '<div class="settings-group"><p class="settings-group-label">服务器</p>' + cfgRow('监听端口','listenPort','number','','8888') + cfgToggle('阻止远程连接','blockRemoteConnection') + cfgToggle('启用 HTTPS','httpsEnabled') + cfgRow('HTTPS 端口','httpsPort','number','','8443') + cfgToggle('启用 IPv6','enableIPV6') + cfgToggle('位于反向代理后','behindProxy') + cfgToggle('启用 Gzip','enableGzip') + '</div>' +
        '<div class="settings-group"><p class="settings-group-label">扫描</p>' + cfgRow('最大并行数','maxParallelism','number','','16') + cfgRow('扫描递归深度','scannerMaxRecursionDepth','number','','2') + cfgToggle('启用文件监听','enableFileWatcher') + cfgRow('重要文件夹规则','importantWorkTreeOption','text') + '</div>' +
        '<div class="settings-group"><p class="settings-group-label">显示</p>' + cfgRow('每页作品数','pageSize','number','','12') + cfgRow('标签语言','tagLanguage','text','','zh-cn') + cfgRow('倒回秒数','rewindSeekTime','number','','5') + cfgRow('快进秒数','forwardSeekTime','number','','30') + '</div>' +
        '<div class="settings-group"><p class="settings-group-label">网络</p>' + cfgRow('代理主机','httpProxyHost','text') + cfgRow('代理端口','httpProxyPort','number','','0') + cfgRow('DLsite 超时 (ms)','dlsiteTimeout','number','','10000') + cfgRow('HVDB 超时 (ms)','hvdbTimeout','number','','10000') + cfgRow('重试次数','retry','number','','5') + cfgRow('重试延迟 (ms)','retryDelay','number','','2000') + '</div>' +
        '<div class="settings-group"><p class="settings-group-label">元数据</p>' + cfgToggle('启动认证','auth') + cfgRow('Token 有效期 (秒)','expiresIn','number','','2592000') + cfgToggle('检查更新','checkUpdate') + cfgToggle('检查 Beta 更新','checkBetaUpdate') + '</div>' +
        '<div class="settings-group"><p class="settings-group-label">媒体</p>' + cfgToggle('媒体卸载','offloadMedia') + cfgRow('流媒体路径','offloadStreamPath','text') + cfgRow('下载路径','offloadDownloadPath','text') + cfgRow('转码保留数','transcodeKeepCount','number','','200') + '</div>' +
        '<div style="margin-top:20px"><button class="btn-primary" onclick="window.app.saveConfigForm()">保存配置</button></div>';
      document.getElementById('configFormWrap').innerHTML = h;
    } catch (e) { document.getElementById('configFormWrap').innerHTML = '<div class="error">加载配置失败: ' + esc(e.message) + '</div>'; }
  }
  function cfgRow(l,k,t,p,d) { var v = adminConfig[k]; if (v===undefined||v===null) v = d||''; return '<label class="cfg-row"><span>' + l + '</span><input type="' + (t||'text') + '" data-cfg-key="' + k + '" value="' + esc(String(v)) + '" placeholder="' + (p||'') + '"></label>'; }
  function cfgToggle(l,k) { var c = adminConfig[k] ? ' checked' : ''; return '<label class="cfg-row"><span>' + l + '</span><label class="cfg-switch"><input type="checkbox" data-cfg-key="' + k + '"' + c + '><span class="cfg-slider"></span></label></label>'; }
  self.saveConfigForm = async function() {
    var changes = {};
    document.querySelectorAll('[data-cfg-key]').forEach(function(el) { var k = el.dataset.cfgKey, v; if (el.type==='checkbox') v = el.checked; else if (el.type==='number') v = el.value===''?null:Number(el.value); else v = el.value; if (adminConfig[k]!==v) changes[k] = v; });
    if (Object.keys(changes).length===0) { toast('没有需要保存的更改'); return; }
    try { await API.saveConfig(changes); Object.keys(changes).forEach(function(k) { adminConfig[k] = changes[k]; }); toast('配置已保存'); } catch(e) { toast('保存失败: ' + e.message,'error'); }
  };
  var dialogCloseTimer = 0;
  function onDialogKeyDown(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      self.closeDialog();
    }
  }
  function showDialog(html) {
    if (dialogCloseTimer) { clearTimeout(dialogCloseTimer); dialogCloseTimer = 0; }
    var old = document.getElementById('dialogContainer');
    if (old) old.remove();
    var div = document.createElement('div');
    div.id = 'dialogContainer';
    div.innerHTML = html;
    div.querySelectorAll('.dialog').forEach(function(dlg) {
      dlg.classList.add('liquid-glass');
      if (!dlg.getAttribute('data-glass-variant')) dlg.setAttribute('data-glass-variant', 'sheet');
    });
    document.body.appendChild(div);
    document.addEventListener('keydown', onDialogKeyDown);
    var overlay = div.querySelector('.dialog-overlay');
    if (overlay) {
      void overlay.offsetHeight;
      requestAnimationFrame(function() {
        if (overlay.isConnected) overlay.classList.add('dialog-open');
      });
    }
  }
  self.closeDialog = function() {
    document.removeEventListener('keydown', onDialogKeyDown);
    var old = document.getElementById('dialogContainer');
    if (!old) return;
    var overlay = old.querySelector('.dialog-overlay');
    if (!overlay || overlay.classList.contains('dialog-closing')) {
      old.remove();
      return;
    }
    overlay.classList.remove('dialog-open');
    overlay.classList.add('dialog-closing');
    if (dialogCloseTimer) clearTimeout(dialogCloseTimer);
    dialogCloseTimer = setTimeout(function() {
      dialogCloseTimer = 0;
      if (old.isConnected) old.remove();
    }, 220);
  };

  // ==================== 播放器 (Apple Music style) ====================
  var currentLyric = [], lyricActiveIndex = -1, subtitleLoadSeq = 0;
  var playerTransitionActive = false;
  var seekDragging = false, seekDragRaf = 0, seekDragLastPct = 0;
  var globalPageAudio = [];

  function parseLyric(text) {
    if (!text) return [];
    var t = String(text).replace(/^\uFEFF+/, '').replace(/\r\n?/g, '\n').trim();
    if (!t) return [];
    var hasArrow = /(?:^|\n)\s*(?:\d{1,2}:)?\d{1,2}:\d{2}(?:[.,]\d{1,3})?\s*-->\s*(?:\d{1,2}:)?\d{1,2}:\d{2}(?:[.,]\d{1,3})?/.test(t);
    var lines = [];
    if (/^WEBVTT/i.test(t)) lines = parseVTT(t);
    else if (hasArrow) lines = parseSRT(t);
    else if (/(?:^|\n)\s*Dialogue\s*:/i.test(t)) lines = parseASS(t);
    else lines = parseLRC(t);

    // Fallback across formats if primary detector yielded nothing (e.g. numbered LRC or non-standard headers)
    if (!lines.length) lines = parseLRC(t);
    if (!lines.length) lines = parseSRT(t);
    if (!lines.length) lines = parseVTT(t);
    if (!lines.length) lines = parseASS(t);

    lines.sort(function(a, b) { return a.start - b.start; });
    return lines;
  }
  function parseFracSeconds(raw) {
    if (!raw) return 0;
    var s = String(raw);
    if (s.length === 1) return parseInt(s, 10) / 10;
    if (s.length === 2) return parseInt(s, 10) / 100;
    return parseInt(s.slice(0, 3), 10) / 1000;
  }
  function cleanSubtitleLine(raw) {
    return String(raw || '')
      .replace(/\{\\[^}]*\}/g, '')
      .replace(/<[^>]+>/g, '')
      .replace(/\\N|\\n/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }
  function parseLRC(text) {
    var offsetSec = 0;
    var offMatch = /\[offset:\s*([+-]?\d+)\s*\]/i.exec(text);
    if (offMatch) offsetSec = (parseInt(offMatch[1], 10) || 0) / 1000;

    var events = [];
    var tagRe = /\[(?:(\d+):)?(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
    var rawLines = text.split('\n');
    for (var li = 0; li < rawLines.length; li++) {
      var line = rawLines[li];
      tagRe.lastIndex = 0;
      var stamps = [];
      var m;
      while ((m = tagRe.exec(line)) !== null) {
        var hr = m[1] ? parseInt(m[1], 10) : 0;
        var min = parseInt(m[2], 10);
        var sec = parseInt(m[3], 10);
        var frac = parseFracSeconds(m[4]);
        var t = Math.max(0, hr * 3600 + min * 60 + sec + frac + offsetSec);
        stamps.push(t);
      }
      if (!stamps.length) continue;
      var txt = cleanSubtitleLine(line.replace(tagRe, ''));
      for (var si = 0; si < stamps.length; si++) {
        events.push({ start: stamps[si], text: txt });
      }
    }
    events.sort(function(a, b) { return a.start - b.start; });
    var result = [];
    for (var i = 0; i < events.length; i++) {
      var ev = events[i];
      if (!ev.text) continue; // Blank timestamp line acts purely as an end marker for the previous line
      var nextStart = (i + 1 < events.length) ? events[i + 1].start : (ev.start + 6);
      if (nextStart <= ev.start) nextStart = ev.start + 5;
      result.push({ start: ev.start, end: nextStart, text: ev.text });
    }
    return result;
  }
  function parseCueTimestamp(h, m, s, frac) {
    var hr = h ? parseInt(h, 10) : 0;
    return hr * 3600 + parseInt(m, 10) * 60 + parseInt(s, 10) + parseFracSeconds(frac);
  }
  function cueText(block) {
    var lines = block.replace(/\r\n?/g, '\n').split('\n');
    var arrow = -1;
    for (var i = 0; i < lines.length; i++) {
      if (lines[i].indexOf('-->') !== -1) { arrow = i; break; }
    }
    if (arrow === -1) return '';
    return lines.slice(arrow + 1).map(cleanSubtitleLine).filter(Boolean).join(' ');
  }
  function parseVTT(text) {
    var result = [];
    var blocks = text.replace(/\r\n?/g, '\n').split(/\n{2,}/);
    var timeRe = /(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?\s*-->\s*(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?/;
    for (var i = 0; i < blocks.length; i++) {
      var block = blocks[i].trim();
      var m = block.match(timeRe);
      if (!m) continue;
      var start = parseCueTimestamp(m[1], m[2], m[3], m[4]);
      var end = parseCueTimestamp(m[5], m[6], m[7], m[8]);
      if (end <= start) end = start + 3;
      var txt = cueText(block);
      if (txt) result.push({ start: start, end: end, text: txt });
    }
    return result;
  }
  function parseSRT(text) {
    return parseVTT(text);
  }
  function parseASS(text) {
    var result = [];
    var rawLines = text.split('\n');
    var re = /^Dialogue\s*:\s*[^,]*,\s*(\d+):(\d{2}):(\d{2})[.,](\d{1,3})\s*,\s*(\d+):(\d{2}):(\d{2})[.,](\d{1,3})\s*,[^,]*,[^,]*,[^,]*,[^,]*,[^,]*,[^,]*,(.*)$/i;
    for (var i = 0; i < rawLines.length; i++) {
      var m = re.exec(rawLines[i].trim());
      if (!m) continue;
      var start = parseCueTimestamp(m[1], m[2], m[3], m[4]);
      var end = parseCueTimestamp(m[5], m[6], m[7], m[8]);
      if (end <= start) end = start + 3;
      var txt = cleanSubtitleLine(m[9]);
      if (txt) result.push({ start: start, end: end, text: txt });
    }
    return result;
  }
  function formatTime(sec) {
    if (!sec || isNaN(sec)) return '0:00';
    var n = sec < 0;
    sec = Math.floor(Math.abs(sec));
    var h = Math.floor(sec / 3600);
    var m = Math.floor((sec % 3600) / 60);
    var s = sec % 60;
    if (h > 0) return (n ? '-' : '') + h + ':' + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
    return (n ? '-' : '') + m + ':' + String(s).padStart(2, '0');
  }
  function loadSubtitle(subHashOrList) {
    var list = Array.isArray(subHashOrList)
      ? subHashOrList.filter(Boolean)
      : (subHashOrList ? [subHashOrList] : []);
    if (!list.length || (self.getSubtitleOff && self.getSubtitleOff())) return;
    var mySeq = ++subtitleLoadSeq;
    function tryNext(idx) {
      if (mySeq !== subtitleLoadSeq) return;
      if (idx >= list.length) {
        currentLyric = [];
        syncLyric(Player.currentTime);
        return;
      }
      API.fetchText(list[idx]).then(function(text) {
        if (mySeq !== subtitleLoadSeq) return;
        var parsed = parseLyric(text);
        if (!parsed.length && idx + 1 < list.length) {
          tryNext(idx + 1);
          return;
        }
        currentLyric = parsed;
        if (fullChinese && currentLyric.length) {
          zhSubtitlePrefetchCursor = 0;
          prefetchSubtitleWindow(0);
        }
        syncLyric(Player.currentTime);
        if (currentLyric.length) {
          var miniSubEl = document.getElementById('miniSubtitle');
          if (miniSubEl && miniSubEl.textContent.trim() && !miniSubEl.classList.contains('show')) {
            miniSubEl.classList.add('show');
          }
        }
      }).catch(function() {
        if (mySeq !== subtitleLoadSeq) return;
        tryNext(idx + 1);
      });
    }
    tryNext(0);
  }
  function syncLyric(curTime) {
    var subEl=document.getElementById('playerSubtitle'), miniSubEl=document.getElementById('miniSubtitle');
    if (!currentLyric.length) { if (subEl) subEl.classList.remove('show'); if (miniSubEl) miniSubEl.classList.remove('show'); return; }
    var active=-1;
    for (var i=0;i<currentLyric.length;i++) { if (curTime>=currentLyric[i].start && curTime<(currentLyric[i].end||currentLyric[i].start+10)) { active=i; break; } }
    if (active===-1 && currentLyric.length>0) {
      var lastCue = currentLyric[currentLyric.length-1];
      if (curTime>=lastCue.start && (!lastCue.end || curTime<lastCue.end)) active=currentLyric.length-1;
    }
    if (fullChinese && active>=0 && active + 4 >= zhSubtitlePrefetchCursor) {
      prefetchSubtitleWindow(Math.max(active, zhSubtitlePrefetchCursor));
    }
    if (fullChinese && active>=0) {
      var upcoming = currentLyric.slice(active, active + 8).map(function(line) {
        return String(line.text || '').replace(/\[[\d:.,]+\]\s*/g,'').replace(/^\s*\d{1,2}:\d{2}:\d{2}[,.]\d{3}\s*-->\s*\d{1,2}:\d{2}:\d{2}[,.]\d{3}\s*/, '').trim();
      }).filter(Boolean);
      zhPrefetchTexts(upcoming);
    }
    var text=active>=0?currentLyric[active].text:''; text=text.replace(/\[[\d:.,]+\]\s*/g,'').replace(/^\s*\d{1,2}:\d{2}:\d{2}[,.]\d{3}\s*-->\s*\d{1,2}:\d{2}:\d{2}[,.]\d{3}\s*/, '').trim();
    if (zhSubtitleReveal && (zhSubtitleReveal.index !== active || zhSubtitleReveal.text !== text)) {
      zhSubtitleReveal = null;
    }
    var displayText = text;
    if (text && fullChinese) {
      if (zhSubtitleReveal && zhSubtitleReveal.index === active && zhSubtitleReveal.text === text && Date.now() < zhSubtitleReveal.until) {
        displayText = text;
      } else {
        displayText = zhSubtitleText(text, active);
      }
    }
    if (displayText) {
      // Has a matched lyric line — show it
      if (subEl){subEl.textContent=displayText;subEl.classList.add('show');}
      if (miniSubEl){miniSubEl.textContent=displayText;miniSubEl.classList.add('show');}
    } else {
      // No line matched (e.g. silence / gap) — hide to avoid empty dark background bar
      if (subEl){subEl.classList.remove('show');subEl.textContent='';}
      if (miniSubEl){miniSubEl.classList.remove('show');miniSubEl.textContent='';}
    }
    lyricActiveIndex=active;
  }

  // --- Dismiss animation (iOS card-style) ---
  var dismissActive = false, dismissStartY = 0, dismissStartX = 0, dismissStartTime = 0, dismissMoved = false, dismissThreshold = 280;
  var dismissLastDy = 0;
  var dismissRaf = 0, dismissPendingDy = 0, dismissLayoutReady = false;
  var dismissCoverStartRect = null; // captured on touch/pointer start for fly-to-mini tracking
  var dismissCoverOrigW = '', dismissCoverOrigH = ''; // original inline dimensions to restore after dismiss
  var dismissCoverWrapW = 0, dismissCoverWrapH = 0; // original coverWrap layout size (pinned to prevent layout shift)
  var savedMiniRect = null; // captured in expandPlayer before mini is hidden
  var savedMiniTitleRect = null; // mini text rect captured in expandPlayer
  var dismissTrackTitleRect = null; // text element rect captured on touch start
  var savedFullCoverRect = null; // full player cover target, precomputed in onTrackChange
  var savedFullTitleRect = null; // full player title target, precomputed in onTrackChange
  var miniCoverOriginalRect = null; // saved before mini expand gesture starts (untransformed)
  var miniTitleOriginalRect = null; // saved before mini expand gesture starts (untransformed)

  // Only actual interactive chrome should block swipe-to-dismiss. Empty gaps
  // inside the bottom zone/control rows remain draggable.
  function isPlayerGestureBlocked(target) {
    if (!target || !target.closest) return false;
    return !!target.closest('#playerTopBar, #playerMoreBtnWrap, button, input, .icon-btn');
  }

  // One-time style setup for a dismiss gesture. Repeated per-frame writes to these
  // properties force unnecessary layout/style work on mobile.
  function initDismissGestureLayout() {
    if (dismissLayoutReady) return;
    dismissLayoutReady = true;
    var full = document.getElementById('fullPlayer');
    var coverWrap = document.getElementById('playerCoverWrap');
    var coverEl = document.getElementById('playerCover');
    var bgEl = document.getElementById('playerBg');
    var overlay = document.getElementById('playerBgOverlay');
    if (full) {
      full.style.transition = 'none';
      full.style.removeProperty('--player-bg-solid-opacity');
    }
    if (coverWrap) {
      if (dismissCoverWrapW > 0) {
        coverWrap.style.width = dismissCoverWrapW + 'px';
        coverWrap.style.height = dismissCoverWrapH + 'px';
        coverWrap.style.flex = '0 0 auto';
      }
      coverWrap.style.transition = 'none';
    }
    if (coverEl) {
      // #playerCover has width/height CSS transitions; disable them or every drag
      // frame starts a new 0.35s transition and the cover lags behind the finger.
      coverEl.style.transition = 'none';
      coverEl.style.backgroundSize = 'cover';
      coverEl.style.overflow = 'hidden';
    }
    if (bgEl) bgEl.style.transition = 'none';
    if (overlay) overlay.style.transition = 'none';
    if (Player.currentTrack) {
      var mini = document.getElementById('miniPlayer');
      if (mini) {
        mini.classList.remove('hidden');
        mini.style.transition = 'none';
        mini.style.transform = '';
      }
      var miniCv = document.getElementById('miniCover');
      if (miniCv) { miniCv.style.transition = 'none'; miniCv.style.opacity = '0'; }
      var miniTtl = document.getElementById('miniTitle');
      if (miniTtl) { miniTtl.style.transition = 'none'; miniTtl.style.opacity = '0'; }
    }
    var ttEl = document.getElementById('playerTrackTitle');
    if (ttEl) { ttEl.style.transition = 'none'; ttEl.style.opacity = '1'; }
    ['playerTopBar', 'playerProgress', 'playerControls', 'playerMoreBtnWrap'].forEach(function(id) {
      var el = document.getElementById(id);
      if (el) el.style.transition = 'none';
    });
    // The title lives in #playerMoreBtnWrap, so that row must stay opaque while
    // the rest of the chrome fades. Only the More button + its menu fade.
    var moreWrapEl = document.getElementById('playerMoreBtnWrap');
    if (moreWrapEl) moreWrapEl.style.opacity = '1';
    var moreBtnEl = document.getElementById('playerMoreBtn');
    if (moreBtnEl) { moreBtnEl.style.transition = 'none'; moreBtnEl.style.opacity = '1'; }
    var moreMenuEl = document.getElementById('playerMoreMenu');
    if (moreMenuEl) { moreMenuEl.style.transition = 'none'; moreMenuEl.style.opacity = '1'; }
    var subEl = document.getElementById('playerSubtitle');
    if (subEl) subEl.style.transition = 'none';
  }

  function applyDismissProgress(dy) {
    initDismissGestureLayout();
    dy = Math.max(0, Math.min(dy, dismissThreshold));
    dismissLastDy = dy;
    var full = document.getElementById('fullPlayer'), coverWrap = document.getElementById('playerCoverWrap');
    var coverEl = document.getElementById('playerCover');
    var miniRect = savedMiniRect;
    if (!miniRect || !miniRect.width) {
      var miniCoverEl = document.getElementById('miniCover');
      var mpr = miniCoverEl ? miniCoverEl.getBoundingClientRect() : null;
      if (mpr && mpr.width > 0) {
        miniRect = mpr; savedMiniRect = mpr;
      } else {
        var miniPlayerEl = document.getElementById('miniPlayer');
        var miniH = 72;
        var miniSize = 52;
        var miniSafeBottom = 0;
        if (miniPlayerEl) {
          var computedMiniH = parseFloat(getComputedStyle(miniPlayerEl).height);
          if (computedMiniH > 0) miniH = computedMiniH;
          miniSafeBottom = parseFloat(getComputedStyle(miniPlayerEl).paddingBottom) || 0;
        }
        if (miniCoverEl) {
          var computedMiniSize = parseFloat(getComputedStyle(miniCoverEl).width);
          if (computedMiniSize > 0) miniSize = computedMiniSize;
        }
        var miniRowTop = window.innerHeight - miniH;
        var miniRowH = Math.max(0, miniH - miniSafeBottom);
        miniRect = {
          left: 12,
          top: miniRowTop + (miniRowH - miniSize) / 2,
          width: miniSize,
          height: miniSize
        };
      }
    }
    var srcRect = dismissCoverStartRect;
    // Check if both source and target rects are valid for fly calculation
    var flyTarget = miniRect && miniRect.width > 0 && srcRect && srcRect.width > 0;
    // Smooth non-linear progress
    var raw = Math.max(0, Math.min(dy / dismissThreshold, 1));
    var p = raw * raw; // quadratic ease-out for smoother control feel
    // Fade the blurred bg, overlay and the dedicated solid layer (no full-screen
    // background-color repaint on every frame).
    var bgFade = Math.max(0, 1 - p * 1.8);
    var bgEl = document.getElementById('playerBg');
    if (bgEl) bgEl.style.opacity = bgFade;
    var overlay = document.getElementById('playerBgOverlay');
    if (overlay) overlay.style.opacity = 0.45 * bgFade;
    if (full) full.style.setProperty('--player-bg-solid-opacity', bgFade);
    // Cover: crop-to-square (overflow:hidden set once in initDismissGestureLayout),
    // then uniform scale to mini. coverWrap was pinned to its layout size there.
    if (coverWrap && srcRect && srcRect.width > 0) {
      var srcW = srcRect.width, srcH = srcRect.height;
      var squareSize = Math.min(srcW, srcH);
      var curW = srcW + (squareSize - srcW) * p;
      var curH = srcH + (squareSize - srcH) * p;
      coverEl.style.width = curW + 'px';
      coverEl.style.height = curH + 'px';
      var srcCX = srcRect.left + srcRect.width / 2;
      var srcCY = srcRect.top + srcRect.height / 2;
      var dx = 0, dyOff = 0;
      var uniScale = 0.3;
      if (flyTarget) {
        var tgtCX = miniRect.left + miniRect.width / 2;
        var tgtCY = miniRect.top + miniRect.height / 2;
        dx = (tgtCX - srcCX) * p;
        dyOff = (tgtCY - srcCY) * p;
        uniScale = Math.max(miniRect.width / squareSize, miniRect.height / squareSize);
      }
      var curScale = 1 + (uniScale - 1) * p;
      coverWrap.style.transform = 'translate(' + dx + 'px, ' + dyOff + 'px) scale(' + curScale + ')';
    }
    if (coverEl && coverWrap && srcRect && srcRect.width > 0) {
      // Divide by curScale to compensate for visual shrinking from scale() on coverWrap
      coverEl.style.borderRadius = ((18 + p * (8 - 18)) / curScale) + 'px';
    }
    // Track title (above cover) — fly to mini title position (target = cached from expandPlayer)
    var trackTitleEl = document.getElementById('playerTrackTitle');
    if (!dismissTrackTitleRect || !dismissTrackTitleRect.width) {
      if (trackTitleEl) dismissTrackTitleRect = trackTitleEl.getBoundingClientRect();
    }
    if (!savedMiniTitleRect || !savedMiniTitleRect.width) {
      var mtEl = document.getElementById('miniTitle');
      if (mtEl) savedMiniTitleRect = mtEl.getBoundingClientRect();
    }
    if (trackTitleEl && dismissTrackTitleRect && dismissTrackTitleRect.width > 0) {
      var trr = dismissTrackTitleRect;
      var tdx = 0, tdy = 0, tsc = 1;
      var tgtTitle = savedMiniTitleRect;
      if (tgtTitle && tgtTitle.width > 0) {
        tdx = (tgtTitle.left + tgtTitle.width/2 - trr.left - trr.width/2) * p;
        tdy = (tgtTitle.top + tgtTitle.height/2 - trr.top - trr.height/2) * p;
      }
      trackTitleEl.style.transform = 'translate(' + tdx + 'px, ' + tdy + 'px) scale(' + tsc + ')';
      trackTitleEl.style.opacity = '1';
    }
    // UI elements fade (playerTopTitle now fades with top bar; skip subtitle unless showing)
    var uiFade = Math.max(0, 1 - p * 2.5);
    var uiIds = ['playerTopBar', 'playerProgress', 'playerControls'];
    uiIds.forEach(function(id) { var el = document.getElementById(id); if (el) el.style.opacity = uiFade; });
    // Keep the title row (and therefore the title) fully opaque; only the More
    // button/menu should fade with the rest of the chrome.
    var moreWrapEl = document.getElementById('playerMoreBtnWrap');
    if (moreWrapEl) moreWrapEl.style.opacity = '1';
    var moreBtnEl = document.getElementById('playerMoreBtn');
    if (moreBtnEl) moreBtnEl.style.opacity = uiFade;
    var moreMenuEl = document.getElementById('playerMoreMenu');
    if (moreMenuEl) moreMenuEl.style.opacity = uiFade;
    var subEl = document.getElementById('playerSubtitle');
    if (subEl && subEl.classList.contains('show')) subEl.style.opacity = uiFade;
    // Fade mini player in during drag (background is also fading → mini becomes visible through transparency)
    if (Player.currentTrack) {
      var mini = document.getElementById('miniPlayer');
      var miniFadeIn = Math.min(1, p * 1.8);
      mini.style.opacity = miniFadeIn;
    }
  }

  function unbindWindowDismissMouse() {
    window.removeEventListener('pointermove', onWindowDismissMouseMove);
    window.removeEventListener('pointerup', onWindowDismissMouseUp);
    window.removeEventListener('pointercancel', onWindowDismissMouseCancel);
    window.removeEventListener('blur', onWindowDismissMouseCancel);
  }
  function onWindowDismissMouseMove(e) {
    if (!dismissActive || e.pointerType !== 'mouse') return;
    var dx = e.clientX - dismissStartX;
    var dy = e.clientY - dismissStartY;
    if (!dismissMoved) {
      if (dy > 5 && dy > Math.abs(dx)) dismissMoved = true;
      else return;
    }
    e.preventDefault();
    dismissLastDy = Math.max(0, Math.min(dy, window.innerHeight || 900));
    dismissPendingDy = dismissLastDy;
    if (!dismissRaf) {
      dismissRaf = requestAnimationFrame(function() {
        dismissRaf = 0;
        applyDismissProgress(dismissPendingDy);
      });
    }
  }
  function onWindowDismissMouseUp(e) {
    if (!dismissActive || e.pointerType !== 'mouse') return;
    dismissActive = false;
    unbindWindowDismissMouse();
    var dy = Math.max(0, e.clientY - dismissStartY);
    var elapsed = Math.max(1, Date.now() - dismissStartTime);
    var velocity = dy / elapsed;
    if (dismissRaf) { cancelAnimationFrame(dismissRaf); dismissRaf = 0; }
    if (dismissMoved) applyDismissProgress(dy);
    var confirmed = dismissMoved && (dy > 110 || (dy > 50 && velocity > 0.45));
    finishDismiss(confirmed, dy);
  }
  function onWindowDismissMouseCancel() {
    if (!dismissActive) return;
    dismissActive = false;
    dismissMoved = false;
    unbindWindowDismissMouse();
    if (dismissRaf) { cancelAnimationFrame(dismissRaf); dismissRaf = 0; }
    cleanupAppleSheetOpen();
  }

  self.playerViewportTouchStart = function(e) {
    if (isPlayerGestureBlocked(e.target)) return;
    if (!e.touches || !e.touches[0]) return;
    clearPlayerTransitionTimer();
    playerTransitionActive = false;
    if (dismissRaf) { cancelAnimationFrame(dismissRaf); dismissRaf = 0; }
    dismissActive = true;
    dismissStartY = e.touches[0].clientY;
    dismissStartX = e.touches[0].clientX;
    dismissStartTime = Date.now();
    dismissMoved = false;
    dismissLastDy = 0;
    dismissPendingDy = 0;
    dismissLayoutReady = false;
    var coverEl = document.getElementById('playerCover');
    dismissCoverStartRect = coverEl ? coverEl.getBoundingClientRect() : null;
    dismissCoverOrigW = coverEl ? coverEl.style.width || '' : '';
    dismissCoverOrigH = coverEl ? coverEl.style.height || '' : '';
    var cw = document.getElementById('playerCoverWrap');
    dismissCoverWrapW = cw ? cw.offsetWidth : 0;
    dismissCoverWrapH = cw ? cw.offsetHeight : 0;
  };
  self.playerViewportTouchMove = function(e) {
    if (!dismissActive || !e.touches || !e.touches[0]) return;
    var dx = e.touches[0].clientX - dismissStartX;
    var dy = e.touches[0].clientY - dismissStartY;
    if (!dismissMoved) {
      if (dy > 8 && dy > Math.abs(dx)) dismissMoved = true;
      else return;
    }
    e.preventDefault();
    dismissLastDy = Math.max(0, Math.min(dy, window.innerHeight || 900));
    dismissPendingDy = dismissLastDy;
    if (!dismissRaf) {
      dismissRaf = requestAnimationFrame(function() {
        dismissRaf = 0;
        applyDismissProgress(dismissPendingDy);
      });
    }
  };
  self.playerViewportTouchEnd = function(e) {
    if (!dismissActive) return;
    dismissActive = false;
    var t = e.changedTouches && e.changedTouches[0];
    var dy = Math.max(0, t ? t.clientY - dismissStartY : dismissLastDy);
    var elapsed = Math.max(1, Date.now() - dismissStartTime);
    var velocity = dy / elapsed;
    if (dismissRaf) { cancelAnimationFrame(dismissRaf); dismissRaf = 0; }
    if (dismissMoved) applyDismissProgress(dy);
    var confirmed = dismissMoved && (dy > 110 || (dy > 50 && velocity > 0.45));
    finishDismiss(confirmed, dy);
  };
  self.playerViewportTouchCancel = function() {
    if (!dismissActive) return;
    dismissActive = false;
    dismissMoved = false;
    if (dismissRaf) { cancelAnimationFrame(dismissRaf); dismissRaf = 0; }
    cleanupAppleSheetOpen();
  };

  self.playerViewportPointerDown = function(e) {
    if (e.pointerType !== 'mouse' || e.button !== 0) return;
    if (isPlayerGestureBlocked(e.target)) return;
    clearPlayerTransitionTimer();
    playerTransitionActive = false;
    if (dismissRaf) { cancelAnimationFrame(dismissRaf); dismissRaf = 0; }
    dismissActive = true;
    dismissStartY = e.clientY;
    dismissStartX = e.clientX;
    dismissStartTime = Date.now();
    dismissMoved = false;
    dismissLastDy = 0;
    dismissPendingDy = 0;
    dismissLayoutReady = false;
    var coverEl = document.getElementById('playerCover');
    dismissCoverStartRect = coverEl ? coverEl.getBoundingClientRect() : null;
    dismissCoverOrigW = coverEl ? coverEl.style.width || '' : '';
    dismissCoverOrigH = coverEl ? coverEl.style.height || '' : '';
    var cw = document.getElementById('playerCoverWrap');
    dismissCoverWrapW = cw ? cw.offsetWidth : 0;
    dismissCoverWrapH = cw ? cw.offsetHeight : 0;
    unbindWindowDismissMouse();
    window.addEventListener('pointermove', onWindowDismissMouseMove, { passive: false });
    window.addEventListener('pointerup', onWindowDismissMouseUp);
    window.addEventListener('pointercancel', onWindowDismissMouseCancel);
    window.addEventListener('blur', onWindowDismissMouseCancel);
  };
  self.playerViewportPointerMove = function() {};
  self.playerViewportPointerUp = function() {};

  function finishDismiss(confirmed, lastDy) {
    if (!dismissMoved) return;
    var full = document.getElementById('fullPlayer'), coverWrap = document.getElementById('playerCoverWrap');
    var srcRect = dismissCoverStartRect;
    var titleEl = document.getElementById('playerTrackTitle');
    var titleRect = titleEl ? titleEl.getBoundingClientRect() : null;

    if (confirmed) {
      var coverEl = document.getElementById('playerCover');
      var coverRect = coverEl ? coverEl.getBoundingClientRect() : null;
      // Show mini immediately behind clone (reveal pattern: clone fades out → mini already there)
      if (Player.currentTrack) {
        var mini = document.getElementById('miniPlayer');
        mini.classList.remove('hidden');
        mini.style.transition = 'none';
        mini.style.opacity = '1';
        mini.style.transform = '';
        // Reveal mini cover & title instantly
        var miniCv = document.getElementById('miniCover');
        if (miniCv) { miniCv.style.transition = 'none'; miniCv.style.opacity = ''; }
        var miniTtl = document.getElementById('miniTitle');
        if (miniTtl) { miniTtl.style.transition = 'none'; miniTtl.style.opacity = ''; }
      }
      // Get live mini cover position (mini is now visible)
      var miniRect = (function() {
        var mc = document.getElementById('miniCover');
        if (mc) { var r = mc.getBoundingClientRect(); if (r && r.width > 0) return r; }
        return savedMiniRect; // fallback
      })();
      var miniTitleRect = (function() {
        var mt = document.getElementById('miniTitle');
        if (mt) { var r = mt.getBoundingClientRect(); if (r && r.width > 0) return r; }
        return savedMiniTitleRect;
      })();
      // Create clone at current COVER visual position (after scaleX/scaleY transform)
      var cloneEl = null;
      if (coverRect && miniRect && miniRect.width > 0 && srcRect && srcRect.width > 0) {
        var lastP = Math.pow(Math.min(lastDy / dismissThreshold, 1), 2);
        // Use coverRect (live getBoundingClientRect after transform) for accurate start
        var cloneW = coverRect.width, cloneH = coverRect.height;
        cloneEl = coverEl.cloneNode(true);
        cloneEl.style.position = 'fixed'; cloneEl.style.left = coverRect.left + 'px'; cloneEl.style.top = coverRect.top + 'px';
        cloneEl.style.width = cloneW + 'px'; cloneEl.style.height = cloneH + 'px';
        cloneEl.style.backgroundSize = 'cover'; cloneEl.style.overflow = 'hidden';
        cloneEl.style.borderRadius = (18 + lastP * (8 - 18)) + 'px';
        cloneEl.style.margin = '0'; cloneEl.style.zIndex = '10001'; // above mini
        cloneEl.style.pointerEvents = 'none';
        cloneEl.style.transition = 'none';
        document.body.appendChild(cloneEl);
      }
      // Title clone follows the cover; without it the title would disappear and
      // reappear at the mini position instead of flying there.
      var titleClone = null;
      if (titleRect && miniTitleRect && miniTitleRect.width > 0 && titleEl) {
        titleClone = document.createElement('div');
        titleClone.textContent = titleEl.dataset.title || titleEl.textContent || '';
        titleClone.style.position = 'fixed';
        titleClone.style.left = titleRect.left + 'px';
        titleClone.style.top = titleRect.top + 'px';
        titleClone.style.width = titleRect.width + 'px';
        titleClone.style.fontSize = '0.92rem';
        titleClone.style.lineHeight = '1.3';
        titleClone.style.fontWeight = '500';
        titleClone.style.color = 'var(--text)';
        titleClone.style.textAlign = 'left';
        titleClone.style.whiteSpace = 'nowrap';
        titleClone.style.overflow = 'hidden';
        titleClone.style.textOverflow = 'ellipsis';
        titleClone.style.zIndex = '10001';
        titleClone.style.pointerEvents = 'none';
        titleClone.style.transition = 'none';
        document.body.appendChild(titleClone);
      }
      // Hide full player
      resetDismissElements();
      full.classList.add('hidden');
      // Clone flies to mini position, exact mini size
      if (cloneEl && miniRect && miniRect.width > 0) {
        cloneEl.offsetHeight;
        cloneEl.style.transition = 'left 0.28s cubic-bezier(0.2, 0, 0, 1), top 0.28s cubic-bezier(0.2, 0, 0, 1), width 0.28s cubic-bezier(0.2, 0, 0, 1), height 0.28s cubic-bezier(0.2, 0, 0, 1), border-radius 0.28s ease, box-shadow 0.28s ease';
        requestAnimationFrame(function() {
          cloneEl.style.left = miniRect.left + 'px';
          cloneEl.style.top = miniRect.top + 'px';
          cloneEl.style.width = miniRect.width + 'px';
          cloneEl.style.height = miniRect.height + 'px';
          cloneEl.style.borderRadius = '8px';
          cloneEl.style.boxShadow = 'none';
        });
        setTimeout(function() {
          if (cloneEl) { cloneEl.style.transition = 'opacity 0.10s ease'; cloneEl.style.opacity = '0'; }
        }, 200);
        setTimeout(function() {
          cloneEl && cloneEl.remove();
        }, 320);
      } else {
        self.collapsePlayer();
      }
      if (titleClone && miniTitleRect && miniTitleRect.width > 0) {
        titleClone.offsetHeight;
        titleClone.style.transition = 'left 0.28s cubic-bezier(0.2, 0, 0, 1), top 0.28s cubic-bezier(0.2, 0, 0, 1), width 0.28s cubic-bezier(0.2, 0, 0, 1)';
        requestAnimationFrame(function() {
          titleClone.style.left = miniTitleRect.left + 'px';
          titleClone.style.top = miniTitleRect.top + 'px';
          titleClone.style.width = miniTitleRect.width + 'px';
        });
        setTimeout(function() {
          if (titleClone) { titleClone.style.transition = 'opacity 0.10s ease'; titleClone.style.opacity = '0'; }
        }, 200);
        setTimeout(function() {
          titleClone && titleClone.remove();
        }, 320);
      }
      requestAnimationFrame(refreshTitleScrollers);
    } else {
      // Spring back
      full.style.transition = 'transform 0.35s cubic-bezier(0.34, 1.56, 0.64, 1)';
      full.style.transform = 'translateY(0)';
      if (coverWrap) { coverWrap.style.transition = 'transform 0.3s cubic-bezier(0.34, 1.56, 0.64, 1)'; coverWrap.style.transform = 'scale(1, 1)'; }
      var cvEl = document.getElementById('playerCover');
      if (cvEl && srcRect && srcRect.width > 0) {
        cvEl.style.transition = 'border-radius 0.3s ease, width 0.3s ease, height 0.3s ease';
        cvEl.style.borderRadius = '18px';
        cvEl.style.width = srcRect.width + 'px';
        cvEl.style.height = srcRect.height + 'px';
      }
      var bgEl = document.getElementById('playerBg');
      if (bgEl) { bgEl.style.transition = 'opacity 0.35s ease'; bgEl.style.opacity = '1'; }
      var overlay2 = document.getElementById('playerBgOverlay');
      if (overlay2) { overlay2.style.transition = 'opacity 0.35s ease'; overlay2.style.opacity = '0.45'; }
      if (full) { full.style.removeProperty('--player-bg-solid-opacity'); }
      var uiFadeIds = ['playerTopBar', 'playerProgress', 'playerControls', 'playerMoreBtnWrap', 'playerMoreBtn', 'playerMoreMenu'];
      uiFadeIds.forEach(function(id) { var el = document.getElementById(id); if (el) { el.style.transition = 'opacity 0.25s ease'; el.style.opacity = '1'; } });
      var ttEl = document.getElementById('playerTrackTitle');
      if (ttEl) { ttEl.style.transition = 'transform 0.3s cubic-bezier(0.34, 1.56, 0.64, 1), opacity 0.25s ease'; ttEl.style.transform = 'translate(0, 0) scale(1)'; ttEl.style.opacity = '1'; }
      // Restore mini cover & title opacity (they were hidden during drag)
      var mCv = document.getElementById('miniCover');
      if (mCv) { mCv.style.transition = 'opacity 0.25s ease'; mCv.style.opacity = '1'; }
      var mTtl = document.getElementById('miniTitle');
      if (mTtl) { mTtl.style.transition = 'opacity 0.25s ease'; mTtl.style.opacity = '1'; }
      var miniBack = document.getElementById('miniPlayer');
      if (miniBack) miniBack.style.opacity = '1';
      var subEl2 = document.getElementById('playerSubtitle');
      if (subEl2 && subEl2.classList.contains('show')) { subEl2.style.transition = 'opacity 0.25s ease'; subEl2.style.opacity = '1'; }
      setTimeout(resetDismissElements, 400);
    }
  }

  function resetDismissElements(opts) {
    var preserveCoverSize = !!(opts && opts.preserveCoverSize);
    if (dismissRaf) { cancelAnimationFrame(dismissRaf); dismissRaf = 0; }
    dismissLayoutReady = false;
    dismissPendingDy = 0;
    var full = document.getElementById('fullPlayer');
    if (full) {
      full.style.transform = '';
      full.style.transition = '';
      full.style.removeProperty('--player-bg-solid-opacity');
    }
    var coverWrap = document.getElementById('playerCoverWrap');
    if (coverWrap) { coverWrap.style.transform = ''; coverWrap.style.borderRadius = ''; coverWrap.style.transition = ''; }
    var coverEl = document.getElementById('playerCover');
    if (coverEl) {
      coverEl.style.borderRadius = '';
      if (!preserveCoverSize) coverEl.style.aspectRatio = '';
      coverEl.style.backgroundSize = '';
      coverEl.style.overflow = '';
      coverEl.style.transition = '';
      // Restore original dimensions instead of clearing (so expandPlayer can read them correctly)
      if (!preserveCoverSize) {
        if (dismissCoverOrigW) coverEl.style.width = dismissCoverOrigW;
        else coverEl.style.width = '';
        if (dismissCoverOrigH) coverEl.style.height = dismissCoverOrigH;
        else coverEl.style.height = '';
      }
    }
    // Reset coverWrap layout pinning
    if (coverWrap) { coverWrap.style.width = ''; coverWrap.style.height = ''; coverWrap.style.flex = ''; }
    // Also reset text element transforms
    var ttEl = document.getElementById('playerTrackTitle');
    if (ttEl) { ttEl.style.transform = ''; ttEl.style.transition = ''; ttEl.style.opacity = ''; }
    var allIds = ['playerBg', 'playerBgOverlay', 'playerTopBar', 'playerProgress', 'playerControls', 'playerMoreBtnWrap', 'playerMoreBtn', 'playerMoreMenu'];
    allIds.forEach(function(id) { var el = document.getElementById(id); if (el) {
      if (id === 'playerBg') el.style.opacity = '1';
      else if (id === 'playerBgOverlay') el.style.opacity = '0.45';
      else el.style.opacity = '';
      el.style.transition = '';
    } });
    var subEl3 = document.getElementById('playerSubtitle');
    if (subEl3) { subEl3.style.opacity = ''; subEl3.style.transition = ''; }
  }

  function expandPlayer(fromDrag, startCoverRect, startTitleRect) {
    if (playerTransitionActive) return;
    // A tap can fire both pointerup (onMiniSeekUp) and the mini info click.
    // Once the full player is visible, the second trigger must be ignored.
    var existingFull = document.getElementById('fullPlayer');
    if (!fromDrag && existingFull && !existingFull.classList.contains('hidden')) return;
    playerTransitionActive = true;
    var miniCoverEl = document.getElementById('miniCover');
    var miniTitleEl = document.getElementById('miniTitle');
    if (!fromDrag) {
      savedMiniRect = miniCoverEl ? miniCoverEl.getBoundingClientRect() : null;
      savedMiniTitleRect = miniTitleEl ? miniTitleEl.getBoundingClientRect() : null;
      startCoverRect = savedMiniRect;
      startTitleRect = savedMiniTitleRect;
    } else {
      if (!savedMiniRect || !savedMiniRect.width) {
        savedMiniRect = miniCoverEl ? miniCoverEl.getBoundingClientRect() : null;
      }
      if (!savedMiniTitleRect || !savedMiniTitleRect.width) {
        savedMiniTitleRect = miniTitleEl ? miniTitleEl.getBoundingClientRect() : null;
      }
      if (!startCoverRect || !startCoverRect.width) startCoverRect = savedMiniRect;
      if (!startTitleRect || !startTitleRect.width) startTitleRect = savedMiniTitleRect;
    }
    var miniRect = savedMiniRect;
    // Show full player and force layout before animation
    var el = document.getElementById('fullPlayer');
    var coverWrap = document.getElementById('playerCoverWrap');
    el.classList.remove('hidden');
    // Hide mini immediately; the flying clones below provide the continuous visual.
    var miniPlayerEl = document.getElementById('miniPlayer');
    if (miniPlayerEl) miniPlayerEl.classList.add('hidden');
    document.getElementById('playerSubtitle').classList.remove('show');
    // Force complete layout pass: read geometry to flush all pending styles
    el.offsetHeight;
    var coverEl = document.getElementById('playerCover');
    var titleEl = document.getElementById('playerTrackTitle');
    // Force-disable CSS transitions before reading stable final geometry.
    if (coverEl) { coverEl.style.transition = 'none'; coverEl.offsetHeight; coverEl.style.opacity = '0'; }
    if (titleEl) { titleEl.style.transition = 'none'; titleEl.style.opacity = '0'; }
    if (coverWrap) { coverWrap.style.transition = 'none'; coverWrap.offsetHeight; }
    var coverRect = coverEl ? coverEl.getBoundingClientRect() : null;
    var titleRect = titleEl ? titleEl.getBoundingClientRect() : null;
    // Cache stable full-player rects for later gesture / dismiss use
    if (coverRect && coverRect.width > 0) savedFullCoverRect = coverRect;
    if (titleRect && titleRect.width > 0) savedFullTitleRect = titleRect;

    if (fromDrag) {
      el.style.transition = 'opacity 0.2s ease';
      el.style.opacity = '1';
      el.style.pointerEvents = '';
    } else {
      el.style.transition = 'none';
      el.style.opacity = '0';
      el.offsetHeight;
      el.style.transition = 'opacity 0.35s cubic-bezier(0.4,0,0.2,1)';
      el.style.opacity = '1';
    }

    // Fade in the full-player chrome. The media itself is represented by clones
    // during the flight; it is revealed again after the transition.
    var fades = ['playerTopBar', 'playerSubtitle', 'playerProgress', 'playerControls', 'playerMoreBtnWrap'];
    fades.forEach(function(id) {
      var el2 = document.getElementById(id);
      if (el2) { el2.style.opacity = '0'; el2.style.transition = 'none'; }
    });
    el.offsetHeight;
    fades.forEach(function(id) {
      var el2 = document.getElementById(id);
      if (el2) el2.style.transition = 'opacity 0.35s cubic-bezier(0.4,0,0.2,1)';
    });

    // Create clones from the exact mini rects. This keeps the starting frame identical
    // to the mini cover/title instead of applying a mismatched uniform scale.
    var coverClone = null, titleClone = null;
    if (startCoverRect && coverRect && coverRect.width > 0) {
      coverClone = document.createElement('div');
      coverClone.style.position = 'fixed';
      coverClone.style.left = startCoverRect.left + 'px';
      coverClone.style.top = startCoverRect.top + 'px';
      coverClone.style.width = startCoverRect.width + 'px';
      coverClone.style.height = startCoverRect.height + 'px';
      coverClone.style.backgroundImage = coverEl ? getComputedStyle(coverEl).backgroundImage : '';
      coverClone.style.backgroundSize = 'cover';
      coverClone.style.backgroundPosition = 'center';
      coverClone.style.backgroundColor = 'var(--cover-bg)';
      coverClone.style.borderRadius = '8px';
      coverClone.style.boxShadow = 'none';
      coverClone.style.zIndex = '10001';
      coverClone.style.pointerEvents = 'none';
      coverClone.style.transition = 'none';
      document.body.appendChild(coverClone);
    }
    if (startTitleRect && titleRect && titleRect.width > 0 && titleEl) {
      titleClone = document.createElement('div');
      titleClone.textContent = titleEl.dataset.title || titleEl.textContent || '';
      titleClone.style.position = 'fixed';
      titleClone.style.left = startTitleRect.left + 'px';
      titleClone.style.top = startTitleRect.top + 'px';
      titleClone.style.width = startTitleRect.width + 'px';
      titleClone.style.fontSize = '0.92rem';
      titleClone.style.lineHeight = '1.3';
      titleClone.style.fontWeight = '500';
      titleClone.style.color = 'var(--text)';
      titleClone.style.textAlign = 'left';
      titleClone.style.whiteSpace = 'nowrap';
      titleClone.style.overflow = 'hidden';
      titleClone.style.textOverflow = 'ellipsis';
      titleClone.style.zIndex = '10001';
      titleClone.style.pointerEvents = 'none';
      titleClone.style.transition = 'none';
      document.body.appendChild(titleClone);
    }

    requestAnimationFrame(function() {
      fades.forEach(function(id) {
        var el2 = document.getElementById(id);
        if (el2) el2.style.opacity = '1';
      });
      if (coverClone) {
        coverClone.offsetHeight;
        coverClone.style.transition = 'left 0.35s cubic-bezier(0.2,0,0,1), top 0.35s cubic-bezier(0.2,0,0,1), width 0.35s cubic-bezier(0.2,0,0,1), height 0.35s cubic-bezier(0.2,0,0,1), border-radius 0.35s ease, box-shadow 0.35s ease';
        coverClone.style.left = coverRect.left + 'px';
        coverClone.style.top = coverRect.top + 'px';
        coverClone.style.width = coverRect.width + 'px';
        coverClone.style.height = coverRect.height + 'px';
        coverClone.style.borderRadius = '18px';
        coverClone.style.boxShadow = coverEl ? getComputedStyle(coverEl).boxShadow : 'none';
      }
      if (titleClone) {
        titleClone.offsetHeight;
        titleClone.style.transition = 'left 0.35s cubic-bezier(0.2,0,0,1), top 0.35s cubic-bezier(0.2,0,0,1), width 0.35s cubic-bezier(0.2,0,0,1)';
        titleClone.style.left = titleRect.left + 'px';
        titleClone.style.top = titleRect.top + 'px';
        titleClone.style.width = titleRect.width + 'px';
      }
    });

    setTimeout(function() {
      if (coverClone) coverClone.remove();
      if (titleClone) titleClone.remove();
      if (coverEl) { coverEl.style.transition = ''; coverEl.style.opacity = ''; }
      if (titleEl) { titleEl.style.transition = ''; titleEl.style.opacity = ''; }
      if (coverWrap) { coverWrap.style.transition = ''; coverWrap.style.transform = ''; }
      el.style.transition = ''; el.style.opacity = '';
      fades.forEach(function(id) {
        var el2 = document.getElementById(id);
        if (el2) { el2.style.transition = ''; el2.style.opacity = ''; }
      });
      refreshTitleScrollers();
      playerTransitionActive = false;
    }, 370);
  }

  self.collapsePlayer = function() {
    endCoverFlight();
    // Full cleanup: hide full player, show mini (no animation — that's handled by callers)
    document.getElementById('fullPlayer').classList.add('hidden');
    lyricActiveIndex = -1;
    document.getElementById('playerSubtitle').classList.remove('show');
    document.getElementById('miniSubtitle').classList.remove('show');
    // Ensure mini is visible without animation (callers handle the entrance)
    if (Player.currentTrack || recordingUiActive()) {
      var mini = document.getElementById('miniPlayer');
      mini.classList.remove('hidden');
      mini.style.transform = '';
      mini.style.transition = '';
      mini.style.opacity = '';
    }
  };

  // Animated collapse called from the collapse button
  // Pattern: hide fullPlayer instantly, then cover+title clones fly to mini positions
  self.animateCollapse = function() {
    if (playerTransitionActive) return;
    playerTransitionActive = true;
    var full = document.getElementById('fullPlayer'), coverEl = document.getElementById('playerCover');
    var trackTitleEl = document.getElementById('playerTrackTitle');
    var coverRect = coverEl ? coverEl.getBoundingClientRect() : null;
    var titleRect = trackTitleEl ? trackTitleEl.getBoundingClientRect() : null;
    // Show mini player immediately but HIDE mini cover & title (avoid dual-image)
    var miniCv = document.getElementById('miniCover');
    var miniTtl = document.getElementById('miniTitle');
    if (Player.currentTrack) {
      var mini = document.getElementById('miniPlayer');
      mini.classList.remove('hidden');
      mini.style.transition = 'none';
      mini.style.opacity = '1';
      mini.style.transform = '';
      if (miniCv) { miniCv.style.transition = 'none'; miniCv.style.opacity = '0'; }
      if (miniTtl) { miniTtl.style.transition = 'none'; miniTtl.style.opacity = '0'; }
    }
    // Get live mini positions (mini is now visible but cover/title are hidden)
    var miniRect = (function() { if (miniCv) { var r = miniCv.getBoundingClientRect(); if (r && r.width > 0) return r; } return savedMiniRect; })();
    var miniTitleRect = (function() { if (miniTtl) { var r = miniTtl.getBoundingClientRect(); if (r && r.width > 0) return r; } return savedMiniTitleRect; })();
    // Hide full player immediately (no fade delay)
    full.classList.add('hidden');
    resetDismissElements({ preserveCoverSize: true });
    // Create cover clone
    var coverClone = null;
    if (coverRect && miniRect && miniRect.width > 0) {
      coverClone = coverEl.cloneNode(true);
      coverClone.style.position = 'fixed'; coverClone.style.left = coverRect.left + 'px'; coverClone.style.top = coverRect.top + 'px';
      coverClone.style.width = coverRect.width + 'px'; coverClone.style.height = coverRect.height + 'px';
      coverClone.style.backgroundSize = 'cover'; coverClone.style.overflow = 'hidden';
      coverClone.style.borderRadius = '18px'; coverClone.style.margin = '0'; coverClone.style.zIndex = '10001';
      coverClone.style.pointerEvents = 'none';
      coverClone.style.transition = 'none';
      document.body.appendChild(coverClone);
    }
    // Create title clone
    var titleClone = null;
    if (titleRect && miniTitleRect && miniTitleRect.width > 0 && trackTitleEl) {
      titleClone = document.createElement('div');
      titleClone.textContent = trackTitleEl.dataset.title || trackTitleEl.textContent;
      titleClone.style.position = 'fixed';
      titleClone.style.left = titleRect.left + 'px'; titleClone.style.top = titleRect.top + 'px';
      titleClone.style.width = titleRect.width + 'px';
      titleClone.style.fontSize = '0.92rem';
      titleClone.style.color = 'var(--text)';
      titleClone.style.fontWeight = '500';
      titleClone.style.lineHeight = '1.3';
      titleClone.style.textAlign = 'left';
      titleClone.style.whiteSpace = 'nowrap';
      titleClone.style.overflow = 'hidden';
      titleClone.style.textOverflow = 'ellipsis';
      titleClone.style.zIndex = '10001';
      titleClone.style.pointerEvents = 'none';
      titleClone.style.transition = 'none';
      document.body.appendChild(titleClone);
    }
    // Animate both clones to mini positions simultaneously
    var flyDur = '0.28s cubic-bezier(0.2, 0, 0, 1)';
    if (coverClone && miniRect && miniRect.width > 0) {
      coverClone.offsetHeight;
      coverClone.style.transition = 'left ' + flyDur + ', top ' + flyDur + ', width ' + flyDur + ', height ' + flyDur + ', border-radius 0.28s ease, box-shadow 0.28s ease';
      coverClone.style.left = miniRect.left + 'px';
      coverClone.style.top = miniRect.top + 'px';
      coverClone.style.width = miniRect.width + 'px';
      coverClone.style.height = miniRect.height + 'px';
      coverClone.style.borderRadius = '8px';
      coverClone.style.boxShadow = 'none';
    }
    if (titleClone && miniTitleRect && miniTitleRect.width > 0) {
      titleClone.offsetHeight;
      titleClone.style.transition = 'left ' + flyDur + ', top ' + flyDur + ', width ' + flyDur + ', font-size 0.28s ease';
      titleClone.style.left = miniTitleRect.left + 'px';
      titleClone.style.top = miniTitleRect.top + 'px';
      titleClone.style.fontSize = '0.92rem';
      titleClone.style.width = miniTitleRect.width + 'px';
    }
    // After clones land, fade them out and reveal real mini elements
    setTimeout(function() {
      if (coverClone) { coverClone.style.transition = 'opacity 0.10s ease'; coverClone.style.opacity = '0'; }
      if (titleClone) { titleClone.style.transition = 'opacity 0.10s ease'; titleClone.style.opacity = '0'; }
      if (miniCv) { miniCv.style.transition = 'opacity 0.10s ease'; miniCv.style.opacity = ''; }
      if (miniTtl) { miniTtl.style.transition = 'opacity 0.10s ease'; miniTtl.style.opacity = ''; }
    }, 200);
    // Cleanup
    setTimeout(function() {
      coverClone && coverClone.remove();
      titleClone && titleClone.remove();
      refreshTitleScrollers();
      playerTransitionActive = false;
    }, 320);
  };

  var titleMarqueeGap = 32;
  function setTitleText(el, text) {
    if (!el) return;
    text = text || '';
    el.dataset.title = text;
    el.classList.remove('marquee');
    el.textContent = '';
    var inner = document.createElement('span');
    inner.className = 'title-scroll-inner';
    var seg = document.createElement('span');
    seg.className = 'title-seg';
    seg.textContent = text;
    inner.appendChild(seg);
    el.appendChild(inner);
    requestAnimationFrame(function() { updateTitleScroller(el); });
  }

  function updateTitleScroller(el) {
    if (!el || !document.body.contains(el)) return;
    var inner = el.querySelector('.title-scroll-inner');
    if (!inner) return;
    var seg = inner.querySelector('.title-seg');
    if (!seg) return;
    var width = el.clientWidth;
    if (width <= 0) return; // hidden; refresh again when the player is shown
    var textWidth = Math.max(seg.scrollWidth, seg.getBoundingClientRect().width);
    var duplicate = inner.querySelector('.title-seg[aria-hidden="true"]');
    if (textWidth <= width + 1) {
      if (duplicate) duplicate.remove();
      el.classList.remove('marquee');
      inner.style.removeProperty('--marquee-distance');
      inner.style.removeProperty('--marquee-duration');
      return;
    }
    if (!duplicate) {
      duplicate = seg.cloneNode(true);
      duplicate.setAttribute('aria-hidden', 'true');
      inner.appendChild(duplicate);
    }
    duplicate.classList.remove('zh-rainbow', 'zh-rainbow-fast', 'zh-pending');
    var distance = textWidth + titleMarqueeGap;
    inner.style.setProperty('--marquee-distance', distance + 'px');
    inner.style.setProperty('--marquee-duration', Math.max(8, distance / 28) + 's');
    // Restart so a newly changed long title starts from the beginning.
    el.classList.remove('marquee');
    void el.offsetWidth;
    el.classList.add('marquee');
  }

  function refreshTitleScrollers() {
    ['playerTopTitle', 'playerTrackTitle', 'miniTitle'].forEach(function(id) {
      updateTitleScroller(document.getElementById(id));
    });
  }

  self.onTrackChange = function(t) {
    if (recordingUiActive()) stopRecordingSession();
    var fp = document.getElementById('fullPlayer');
    if (fp) fp.classList.remove('recording-mode');
    var coverReset = document.getElementById('playerCover');
    if (coverReset) delete coverReset.dataset.recThumb;
    netAudioTrackChanged();
    endCoverFlight();
    setTitleText(document.getElementById('playerTrackTitle'), t.title || '');
    setTitleText(document.getElementById('miniTitle'), t.title || '');
    setTitleText(document.getElementById('playerTopTitle'), t.workTitle || t.title || '');
    if (t.coverUrl) {
      var coverCss = 'url(' + t.coverUrl + ')';
      var miniCoverUrl = t.workId ? API.getCoverUrl(t.workId, '240x240') : t.coverUrl;
      document.getElementById('playerCover').style.backgroundImage = coverCss;
      document.getElementById('playerBg').style.backgroundImage = coverCss;
      document.getElementById('miniCover').style.backgroundImage = 'url(' + miniCoverUrl + ')';
      // Detect natural aspect ratio, compute dimensions with hard constraints (smooth CSS transition)
      var probe = new Image();
      probe.onload = function() {
        var coverEl = document.getElementById('playerCover');
        if (!coverEl) return;
        var vw = window.innerWidth, vh = window.innerHeight;
        var maxW = Math.min(vw * 0.88, 380);
        var maxH = Math.min(vh * 0.44, 420, vh - 300);
        var ar = this.naturalWidth / this.naturalHeight;
        var w, h;
        if (ar * maxH <= maxW) { h = maxH; w = h * ar; }
        else { w = maxW; h = w / ar; }
        coverEl.style.width = Math.round(w) + 'px';
        coverEl.style.height = Math.round(h) + 'px';
        coverEl.style.aspectRatio = String(ar);
        // Precompute full-player cover & title target rects for mini expand gesture
        (function presaveFull() {
          var fp = document.getElementById('fullPlayer');
          if (!fp) return;
          var wasHidden = fp.classList.contains('hidden');
          if (wasHidden) { fp.classList.remove('hidden'); fp.style.opacity = '0'; fp.offsetHeight; }
          // Disable CSS transition before reading rect — otherwise the ongoing transition gives stale / intermediate geometry
          var origTrans = coverEl.style.transition;
          coverEl.style.transition = 'none';
          coverEl.offsetHeight;
          savedFullCoverRect = coverEl.getBoundingClientRect();
          var ttEl = document.getElementById('playerTrackTitle');
          if (ttEl) savedFullTitleRect = ttEl.getBoundingClientRect();
          coverEl.style.transition = origTrans;
          if (wasHidden) { fp.classList.add('hidden'); fp.style.opacity = ''; }
        })();
      };
      probe.src = t.coverUrl;
    }
    document.getElementById('miniPlayer').classList.remove('hidden');
    var icon = Player.isPlaying ? 'pause' : 'play_arrow';
    document.getElementById('playerPlay').querySelector('span').textContent = icon;
    document.getElementById('miniPlay').querySelector('span').textContent = icon;
    requestAnimationFrame(refreshTitleScrollers);
    currentLyric = []; lyricActiveIndex = -1; subtitleLoadSeq++;
    document.getElementById('playerSubtitle').classList.remove('show');
    document.getElementById('miniSubtitle').classList.remove('show');
    if (t.lyricHashes && t.lyricHashes.length) {
      loadSubtitle(t.lyricHashes);
    } else if (t.lyricHash) {
      loadSubtitle(t.lyricHash);
    } else if (t.workId && !t._lyricResolved && !(self.getSubtitleOff && self.getSubtitleOff())) {
      t._lyricResolved = true;
      var trackRef = t;
      API.getTracks(t.workId).then(function(tree) {
        if (!tree || !Array.isArray(tree)) return;
        var resolver = buildWorkSubtitleResolver(tree);
        var hashes = resolver.resolveHashes(trackRef);
        if (hashes.length) {
          trackRef.lyricHash = hashes[0];
          trackRef.lyricHashes = hashes;
          if (Player.currentTrack === trackRef) loadSubtitle(hashes);
        }
      }).catch(function() {});
    }
    // Reset progress bar to 0 for the new track
    self.updateProgress(0, 0, 0);
    syncTrackPlayingState();
  };

  self.onPlayStateChange = function(p) {
    var ic = p ? 'pause' : 'play_arrow';
    var fullPlay = document.getElementById('playerPlay');
    var miniPlay = document.getElementById('miniPlay');
    if (fullPlay) fullPlay.querySelector('span').textContent = ic;
    var recordingActive = recordingUiActive();
    if (miniPlay && !recordingActive) miniPlay.querySelector('span').textContent = ic;
    (recordingActive ? [fullPlay] : [fullPlay, miniPlay]).forEach(function(btn) {
      if (!btn) return;
      btn.classList.remove('play-pop');
      void btn.offsetWidth;
      btn.classList.add('play-pop');
      if (btn._playPopTimer) clearTimeout(btn._playPopTimer);
      btn._playPopTimer = setTimeout(function() { btn.classList.remove('play-pop'); }, 320);
    });
    if (recordingActive) recordingMiniSetIcon();
  };

  self.setPlayerLoading = function(active, text) {
    // The "loading" state is represented by the buffered (lighter) part of the
    // progress bar; no separate overlay or spinner.
    netSetAudioLoading(active, text);
    self.updateBuffer();
  };

  var lastProgressRaf = 0, lastProgressPct = -1, lastProgressCur = 0, lastProgressDur = 0;
  var seekHoldUntil = 0;

  function bufferGradient(color, ranges, dur) {
    if (!dur || !ranges || !ranges.length) {
      return 'linear-gradient(to right, transparent, transparent)';
    }
    var list = [];
    ranges.forEach(function(r) {
      var a = Math.max(0, Math.min(100, (r.start / dur) * 100));
      var b = Math.max(0, Math.min(100, (r.end / dur) * 100));
      if (b > a) list.push([a, b]);
    });
    if (!list.length) return 'linear-gradient(to right, transparent, transparent)';
    list.sort(function(a, b) { return a[0] - b[0]; });
    var merged = [];
    list.forEach(function(r) {
      var last = merged[merged.length - 1];
      if (last && r[0] <= last[1] + 0.2) last[1] = Math.max(last[1], r[1]);
      else merged.push([r[0], r[1]]);
    });
    var stops = [];
    var cursor = 0;
    merged.forEach(function(r) {
      var a = r[0].toFixed(2);
      var b = r[1].toFixed(2);
      if (r[0] > cursor + 0.05) {
        stops.push('transparent ' + cursor.toFixed(2) + '%');
        stops.push('transparent ' + a + '%');
      }
      stops.push(color + ' ' + a + '%');
      stops.push(color + ' ' + b + '%');
      cursor = r[1];
    });
    if (cursor < 99.95) stops.push('transparent ' + cursor.toFixed(2) + '%');
    stops.push('transparent 100%');
    return 'linear-gradient(to right, ' + stops.join(', ') + ')';
  }

  var bufferRangeCache = [];
  var bufferRangeCacheHash = '';

  function mergeBufferRanges(base, extra) {
    var all = [];
    (base || []).concat(extra || []).forEach(function(r) {
      if (!r || !isFinite(r.start) || !isFinite(r.end) || r.end <= r.start) return;
      all.push({ start: r.start, end: r.end });
    });
    all.sort(function(a, b) { return a.start - b.start; });
    var merged = [];
    all.forEach(function(r) {
      var last = merged[merged.length - 1];
      if (last && r.start <= last.end + 0.15) last.end = Math.max(last.end, r.end);
      else merged.push(r);
    });
    return merged.slice(-80);
  }

  function paintBuffer(pct, dur) {
    var seekEl = document.getElementById('playerSeek');
    var miniBuf = document.getElementById('miniBufferFill');
    var track = Player && Player.currentTrack;
    var hash = track && track.hash != null ? String(track.hash) : '';
    if (hash !== bufferRangeCacheHash) {
      bufferRangeCache = [];
      bufferRangeCacheHash = hash;
    }
    var actual = (Player && Player.bufferedRanges) || [];
    // Keep previously observed ranges for this track. A seek can make the
    // element's buffered list momentarily empty or drop older ranges; showing
    // the union prevents the loaded fill from flashing away during a drag.
    if (actual.length) bufferRangeCache = mergeBufferRanges(bufferRangeCache, actual);
    var ranges = bufferRangeCache;
    if (seekEl) seekEl.style.setProperty('--buffer-gradient', bufferGradient('var(--buffer-color)', ranges, dur));
    if (miniBuf) {
      miniBuf.style.setProperty('--mini-buffer-gradient', bufferGradient('var(--mini-track-buffer)', ranges, dur));
      miniBuf.style.setProperty('--mini-progress-pct', Math.max(0, Math.min(100, pct || 0)) + '%');
    }
  }

  self.updateBuffer = function() {
    if (recordingUiActive()) return;
    var dur = Player.duration || (Player.currentTrack && Player.currentTrack.duration) || 0;
    var cur = Player.currentTime || 0;
    paintBuffer(dur ? (cur / dur) * 100 : 0, dur);
  };

  self.updateProgress = function(pct, cur, dur) {
    if (recordingUiActive()) return;
    if (miniDragged || seekDragging || Player.isSeeking || Date.now() < seekHoldUntil) return;
    lastProgressPct = pct; lastProgressCur = cur; lastProgressDur = dur;
    if (lastProgressRaf) return; // already queued
    lastProgressRaf = requestAnimationFrame(function() {
      lastProgressRaf = 0;
      var p = lastProgressPct, c = lastProgressCur, d = lastProgressDur;
      var seekEl = document.getElementById('playerSeek');
      if (seekEl) { seekEl.value = p; seekEl.style.setProperty('--progress-pct', p + '%'); }
      paintBuffer(p, d);
      var mf = document.getElementById('miniProgressFill');
      if (mf) mf.style.width = p + '%';
      var ct = document.getElementById('playerCurTime');
      if (ct) ct.textContent = formatTime(c);
      var dt = document.getElementById('playerDurTime');
      if (dt) dt.textContent = formatTime(-(d - c));
      syncLyric(c);
    });
  };

  (function initSeekDrag() {
    var seekEl = document.getElementById('playerSeek');
    if (!seekEl) return;
    var seekDragRect = null;
    function onSeekMove(e) {
      if (!seekDragging || !seekDragRect) return;
      var pct = Math.max(0, Math.min(100, ((e.clientX - seekDragRect.left) / seekDragRect.width) * 100));
      seekDragLastPct = pct;
      cancelAnimationFrame(seekDragRaf);
      seekDragRaf = requestAnimationFrame(function() {
        seekEl.value = pct;
        seekEl.style.setProperty('--progress-pct', pct + '%');
        var dur = recordingUiActive()
          ? recordingMediaDuration(recordingSession)
          : (Player.duration || (Player.currentTrack && Player.currentTrack.duration) || 0);
        if (dur > 0) {
          var cur = (pct / 100) * dur;
          var ct = document.getElementById('playerCurTime');
          if (ct) ct.textContent = formatTime(cur);
          var dt = document.getElementById('playerDurTime');
          if (dt) dt.textContent = formatTime(-(Math.max(0, dur - cur)));
        }
      });
    }
    seekEl.addEventListener('pointerdown', function(e) {
      seekDragging = true;
      seekEl.classList.add('dragging');
      seekDragRect = seekEl.getBoundingClientRect();
      seekDragLastPct = Math.max(0, Math.min(100, ((e.clientX - seekDragRect.left) / seekDragRect.width) * 100));
      seekEl.value = seekDragLastPct;
      seekEl.style.setProperty('--progress-pct', seekDragLastPct + '%');
      document.addEventListener('pointermove', onSeekMove);
    });
    document.addEventListener('pointerup', function(e) {
      if (!seekDragging) return;
      seekDragging = false;
      seekEl.classList.remove('dragging');
      document.removeEventListener('pointermove', onSeekMove);
      cancelAnimationFrame(seekDragRaf);
      seekDragRect = null;
      self.seek(seekDragLastPct);
    });
  })();
  self.togglePlay = function() {
    if (recordingUiActive()) { recordingTogglePlayback(); return; }
    Player.togglePlay();
  };

  // Unified mouse/touch play button handling. A small finger movement should
  // still count as a tap instead of being swallowed by the full-player drag
  // gesture; actual drags are ignored.
  function bindPlayButton(btn) {
    if (!btn || btn.dataset.playBound) return;
    btn.dataset.playBound = '1';
    var down = false, moved = false, startX = 0, startY = 0, lastTouchToggle = 0;
    btn.addEventListener('pointerdown', function(e) {
      e.stopPropagation();
      down = true;
      moved = false;
      startX = e.clientX;
      startY = e.clientY;
    });
    btn.addEventListener('pointermove', function(e) {
      if (!down) return;
      if (Math.abs(e.clientX - startX) + Math.abs(e.clientY - startY) > 8) moved = true;
    });
    btn.addEventListener('pointerup', function(e) {
      e.stopPropagation();
      if (!down) return;
      down = false;
      if (e.pointerType === 'mouse') return; // native click handles mouse
      lastTouchToggle = Date.now();
      if (!moved) self.togglePlay();
    });
    btn.addEventListener('pointercancel', function() {
      down = false;
      lastTouchToggle = Date.now();
    });
    btn.addEventListener('click', function(e) {
      e.preventDefault();
      e.stopPropagation();
      if (Date.now() - lastTouchToggle < 600) return;
      self.togglePlay();
    });
    btn.addEventListener('touchstart', function(e) { e.stopPropagation(); }, { passive: true });
    btn.addEventListener('touchend', function(e) { e.stopPropagation(); }, { passive: true });
  }
  bindPlayButton(document.getElementById('miniPlay'));
  bindPlayButton(document.getElementById('playerPlay'));

  function bindPressFeedback(btn) {
    if (!btn || btn.dataset.pressBound) return;
    btn.dataset.pressBound = '1';
    function on() {
      if (btn._pressTimer) { clearTimeout(btn._pressTimer); btn._pressTimer = 0; }
      btn.classList.add('press-highlight');
    }
    function off() {
      if (btn._pressTimer) clearTimeout(btn._pressTimer);
      btn._pressTimer = setTimeout(function() {
        btn._pressTimer = 0;
        btn.classList.remove('press-highlight');
      }, 90);
    }
    btn.addEventListener('pointerdown', on);
    btn.addEventListener('pointerup', off);
    btn.addEventListener('pointercancel', off);
    btn.addEventListener('pointerleave', off);
    btn.addEventListener('blur', off);
  }
  bindPressFeedback(document.getElementById('miniPlay'));
  bindPressFeedback(document.getElementById('miniNext'));
  (function bindMiniNextGuard() {
    var btn = document.getElementById('miniNext');
    if (!btn || btn.dataset.nextBound) return;
    btn.dataset.nextBound = '1';
    btn.addEventListener('pointerdown', function(e) { e.stopPropagation(); });
    btn.addEventListener('touchstart', function(e) { e.stopPropagation(); }, { passive: true });
    btn.addEventListener('touchend', function(e) { e.stopPropagation(); }, { passive: true });
  })();
  document.querySelectorAll('#fullPlayer button').forEach(bindPressFeedback);
  self.prevTrack = function() { Player.prevTrack(); };
  self.nextTrack = function() { Player.nextTrack(); };
  self.seek = function(v) {
    seekHoldUntil = Date.now() + 1200;
    if (recordingUiActive()) { recordingSeekPercent(v); return; }
    Player.seek(v);
  };
  self.skipBackward = function() {
    var sec = self.getRewindSeek();
    seekHoldUntil = Date.now() + 500;
    if (recordingUiActive()) { recordingSeekToTime(recordingMediaTime(recordingSession) - sec); return; }
    Player.seekToTime(Player.currentTime - sec);
  };
  self.skipForward = function() {
    var sec = self.getForwardSeek();
    seekHoldUntil = Date.now() + 500;
    if (recordingUiActive()) { recordingSeekToTime(recordingMediaTime(recordingSession) + sec); return; }
    Player.seekToTime(Player.currentTime + sec);
  };
  self.togglePlayerMoreMenu = function() {
    var menu = document.getElementById('playerMoreMenu');
    if (!menu) return;
    menu.classList.toggle('show');
    if (menu.classList.contains('show')) {
      setTimeout(function() { document.addEventListener('click', self.closePlayerMoreMenu); }, 10);
    }
  };
  self.closePlayerMoreMenu = function(e) {
    var menu = document.getElementById('playerMoreMenu');
    var btn = document.getElementById('playerMoreBtn');
    if (!menu) return;
    if (!menu.contains(e.target) && e.target !== btn && !(btn && btn.contains(e.target))) {
      menu.classList.remove('show');
      document.removeEventListener('click', self.closePlayerMoreMenu);
    }
  };
  self.togglePlayerLyrics = function() {
    var sub = document.getElementById('playerSubtitle');
    if (!sub) return;
    if (sub.classList.contains('lyrics-hidden')) {
      sub.classList.remove('lyrics-hidden');
      toast('已显示歌词');
      return;
    }
    if (!sub.textContent.trim()) {
      toast('当前没有可显示的歌词');
      return;
    }
    sub.classList.add('lyrics-hidden');
    toast('已隐藏歌词');
  };
  self.goToCurrentWork = function() {
    if (recordingUiActive()) {
      var rs = recordingSession;
      self.collapsePlayer();
      var target = '/recordings/' + encodeURIComponent(String(rs.id)) +
        '?variant=' + encodeURIComponent(String(rs.selectedExt || (rs.playVariant && rs.playVariant.ext) || '')) +
        (rs.audioOnly ? '&audio=1' : '&audio=0');
      if (location.pathname + location.search !== target) navigate(target);
      return;
    }
    if (Player.currentTrack && Player.currentTrack.workId) {
      self.collapsePlayer();
      navigate('/work/' + Player.currentTrack.workId);
    }
  };
  // ===== Apple Music Sheet Transition: GPU Cover Morph + Rising Modal Sheet + App Depth Recession =====
  var coverFlightEl = null;
  var coverFlightRectCache = null;
  var coverFlightProgress = 0;
  var coverFlightAnimRaf = 0;
  var playerSheetProgress = 0;
  var playerTransitionTimer = 0;

  var SPRING_SMOOTH_LUT = [
    0, 0.012, 0.045, 0.102, 0.181, 0.278, 0.386, 0.498, 0.607, 0.708,
    0.796, 0.869, 0.927, 0.969, 0.998, 1.015, 1.023, 1.024, 1.02, 1.015,
    1.009, 1.004, 1.001, 0.999, 0.999, 1
  ];

  function evalSpringSmooth(u) {
    if (u <= 0) return 0;
    if (u >= 1) return 1;
    var last = SPRING_SMOOTH_LUT.length - 1;
    var f = u * last;
    var i = Math.floor(f);
    var t = f - i;
    var a = SPRING_SMOOTH_LUT[i];
    var b = SPRING_SMOOTH_LUT[Math.min(last, i + 1)];
    return a + (b - a) * t;
  }

  function evalCubicBezier(x1, y1, x2, y2, u) {
    if (u <= 0) return 0;
    if (u >= 1) return 1;
    var cx = 3 * x1;
    var bx = 3 * (x2 - x1) - cx;
    var ax = 1 - cx - bx;
    var cy = 3 * y1;
    var by = 3 * (y2 - y1) - cy;
    var ay = 1 - cy - by;
    var lo = 0, hi = 1, t = u;
    for (var i = 0; i < 8; i++) {
      var x = ((ax * t + bx) * t + cx) * t - u;
      if (Math.abs(x) < 1e-5) break;
      var dx = (3 * ax * t + 2 * bx) * t + cx;
      if (Math.abs(dx) < 1e-6) {
        if (x < 0) lo = t; else hi = t;
        t = (lo + hi) * 0.5;
      } else {
        if (x < 0) lo = t; else hi = t;
        var next = t - x / dx;
        t = (next > lo && next < hi) ? next : (lo + hi) * 0.5;
      }
    }
    return ((ay * t + by) * t + cy) * t;
  }

  function parseFlightDurationMs(durStr) {
    var s = String(durStr || '').trim();
    var m = s.match(/^([0-9]*\.?[0-9]+)\s*(ms|s)$/i);
    if (!m) return 420;
    var n = parseFloat(m[1]);
    return m[2].toLowerCase() === 'ms' ? n : n * 1000;
  }

  function cancelCoverFlightAnim() {
    if (coverFlightAnimRaf) {
      cancelAnimationFrame(coverFlightAnimRaf);
      coverFlightAnimRaf = 0;
    }
  }

  function animateCoverFlightTo(targetP, durationStr, easingStr) {
    cancelCoverFlightAnim();
    if (!coverFlightEl) return;
    coverFlightEl.style.transition = 'none';
    var startP = coverFlightProgress;
    var dur = parseFlightDurationMs(durationStr);
    var useSpring = String(easingStr || '').indexOf('spring') !== -1;
    var t0 = (window.performance && performance.now) ? performance.now() : Date.now();
    var step = function(now) {
      if (!coverFlightEl) { coverFlightAnimRaf = 0; return; }
      var curNow = typeof now === 'number' ? now : ((window.performance && performance.now) ? performance.now() : Date.now());
      var u = dur > 0 ? Math.min(1, Math.max(0, (curNow - t0) / dur)) : 1;
      var eased = u >= 1 ? 1 : (useSpring ? evalSpringSmooth(u) : evalCubicBezier(0.22, 1, 0.36, 1, u));
      setCoverFlightProgress(startP + (targetP - startP) * eased);
      if (u < 1) {
        coverFlightAnimRaf = requestAnimationFrame(step);
      } else {
        coverFlightAnimRaf = 0;
        setCoverFlightProgress(targetP);
      }
    };
    coverFlightAnimRaf = requestAnimationFrame(step);
  }

  function clearPlayerTransitionTimer() {
    if (playerTransitionTimer) { clearTimeout(playerTransitionTimer); playerTransitionTimer = 0; }
    cancelCoverFlightAnim();
  }

  function measurePlayerFullCoverRect() {
    var full = document.getElementById('fullPlayer');
    var cover = document.getElementById('playerCover');
    if (!full || !cover) return savedFullCoverRect;
    var wasHidden = full.classList.contains('hidden');
    var prevTransform = full.style.transform;
    var prevTransition = full.style.transition;
    var prevVisibility = full.style.visibility;
    if (wasHidden) {
      full.style.visibility = 'hidden';
      full.classList.remove('hidden');
    }
    full.style.transition = 'none';
    full.style.transform = 'translate3d(0,0,0)';
    var prevCoverTrans = cover.style.transition;
    cover.style.transition = 'none';
    var rect = cover.getBoundingClientRect();
    cover.style.transition = prevCoverTrans;
    full.style.transform = prevTransform;
    full.style.transition = prevTransition;
    if (wasHidden) {
      full.classList.add('hidden');
      full.style.visibility = prevVisibility;
    }
    if (rect && rect.width > 0 && rect.height > 0) {
      savedFullCoverRect = rect;
      return rect;
    }
    return savedFullCoverRect;
  }

  function coverFlightRects(fresh) {
    if (!fresh && coverFlightRectCache) return coverFlightRectCache;
    var miniEl = document.getElementById('miniPlayer');
    var miniCover = document.getElementById('miniCover');
    var mini = null;
    if (miniEl && miniCover) {
      var miniWasHidden = miniEl.classList.contains('hidden');
      var prevVis = miniEl.style.visibility;
      var prevTrans = miniEl.style.transition;
      var prevTf = miniEl.style.transform;
      if (miniWasHidden) {
        miniEl.style.visibility = 'hidden';
        miniEl.classList.remove('hidden');
      }
      miniEl.style.transition = 'none';
      miniEl.style.transform = '';
      mini = miniCover.getBoundingClientRect();
      miniEl.style.transform = prevTf;
      miniEl.style.transition = prevTrans;
      if (miniWasHidden) {
        miniEl.classList.add('hidden');
        miniEl.style.visibility = prevVis;
      }
    }
    if (!mini || mini.width <= 0) mini = savedMiniRect;
    else savedMiniRect = mini;
    var full = measurePlayerFullCoverRect();
    if (!full || !full.width || !mini || !mini.width) return null;
    var fullCover = document.getElementById('playerCover');
    var fullR = fullCover ? (parseFloat(getComputedStyle(fullCover).borderTopLeftRadius) || 16) : 16;
    var miniR = miniCover ? (parseFloat(getComputedStyle(miniCover).borderTopLeftRadius) || 10) : 10;
    coverFlightRectCache = { full: full, mini: mini, fullR: fullR, miniR: miniR };
    return coverFlightRectCache;
  }

  function startCoverFlight() {
    if (coverFlightEl) return coverFlightEl;
    var rects = coverFlightRects(true);
    var cover = document.getElementById('playerCover');
    var miniCover = document.getElementById('miniCover');
    if (!rects || !cover) return null;
    var el = document.createElement('div');
    el.id = 'playerCoverFlight';
    el.style.position = 'fixed';
    el.style.left = '0px';
    el.style.top = '0px';
    el.style.width = rects.full.width + 'px';
    el.style.height = rects.full.height + 'px';
    el.style.transform = 'translate3d(' + rects.full.left.toFixed(2) + 'px,' + rects.full.top.toFixed(2) + 'px,0)';
    el.style.backgroundImage = getComputedStyle(cover).backgroundImage;
    el.style.backgroundSize = 'cover';
    el.style.backgroundRepeat = 'no-repeat';
    el.style.backgroundPosition = 'center';
    el.style.backgroundColor = getComputedStyle(cover).backgroundColor;
    el.style.borderRadius = rects.fullR + 'px';
    el.style.boxShadow = getComputedStyle(cover).boxShadow;
    el.style.overflow = 'hidden';
    el.style.contain = 'layout style paint';
    el.style.pointerEvents = 'none';
    el.style.zIndex = '10001';
    el.style.willChange = 'transform, width, height, border-radius, box-shadow';
    document.body.appendChild(el);
    coverFlightEl = el;
    cover.style.opacity = '0';
    if (miniCover) miniCover.style.opacity = '0';
    return el;
  }

  function setCoverFlightProgress(p) {
    var el = coverFlightEl;
    var rects = coverFlightRects(false);
    coverFlightProgress = p;
    if (!el || !rects) return;
    var d = Math.max(0, Math.min(1, 1 - p));
    var overshoot = p > 1 ? (p - 1) : 0;
    var fullCx = rects.full.left + rects.full.width * 0.5;
    var fullCy = rects.full.top + rects.full.height * 0.5;
    var miniCx = rects.mini.left + rects.mini.width * 0.5;
    var miniCy = rects.mini.top + rects.mini.height * 0.5;
    // G2 cubic Bezier J-curve: P0=(0,0), P1=(0,0.55), P2=(0.16,0.86), P3=(1,1)
    // Descends straight down the vertical midline first, then curves into mini cover.
    var u = 1 - d;
    var xT = 3 * u * d * d * 0.16 + d * d * d;
    var yT = 3 * u * u * d * 0.55 + 3 * u * d * d * 0.86 + d * d * d;
    var sizeT = Math.pow(d, 1.22);
    var cx = fullCx + (miniCx - fullCx) * xT;
    var cy = fullCy + (miniCy - fullCy) * (yT - overshoot * 0.7);
    var w = rects.full.width + (rects.mini.width - rects.full.width) * sizeT;
    var h = rects.full.height + (rects.mini.height - rects.full.height) * sizeT;
    var x = cx - w * 0.5;
    var y = cy - h * 0.5;
    var r = rects.fullR + (rects.miniR - rects.fullR) * sizeT;
    var shadowP = Math.max(0, Math.min(1, p));
    el.style.transform = 'translate3d(' + x.toFixed(2) + 'px,' + y.toFixed(2) + 'px,0)';
    el.style.width = w.toFixed(2) + 'px';
    el.style.height = h.toFixed(2) + 'px';
    el.style.borderRadius = r.toFixed(2) + 'px';
    el.style.boxShadow = shadowP > 0.2
      ? '0 2px 8px rgba(0,0,0,' + (0.10 * shadowP).toFixed(3) + '), 0 12px 36px rgba(0,0,0,' + (0.20 * shadowP).toFixed(3) + '), 0 28px 72px rgba(0,0,0,' + (0.22 * shadowP).toFixed(3) + ')'
      : '0 2px 8px rgba(0,0,0,0.18)';
  }

  function setCoverFlightTransition(el, duration, easing) {
    var value = duration + ' ' + easing;
    el.style.transition = 'transform ' + value + ', width ' + value + ', height ' + value + ', border-radius ' + value + ', box-shadow ' + value;
  }

  function endCoverFlight() {
    cancelCoverFlightAnim();
    if (coverFlightEl) {
      coverFlightEl.remove();
      coverFlightEl = null;
    }
    coverFlightRectCache = null;
    var cover = document.getElementById('playerCover');
    var miniCover = document.getElementById('miniCover');
    if (cover) cover.style.opacity = '';
    if (miniCover) miniCover.style.opacity = '';
  }

  function playerSheetElements() {
    return {
      full: document.getElementById('fullPlayer'),
      mini: document.getElementById('miniPlayer'),
      content: document.getElementById('content'),
      topbar: document.getElementById('topbar'),
      tabBar: document.getElementById('bottomTabBar'),
      scrim: document.getElementById('playerBackdropScrim'),
      chrome: [
        document.getElementById('playerTopBar'),
        document.getElementById('playerBottom'),
        document.getElementById('playerBottomMeta')
      ]
    };
  }

  function applyAppleSheetState(p, animate, duration, easing) {
    p = Math.max(0, Math.min(1, p));
    playerSheetProgress = p;
    var els = playerSheetElements();
    var vh = window.innerHeight || 800;
    var sheetY = (1 - p) * vh;
    var sheetRadius = p >= 0.995 ? 0 : Math.round(14 + (1 - p) * 24);
    var appScale = 1 - 0.045 * p;
    var appRadius = p <= 0.005 ? 0 : Math.round(18 * p);
    var miniOpacity = Math.max(0, Math.min(1, 1 - p * 3.2));
    var miniLift = -p * 34;
    var chromeOpacity = Math.max(0, Math.min(1, (p - 0.14) / 0.86));
    var chromeY = (1 - p) * 20;
    var dockFade = Math.max(0, Math.min(1, 1 - p * 2.6));
    var trans = animate ? (duration + ' ' + easing) : 'none';
    var fastTrans = animate ? ('0.22s ease') : 'none';

    if (els.full) {
      els.full.classList.remove('hidden');
      els.full.style.transition = animate ? ('transform ' + trans + ', border-radius ' + trans + ', opacity ' + fastTrans) : 'none';
      els.full.style.transform = 'translate3d(0,' + sheetY.toFixed(1) + 'px,0)';
      els.full.style.borderRadius = sheetRadius + 'px ' + sheetRadius + 'px 0 0';
      els.full.style.opacity = '1';
    }
    if (els.scrim) {
      els.scrim.style.transition = animate ? ('opacity ' + trans) : 'none';
      els.scrim.style.opacity = (0.38 * p).toFixed(3);
    }
    if (els.content) {
      els.content.style.transition = animate ? ('transform ' + trans + ', border-radius ' + trans) : 'none';
      els.content.style.transformOrigin = 'center top';
      els.content.style.transform = p <= 0.001 ? '' : ('scale(' + appScale.toFixed(4) + ')');
      els.content.style.borderRadius = appRadius ? (appRadius + 'px') : '';
    }
    if (els.topbar && !topbarDockHidden) {
      els.topbar.style.transition = animate ? ('opacity ' + fastTrans) : 'none';
      els.topbar.style.opacity = String(dockFade);
    }
    if (els.tabBar && !els.tabBar.classList.contains('hidden')) {
      els.tabBar.style.transition = animate ? ('opacity ' + fastTrans) : 'none';
      els.tabBar.style.opacity = String(dockFade);
    }
    if (els.mini && (Player.currentTrack || recordingUiActive())) {
      els.mini.classList.remove('hidden');
      els.mini.style.transition = animate ? ('transform ' + trans + ', opacity ' + fastTrans) : 'none';
      els.mini.style.transform = p <= 0.001 ? '' : ('translate3d(0,' + miniLift.toFixed(1) + 'px,0) scale(' + (1 + p * 0.025).toFixed(4) + ')');
      els.mini.style.opacity = miniOpacity.toFixed(3);
    }
    els.chrome.forEach(function(node) {
      if (!node) return;
      node.style.transition = animate ? ('opacity ' + trans + ', transform ' + trans) : 'none';
      node.style.opacity = chromeOpacity.toFixed(3);
      node.style.transform = chromeY > 0.2 ? ('translate3d(0,' + chromeY.toFixed(1) + 'px,0)') : '';
    });
    if (coverFlightEl) {
      if (animate) {
        animateCoverFlightTo(p, duration, easing);
      } else {
        cancelCoverFlightAnim();
        coverFlightEl.style.transition = 'none';
        setCoverFlightProgress(p);
      }
    }
  }

  function cleanupAppleSheetOpen() {
    clearPlayerTransitionTimer();
    endCoverFlight();
    var els = playerSheetElements();
    if (els.mini && (Player.currentTrack || recordingUiActive())) {
      els.mini.classList.add('hidden');
      els.mini.style.transition = '';
      els.mini.style.opacity = '';
      els.mini.style.transform = '';
    }
    if (els.full) {
      els.full.style.transition = '';
      els.full.style.transform = '';
      els.full.style.borderRadius = '';
      els.full.style.opacity = '';
      els.full.style.pointerEvents = '';
    }
    if (els.scrim) { els.scrim.style.transition = ''; els.scrim.style.opacity = '0'; }
    if (els.content) { els.content.style.transition = ''; els.content.style.transform = ''; els.content.style.transformOrigin = ''; els.content.style.borderRadius = ''; }
    if (els.topbar) { els.topbar.style.transition = ''; els.topbar.style.opacity = ''; }
    if (els.tabBar) { els.tabBar.style.transition = ''; els.tabBar.style.opacity = ''; }
    els.chrome.forEach(function(node) {
      if (!node) return;
      node.style.transition = '';
      node.style.opacity = '';
      node.style.transform = '';
    });
    playerSheetProgress = 1;
    playerTransitionActive = false;
    refreshTitleScrollers();
  }

  function cleanupAppleSheetClosed() {
    clearPlayerTransitionTimer();
    endCoverFlight();
    var els = playerSheetElements();
    if (els.full) {
      els.full.classList.add('hidden');
      els.full.style.transition = '';
      els.full.style.transform = '';
      els.full.style.borderRadius = '';
      els.full.style.opacity = '';
      els.full.style.pointerEvents = '';
    }
    if (els.scrim) { els.scrim.style.transition = ''; els.scrim.style.opacity = '0'; }
    if (els.content) { els.content.style.transition = ''; els.content.style.transform = ''; els.content.style.transformOrigin = ''; els.content.style.borderRadius = ''; }
    if (els.topbar) { els.topbar.style.transition = ''; els.topbar.style.opacity = ''; }
    if (els.tabBar) { els.tabBar.style.transition = ''; els.tabBar.style.opacity = ''; }
    if (els.mini && (Player.currentTrack || recordingUiActive())) {
      els.mini.classList.remove('hidden');
      els.mini.style.transition = '';
      els.mini.style.opacity = '';
      els.mini.style.transform = '';
    }
    els.chrome.forEach(function(node) {
      if (!node) return;
      node.style.transition = '';
      node.style.opacity = '';
      node.style.transform = '';
    });
    var sub = document.getElementById('playerSubtitle');
    if (sub) sub.classList.remove('show');
    lyricActiveIndex = -1;
    playerSheetProgress = 0;
    playerTransitionActive = false;
    refreshTitleScrollers();
  }

  // Apple Music style expand: sheet rises from mini player + artwork morphs on GPU + app recedes
  expandPlayer = function(fromDrag) {
    if (playerTransitionActive) return;
    var full = document.getElementById('fullPlayer');
    if (!full) return;
    if (!fromDrag && !full.classList.contains('hidden')) return;
    clearPlayerTransitionTimer();
    playerTransitionActive = true;
    full.style.pointerEvents = 'none';
    if (!coverFlightEl) startCoverFlight();
    if (!fromDrag) {
      applyAppleSheetState(0, false);
      full.offsetHeight;
    }
    requestAnimationFrame(function() {
      applyAppleSheetState(1, true, '0.48s', 'var(--spring-smooth)');
      full.style.pointerEvents = '';
    });
    playerTransitionTimer = setTimeout(cleanupAppleSheetOpen, 500);
  };

  applyDismissProgress = function(dy) {
    var vh = window.innerHeight || 800;
    var p = Math.max(0, Math.min(1, 1 - dy / vh));
    if (!coverFlightEl) startCoverFlight();
    applyAppleSheetState(p, false);
  };

  finishDismiss = function(confirmed) {
    if (!dismissMoved) return;
    dismissMoved = false;
    clearPlayerTransitionTimer();
    playerTransitionActive = true;
    var full = document.getElementById('fullPlayer');
    if (confirmed) {
      if (full) full.style.pointerEvents = 'none';
      requestAnimationFrame(function() {
        applyAppleSheetState(0, true, '0.38s', 'cubic-bezier(0.22, 1, 0.36, 1)');
      });
      playerTransitionTimer = setTimeout(cleanupAppleSheetClosed, 400);
    } else {
      requestAnimationFrame(function() {
        applyAppleSheetState(1, true, '0.44s', 'var(--spring-smooth)');
      });
      playerTransitionTimer = setTimeout(cleanupAppleSheetOpen, 460);
    }
  };

  self.animateCollapse = function() {
    if (playerTransitionActive) return;
    var full = document.getElementById('fullPlayer');
    if (!full || full.classList.contains('hidden')) return;
    clearPlayerTransitionTimer();
    playerTransitionActive = true;
    full.style.pointerEvents = 'none';
    startCoverFlight();
    applyAppleSheetState(1, false);
    full.offsetHeight;
    requestAnimationFrame(function() {
      applyAppleSheetState(0, true, '0.40s', 'cubic-bezier(0.22, 1, 0.36, 1)');
    });
    playerTransitionTimer = setTimeout(cleanupAppleSheetClosed, 420);
  };

  self.expandPlayer = function(fromDrag) {
    if (recordingUiActive()) {
      recordingSyncFullPlayerUi();
    }
    return expandPlayer(fromDrag);
  };

  var miniDragged = false, miniSeekActive = false, miniRectCache = null, miniSeekRaf = 0, miniLastPct = 0, miniStartPct = 0, miniStartX = 0, miniStartY = 0, miniStartSeconds = 0;
  var miniExpandGesture = false, miniExpandDy = 0, miniExpandThreshold = 120;
  var miniExpandRaf = 0, miniExpandPendingDy = 0;
  var miniGestureEverActive = false; // tracks whether expand gesture was ever active, to prevent accidental expandPlayer on cancel
  var miniCoverExpandStart = null, miniTitleExpandStart = null;
  var MINI_GESTURE_DEAD_ZONE = 10;
  self.miniSeekDown = function(e) {
    if (e.target.closest('#miniPlay, #miniNext')) return;
    var miniEl = document.getElementById('miniPlayer');
    if (!miniEl) return;
    var rect = miniEl.getBoundingClientRect();
    var safeBottom = parseFloat(getComputedStyle(miniEl).paddingBottom) || 0;
    // Keep the iPhone home-indicator / bottom safe area outside the seek surface.
    var deadBottom = safeBottom > 0 ? Math.max(safeBottom + 8, 16) : 4;
    if (e.clientY >= rect.bottom - deadBottom) return;
    e.preventDefault();
    miniDragged = false; miniExpandGesture = false; miniGestureEverActive = false; miniSeekActive = true;
    miniRectCache = rect;
    miniStartX = e.clientX;
    miniStartY = e.clientY;
    var isRec = recordingUiActive();
    miniStartSeconds = isRec ? recordingMediaTime(recordingSession) : (Player.currentTime || 0);
    miniExpandDy = 0;
    miniExpandPendingDy = 0;
    if (miniExpandRaf) { cancelAnimationFrame(miniExpandRaf); miniExpandRaf = 0; }
    var activeDur = isRec
      ? recordingMediaDuration(recordingSession)
      : ((Player.currentTrack && Player.currentTrack.duration) || Player.duration || 0);
    miniStartPct = activeDur ? (miniStartSeconds / activeDur) * 100 : 0;
    miniLastPct = miniStartPct;
    // Save original (untransformed) mini cover & title rects for expandPlayer to use
    var mc = document.getElementById('miniCover');
    miniCoverOriginalRect = mc ? mc.getBoundingClientRect() : null;
    var mt = document.getElementById('miniTitle');
    miniTitleOriginalRect = mt ? mt.getBoundingClientRect() : null;
    document.addEventListener('pointermove', onMiniSeekMove);
    document.addEventListener('pointerup', onMiniSeekUp);
    document.addEventListener('pointercancel', onMiniSeekUp);
    document.addEventListener('touchcancel', onMiniSeekUp);
  };
  function onMiniSeekMove(e) {
    if (!miniSeekActive || !miniRectCache) return;
    var dy = miniStartY - e.clientY; // positive = upward
    var dx = e.clientX - miniStartX;
    var absX = Math.abs(dx), absY = Math.abs(dy);
    // Lock to one gesture after a small dead zone. Without this, a vertical
    // mini->full drag can start seeking as soon as the finger moves sideways.
    if (!miniDragged && !miniExpandGesture) {
      if (absX < MINI_GESTURE_DEAD_ZONE && absY < MINI_GESTURE_DEAD_ZONE) return;
      var wantsExpand = dy > 12 && dy > absX * 1.1;
      var wantsSeek = absX > MINI_GESTURE_DEAD_ZONE && absX > absY * 1.1;
      if (!wantsExpand && !wantsSeek) return;
    }
    // Detect expand gesture: mainly vertical, upward > 12px, and not already seeking
    if (!miniDragged && !miniExpandGesture && dy > 12 && dy > absX * 1.1) {
      miniExpandGesture = true; miniGestureEverActive = true;
      if (recordingUiActive()) recordingSyncFullPlayerUi();
      // Keep the gesture GPU-only: the whole mini and full player crossfade.
      var fpSetup = document.getElementById('fullPlayer');
      if (fpSetup) { fpSetup.style.transition = 'none'; fpSetup.style.pointerEvents = 'none'; }
      var mCvSetup = document.getElementById('miniCover');
      if (mCvSetup) { mCvSetup.style.transition = 'none'; }
      var mTtlSetup = document.getElementById('miniTitle');
      if (mTtlSetup) { mTtlSetup.style.transition = 'none'; }
      var miniG = document.getElementById('miniPlayer');
      if (miniG) {
        miniG._origBg = miniG.style.background;
        miniG.style.transition = 'none';
      }
    }
    if (miniExpandGesture) {
      // Cancel gesture when user drags back near original position (dy < 8px):
      // restore mini player visuals and fullPlayer hidden so a simple tap remains possible.
      if (dy < 8) {
        miniExpandGesture = false; miniExpandDy = 0;
        miniExpandPendingDy = 0;
        if (miniExpandRaf) { cancelAnimationFrame(miniExpandRaf); miniExpandRaf = 0; }
        cleanupAppleSheetClosed();
        return;
      }
      miniExpandDy = dy;
      miniExpandPendingDy = dy;
      if (!miniExpandRaf) {
        miniExpandRaf = requestAnimationFrame(function() {
          miniExpandRaf = 0;
          applyMiniExpandProgress(miniExpandPendingDy);
        });
      }
      return;
    }
    if (!miniDragged && absX > MINI_GESTURE_DEAD_ZONE) {
      miniDragged = true;
      document.getElementById('miniPlayer').classList.add('dragging');
    }
    if (miniDragged) {
      cancelAnimationFrame(miniSeekRaf);
      var deltaX = dx;
      var dur = recordingUiActive()
        ? recordingMediaDuration(recordingSession)
        : ((Player.currentTrack && Player.currentTrack.duration) || Player.duration || 0);
      var deltaPct = dur && miniRectCache.width ? (deltaX / miniRectCache.width) * 100 : 0;
      miniLastPct = Math.max(0, Math.min(100, miniStartPct + deltaPct));
      var p = miniLastPct;
      miniSeekRaf = requestAnimationFrame(function() {
        document.getElementById('miniProgressFill').style.width = p + '%';
        var mbClip = document.getElementById('miniBufferFill');
        if (mbClip) mbClip.style.setProperty('--mini-progress-pct', p + '%');
        document.getElementById('playerSeek').value = p;
        var bumpEl = document.getElementById('miniBumpTime');
        bumpEl.style.left = 'clamp(36px, ' + p + '%, calc(100% - 36px))';
        var now = dur ? (p / 100) * dur : 0;
        var delta = Math.round(now - miniStartSeconds);
        var sign = delta > 0 ? '+' : (delta < 0 ? '-' : '');
        var absDelta = Math.abs(delta);
        bumpEl.textContent = sign + Math.floor(absDelta / 60) + ':' + String(absDelta % 60).padStart(2, '0');
        bumpEl.classList.toggle('behind', delta < 0);
        bumpEl.title = fmt(now) || '0:00';
      });
    }
  }
  function applyMiniExpandProgress(dy) {
    var range = Math.max(220, Math.min((window.innerHeight || 800) * 0.45, 340));
    var prog = Math.max(0, Math.min(1, dy / range));
    if (!coverFlightEl) startCoverFlight();
    applyAppleSheetState(prog, false);
  }
  function onMiniSeekUp(e) {
    document.removeEventListener('pointermove', onMiniSeekMove);
    document.removeEventListener('pointerup', onMiniSeekUp);
    document.removeEventListener('pointercancel', onMiniSeekUp);
    document.removeEventListener('touchcancel', onMiniSeekUp);
    if (miniExpandRaf) { cancelAnimationFrame(miniExpandRaf); miniExpandRaf = 0; }
    if (miniSeekRaf) { cancelAnimationFrame(miniSeekRaf); miniSeekRaf = 0; }
    miniExpandPendingDy = 0;
    miniSeekActive = false;
    miniRectCache = null;
    document.getElementById('miniPlayer').classList.remove('dragging');
    // Prevent accidental expandPlayer onclick when a gesture was ever active (canceled or spring-back)
    if (miniGestureEverActive) {
      document.addEventListener('click', function(ev) { ev.stopPropagation(); ev.preventDefault(); }, { once: true, capture: true });
    }
    if (miniExpandGesture) {
      var miniEl = document.getElementById('miniPlayer');
      if (miniExpandDy > 80) {
        self.expandPlayer(true);
      } else {
        playerTransitionActive = true;
        requestAnimationFrame(function() {
          applyAppleSheetState(0, true, '0.36s', 'var(--spring-smooth)');
        });
        playerTransitionTimer = setTimeout(cleanupAppleSheetClosed, 380);
      }
      miniExpandGesture = false; miniExpandDy = 0; miniExpandPendingDy = 0;
    } else if (miniDragged) {
      var fillEl = document.getElementById('miniProgressFill');
      if (fillEl) fillEl.style.width = miniLastPct + '%';
      var seekInput = document.getElementById('playerSeek');
      if (seekInput) { seekInput.value = miniLastPct; seekInput.style.setProperty('--progress-pct', miniLastPct + '%'); }
      self.seek(miniLastPct);
      document.addEventListener('click', function(e) { e.stopPropagation(); e.preventDefault(); }, { once: true, capture: true });
    } else if (!miniGestureEverActive) {
      // Only expand if no gesture was ever active (simple tap, no drag at all)
      self.expandPlayer();
    }
    miniDragged = false;
  }

  self.logout = function() {
    stopRecordingSession();
    stopAdminStoragePoll();
    translateHideAll();
    if (adminSocket) {
      try { adminSocket.close(); } catch (e) {}
      adminSocket = null;
    }
    if (booksState.syncTimer) { clearTimeout(booksState.syncTimer); booksState.syncTimer = 0; }
    if (tgPollTimer) { clearTimeout(tgPollTimer); tgPollTimer = 0; }
    if (asmroneState.syncTimer) { clearTimeout(asmroneState.syncTimer); asmroneState.syncTimer = 0; }
    if (recordingsState.metaTimer) { clearTimeout(recordingsState.metaTimer); recordingsState.metaTimer = 0; }
    API.clearToken();
    currentUser = {};
    authCheckedAt = 0;
    homeSnapshot = null;
    viewSnapshots.clear();
    homeViewMode = 'feed';
    booksState.settings = null;
    booksState.listLoaded = false;
    tgRawBooks = [];
    tgSortedBooks = [];
    tgRenderedCount = 0;
    tgBooksLoaded = false;
    tgBooksLoading = false;
    tgStatusLoaded = false;
    tgStatusData = null;
    asmroneState.loaded = false;
    asmroneState.loggedIn = false;
    recordingsState.items = null;
    lastRenderedRecordingItems = null;
    lastCollectionWorks = null;
    if (Player.stop) Player.stop();
    var miniEl = document.getElementById('miniPlayer');
    if (miniEl) miniEl.classList.add('hidden');
    var tabBarEl = document.getElementById('bottomTabBar');
    if (tabBarEl) tabBarEl.classList.add('hidden');
    var fullEl = document.getElementById('fullPlayer');
    if (fullEl) fullEl.classList.add('hidden');
    navigate('/login');
    closeMenuNow();
    toast('已退出');
  };
  var menuOpen = false, menuCloseTimer = 0;
  self.toggleMenu = function() {
    clearTimeout(menuCloseTimer);
    menuOpen = !menuOpen;
    $('#sideMenu').classList.toggle('closed', !menuOpen);
    if (menuOpen) { updateSideMenu(); renderThemeSwitchers(); renderMenuColSlider(); renderMenuTagSlider(); renderFullZhToggle(); renderNetSpeedToggle(); renderMediaArtworkToggle(); }
  };
  self.openMenu = function() {
    clearTimeout(menuCloseTimer);
    menuOpen = true;
    $('#sideMenu').classList.remove('closed');
    updateSideMenu(); renderThemeSwitchers(); renderMenuColSlider(); renderMenuTagSlider(); renderFullZhToggle(); renderNetSpeedToggle(); renderMediaArtworkToggle();
  };
  self.stayMenu = function() { clearTimeout(menuCloseTimer); };
  function closeMenuNow() {
    if (menuCloseTimer) { clearTimeout(menuCloseTimer); menuCloseTimer = 0; }
    menuOpen = false;
    var side = document.getElementById('sideMenu');
    if (side) side.classList.add('closed');
  }
  self.closeMenuNow = closeMenuNow;
  self.closeMenu = function() {
    menuCloseTimer = setTimeout(function() {
      menuOpen = false;
      $('#sideMenu').classList.add('closed');
    }, 200);
  };
  // Any click outside the panel closes the menu without reaching the page
  // underneath. Closing on pointerdown made the overlay disappear before the
  // click, so the click landed on a collection card and navigated immediately.
  document.addEventListener('click', function(e) {
    if (!menuOpen) return;
    if (e.target && e.target.closest && (e.target.closest('#menuBtn') || e.target.closest('.menu-panel'))) return;
    e.preventDefault();
    e.stopPropagation();
    closeMenuNow();
  }, true);
  document.addEventListener('click', function(e) {
    var account = document.getElementById('menuAccount');
    if (!account || !account.classList.contains('expanded')) return;
    if (e.target && e.target.closest && e.target.closest('#menuAccount')) return;
    setMenuAccountExpanded(false);
  }, true);

  function renderMenuColSlider() {
    var wrap = document.getElementById('menuColSliderWrap');
    if (!wrap) return;
    var pct = ((currentCols - 1) / 7) * 100;
    var sliderHTML = '<div class="menu-col-slider"><span class="material-symbols-rounded" style="font-size:20px">grid_view</span><input type="range" aria-label="网格列数" min="1" max="8" value="' + currentCols + '" style="--col-pct:' + pct + '%" oninput="this.style.setProperty(\'--col-pct\',((this.value-1)/7)*100+\'%\');window.app.setCols(this.value)"><span id="menuColLabel">列数</span></div>';
    wrap.innerHTML = sliderHTML;
    bindMenuSliderLabel(wrap.querySelector('input'), wrap.querySelector('#menuColLabel'), '列数');
  }

  function renderMenuTagSlider() {
    var wrap = document.getElementById('menuTagSliderWrap');
    if (!wrap) return;
    var limit = parseInt(currentTagLimit);
    var disp = limit === 0 ? 13 : limit;
    var pct = ((disp - 3) / 10) * 100;
    var sliderHTML = '<div class="menu-col-slider"><span class="material-symbols-rounded" style="font-size:20px">label</span><input type="range" aria-label="卡片显示标签数" min="3" max="13" value="' + disp + '" style="--col-pct:' + pct + '%" oninput="var v=parseInt(this.value);var tagVal=v===13?0:v;this.style.setProperty(\'--col-pct\',((v-3)/10)*100+\'%\');window.app.setTagLimit(tagVal)"><span id="menuTagLabel">标签数</span></div>';
    wrap.innerHTML = sliderHTML;
    bindMenuSliderLabel(wrap.querySelector('input'), wrap.querySelector('#menuTagLabel'), '标签数');
  }

  var activeMenuSlider = null;
  function finishMenuSliderAdjust() {
    if (!activeMenuSlider) return;
    var state = activeMenuSlider;
    activeMenuSlider = null;
    var label = state.label;
    if (label._menuLabelTimer) clearTimeout(label._menuLabelTimer);
    label.classList.remove('adjusting');
    label.classList.add('slider-label-fade');
    label._menuLabelTimer = setTimeout(function() {
      label.textContent = state.defaultLabel;
      label.classList.remove('slider-label-fade');
      label._menuLabelTimer = 0;
    }, 120);
  }
  function beginMenuSliderAdjust(input, label, defaultLabel) {
    if (activeMenuSlider && activeMenuSlider.label !== label) finishMenuSliderAdjust();
    if (activeMenuSlider && activeMenuSlider.label === label) return;
    activeMenuSlider = { input: input, label: label, defaultLabel: defaultLabel };
    if (label._menuLabelTimer) { clearTimeout(label._menuLabelTimer); label._menuLabelTimer = 0; }
    label.classList.remove('slider-label-fade');
    label.classList.add('adjusting');
    label.textContent = input.value;
  }
  function updateMenuSliderAdjust(input, label, defaultLabel) {
    if (!activeMenuSlider || activeMenuSlider.label !== label) beginMenuSliderAdjust(input, label, defaultLabel);
    else label.textContent = input.value;
  }
  function bindMenuSliderLabel(input, label, defaultLabel) {
    if (!input || !label) return;
    var begin = function() { beginMenuSliderAdjust(input, label, defaultLabel); };
    input.addEventListener('pointerdown', begin);
    input.addEventListener('touchstart', begin, { passive: true });
    input.addEventListener('mousedown', begin);
    input.addEventListener('input', function() { updateMenuSliderAdjust(input, label, defaultLabel); });
    input.addEventListener('keyup', finishMenuSliderAdjust);
    input.addEventListener('blur', finishMenuSliderAdjust);
  }
  document.addEventListener('pointerup', finishMenuSliderAdjust, true);
  document.addEventListener('pointercancel', finishMenuSliderAdjust, true);
  document.addEventListener('touchend', finishMenuSliderAdjust, true);
  document.addEventListener('touchcancel', finishMenuSliderAdjust, true);
  document.addEventListener('mouseup', finishMenuSliderAdjust, true);
  window.addEventListener('blur', finishMenuSliderAdjust);

  var toastTimer, toastBumpTimer;
  function toast(msg, type) {
    clearTimeout(toastTimer);
    clearTimeout(toastBumpTimer);
    var el = $('#toast');
    if (!el) return;
    var alreadyShown = el.classList.contains('show');
    el.textContent = msg;
    el.classList.add('liquid-glass', 'show');
    el.classList.toggle('error', type === 'error');
    if (alreadyShown) {
      el.classList.remove('toast-bump');
      void el.offsetWidth;
      el.classList.add('toast-bump');
      toastBumpTimer = setTimeout(function() { el.classList.remove('toast-bump'); }, 320);
    }
    toastTimer = setTimeout(function() {
      el.classList.remove('show', 'toast-bump');
    }, 3000);
  }
  self.toast = toast;

  function idNumberToCode(num) {
    var idCodeList = ['RJ', 'BJ', 'VJ', 'CC'];
    var idSplitter = 1000000000000;
    var idDigit = Math.floor(num % idSplitter);
    var idType = Math.floor(num / idSplitter);
    var prefix = idCodeList[idType] || 'RJ';
    var str;
    if (idDigit >= 1000000) { str = ('0' + idDigit).slice(-8); }
    else { str = ('000000' + idDigit).slice(-6); }
    return prefix + str;
  }
  function esc(s) {
    if (s == null || s === '') return '';
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }
  function safeExternalUrl(u) {
    var s = String(u || '').trim();
    return /^https?:\/\//i.test(s) ? s : '#';
  }
  function fmt(s) { if (!s || isNaN(s)) return ''; var m = Math.floor(s / 60); return m + ':' + String(Math.floor(s % 60)).padStart(2, '0'); }
  function formatHours(s) { if (!s || s <= 0) return ''; var h = s / 3600; return h >= 10 ? Math.round(h) + 'h' : h.toFixed(1) + 'h'; }

  self.syncPreferencesFromStorage = function() {
    initTheme();
    renderThemeSwitchers();
    var savedC = parseInt(localStorage.getItem('kikoeru-cols'));
    if (!isNaN(savedC) && savedC >= 1 && savedC <= 8 && savedC !== currentCols) {
      currentCols = savedC;
    }
    var savedT = parseInt(localStorage.getItem('kikoeru-tags'));
    if (!isNaN(savedT) && savedT >= 0 && savedT !== currentTagLimit) {
      currentTagLimit = savedT;
    }
    var nextZh = localStorage.getItem(FULL_ZH_KEY) === '1';
    if (nextZh !== fullChinese) {
      fullChinese = nextZh;
      if (fullChinese) startFullChinese();
      else stopFullChinese();
    }
    var nextSpeed = localStorage.getItem(NET_SPEED_KEY) === '1';
    if (nextSpeed !== netSpeedEnabled) {
      netSpeedEnabled = nextSpeed;
      if (netSpeedEnabled) netInstallSpeedObservers();
    }
    renderFullZhToggle();
    renderNetSpeedToggle();
    renderMediaArtworkToggle();
  };

  initTheme(); updateSideMenu(); renderThemeSwitchers(); renderFullZhToggle(); renderNetSpeedToggle(); renderMediaArtworkToggle();
  if (fullChinese) startFullChinese();
  document.addEventListener('scroll', scheduleZhVisibleScan, true);
  window.addEventListener('resize', scheduleZhVisibleScan);
  function flushZhBeforeExit() {
    if (fullChinese && zhPrefetchQueue.size) flushZhPrefetch();
  }
  window.addEventListener('pagehide', flushZhBeforeExit);
  document.addEventListener('visibilitychange', function() {
    if (document.visibilityState === 'hidden') flushZhBeforeExit();
  });
  window.addEventListener('storage', function(e) {
    if (e.key !== 'kikoeru-cols' || e.newValue == null) return;
    var n = parseInt(e.newValue);
    if (isNaN(n)) return;
    currentCols = n;
    applyBooksColumns();
  });
  window.addEventListener('popstate', function(e) {
    if (fullChinese) flushZhPrefetch();
    forceWorkRoot = !!(e.state && e.state.workRoot);
    // Keep the previous page's scroll proximity when moving between paths of the
    // same work, so returning to a parent folder does not jump behind the cover
    // and hide the path browser. Do not carry home-feed scroll into a work page.
    var fromWork = /^\/work\/\d+/.test(currentViewPath || '');
    var toWork = /^\/work\/\d+/.test(location.pathname);
    render(location.pathname + location.search, { restore: true, preserveScroll: fromWork && toWork });
  });
  var titleResizeTimer = 0;
  var lastMasonryViewportW = window.innerWidth || 0;
  window.addEventListener('resize', function() {
    clearTimeout(titleResizeTimer);
    titleResizeTimer = setTimeout(function() {
      refreshTitleScrollers();
      var curW = window.innerWidth || 0;
      if (curW > 0 && Math.abs(curW - lastMasonryViewportW) > 4) {
        lastMasonryViewportW = curW;
        applyRecordingsColumns(true);
        applyCollectionColumns(true);
      }
    }, 150);
  });
  // Reset ALL gesture state when page is hidden (system gesture swipes up from bottom, etc.)
  document.addEventListener('visibilitychange', function() {
    var miniEl = document.getElementById('miniPlayer');
    var fp = document.getElementById('fullPlayer');
    if (document.hidden) {
      var fullWasOpen = !!(fp && !fp.classList.contains('hidden'));
      var dismissWasActive = dismissActive;
      var expandWasActive = miniExpandGesture;
      // Unconditionally clean up — pointerup may have already fired, leaving half-done transitions
      miniSeekActive = false;
      miniExpandGesture = false;
      miniExpandDy = 0;
      miniDragged = false;
      miniGestureEverActive = false;
      dismissActive = false;
      dismissMoved = false;
      seekDragging = false;
      if (cancelBottomDockScrubFn) cancelBottomDockScrubFn();
      unbindWindowDismissMouse();
      cancelAnimationFrame(seekDragRaf);
      if (dismissRaf) { cancelAnimationFrame(dismissRaf); dismissRaf = 0; }
      if (typeof miniExpandRaf !== 'undefined' && miniExpandRaf) { cancelAnimationFrame(miniExpandRaf); miniExpandRaf = 0; }
      document.removeEventListener('pointermove', onMiniSeekMove);
      document.removeEventListener('pointerup', onMiniSeekUp);
      document.removeEventListener('pointercancel', onMiniSeekUp);
      document.removeEventListener('touchcancel', onMiniSeekUp);
      if (miniEl) miniEl.classList.remove('dragging');
      var seekElHidden = document.getElementById('playerSeek');
      if (seekElHidden) seekElHidden.classList.remove('dragging');
      if (expandWasActive) {
        fullWasOpen = false;
        cleanupAppleSheetClosed();
      } else if (dismissWasActive || playerTransitionActive) {
        resetDismissElements();
        if (fullWasOpen) cleanupAppleSheetOpen();
        else cleanupAppleSheetClosed();
      }
      if (fp) {
        fp.style.transition = 'none';
        fp.style.transform = '';
        fp.style.opacity = '';
        fp.style.pointerEvents = '';
        fp.style.removeProperty('--player-bg-solid-opacity');
        if (fullWasOpen) fp.classList.remove('hidden');
        else fp.classList.add('hidden');
      }
      if (miniEl) {
        miniEl.style.transition = 'none';
        miniEl.style.opacity = '1';
        miniEl.style.transform = '';
        miniEl.style.zIndex = '';
        if (miniEl._origBg !== undefined) miniEl.style.background = miniEl._origBg;
        if ((Player.currentTrack || recordingUiActive()) && !fullWasOpen) miniEl.classList.remove('hidden');
      }
    var mCv = document.getElementById('miniCover');
    if (mCv) { mCv.style.transition = 'none'; mCv.style.transform = ''; mCv.style.width = ''; mCv.style.height = ''; mCv.style.backgroundSize = ''; mCv.style.overflow = ''; mCv.style.borderRadius = ''; mCv.style.opacity = '1'; }
    var mTtl = document.getElementById('miniTitle');
    if (mTtl) { mTtl.style.transition = 'none'; mTtl.style.transform = ''; mTtl.style.opacity = '1'; }
    var mText = document.getElementById('miniText');
    if (mText) {
      mText.style.overflow = '';
      if (mText._origPos !== undefined) mText.style.position = mText._origPos;
      if (mText._origLeft !== undefined) mText.style.left = mText._origLeft;
      if (mText._origTop !== undefined) mText.style.top = mText._origTop;
      if (mText._origWidth !== undefined) mText.style.width = mText._origWidth;
    }
    var fpCover = document.getElementById('playerCover');
    if (fpCover) { fpCover.style.transition = 'none'; fpCover.style.opacity = '1'; if (fpCover._gestureOpacity !== undefined) { fpCover.style.opacity = fpCover._gestureOpacity; } }
    var fpTitle = document.getElementById('playerTrackTitle');
    if (fpTitle) { fpTitle.style.transition = 'none'; fpTitle.style.opacity = '1'; fpTitle.style.transform = ''; if (fpTitle._gestureOpacity !== undefined) { fpTitle.style.opacity = fpTitle._gestureOpacity; } }
      return;
    }
    // Visible again: show exactly one player surface and sync the UI with the audio element.
    if (typeof self.checkTranslateStatus === 'function') {
      setTimeout(function() { self.checkTranslateStatus(); }, 250);
    }
    if (!Player.currentTrack && !recordingUiActive()) {
      if (fp) fp.classList.add('hidden');
      if (miniEl) miniEl.classList.add('hidden');
      return;
    }
    var fullOpen = !!(fp && !fp.classList.contains('hidden'));
    if (fp) {
      fp.style.transition = '';
      fp.style.transform = '';
      fp.style.opacity = '';
      fp.style.pointerEvents = '';
    }
    if (miniEl) {
      miniEl.style.transition = '';
      miniEl.style.opacity = '';
      miniEl.style.transform = '';
      miniEl.style.zIndex = '';
    }
    var fpCoverV = document.getElementById('playerCover');
    if (fpCoverV) fpCoverV.style.transition = '';
    var fpTitleV = document.getElementById('playerTrackTitle');
    if (fpTitleV) fpTitleV.style.transition = '';
    var mCvV = document.getElementById('miniCover');
    if (mCvV) mCvV.style.transition = '';
    var mTtlV = document.getElementById('miniTitle');
    if (mTtlV) mTtlV.style.transition = '';
    if (recordingUiActive()) {
      if (fullOpen) {
        if (miniEl) miniEl.classList.add('hidden');
        if (fp) fp.classList.remove('hidden');
      } else {
        if (fp) fp.classList.add('hidden');
        if (miniEl) miniEl.classList.remove('hidden');
      }
      recordingMiniUpdateUi(false);
      return;
    }
    if (fullOpen) {
      if (miniEl) miniEl.classList.add('hidden');
      if (fp) fp.classList.remove('hidden');
    } else {
      if (fp) fp.classList.add('hidden');
      if (miniEl) miniEl.classList.remove('hidden');
    }
    self.onPlayStateChange(Player.isPlaying);
    var trackDur = Player.currentTrack.duration || 0;
    self.updateProgress(trackDur ? (Player.currentTime / trackDur) * 100 : 0, Player.currentTime, trackDur);
  });
  // ===== True Liquid Glass: Snell's-law SDF refraction + chromatic dispersion + Fresnel specular rim =====
  var GLASS_SVG_NS = 'http://www.w3.org/2000/svg';
  var GLASS_XLINK_NS = 'http://www.w3.org/1999/xlink';
  var glassLensSeq = 0;
  var glassLensRecords = new Map();
  var glassLensAssetCache = new Map();
  var glassLensRefreshRaf = 0;
  var glassLensResizeObserver = null;
  var glassLensMutationObserver = null;
  var glassLensInitialized = false;
  var glassPointerInitialized = false;

  function glassLensRadiusPx(el, w, h) {
    var cs = getComputedStyle(el);
    var raw = cs.borderTopLeftRadius || cs.borderRadius || '0';
    var n = parseFloat(raw) || 0;
    if (/%\s*$/.test(raw)) n = Math.min(w, h) * n / 100;
    return Math.max(0, Math.min(n, w / 2, h / 2));
  }

  function glassLensVariant(el, w, h, radius) {
    var explicit = el.getAttribute('data-glass-variant');
    if (explicit) return explicit;
    if (Math.min(w, h) <= 68 && radius >= Math.min(w, h) * 0.4) return 'pill';
    if (w > h * 3 && h <= 80) return 'bar';
    return 'sheet';
  }

  // Generate pixel-exact Canvas PNG displacement map (Snell's law on rounded-rect SDF)
  // and Fresnel specular rim map in a single pass. Cached by quantized geometry key.
  function buildGlassOpticalMaps(w, h, radius, variant) {
    var qw = Math.max(16, Math.round(w / 2) * 2);
    var qh = Math.max(16, Math.round(h / 2) * 2);
    var qr = Math.round(radius);
    var cacheKey = qw + 'x' + qh + '|' + qr + '|' + variant;
    var cached = glassLensAssetCache.get(cacheKey);
    if (cached) return cached;

    var minSide = Math.min(qw, qh);
    var isSmallLens = variant === 'pill' && Math.max(qw, qh) <= 72;
    var bezelWidth = variant === 'pill'
      ? Math.max(6, Math.min(minSide * 0.30, 14))
      : variant === 'bar'
        ? Math.max(8, Math.min(minSide * 0.28, 13))
        : Math.max(10, Math.min(minSide * 0.16, 16));
    var ior = 1.48;
    var glassThickness = variant === 'pill' ? 12 : (variant === 'bar' ? 10 : 8);
    var slopeGain = variant === 'pill' ? 1.15 : (variant === 'bar' ? 1.05 : 0.90);
    var dispersionRatio = variant === 'pill' ? 0.045 : (variant === 'bar' ? 0.035 : 0.025);
    var preBlur = variant === 'pill' ? 5.5 : (variant === 'bar' ? 8.5 : (variant === 'card' ? 8.0 : 11.0));

    // Precompute 1D C2-continuous Snell refraction LUT across bezel u in [0, 1] (0 = rim, 1 = flat interior)
    var LUT_N = 128;
    var dispLut = new Float32Array(LUT_N + 1);
    var maxDisp = 0.001;
    for (var k = 0; k <= LUT_N; k++) {
      var u = k / LUT_N;
      // C2-continuous quintic smootherstep ensures zero curvature seam where bezel meets flat interior
      var s = 1 - u;
      var t = s * s * s * (s * (s * 6 - 15) + 10);
      var t3 = t * t * t;
      var t4 = t3 * t;
      var slope = t3 / Math.pow(1 - t4 + 0.09, 0.75);
      var theta1 = Math.atan(slope * slopeGain);
      var sinT2 = Math.sin(theta1) / ior;
      var theta2 = Math.asin(Math.max(-0.999, Math.min(0.999, sinT2)));
      var mag = glassThickness * Math.tan(theta1 - theta2);
      dispLut[k] = mag;
      if (mag > maxDisp) maxDisp = mag;
    }

    // Gentle convex dome magnification only for small circular droplets
    var domeGain = isSmallLens ? maxDisp * 0.08 : 0;
    var normMax = maxDisp + domeGain;

    // Downsample offscreen canvas smoothly (GPU bilinear filters via feImage)
    var maxDim = 220;
    var ratio = Math.min(1, maxDim / Math.max(qw, qh));
    var mw = Math.max(20, Math.round(qw * ratio));
    var mh = Math.max(20, Math.round(qh * ratio));

    var dispCanvas = document.createElement('canvas');
    dispCanvas.width = mw;
    dispCanvas.height = mh;
    var dCtx = dispCanvas.getContext('2d');
    var dImg = dCtx.createImageData(mw, mh);
    var dData = dImg.data;

    var specCanvas = document.createElement('canvas');
    specCanvas.width = mw;
    specCanvas.height = mh;
    var sCtx = specCanvas.getContext('2d');
    var sImg = sCtx.createImageData(mw, mh);
    var sData = sImg.data;

    var hw = qw * 0.5;
    var hh = qh * 0.5;
    var rClamped = Math.max(0, Math.min(qr, hw, hh));
    var bx = Math.max(0, hw - rClamped);
    var by = Math.max(0, hh - rClamped);
    var stepX = qw / mw;
    var stepY = qh / mh;

    // Key studio light (top-left) and caustic bounce light (bottom-right)
    var l1x = -0.60, l1y = -0.80;
    var l2x = 0.64, l2y = 0.77;
    var invMax = 127 / normMax;
    var maxRadius = Math.hypot(hw, hh) || 1;
    var idx = 0;

    var isCapsule = rClamped >= Math.min(hw, hh) * 0.85;
    for (var iy = 0; iy < mh; iy++) {
      var py = (iy + 0.5) * stepY - hh;
      var ay = py < 0 ? -py : py;
      var sy = py < 0 ? -1 : 1;
      var qy = ay - by;

      for (var ix = 0; ix < mw; ix++) {
        var px = (ix + 0.5) * stepX - hw;
        var ax = px < 0 ? -px : px;
        var sx = px < 0 ? -1 : 1;
        var qx = ax - bx;

        // Capsules/pills use exact capsule SDF; rectangular panels/sheets use G2 superellipse (p = 3.2)
        var sdf, nx, ny;
        if (qx > 0 && qy > 0) {
          if (isCapsule) {
            var clen = Math.hypot(qx, qy) || 1e-6;
            sdf = clen - rClamped;
            nx = (qx / clen) * sx;
            ny = (qy / clen) * sy;
          } else {
            var pExp = 3.2;
            var qxp = Math.pow(qx, pExp);
            var qyp = Math.pow(qy, pExp);
            var lp = Math.pow(qxp + qyp, 1 / pExp) || 1e-6;
            sdf = lp - rClamped;
            var gx = Math.pow(qx, pExp - 1);
            var gy = Math.pow(qy, pExp - 1);
            var glen = Math.hypot(gx, gy) || 1e-6;
            nx = (gx / glen) * sx;
            ny = (gy / glen) * sy;
          }
        } else if (qx > qy) {
          sdf = qx - rClamped;
          nx = sx;
          ny = 0;
        } else {
          sdf = qy - rClamped;
          nx = 0;
          ny = sy;
        }

        var dIn = -sdf;
        var dx = 0, dy = 0;
        var specAlpha = 0, specBlue = 255;

        if (dIn >= 0) {
          if (dIn < bezelWidth) {
            var uPos = (dIn / bezelWidth) * LUT_N;
            var u0 = uPos | 0;
            var u1 = u0 < LUT_N ? u0 + 1 : LUT_N;
            var frac = uPos - u0;
            var magVal = dispLut[u0] + (dispLut[u1] - dispLut[u0]) * frac;
            // Inward normal (-nx, -ny) bends rim rays inward -> zero edge bleed + true convex bezel magnification
            dx = -nx * magVal;
            dy = -ny * magVal;

            // Physical Fresnel + dual directional specular rim (100% neutral white, zero blue cast)
            var rimT = 1 - dIn / bezelWidth;
            var rimFalloff = rimT * rimT * rimT;
            var d1 = nx * l1x + ny * l1y;
            var d2 = nx * l2x + ny * l2y;
            var keyLight = d1 > 0 ? Math.pow(d1, 2.2) * 0.85 : 0;
            var bounceLight = d2 > 0 ? Math.pow(d2, 2.8) * 0.38 : 0;
            var fresnel = 0.08 + keyLight + bounceLight;
            specAlpha = Math.min(255, Math.round(rimFalloff * fresnel * 78));
          }
          if (domeGain > 0) {
            var rDist = Math.hypot(px, py) / maxRadius;
            var domePush = domeGain * rDist;
            var rLen = Math.hypot(px, py) || 1;
            dx += -(px / rLen) * domePush;
            dy += -(py / rLen) * domePush;
          }
        }

        var rByte = Math.round(128 + dx * invMax);
        var gByte = Math.round(128 + dy * invMax);
        dData[idx] = rByte < 0 ? 0 : (rByte > 255 ? 255 : rByte);
        dData[idx + 1] = gByte < 0 ? 0 : (gByte > 255 ? 255 : gByte);
        dData[idx + 2] = 128;
        dData[idx + 3] = 255;

        sData[idx] = 255;
        sData[idx + 1] = 255;
        sData[idx + 2] = 255;
        sData[idx + 3] = specAlpha;
        idx += 4;
      }
    }

    dCtx.putImageData(dImg, 0, 0);
    sCtx.putImageData(sImg, 0, 0);

    var asset = {
      dispUrl: dispCanvas.toDataURL('image/png'),
      specUrl: specCanvas.toDataURL('image/png'),
      scale: Math.max(5, Math.round(normMax * 0.85 * 10) / 10),
      dispersionRatio: dispersionRatio,
      preBlur: preBlur
    };
    if (glassLensAssetCache.size > 48) {
      glassLensAssetCache.delete(glassLensAssetCache.keys().next().value);
    }
    glassLensAssetCache.set(cacheKey, asset);
    return asset;
  }

  function makeSvgEl(tag, attrs) {
    var node = document.createElementNS(GLASS_SVG_NS, tag);
    for (var k in attrs) node.setAttribute(k, attrs[k]);
    return node;
  }

  function ensureGlassLensRecord(el) {
    var rec = glassLensRecords.get(el);
    if (rec) return rec;
    var defs = document.getElementById('liquidGlassFilterDefs');
    if (!defs) return null;
    var id = 'glassLens' + (++glassLensSeq);
    var filter = makeSvgEl('filter', {
      id: id,
      x: '0%',
      y: '0%',
      width: '100%',
      height: '100%',
      filterUnits: 'objectBoundingBox',
      primitiveUnits: 'userSpaceOnUse',
      'color-interpolation-filters': 'sRGB'
    });
    var blur = makeSvgEl('feGaussianBlur', {
      in: 'SourceGraphic',
      stdDeviation: '2',
      result: 'src'
    });
    var feDisp = makeSvgEl('feImage', {
      x: '0',
      y: '0',
      preserveAspectRatio: 'none',
      result: 'dispMap'
    });
    // Clean achromatic Snell refraction (zero color cast, 3x faster GPU compositing)
    var disp = makeSvgEl('feDisplacementMap', {
      in: 'src',
      in2: 'dispMap',
      xChannelSelector: 'R',
      yChannelSelector: 'G',
      scale: '10',
      result: 'refracted'
    });
    var feSpec = makeSvgEl('feImage', {
      x: '0',
      y: '0',
      preserveAspectRatio: 'none',
      result: 'specMap'
    });
    var blendSpec = makeSvgEl('feBlend', {
      in: 'refracted',
      in2: 'specMap',
      mode: 'screen'
    });

    filter.appendChild(blur);
    filter.appendChild(feDisp);
    filter.appendChild(disp);
    filter.appendChild(feSpec);
    filter.appendChild(blendSpec);
    defs.appendChild(filter);

    rec = {
      filter: filter,
      blur: blur,
      feDisp: feDisp,
      feSpec: feSpec,
      disp: disp,
      key: ''
    };
    glassLensRecords.set(el, rec);
    if (glassLensResizeObserver) glassLensResizeObserver.observe(el);
    el.style.setProperty('--glass-refract', 'url("#' + id + '")');
    return rec;
  }

  function refreshLiquidGlassLenses() {
    glassLensRefreshRaf = 0;
    if (!document.documentElement.classList.contains('glass-refract-enabled')) return;
    var els = document.querySelectorAll('.liquid-glass');
    var alive = new Set();
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      var cs = window.getComputedStyle ? window.getComputedStyle(el) : null;
      if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) continue;
      var rect = el.getBoundingClientRect();
      var w = el.clientWidth || Math.round(rect.width);
      var h = el.clientHeight || Math.round(rect.height);
      if (w < 14 || h < 14) continue;
      alive.add(el);
      if ((bottomDockTransitioning || bottomDockScrubbing) && (el.id === 'bottomTabBar' || el.id === 'miniPlayer')) continue;
      var rec = ensureGlassLensRecord(el);
      if (!rec) continue;
      var radius = glassLensRadiusPx(el, w, h);
      var variant = glassLensVariant(el, w, h, radius);
      var key = w + 'x' + h + '|' + Math.round(radius) + '|' + variant;
      if (rec.key === key) continue;
      rec.key = key;

      var maps = buildGlassOpticalMaps(w, h, radius, variant);
      rec.blur.setAttribute('stdDeviation', String(maps.preBlur));
      rec.feDisp.setAttribute('href', maps.dispUrl);
      rec.feDisp.setAttributeNS(GLASS_XLINK_NS, 'xlink:href', maps.dispUrl);
      rec.feDisp.setAttribute('width', String(w));
      rec.feDisp.setAttribute('height', String(h));

      rec.feSpec.setAttribute('href', maps.specUrl);
      rec.feSpec.setAttributeNS(GLASS_XLINK_NS, 'xlink:href', maps.specUrl);
      rec.feSpec.setAttribute('width', String(w));
      rec.feSpec.setAttribute('height', String(h));

      rec.disp.setAttribute('scale', String(maps.scale));
    }
    glassLensRecords.forEach(function(rec, el) {
      if (alive.has(el)) return;
      try { rec.filter.remove(); } catch (e) {}
      try { el.style.removeProperty('--glass-refract'); } catch (e) {}
      if (glassLensResizeObserver) { try { glassLensResizeObserver.unobserve(el); } catch (e) {} }
      glassLensRecords.delete(el);
    });
  }

  function scheduleGlassLensRefresh() {
    if (!document.documentElement.classList.contains('glass-refract-enabled')) return;
    if (glassLensRefreshRaf) return;
    glassLensRefreshRaf = requestAnimationFrame(refreshLiquidGlassLenses);
  }

  // Interactive specular light tracking across all .liquid-glass surfaces (all browsers)
  function initLiquidGlassPointerSheen() {
    if (glassPointerInitialized) return;
    glassPointerInitialized = true;
    var raf = 0, lastX = 0, lastY = 0, activeTarget = null;
    document.addEventListener('pointermove', function(e) {
      if (e.pointerType === 'touch') return;
      var target = e.target && e.target.closest ? e.target.closest('.liquid-glass') : null;
      if (!target) return;
      activeTarget = target;
      lastX = e.clientX;
      lastY = e.clientY;
      if (raf) return;
      raf = requestAnimationFrame(function() {
        raf = 0;
        if (!activeTarget || !activeTarget.isConnected) return;
        var rect = activeTarget.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        var lx = Math.max(0, Math.min(rect.width, lastX - rect.left));
        var ly = Math.max(0, Math.min(rect.height, lastY - rect.top));
        activeTarget.style.setProperty('--glass-light-x', Math.round(lx) + 'px');
        activeTarget.style.setProperty('--glass-light-y', Math.round(ly) + 'px');
      });
    }, { passive: true });
  }

  function initLiquidGlassLenses() {
    initLiquidGlassPointerSheen();
    if (glassLensInitialized) return;
    if (!document.documentElement.classList.contains('glass-refract-enabled')) return;
    if (!window.ResizeObserver || !window.MutationObserver) return;
    glassLensInitialized = true;
    glassLensResizeObserver = new ResizeObserver(scheduleGlassLensRefresh);
    glassLensMutationObserver = new MutationObserver(function(mutations) {
      var relevant = false;
      for (var i = 0; i < mutations.length; i++) {
        var m = mutations[i];
        var t = m.target;
        if (t && t.closest && t.closest('.liquid-glass-defs')) return;
        if (t && t.nodeType === 1) {
          if (t.classList && t.classList.contains('liquid-glass')) { relevant = true; break; }
          if (t.closest && t.closest('.liquid-glass')) { relevant = true; break; }
        }
        if (m.type === 'childList') {
          for (var a = 0; a < m.addedNodes.length; a++) {
            var an = m.addedNodes[a];
            if (an && an.nodeType === 1 && ((an.classList && an.classList.contains('liquid-glass')) || (an.querySelector && an.querySelector('.liquid-glass')))) {
              relevant = true; break;
            }
          }
          if (relevant) break;
          for (var r = 0; r < m.removedNodes.length; r++) {
            var rn = m.removedNodes[r];
            if (rn && rn.nodeType === 1 && (glassLensRecords.has(rn) || (rn.querySelector && rn.querySelector('.liquid-glass')))) {
              relevant = true; break;
            }
          }
          if (relevant) break;
        }
      }
      if (relevant) scheduleGlassLensRefresh();
    });
    glassLensMutationObserver.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    window.addEventListener('resize', scheduleGlassLensRefresh, { passive: true });
    window.addEventListener('orientationchange', scheduleGlassLensRefresh, { passive: true });
    scheduleGlassLensRefresh();
  }

  var contentScrollWatch = document.getElementById('content');
  if (contentScrollWatch) {
    contentScrollWatch.addEventListener('wheel', function() {
      if (backToTopActive) cancelBackToTopAnim();
    }, { passive: true });
    contentScrollWatch.addEventListener('touchstart', function() {
      if (backToTopActive) cancelBackToTopAnim();
    }, { passive: true });
    contentScrollWatch.addEventListener('scroll', function() {
      var top = contentScrollWatch.scrollTop;
      var backFab = document.getElementById('backToTopFab');
      if (backToTopActive) {
        if (backFab) backFab.classList.add('hidden-fab');
        topbarScrollLast = top;
        return;
      }
      if (backFab) backFab.classList.toggle('hidden-fab', top <= 500);
      if (top <= 16) {
        topbarScrollLast = top;
        topbarScrollDir = 0;
        topbarScrollDistance = 0;
        setTopbarDockHidden(false);
        setBottomDockCompact(false);
        return;
      }
      if (topbarScrollRaf) return;
      topbarScrollRaf = requestAnimationFrame(function() {
        topbarScrollRaf = 0;
        var currentTop = contentScrollWatch.scrollTop;
        var delta = currentTop - topbarScrollLast;
        topbarScrollLast = currentTop;
        if (currentTop <= 16) {
          topbarScrollDir = 0;
          topbarScrollDistance = 0;
          setTopbarDockHidden(false);
          setBottomDockCompact(false);
          return;
        }
        if (Math.abs(delta) < 1) return;
        if ((delta > 0 && topbarScrollDir < 0) || (delta < 0 && topbarScrollDir > 0)) {
          topbarScrollDir = 0;
          topbarScrollDistance = 0;
        }
        topbarScrollDir = delta > 0 ? 1 : -1;
        topbarScrollDistance += Math.abs(delta);
        // Hiding/compacting reacts to a modest downward scroll; expanding again needs a deliberate upward pull
        // so a tiny bounce/reversal while momentum continues cannot bring the docks back prematurely.
        var dockThreshold = topbarScrollDir < 0 ? 44 : 14;
        if (topbarScrollDistance < dockThreshold) return;
        topbarScrollDistance = 0;
        var down = topbarScrollDir > 0;
        setTopbarDockHidden(down);
        if (down && currentTop > 36) setBottomDockCompact(true);
        else if (!down) setBottomDockCompact(false);
      });
    }, { passive: true });
  }
  initLiquidGlassLenses();
  netInstallSpeedObservers();
  self.navigate = navigate; self.render = render;
  return self;
})();
window.app = App;
(window.NetSwitch && window.NetSwitch.ready ? window.NetSwitch.ready : Promise.resolve(false)).then(function(redirecting) {
  if (redirecting) return;
  if (App.syncPreferencesFromStorage) App.syncPreferencesFromStorage();
  App.render(location.pathname + location.search, { restore: false }).then(function() {
    var msg = window.NetSwitch && window.NetSwitch.consumePendingToast ? window.NetSwitch.consumePendingToast() : '';
    if (msg) setTimeout(function() { if (window.app && window.app.toast) window.app.toast(msg); }, 180);
    if (location.pathname === '/login' || location.pathname === '/register') return;
    if (typeof Player.restoreSession === 'function') Player.restoreSession();
    if (typeof App.checkTranslateStatus === 'function') {
      setTimeout(function() { App.checkTranslateStatus(); }, 400);
    }
  }, function() {});
});
