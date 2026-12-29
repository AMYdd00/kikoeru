'use strict';

// Local doujinshi bookshelf + nhentai favourites sync (owned by books-service.js:28902).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const {
  encryptSecret,
  decryptSecret,
  httpError,
  verifyRequestContext,
  readJsonBody,
  sendJson,
  safeSendFile,
  pruneSymlinksInDir,
  safeCurlDownload,
  openSqlite,
} = require('./http-common');

const execFileAsync = promisify(execFile);
const BASE = __dirname;
const appConfig = JSON.parse(fs.readFileSync(path.join(BASE, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
const dataDir = path.dirname(appConfig.dbPath || path.join(BASE, 'kikoeru.sqlite'));
const dbPath = appConfig.bookDbPath || path.join(dataDir, 'books.sqlite3');
const db = openSqlite(dbPath);

db.exec(`
  CREATE TABLE IF NOT EXISTS books (
    id INTEGER NOT NULL,
    owner TEXT NOT NULL DEFAULT 'admin',
    media_id TEXT,
    title_en TEXT NOT NULL DEFAULT '',
    title_ja TEXT,
    title_pretty TEXT NOT NULL DEFAULT '',
    num_pages INTEGER NOT NULL DEFAULT 0,
    num_favorites INTEGER NOT NULL DEFAULT 0,
    tags_json TEXT NOT NULL DEFAULT '[]',
    favorite_rank INTEGER,
    in_favorites INTEGER NOT NULL DEFAULT 1,
    cover_path TEXT,
    cover_file TEXT,
    zip_file TEXT,
    extract_dir TEXT,
    page_files_json TEXT NOT NULL DEFAULT '[]',
    download_state TEXT NOT NULL DEFAULT 'none',
    download_error TEXT,
    manual_added INTEGER NOT NULL DEFAULT 0,
    upload_date INTEGER,
    synced_at INTEGER,
    meta_json TEXT,
    PRIMARY KEY (owner, id)
  );
  CREATE TABLE IF NOT EXISTS book_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS book_user_settings (
    owner TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY (owner, key)
  );
`);

{
  let columns = db.prepare('PRAGMA table_info(books)').all();
  if (!columns.some(function(c) { return c.name === 'owner'; })) {
    db.exec("ALTER TABLE books ADD COLUMN owner TEXT NOT NULL DEFAULT 'admin'");
    columns = db.prepare('PRAGMA table_info(books)').all();
  }
  const pkNames = columns.filter(function(c) { return c.pk > 0; }).map(function(c) { return c.name; });
  if (!(pkNames.length === 2 && pkNames.includes('owner') && pkNames.includes('id'))) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec('ALTER TABLE books RENAME TO books_old_owner_migration');
      db.exec(`
        CREATE TABLE books (
          id INTEGER NOT NULL,
          owner TEXT NOT NULL DEFAULT 'admin',
          media_id TEXT,
          title_en TEXT NOT NULL DEFAULT '',
          title_ja TEXT,
          title_pretty TEXT NOT NULL DEFAULT '',
          num_pages INTEGER NOT NULL DEFAULT 0,
          num_favorites INTEGER NOT NULL DEFAULT 0,
          tags_json TEXT NOT NULL DEFAULT '[]',
          favorite_rank INTEGER,
          in_favorites INTEGER NOT NULL DEFAULT 1,
          cover_path TEXT,
          cover_file TEXT,
          zip_file TEXT,
          extract_dir TEXT,
          page_files_json TEXT NOT NULL DEFAULT '[]',
          download_state TEXT NOT NULL DEFAULT 'none',
          download_error TEXT,
          manual_added INTEGER NOT NULL DEFAULT 0,
          upload_date INTEGER,
          synced_at INTEGER,
          meta_json TEXT,
          PRIMARY KEY (owner, id)
        )
      `);
      db.exec(`
        INSERT INTO books (id, owner, media_id, title_en, title_ja, title_pretty, num_pages, num_favorites,
          tags_json, favorite_rank, in_favorites, cover_path, cover_file, zip_file, extract_dir,
          page_files_json, download_state, download_error, upload_date, synced_at, meta_json)
        SELECT id, owner, media_id, title_en, title_ja, title_pretty, num_pages, num_favorites,
          tags_json, favorite_rank, in_favorites, cover_path, cover_file, zip_file, extract_dir,
          page_files_json, download_state, download_error, upload_date, synced_at, meta_json
        FROM books_old_owner_migration
      `);
      db.exec('DROP TABLE books_old_owner_migration');
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch (_) {}
      throw e;
    }
  }
  columns = db.prepare('PRAGMA table_info(books)').all();
  if (!columns.some(function(c) { return c.name === 'manual_added'; })) {
    db.exec('ALTER TABLE books ADD COLUMN manual_added INTEGER NOT NULL DEFAULT 0');
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_books_owner_fav ON books(owner, in_favorites, manual_added, favorite_rank, id DESC);
    CREATE INDEX IF NOT EXISTS idx_books_owner_upload ON books(owner, upload_date DESC, id DESC);
  `);
}

const proxySecret = String(appConfig.helperProxySecret || '');
function jsonError(message, status = 400, code = 'BOOK_ERROR') {
  return httpError(status, code, message);
}

const FIXED_BOOK_ROOT = appConfig.bookRoot || path.join(dataDir, 'books');
const FIXED_COVER_ROOT = appConfig.coverRoot || path.join(FIXED_BOOK_ROOT, 'covers');
const FIXED_NHENTAI_BASE = String(appConfig.nhentaiBase || 'https://nhentai.net/api/v2').replace(/\/+$/, '');
const FIXED_THUMB_BASE = String(appConfig.nhentaiThumbBase || 'https://t1.nhentai.net').replace(/\/+$/, '');

const defaults = {
  apiKey: appConfig.nhentaiApiKey || '',
  userToken: appConfig.nhentaiUserToken || '',
  proxy: appConfig.nhentaiProxy || '',
  autoDownload: appConfig.bookAutoDownload !== false,
};

for (const [key, value] of Object.entries(defaults)) {
  const row = db.prepare('SELECT value FROM book_settings WHERE key = ?').get(key);
  const isSecret = key === 'apiKey' || key === 'userToken';
  if (!row) {
    const valStr = isSecret ? encryptSecret(String(value || '')) : String(value);
    db.prepare('INSERT INTO book_settings (key, value) VALUES (?, ?)').run(key, valStr);
  } else if (isSecret && row.value && !String(row.value).startsWith('enc:v1:')) {
    db.prepare('UPDATE book_settings SET value = ? WHERE key = ?').run(encryptSecret(row.value), key);
  }
}

// Encrypt any existing plaintext per-user credentials at rest
{
  const userSecretRows = db.prepare("SELECT owner, key, value FROM book_user_settings WHERE key IN ('apiKey', 'userToken')").all();
  for (const r of userSecretRows) {
    if (r && r.value && !String(r.value).startsWith('enc:v1:')) {
      db.prepare('UPDATE book_user_settings SET value = ? WHERE owner = ? AND key = ?').run(encryptSecret(r.value), r.owner, r.key);
    }
  }
  try { db.exec('PRAGMA wal_checkpoint(PASSIVE);'); } catch (_) {}
}

const secretKeys = new Set(['apiKey', 'userToken']);
const perUserSettingKeys = new Set(['apiKey', 'userToken', 'autoDownload']);

function setting(key, owner) {
  let raw = '';
  if (perUserSettingKeys.has(key) && owner) {
    const userRow = db.prepare('SELECT value FROM book_user_settings WHERE owner = ? AND key = ?').get(owner, key);
    if (userRow) {
      raw = userRow.value;
    } else if (owner !== 'admin') {
      return key === 'autoDownload' ? 'true' : '';
    }
  }
  if (!raw) {
    const row = db.prepare('SELECT value FROM book_settings WHERE key = ?').get(key);
    raw = row ? row.value : '';
  }
  return secretKeys.has(key) ? decryptSecret(raw) : raw;
}

function setSetting(key, value, owner) {
  const stored = secretKeys.has(key) ? encryptSecret(String(value || '')) : String(value);
  if (perUserSettingKeys.has(key) && owner) {
    db.prepare('INSERT INTO book_user_settings (owner, key, value) VALUES (?, ?, ?) ON CONFLICT(owner, key) DO UPDATE SET value = excluded.value').run(owner, key, stored);
    return;
  }
  db.prepare('INSERT INTO book_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, stored);
}

function validateProxyUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  let u;
  try { u = new URL(s); } catch (e) { throw jsonError('代理地址格式无效', 400, 'BAD_PROXY'); }
  if (!['http:', 'https:', 'socks5:', 'socks5h:', 'socks4:'].includes(u.protocol)) {
    throw jsonError('不支持的代理协议: ' + u.protocol, 400, 'BAD_PROXY');
  }
  return s;
}

function setGlobalProxy(raw) {
  const clean = validateProxyUrl(raw);
  db.prepare("INSERT INTO book_settings (key, value) VALUES ('proxy', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(clean);
}

function bookRoot() {
  fs.mkdirSync(FIXED_BOOK_ROOT, { recursive: true });
  return FIXED_BOOK_ROOT;
}

function mediaDirs() {
  const root = bookRoot();
  const dirs = {
    zip: path.join(root, 'zips'),
    extract: path.join(root, 'extracted'),
    cover: FIXED_COVER_ROOT,
  };
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });
  return dirs;
}

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

const apiIntervalMs = Math.max(500, Number(appConfig.nhentaiApiIntervalMs) || 2000);
let apiChain = Promise.resolve();
let apiLastAt = 0;
let apiBlockedUntil = 0;
async function apiSlot() {
  const task = async () => {
    const wait = Math.max(0, apiLastAt + apiIntervalMs - Date.now(), apiBlockedUntil - Date.now());
    if (wait > 0) await sleep(wait);
    apiLastAt = Date.now();
  };
  const run = apiChain.then(task, task);
  apiChain = run.catch(() => {});
  await run;
}

function authHeader(owner) {
  const apiKey = setting('apiKey', owner).trim();
  if (apiKey) return 'Key ' + apiKey;
  const token = setting('userToken', owner).trim();
  if (token) return 'User ' + token;
  return '';
}
function apiBase() { return FIXED_NHENTAI_BASE; }
function getProxy() { return setting('proxy').trim(); }

async function curlJson(apiPath, options = {}, owner) {
  const auth = authHeader(owner);
  if (!auth) throw jsonError('还没有配置 nhentai API Key 或 User Token', 401, 'NH_AUTH_MISSING');
  const proxy = getProxy();
  for (let attempt = 0; ; attempt++) {
    await apiSlot();
    const args = [
      '-sS', '--proto', '=https', '--proto-redir', '=https',
      '-w', '\n__KIKOERU_HTTP__%{http_code}', '--max-time', String(options.timeout || 60),
    ];
    if (proxy) args.push('--proxy', proxy);
    args.push('-H', 'Accept: application/json', '-H', 'User-Agent: KikoeruBooks/1.0');
    args.push('-H', 'Authorization: ' + auth);
    if (options.method === 'POST') {
      args.push('-X', 'POST', '-H', 'Content-Type: application/json', '--data-binary', JSON.stringify(options.body || {}));
    }
    args.push('--', apiBase() + apiPath);
    let output;
    try {
      output = (await execFileAsync('curl.exe', args, { maxBuffer: 64 * 1024 * 1024, windowsHide: true })).stdout;
    } catch (err) {
      if (attempt < 2) { await sleep(1500 * (attempt + 1)); continue; }
      throw jsonError('无法连接 nhentai API：' + (err.message || 'curl 错误'), 502, 'NH_NETWORK');
    }
    const marker = '\n__KIKOERU_HTTP__';
    const at = output.lastIndexOf(marker);
    const status = at >= 0 ? Number(output.slice(at + marker.length).trim()) : 0;
    const bodyText = at >= 0 ? output.slice(0, at) : output;
    let body = null;
    try { body = bodyText ? JSON.parse(bodyText) : null; } catch (e) { body = null; }
    if (status === 429) {
      if (attempt < 7) {
        const wait = Math.min(120000, 8000 * Math.pow(2, attempt)) + Math.floor(Math.random() * 1000);
        apiBlockedUntil = Date.now() + wait;
        continue;
      }
      throw jsonError('nhentai API 限流，已自动重试 7 次仍失败，请稍后再试', 429, 'NH_RATE_LIMIT');
    }
    if (status === 401 || status === 403) throw jsonError('nhentai 认证失败，请检查 API Key / User Token', 401, 'NH_AUTH');
    if (status >= 400 || !body) throw jsonError('nhentai API 返回错误：HTTP ' + status, 502, 'NH_API');
    return body;
  }
}

function naturalCompare(a, b) {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

function collectImages(dir, base = dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    let lst;
    try { lst = fs.lstatSync(full); } catch (e) { continue; }
    if (lst.isSymbolicLink()) continue;
    if (lst.isDirectory()) collectImages(full, base, out);
    else if (lst.isFile() && /\.(?:jpe?g|png|webp|gif|avif|bmp)$/i.test(entry.name)) {
      out.push(path.relative(base, full));
    }
  }
  return out;
}

async function extractZip(zipPath, target) {
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(target, { recursive: true });
  await new Promise((resolve, reject) => {
    execFile('tar.exe', ['-xf', zipPath, '-C', target], { windowsHide: true }, err => {
      if (err) reject(jsonError('zip 解压失败：' + err.message, 500, 'ZIP_EXTRACT'));
      else resolve();
    });
  });
  const removedSymlinks = pruneSymlinksInDir(target);
  if (removedSymlinks > 0) {
    fs.rmSync(target, { recursive: true, force: true });
    throw jsonError('压缩包包含不安全的符号链接，已拒绝解压', 400, 'ZIP_UNSAFE_SYMLINK');
  }
}

function normalizeTags(detail) {
  const tags = Array.isArray(detail.tags) ? detail.tags : [];
  return tags.map(t => ({ name: t.name, slug: t.slug, type: t.type, url: t.url || '', count: t.count || 0 })).filter(t => t.name);
}
function tagsFromJson(text) {
  try { return JSON.parse(text || '[]'); } catch (e) { return []; }
}
function titleOf(detail) {
  const t = detail.title || {};
  return {
    en: t.english || detail.english_title || '',
    ja: t.japanese || detail.japanese_title || null,
    pretty: t.pretty || detail.english_title || '',
  };
}
function coverRemoteUrl(cover) {
  if (!cover || !cover.path) return '';
  if (/^https?:\/\//i.test(cover.path)) return cover.path;
  return FIXED_THUMB_BASE + '/' + String(cover.path).replace(/^\/+/, '');
}
function bookCoverUrl(book) {
  return '/api/books/' + book.id + '/cover';
}

const bookCols = `id, media_id, title_en, title_ja, title_pretty, num_pages, num_favorites,
  tags_json, favorite_rank, in_favorites, cover_file, download_state, zip_file, extract_dir,
  page_files_json, download_error, upload_date, synced_at`;
const listBookCols = `id, media_id, title_en, title_ja, title_pretty, num_pages, num_favorites,
  favorite_rank, in_favorites, cover_file, download_state, zip_file, page_files_json,
  download_error, upload_date, synced_at`;

function publicListBook(row) {
  const pf = row.page_files_json ? tagsFromJson(row.page_files_json) : [];
  const pageLen = pf.length;
  return {
    id: row.id,
    media_id: row.media_id,
    title: row.title_pretty || row.title_en || row.title_ja || String(row.id),
    title_en: row.title_en || '',
    title_ja: row.title_ja || '',
    num_pages: row.num_pages || pageLen || 0,
    num_favorites: row.num_favorites || 0,
    favorite_rank: row.favorite_rank,
    cover_url: bookCoverUrl(row),
    hasLocal: row.download_state === 'done' || !!row.zip_file,
    readable: pageLen > 0,
    pages: pageLen,
    download_state: row.download_state || 'none',
    download_error: row.download_error || '',
  };
}

function publicBook(row) {
  const pf = row.page_files_json ? tagsFromJson(row.page_files_json) : [];
  return {
    id: row.id,
    media_id: row.media_id,
    title: row.title_pretty || row.title_en || row.title_ja || String(row.id),
    title_en: row.title_en || '',
    title_ja: row.title_ja || '',
    num_pages: row.num_pages || 0,
    num_favorites: row.num_favorites || 0,
    tags: tagsFromJson(row.tags_json),
    favorite_rank: row.favorite_rank,
    cover_url: bookCoverUrl(row),
    hasLocal: row.download_state === 'done' || !!row.zip_file,
    readable: pf.length > 0,
    pages: pf.length,
    download_state: row.download_state || 'none',
    download_error: row.download_error || '',
  };
}

function ownerFilePrefix(owner) {
  if (!owner || owner === 'admin') return '';
  return crypto.createHash('sha1').update(String(owner)).digest('hex').slice(0, 12) + '--';
}

const tagsCacheByOwner = new Map();
function invalidateOwnerTagsCache(owner) {
  if (owner) tagsCacheByOwner.delete(owner);
  else tagsCacheByOwner.clear();
}

function upsertListBook(item, rank, owner) {
  db.prepare(`
    INSERT INTO books (id, owner, media_id, title_en, title_ja, title_pretty, num_pages, num_favorites,
      favorite_rank, in_favorites, synced_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
    ON CONFLICT(owner, id) DO UPDATE SET
      media_id = excluded.media_id,
      title_en = excluded.title_en,
      title_ja = excluded.title_ja,
      title_pretty = excluded.title_pretty,
      num_pages = excluded.num_pages,
      num_favorites = excluded.num_favorites,
      favorite_rank = excluded.favorite_rank,
      in_favorites = 1,
      synced_at = excluded.synced_at
  `).run(
    item.id, owner, String(item.media_id || ''), item.english_title || '', item.japanese_title || null,
    item.english_title || item.japanese_title || String(item.id), item.num_pages || 0,
    item.num_favorites || 0, rank, Date.now()
  );
  invalidateOwnerTagsCache(owner);
}

function upsertDetail(detail, listItem) {
  const t = titleOf(detail);
  const tags = normalizeTags(detail);
  const cover = detail.cover || {};
  const list = listItem || {};
  const owner = list.owner || 'admin';
  db.prepare(`
    INSERT INTO books (id, owner, media_id, title_en, title_ja, title_pretty, num_pages, num_favorites,
      tags_json, favorite_rank, in_favorites, cover_path, upload_date, synced_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
    ON CONFLICT(owner, id) DO UPDATE SET
      media_id = excluded.media_id,
      title_en = excluded.title_en,
      title_ja = excluded.title_ja,
      title_pretty = excluded.title_pretty,
      num_pages = excluded.num_pages,
      num_favorites = excluded.num_favorites,
      tags_json = excluded.tags_json,
      favorite_rank = COALESCE(books.favorite_rank, excluded.favorite_rank),
      in_favorites = 1,
      cover_path = excluded.cover_path,
      upload_date = excluded.upload_date,
      synced_at = excluded.synced_at
  `).run(
    detail.id, owner, String(detail.media_id || ''), t.en, t.ja, t.pretty || t.en,
    detail.num_pages || 0, detail.num_favorites || 0, JSON.stringify(tags),
    list.favorite_rank == null ? null : list.favorite_rank,
    cover.path || null, detail.upload_date || null, Date.now()
  );
  invalidateOwnerTagsCache(owner);
}

async function downloadZipFor(id, detail, skipDetail = false, owner, job) {
  owner = owner || 'admin';
  job = job || { downloadBytes: 0, downloadSpeed: 0 };
  const dirs = mediaDirs();
  let detailData = detail || null;
  if (!detailData && !skipDetail) detailData = await curlJson('/galleries/' + id, {}, owner);
  if (detailData) {
    const listRow = db.prepare('SELECT * FROM books WHERE id = ? AND owner = ?').get(id, owner);
    upsertDetail(detailData, listRow);
  }
  const download = await curlJson('/galleries/' + id + '/download?format=zip', { method: 'POST', timeout: 90 }, owner);
  if (!download || !download.url) throw jsonError('nhentai 没有返回下载地址', 502, 'NH_NO_DOWNLOAD_URL');
  const fileBase = ownerFilePrefix(owner) + id;
  const zipPath = path.join(dirs.zip, fileBase + '.zip');
  const tmpPath = zipPath + '.part';
  try { fs.rmSync(tmpPath, { force: true }); } catch (_) {}

  let speedLastBytes = 0;
  let speedLastAt = 0;
  let speedSmoothed = 0;
  const speedMonitor = setInterval(() => {
    try {
      const size = fs.existsSync(tmpPath) ? fs.statSync(tmpPath).size : 0;
      const now = Date.now();
      if (speedLastAt && now > speedLastAt && size > speedLastBytes) {
        const instant = (size - speedLastBytes) * 1000 / (now - speedLastAt);
        speedSmoothed = speedSmoothed ? (speedSmoothed * 0.6 + instant * 0.4) : instant;
      }
      speedLastBytes = size;
      speedLastAt = now;
      job.downloadBytes = size;
      job.downloadSpeed = speedSmoothed;
    } catch (e) {}
  }, 500);

  try {
    await safeCurlDownload(download.url, zipPath, {
      allowHttp: false,
      proxy: getProxy(),
      timeoutSec: 1800,
      retries: 3,
      retryDelaySec: 2,
      minBytes: 100,
      userAgent: 'KikoeruBooks/1.0',
    });
  } finally {
    clearInterval(speedMonitor);
    job.downloadSpeed = 0;
    try { fs.rmSync(tmpPath, { force: true }); } catch (_) {}
  }

  const extractDir = path.join(dirs.extract, fileBase);
  await extractZip(zipPath, extractDir);
  const pages = collectImages(extractDir).sort(naturalCompare);
  if (!pages.length) throw jsonError('压缩包里没有找到图片', 500, 'NH_NO_IMAGES');
  db.prepare('UPDATE books SET zip_file = ?, extract_dir = ?, page_files_json = ?, download_state = ?, download_error = NULL WHERE id = ? AND owner = ?')
    .run(zipPath, extractDir, JSON.stringify(pages), 'done', id, owner);
  return pages.length;
}

async function ensureCover(id, owner) {
  const dirs = mediaDirs();
  const row = db.prepare('SELECT owner, cover_path, cover_file FROM books WHERE id = ? AND owner = ?').get(id, owner);
  if (!row) throw jsonError('本子不存在', 404, 'BOOK_NOT_FOUND');
  if (row.cover_file && fs.existsSync(row.cover_file) && fs.statSync(row.cover_file).size > 64) return row.cover_file;
  if (!row.cover_path) {
    const detail = await curlJson('/galleries/' + id, {}, owner);
    upsertDetail(detail, db.prepare('SELECT * FROM books WHERE id = ? AND owner = ?').get(id, owner));
    return ensureCover(id, owner);
  }
  const url = /^https?:\/\//i.test(row.cover_path) ? row.cover_path : FIXED_THUMB_BASE + '/' + String(row.cover_path).replace(/^\/+/, '');
  const extMatch = row.cover_path.match(/\.[a-z0-9]+(?:[?#].*)?$/i);
  const ext = (extMatch ? extMatch[0].split('?')[0] : '.jpg').toLowerCase();
  const safeExt = /^\.(?:jpe?g|png|webp|gif|avif)$/.test(ext) ? ext : '.jpg';
  const target = path.join(dirs.cover, ownerFilePrefix(owner) + id + safeExt);
  await safeCurlDownload(url, target, {
    allowHttp: false,
    proxy: getProxy(),
    timeoutSec: 60,
    retries: 2,
    expectImage: true,
    userAgent: 'KikoeruBooks/1.0',
  });
  db.prepare('UPDATE books SET cover_file = ? WHERE id = ? AND owner = ?').run(target, id, owner);
  return target;
}

const syncJobs = new Map();
const syncRunningOwners = new Set();
const syncCancelledOwners = new Set();

function idleSyncJob() {
  return { state: 'idle', total: 0, processed: 0, downloaded: 0, failed: 0, current: '', message: '', error: '', lastError: '', downloadSpeed: 0, downloadBytes: 0, startedAt: 0, finishedAt: 0 };
}
function syncJobFor(owner) {
  return syncJobs.get(owner) || idleSyncJob();
}

async function syncFavorites(download, owner, job) {
  try {
    const apiKey = setting('apiKey', owner).trim();
    const token = setting('userToken', owner).trim();
    if (!apiKey && !token) throw jsonError('请先在设置里填写 nhentai API Key 或 User Token', 401, 'NH_AUTH_MISSING');
    const items = [];
    let page = 1;
    let pages = 1;
    do {
      const data = await curlJson('/favorites?page=' + page, { timeout: 60 }, owner);
      if (Array.isArray(data.result)) items.push(...data.result);
      pages = Number(data.num_pages) || 1;
      page++;
      job.message = '读取收藏夹 ' + Math.min(page - 1, pages) + '/' + pages;
    } while (page <= pages && page <= 400 && !syncCancelledOwners.has(owner));
    job.total = items.length;
    db.prepare('UPDATE books SET in_favorites = 0 WHERE owner = ?').run(owner);
    items.forEach((item, index) => upsertListBook(item, index + 1, owner));
    for (let i = 0; i < items.length; i++) {
      if (syncCancelledOwners.has(owner)) break;
      const item = items[i];
      job.current = item.english_title || item.japanese_title || String(item.id);
      job.message = '同步元数据 ' + (i + 1) + ' / ' + items.length;
      try {
        const existing = db.prepare('SELECT tags_json, cover_path, cover_file FROM books WHERE id = ? AND owner = ?').get(item.id, owner);
        const hasMeta = existing && tagsFromJson(existing.tags_json).length > 0;
        let detail = null;
        if (!hasMeta) {
          detail = await curlJson('/galleries/' + item.id, { timeout: 60 }, owner);
          upsertDetail(detail, { favorite_rank: i + 1, owner: owner });
        }
        try { await ensureCover(item.id, owner); } catch (e) {}
        if (download) {
          const row = db.prepare('SELECT zip_file FROM books WHERE id = ? AND owner = ?').get(item.id, owner);
          if (!row || !row.zip_file || !fs.existsSync(row.zip_file)) {
            job.message = '下载本子 ' + (i + 1) + ' / ' + items.length;
            db.prepare('UPDATE books SET download_state = ? WHERE id = ? AND owner = ?').run('downloading', item.id, owner);
            await downloadZipFor(item.id, detail, !detail, owner, job);
            job.downloaded++;
          }
        }
      } catch (err) {
        job.failed++;
        job.lastError = String(err.message || err);
        db.prepare('UPDATE books SET download_state = ?, download_error = ? WHERE id = ? AND owner = ?').run('error', String(err.message || err), item.id, owner);
      }
      job.processed = i + 1;
    }
    job.state = syncCancelledOwners.has(owner) ? 'cancelled' : 'done';
    job.message = syncCancelledOwners.has(owner) ? '已取消同步' : '收藏同步完成';
    job.finishedAt = Date.now();
  } catch (err) {
    job.state = 'error';
    job.error = String(err.message || err);
    job.message = job.error;
    job.finishedAt = Date.now();
  } finally {
    invalidateOwnerTagsCache(owner);
    syncRunningOwners.delete(owner);
    syncCancelledOwners.delete(owner);
  }
}

const ALIAS_TTL_MS = 5 * 60 * 1000;
let bookSearchAliases = null;
let bookSearchAliasesAt = 0;

function normalizeBookSearchText(value) {
  return String(value || '').normalize('NFKC').trim().toLowerCase();
}

function loadBookSearchAliases() {
  const now = Date.now();
  if (bookSearchAliases && now - bookSearchAliasesAt < ALIAS_TTL_MS) return bookSearchAliases;
  const result = {
    variantToCanonical: new Map(), canonicalVariants: new Map(),
    zhByTranslated: new Map(), zhBySource: new Map(),
  };
  let ok = true;
  try {
    const doc = JSON.parse(fs.readFileSync(path.join(BASE, 'tag-aliases.json'), 'utf8').replace(/^\uFEFF/, ''));
    for (const [canonical, variants] of Object.entries(doc)) {
      const all = new Set([canonical]);
      for (const variant of (variants || [])) {
        const key = normalizeBookSearchText(variant);
        if (!key) continue;
        result.variantToCanonical.set(key, canonical);
        all.add(variant);
      }
      result.canonicalVariants.set(canonical, Array.from(all));
    }
  } catch (e) {
    ok = false;
    console.warn('[books] failed to read tag-aliases.json:', e.message);
  }
  let zdb = null;
  try {
    const zhPath = appConfig.zhCachePath || path.join(dataDir, 'zh-cache.sqlite3');
    if (fs.existsSync(zhPath)) {
      zdb = openSqlite(zhPath, { readOnly: true });
      for (const row of zdb.prepare('SELECT source, translated FROM zh_text').all()) {
        const source = normalizeBookSearchText(row.source);
        const translated = normalizeBookSearchText(row.translated);
        if (!source || !translated) continue;
        if (!result.zhBySource.has(source)) result.zhBySource.set(source, []);
        result.zhBySource.get(source).push(String(row.translated));
        if (!result.zhByTranslated.has(translated)) result.zhByTranslated.set(translated, []);
        result.zhByTranslated.get(translated).push(String(row.source));
      }
    }
  } catch (e) {
    ok = false;
    console.warn('[books] failed to read zh-cache.sqlite3:', e.message);
  } finally {
    try { if (zdb) zdb.close(); } catch (_) {}
  }
  if (ok || !bookSearchAliases) {
    bookSearchAliases = result;
    if (ok) bookSearchAliasesAt = now;
  }
  return bookSearchAliases;
}

function expandBookSearchTerms(q) {
  const terms = new Set();
  const add = function(value) {
    const text = String(value || '').trim();
    if (text) terms.add(text);
    const normalized = normalizeBookSearchText(text);
    if (normalized) terms.add(normalized);
  };
  add(q);
  const needle = normalizeBookSearchText(q).replace(/^#+/, '');
  add(needle);
  const aliases = loadBookSearchAliases();
  const canonical = aliases.variantToCanonical.get(needle);
  if (canonical) {
    for (const variant of (aliases.canonicalVariants.get(canonical) || [])) add(variant);
  }
  for (const translated of (aliases.zhByTranslated.get(needle) || [])) add(translated);
  for (const source of (aliases.zhBySource.get(needle) || [])) add(source);
  return Array.from(terms).slice(0, 32);
}

function escapeSqlLike(str) {
  return String(str || '').replace(/[\\%_]/g, '\\$&');
}

function bookSortSql(order, sort) {
  const dir = sort === 'asc' ? 'ASC' : 'DESC';
  switch (order) {
    case 'num_pages':
      return 'num_pages ' + dir + ', id DESC';
    case 'title':
      return "COALESCE(NULLIF(title_pretty, ''), NULLIF(title_en, ''), title_ja) COLLATE NOCASE " + dir + ', id DESC';
    case 'upload_date':
      return 'upload_date IS NULL, upload_date ' + dir + ', id DESC';
    case 'synced_at':
      return 'synced_at IS NULL, synced_at ' + dir + ', id DESC';
    case 'id':
      return 'id ' + dir;
    case 'favorite':
    default:
      return 'favorite_rank IS NULL, favorite_rank ' + dir + ', id DESC';
  }
}

function listBooks(url, owner) {
  const q = String(url.searchParams.get('q') || '').trim();
  const tag = String(url.searchParams.get('tag') || '').trim();
  const offset = Math.max(0, Number(url.searchParams.get('offset') || 0));
  const limit = Math.max(1, Math.min(100, Number(url.searchParams.get('limit') || 40)));
  const where = ['owner = ?', '(in_favorites = 1 OR manual_added = 1)'];
  const params = [owner];
  if (q) {
    const searchTerms = expandBookSearchTerms(q);
    const clauses = [];
    for (const term of searchTerms) {
      clauses.push("(title_pretty LIKE ? ESCAPE '\\' OR title_en LIKE ? ESCAPE '\\' OR title_ja LIKE ? ESCAPE '\\' OR tags_json LIKE ? ESCAPE '\\')");
      const like = '%' + escapeSqlLike(term) + '%';
      params.push(like, like, like, like);
    }
    where.push('(' + clauses.join(' OR ') + ')');
  }
  if (tag) {
    where.push("tags_json LIKE ? ESCAPE '\\'");
    params.push('%"slug":"' + escapeSqlLike(tag.replace(/"/g, '')) + '"%');
  }
  const order = String(url.searchParams.get('order') || 'favorite');
  const sortParam = String(url.searchParams.get('sort') || '').toLowerCase();
  const sort = sortParam === 'asc' || sortParam === 'desc' ? sortParam : (order === 'favorite' ? 'asc' : 'desc');
  const orderSql = bookSortSql(order, sort);
  const total = db.prepare('SELECT COUNT(*) AS n FROM books WHERE ' + where.join(' AND ')).get(...params).n;
  const rows = db.prepare('SELECT ' + listBookCols + ' FROM books WHERE ' + where.join(' AND ') + ' ORDER BY ' + orderSql + ' LIMIT ? OFFSET ?').all(...params, limit, offset);
  return { books: rows.map(publicListBook), total, offset, limit };
}

function allTags(owner) {
  const cached = tagsCacheByOwner.get(owner);
  if (cached && Date.now() - cached.at < 60000) return cached.tags;
  const counts = new Map();
  for (const row of db.prepare('SELECT tags_json FROM books WHERE owner = ? AND (in_favorites = 1 OR manual_added = 1)').all(owner)) {
    for (const tag of tagsFromJson(row.tags_json)) {
      if (!tag || !tag.slug) continue;
      const key = tag.type + ':' + tag.slug;
      const entry = counts.get(key) || { name: tag.name, slug: tag.slug, type: tag.type, count: 0 };
      entry.count++;
      counts.set(key, entry);
    }
  }
  const tags = Array.from(counts.values()).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  tagsCacheByOwner.set(owner, { at: Date.now(), tags });
  return tags;
}

function parseNhentaiQuery(raw) {
  let value = String(raw || '').trim();
  if (!value) return 0;
  let match = value.match(/^#?\s*(\d+)$/);
  if (match) return Number(match[1]);
  match = value.match(/^(?:g|gallery)\/(\d+)(?:[/?#]|$)/i);
  if (match) return Number(match[1]);
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = 'https://' + value;
  try {
    const u = new URL(value);
    if (!/^(?:www\.)?nhentai\.net$/i.test(u.hostname)) return 0;
    match = u.pathname.match(/\/g\/(\d+)(?:\/|$)/i);
    return match ? Number(match[1]) : 0;
  } catch (e) { return 0; }
}

async function fetchGalleryForImport(raw, owner) {
  const id = parseNhentaiQuery(raw);
  if (!id || !Number.isSafeInteger(id)) throw jsonError('请输入 nhentai 本子号或链接', 400, 'NH_BAD_QUERY');
  try {
    return await curlJson('/galleries/' + id, { timeout: 60 }, owner);
  } catch (err) {
    if (err && err.code === 'NH_API' && /HTTP 404/.test(String(err.message || ''))) {
      throw jsonError('没有找到这个 nhentai 本子', 404, 'NH_NOT_FOUND');
    }
    throw err;
  }
}

async function lookupNhentaiBook(raw, owner) {
  const detail = await fetchGalleryForImport(raw, owner);
  const id = Number(detail.id) || parseNhentaiQuery(raw);
  const title = titleOf(detail);
  const row = db.prepare('SELECT in_favorites, manual_added, download_state, page_files_json, favorite_rank FROM books WHERE id = ? AND owner = ?').get(id, owner);
  const inLibrary = !!(row && (row.in_favorites === 1 || row.manual_added === 1));
  return {
    id,
    media_id: String(detail.media_id || ''),
    title: title.pretty || title.en || title.ja || String(id),
    title_en: title.en,
    title_ja: title.ja,
    num_pages: detail.num_pages || 0,
    num_favorites: detail.num_favorites || 0,
    tags: normalizeTags(detail),
    cover_url: coverRemoteUrl(detail.cover || {}),
    inLibrary,
    readable: !!(row && row.download_state === 'done' && tagsFromJson(row.page_files_json).length > 0),
    download_state: row ? row.download_state : 'none',
    favorite_rank: row ? row.favorite_rank : null,
  };
}

async function importNhentaiBook(raw, owner) {
  const detail = await fetchGalleryForImport(raw, owner);
  const id = Number(detail.id) || parseNhentaiQuery(raw);
  upsertDetail(detail, { owner, favorite_rank: null });
  db.prepare('UPDATE books SET manual_added = 1 WHERE id = ? AND owner = ?').run(id, owner);
  const result = await downloadBook(id, owner);
  const row = db.prepare('SELECT ' + bookCols + ' FROM books WHERE id = ? AND owner = ?').get(id, owner);
  return { ok: true, pages: result.pages, book: publicBook(row) };
}

async function downloadBook(id, owner) {
  const row = db.prepare('SELECT * FROM books WHERE id = ? AND owner = ?').get(id, owner);
  if (!row) throw jsonError('本子不存在', 404, 'BOOK_NOT_FOUND');
  try {
    db.prepare('UPDATE books SET download_state = ?, download_error = NULL WHERE id = ? AND owner = ?').run('downloading', id, owner);
    const detail = tagsFromJson(row.tags_json).length ? null : await curlJson('/galleries/' + id, {}, owner);
    const pages = await downloadZipFor(id, detail, !detail, owner);
    return { ok: true, pages };
  } catch (err) {
    db.prepare('UPDATE books SET download_state = ?, download_error = ? WHERE id = ? AND owner = ?').run('error', String(err.message || err), id, owner);
    throw err;
  }
}

async function handle(req, res, url) {
  try {
    const p = url.pathname;
    const ctx = verifyRequestContext(req, proxySecret, { unauthCode: 'BOOK_UNAUTHORIZED', noUserCode: 'BOOK_NO_USER' });
    if (req.method === 'GET' && p === '/api/books') return sendJson(req, res, 200, listBooks(url, ctx.owner));
    if (req.method === 'GET' && p === '/api/books/tags') return sendJson(req, res, 200, { tags: allTags(ctx.owner) });
    if (req.method === 'GET' && p === '/api/books/sync/status') {
      return sendJson(req, res, 200, syncJobFor(ctx.owner));
    }
    if (req.method === 'POST' && p === '/api/books/sync') {
      if (syncRunningOwners.has(ctx.owner)) throw jsonError('收藏同步正在进行中', 409, 'SYNC_RUNNING');
      const body = await readJsonBody(req, 1024 * 1024);
      const download = body.download == null ? setting('autoDownload', ctx.owner) !== 'false' : !!body.download;
      const job = { state: 'running', total: 0, processed: 0, downloaded: 0, failed: 0, current: '', message: '读取收藏夹…', error: '', lastError: '', downloadSpeed: 0, downloadBytes: 0, startedAt: Date.now(), finishedAt: 0 };
      syncJobs.set(ctx.owner, job);
      syncRunningOwners.add(ctx.owner);
      syncCancelledOwners.delete(ctx.owner);
      syncFavorites(download, ctx.owner, job).catch(err => {
        job.state = 'error';
        job.error = String(err.message || err);
        job.message = job.error;
        job.finishedAt = Date.now();
        syncRunningOwners.delete(ctx.owner);
      });
      return sendJson(req, res, 202, { ok: true, job });
    }
    if (req.method === 'POST' && p === '/api/books/sync/cancel') {
      syncCancelledOwners.add(ctx.owner);
      return sendJson(req, res, 200, { ok: true, job: syncJobFor(ctx.owner) });
    }
    if (req.method === 'GET' && p === '/api/books/settings') {
      return sendJson(req, res, 200, {
        bookRoot: FIXED_BOOK_ROOT,
        coverRoot: FIXED_COVER_ROOT,
        proxy: ctx.admin ? getProxy() : '',
        autoDownload: setting('autoDownload', ctx.owner) !== 'false',
        hasApiKey: !!setting('apiKey', ctx.owner),
        hasUserToken: !!setting('userToken', ctx.owner),
        nhentaiBase: FIXED_NHENTAI_BASE,
      });
    }
    if (req.method === 'POST' && p === '/api/books/settings') {
      const body = await readJsonBody(req, 256 * 1024);
      // Security: filesystem roots (bookRoot/coverRoot) and upstream domain (nhentaiBase)
      // are read-only host config values; only proxy URL is editable by admin.
      if (ctx.admin && Object.prototype.hasOwnProperty.call(body, 'proxy')) {
        setGlobalProxy(body.proxy);
      }
      if (body.apiKey != null && String(body.apiKey).trim()) setSetting('apiKey', String(body.apiKey).trim(), ctx.owner);
      if (body.userToken != null && String(body.userToken).trim()) setSetting('userToken', String(body.userToken).trim(), ctx.owner);
      if (body.clearApiKey) setSetting('apiKey', '', ctx.owner);
      if (body.clearUserToken) setSetting('userToken', '', ctx.owner);
      if (Object.prototype.hasOwnProperty.call(body, 'autoDownload')) setSetting('autoDownload', body.autoDownload ? 'true' : 'false', ctx.owner);
      return sendJson(req, res, 200, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/books/lookup') {
      const body = await readJsonBody(req, 256 * 1024);
      return sendJson(req, res, 200, await lookupNhentaiBook(body.query, ctx.owner));
    }
    if (req.method === 'POST' && p === '/api/books/import') {
      const body = await readJsonBody(req, 256 * 1024);
      return sendJson(req, res, 200, await importNhentaiBook(body.id, ctx.owner));
    }
    let m = p.match(/^\/api\/books\/(\d+)$/);
    if (req.method === 'GET' && m) {
      const row = db.prepare('SELECT ' + bookCols + ' FROM books WHERE id = ? AND owner = ?').get(Number(m[1]), ctx.owner);
      if (!row) throw jsonError('本子不存在', 404, 'BOOK_NOT_FOUND');
      return sendJson(req, res, 200, publicBook(row));
    }
    m = p.match(/^\/api\/books\/(\d+)\/cover$/);
    if ((req.method === 'GET' || req.method === 'HEAD') && m) {
      const owned = db.prepare('SELECT id FROM books WHERE id = ? AND owner = ?').get(Number(m[1]), ctx.owner);
      if (!owned) throw jsonError('本子不存在', 404, 'BOOK_NOT_FOUND');
      const dirs = mediaDirs();
      const file = await ensureCover(Number(m[1]), ctx.owner);
      return safeSendFile(req, res, file, [dirs.cover]);
    }
    m = p.match(/^\/api\/books\/(\d+)\/page\/(\d+)$/);
    if ((req.method === 'GET' || req.method === 'HEAD') && m) {
      const row = db.prepare('SELECT extract_dir, page_files_json FROM books WHERE id = ? AND owner = ?').get(Number(m[1]), ctx.owner);
      if (!row || !row.extract_dir) throw jsonError('本子不存在或尚未解压', 404, 'BOOK_NOT_FOUND');
      const pages = tagsFromJson(row.page_files_json);
      const index = Number(m[2]) - 1;
      if (index < 0 || index >= pages.length) throw jsonError('页码不存在', 404, 'PAGE_NOT_FOUND');
      const dirs = mediaDirs();
      const file = path.resolve(row.extract_dir, pages[index]);
      return safeSendFile(req, res, file, [row.extract_dir, dirs.extract]);
    }
    m = p.match(/^\/api\/books\/(\d+)\/download$/);
    if (req.method === 'POST' && m) {
      const owned = db.prepare('SELECT id FROM books WHERE id = ? AND owner = ?').get(Number(m[1]), ctx.owner);
      if (!owned) throw jsonError('本子不存在', 404, 'BOOK_NOT_FOUND');
      const result = await downloadBook(Number(m[1]), ctx.owner);
      return sendJson(req, res, 200, result);
    }
    return sendJson(req, res, 404, { error: 'Not found' });
  } catch (err) {
    return sendJson(req, res, err.status || 500, { error: err.message || '服务器错误', code: err.code || 'BOOK_ERROR' });
  }
}

module.exports = { handle };
