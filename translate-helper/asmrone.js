'use strict';

// asmr.one account login + favorites/playlists sync into Kikoeru "我的收藏".
// Runs inside translate-helper, isolated per Kikoeru user via x-kikoeru-user.

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const {
  encryptSecret,
  decryptSecret,
  httpError,
  verifyRequestContext,
  readJsonBody,
  sendJson: sendJsonCommon,
  safeSendFile,
  safeCurlDownload,
  openSqlite,
} = require('./http-common');

const execFileAsync = promisify(execFile);
const BASE = __dirname;
const appConfig = JSON.parse(fs.readFileSync(path.join(BASE, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
const dataDir = path.dirname(appConfig.dbPath || path.join(BASE, 'kikoeru.sqlite'));
const dbPath = appConfig.asmroneDbPath || path.join(dataDir, 'asmrone.sqlite3');
const kikoeruDbPath = appConfig.dbPath || path.join(dataDir, 'db.sqlite3');
const coverDir = appConfig.asmroneCoverRoot || path.join(appConfig.coverRoot || path.join(dataDir, 'covers'), 'asmrone');

fs.mkdirSync(path.dirname(dbPath), { recursive: true });
fs.mkdirSync(coverDir, { recursive: true });

const db = openSqlite(dbPath);
db.exec(`
  CREATE TABLE IF NOT EXISTS asmrone_accounts (
    owner TEXT PRIMARY KEY,
    username TEXT NOT NULL DEFAULT '',
    token TEXT NOT NULL DEFAULT '',
    api_base TEXT NOT NULL DEFAULT 'auto',
    sync_reviews INTEGER NOT NULL DEFAULT 1,
    sync_playlists INTEGER NOT NULL DEFAULT 1,
    mark_playlist_works INTEGER NOT NULL DEFAULT 1,
    include_liked_playlists INTEGER NOT NULL DEFAULT 1,
    last_sync_at INTEGER NOT NULL DEFAULT 0,
    last_sync_summary_json TEXT NOT NULL DEFAULT '{}'
  );
  CREATE TABLE IF NOT EXISTS asmrone_global_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS asmrone_playlists (
    owner TEXT NOT NULL,
    id TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    privacy INTEGER NOT NULL DEFAULT 0,
    works_count INTEGER NOT NULL DEFAULT 0,
    liked_count INTEGER NOT NULL DEFAULT 0,
    user_name TEXT NOT NULL DEFAULT '',
    filter_kind TEXT NOT NULL DEFAULT 'owned',
    sort_index INTEGER NOT NULL DEFAULT 0,
    synced_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (owner, id)
  );
  CREATE TABLE IF NOT EXISTS asmrone_playlist_works (
    owner TEXT NOT NULL,
    playlist_id TEXT NOT NULL,
    work_id INTEGER NOT NULL,
    position INTEGER NOT NULL DEFAULT 0,
    title TEXT NOT NULL DEFAULT '',
    circle_name TEXT NOT NULL DEFAULT '',
    release TEXT NOT NULL DEFAULT '',
    rating REAL,
    progress TEXT NOT NULL DEFAULT '',
    cover_url TEXT NOT NULL DEFAULT '',
    tags_json TEXT NOT NULL DEFAULT '[]',
    vas_json TEXT NOT NULL DEFAULT '[]',
    dl_count INTEGER NOT NULL DEFAULT 0,
    duration INTEGER NOT NULL DEFAULT 0,
    synced_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (owner, playlist_id, work_id)
  );
  CREATE TABLE IF NOT EXISTS asmrone_reviews (
    owner TEXT NOT NULL,
    work_id INTEGER NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    circle_name TEXT NOT NULL DEFAULT '',
    release TEXT NOT NULL DEFAULT '',
    rating REAL,
    progress TEXT NOT NULL DEFAULT '',
    review_text TEXT NOT NULL DEFAULT '',
    cover_url TEXT NOT NULL DEFAULT '',
    tags_json TEXT NOT NULL DEFAULT '[]',
    vas_json TEXT NOT NULL DEFAULT '[]',
    dl_count INTEGER NOT NULL DEFAULT 0,
    duration INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT '',
    synced_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (owner, work_id)
  );
  CREATE INDEX IF NOT EXISTS idx_asmrone_pl_works_owner_work ON asmrone_playlist_works(owner, work_id);
`);

const EXTRA_MIRRORS = Array.isArray(appConfig.asmroneMirrors)
  ? appConfig.asmroneMirrors.map(s => String(s || '').trim().replace(/\/+$/, '')).filter(s => /^https:\/\/[a-z0-9.-]+$/i.test(s))
  : [];
const MIRRORS = Array.from(new Set([
  'https://api.asmr-200.com',
  'https://api.asmr-300.com',
  'https://api.asmr-100.com',
  'https://api.asmr.one',
  ...EXTRA_MIRRORS,
]));
const ALLOWED_MIRROR_SET = new Set(MIRRORS.map(m => m.toLowerCase()));
const VALID_PROGRESS = new Set(['marked', 'listening', 'listened', 'replay', 'postponed']);
const proxySecret = String(appConfig.helperProxySecret || '');

{
  const row = db.prepare('SELECT value FROM asmrone_global_settings WHERE key = ?').get('proxy');
  if (!row) {
    db.prepare('INSERT INTO asmrone_global_settings (key, value) VALUES (?, ?)').run('proxy', String(appConfig.nhentaiProxy || ''));
  }
  const accs = db.prepare('SELECT owner, token, api_base FROM asmrone_accounts').all();
  for (const a of accs) {
    const cleanBase = a.api_base && a.api_base !== 'auto' && ALLOWED_MIRROR_SET.has(String(a.api_base).toLowerCase()) ? a.api_base : 'auto';
    const needsEnc = a.token && !String(a.token).startsWith('enc:v1:');
    if (needsEnc || cleanBase !== a.api_base) {
      db.prepare('UPDATE asmrone_accounts SET token = ?, api_base = ? WHERE owner = ?')
        .run(encryptSecret(a.token), cleanBase, a.owner);
    }
  }
}

function jsonError(message, status = 400, code = 'ASMRONE_ERROR') {
  return httpError(status, code, message);
}

function sendJson(res, status, body) {
  return sendJsonCommon(res.req, res, status, body);
}

function readBody(req) {
  return readJsonBody(req, 2 * 1024 * 1024);
}

function requestContext(req) {
  return verifyRequestContext(req, proxySecret, { unauthCode: 'ASMRONE_UNAUTHORIZED', noUserCode: 'ASMRONE_NO_USER' });
}

function getProxy() {
  const row = db.prepare('SELECT value FROM asmrone_global_settings WHERE key = ?').get('proxy');
  return row ? String(row.value || '').trim() : String(appConfig.nhentaiProxy || '').trim();
}

function setProxy(value) {
  const s = String(value || '').trim();
  if (s) {
    let u;
    try { u = new URL(s); } catch (e) { throw jsonError('代理地址格式无效', 400, 'BAD_PROXY'); }
    if (!['http:', 'https:', 'socks5:', 'socks5h:', 'socks4:'].includes(u.protocol)) {
      throw jsonError('不支持的代理协议: ' + u.protocol, 400, 'BAD_PROXY');
    }
  }
  db.prepare('INSERT INTO asmrone_global_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('proxy', s);
}

function normalizeApiBase(raw) {
  const s = String(raw || '').trim();
  if (!s || s === 'auto') return 'auto';
  const cleaned = s.replace(/\/+$/, '').replace(/\/api$/i, '').toLowerCase();
  const matched = MIRRORS.find(m => m.toLowerCase() === cleaned);
  if (!matched) {
    throw jsonError('不支持自定义非官方 asmr.one 镜像地址', 400, 'ASMRONE_INVALID_MIRROR');
  }
  return matched;
}

function candidateBases(apiBase) {
  const norm = normalizeApiBase(apiBase);
  if (norm === 'auto') return MIRRORS.slice();
  return [norm];
}

function getAccount(owner) {
  let row = db.prepare('SELECT * FROM asmrone_accounts WHERE owner = ?').get(owner);
  if (!row) {
    row = {
      owner,
      username: '',
      token: '',
      api_base: 'auto',
      sync_reviews: 1,
      sync_playlists: 1,
      mark_playlist_works: 1,
      include_liked_playlists: 1,
      last_sync_at: 0,
      last_sync_summary_json: '{}',
    };
  } else {
    row = Object.assign({}, row, { token: decryptSecret(row.token) });
  }
  return row;
}

function saveAccount(owner, patch) {
  const cur = getAccount(owner);
  const plainToken = patch.token !== undefined ? String(patch.token || '').trim() : cur.token;
  const next = {
    owner,
    username: patch.username !== undefined ? String(patch.username || '').trim() : cur.username,
    token: encryptSecret(plainToken),
    api_base: patch.api_base !== undefined ? normalizeApiBase(patch.api_base) : cur.api_base,
    sync_reviews: patch.sync_reviews !== undefined ? (patch.sync_reviews ? 1 : 0) : cur.sync_reviews,
    sync_playlists: patch.sync_playlists !== undefined ? (patch.sync_playlists ? 1 : 0) : cur.sync_playlists,
    mark_playlist_works: patch.mark_playlist_works !== undefined ? (patch.mark_playlist_works ? 1 : 0) : cur.mark_playlist_works,
    include_liked_playlists: patch.include_liked_playlists !== undefined ? (patch.include_liked_playlists ? 1 : 0) : cur.include_liked_playlists,
    last_sync_at: patch.last_sync_at !== undefined ? Number(patch.last_sync_at) || 0 : cur.last_sync_at,
    last_sync_summary_json: patch.last_sync_summary_json !== undefined ? String(patch.last_sync_summary_json || '{}') : cur.last_sync_summary_json,
  };
  db.prepare(`
    INSERT INTO asmrone_accounts (
      owner, username, token, api_base, sync_reviews, sync_playlists,
      mark_playlist_works, include_liked_playlists, last_sync_at, last_sync_summary_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(owner) DO UPDATE SET
      username = excluded.username,
      token = excluded.token,
      api_base = excluded.api_base,
      sync_reviews = excluded.sync_reviews,
      sync_playlists = excluded.sync_playlists,
      mark_playlist_works = excluded.mark_playlist_works,
      include_liked_playlists = excluded.include_liked_playlists,
      last_sync_at = excluded.last_sync_at,
      last_sync_summary_json = excluded.last_sync_summary_json
  `).run(
    next.owner, next.username, next.token, next.api_base,
    next.sync_reviews, next.sync_playlists, next.mark_playlist_works,
    next.include_liked_playlists, next.last_sync_at, next.last_sync_summary_json
  );
  return Object.assign({}, next, { token: plainToken });
}

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

function extractRemoteError(body, status) {
  if (body && typeof body === 'object') {
    if (Array.isArray(body.errors) && body.errors.length) {
      const msgs = body.errors.map(e => (e && (e.msg || e.message)) || '').filter(Boolean);
      if (msgs.length) return msgs.join('；');
    }
    if (body.error) return String(body.error);
    if (body.message) return String(body.message);
  }
  return 'HTTP ' + status;
}

async function curlJsonSingle(base, apiPath, options = {}) {
  const proxy = getProxy();
  for (let attempt = 0; attempt < 3; attempt++) {
    const args = ['-sS', '--proto', '=https', '--proto-redir', '=https', '-w', '\n__KIKOERU_HTTP__%{http_code}', '--max-time', String(options.timeout || 25)];
    if (proxy) args.push('--proxy', proxy);
    args.push('-H', 'Accept: application/json', '-H', 'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) KikoeruSync/1.0');
    if (options.token) args.push('-H', 'Authorization: Bearer ' + options.token);
    const method = (options.method || 'GET').toUpperCase();
    if (method !== 'GET') {
      args.push('-X', method, '-H', 'Content-Type: application/json', '--data-binary', JSON.stringify(options.body || {}));
    }
    args.push('--', base + apiPath);
    let output;
    try {
      output = (await execFileAsync('curl.exe', args, { maxBuffer: 32 * 1024 * 1024, windowsHide: true })).stdout;
    } catch (err) {
      if (attempt < 1) { await sleep(800); continue; }
      const netErr = jsonError('无法连接 ' + base + '：' + (err.stderr || err.message || '网络错误'), 502, 'ASMRONE_NETWORK');
      netErr.retryableMirror = true;
      throw netErr;
    }
    const marker = '\n__KIKOERU_HTTP__';
    const at = output.lastIndexOf(marker);
    const status = at >= 0 ? Number(output.slice(at + marker.length).trim()) : 0;
    const bodyText = at >= 0 ? output.slice(0, at) : output;
    let body = null;
    try { body = bodyText ? JSON.parse(bodyText) : null; } catch (e) { body = null; }

    if (status === 429 && attempt < 2) {
      await sleep(2500 * (attempt + 1));
      continue;
    }
    if (status === 401 || status === 403) {
      throw jsonError(extractRemoteError(body, status) || 'asmr.one 认证失败或登录已失效，请重新登录', 401, 'ASMRONE_AUTH');
    }
    if (status >= 500 || status === 0) {
      const srvErr = jsonError('asmr.one 接口暂不可用（' + extractRemoteError(body, status) + '）', 502, 'ASMRONE_UPSTREAM');
      srvErr.retryableMirror = true;
      throw srvErr;
    }
    if (status >= 400) {
      throw jsonError(extractRemoteError(body, status), status, 'ASMRONE_BAD_REQUEST');
    }
    if (body == null) {
      const parseErr = jsonError('asmr.one 返回内容格式异常', 502, 'ASMRONE_PARSE');
      parseErr.retryableMirror = true;
      throw parseErr;
    }
    return { data: body, base };
  }
  throw jsonError('asmr.one 请求超时，请稍后再试', 502, 'ASMRONE_TIMEOUT');
}

async function asmrRequest(apiBase, apiPath, options = {}) {
  const bases = candidateBases(apiBase);
  let lastErr = null;
  for (const base of bases) {
    try {
      return await curlJsonSingle(base, apiPath, options);
    } catch (err) {
      lastErr = err;
      if (!err.retryableMirror) throw err;
    }
  }
  throw lastErr || jsonError('无法连接 asmr.one 服务器，请检查网络或代理设置', 502, 'ASMRONE_NETWORK');
}

function openKikoeruDb(readOnly) {
  return openSqlite(kikoeruDbPath, { readOnly: !!readOnly });
}

let cachedLocalIds = null;
let cachedLocalIdsAt = 0;
function getLocalWorkIdSet(forceRefresh) {
  const now = Date.now();
  if (!forceRefresh && cachedLocalIds && now - cachedLocalIdsAt < 8000) {
    return cachedLocalIds;
  }
  const kdb = openKikoeruDb(true);
  try {
    const rows = kdb.prepare('SELECT id FROM t_work').all();
    const set = new Set();
    for (const r of rows) set.add(Number(r.id));
    cachedLocalIds = set;
    cachedLocalIdsAt = now;
    return set;
  } finally {
    kdb.close();
  }
}

function getLocalWorksMap(workIds) {
  const ids = Array.from(new Set(workIds.map(n => Number(n)).filter(n => Number.isFinite(n) && n > 0)));
  const map = new Map();
  if (!ids.length) return map;
  const kdb = openKikoeruDb(true);
  try {
    const chunkSize = 400;
    for (let i = 0; i < ids.length; i += chunkSize) {
      const chunk = ids.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(',');
      const works = kdb.prepare(`
        SELECT w.id, w.title, w.release, w.dl_count, w.price, w.review_count,
               w.rate_count, w.rate_average_2dp, w.nsfw, w.lyric_status,
               c.id AS circle_id, c.name AS circle_name
        FROM t_work w
        LEFT JOIN t_circle c ON c.id = w.circle_id
        WHERE w.id IN (${placeholders})
      `).all(...chunk);
      for (const w of works) {
        map.set(Number(w.id), {
          id: Number(w.id),
          title: w.title || '',
          release: w.release ? String(w.release).slice(0, 10) : '',
          dl_count: Number(w.dl_count) || 0,
          price: Number(w.price) || 0,
          review_count: Number(w.review_count) || 0,
          rate_count: Number(w.rate_count) || 0,
          rate_average_2dp: w.rate_average_2dp != null ? Number(w.rate_average_2dp) : null,
          nsfw: !!w.nsfw,
          has_subtitle: w.lyric_status === 'local',
          circle: { id: w.circle_id, name: w.circle_name || '' },
          vas: [],
          tags: [],
        });
      }
      const vaRows = kdb.prepare(`
        SELECT rv.work_id, v.id, v.name
        FROM r_va_work rv
        JOIN t_va v ON v.id = rv.va_id
        WHERE rv.work_id IN (${placeholders})
      `).all(...chunk);
      for (const r of vaRows) {
        const w = map.get(Number(r.work_id));
        if (w) w.vas.push({ id: r.id, name: r.name });
      }
      const tagRows = kdb.prepare(`
        SELECT rt.work_id, t.id, t.name
        FROM r_tag_work rt
        JOIN t_tag t ON t.id = rt.tag_id
        WHERE rt.work_id IN (${placeholders})
      `).all(...chunk);
      for (const r of tagRows) {
        const w = map.get(Number(r.work_id));
        if (w) w.tags.push({ id: r.id, name: r.name });
      }
    }
    return map;
  } finally {
    kdb.close();
  }
}

function getLocalReviewsMap(owner, workIds) {
  const ids = Array.from(new Set(workIds.map(n => Number(n)).filter(n => Number.isFinite(n) && n > 0)));
  const map = new Map();
  if (!ids.length) return map;
  const kdb = openKikoeruDb(true);
  try {
    const chunkSize = 400;
    for (let i = 0; i < ids.length; i += chunkSize) {
      const chunk = ids.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = kdb.prepare(`
        SELECT work_id, rating, progress, review_text
        FROM t_review
        WHERE user_name = ? AND work_id IN (${placeholders})
      `).all(owner, ...chunk);
      for (const r of rows) map.set(Number(r.work_id), r);
    }
    return map;
  } finally {
    kdb.close();
  }
}

function normalizeRemoteWork(w, activeBase) {
  const id = Number(w && w.id);
  if (!Number.isFinite(id) || id <= 0) return null;
  const circleName = (w.circle && w.circle.name) ? String(w.circle.name) : String(w.name || '');
  const vas = Array.isArray(w.vas) ? w.vas.map(v => ({ id: v && v.id || '', name: v && v.name || '' })).filter(v => v.name) : [];
  const tags = Array.isArray(w.tags) ? w.tags.map(t => {
    const name = (t && t.i18n && t.i18n['zh-cn'] && t.i18n['zh-cn'].name) || (t && t.name) || '';
    return { id: t && t.id || 0, name: String(name) };
  }).filter(t => t.name) : [];
  let coverUrl = String(w.mainCoverUrl || w.samCoverUrl || '').trim();
  if (!coverUrl && activeBase) coverUrl = activeBase + '/api/cover/' + id + '.jpg?type=main';
  const progress = VALID_PROGRESS.has(w.progress) ? String(w.progress) : '';
  const rating = w.userRating != null && Number.isFinite(Number(w.userRating)) && Number(w.userRating) > 0
    ? Number(w.userRating) : null;
  return {
    work_id: id,
    title: String(w.title || ('RJ' + id)),
    circle_name: circleName,
    release: w.release ? String(w.release).slice(0, 10) : '',
    rating,
    progress,
    review_text: w.review_text != null ? String(w.review_text) : '',
    cover_url: coverUrl,
    tags_json: JSON.stringify(tags),
    vas_json: JSON.stringify(vas),
    dl_count: Number(w.dl_count) || 0,
    duration: Number(w.duration) || 0,
    updated_at: String(w.updated_at || w.userRatingUpdatedAt || ''),
  };
}

function safeJson(text, fallback) {
  try { return JSON.parse(text || ''); } catch (e) { return fallback; }
}

function listPlaylistsWithCounts(owner, sharedLocalIds) {
  const localIds = sharedLocalIds || getLocalWorkIdSet();
  const rows = db.prepare(`
    SELECT id, name, description, privacy, works_count, liked_count, user_name, filter_kind, sort_index, synced_at
    FROM asmrone_playlists
    WHERE owner = ?
    ORDER BY sort_index ASC, name ASC
  `).all(owner);
  const workRows = db.prepare('SELECT playlist_id, work_id FROM asmrone_playlist_works WHERE owner = ?').all(owner);
  const perPl = new Map();
  for (const r of workRows) {
    let entry = perPl.get(r.playlist_id);
    if (!entry) { entry = { total: 0, local: 0 }; perPl.set(r.playlist_id, entry); }
    entry.total++;
    if (localIds.has(Number(r.work_id))) entry.local++;
  }
  return rows.map(r => {
    const counts = perPl.get(r.id) || { total: Number(r.works_count) || 0, local: 0 };
    return {
      id: r.id,
      name: r.name || '未命名播放列表',
      description: r.description || '',
      privacy: Number(r.privacy) || 0,
      worksCount: counts.total,
      localCount: counts.local,
      remoteOnlyCount: Math.max(0, counts.total - counts.local),
      likedCount: Number(r.liked_count) || 0,
      userName: r.user_name || '',
      filterKind: r.filter_kind || 'owned',
      syncedAt: Number(r.synced_at) || 0,
    };
  });
}

function getReviewCounts(owner, sharedLocalIds) {
  const localIds = sharedLocalIds || getLocalWorkIdSet();
  const revRows = db.prepare('SELECT work_id FROM asmrone_reviews WHERE owner = ?').all(owner);
  const plRows = db.prepare('SELECT DISTINCT work_id FROM asmrone_playlist_works WHERE owner = ?').all(owner);
  const allRemoteIds = new Set();
  let reviewsLocal = 0;
  for (const r of revRows) {
    const id = Number(r.work_id);
    allRemoteIds.add(id);
    if (localIds.has(id)) reviewsLocal++;
  }
  for (const r of plRows) allRemoteIds.add(Number(r.work_id));
  let remoteOnlyCount = 0;
  for (const id of allRemoteIds) {
    if (!localIds.has(id)) remoteOnlyCount++;
  }
  return {
    reviewsTotal: revRows.length,
    reviewsLocal,
    remoteOnlyCount,
    uniqueSyncedTotal: allRemoteIds.size,
  };
}

// Per-owner sync job state
const syncJobs = new Map();
const syncRunningOwners = new Set();

function syncJobFor(owner) {
  return syncJobs.get(owner) || { state: 'idle' };
}

async function fetchAllReviews(apiBase, token, job) {
  const works = [];
  let activeBase = apiBase;
  const pageSize = 100;
  const maxPages = 50;
  for (let page = 1; page <= maxPages; page++) {
    job.message = '正在读取 asmr.one 进度与评分（第 ' + page + ' 页）…';
    const res = await asmrRequest(activeBase, '/api/review?order=updated_at&sort=desc&page=' + page + '&pageSize=' + pageSize, { token });
    activeBase = res.base;
    const list = Array.isArray(res.data && res.data.works) ? res.data.works : [];
    const total = Number(res.data && res.data.pagination && res.data.pagination.totalCount) || list.length;
    for (const w of list) {
      const norm = normalizeRemoteWork(w, activeBase);
      if (norm) works.push(norm);
    }
    job.reviewsFetched = works.length;
    job.reviewsTotal = total;
    if (!list.length || works.length >= total || list.length < pageSize) break;
    await sleep(180);
  }
  return { works, activeBase };
}

async function fetchAllPlaylists(apiBase, token, includeLiked, job) {
  const playlists = [];
  const seen = new Set();
  let activeBase = apiBase;
  const filterBy = includeLiked ? 'all' : 'owned';
  const pageSize = 100;
  for (let page = 1; page <= 20; page++) {
    job.message = '正在读取 asmr.one 播放列表（第 ' + page + ' 页）…';
    const res = await asmrRequest(activeBase, '/api/playlist/get-playlists?page=' + page + '&pageSize=' + pageSize + '&filterBy=' + encodeURIComponent(filterBy), { token });
    activeBase = res.base;
    const list = Array.isArray(res.data && res.data.playlists) ? res.data.playlists : [];
    const total = Number(res.data && res.data.pagination && res.data.pagination.totalCount) || list.length;
    for (const pl of list) {
      const id = String(pl && pl.id || '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      playlists.push({
        id,
        name: String(pl.name || '未命名播放列表'),
        description: String(pl.description || ''),
        privacy: Number(pl.privacy) || 0,
        works_count: Number(pl.works_count != null ? pl.works_count : pl.worksCount) || 0,
        liked_count: Number(pl.liked_count != null ? pl.liked_count : pl.likedCount) || 0,
        user_name: String(pl.user_name != null ? pl.user_name : (pl.userName || '')),
        filter_kind: filterBy,
      });
    }
    if (!list.length || playlists.length >= total || list.length < pageSize) break;
    await sleep(180);
  }
  return { playlists, activeBase };
}

async function fetchPlaylistWorks(activeBase, token, playlistId) {
  const works = [];
  const seen = new Set();
  const pageSize = 100;
  for (let page = 1; page <= 50; page++) {
    const res = await asmrRequest(activeBase, '/api/playlist/get-playlist-works?id=' + encodeURIComponent(playlistId) + '&page=' + page + '&pageSize=' + pageSize, { token });
    const list = Array.isArray(res.data && res.data.works) ? res.data.works : [];
    const total = Number(res.data && res.data.pagination && res.data.pagination.totalCount) || list.length;
    for (const w of list) {
      const norm = normalizeRemoteWork(w, res.base);
      if (!norm || seen.has(norm.work_id)) continue;
      seen.add(norm.work_id);
      works.push(norm);
    }
    if (!list.length || works.length >= total || list.length < pageSize) break;
    await sleep(160);
  }
  return works;
}

function mergeIntoKikoeruReviews(owner, reviews, playlistWorkIds, markPlaylistWorks) {
  const kdb = openKikoeruDb(false);
  let localReviewsUpdated = 0;
  let localPlaylistMarked = 0;
  try {
    const userRow = kdb.prepare('SELECT name FROM t_user WHERE name = ?').get(owner);
    if (!userRow) return { localReviewsUpdated: 0, localPlaylistMarked: 0 };
    const localIds = new Set(kdb.prepare('SELECT id FROM t_work').all().map(r => Number(r.id)));
    const upsertReview = kdb.prepare(`
      INSERT INTO t_review (user_name, work_id, rating, review_text, progress, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      ON CONFLICT(user_name, work_id) DO UPDATE SET
        rating = COALESCE(excluded.rating, t_review.rating),
        review_text = CASE
          WHEN excluded.review_text IS NOT NULL AND excluded.review_text != '' THEN excluded.review_text
          ELSE t_review.review_text
        END,
        progress = COALESCE(excluded.progress, t_review.progress),
        updated_at = CURRENT_TIMESTAMP
    `);
    const insertMarked = kdb.prepare(`
      INSERT OR IGNORE INTO t_review (user_name, work_id, progress, created_at, updated_at)
      VALUES (?, ?, 'marked', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `);
    kdb.exec('BEGIN');
    try {
      for (const r of reviews) {
        if (!localIds.has(r.work_id)) continue;
        if (!r.progress && r.rating == null && !r.review_text) continue;
        upsertReview.run(
          owner,
          r.work_id,
          r.rating != null ? Math.round(r.rating) : null,
          r.review_text || null,
          r.progress || null
        );
        localReviewsUpdated++;
      }
      if (markPlaylistWorks) {
        for (const wid of playlistWorkIds) {
          if (!localIds.has(wid)) continue;
          const info = insertMarked.run(owner, wid);
          if (info && info.changes > 0) localPlaylistMarked++;
        }
      }
      kdb.exec('COMMIT');
    } catch (err) {
      try { kdb.exec('ROLLBACK'); } catch (e) {}
      throw err;
    }
    return { localReviewsUpdated, localPlaylistMarked };
  } finally {
    kdb.close();
  }
}

async function runSync(owner, job) {
  const account = getAccount(owner);
  if (!account.token) throw jsonError('请先登录 asmr.one 账号', 401, 'ASMRONE_NOT_LOGGED_IN');
  let activeBase = account.api_base || 'auto';

  job.message = '正在验证 asmr.one 登录状态…';
  const meRes = await asmrRequest(activeBase, '/api/auth/me', { token: account.token });
  activeBase = meRes.base;
  const remoteUser = (meRes.data && meRes.data.user && meRes.data.user.name) || (meRes.data && meRes.data.name) || account.username;
  if (remoteUser && remoteUser !== account.username) saveAccount(owner, { username: remoteUser });

  const now = Date.now();
  let reviews = [];
  if (account.sync_reviews) {
    const revResult = await fetchAllReviews(activeBase, account.token, job);
    reviews = revResult.works;
    activeBase = revResult.activeBase;
  }

  let playlists = [];
  const playlistWorksMap = new Map();
  const uniquePlaylistWorkIds = new Set();
  if (account.sync_playlists) {
    const plResult = await fetchAllPlaylists(activeBase, account.token, !!account.include_liked_playlists, job);
    playlists = plResult.playlists;
    activeBase = plResult.activeBase;
    job.playlistsTotal = playlists.length;
    job.playlistsDone = 0;
    for (let i = 0; i < playlists.length; i++) {
      const pl = playlists[i];
      job.message = '正在同步播放列表（' + (i + 1) + '/' + playlists.length + '）：' + pl.name;
      const items = await fetchPlaylistWorks(activeBase, account.token, pl.id);
      playlistWorksMap.set(pl.id, items);
      for (const item of items) uniquePlaylistWorkIds.add(item.work_id);
      job.playlistsDone = i + 1;
      await sleep(160);
    }
  }

  job.message = '正在保存同步数据并匹配本地作品库…';
  db.exec('BEGIN');
  try {
    if (account.sync_reviews) {
      db.prepare('DELETE FROM asmrone_reviews WHERE owner = ?').run(owner);
      const insRev = db.prepare(`
        INSERT INTO asmrone_reviews (
          owner, work_id, title, circle_name, release, rating, progress,
          review_text, cover_url, tags_json, vas_json, dl_count, duration, updated_at, synced_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const r of reviews) {
        insRev.run(
          owner, r.work_id, r.title, r.circle_name, r.release, r.rating, r.progress,
          r.review_text, r.cover_url, r.tags_json, r.vas_json, r.dl_count, r.duration, r.updated_at, now
        );
      }
    }
    if (account.sync_playlists) {
      db.prepare('DELETE FROM asmrone_playlists WHERE owner = ?').run(owner);
      db.prepare('DELETE FROM asmrone_playlist_works WHERE owner = ?').run(owner);
      const insPl = db.prepare(`
        INSERT INTO asmrone_playlists (
          owner, id, name, description, privacy, works_count, liked_count,
          user_name, filter_kind, sort_index, synced_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insPlWork = db.prepare(`
        INSERT INTO asmrone_playlist_works (
          owner, playlist_id, work_id, position, title, circle_name, release,
          rating, progress, cover_url, tags_json, vas_json, dl_count, duration, synced_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      playlists.forEach((pl, idx) => {
        const items = playlistWorksMap.get(pl.id) || [];
        insPl.run(
          owner, pl.id, pl.name, pl.description, pl.privacy,
          items.length || pl.works_count, pl.liked_count, pl.user_name,
          pl.filter_kind, idx, now
        );
        items.forEach((item, pos) => {
          insPlWork.run(
            owner, pl.id, item.work_id, pos, item.title, item.circle_name, item.release,
            item.rating, item.progress, item.cover_url, item.tags_json, item.vas_json,
            item.dl_count, item.duration, now
          );
        });
      });
    }
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch (e) {}
    throw err;
  }

  const mergeRes = mergeIntoKikoeruReviews(owner, reviews, uniquePlaylistWorkIds, !!account.mark_playlist_works);
  const localIds = getLocalWorkIdSet();
  const allSyncedIds = new Set();
  let reviewsLocalMatched = 0;
  for (const r of reviews) {
    allSyncedIds.add(r.work_id);
    if (localIds.has(r.work_id)) reviewsLocalMatched++;
  }
  let playlistLocalMatched = 0;
  for (const id of uniquePlaylistWorkIds) {
    allSyncedIds.add(id);
    if (localIds.has(id)) playlistLocalMatched++;
  }
  let localTotalMatched = 0;
  for (const id of allSyncedIds) {
    if (localIds.has(id)) localTotalMatched++;
  }
  const summary = {
    reviewsTotal: reviews.length,
    reviewsLocalMatched,
    playlistsTotal: playlists.length,
    playlistWorksUnique: uniquePlaylistWorkIds.size,
    playlistLocalMatched,
    localTotalMatched,
    remoteOnlyTotal: Math.max(0, allSyncedIds.size - localTotalMatched),
    localReviewsUpdated: mergeRes.localReviewsUpdated,
    localPlaylistMarked: mergeRes.localPlaylistMarked,
    mirrorUsed: activeBase,
  };
  saveAccount(owner, {
    last_sync_at: now,
    last_sync_summary_json: JSON.stringify(summary),
  });

  const parts = [];
  if (playlists.length) parts.push(playlists.length + ' 个播放列表');
  if (reviews.length) parts.push(reviews.length + ' 条进度/评分');
  parts.push('本地匹配 ' + localTotalMatched + ' 部');
  if (summary.remoteOnlyTotal > 0) parts.push('未入库 ' + summary.remoteOnlyTotal + ' 部');
  job.state = 'done';
  job.summary = summary;
  job.message = '同步完成：' + parts.join(' · ');
  job.finishedAt = Date.now();
}

function startSyncJob(owner) {
  if (syncRunningOwners.has(owner)) return syncJobFor(owner);
  const job = {
    state: 'running',
    message: '正在连接 asmr.one…',
    error: '',
    reviewsFetched: 0,
    reviewsTotal: 0,
    playlistsDone: 0,
    playlistsTotal: 0,
    startedAt: Date.now(),
    finishedAt: 0,
    summary: null,
  };
  syncJobs.set(owner, job);
  syncRunningOwners.add(owner);
  runSync(owner, job).catch(err => {
    job.state = 'error';
    job.error = String(err.message || err);
    job.message = '同步失败：' + job.error;
    job.finishedAt = Date.now();
  }).finally(() => {
    syncRunningOwners.delete(owner);
  });
  return job;
}

function buildWorksPayload(owner, rows, scope) {
  const localIdSet = getLocalWorkIdSet();
  if (scope === 'remote') {
    let localCount = 0;
    let remoteOnlyCount = 0;
    const out = [];
    for (const r of rows) {
      const id = Number(r.work_id);
      if (localIdSet.has(id)) {
        localCount++;
        continue;
      }
      remoteOnlyCount++;
      out.push({
        id,
        title: r.title || ('RJ' + id),
        release: r.release || '',
        dl_count: Number(r.dl_count) || 0,
        duration: Number(r.duration) || 0,
        circle: { id: 0, name: r.circle_name || '' },
        vas: safeJson(r.vas_json, []),
        tags: safeJson(r.tags_json, []),
        inLocal: false,
        progress: r.progress || '',
        userRating: r.rating != null ? r.rating : null,
        asmroneProgress: r.progress || '',
        asmroneRating: r.rating != null ? r.rating : null,
        remoteCoverUrl: r.cover_url || '',
      });
    }
    return { works: out, totalCount: rows.length, localCount, remoteOnlyCount };
  }

  const localCandidateIds = rows.map(r => Number(r.work_id)).filter(id => localIdSet.has(id));
  const localMap = getLocalWorksMap(localCandidateIds);
  const localReviews = getLocalReviewsMap(owner, localCandidateIds);
  const out = [];
  let localCount = 0;
  let remoteOnlyCount = 0;
  for (const r of rows) {
    const id = Number(r.work_id);
    const local = localMap.get(id);
    const inLocal = !!local;
    if (inLocal) localCount++;
    else remoteOnlyCount++;
    if (scope === 'local' && !inLocal) continue;
    if (scope === 'remote' && inLocal) continue;
    const rev = localReviews.get(id);
    if (inLocal) {
      out.push(Object.assign({}, local, {
        inLocal: true,
        progress: (rev && rev.progress) || r.progress || '',
        userRating: (rev && rev.rating != null) ? rev.rating : (r.rating != null ? r.rating : null),
        asmroneProgress: r.progress || '',
        asmroneRating: r.rating != null ? r.rating : null,
      }));
    } else {
      out.push({
        id,
        title: r.title || ('RJ' + id),
        release: r.release || '',
        dl_count: Number(r.dl_count) || 0,
        duration: Number(r.duration) || 0,
        circle: { id: 0, name: r.circle_name || '' },
        vas: safeJson(r.vas_json, []),
        tags: safeJson(r.tags_json, []),
        inLocal: false,
        progress: r.progress || '',
        userRating: r.rating != null ? r.rating : null,
        asmroneProgress: r.progress || '',
        asmroneRating: r.rating != null ? r.rating : null,
        remoteCoverUrl: r.cover_url || '',
      });
    }
  }
  return { works: out, totalCount: rows.length, localCount, remoteOnlyCount };
}

function coverFileFor(workId) {
  return path.join(coverDir, String(Number(workId)) + '.jpg');
}

const coverInFlight = new Map();
const failedCovers = new Map();
const COVER_FAIL_TTL_MS = 30 * 60 * 1000;

async function ensureCoverFile(owner, workId) {
  const id = Number(workId);
  if (!Number.isFinite(id) || id <= 0) throw jsonError('无效的作品 ID', 400, 'BAD_WORK_ID');
  const dest = coverFileFor(id);
  if (fs.existsSync(dest) && fs.statSync(dest).size > 200) return dest;
  const failUntil = failedCovers.get(id) || 0;
  if (failUntil > Date.now()) throw jsonError('封面暂不可用', 404, 'COVER_NOT_FOUND');
  if (failUntil) failedCovers.delete(id);
  if (coverInFlight.has(id)) return coverInFlight.get(id);

  const task = (async () => {
    const account = getAccount(owner);
    const row = db.prepare('SELECT cover_url FROM asmrone_playlist_works WHERE owner = ? AND work_id = ? LIMIT 1').get(owner, id)
      || db.prepare('SELECT cover_url FROM asmrone_reviews WHERE owner = ? AND work_id = ? LIMIT 1').get(owner, id);
    const urls = [];
    if (row && row.cover_url && /^https:\/\//i.test(String(row.cover_url))) {
      urls.push(String(row.cover_url));
    }
    for (const base of candidateBases(account.api_base)) {
      const u = base + '/api/cover/' + id + '.jpg?type=main';
      if (!urls.includes(u)) urls.push(u);
    }
    const proxy = getProxy();
    for (const url of urls) {
      try {
        await safeCurlDownload(url, dest, {
          allowHttp: false,
          proxy,
          timeoutSec: 20,
          minBytes: 200,
          expectImage: true,
          userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) KikoeruSync/1.0',
        });
        return dest;
      } catch (e) {}
    }
    failedCovers.set(id, Date.now() + COVER_FAIL_TTL_MS);
    if (failedCovers.size > 2000) failedCovers.delete(failedCovers.keys().next().value);
    throw jsonError('封面下载失败', 404, 'COVER_NOT_FOUND');
  })();
  coverInFlight.set(id, task);
  try { return await task; }
  finally { coverInFlight.delete(id); }
}

function sendCoverFile(req, res, file) {
  return safeSendFile(req, res, file, [coverDir], {
    contentType: 'image/jpeg',
    cacheControl: 'private, max-age=86400',
  });
}

async function handle(req, res, url) {
  try {
    const p = url.pathname;
    const ctx = requestContext(req);

    if (req.method === 'GET' && p === '/api/asmrone/status') {
      const acc = getAccount(ctx.owner);
      const localIds = getLocalWorkIdSet();
      const playlists = listPlaylistsWithCounts(ctx.owner, localIds);
      const counts = getReviewCounts(ctx.owner, localIds);
      const payload = {
        loggedIn: !!acc.token,
        username: acc.username || '',
        apiBase: acc.api_base || 'auto',
        mirrors: MIRRORS,
        options: {
          syncReviews: !!acc.sync_reviews,
          syncPlaylists: !!acc.sync_playlists,
          markPlaylistWorks: !!acc.mark_playlist_works,
          includeLikedPlaylists: !!acc.include_liked_playlists,
        },
        lastSyncAt: Number(acc.last_sync_at) || 0,
        summary: safeJson(acc.last_sync_summary_json, {}),
        playlists,
        counts,
        job: syncJobFor(ctx.owner),
      };
      if (ctx.admin) payload.proxy = getProxy();
      return sendJson(res, 200, payload);
    }

    if (req.method === 'POST' && p === '/api/asmrone/login') {
      const body = await readBody(req);
      const apiBase = normalizeApiBase(body.apiBase != null ? body.apiBase : getAccount(ctx.owner).api_base);
      if (ctx.admin && body.proxy !== undefined) setProxy(body.proxy);

      const pastedToken = String(body.token || '').trim().replace(/^Bearer\s+/i, '');
      let token = '';
      let username = '';
      let usedBase = apiBase;

      if (pastedToken) {
        const meRes = await asmrRequest(apiBase, '/api/auth/me', { token: pastedToken });
        usedBase = meRes.base;
        token = pastedToken;
        username = (meRes.data && meRes.data.user && meRes.data.user.name) || (meRes.data && meRes.data.name) || 'asmr.one 用户';
      } else {
        const name = String(body.name || '').trim();
        const password = String(body.password || '');
        if (!name || !password) throw jsonError('请输入 asmr.one 用户名和密码', 400, 'MISSING_CREDENTIALS');
        const loginRes = await asmrRequest(apiBase, '/api/auth/me', {
          method: 'POST',
          body: { name, password },
        });
        usedBase = loginRes.base;
        token = String(loginRes.data && loginRes.data.token || '').trim();
        if (!token) throw jsonError('登录未返回有效 Token，请检查账号密码', 401, 'ASMRONE_NO_TOKEN');
        username = String((loginRes.data && loginRes.data.user && loginRes.data.user.name) || name);
      }

      saveAccount(ctx.owner, {
        username,
        token,
        api_base: apiBase,
      });

      const job = body.autoSync === false ? syncJobFor(ctx.owner) : startSyncJob(ctx.owner);
      return sendJson(res, 200, {
        ok: true,
        username,
        apiBase,
        mirrorUsed: usedBase,
        job,
      });
    }

    if (req.method === 'POST' && p === '/api/asmrone/logout') {
      if (syncRunningOwners.has(ctx.owner)) throw jsonError('正在同步中，请稍后再退出', 409, 'SYNC_RUNNING');
      saveAccount(ctx.owner, { username: '', token: '', last_sync_at: 0, last_sync_summary_json: '{}' });
      db.prepare('DELETE FROM asmrone_playlists WHERE owner = ?').run(ctx.owner);
      db.prepare('DELETE FROM asmrone_playlist_works WHERE owner = ?').run(ctx.owner);
      db.prepare('DELETE FROM asmrone_reviews WHERE owner = ?').run(ctx.owner);
      syncJobs.delete(ctx.owner);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && p === '/api/asmrone/settings') {
      const body = await readBody(req);
      const patch = {};
      if (body.apiBase !== undefined) patch.api_base = normalizeApiBase(body.apiBase);
      if (body.syncReviews !== undefined) patch.sync_reviews = !!body.syncReviews;
      if (body.syncPlaylists !== undefined) patch.sync_playlists = !!body.syncPlaylists;
      if (body.markPlaylistWorks !== undefined) patch.mark_playlist_works = !!body.markPlaylistWorks;
      if (body.includeLikedPlaylists !== undefined) patch.include_liked_playlists = !!body.includeLikedPlaylists;
      saveAccount(ctx.owner, patch);
      if (ctx.admin && body.proxy !== undefined) setProxy(body.proxy);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && p === '/api/asmrone/sync') {
      const acc = getAccount(ctx.owner);
      if (!acc.token) throw jsonError('请先登录 asmr.one 账号', 401, 'ASMRONE_NOT_LOGGED_IN');
      if (syncRunningOwners.has(ctx.owner)) {
        return sendJson(res, 202, { ok: true, job: syncJobFor(ctx.owner) });
      }
      const job = startSyncJob(ctx.owner);
      return sendJson(res, 202, { ok: true, job });
    }

    if (req.method === 'GET' && p === '/api/asmrone/sync/status') {
      return sendJson(res, 200, syncJobFor(ctx.owner));
    }

    if (req.method === 'GET' && p === '/api/asmrone/playlists') {
      return sendJson(res, 200, { playlists: listPlaylistsWithCounts(ctx.owner) });
    }

    if (req.method === 'GET' && p === '/api/asmrone/playlist-works') {
      const id = String(url.searchParams.get('id') || '').trim();
      const scope = String(url.searchParams.get('scope') || 'all').trim();
      if (!id) throw jsonError('缺少播放列表 ID', 400, 'MISSING_ID');

      let rows = [];
      let meta = null;
      if (id === '__reviews__') {
        rows = db.prepare(`
          SELECT work_id, title, circle_name, release, rating, progress, cover_url, tags_json, vas_json, dl_count, duration
          FROM asmrone_reviews
          WHERE owner = ?
          ORDER BY updated_at DESC, work_id DESC
        `).all(ctx.owner);
        meta = { id: '__reviews__', name: 'asmr.one 全部进度与评分', description: '' };
      } else if (id === '__remote_only__') {
        const revRows = db.prepare(`
          SELECT work_id, title, circle_name, release, rating, progress, cover_url, tags_json, vas_json, dl_count, duration
          FROM asmrone_reviews WHERE owner = ?
        `).all(ctx.owner);
        const plRows = db.prepare(`
          SELECT work_id, title, circle_name, release, rating, progress, cover_url, tags_json, vas_json, dl_count, duration
          FROM asmrone_playlist_works WHERE owner = ? ORDER BY position ASC
        `).all(ctx.owner);
        const merged = new Map();
        for (const r of revRows) merged.set(Number(r.work_id), r);
        for (const r of plRows) {
          if (!merged.has(Number(r.work_id))) merged.set(Number(r.work_id), r);
        }
        rows = Array.from(merged.values());
        meta = { id: '__remote_only__', name: 'asmr.one 未入库作品', description: '你在 asmr.one 收藏过但本地尚未下载的作品' };
        const result = buildWorksPayload(ctx.owner, rows, 'remote');
        return sendJson(res, 200, Object.assign({ playlist: meta }, result));
      } else {
        const pl = db.prepare('SELECT id, name, description, user_name, privacy, works_count FROM asmrone_playlists WHERE owner = ? AND id = ?').get(ctx.owner, id);
        if (!pl) throw jsonError('播放列表不存在', 404, 'PLAYLIST_NOT_FOUND');
        meta = { id: pl.id, name: pl.name, description: pl.description || '', userName: pl.user_name || '' };
        rows = db.prepare(`
          SELECT work_id, title, circle_name, release, rating, progress, cover_url, tags_json, vas_json, dl_count, duration
          FROM asmrone_playlist_works
          WHERE owner = ? AND playlist_id = ?
          ORDER BY position ASC
        `).all(ctx.owner, id);
      }
      const result = buildWorksPayload(ctx.owner, rows, scope);
      return sendJson(res, 200, Object.assign({ playlist: meta }, result));
    }

    const coverMatch = p.match(/^\/api\/asmrone\/cover\/(\d+)$/);
    if ((req.method === 'GET' || req.method === 'HEAD') && coverMatch) {
      const file = await ensureCoverFile(ctx.owner, Number(coverMatch[1]));
      return sendCoverFile(req, res, file);
    }

    return sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    return sendJson(res, err.status || 500, {
      error: err.message || '服务器错误',
      code: err.code || 'ASMRONE_ERROR',
    });
  }
}

module.exports = { handle };
