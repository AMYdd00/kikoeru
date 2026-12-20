'use strict';

// Standalone bookshelf API process. It can be restarted independently of the
// Telegram/translation helper (which may be busy with a long media scan).
const fs = require('fs');
const path = require('path');
const http = require('http');
const { handle } = require('./books');
const telegramTags = require('./telegram-tags');
const recordings = require('./recordings');

const BASE = __dirname;
let port = 28902;
try {
  const cfg = JSON.parse(fs.readFileSync(path.join(BASE, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
  if (Number(cfg.booksServicePort)) port = Number(cfg.booksServicePort);
} catch (e) {}

const server = http.createServer(function(req, res) {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch (e) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'bad request' }));
    return;
  }
  if (req.method === 'GET' && url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, service: 'kikoeru-books-helper', port: port }));
    return;
  }
  if (url.pathname === '/api/books' || url.pathname.startsWith('/api/books/')) {
    handle(req, res, url).catch(function(err) {
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
      if (!res.headersSent) res.end(JSON.stringify({ error: String(err.message || err) }));
    });
    return;
  }
  if (url.pathname === '/api/telegram-tags' || url.pathname.startsWith('/api/telegram-tags/')) {
    telegramTags.handle(req, res, url).catch(function(err) {
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
      if (!res.headersSent) res.end(JSON.stringify({ error: String(err.message || err) }));
    });
    return;
  }
  if (url.pathname === '/api/recordings' || url.pathname.startsWith('/api/recordings/')) {
    recordings.handle(req, res, url).catch(function(err) {
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
      if (!res.headersSent) res.end(JSON.stringify({ error: String(err.message || err) }));
    });
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found' }));
});

server.listen(port, '0.0.0.0', function() {
  console.log(new Date().toJSON(), 'books service listening on', port);
});
