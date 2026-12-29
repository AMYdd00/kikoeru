'use strict';

// Standalone bookshelf & recordings API process (127.0.0.1:28902).
// Owns the single write connection to books.sqlite3 and recordings-meta-cache.json.

const fs = require('fs');
const path = require('path');
const http = require('http');
const { verifyProxySecret, sendJson } = require('./http-common');

// Mark process role before loading telegram-tags so it opens telegram-books.sqlite3 read-only.
process.env.KIKOERU_HELPER_ROLE = 'books-service';

const { handle: handleBooks } = require('./books');
const telegramTags = require('./telegram-tags');
const recordings = require('./recordings');

const BASE = __dirname;
let port = 28902;
let proxySecret = '';
try {
  const cfg = JSON.parse(fs.readFileSync(path.join(BASE, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
  if (Number(cfg.booksServicePort)) port = Number(cfg.booksServicePort);
  if (cfg.helperProxySecret) proxySecret = String(cfg.helperProxySecret);
} catch (e) {
  console.error('[books-service] failed to read config.json:', e.message);
}
const bindHost = process.env.KIKOERU_BIND_HOST || '127.0.0.1';

const server = http.createServer(async function(req, res) {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch (e) {
    return sendJson(req, res, 400, { error: 'bad request' });
  }

  if (req.method === 'GET' && url.pathname === '/health') {
    return sendJson(req, res, 200, { ok: true, service: 'kikoeru-books-helper', port, pid: process.pid });
  }

  // Unified gateway-level secret guard before delegating to sub-handlers
  if (!verifyProxySecret(req, proxySecret)) {
    return sendJson(req, res, 401, { error: '未授权的辅助服务请求', code: 'PROXY_UNAUTHORIZED' });
  }

  try {
    if (url.pathname === '/api/books' || url.pathname.startsWith('/api/books/')) {
      return await handleBooks(req, res, url);
    }
    if (url.pathname === '/api/telegram-tags' || url.pathname.startsWith('/api/telegram-tags/')) {
      return await telegramTags.handle(req, res, url);
    }
    if (url.pathname === '/api/recordings' || url.pathname.startsWith('/api/recordings/')) {
      return await recordings.handle(req, res, url);
    }
    return sendJson(req, res, 404, { error: 'Not found' });
  } catch (err) {
    console.error('[books-service] unhandled error:', err && err.message ? err.message : err);
    return sendJson(req, res, err.status || 500, { error: String((err && err.message) || err) });
  }
});

server.listen(port, bindHost, function() {
  console.log(new Date().toJSON(), `books service listening on http://${bindHost}:${port}`);
});
