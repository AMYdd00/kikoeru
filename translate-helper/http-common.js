'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const dns = require('dns');
const net = require('net');
const { pipeline } = require('stream');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { DatabaseSync } = require('node:sqlite');

const gzipAsync = promisify(zlib.gzip);
const execFileAsync = promisify(execFile);

const BASE = __dirname;
const CRED_KEY_PATH = path.join(BASE, '.credentials.key');
let cachedCredKey = null;

function getCredentialKey() {
  if (cachedCredKey) return cachedCredKey;
  try {
    if (fs.existsSync(CRED_KEY_PATH)) {
      const raw = fs.readFileSync(CRED_KEY_PATH, 'utf8').trim();
      const buf = Buffer.from(raw, 'base64url');
      if (buf.length === 32) {
        cachedCredKey = buf;
        return cachedCredKey;
      }
    }
    const fresh = crypto.randomBytes(32);
    fs.writeFileSync(CRED_KEY_PATH, fresh.toString('base64url'), { encoding: 'utf8', mode: 0o600 });
    cachedCredKey = fresh;
    return cachedCredKey;
  } catch (e) {
    // Fallback deterministic derivation from helperProxySecret if disk is read-only
    let secret = 'kikoeru-local-cred-key';
    try {
      const cfg = JSON.parse(fs.readFileSync(path.join(BASE, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
      if (cfg && cfg.helperProxySecret) secret = String(cfg.helperProxySecret);
    } catch (_) {}
    cachedCredKey = crypto.createHash('sha256').update('cred-v1:' + secret).digest();
    return cachedCredKey;
  }
}

function encryptSecret(plain) {
  const s = String(plain == null ? '' : plain);
  if (!s) return '';
  if (s.startsWith('enc:v1:')) return s;
  const key = getCredentialKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(Buffer.from(s, 'utf8')), cipher.final()]);
  const tag = cipher.getAuthTag();
  return 'enc:v1:' + iv.toString('base64url') + '.' + tag.toString('base64url') + '.' + ct.toString('base64url');
}

function decryptSecret(stored) {
  const s = String(stored == null ? '' : stored);
  if (!s) return '';
  if (!s.startsWith('enc:v1:')) return s;
  const parts = s.slice(7).split('.');
  if (parts.length !== 3) return '';
  try {
    const key = getCredentialKey();
    const iv = Buffer.from(parts[0], 'base64url');
    const tag = Buffer.from(parts[1], 'base64url');
    const ct = Buffer.from(parts[2], 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  } catch (e) {
    return '';
  }
}

function httpError(status, code, message, extra) {
  const err = new Error(message);
  err.status = status || 400;
  err.code = code || 'HELPER_ERROR';
  if (extra !== undefined) err.extra = extra;
  return err;
}

function constantTimeSecretMatch(got, expected) {
  const expStr = String(expected || '');
  const gotStr = String(got || '');
  if (!expStr || !gotStr) return false;
  const ha = crypto.createHash('sha256').update(gotStr, 'utf8').digest();
  const hb = crypto.createHash('sha256').update(expStr, 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb);
}

function verifyProxySecret(req, expectedSecret) {
  return constantTimeSecretMatch(req && req.headers && req.headers['x-kikoeru-proxy-secret'], expectedSecret);
}

function verifyRequestContext(req, expectedSecret, opts) {
  opts = opts || {};
  if (!verifyProxySecret(req, expectedSecret)) {
    throw httpError(401, opts.unauthCode || 'UNAUTHORIZED', opts.unauthMessage || '未授权的辅助接口请求');
  }
  let owner = String((req.headers && req.headers['x-kikoeru-user']) || '');
  let group = String((req.headers && req.headers['x-kikoeru-group']) || '');
  try { owner = decodeURIComponent(owner); } catch (e) {}
  try { group = decodeURIComponent(group); } catch (e) {}
  owner = owner.trim();
  group = group.trim();
  if (!opts.allowAnon && !owner) {
    throw httpError(401, opts.noUserCode || 'NO_USER', '缺少用户身份');
  }
  const admin = group === 'administrator' || owner === 'admin';
  if (opts.requireAdmin && !admin) {
    throw httpError(403, 'FORBIDDEN', '需要管理员权限');
  }
  return { owner, group, admin };
}

function readJsonBody(req, maxBytes) {
  const limit = Number(maxBytes) > 0 ? Number(maxBytes) : 1024 * 1024;
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on('data', chunk => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      total += buf.length;
      if (total > limit) {
        fail(httpError(413, 'BODY_TOO_LARGE', '请求体过大'));
        try { req.destroy(); } catch (e) {}
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (!total) return resolve({});
      const raw = Buffer.concat(chunks, total).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(httpError(400, 'BAD_JSON', '无效的 JSON 请求体'));
      }
    });
    req.on('error', err => fail(httpError(400, 'READ_ERROR', (err && err.message) || '读取请求失败')));
  });
}

async function sendJson(req, res, status, payload) {
  if (res.headersSent) return;
  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  const acceptEnc = String((req && req.headers && req.headers['accept-encoding']) || '');
  const useGzip = raw.length >= 2048 && /\bgzip\b/i.test(acceptEnc);
  let out = raw;
  let gzipped = false;
  if (useGzip) {
    try {
      out = await gzipAsync(raw);
      gzipped = true;
    } catch (e) {
      out = raw;
    }
  }
  if (res.headersSent) return;
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': out.length,
    'Cache-Control': 'no-store',
    'Vary': 'Accept-Encoding',
  };
  if (gzipped) headers['Content-Encoding'] = 'gzip';
  res.writeHead(status, headers);
  res.end(req && req.method === 'HEAD' ? undefined : out);
}

function sendJsonSync(res, status, payload) {
  if (res.headersSent) return;
  const out = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': out.length,
    'Cache-Control': 'no-store',
  });
  res.end(out);
}

const IMAGE_MIMES = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml; charset=utf-8',
};

function isPathInsideRoot(realFile, realRoot) {
  const normFile = process.platform === 'win32' ? realFile.toLowerCase() : realFile;
  const normRoot = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
  const rel = path.relative(normRoot, normFile);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function safeSendFile(req, res, filePath, allowedRoots, opts) {
  opts = opts || {};
  if (!filePath) throw httpError(404, 'FILE_NOT_FOUND', '文件不存在');
  let lstat;
  try { lstat = fs.lstatSync(filePath); } catch (e) { throw httpError(404, 'FILE_NOT_FOUND', '文件不存在'); }
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw httpError(400, 'BAD_PATH', '非法文件路径');
  }
  let realFile;
  try { realFile = fs.realpathSync(filePath); } catch (e) { throw httpError(404, 'FILE_NOT_FOUND', '文件不存在'); }
  const roots = (Array.isArray(allowedRoots) ? allowedRoots : [allowedRoots]).filter(Boolean);
  if (roots.length) {
    let allowed = false;
    for (const root of roots) {
      try {
        if (!fs.existsSync(root)) continue;
        const realRoot = fs.realpathSync(root);
        if (isPathInsideRoot(realFile, realRoot)) { allowed = true; break; }
      } catch (e) {}
    }
    if (!allowed) throw httpError(400, 'BAD_PATH', '文件路径超出允许范围');
  }
  const ext = path.extname(realFile).toLowerCase();
  const contentType = opts.contentType || IMAGE_MIMES[ext] || 'application/octet-stream';
  const headers = {
    'Content-Type': contentType,
    'Content-Length': lstat.size,
    'Cache-Control': opts.cacheControl || 'private, max-age=604800',
  };
  res.writeHead(200, headers);
  if (req && req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = fs.createReadStream(realFile);
  pipeline(stream, res, err => {
    if (err && !res.headersSent) {
      try { sendJsonSync(res, 500, { error: '文件读取失败' }); } catch (_) {}
    }
  });
}

function pruneSymlinksInDir(dir) {
  let removed = 0;
  if (!dir || !fs.existsSync(dir)) return removed;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch (e) { continue; }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      let lst;
      try { lst = fs.lstatSync(full); } catch (e) { continue; }
      if (lst.isSymbolicLink()) {
        try { fs.unlinkSync(full); } catch (e) {
          try { fs.rmSync(full, { recursive: true, force: true }); } catch (_) {}
        }
        removed++;
      } else if (lst.isDirectory()) {
        stack.push(full);
      }
    }
  }
  return removed;
}

function isDisallowedIp(rawIp) {
  let ip = String(rawIp || '').trim().toLowerCase();
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1);
  if (ip.startsWith('::ffff:') && net.isIPv4(ip.slice(7))) ip = ip.slice(7);
  const ver = net.isIP(ip);
  if (!ver) return false;
  if (ver === 4) {
    const parts = ip.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale
    if (a >= 224) return true;
    return false;
  }
  if (ip === '::' || ip === '::1') return true;
  if (/^(fc|fd|fe[89ab])/i.test(ip)) return true;
  return false;
}

async function validateExternalUrl(rawUrl, opts) {
  opts = opts || {};
  let u;
  try { u = new URL(String(rawUrl || '').trim()); } catch (e) {
    throw httpError(400, 'BAD_URL', '无效的 URL');
  }
  const allowedProtocols = opts.allowHttp ? ['https:', 'http:'] : ['https:'];
  if (!allowedProtocols.includes(u.protocol)) {
    throw httpError(400, 'BAD_URL_PROTO', '不允许的 URL 协议: ' + u.protocol);
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw httpError(400, 'SSRF_BLOCKED', '禁止访问本地或内网主机地址');
  }
  if (net.isIP(host) && isDisallowedIp(host)) {
    throw httpError(400, 'SSRF_BLOCKED', '禁止访问内网或回环 IP');
  }
  if (Array.isArray(opts.allowedHosts) && opts.allowedHosts.length) {
    const ok = opts.allowedHosts.some(pattern => {
      if (pattern instanceof RegExp) return pattern.test(host);
      const p = String(pattern).toLowerCase();
      return host === p || (p.startsWith('.') && host.endsWith(p));
    });
    if (!ok) throw httpError(400, 'HOST_NOT_ALLOWED', '目标域名不在允许列表中: ' + host);
  }
  if (!opts.skipDnsCheck) {
    try {
      const addrs = await dns.promises.lookup(host, { all: true });
      for (const item of addrs) {
        if (item && item.address && isDisallowedIp(item.address)) {
          throw httpError(400, 'SSRF_BLOCKED', '目标域名解析到了内网地址');
        }
      }
    } catch (err) {
      if (err && err.code === 'SSRF_BLOCKED') throw err;
    }
  }
  return u.href;
}

function isLikelyValidImageBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return false;
  // JPEG: FF D8 FF
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return true;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return true;
  // GIF: GIF87a / GIF89a
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return true;
  // WebP: RIFF....WEBP
  if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return true;
  // BMP: BM
  if (buf[0] === 0x42 && buf[1] === 0x4D) return true;
  // AVIF / HEIF ISO BMFF: ....ftyp
  if (buf.slice(4, 8).toString('ascii') === 'ftyp') return true;
  return false;
}

function verifyImageMagicBytes(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(16);
    const bytesRead = fs.readSync(fd, buf, 0, 16, 0);
    return isLikelyValidImageBuffer(buf.slice(0, bytesRead));
  } catch (e) {
    return false;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
  }
}

async function safeCurlDownload(rawUrl, destFile, opts) {
  opts = opts || {};
  const safeUrl = await validateExternalUrl(rawUrl, {
    allowHttp: !!opts.allowHttp,
    allowedHosts: opts.allowedHosts,
    skipDnsCheck: !!opts.proxy,
  });
  const protoRule = opts.allowHttp ? '=https,http' : '=https';
  const tmpFile = destFile + '.tmp.' + process.pid + '.' + Date.now();
  const args = [
    '-sS',
    '--proto', protoRule,
    '--proto-redir', protoRule,
    '-L', '--max-redirs', '4',
    '--fail',
    '--connect-timeout', String(opts.connectTimeoutSec || 15),
    '--max-time', String(opts.timeoutSec || 60),
  ];
  if (opts.retries) {
    args.push('--retry', String(opts.retries), '--retry-delay', String(opts.retryDelaySec || 2));
  }
  if (opts.proxy) args.push('--proxy', String(opts.proxy));
  args.push('-H', 'User-Agent: ' + (opts.userAgent || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) KikoeruHelper/1.0'));
  if (Array.isArray(opts.headers)) {
    for (const h of opts.headers) args.push('-H', h);
  }
  args.push('-o', tmpFile, '--', safeUrl);
  try {
    await execFileAsync('curl.exe', args, { maxBuffer: 16 * 1024 * 1024, windowsHide: true });
    if (!fs.existsSync(tmpFile)) throw httpError(502, 'DOWNLOAD_EMPTY', '下载文件为空');
    const size = fs.statSync(tmpFile).size;
    if (size < (opts.minBytes || 32)) throw httpError(502, 'DOWNLOAD_TOO_SMALL', '下载文件不完整');
    if (opts.expectImage && !verifyImageMagicBytes(tmpFile)) {
      throw httpError(415, 'INVALID_IMAGE', '下载的文件不是有效的图片格式');
    }
    fs.mkdirSync(path.dirname(destFile), { recursive: true });
    fs.renameSync(tmpFile, destFile);
    return destFile;
  } catch (err) {
    try { if (fs.existsSync(tmpFile)) fs.rmSync(tmpFile, { force: true }); } catch (_) {}
    throw err;
  }
}

function openSqlite(dbPath, opts) {
  opts = opts || {};
  const readOnly = !!opts.readOnly;
  if (!readOnly) fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath, readOnly ? { open: true, readOnly: true } : { open: true });
  try { db.exec('PRAGMA busy_timeout = 5000;'); } catch (e) {}
  if (!readOnly) {
    try { db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;'); } catch (e) {}
  }
  return db;
}

module.exports = {
  encryptSecret,
  decryptSecret,
  httpError,
  constantTimeSecretMatch,
  verifyProxySecret,
  verifyRequestContext,
  readJsonBody,
  sendJson,
  sendJsonSync,
  safeSendFile,
  pruneSymlinksInDir,
  isDisallowedIp,
  validateExternalUrl,
  verifyImageMagicBytes,
  safeCurlDownload,
  openSqlite,
};
