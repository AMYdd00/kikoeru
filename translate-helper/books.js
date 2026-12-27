'use strict';

// Local doujinshi bookshelf + nhentai favourites sync.
// Kept in translate-helper so it shares the existing Windows watchdog and
// local-only deployment; it does not touch Kikoeru's audio tables.

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { DatabaseSync } = require('node:sqlite');
const crypto = require('crypto');

const execFileAsync = promisify(execFile);
const BASE = __dirname;
const appConfig = JSON.parse(fs.readFileSync(path.join(BASE, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
const dataDir = path.dirname(appConfig.dbPath || path.join(BASE, 'kikoeru.sqlite'));
const dbPath = appConfig.bookDbPath || path.join(dataDir, 'books.sqlite3');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });
const db = new DatabaseSync(dbPath);
db.exec('PRAGMA journal_mode = WAL;');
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
    db.exec('BEGIN');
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
  }
  columns = db.prepare('PRAGMA table_info(books)').all();
  if (!columns.some(function(c) { return c.name === 'manual_added'; })) {
    db.exec('ALTER TABLE books ADD COLUMN manual_added INTEGER NOT NULL DEFAULT 0');
  }
}

const proxySecret = String(appConfig.helperProxySecret || '');
function requestContext(req) {
  if (!proxySecret || String(req.headers['x-kikoeru-proxy-secret'] || '') !== proxySecret) {
    throw jsonError('未授权的本子接口请求', 401, 'BOOK_UNAUTHORIZED');
  }
  let owner = String(req.headers['x-kikoeru-user'] || '');
  try { owner = decodeURIComponent(owner); } catch (e) {}
  owner = owner.trim();
  if (!owner) throw jsonError('缺少用户身份', 401, 'BOOK_NO_USER');
  const group = String(req.headers['x-kikoeru-group'] || '');
  return { owner: owner, admin: group === 'administrator' };
}

const defaults = {
  apiKey: appConfig.nhentaiApiKey || '',
  userToken: appConfig.nhentaiUserToken || '',
  proxy: appConfig.nhentaiProxy || '',
  autoDownload: appConfig.bookAutoDownload !== false,
  bookRoot: appConfig.bookRoot || path.join(dataDir, 'books'),
  coverRoot: appConfig.coverRoot || '',
  nhentaiBase: appConfig.nhentaiBase || 'https://nhentai.net/api/v2',
};
if (!defaults.coverRoot) defaults.coverRoot = path.join(defaults.bookRoot, 'covers');
for (const [key, value] of Object.entries(defaults)) {
  const row = db.prepare('SELECT value FROM book_settings WHERE key = ?').get(key);
  if (!row) db.prepare('INSERT INTO book_settings (key, value) VALUES (?, ?)').run(key, String(value));
}

const perUserSettingKeys = new Set(['apiKey', 'userToken', 'autoDownload']);
function setting(key, owner) {
  if (perUserSettingKeys.has(key) && owner) {
    const userRow = db.prepare('SELECT value FROM book_user_settings WHERE owner = ? AND key = ?').get(owner, key);
    if (userRow) return userRow.value;
    if (owner !== 'admin') return key === 'autoDownload' ? 'true' : '';
  }
  const row = db.prepare('SELECT value FROM book_settings WHERE key = ?').get(key);
  return row ? row.value : '';
}
function setSetting(key, value, owner) {
  if (perUserSettingKeys.has(key) && owner) {
    db.prepare('INSERT INTO book_user_settings (owner, key, value) VALUES (?, ?, ?) ON CONFLICT(owner, key) DO UPDATE SET value = excluded.value').run(owner, key, String(value));
    return;
  }
  db.prepare('INSERT INTO book_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
}
function setGlobalSetting(key, value) {
  db.prepare('INSERT INTO book_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
}
function bookRoot() {
  const root = setting('bookRoot') || defaults.bookRoot;
  fs.mkdirSync(root, { recursive: true });
  return root;
}
function mediaDirs() {
  const root = bookRoot();
  const coverRoot = setting('coverRoot') || defaults.coverRoot || path.join(root, 'covers');
  const dirs = {
    zip: path.join(root, 'zips'),
    extract: path.join(root, 'extracted'),
    cover: coverRoot,
    temp: path.join(root, 'temp'),
  };
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });
  return dirs;
}
function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

// nhentai's API is rate-limited. Keep one request in flight at a time and
// leave a healthy gap; the UI's old 350 ms cadence was what caused the 429s.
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
function jsonError(message, status = 400, code = 'BOOK_ERROR') {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}
function authHeader(owner) {
  const apiKey = setting('apiKey', owner).trim();
  if (apiKey) return 'Key ' + apiKey;
  const token = setting('userToken', owner).trim();
  if (token) return 'User ' + token;
  return '';
}
function apiBase() {
  return (setting('nhentaiBase') || defaults.nhentaiBase).replace(/\/+$/, '');
}
function proxyArgs() {
  const proxy = setting('proxy').trim();
  return proxy ? ['--proxy', proxy] : [];
}

async function curlJson(apiPath, options = {}, owner) {
  const auth = authHeader(owner);
  if (!auth) throw jsonError('还没有配置 nhentai API Key 或 User Token', 401, 'NH_AUTH_MISSING');
  for (let attempt = 0; ; attempt++) {
    await apiSlot();
    const args = ['-sS', '-w', '\n__KIKOERU_HTTP__%{http_code}', '--max-time', String(options.timeout || 60)];
    args.push(...proxyArgs());
    args.push('-H', 'Accept: application/json', '-H', 'User-Agent: KikoeruBooks/1.0');
    args.push('-H', 'Authorization: ' + auth);
    if (options.method === 'POST') {
      args.push('-X', 'POST', '-H', 'Content-Type: application/json', '--data-binary', JSON.stringify(options.body || {}));
    }
    args.push(apiBase() + apiPath);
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

async function curlDownload(url, dest, timeoutSec = 1800) {
  const args = ['-sS', '-L', '--fail', '--retry', '3', '--retry-delay', '2', '--max-time', String(timeoutSec), '-o', dest];
  args.push(...proxyArgs());
  args.push('-H', 'User-Agent: KikoeruBooks/1.0', url);
  try {
    await execFileAsync('curl.exe', args, { maxBuffer: 8 * 1024 * 1024, windowsHide: true });
  } catch (err) {
    throw jsonError('下载失败：' + (err.message || 'curl 错误'), 502, 'NH_DOWNLOAD');
  }
}

function naturalCompare(a, b) {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}
function collectImages(dir, base = dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectImages(full, base, out);
    else if (/\.(?:jpe?g|png|webp|gif|avif|bmp)$/i.test(entry.name)) out.push(path.relative(base, full));
  }
  return out;
}
function extractZip(zipPath, target) {
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(target, { recursive: true });
  return new Promise((resolve, reject) => {
    execFile('tar.exe', ['-xf', zipPath, '-C', target], { windowsHide: true }, err => {
      if (err) reject(jsonError('zip 解压失败：' + err.message, 500, 'ZIP_EXTRACT'));
      else resolve();
    });
  });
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
  return 'https://t1.nhentai.net/' + String(cover.path).replace(/^\/+/, '');
}
function bookCoverUrl(book) {
  return '/api/books/' + book.id + '/cover';
}

const bookCols = `id, media_id, title_en, title_ja, title_pretty, num_pages, num_favorites,
  tags_json, favorite_rank, in_favorites, cover_file, download_state, zip_file, extract_dir,
  page_files_json, download_error, upload_date, synced_at`;
function publicBook(row) {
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
    cover_url: row.cover_file ? bookCoverUrl(row) : bookCoverUrl(row),
    hasLocal: !!(row.zip_file && fs.existsSync(row.zip_file)),
    readable: !!(row.page_files_json && tagsFromJson(row.page_files_json).length),
    pages: row.page_files_json ? tagsFromJson(row.page_files_json).length : 0,
    download_state: row.download_state || 'none',
    download_error: row.download_error || '',
  };
}

function ownerFilePrefix(owner) {
  if (!owner || owner === 'admin') return '';
  return crypto.createHash('sha1').update(String(owner)).digest('hex').slice(0, 12) + '--';
}

function upsertListBook(item, rank, owner) {
  const existing = db.prepare('SELECT tags_json, cover_path, zip_file, extract_dir, page_files_json FROM books WHERE id = ? AND owner = ?').get(item.id, owner);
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
  if (!existing) {
    // No detail yet; fields stay empty until the gallery detail arrives.
  }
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
  fs.rmSync(tmpPath, { force: true });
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
    } catch (e) { /* file may be renamed at the end */ }
  }, 500);
  try {
    await curlDownload(download.url, tmpPath);
  } finally {
    clearInterval(speedMonitor);
    job.downloadSpeed = 0;
  }
  if (!fs.existsSync(tmpPath) || fs.statSync(tmpPath).size < 100) throw jsonError('下载的压缩包为空', 502, 'NH_EMPTY_ZIP');
  fs.renameSync(tmpPath, zipPath);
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
  if (row.cover_file && fs.existsSync(row.cover_file)) return row.cover_file;
  if (!row.cover_path) {
    const detail = await curlJson('/galleries/' + id, {}, owner);
    upsertDetail(detail, db.prepare('SELECT * FROM books WHERE id = ? AND owner = ?').get(id, owner));
    return ensureCover(id, owner);
  }
  const url = /^https?:\/\//i.test(row.cover_path) ? row.cover_path : 'https://t1.nhentai.net/' + String(row.cover_path).replace(/^\/+/, '');
  const extMatch = row.cover_path.match(/\.[a-z0-9]+(?:[?#].*)?$/i);
  const ext = (extMatch ? extMatch[0].split('?')[0] : '.jpg').toLowerCase();
  const target = path.join(dirs.cover, ownerFilePrefix(owner) + id + ext);
  await curlDownload(url, target, 60);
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
        try { await ensureCover(item.id, owner); } catch (e) { /* cover can be retried later */ }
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
    syncRunningOwners.delete(owner);
    syncCancelledOwners.delete(owner);
  }
}

let bookSearchAliases = null;
function normalizeBookSearchText(value) {
  return String(value || '').normalize('NFKC').trim().toLowerCase();
}
function loadBookSearchAliases() {
  if (bookSearchAliases) return bookSearchAliases;
  const result = {
    variantToCanonical: new Map(), canonicalVariants: new Map(),
    zhByTranslated: new Map(), zhBySource: new Map(),
  };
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
  } catch (e) {}
  try {
    const zhPath = appConfig.zhCachePath || path.join(dataDir, 'zh-cache.sqlite3');
    const zdb = new DatabaseSync(zhPath);
    for (const row of zdb.prepare('SELECT source, translated FROM zh_text').all()) {
      const source = normalizeBookSearchText(row.source);
      const translated = normalizeBookSearchText(row.translated);
      if (!source || !translated) continue;
      if (!result.zhBySource.has(source)) result.zhBySource.set(source, []);
      result.zhBySource.get(source).push(String(row.translated));
      if (!result.zhByTranslated.has(translated)) result.zhByTranslated.set(translated, []);
      result.zhByTranslated.get(translated).push(String(row.source));
    }
    zdb.close();
  } catch (e) {}
  bookSearchAliases = result;
  return result;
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
  const where = ['(in_favorites = 1 OR manual_added = 1)', 'owner = ?'];
  const params = [owner];
  if (q) {
    const searchTerms = expandBookSearchTerms(q);
    const clauses = [];
    for (const term of searchTerms) {
      clauses.push('(title_pretty LIKE ? OR title_en LIKE ? OR title_ja LIKE ? OR tags_json LIKE ?)');
      const like = '%' + term + '%';
      params.push(like, like, like, like);
    }
    where.push('(' + clauses.join(' OR ') + ')');
  }
  if (tag) { where.push('tags_json LIKE ?'); params.push('%"slug":"' + tag.replace(/"/g, '') + '"%'); }
  const order = String(url.searchParams.get('order') || 'favorite');
  const sortParam = String(url.searchParams.get('sort') || '').toLowerCase();
  const sort = sortParam === 'asc' || sortParam === 'desc' ? sortParam : (order === 'favorite' ? 'asc' : 'desc');
  const orderSql = bookSortSql(order, sort);
  const total = db.prepare('SELECT COUNT(*) AS n FROM books WHERE ' + where.join(' AND ')).get(...params).n;
  const rows = db.prepare('SELECT ' + bookCols + ' FROM books WHERE ' + where.join(' AND ') + ' ORDER BY ' + orderSql + ' LIMIT ? OFFSET ?').all(...params, limit, offset);
  return { books: rows.map(publicBook), total, offset, limit };
}

function allTags(owner) {
  const counts = new Map();
  for (const row of db.prepare('SELECT tags_json FROM books WHERE (in_favorites = 1 OR manual_added = 1) AND owner = ?').all(owner)) {
    for (const tag of tagsFromJson(row.tags_json)) {
      if (!tag || !tag.slug) continue;
      const key = tag.type + ':' + tag.slug;
      const entry = counts.get(key) || { name: tag.name, slug: tag.slug, type: tag.type, count: 0 };
      entry.count++;
      counts.set(key, entry);
    }
  }
  return Array.from(counts.values()).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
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
  let detail;
  try {
    detail = await curlJson('/galleries/' + id, { timeout: 60 }, owner);
  } catch (err) {
    if (err && err.code === 'NH_API' && /HTTP 404/.test(String(err.message || ''))) {
      throw jsonError('没有找到这个 nhentai 本子', 404, 'NH_NOT_FOUND');
    }
    throw err;
  }
  return detail;
}

async function lookupNhentaiBook(raw, owner) {
  const detail = await fetchGalleryForImport(raw, owner);
  const id = Number(detail.id) || parseNhentaiQuery(raw);
  const title = titleOf(detail);
  const row = db.prepare('SELECT in_favorites, manual_added, download_state, page_files_json, favorite_rank FROM books WHERE id = ? AND owner = ?').get(id, owner);
  const inLibrary = !!(row && (row.in_favorites === 1 || row.manual_added === 1));
  return {
    id: id,
    media_id: String(detail.media_id || ''),
    title: title.pretty || title.en || title.ja || String(id),
    title_en: title.en,
    title_ja: title.ja,
    num_pages: detail.num_pages || 0,
    num_favorites: detail.num_favorites || 0,
    tags: normalizeTags(detail),
    cover_url: coverRemoteUrl(detail.cover || {}),
    inLibrary: inLibrary,
    readable: !!(row && row.download_state === 'done' && tagsFromJson(row.page_files_json).length > 0),
    download_state: row ? row.download_state : 'none',
    favorite_rank: row ? row.favorite_rank : null,
  };
}

async function importNhentaiBook(raw, owner) {
  const detail = await fetchGalleryForImport(raw, owner);
  const id = Number(detail.id) || parseNhentaiQuery(raw);
  upsertDetail(detail, { owner: owner, favorite_rank: null });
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

async function readBody(req) {
  let body = '';
  for await (const chunk of req) body += chunk;
  if (!body) return {};
  try { return JSON.parse(body); } catch (e) { throw jsonError('JSON 格式错误', 400, 'BAD_JSON'); }
}
function sendJson(res, status, body) {
  if (res.headersSent) return;
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(data);
}
function sendFile(res, file) {
  if (!file || !fs.existsSync(file)) throw jsonError('文件不存在', 404, 'FILE_NOT_FOUND');
  const ext = path.extname(file).toLowerCase();
  const type = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : ext === '.avif' ? 'image/avif' : 'image/jpeg';
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': fs.statSync(file).size,
    'Cache-Control': 'private, max-age=604800',
    'Access-Control-Allow-Origin': '*',
  });
  fs.createReadStream(file).pipe(res);
}

async function handle(req, res, url) {
  try {
    const p = url.pathname;
    const ctx = requestContext(req);
    if (req.method === 'GET' && p === '/api/books') return sendJson(res, 200, listBooks(url, ctx.owner));
    if (req.method === 'GET' && p === '/api/books/tags') return sendJson(res, 200, { tags: allTags(ctx.owner) });
    if (req.method === 'GET' && p === '/api/books/sync/status') {
      return sendJson(res, 200, syncJobFor(ctx.owner));
    }
    if (req.method === 'POST' && p === '/api/books/sync') {
      if (syncRunningOwners.has(ctx.owner)) throw jsonError('收藏同步正在进行中', 409, 'SYNC_RUNNING');
      const body = await readBody(req);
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
      return sendJson(res, 202, { ok: true, job: job });
    }
    if (req.method === 'POST' && p === '/api/books/sync/cancel') {
      syncCancelledOwners.add(ctx.owner);
      return sendJson(res, 200, { ok: true, job: syncJobFor(ctx.owner) });
    }
    if (req.method === 'GET' && p === '/api/books/settings') {
      return sendJson(res, 200, {
        bookRoot: bookRoot(),
        coverRoot: setting('coverRoot') || defaults.coverRoot,
        proxy: setting('proxy'),
        autoDownload: setting('autoDownload', ctx.owner) !== 'false',
        hasApiKey: !!setting('apiKey', ctx.owner),
        hasUserToken: !!setting('userToken', ctx.owner),
        nhentaiBase: apiBase(),
      });
    }
    if (req.method === 'POST' && p === '/api/books/settings') {
      const body = await readBody(req);
      if (ctx.admin) {
        for (const key of ['proxy', 'bookRoot', 'coverRoot', 'nhentaiBase']) {
          if (Object.prototype.hasOwnProperty.call(body, key)) setGlobalSetting(key, body[key] == null ? '' : String(body[key]).trim());
        }
      }
      if (body.apiKey != null && String(body.apiKey).trim()) setSetting('apiKey', String(body.apiKey).trim(), ctx.owner);
      if (body.userToken != null && String(body.userToken).trim()) setSetting('userToken', String(body.userToken).trim(), ctx.owner);
      if (body.clearApiKey) setSetting('apiKey', '', ctx.owner);
      if (body.clearUserToken) setSetting('userToken', '', ctx.owner);
      if (Object.prototype.hasOwnProperty.call(body, 'autoDownload')) setSetting('autoDownload', body.autoDownload ? 'true' : 'false', ctx.owner);
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/books/lookup') {
      const body = await readBody(req);
      return sendJson(res, 200, await lookupNhentaiBook(body.query, ctx.owner));
    }
    if (req.method === 'POST' && p === '/api/books/import') {
      const body = await readBody(req);
      return sendJson(res, 200, await importNhentaiBook(body.id, ctx.owner));
    }
    let m = p.match(/^\/api\/books\/(\d+)$/);
    if (req.method === 'GET' && m) {
      const row = db.prepare('SELECT ' + bookCols + ' FROM books WHERE id = ? AND owner = ?').get(Number(m[1]), ctx.owner);
      if (!row) throw jsonError('本子不存在', 404, 'BOOK_NOT_FOUND');
      return sendJson(res, 200, publicBook(row));
    }
    m = p.match(/^\/api\/books\/(\d+)\/cover$/);
    if (req.method === 'GET' && m) {
      const owned = db.prepare('SELECT id FROM books WHERE id = ? AND owner = ?').get(Number(m[1]), ctx.owner);
      if (!owned) throw jsonError('本子不存在', 404, 'BOOK_NOT_FOUND');
      const file = await ensureCover(Number(m[1]), ctx.owner);
      return sendFile(res, file);
    }
    m = p.match(/^\/api\/books\/(\d+)\/page\/(\d+)$/);
    if (req.method === 'GET' && m) {
      const row = db.prepare('SELECT extract_dir, page_files_json FROM books WHERE id = ? AND owner = ?').get(Number(m[1]), ctx.owner);
      if (!row) throw jsonError('本子不存在', 404, 'BOOK_NOT_FOUND');
      const pages = tagsFromJson(row.page_files_json);
      const index = Number(m[2]) - 1;
      if (index < 0 || index >= pages.length) throw jsonError('页码不存在', 404, 'PAGE_NOT_FOUND');
      const file = path.resolve(row.extract_dir, pages[index]);
      if (!file.startsWith(path.resolve(row.extract_dir) + path.sep)) throw jsonError('非法路径', 400, 'BAD_PATH');
      return sendFile(res, file);
    }
    m = p.match(/^\/api\/books\/(\d+)\/download$/);
    if (req.method === 'POST' && m) {
      const owned = db.prepare('SELECT id FROM books WHERE id = ? AND owner = ?').get(Number(m[1]), ctx.owner);
      if (!owned) throw jsonError('本子不存在', 404, 'BOOK_NOT_FOUND');
      const result = await downloadBook(Number(m[1]), ctx.owner);
      return sendJson(res, 200, result);
    }
    return sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    return sendJson(res, err.status || 500, { error: err.message || '服务器错误', code: err.code || 'BOOK_ERROR' });
  }
}

module.exports = { handle };
