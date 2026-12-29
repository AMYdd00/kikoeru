#!/usr/bin/env node

require('dotenv').config();
const path = require('path');
const express = require('express');

const compression = require('compression');
const bodyParser = require('body-parser');
const history = require('connect-history-api-fallback');
const http = require('http');
const https = require('https');
const fs = require('fs');

if (process.env.NODE_ENV === 'test' || process.env.CRASH_ON_UNHANDLED) {
  process.on('unhandledRejection', (reason, promise) => {
    console.error(new Date().toJSON(), 'Kikoeru log: Unhandled rejection at ', promise, `reason: ${reason}`);
    console.error('Crashing the process because of NODE_ENV or CRASH_ON_UNHANDLED settings');
    process.exit(1);
  });
}

const { initApp } = require('./database/init');
const initSocket = require('./socket');
const { config } = require('./config');
const api = require('./api');
const { startWatcher } = require('./filesystem/fileWatcher');
const app = express();

initApp().catch(err => {
  console.error(err);
  console.error(err.stack);
});

if (config.behindProxy) {
  app.set('trust proxy', 'loopback');
}

if (config.enableGzip) {
  app.use(compression());
}

// Full CORS & cache headers for cross-origin in-place multi-line switching (asmr.one-style)
app.use((req, res, next) => {
  const cleanPath = String(req.path || '');
  if (cleanPath.startsWith('/api/') || cleanPath === '/api' || cleanPath === '/app-version.json' || cleanPath === '/updating.json') {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Methods', 'GET, HEAD, POST, PUT, DELETE, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization, Range, If-None-Match, If-Modified-Since');
    res.set('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges, Content-Type, ETag');
    res.set('Access-Control-Max-Age', '86400');
    if (cleanPath === '/app-version.json' || cleanPath === '/updating.json' || cleanPath.startsWith('/api/helper/api/net-')) {
      res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    }
    if (req.method === 'OPTIONS') {
      return res.status(204).end();
    }
  }
  next();
});

app.use(bodyParser.urlencoded({ extended: true }));
app.use(bodyParser.json({ limit: '5mb' }));

if (process.env.NODE_ENV === 'development') {
  // eslint-disable-next-line node/no-unpublished-require
  app.use('/media/stream/VoiceWork', express.static('VoiceWork'), require('serve-index')('VoiceWork', { icons: true }));
  // eslint-disable-next-line node/no-unpublished-require
  app.use('/media/download/VoiceWork', express.static('VoiceWork'), require('serve-index')('VoiceWork', { icons: true }));
}

app.use(history({
  rewrites: [
    {
      from: /^\/api\/.*$/,
      to: context => context.parsedUrl.path,
    },
    {
      from: /^\/(?:work|recordings|books|telegram)\/.*$/,
      to: '/index.html',
    },
  ],
}));

// Expose API routes
api(app);

// Serve WebApp static shell with offline-resilient browser cache headers so cached LAN tabs
// boot instantly even when LAN is unreachable outside, allowing net-switch.js to auto-switch to WAN.
const distDir = path.join(__dirname, './dist');
app.use(express.static(distDir, {
  setHeaders(res, filePath) {
    const rel = path.relative(distDir, filePath).replace(/\\/g, '/');
    if (rel === 'app-version.json' || rel === 'updating.json' || rel === 'sw.js') {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    } else if (rel === 'index.html') {
      // 'private' prevents Cloudflare CDN edge from caching HTML while allowing browser local disk cache
      res.setHeader('Cache-Control', 'private, max-age=604800, stale-while-revalidate=2592000, stale-if-error=2592000');
    } else {
      res.setHeader('Cache-Control', 'public, max-age=2592000, stale-while-revalidate=2592000, stale-if-error=2592000');
    }
  },
}));

// Error handler
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err.name === 'UnauthorizedError') {
    res.set('WWW-Authenticate', 'Bearer realm="Authorization Required"');
    res.status(401).send({ error: err.message });
  } else if (err.code === 'SQLITE_ERROR') {
    if (err.message.indexOf('no such table') !== -1) {
      res.status(500).send({ error: '数据库结构尚未建立，请先执行扫描.' });
    }
  } else {
    console.error(new Date().toJSON(), 'Kikoeru log:', err);
    if (process.env.NODE_ENV === 'production' || config.production) {
      res.status(500).send({ error: '服务器错误' });
    } else {
      res.status(500).send({ error: err.message || err });
    }
  }
});

const server = http.createServer(app);
let httpsServer = null;
let httpsSuccess = false;
if (config.httpsEnabled) {
  try {
    httpsServer = https.createServer({
      key: fs.readFileSync(config.httpsPrivateKey),
      cert: fs.readFileSync(config.httpsCert),
    }, app);
    httpsSuccess = true;
  } catch (err) {
    console.error('HTTPS服务器启动失败，请检查证书位置以及是否文件可读');
    console.error(err);
  }
}

initSocket(server);
if (config.httpsEnabled && httpsSuccess) {
  initSocket(httpsServer);
}

const listenPort = process.env.PORT || config.listenPort || 6789;
const localOnly = config.blockRemoteConnection;

if (localOnly) {
  server.listen(listenPort, 'localhost');
} else {
  server.listen(listenPort, config.enableIPV6 ? '::' : '0.0.0.0');
}
if (config.httpsEnabled && httpsSuccess) {
  localOnly ? httpsServer.listen(config.httpsPort, 'localhost') : httpsServer.listen(config.httpsPort);
}

server.on('listening', () => {
  console.log('Express server started on port %s at %s', server.address().port, server.address().address);
  if (config.enableFileWatcher) {
    startWatcher();
  } else {
    console.log('[FileWatcher] 文件监听功能已禁用，如需启用请在设置中开启 enableFileWatcher');
  }
});

if (config.httpsEnabled && httpsSuccess) {
  httpsServer.on('listening', () => {
    console.log('Express server started on port %s at %s', httpsServer.address().port, httpsServer.address().address);
  });
}
