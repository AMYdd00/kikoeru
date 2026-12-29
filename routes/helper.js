// Same-origin proxy to the local translate-helper services.
// Kikoeru's JWT is verified by api.js before this router; the signed-in
// username and group are passed to the helper so each account is isolated.
const express = require('express');
const http = require('http');

const router = express.Router();

function proxyToHelper(helperBasePath, helperPort, opts) {
  helperPort = Number(helperPort) || 28900;
  const allowAnon = !!(opts && opts.allowAnon);
  const exactPath = !!(opts && opts.exactPath);
  return function(req, res) {
    if (!allowAnon && (!req.user || !req.user.name)) {
      return res.status(401).json({ error: '需要登录' });
    }
    const secret = String(process.env.HELPER_PROXY_SECRET || '');
    if (!secret) return res.status(503).json({ error: '辅助代理尚未配置' });

    let suffix = req.url || '/';
    if (exactPath) {
      const qIdx = suffix.indexOf('?');
      suffix = qIdx >= 0 ? suffix.slice(qIdx) : '';
    } else {
      if (suffix === '/') suffix = '';
      else if (suffix.startsWith('/?')) suffix = '?' + suffix.slice(2);
      if (suffix.length > 1 && suffix.endsWith('/')) suffix = suffix.slice(0, -1);
    }
    const target = new URL('http://host.docker.internal:' + helperPort + helperBasePath + suffix);
    target.searchParams.delete('token');

    const headers = Object.assign({}, req.headers);
    delete headers.authorization;
    delete headers.host;
    delete headers['content-length'];
    headers.host = 'host.docker.internal:' + helperPort;
    headers['x-kikoeru-user'] = req.user && req.user.name ? encodeURIComponent(String(req.user.name)) : '';
    headers['x-kikoeru-group'] = req.user && req.user.group ? encodeURIComponent(String(req.user.group || '')) : '';
    headers['x-kikoeru-proxy-secret'] = secret;

    let payload = null;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      payload = JSON.stringify(req.body == null ? {} : req.body);
      headers['content-type'] = 'application/json';
      headers['content-length'] = Buffer.byteLength(payload);
    }

    const upstream = http.request(target, { method: req.method, headers: headers }, function(upRes) {
      res.writeHead(upRes.statusCode || 502, upRes.headers);
      upRes.pipe(res);
    });
    upstream.on('error', function(err) {
      console.error(new Date().toJSON(), 'helper proxy error:', err.message);
      if (!res.headersSent) res.status(502).json({ error: '辅助服务暂时不可用' });
      else res.destroy();
    });
    res.on('close', function() {
      if (!res.writableFinished && !upstream.destroyed) upstream.destroy();
    });
    if (payload) upstream.write(payload);
    upstream.end();
  };
}

router.use('/helper-books', proxyToHelper('/api/books', process.env.HELPER_BOOKS_PORT || 28902));
router.use('/helper-telegram-tags', proxyToHelper('/api/telegram-tags', process.env.HELPER_BOOKS_PORT || 28902));
router.use('/helper-telegram', proxyToHelper('/api/telegram', 28900));
router.use('/helper-recordings', proxyToHelper('/api/recordings', process.env.HELPER_BOOKS_PORT || 28902));
router.use('/helper/api/zh', proxyToHelper('/api/zh', process.env.HELPER_ZH_PORT || 28904));
router.get('/helper/api/net-wan', proxyToHelper('/api/net-wan', 28900, { allowAnon: true, exactPath: true }));
router.post('/helper/api/net-check', proxyToHelper('/api/net-check', 28900, { allowAnon: true, exactPath: true }));
router.post('/helper/api/net-handoff', proxyToHelper('/api/net-handoff', 28900, { allowAnon: true, exactPath: true }));
router.post('/helper/api/net-redeem', proxyToHelper('/api/net-redeem', 28900, { allowAnon: true, exactPath: true }));
router.use('/helper', proxyToHelper('', 28900));

module.exports = router;
