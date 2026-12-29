// Kikoeru App Shell Service Worker (HTTPS / localhost)
// Caches the frontend shell & static assets so the app boots immediately even during
// network transitions and runs automatic endpoint probing/failover cleanly.
var CACHE_VERSION = 'kikoeru-shell-v260';
var SHELL_ASSETS = [
  '/',
  '/index.html',
  '/css/app.css?v=260',
  '/js/net-switch.js?v=260',
  '/js/status.js?v=260',
  '/js/socket.io.min.js?v=260',
  '/js/api.js?v=260',
  '/js/player.js?v=260',
  '/js/app.js?v=260',
  '/statics/fonts/material-symbols-rounded.woff2?v=260',
  '/statics/app-logo-128x128.png'
];

self.addEventListener('install', function(event) {
  event.waitUntil(
    caches.open(CACHE_VERSION).then(function(cache) {
      return cache.addAll(SHELL_ASSETS).catch(function() {});
    }).then(function() {
      return self.skipWaiting();
    })
  );
});

self.addEventListener('activate', function(event) {
  event.waitUntil(
    caches.keys().then(function(keys) {
      return Promise.all(keys.map(function(key) {
        if (key !== CACHE_VERSION && key.indexOf('kikoeru-shell-') === 0) {
          return caches.delete(key);
        }
        return Promise.resolve();
      }));
    }).then(function() {
      return self.clients.claim();
    })
  );
});

self.addEventListener('message', function(event) {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

function fetchWithTimeout(request, timeoutMs) {
  return new Promise(function(resolve, reject) {
    var timer = setTimeout(function() {
      reject(new Error('sw-timeout'));
    }, timeoutMs);
    fetch(request).then(function(res) {
      clearTimeout(timer);
      resolve(res);
    }, function(err) {
      clearTimeout(timer);
      reject(err);
    });
  });
}

self.addEventListener('fetch', function(event) {
  var req = event.request;
  if (!req || req.method !== 'GET') return;
  var url;
  try { url = new URL(req.url); } catch (e) { return; }
  if (url.origin !== self.location.origin) return;

  var p = url.pathname;
  // Never cache live API, streaming media, sockets, or live health/version probes
  if (p.indexOf('/api/') === 0 ||
      p.indexOf('/media/') === 0 ||
      p.indexOf('/socket.io/') === 0 ||
      p === '/app-version.json' ||
      p === '/updating.json' ||
      p === '/sw.js' ||
      req.headers.has('range')) {
    return;
  }

  // SPA navigation requests: fast network-first (1.8s) with instant cached app-shell fallback
  if (req.mode === 'navigate') {
    event.respondWith(
      fetchWithTimeout(req, 1800).then(function(res) {
        if (res && res.ok) {
          var copy = res.clone();
          caches.open(CACHE_VERSION).then(function(cache) {
            cache.put('/index.html', copy).catch(function() {});
          });
        }
        return res;
      }).catch(function() {
        return caches.open(CACHE_VERSION).then(function(cache) {
          return cache.match('/index.html').then(function(hit) {
            return hit || cache.match('/') || fetch(req);
          });
        });
      })
    );
    return;
  }

  // Versioned static JS/CSS/icons: cache-first with background refresh
  if (p.indexOf('/js/') === 0 || p.indexOf('/css/') === 0 || p.indexOf('/statics/') === 0) {
    event.respondWith(
      caches.open(CACHE_VERSION).then(function(cache) {
        return cache.match(req).then(function(cached) {
          var netFetch = fetch(req).then(function(res) {
            if (res && res.ok) cache.put(req, res.clone()).catch(function() {});
            return res;
          });
          return cached || netFetch;
        });
      })
    );
  }
});
