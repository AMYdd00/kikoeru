'use strict';

// Telegram post/album downloader for Kikoeru.
// Body images live on the configured Telegram root; small covers can stay on
// the SSD cover root. Telegram credentials are managed locally by
// telegram-login.js and are never exposed through the HTTP API.

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const BASE = __dirname;
const appConfig = JSON.parse(fs.readFileSync(path.join(BASE, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
const dataDir = path.dirname(appConfig.dbPath || path.join(BASE, 'kikoeru.sqlite'));
const dbPath = appConfig.telegramDbPath || path.join(dataDir, 'telegram-books.sqlite3');
const root = appConfig.telegramRoot || path.join(dataDir, 'telegram-books');
const coverRoot = appConfig.telegramCoverRoot || path.join(dataDir, 'telegram-covers');
const sessionPath = appConfig.telegramSessionPath || path.join(BASE, 'telegram-session.txt');
const loginConfigPath = path.join(BASE, 'telegram-config.json');
fs.mkdirSync(root, { recursive: true });
fs.mkdirSync(coverRoot, { recursive: true });
const db = new DatabaseSync(dbPath);
db.exec('PRAGMA journal_mode = WAL;');
db.exec(`
  CREATE TABLE IF NOT EXISTS tg_books (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source_url TEXT UNIQUE,
    username TEXT,
    chat_id TEXT,
    message_id INTEGER,
    title TEXT,
    caption TEXT,
    page_count INTEGER DEFAULT 0,
    cover_file TEXT,
    dir TEXT,
    status TEXT DEFAULT 'downloading',
    error TEXT,
    created_at INTEGER,
    updated_at INTEGER
  );
`);

let client = null;
let importing = false;
let job = { state: 'idle', url: '', title: '', page: 0, total: 0, message: '', error: '', startedAt: 0, finishedAt: 0 };

function jsonError(message, status = 400, code = 'TG_ERROR') {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}
function loginConfig() {
  try {
    const cfg = JSON.parse(fs.readFileSync(loginConfigPath, 'utf8').replace(/^\uFEFF/, ''));
    return { apiId: Number(cfg.apiId), apiHash: String(cfg.apiHash || '') };
  } catch (e) { return { apiId: 0, apiHash: '' }; }
}
function loginReady() {
  const cfg = loginConfig();
  return !!(cfg.apiId && cfg.apiHash && fs.existsSync(sessionPath) && fs.readFileSync(sessionPath, 'utf8').trim());
}
function proxyOptions() {
  const raw = String(appConfig.nhentaiProxy || '').trim();
  if (!raw) return undefined;
  try {
    const u = new URL(raw);
    return { socksType: 5, ip: u.hostname, port: Number(u.port), timeout: 10 };
  } catch (e) { return undefined; }
}
async function getClient() {
  if (client) return client;
  const cfg = loginConfig();
  if (!cfg.apiId || !cfg.apiHash || !fs.existsSync(sessionPath)) {
    throw jsonError('尚未登录 Telegram。请在 translate-helper 目录运行 node telegram-login.js', 401, 'TG_NOT_LOGGED_IN');
  }
  const session = fs.readFileSync(sessionPath, 'utf8').trim();
  if (!session) throw jsonError('Telegram session 为空，请重新运行 node telegram-login.js', 401, 'TG_NOT_LOGGED_IN');
  let tg;
  try { tg = require('teleproto'); }
  catch (e) { throw jsonError('Telegram 依赖未安装，请在 translate-helper 目录运行 npm install', 500, 'TG_DEPENDENCY'); }
  const { TelegramClient } = tg;
  const { StringSession } = require('teleproto/sessions');
  client = new TelegramClient(new StringSession(session), cfg.apiId, cfg.apiHash, {
    connectionRetries: 5,
    proxy: proxyOptions(),
  });
  await client.connect();
  return client;
}

function parseTelegramLink(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); }
  catch (e) { throw jsonError('链接格式不正确', 400, 'TG_BAD_LINK'); }
  if (!/^(?:t\.me|telegram\.me)$/i.test(u.hostname)) throw jsonError('只支持 t.me / telegram.me 链接', 400, 'TG_BAD_LINK');
  const parts = u.pathname.split('/').filter(Boolean);
  if (parts[0] === 's') parts.shift();
  if (parts[0] === 'c') {
    if (parts.length < 3) throw jsonError('私密帖子链接缺少消息编号', 400, 'TG_BAD_LINK');
    const messageId = Number(parts[2]);
    if (!Number.isFinite(messageId)) throw jsonError('消息编号无效', 400, 'TG_BAD_LINK');
    return { kind: 'private', peer: '-100' + parts[1], chatId: '-100' + parts[1], username: '', messageId };
  }
  if (!parts[0] || parts[0].startsWith('+')) throw jsonError('暂不支持邀请链接；请先加入频道，再粘贴帖子链接', 400, 'TG_INVITE');
  const messageId = Number(parts[1]);
  if (!Number.isFinite(messageId)) throw jsonError('公开帖子链接缺少消息编号', 400, 'TG_BAD_LINK');
  return { kind: 'public', peer: parts[0], username: parts[0], chatId: '', messageId };
}
function isImageMessage(message) {
  if (!message) return false;
  if (message.photo) return true;
  const doc = message.document;
  return !!(doc && doc.mimeType && /^image\//i.test(doc.mimeType));
}
function imageExt(message) {
  if (message.photo) return '.jpg';
  const doc = message.document || {};
  let name = '';
  for (const attr of (doc.attributes || [])) {
    if (attr && attr.fileName) { name = String(attr.fileName); break; }
  }
  const ext = path.extname(name).toLowerCase();
  if (ext && /^\.[a-z0-9]{2,5}$/.test(ext)) return ext;
  if (/png/i.test(doc.mimeType || '')) return '.png';
  if (/webp/i.test(doc.mimeType || '')) return '.webp';
  if (/gif/i.test(doc.mimeType || '')) return '.gif';
  return '.jpg';
}
function captionOf(message) {
  return String((message && message.message) || '').trim();
}
async function fetchPostMedia(tgClient, parsed) {
  const anchorList = await tgClient.getMessages(parsed.peer, { ids: [parsed.messageId] });
  const anchor = anchorList && anchorList[0];
  if (!anchor) throw jsonError('找不到这条 Telegram 消息，可能已删除或账号没有权限', 404, 'TG_MESSAGE_NOT_FOUND');
  let messages = [anchor];
  if (anchor.groupedId) {
    const ids = [];
    for (let id = Math.max(1, parsed.messageId - 9); id <= parsed.messageId + 9; id++) ids.push(id);
    const around = await tgClient.getMessages(parsed.peer, { ids });
    messages = (around || []).filter(function(m) {
      return m && m.groupedId && String(m.groupedId) === String(anchor.groupedId);
    }).sort(function(a, b) { return Number(a.id) - Number(b.id); });
  }
  const media = messages.filter(isImageMessage);
  if (!media.length) throw jsonError('该帖子没有可下载的图片/相册', 400, 'TG_NO_IMAGES');
  return { anchor, media };
}
function listBooks() {
  return db.prepare("SELECT id, source_url, username, chat_id, message_id, title, page_count, status, error, created_at FROM tg_books ORDER BY id DESC").all().map(function(row) {
    return {
      id: row.id, source_url: row.source_url, username: row.username, chat_id: row.chat_id,
      message_id: row.message_id, title: row.title || ('Telegram #' + row.id),
      page_count: row.page_count || 0, pages: row.page_count || 0,
      readable: row.status === 'done' && (row.page_count || 0) > 0,
      status: row.status, error: row.error || '', created_at: row.created_at,
    };
  });
}
function findBook(id) {
  return db.prepare('SELECT * FROM tg_books WHERE id = ?').get(Number(id));
}
function pageFiles(row) {
  if (!row || !row.dir || !fs.existsSync(row.dir)) return [];
  return fs.readdirSync(row.dir).filter(function(name) { return /^(\d+)\.(?:jpe?g|png|webp|gif)$/i.test(name); }).sort();
}

async function runImport(rawUrl) {
  importing = true;
  job = { state: 'running', url: rawUrl, title: '', page: 0, total: 0, message: '连接 Telegram…', error: '', startedAt: Date.now(), finishedAt: 0 };
  let rowId = null;
  try {
    const parsed = parseTelegramLink(rawUrl);
    const existing = db.prepare('SELECT id FROM tg_books WHERE source_url = ?').get(String(rawUrl).trim());
    if (existing) throw jsonError('这个 Telegram 链接已经下载过', 409, 'TG_DUPLICATE');
    const tgClient = await getClient();
    job.message = '读取帖子…';
    const post = await fetchPostMedia(tgClient, parsed);
    const title = (captionOf(post.anchor) || captionOf(post.media[0]) || ('Telegram ' + (parsed.username || parsed.chatId) + ' #' + parsed.messageId)).replace(/\s+/g, ' ').slice(0, 500);
    job.title = title;
    job.total = post.media.length;
    const now = Date.now();
    const insert = db.prepare(`INSERT INTO tg_books (source_url, username, chat_id, message_id, title, caption, page_count, dir, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 0, '', 'downloading', ?, ?)`);
    const info = insert.run(String(rawUrl).trim(), parsed.username || '', parsed.chatId || '', parsed.messageId, title, captionOf(post.anchor), now, now);
    rowId = Number(info.lastInsertRowid);
    const bookDir = path.join(root, String(rowId));
    fs.rmSync(bookDir, { recursive: true, force: true });
    fs.mkdirSync(bookDir, { recursive: true });
    db.prepare('UPDATE tg_books SET dir = ?, updated_at = ? WHERE id = ?').run(bookDir, Date.now(), rowId);
    for (let i = 0; i < post.media.length; i++) {
      job.page = i + 1;
      job.message = '下载图片 ' + (i + 1) + ' / ' + post.media.length;
      const message = post.media[i];
      const file = path.join(bookDir, String(i + 1).padStart(3, '0') + imageExt(message));
      await tgClient.downloadMedia(message, { outputFile: file });
      if (!fs.existsSync(file) || fs.statSync(file).size === 0) throw jsonError('图片下载失败', 500, 'TG_DOWNLOAD');
    }
    const files = fs.readdirSync(bookDir).filter(function(n) { return /^(\d+)\.(?:jpe?g|png|webp|gif)$/i.test(n); }).sort();
    if (!files.length) throw jsonError('没有下载到图片', 500, 'TG_NO_IMAGES');
    const coverSource = path.join(bookDir, files[0]);
    const coverTarget = path.join(coverRoot, String(rowId) + path.extname(coverSource).toLowerCase());
    fs.copyFileSync(coverSource, coverTarget);
    db.prepare('UPDATE tg_books SET page_count = ?, cover_file = ?, status = ?, error = NULL, updated_at = ? WHERE id = ?')
      .run(files.length, coverTarget, 'done', Date.now(), rowId);
    job.state = 'done';
    job.message = '下载完成';
    job.finishedAt = Date.now();
  } catch (err) {
    if (rowId) {
      try { db.prepare('UPDATE tg_books SET status = ?, error = ?, updated_at = ? WHERE id = ?').run('error', String(err.message || err), Date.now(), rowId); } catch (e) {}
    }
    job.state = 'error';
    job.error = String(err.message || err);
    job.message = job.error;
    job.finishedAt = Date.now();
  } finally {
    importing = false;
  }
}

function readBody(req) {
  return new Promise(function(resolve, reject) {
    let body = '';
    req.on('data', function(chunk) { body += chunk; if (body.length > 1024 * 1024) reject(jsonError('请求过大', 413)); });
    req.on('end', function() { try { resolve(body ? JSON.parse(body) : {}); } catch (e) { reject(jsonError('JSON 格式错误', 400, 'BAD_JSON')); } });
    req.on('error', reject);
  });
}
function sendJson(res, status, payload) {
  if (res.headersSent) return;
  const data = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(data);
}
function sendFile(res, file, cache) {
  if (!file || !fs.existsSync(file)) throw jsonError('文件不存在', 404, 'FILE_NOT_FOUND');
  const ext = path.extname(file).toLowerCase();
  const type = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : 'image/jpeg';
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': fs.statSync(file).size,
    'Cache-Control': cache || 'private, max-age=86400',
    'Access-Control-Allow-Origin': '*',
  });
  fs.createReadStream(file).pipe(res);
}

async function handle(req, res, url) {
  try {
    const p = url.pathname;
    if (req.method === 'GET' && p === '/api/telegram/books') return sendJson(res, 200, { books: listBooks() });
    if (req.method === 'GET' && p === '/api/telegram/status') {
      return sendJson(res, 200, {
        loggedIn: loginReady(), importing: importing, job: job, root: root, coverRoot: coverRoot,
        hint: loginReady() ? '' : '在 translate-helper 目录运行 node telegram-login.js',
      });
    }
    if (req.method === 'POST' && p === '/api/telegram/import') {
      if (importing) throw jsonError('已有 Telegram 下载任务进行中', 409, 'TG_BUSY');
      const body = await readBody(req);
      const link = String(body.url || '').trim();
      if (!link) throw jsonError('请填写 Telegram 帖子链接', 400, 'TG_BAD_LINK');
      runImport(link);
      return sendJson(res, 202, { ok: true, job: job });
    }
    let m = p.match(/^\/api\/telegram\/books\/(\d+)$/);
    if (req.method === 'GET' && m) {
      const row = findBook(Number(m[1]));
      if (!row) throw jsonError('Telegram 本子不存在', 404, 'TG_BOOK_NOT_FOUND');
      return sendJson(res, 200, {
        id: row.id, source_url: row.source_url, username: row.username, chat_id: row.chat_id,
        message_id: row.message_id, title: row.title || ('Telegram #' + row.id), caption: row.caption || '',
        page_count: row.page_count || 0, pages: row.page_count || 0,
        readable: row.status === 'done' && (row.page_count || 0) > 0,
        status: row.status, error: row.error || '', created_at: row.created_at,
      });
    }
    m = p.match(/^\/api\/telegram\/books\/(\d+)\/cover$/);
    if (req.method === 'GET' && m) {
      const row = findBook(Number(m[1]));
      if (!row || !row.cover_file) throw jsonError('封面不存在', 404, 'TG_COVER_NOT_FOUND');
      return sendFile(res, row.cover_file);
    }
    m = p.match(/^\/api\/telegram\/books\/(\d+)\/page\/(\d+)$/);
    if (req.method === 'GET' && m) {
      const row = findBook(Number(m[1]));
      if (!row) throw jsonError('Telegram 本子不存在', 404, 'TG_BOOK_NOT_FOUND');
      const files = pageFiles(row);
      const idx = Number(m[2]) - 1;
      if (idx < 0 || idx >= files.length) throw jsonError('页码不存在', 404, 'TG_PAGE_NOT_FOUND');
      return sendFile(res, path.join(row.dir, files[idx]));
    }
    return sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    return sendJson(res, err.status || 500, { error: err.message || '服务器错误', code: err.code || 'TG_ERROR' });
  }
}

module.exports = { handle };
