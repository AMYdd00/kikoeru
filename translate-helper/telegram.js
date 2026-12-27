'use strict';

// Telegram post/album downloader for Kikoeru.
// Body images live on the configured Telegram root; small covers can stay on
// the SSD cover root. Telegram credentials are managed locally by
// telegram-login.js and are never exposed through the HTTP API.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { DatabaseSync } = require('node:sqlite');
let tagIndex = null;
try { tagIndex = require('./telegram-tags'); } catch (e) { tagIndex = null; }

const execFileAsync = promisify(execFile);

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
    owner TEXT NOT NULL DEFAULT 'admin',
    source_url TEXT UNIQUE,
    username TEXT,
    chat_id TEXT,
    message_id INTEGER,
    title TEXT,
    caption TEXT,
    page_count INTEGER DEFAULT 0,
    content_hash TEXT DEFAULT '',
    cover_file TEXT,
    dir TEXT,
    status TEXT DEFAULT 'downloading',
    error TEXT,
    source_date INTEGER DEFAULT 0,
    created_at INTEGER,
    updated_at INTEGER
  );
`);
db.exec(`
  CREATE TABLE IF NOT EXISTS tg_accounts (
    owner TEXT PRIMARY KEY,
    api_id INTEGER NOT NULL DEFAULT 0,
    api_hash TEXT NOT NULL DEFAULT '',
    session TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL DEFAULT 0
  );
`);
db.exec(`
  CREATE TABLE IF NOT EXISTS tg_skipped_links (
    owner TEXT NOT NULL,
    link_key TEXT NOT NULL,
    source_url TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT 'invalid',
    error TEXT NOT NULL DEFAULT '',
    fail_count INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (owner, link_key)
  );
`);
{
  const columns = db.prepare('PRAGMA table_info(tg_books)').all();
  if (!columns.some(function(c) { return c.name === 'source_date'; })) {
    db.exec('ALTER TABLE tg_books ADD COLUMN source_date INTEGER DEFAULT 0');
  }
  if (!columns.some(function(c) { return c.name === 'owner'; })) {
    db.exec("ALTER TABLE tg_books ADD COLUMN owner TEXT NOT NULL DEFAULT 'admin'");
  }
  if (!columns.some(function(c) { return c.name === 'content_hash'; })) {
    db.exec("ALTER TABLE tg_books ADD COLUMN content_hash TEXT DEFAULT ''");
  }
}

function skipLinkKey(rawUrl) {
  const raw = String(rawUrl || '').trim();
  if (!raw) return '';
  if (isTelegraphLink(raw)) return 'telegraph:' + telegraphLinkKey(raw);
  if (isTelegramPostLink(raw)) {
    try {
      const u = new URL(raw);
      let p = u.pathname.replace(/^\/s\//i, '/').replace(/\/+$/, '').toLowerCase();
      return 'tg:' + p;
    } catch (e) {}
  }
  return 'raw:' + raw;
}

function markSkippedLink(owner, rawUrl, reason, errorMsg) {
  owner = String(owner || 'admin');
  const sourceUrl = String(rawUrl || '').trim();
  if (!sourceUrl) return;
  const linkKey = skipLinkKey(sourceUrl);
  const now = Date.now();
  const cleanReason = String(reason || 'dead_source').slice(0, 64);
  const cleanError = String(errorMsg || '').slice(0, 1000);
  try {
    db.prepare(`INSERT INTO tg_skipped_links (owner, link_key, source_url, reason, error, fail_count, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 1, ?, ?)
      ON CONFLICT(owner, link_key) DO UPDATE SET
        source_url = excluded.source_url,
        reason = excluded.reason,
        error = excluded.error,
        fail_count = tg_skipped_links.fail_count + 1,
        updated_at = excluded.updated_at`)
      .run(owner, linkKey, sourceUrl, cleanReason, cleanError, now, now);
  } catch (e) {}
  try {
    const existing = db.prepare('SELECT id, status, dir, cover_file FROM tg_books WHERE owner = ? AND source_url = ?').get(owner, sourceUrl);
    if (existing && existing.status !== 'done') {
      if (existing.dir) { try { fs.rmSync(existing.dir, { recursive: true, force: true }); } catch (e) {} }
      if (existing.cover_file) { try { fs.rmSync(existing.cover_file, { force: true }); } catch (e) {} }
      db.prepare("UPDATE tg_books SET status = 'invalid', page_count = 0, cover_file = NULL, dir = '', error = ?, updated_at = ? WHERE id = ? AND status <> 'done'")
        .run(cleanError, now, existing.id);
    }
  } catch (e) {}
}

function unmarkSkippedLink(owner, rawUrl) {
  owner = String(owner || 'admin');
  const linkKey = skipLinkKey(rawUrl);
  if (!linkKey) return;
  try {
    db.prepare('DELETE FROM tg_skipped_links WHERE owner = ? AND link_key = ?').run(owner, linkKey);
  } catch (e) {}
}

const DEAD_MIGRATION_RE = /(?:returned error:\s*(?:400|401|403|404|405|410|451|500|502|503|504|52\d|530)\b|HTTP\s+(?:400|401|403|404|405|410|451|500|502|503|504|52\d|530)\b|无法读取源链接|没有找到图片|没有可下载的图片|找不到这条 Telegram 消息|消息已删除|找不到这个 Telegram 频道|img\.102300\.xyz|pic\.850123\.xyz)/i;
(function migrateDeadTelegramRows() {
  try {
    const rows = db.prepare("SELECT id, owner, source_url, dir, cover_file, error FROM tg_books WHERE status = 'error'").all();
    for (const row of rows) {
      if (!row || !row.source_url) continue;
      if (DEAD_MIGRATION_RE.test(String(row.error || ''))) {
        markSkippedLink(row.owner || 'admin', row.source_url, 'dead_source', String(row.error || ''));
      }
    }
  } catch (e) {}
})();

const proxySecret = String(appConfig.helperProxySecret || '');
function requestContext(req) {
  if (!proxySecret || String(req.headers['x-kikoeru-proxy-secret'] || '') !== proxySecret) {
    throw jsonError('未授权的 Telegram 本子接口请求', 401, 'TG_UNAUTHORIZED');
  }
  let owner = String(req.headers['x-kikoeru-user'] || '');
  try { owner = decodeURIComponent(owner); } catch (e) {}
  owner = owner.trim();
  if (!owner) throw jsonError('缺少用户身份', 401, 'TG_NO_USER');
  const group = String(req.headers['x-kikoeru-group'] || '');
  return { owner: owner, admin: group === 'administrator' };
}

const telegramClients = new Map();
const telegramLoginPending = new Map();
let importing = false;
let job = { state: 'idle', mode: '', url: '', title: '', page: 0, total: 0, pagesTotal: 0, processed: 0, downloaded: 0, skipped: 0, failed: 0, invalidMarked: 0, ignoredInvalid: 0, message: '', error: '', startedAt: 0, finishedAt: 0 };

function jsonError(message, status = 400, code = 'TG_ERROR') {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}
function legacyTelegramAccount() {
  try {
    const cfg = JSON.parse(fs.readFileSync(loginConfigPath, 'utf8').replace(/^\uFEFF/, ''));
    const session = fs.existsSync(sessionPath) ? fs.readFileSync(sessionPath, 'utf8').trim() : '';
    return { apiId: Number(cfg.apiId) || 0, apiHash: String(cfg.apiHash || ''), session: session };
  } catch (e) { return { apiId: 0, apiHash: '', session: '' }; }
}
function telegramAccount(owner) {
  owner = String(owner || '');
  if (!owner) return { apiId: 0, apiHash: '', session: '' };
  // Existing installations keep the admin account in the legacy files written by telegram-login.js.
  if (owner === 'admin') {
    const legacy = legacyTelegramAccount();
    if (legacy.apiId && legacy.apiHash && legacy.session) return legacy;
  }
  try {
    const row = db.prepare('SELECT api_id, api_hash, session FROM tg_accounts WHERE owner = ?').get(owner);
    if (row) return { apiId: Number(row.api_id) || 0, apiHash: String(row.api_hash || ''), session: String(row.session || '') };
  } catch (e) {}
  if (owner === 'admin') return legacyTelegramAccount();
  return { apiId: 0, apiHash: '', session: '' };
}
function saveTelegramConfig(owner, apiId, apiHash) {
  const existing = telegramAccount(owner);
  db.prepare(`INSERT INTO tg_accounts (owner, api_id, api_hash, session, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(owner) DO UPDATE SET api_id = excluded.api_id, api_hash = excluded.api_hash, updated_at = excluded.updated_at`)
    .run(String(owner), apiId, apiHash, existing.session || '', Date.now());
}
function saveTelegramAccount(owner, apiId, apiHash, session) {
  db.prepare(`INSERT INTO tg_accounts (owner, api_id, api_hash, session, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(owner) DO UPDATE SET api_id = excluded.api_id, api_hash = excluded.api_hash, session = excluded.session, updated_at = excluded.updated_at`)
    .run(String(owner), apiId, apiHash, session, Date.now());
  if (owner === 'admin') {
    fs.writeFileSync(sessionPath, session, 'utf8');
    fs.writeFileSync(loginConfigPath, JSON.stringify({ apiId, apiHash }, null, 2), 'utf8');
  }
}
function loginConfig(owner) {
  const account = telegramAccount(owner);
  return { apiId: account.apiId, apiHash: account.apiHash };
}
function loginReady(owner) {
  const account = telegramAccount(owner);
  return !!(account.apiId && account.apiHash && account.session);
}
function proxyOptions() {
  const raw = String(appConfig.nhentaiProxy || '').trim();
  if (!raw) return undefined;
  try {
    const u = new URL(raw);
    return { socksType: 5, ip: u.hostname, port: Number(u.port), timeout: 10 };
  } catch (e) { return undefined; }
}
async function getClient(owner) {
  owner = String(owner || '');
  if (telegramClients.has(owner)) return telegramClients.get(owner);
  const account = telegramAccount(owner);
  if (!account.apiId || !account.apiHash || !account.session) {
    throw jsonError('尚未登录 Telegram。请在「TG 本子」页面填写 Telegram 账号并登录', 401, 'TG_NOT_LOGGED_IN');
  }
  let tg;
  try { tg = require('teleproto'); }
  catch (e) { throw jsonError('Telegram 依赖未安装，请在 translate-helper 目录运行 npm install', 500, 'TG_DEPENDENCY'); }
  const { TelegramClient } = tg;
  const { StringSession } = require('teleproto/sessions');
  const tgClient = new TelegramClient(new StringSession(account.session), account.apiId, account.apiHash, {
    connectionRetries: 5,
    proxy: proxyOptions(),
  });
  await tgClient.connect();
  telegramClients.set(owner, tgClient);
  return tgClient;
}

function telegramLoginError(err) {
  const raw = String((err && (err.errorMessage || err.message)) || 'Telegram 登录失败');
  const networkHint = telegramNetworkHint(raw);
  if (networkHint) return jsonError(networkHint, 400, 'TG_LOGIN_NETWORK');
  const map = [
    ['API_ID_INVALID', 'API ID 无效'],
    ['API_ID_PUBLISHED_FLOOD', '该 API ID 已被限制，请更换 API ID / API Hash'],
    ['API_ID_HASH_INVALID', 'API ID 或 API Hash 无效'],
    ['PHONE_NUMBER_INVALID', '手机号格式不正确（请包含国际区号，例如 +86...）'],
    ['PHONE_NUMBER_BANNED', '该手机号已被 Telegram 限制'],
    ['PHONE_NUMBER_UNOCCUPIED', '该手机号尚未注册 Telegram，请先在官方 App 中注册'],
    ['PHONE_CODE_INVALID', '验证码不正确'],
    ['PHONE_CODE_EMPTY', '请输入验证码'],
    ['PHONE_CODE_EXPIRED', '验证码已过期，请重新发送'],
    ['AUTH_RESTART', '验证码会话已失效，请重新发送验证码'],
    ['PASSWORD_HASH_INVALID', '两步验证密码不正确'],
    ['SESSION_PASSWORD_NEEDED', '该账号已开启两步验证，请输入两步验证密码'],
    ['AUTH_USER_CANCEL', '登录已取消'],
  ];
  for (const [key, message] of map) {
    if (raw.includes(key)) return jsonError(message, 400, 'TG_LOGIN_ERROR');
  }
  if (raw.includes('FLOOD')) return jsonError('操作过于频繁，请稍后再试', 429, 'TG_FLOOD');
  return jsonError('Telegram 登录失败：' + raw.replace(/^.*?: /, ''), 400, 'TG_LOGIN_ERROR');
}

function telegramNetworkHint(raw) {
  const text = String(raw || '');
  if (/ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|fetch failed|socket hang up|network|timed? out|timeout|curl: \((?:6|7)\)|Could not resolve host/i.test(text)) {
    return '网络连接失败：无法连接 Telegram，请检查服务器网络，或 translate-helper/config.json 中的代理设置';
  }
  if (/AUTH_KEY_UNREGISTERED|SESSION_REVOKED|AUTH_KEY_DUPLICATED|USER_DEACTIVATED/i.test(text)) {
    return 'Telegram 登录状态已失效，请重新登录当前账号';
  }
  if (/CHANNEL_PRIVATE|CHANNEL_INVALID|CHAT_WRITE_FORBIDDEN|CHAT_ADMIN_REQUIRED|USER_BANNED_IN_CHANNEL|CHANNEL_ADMIN_REQUIRED|USER_NOT_PARTICIPANT/i.test(text)) {
    return '没有权限读取这个 Telegram 频道或帖子：请确认当前登录的账号已加入该频道，或链接是否有效';
  }
  if (/USERNAME_NOT_OCCUPIED|USERNAME_INVALID|No user has/i.test(text)) {
    return '找不到这个 Telegram 频道或用户名，请检查链接';
  }
  if (/MESSAGE_ID_INVALID|MSG_ID_INVALID|MESSAGE_NOT_FOUND|message not found/i.test(text)) {
    return 'Telegram 帖子编号无效，或这条消息已删除';
  }
  if (/FLOOD_WAIT|FLOOD_PREMIUM_WAIT|\bFLOOD\b/i.test(text)) {
    return 'Telegram 操作过于频繁，请稍后再试';
  }
  return '';
}

function telegramImportError(err) {
  if (err && err.code && String(err.code).indexOf('TG_') === 0) return err;
  const raw = String((err && (err.errorMessage || err.message)) || '未知错误');
  const httpStatus = raw.match(/returned error:\s*(\d{3})/i) || raw.match(/\bHTTP\s+(\d{3})\b/i);
  if (httpStatus) {
    return jsonError('无法读取源链接（HTTP ' + httpStatus[1] + '），链接可能已失效；本地已下载的本子不会受影响', 400, 'TG_SOURCE_UNAVAILABLE');
  }
  const hint = telegramNetworkHint(raw);
  if (hint) return jsonError(hint, 400, 'TG_FETCH_ERROR');
  const clean = raw.replace(/^.*?: /, '');
  return jsonError('读取 Telegram 帖子失败：' + clean, 400, 'TG_FETCH_ERROR');
}

async function cancelTelegramLogin(owner) {
  const pending = telegramLoginPending.get(owner);
  telegramLoginPending.delete(owner);
  if (pending && pending.client) {
    try { await pending.client.disconnect(); } catch (e) {}
  }
}

async function finishTelegramLogin(pending) {
  const saved = String((pending.client.session && pending.client.session.save()) || '');
  if (!saved) throw new Error('无法保存 Telegram 登录会话');
  saveTelegramAccount(pending.owner, pending.apiId, pending.apiHash, saved);
  const oldClient = telegramClients.get(pending.owner);
  if (oldClient && oldClient !== pending.client) {
    try { await oldClient.disconnect(); } catch (e) {}
  }
  telegramClients.set(pending.owner, pending.client);
  telegramLoginPending.delete(pending.owner);
}

async function startTelegramLogin(body, owner) {
  if (importing && job.owner === owner) throw jsonError('Telegram 任务进行中，请稍后再登录', 409, 'TG_BUSY');
  const cfg = loginConfig(owner);
  const apiId = Number(body.apiId || cfg.apiId);
  const apiHash = String(body.apiHash || cfg.apiHash || '').trim();
  const phoneNumber = String(body.phoneNumber || '').replace(/[\s-]+/g, '').trim();
  if (!Number.isInteger(apiId) || apiId <= 0) throw jsonError('请填写 Telegram API ID', 400, 'TG_LOGIN_INPUT');
  if (!apiHash) throw jsonError('请填写 Telegram API Hash', 400, 'TG_LOGIN_INPUT');
  if (!/^\+?[0-9]{6,20}$/.test(phoneNumber)) {
    throw jsonError('请填写正确的手机号（包含国际区号，例如 +86...）', 400, 'TG_LOGIN_INPUT');
  }
  let tg;
  try { tg = require('teleproto'); }
  catch (e) { throw jsonError('Telegram 依赖未安装，请在 translate-helper 目录运行 npm install', 500, 'TG_DEPENDENCY'); }
  await cancelTelegramLogin(owner);
  const { TelegramClient } = tg;
  const { StringSession } = require('teleproto/sessions');
  const pendingClient = new TelegramClient(new StringSession(''), apiId, apiHash, {
    connectionRetries: 5,
    proxy: proxyOptions(),
  });
  try {
    await pendingClient.connect();
    const sent = await pendingClient.sendCode({ apiId, apiHash }, phoneNumber);
    if (!sent || !sent.phoneCodeHash) throw new Error('验证码发送失败，请稍后重试');
    if (sent.emailRequired || sent.emailCodeSent) {
      throw new Error('该账号要求先完成邮箱验证，请暂时在服务器运行 node telegram-login.js 登录');
    }
    telegramLoginPending.set(owner, {
      owner: owner, client: pendingClient, apiId, apiHash, phoneNumber,
      phoneCodeHash: sent.phoneCodeHash, stage: 'code', createdAt: Date.now(),
    });
    saveTelegramConfig(owner, apiId, apiHash);
    return { ok: true, stage: 'code', via: sent.isCodeViaApp ? 'Telegram App' : '短信' };
  } catch (err) {
    try { await pendingClient.disconnect(); } catch (e) {}
    throw telegramLoginError(err);
  }
}

async function verifyTelegramLogin(body, owner) {
  const pending = telegramLoginPending.get(owner);
  if (!pending) throw jsonError('登录会话已过期，请重新发送验证码', 409, 'TG_LOGIN_EXPIRED');
  if (Date.now() - pending.createdAt > 15 * 60 * 1000) {
    await cancelTelegramLogin(owner);
    throw jsonError('登录会话已过期，请重新发送验证码', 409, 'TG_LOGIN_EXPIRED');
  }
  if (pending.stage === 'code') {
    const code = String(body.code || '').replace(/\s+/g, '');
    if (!code) throw jsonError('请输入 Telegram 验证码', 400, 'TG_LOGIN_CODE_REQUIRED');
    let Api;
    try { Api = require('teleproto').Api; } catch (e) { throw jsonError('Telegram 依赖未安装', 500, 'TG_DEPENDENCY'); }
    try {
      await pending.client.invoke(new Api.auth.SignIn({
        phoneNumber: pending.phoneNumber,
        phoneCodeHash: pending.phoneCodeHash,
        phoneCode: code,
      }));
      await finishTelegramLogin(pending);
      return { ok: true, loggedIn: true };
    } catch (err) {
      const raw = String((err && (err.errorMessage || err.message)) || '');
      if (raw.includes('SESSION_PASSWORD_NEEDED')) {
        pending.stage = 'password';
      } else {
        if (raw.includes('PHONE_CODE_EXPIRED') || raw.includes('AUTH_RESTART')) await cancelTelegramLogin(owner);
        throw telegramLoginError(err);
      }
    }
  }
  if (pending.stage === 'password') {
    const password = String(body.password || '');
    if (!password) throw jsonError('该账号已开启两步验证，请输入两步验证密码', 400, 'TG_LOGIN_PASSWORD_REQUIRED');
    try {
      await pending.client.signInWithPassword({ apiId: pending.apiId, apiHash: pending.apiHash }, {
        password: async () => password,
        onError: async (err) => { throw err; },
      });
      await finishTelegramLogin(pending);
      return { ok: true, loggedIn: true };
    } catch (err) {
      throw telegramLoginError(err);
    }
  }
  throw jsonError('登录会话状态异常，请重新开始', 409, 'TG_LOGIN_STATE');
}

function parseTelegramLink(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); }
  catch (e) { throw jsonError('链接格式不正确', 400, 'TG_BAD_LINK'); }
  if (!/^(?:www\.)?(?:t\.me|telegram\.me|telegram\.dog)$/i.test(u.hostname)) throw jsonError('只支持 t.me / telegram.me 链接', 400, 'TG_BAD_LINK');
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
function listBooks(owner) {
  return db.prepare("SELECT id, source_url, username, chat_id, message_id, title, page_count, status, error, source_date, created_at FROM tg_books WHERE owner = ? AND status = 'done' AND page_count > 0 ORDER BY COALESCE(NULLIF(source_date, 0), created_at) DESC, id DESC").all(owner).map(function(row) {
    return {
      id: row.id, source_url: row.source_url, username: row.username, chat_id: row.chat_id,
      message_id: row.message_id, title: row.title || ('Telegram #' + row.id),
      page_count: row.page_count || 0, pages: row.page_count || 0,
      readable: row.status === 'done' && (row.page_count || 0) > 0,
      status: row.status, error: row.error || '', source_date: row.source_date || 0, created_at: row.created_at,
    };
  });
}
function findBook(id, owner) {
  return db.prepare('SELECT * FROM tg_books WHERE id = ? AND owner = ?').get(Number(id), owner);
}
function pageFiles(row) {
  if (!row || !row.dir || !fs.existsSync(row.dir)) return [];
  return fs.readdirSync(row.dir).filter(function(name) { return /^(\d+)\.(?:jpe?g|png|webp|gif)$/i.test(name); }).sort();
}

function isTelegraphLink(raw) {
  try {
    const u = new URL(String(raw || '').trim());
    return /^(?:www\.)?telegra\.ph$/i.test(u.hostname);
  } catch (e) { return false; }
}

function telegraphLinkKey(raw) {
  try {
    const u = new URL(String(raw || '').trim());
    if (!/^(?:www\.)?telegra\.ph$/i.test(u.hostname)) return String(raw || '').trim();
    let slug = u.pathname.split('/').filter(Boolean).pop() || '';
    try { slug = decodeURIComponent(slug); } catch (e) {}
    slug = slug.normalize('NFC').toLowerCase();
    // Only unify URL spelling variants of the same Telegraph page. Do not strip
    // the date/Page suffix here: a later post with the same base title may be
    // an author's updated artwork rather than a duplicate repost.
    return slug || u.pathname;
  } catch (e) { return String(raw || '').trim(); }
}

function telegraphContentHash(dir) {
  if (!dir || !fs.existsSync(dir)) return '';
  const names = fs.readdirSync(dir).filter(function(name) {
    return /^(\d+)\.(?:jpe?g|png|webp|gif)$/i.test(name);
  }).sort();
  if (!names.length) return '';
  const hash = crypto.createHash('sha256');
  try {
    for (const name of names) {
      const buf = fs.readFileSync(path.join(dir, name));
      hash.update(name.slice(0, name.lastIndexOf('.')));
      hash.update('\0');
      hash.update(buf);
      hash.update('\0');
    }
  } catch (e) { return ''; }
  return hash.digest('hex');
}

function storedTelegramContentHash(row) {
  if (!row) return '';
  const saved = String(row.content_hash || '').trim();
  if (saved) return saved;
  const hash = telegraphContentHash(row.dir);
  if (hash && row.id) {
    try { db.prepare('UPDATE tg_books SET content_hash = ? WHERE id = ?').run(hash, row.id); } catch (e) {}
  }
  return hash;
}

function hasDuplicateTelegramContent(owner, pageCount, contentHash, excludeId) {
  if (!contentHash) return false;
  const peers = db.prepare("SELECT id, content_hash, dir FROM tg_books WHERE owner = ? AND status = 'done' AND page_count = ? AND id <> ?")
    .all(owner, pageCount, Number(excludeId) || 0);
  return peers.some(function(peer) { return storedTelegramContentHash(peer) === contentHash; });
}

function extractTelegraphLinks(message) {
  const found = [];
  const seen = new Set();
  function push(raw) {
    let link = String(raw || '').trim().replace(/[),.;!?，。；、）】]+$/u, '');
    if (!isTelegraphLink(link) || seen.has(link)) return;
    seen.add(link);
    found.push(link);
  }
  const text = String((message && message.message) || '');
  (text.match(/https?:\/\/(?:www\.)?telegra\.ph\/[^\s<>"']+/gi) || []).forEach(push);
  for (const entity of ((message && message.entities) || [])) {
    if (entity && typeof entity.url === 'string') push(entity.url);
  }
  return found;
}

function decodeHtml(value) {
  return String(value || '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'")
    .replace(/&#(\d+);/g, function(_, n) { try { return String.fromCodePoint(Number(n)); } catch (e) { return ''; } })
    .replace(/&#x([0-9a-f]+);/gi, function(_, n) { try { return String.fromCodePoint(parseInt(n, 16)); } catch (e) { return ''; } });
}

async function fetchUrlText(url) {
  const args = ['-sS', '-L', '--fail', '--connect-timeout', '15', '--max-time', '45', '--retry', '2', '--retry-delay', '1'];
  const proxy = String(appConfig.nhentaiProxy || '').trim();
  if (proxy) args.push('--proxy', proxy);
  args.push(url);
  const result = await execFileAsync('curl.exe', args, { maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  return result.stdout;
}

async function downloadUrlToFile(url, file) {
  const tmpFile = file + '.part';
  const args = ['-sS', '-L', '--fail', '--connect-timeout', '15', '--max-time', '60', '--retry', '2', '--retry-delay', '1', '-o', tmpFile];
  const proxy = String(appConfig.nhentaiProxy || '').trim();
  if (proxy) args.push('--proxy', proxy);
  args.push(url);
  try {
    await execFileAsync('curl.exe', args, { maxBuffer: 16 * 1024 * 1024, windowsHide: true });
    if (!fs.existsSync(tmpFile) || fs.statSync(tmpFile).size === 0) throw jsonError('图片下载失败', 500, 'TG_DOWNLOAD');
    fs.renameSync(tmpFile, file);
  } catch (err) {
    try { if (fs.existsSync(tmpFile)) fs.rmSync(tmpFile, { force: true }); } catch (e) {}
    throw err;
  }
}

function imageExtFromUrl(url, fallback) {
  try {
    const ext = path.extname(new URL(url).pathname).toLowerCase();
    if (/^\.(?:jpe?g|png|webp|gif)$/i.test(ext)) return ext;
  } catch (e) {}
  return fallback || '.jpg';
}

async function fetchTelegraphBook(url) {
  const html = await fetchUrlText(url);
  const titleMatch = html.match(/<title>([\s\S]*?)<\/title>/i);
  let title = decodeHtml(titleMatch ? titleMatch[1] : '').replace(/\s*[–-]\s*Telegraph\s*$/i, '').trim();
  if (!title) title = 'Telegraph 本子';
  const articleMatch = html.match(/<article[^>]*class="[^"]*tl_article_content[^"]*"[^>]*>([\s\S]*?)<\/article>/i);
  const scope = articleMatch ? articleMatch[1] : html;
  const images = [];
  const seen = new Set();
  const re = /<img[^>]+(?:src|data-src)="([^"]+)"/gi;
  let match;
  while ((match = re.exec(scope))) {
    let src = decodeHtml(match[1]);
    if (!src || src.startsWith('data:')) continue;
    try { src = new URL(src, url).href; } catch (e) { continue; }
    if (seen.has(src)) continue;
    seen.add(src);
    images.push(src);
  }
  if (!images.length) throw jsonError('Telegraph 预览页没有找到图片', 400, 'TG_TELEGRAPH_NO_IMAGES');
  return { title: title, images: images };
}

async function downloadTelegraphBook(rawUrl, progress, meta) {
  let rowId = null;
  const owner = String((meta && meta.owner) || 'admin');
  try {
    const rawTrim = String(rawUrl).trim();
    const existing = db.prepare('SELECT id, status, dir, cover_file FROM tg_books WHERE source_url = ? AND owner = ?').get(rawTrim, owner);
    if (existing) {
      if (existing.status === 'done') throw jsonError('这个 Telegraph 链接已经下载过', 409, 'TG_DUPLICATE');
    }
    const linkKey = telegraphLinkKey(rawTrim);
    const sameLinkDone = db.prepare("SELECT id, source_url FROM tg_books WHERE owner = ? AND status = 'done'").all(owner).some(function(row) {
      return telegraphLinkKey(row.source_url) === linkKey;
    });
    if (sameLinkDone) throw jsonError('这个 Telegraph 链接已经下载过', 409, 'TG_DUPLICATE');
    const canResume = !!(existing && existing.status !== 'invalid' && existing.dir && fs.existsSync(existing.dir));
    if (existing && !canResume) {
      if (existing.dir) { try { fs.rmSync(existing.dir, { recursive: true, force: true }); } catch (e) {} }
      if (existing.cover_file) { try { fs.rmSync(existing.cover_file, { force: true }); } catch (e) {} }
      db.prepare('DELETE FROM tg_books WHERE id = ?').run(existing.id);
    }
    if (progress) progress({ message: canResume ? '读取 Telegraph 预览（断点续传）…' : '读取 Telegraph 预览…' });
    const data = await fetchTelegraphBook(rawUrl);
    const title = data.title.slice(0, 500);
    if (progress) progress({ title: title, pagesTotal: data.images.length, total: data.images.length });
    const now = Date.now();
    const sourceDate = Number(meta && meta.sourceDate) || 0;
    const sourceMessageId = Number(meta && meta.sourceMessageId) || 0;
    let bookDir;
    if (canResume) {
      rowId = Number(existing.id);
      bookDir = existing.dir;
      db.prepare("UPDATE tg_books SET title = ?, status = 'downloading', error = NULL, updated_at = ? WHERE id = ?")
        .run(title, now, rowId);
    } else {
      const info = db.prepare(`INSERT INTO tg_books (source_url, owner, username, chat_id, message_id, title, caption, page_count, dir, status, created_at, updated_at, source_date)
        VALUES (?, ?, 'telegraph', '', ?, ?, '', 0, '', 'downloading', ?, ?, ?)`).run(rawTrim, owner, sourceMessageId, title, now, now, sourceDate);
      rowId = Number(info.lastInsertRowid);
      bookDir = path.join(root, String(rowId));
      fs.mkdirSync(bookDir, { recursive: true });
      db.prepare('UPDATE tg_books SET dir = ?, updated_at = ? WHERE id = ?').run(bookDir, Date.now(), rowId);
    }
    for (let i = 0; i < data.images.length; i++) {
      const file = path.join(bookDir, String(i + 1).padStart(4, '0') + imageExtFromUrl(data.images[i], '.jpg'));
      if (canResume && fs.existsSync(file) && fs.statSync(file).size > 0) {
        if (progress) progress({ page: i + 1, message: '跳过已下载 ' + (i + 1) + ' / ' + data.images.length });
        continue;
      }
      if (progress) progress({ page: i + 1, message: '下载预览图片 ' + (i + 1) + ' / ' + data.images.length });
      await downloadUrlToFile(data.images[i], file);
    }
    const files = fs.readdirSync(bookDir).filter(function(n) { return /^(\d+)\.(?:jpe?g|png|webp|gif)$/i.test(n); }).sort();
    if (!files.length) throw jsonError('没有下载到图片', 500, 'TG_NO_IMAGES');
    const contentHash = telegraphContentHash(bookDir);
    if (hasDuplicateTelegramContent(owner, files.length, contentHash, rowId)) {
      const discardedId = rowId;
      rowId = null;
      try { fs.rmSync(bookDir, { recursive: true, force: true }); } catch (e) {}
      try { db.prepare('DELETE FROM tg_books WHERE id = ?').run(discardedId); } catch (e) {}
      throw jsonError('图片内容与已有 TG 本子完全相同，已跳过转载重复', 409, 'TG_DUPLICATE_CONTENT');
    }
    const coverSource = path.join(bookDir, files[0]);
    const coverTarget = path.join(coverRoot, String(rowId) + path.extname(coverSource).toLowerCase());
    fs.copyFileSync(coverSource, coverTarget);
    db.prepare('UPDATE tg_books SET page_count = ?, cover_file = ?, status = ?, error = NULL, content_hash = ?, updated_at = ? WHERE id = ?')
      .run(files.length, coverTarget, 'done', contentHash, Date.now(), rowId);
    return { id: rowId, title: title, count: files.length };
  } catch (err) {
    const friendly = telegramImportError(err);
    if (rowId) {
      try { db.prepare('UPDATE tg_books SET status = ?, error = ?, updated_at = ? WHERE id = ?').run('error', String(friendly.message || err), Date.now(), rowId); } catch (e) {}
    }
    throw err;
  }
}

function isTelegramPostLink(link) {
  try {
    const u = new URL(link);
    if (!/^(?:t\.me|telegram\.me)$/i.test(u.hostname)) return false;
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts[0] === 's') parts.shift();
    if (parts[0] === 'c') {
      return parts.length >= 3 && /^\d+$/.test(parts[1]) && /^\d+$/.test(parts[2]);
    }
    if (!parts[0] || parts[0].startsWith('+')) return false;
    return parts.length >= 2 && /^\d+$/.test(parts[1]);
  } catch (e) { return false; }
}

function extractTelegramLinks(message) {
  const found = [];
  const seen = new Set();
  function push(raw) {
    let link = String(raw || '').trim().replace(/[),.;!?，。；、）】]+$/u, '').replace(/\/+$/, '');
    if (!isTelegramPostLink(link)) return;
    if (seen.has(link)) return;
    seen.add(link);
    found.push(link);
  }
  const text = String((message && message.message) || '');
  const matches = text.match(/https?:\/\/(?:t\.me|telegram\.me)\/[^\s<>"']+/gi) || [];
  matches.forEach(push);
  for (const entity of ((message && message.entities) || [])) {
    if (entity && typeof entity.url === 'string') push(entity.url);
  }
  return found;
}

async function scanSavedLinks(onProgress, owner) {
  const tgClient = await getClient(owner);
  const entries = [];
  const seen = new Set();
  const seenKeys = new Set();
  const existingRows = db.prepare('SELECT source_url, status FROM tg_books WHERE owner = ?').all(owner);
  const existingStatus = new Map(existingRows.map(function(r) { return [String(r.source_url || '').trim(), r.status]; }));
  const doneUrls = new Set();
  const doneKeys = new Set();
  const invalidUrls = new Set();
  const invalidKeys = new Set();
  for (const r of existingRows) {
    const u = String(r.source_url || '').trim();
    const k = skipLinkKey(u);
    if (r.status === 'done') {
      if (u) doneUrls.add(u);
      if (k) doneKeys.add(k);
    } else if (r.status === 'invalid') {
      if (u) invalidUrls.add(u);
      if (k) invalidKeys.add(k);
    }
  }
  const skippedRows = db.prepare('SELECT link_key, source_url FROM tg_skipped_links WHERE owner = ?').all(owner);
  for (const r of skippedRows) {
    const u = String(r.source_url || '').trim();
    const k = String(r.link_key || '').trim() || skipLinkKey(u);
    if (u) invalidUrls.add(u);
    if (k) invalidKeys.add(k);
  }
  let ignoredInvalid = 0;
  let offsetId = 0;
  let read = 0;
  while (read < 5000) {
    const params = { limit: 100 };
    if (offsetId) params.offsetId = offsetId;
    const messages = await tgClient.getMessages('me', params);
    if (!messages || !messages.length) break;
    for (const message of messages) {
      const messageDateRaw = Number(message.date);
      const sourceDate = messageDateRaw > 0 ? (messageDateRaw < 1e12 ? messageDateRaw * 1000 : messageDateRaw) : 0;
      const sourceMessageId = Number(message.id) || 0;
      const messageTags = tagIndex && String(message.message || '').includes('#')
        ? tagIndex.parseTagsFromText(String(message.message || '')) : [];
      for (const link of extractTelegraphLinks(message)) {
        if (tagIndex) tagIndex.ensureIndexed(link, messageTags);
        const linkKey = skipLinkKey(link);
        if (seen.has(link) || (linkKey && seenKeys.has(linkKey))) continue;
        seen.add(link);
        if (linkKey) seenKeys.add(linkKey);
        if (doneUrls.has(link) || (linkKey && doneKeys.has(linkKey))) continue;
        if (invalidUrls.has(link) || (linkKey && invalidKeys.has(linkKey))) {
          ignoredInvalid++;
          continue;
        }
        entries.push({ url: link, sourceDate: sourceDate, sourceMessageId: sourceMessageId, owner: owner, existingStatus: existingStatus.get(link) || '' });
      }
    }
    read += messages.length;
    if (onProgress) onProgress(read, entries.length);
    if (messages.length < 100) break;
    offsetId = messages[messages.length - 1].id;
    if (!offsetId) break;
  }
  entries.ignoredInvalid = ignoredInvalid;
  return entries;
}

async function downloadOneLink(rawUrl, progress, meta) {
  if (isTelegraphLink(rawUrl)) return downloadTelegraphBook(rawUrl, progress, meta);
  let rowId = null;
  const owner = String((meta && meta.owner) || 'admin');
  try {
    const parsed = parseTelegramLink(rawUrl);
    const existing = db.prepare('SELECT id, status, dir, cover_file FROM tg_books WHERE source_url = ? AND owner = ?').get(String(rawUrl).trim(), owner);
    if (existing) {
      if (existing.status === 'done') throw jsonError('这个 Telegram 链接已经下载过', 409, 'TG_DUPLICATE');
      if (existing.dir) { try { fs.rmSync(existing.dir, { recursive: true, force: true }); } catch (e) {} }
      if (existing.cover_file) { try { fs.rmSync(existing.cover_file, { force: true }); } catch (e) {} }
      db.prepare('DELETE FROM tg_books WHERE id = ?').run(existing.id);
    }
    const tgClient = await getClient(owner);
    if (progress) progress({ message: '读取帖子…' });
    const post = await fetchPostMedia(tgClient, parsed);
    const title = (captionOf(post.anchor) || captionOf(post.media[0]) || ('Telegram ' + (parsed.username || parsed.chatId) + ' #' + parsed.messageId)).replace(/\s+/g, ' ').slice(0, 500);
    if (progress) progress({ title: title, total: post.media.length, pagesTotal: post.media.length });
    const now = Date.now();
    const insert = db.prepare(`INSERT INTO tg_books (source_url, owner, username, chat_id, message_id, title, caption, page_count, dir, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, '', 'downloading', ?, ?)`);
    const info = insert.run(String(rawUrl).trim(), owner, parsed.username || '', parsed.chatId || '', parsed.messageId, title, captionOf(post.anchor), now, now);
    rowId = Number(info.lastInsertRowid);
    const bookDir = path.join(root, String(rowId));
    fs.rmSync(bookDir, { recursive: true, force: true });
    fs.mkdirSync(bookDir, { recursive: true });
    db.prepare('UPDATE tg_books SET dir = ?, updated_at = ? WHERE id = ?').run(bookDir, Date.now(), rowId);
    for (let i = 0; i < post.media.length; i++) {
      if (progress) progress({ page: i + 1, message: '下载图片 ' + (i + 1) + ' / ' + post.media.length });
      const message = post.media[i];
      const file = path.join(bookDir, String(i + 1).padStart(3, '0') + imageExt(message));
      await tgClient.downloadMedia(message, { outputFile: file });
      if (!fs.existsSync(file) || fs.statSync(file).size === 0) throw jsonError('图片下载失败', 500, 'TG_DOWNLOAD');
    }
    const files = fs.readdirSync(bookDir).filter(function(n) { return /^(\d+)\.(?:jpe?g|png|webp|gif)$/i.test(n); }).sort();
    if (!files.length) throw jsonError('没有下载到图片', 500, 'TG_NO_IMAGES');
    const contentHash = telegraphContentHash(bookDir);
    if (hasDuplicateTelegramContent(owner, files.length, contentHash, rowId)) {
      const discardedId = rowId;
      rowId = null;
      try { fs.rmSync(bookDir, { recursive: true, force: true }); } catch (e) {}
      try { db.prepare('DELETE FROM tg_books WHERE id = ?').run(discardedId); } catch (e) {}
      throw jsonError('图片内容与已有 TG 本子完全相同，已跳过转载重复', 409, 'TG_DUPLICATE_CONTENT');
    }
    const coverSource = path.join(bookDir, files[0]);
    const coverTarget = path.join(coverRoot, String(rowId) + path.extname(coverSource).toLowerCase());
    fs.copyFileSync(coverSource, coverTarget);
    db.prepare('UPDATE tg_books SET page_count = ?, cover_file = ?, status = ?, error = NULL, content_hash = ?, updated_at = ? WHERE id = ?')
      .run(files.length, coverTarget, 'done', contentHash, Date.now(), rowId);
    return { id: rowId, title: title, count: files.length };
  } catch (err) {
    if (rowId) {
      try { db.prepare('UPDATE tg_books SET status = ?, error = ?, updated_at = ? WHERE id = ?').run('error', String(err.message || err), Date.now(), rowId); } catch (e) {}
    }
    throw err;
  }
}

function classifyScanFailure(err, rawUrl, hadPriorError) {
  if (!err) return { localAbort: false, markInvalid: false, reason: '' };
  const code = String(err.code || '');
  const raw = String((err && (err.errorMessage || err.message)) || '');
  if (
    code === 'TG_NOT_LOGGED_IN' ||
    code === 'TG_FLOOD' ||
    /FLOOD_WAIT|AUTH_KEY_UNREGISTERED|SESSION_REVOKED|AUTH_KEY_DUPLICATED|USER_DEACTIVATED/i.test(raw) ||
    /Failed to connect to (?:127\.0\.0\.1|localhost)\b|Could not resolve proxy/i.test(raw)
  ) {
    return { localAbort: true, markInvalid: false, reason: 'local_abort' };
  }
  if (code === 'TG_DUPLICATE' || code === 'TG_DUPLICATE_CONTENT') {
    return { localAbort: false, markInvalid: true, reason: 'duplicate' };
  }
  if (['TG_TELEGRAPH_NO_IMAGES', 'TG_NO_IMAGES', 'TG_MESSAGE_NOT_FOUND', 'TG_BAD_LINK', 'TG_INVITE', 'TG_SOURCE_UNAVAILABLE'].includes(code)) {
    return { localAbort: false, markInvalid: true, reason: 'dead_source' };
  }
  if (/USERNAME_NOT_OCCUPIED|USERNAME_INVALID|No user has|CHANNEL_PRIVATE|CHANNEL_INVALID|CHAT_ADMIN_REQUIRED|USER_BANNED_IN_CHANNEL|PEER_ID_INVALID|MESSAGE_ID_INVALID|MSG_ID_INVALID|message not found/i.test(raw)) {
    return { localAbort: false, markInvalid: true, reason: 'dead_source' };
  }
  const httpMatch = raw.match(/returned error:\s*(\d{3})/i) || raw.match(/\bHTTP\s+(\d{3})\b/i);
  if (httpMatch) {
    const status = Number(httpMatch[1]);
    if (status >= 400 && status !== 429) {
      return { localAbort: false, markInvalid: true, reason: 'dead_source' };
    }
  }
  const urlMatches = raw.match(/https?:\/\/[^\s'"]+/gi) || [];
  const lastUrl = urlMatches.length ? urlMatches[urlMatches.length - 1] : '';
  if (lastUrl && !isTelegraphLink(lastUrl) && /curl:\s*\((?:6|7|22|28|35|52|56)\)|timed? out|SSL\/TLS|Could not resolve host|Empty reply/i.test(raw)) {
    return { localAbort: false, markInvalid: true, reason: 'dead_source' };
  }
  if (hadPriorError) {
    return { localAbort: false, markInvalid: true, reason: 'dead_source' };
  }
  return { localAbort: false, markInvalid: false, reason: 'transient' };
}

function startBatch(urls, scanMode, owner) {
  importing = true;
  job = {
    state: 'running', mode: scanMode ? 'scan' : 'import', url: '', title: '',
    page: 0, total: urls.length, pagesTotal: 0, processed: 0, downloaded: 0,
    skipped: 0, failed: 0, invalidMarked: 0, ignoredInvalid: 0,
    message: scanMode ? '扫描已保存的消息…' : '连接 Telegram…',
    error: '', startedAt: Date.now(), finishedAt: 0, owner: owner,
  };
  (async function() {
    try {
      let links = (urls || []).map(function(item) {
        return typeof item === 'string' ? { url: item, sourceDate: 0, sourceMessageId: 0, owner: owner } : item;
      });
      if (scanMode) {
        links = await scanSavedLinks(function(read, found) {
          job.message = '扫描收藏：已读 ' + read + ' 条，待处理 ' + found + ' 个链接…';
        }, owner);
        job.ignoredInvalid = Number(links.ignoredInvalid) || 0;
        job.total = links.length;
        const retryCount = links.filter(function(item) { return !!item.existingStatus; }).length;
        if (links.length) {
          job.message = '扫描完成：待处理 ' + links.length + ' 个（新链接 ' + (links.length - retryCount) + ' 个' + (retryCount ? '，上次失败/未完成 ' + retryCount + ' 个' : '') + (job.ignoredInvalid ? '，已忽略失效 ' + job.ignoredInvalid + ' 个' : '') + '）';
        }
      }
      if (!links.length) {
        job.state = 'done';
        job.message = scanMode
          ? ('收藏里没有新的 Telegram 链接' + (job.ignoredInvalid ? '（已自动跳过 ' + job.ignoredInvalid + ' 个已标记失效/重复链接）' : ''))
          : '没有可下载的链接';
        job.finishedAt = Date.now();
        return;
      }
      for (let i = 0; i < links.length; i++) {
        const entry = links[i];
        job.url = entry.url;
        job.message = '处理 ' + (i + 1) + ' / ' + links.length;
        try {
          const result = await downloadOneLink(entry.url, function(p) {
            if (p.message) job.message = p.message;
            if (p.title) job.title = p.title;
            if (p.page != null) job.page = p.page;
            if (p.pagesTotal != null) job.pagesTotal = p.pagesTotal;
          }, entry);
          job.downloaded++;
          job.title = result.title;
          job.pagesTotal = result.count;
        } catch (err) {
          const friendlyMsg = telegramImportError(err).message;
          const cls = classifyScanFailure(err, entry.url, entry.existingStatus === 'error');
          if (cls.localAbort) {
            job.failed++;
            job.error = friendlyMsg;
            break;
          } else if (cls.markInvalid) {
            markSkippedLink(owner, entry.url, cls.reason, friendlyMsg);
            if (scanMode) {
              job.skipped++;
              if (cls.reason !== 'duplicate') job.invalidMarked++;
            } else {
              job.failed++;
              job.error = friendlyMsg + (cls.reason !== 'duplicate' ? '（已标记失效，后续扫描将自动跳过）' : '');
            }
          } else {
            job.failed++;
            job.error = friendlyMsg;
          }
        }
        job.processed = i + 1;
      }
      if (scanMode) {
        job.state = job.failed === 0 ? 'done' : 'error';
        job.message = job.state === 'done'
          ? ('扫描完成：新增 ' + job.downloaded + ' 本' + (job.invalidMarked ? '，标记失效 ' + job.invalidMarked + ' 个（后续自动跳过）' : '') + (job.ignoredInvalid ? '，已忽略历史失效 ' + job.ignoredInvalid + ' 个' : ''))
          : ('下载失败：' + (job.error || '部分链接失败') + (job.downloaded ? '（已完成 ' + job.downloaded + ' 本）' : ''));
      } else {
        job.state = job.downloaded ? 'done' : (job.skipped && !job.failed ? 'done' : 'error');
        job.message = job.state === 'done'
          ? '完成：下载 ' + job.downloaded + ' 个，跳过 ' + job.skipped + ' 个' + (job.failed ? '，失败 ' + job.failed + ' 个' : '')
          : '下载失败：' + (job.error || '没有可用链接');
      }
      job.finishedAt = Date.now();
    } catch (err) {
      job.state = 'error';
      job.error = telegramImportError(err).message;
      job.message = job.error;
      job.finishedAt = Date.now();
    } finally {
      importing = false;
    }
  })();
  return job;
}

function runImport(rawUrl, owner) {
  unmarkSkippedLink(owner, rawUrl);
  return startBatch([rawUrl], false, owner);
}

function idleTelegramJob() {
  return { state: 'idle', mode: '', url: '', title: '', page: 0, total: 0, pagesTotal: 0, processed: 0, downloaded: 0, skipped: 0, failed: 0, invalidMarked: 0, ignoredInvalid: 0, message: '', error: '', startedAt: 0, finishedAt: 0 };
}
function telegramJobFor(owner) {
  if (!job || !job.owner || job.owner === owner) return job;
  if (importing) {
    return Object.assign(idleTelegramJob(), {
      state: 'running', message: '另一个账号正在执行 Telegram 任务，请稍候…', startedAt: job.startedAt,
    });
  }
  return idleTelegramJob();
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
    'Cache-Control': cache || 'private, max-age=604800',
    'Access-Control-Allow-Origin': '*',
  });
  fs.createReadStream(file).pipe(res);
}

async function handle(req, res, url) {
  try {
    const p = url.pathname;
    const ctx = requestContext(req);
    if (req.method === 'GET' && p === '/api/telegram/books') return sendJson(res, 200, { books: listBooks(ctx.owner) });
    if (req.method === 'GET' && p === '/api/telegram/status') {
      const loggedIn = loginReady(ctx.owner);
      const cfg = loginConfig(ctx.owner);
      const pending = telegramLoginPending.get(ctx.owner);
      return sendJson(res, 200, {
        loggedIn, importing: importing, job: telegramJobFor(ctx.owner),
        root: ctx.admin ? root : '', coverRoot: ctx.admin ? coverRoot : '',
        hint: loggedIn ? '' : '请在页面填写 Telegram API ID / API Hash 并完成手机号验证',
        loginStage: pending ? pending.stage : '',
        hasApiConfig: !!(cfg.apiId && cfg.apiHash),
      });
    }
    if (req.method === 'POST' && p === '/api/telegram/login/start') {
      return sendJson(res, 200, await startTelegramLogin(await readBody(req), ctx.owner));
    }
    if (req.method === 'POST' && p === '/api/telegram/login/verify') {
      return sendJson(res, 200, await verifyTelegramLogin(await readBody(req), ctx.owner));
    }
    if (req.method === 'POST' && p === '/api/telegram/login/cancel') {
      await cancelTelegramLogin(ctx.owner);
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/telegram/import') {
      if (importing) throw jsonError('已有 Telegram 下载任务进行中', 409, 'TG_BUSY');
      const body = await readBody(req);
      const link = String(body.url || '').trim();
      if (!link) throw jsonError('请填写 Telegram 帖子链接', 400, 'TG_BAD_LINK');
      runImport(link, ctx.owner);
      return sendJson(res, 202, { ok: true, job: job });
    }
    if (req.method === 'POST' && p === '/api/telegram/scan-saved') {
      if (importing) throw jsonError('已有 Telegram 下载任务进行中', 409, 'TG_BUSY');
      startBatch([], true, ctx.owner);
      return sendJson(res, 202, { ok: true, job: job });
    }
    let m = p.match(/^\/api\/telegram\/books\/(\d+)$/);
    if (req.method === 'GET' && m) {
      const row = findBook(Number(m[1]), ctx.owner);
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
      const row = findBook(Number(m[1]), ctx.owner);
      if (!row || !row.cover_file) throw jsonError('封面不存在', 404, 'TG_COVER_NOT_FOUND');
      return sendFile(res, row.cover_file);
    }
    m = p.match(/^\/api\/telegram\/books\/(\d+)\/page\/(\d+)$/);
    if (req.method === 'GET' && m) {
      const row = findBook(Number(m[1]), ctx.owner);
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

module.exports = { handle, classifyScanFailure, skipLinkKey };
