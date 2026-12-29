'use strict';

// Dedicated HTTP endpoint for the UI's Chinese translation queue ("全面汉化").
// Isolated from server.js so zh-cache.sqlite3 has a single writer process and
// never duplicates Telegram/Books/Whisper state.

const fs = require('fs');
const path = require('path');
const http = require('http');
const zh = require('./zh');
const { verifyRequestContext, readJsonBody, sendJson } = require('./http-common');

const BASE = __dirname;
const config = JSON.parse(fs.readFileSync(path.join(BASE, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
const port = Number(process.env.KIKOERU_ZH_PORT || config.zhServicePort) || 28904;
const bindHost = process.env.KIKOERU_BIND_HOST || '127.0.0.1';
const proxySecret = String(config.helperProxySecret || '');

zh.initZhDb();

const server = http.createServer(async function(req, res) {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch (e) {
    return sendJson(req, res, 400, { error: 'bad request' });
  }

  if (req.method === 'GET' && url.pathname === '/health') {
    return sendJson(req, res, 200, { ok: true, service: 'kikoeru-zh-helper', port, pid: process.pid });
  }

  try {
    const ctx = verifyRequestContext(req, proxySecret, { unauthCode: 'ZH_UNAUTHORIZED' });

    if (req.method === 'GET' && url.pathname === '/api/zh/status') {
      return sendJson(req, res, 200, await zh.zhStatus(ctx.admin));
    }

    if (req.method === 'POST' && url.pathname === '/api/zh/prefetch') {
      const body = await readJsonBody(req, 1024 * 1024);
      const list = zh.sanitizeInputTexts(body && body.texts, 500);
      if (!list) return sendJson(req, res, 400, { error: 'texts 参数无效', code: 'BAD_TEXTS' });
      const texts = list.filter(Boolean);
      zh.enqueuePrefetch(texts);
      return sendJson(req, res, 202, { ok: true, queued: texts.length });
    }

    if (req.method === 'POST' && url.pathname === '/api/zh/translate') {
      const body = await readJsonBody(req, 1024 * 1024);
      const texts = zh.sanitizeInputTexts(body && body.texts, 120);
      if (!texts) return sendJson(req, res, 400, { error: 'texts 参数无效', code: 'BAD_TEXTS' });
      if (!texts.length) return sendJson(req, res, 200, { ok: true, translations: [], failed: [] });
      const translations = await zh.translateZhTexts(texts, 10);
      const failed = [];
      texts.forEach((src, i) => {
        if (src && zh.translationNeedsRetry(src, translations[i])) failed.push(i);
      });
      return sendJson(req, res, 200, { ok: true, translations, failed });
    }

    return sendJson(req, res, 404, { error: 'Not found' });
  } catch (err) {
    return sendJson(req, res, err.status || 500, {
      error: err.message || '服务器错误',
      code: err.code || 'ZH_ERROR',
    });
  }
});

server.listen(port, bindHost, function() {
  console.log(new Date().toJSON(), `zh translation service listening on http://${bindHost}:${port}`);
});
