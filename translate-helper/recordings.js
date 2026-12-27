'use strict';

// Local recordings library: scans configured host folders, groups video/audio
// variants of the same recording, serves thumbnails and byte-range media.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);
const BASE = __dirname;
const appConfig = JSON.parse(fs.readFileSync(path.join(BASE, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
const dataDir = path.dirname(appConfig.dbPath || path.join(BASE, 'kikoeru.sqlite'));
const coverRoot = appConfig.recordingCoverRoot || path.join(dataDir, 'recordings-covers');
const VIDEO_EXTS = ['mp4', 'mkv', 'webm', 'mov', 'm4v'];
const AUDIO_EXTS = ['m4a', 'mp3', 'aac', 'wav', 'flac', 'ogg', 'opus', 'wma'];
const MEDIA_EXTS = new Set(VIDEO_EXTS.concat(AUDIO_EXTS));
const MIME = {
  mp4: 'video/mp4', mkv: 'video/x-matroska', webm: 'video/webm', mov: 'video/quicktime', m4v: 'video/mp4',
  m4a: 'audio/mp4', mp3: 'audio/mpeg', aac: 'audio/aac', wav: 'audio/wav', flac: 'audio/flac',
  ogg: 'audio/ogg', opus: 'audio/ogg', wma: 'audio/x-ms-wma',
};
const INDEX_TTL_MS = 20000;
let indexCache = null;
let indexAt = 0;
const thumbPromises = new Map();
const codecCache = new Map();

function normalizeTitle(text) {
  return String(text || '').replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '').replace(/\s+/g, ' ').trim();
}
function getRoots() {
  const raw = Array.isArray(appConfig.recordingRoots) ? appConfig.recordingRoots : [];
  return raw.map(function(item) {
    if (typeof item === 'string') {
      const p = String(item);
      const name = path.basename(p);
      return {
        name: name,
        path: p,
        diet: matchesAnyKeyword(p, HUN_FOLDER_KEYWORDS) ? '荤' : '素',
        subfolderAsSource: name === '录播',
        dedupe: false,
      };
    }
    if (!item || typeof item !== 'object' || !item.path) return null;
    const p = String(item.path);
    const name = String(item.name || path.basename(p));
    const diet = item.diet === '荤' || item.diet === '素'
      ? item.diet
      : (matchesAnyKeyword(p, HUN_FOLDER_KEYWORDS) ? '荤' : '素');
    return {
      name: name,
      path: p,
      diet: diet,
      subfolderAsSource: !!item.subfolderAsSource || name === '录播',
      dedupe: !!item.dedupe,
    };
  }).filter(function(root) { return root && root.path && fs.existsSync(root.path); });
}
const STREAMER_ALIASES = (function() {
  const out = Object.create(null);
  const raw = appConfig.recordingAliases;
  if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) {
      const nk = normalizeTitle(k).toLowerCase();
      const nv = normalizeTitle(v);
      if (nk && nv) out[nk] = nv;
    }
  }
  return out;
})();
const HUN_FOLDER_KEYWORDS = Array.isArray(appConfig.recordingHunFolderKeywords)
  ? appConfig.recordingHunFolderKeywords.map(s => String(s || '').toLowerCase()).filter(Boolean)
  : [];
const HUN_TITLE_KEYWORDS = Array.isArray(appConfig.recordingHunTitleKeywords)
  ? appConfig.recordingHunTitleKeywords.map(s => String(s || '').toLowerCase()).filter(Boolean)
  : ['🔞', 'r18', 'r-18'];
function matchesAnyKeyword(text, list) {
  if (!text || !list.length) return false;
  const lower = String(text).toLowerCase();
  for (let i = 0; i < list.length; i++) {
    if (lower.indexOf(list[i]) >= 0) return true;
  }
  return false;
}
function canonicalStreamerName(raw) {
  const s = normalizeTitle(raw);
  if (!s || s === '.') return '';
  const lower = s.toLowerCase();
  if (lower === 'manual') return '';
  return STREAMER_ALIASES[lower] || s;
}
function classifyDiet(root, relFolder, title) {
  if (root && root.diet === '荤') return '荤';
  if (matchesAnyKeyword(relFolder, HUN_FOLDER_KEYWORDS)) return '荤';
  if (matchesAnyKeyword(title, HUN_TITLE_KEYWORDS)) return '荤';
  return (root && root.diet) || '素';
}
function parseRecordingDate(title, fallbackMs) {
  const m = String(title || '').match(/(20\d{2})[._-]?(\d{2})[._-]?(\d{2})/);
  if (m) {
    const month = Number(m[2]), day = Number(m[3]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) return m[1] + '-' + m[2] + '-' + m[3];
  }
  try {
    const d = new Date(Number(fallbackMs) || Date.now());
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  } catch (e) { return ''; }
}
function extOf(file) { return String(path.extname(file) || '').slice(1).toLowerCase(); }
function variantRank(ext) {
  const vi = VIDEO_EXTS.indexOf(ext);
  if (vi >= 0) return vi;
  const ai = AUDIO_EXTS.indexOf(ext);
  return 100 + (ai >= 0 ? ai : 50);
}

function buildIndex(force) {
  const now = Date.now();
  if (!force && indexCache && now - indexAt < INDEX_TTL_MS) return indexCache;
  const roots = getRoots();
  const groups = new Map();
  const seenCanonical = new Set();
  roots.forEach(function(root, rootIndex) {
    const walk = function(dir) {
      let list;
      try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
      for (const ent of list) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) { walk(full); continue; }
        if (!ent.isFile()) continue;
        const ext = extOf(ent.name);
        if (!MEDIA_EXTS.has(ext)) continue;
        const base = ent.name.slice(0, -(ext.length + 1));
        const cleanTitle = normalizeTitle(base);
        const normalized = cleanTitle.toLowerCase();
        if (!normalized) continue;
        const relFolder = path.relative(root.path, dir);
        const topSub = relFolder && relFolder !== '.' ? relFolder.split(/[\\/]+/)[0] : '';
        const sourceName = root.subfolderAsSource
          ? (canonicalStreamerName(topSub) || root.name)
          : (canonicalStreamerName(root.name) || root.name);
        const canonicalKey = sourceName + '\u0000' + normalized;
        if (root.dedupe && seenCanonical.has(canonicalKey)) continue;
        const diet = classifyDiet(root, relFolder, cleanTitle);
        const baseKey = rootIndex + '\u0000' + normalized;
        const existingBase = groups.get(baseKey);
        const key = existingBase && existingBase.source !== sourceName
          ? (rootIndex + '\u0000' + sourceName + '\u0000' + normalized)
          : baseKey;
        let group = groups.get(key);
        if (!group) {
          group = {
            key: key,
            base: cleanTitle,
            title: cleanTitle,
            root: root,
            rootIndex: rootIndex,
            source: sourceName,
            diet: diet,
            files: [],
          };
          groups.set(key, group);
        } else if (diet === '荤') {
          group.diet = '荤';
        }
        let stat = null;
        try { stat = fs.statSync(full); } catch (e) {}
        group.files.push({
          ext: ext, path: full, size: stat ? stat.size : 0, mtime: stat ? stat.mtimeMs : 0,
          kind: VIDEO_EXTS.indexOf(ext) >= 0 ? 'video' : 'audio',
          folder: relFolder,
        });
        if (!root.dedupe) seenCanonical.add(canonicalKey);
      }
    };
    walk(root.path);
  });

  const entries = [];
  const byId = new Map();
  const sourceCounts = new Map();
  for (const group of groups.values()) {
    const files = group.files.slice().sort(function(a, b) {
      const diff = variantRank(a.ext) - variantRank(b.ext);
      return diff || b.size - a.size;
    });
    if (!files.length) continue;
    const primary = files[0];
    const title = group.title;
    const date = parseRecordingDate(title, primary.mtime);
    const id = crypto.createHash('sha1').update(group.key).digest('hex').slice(0, 16);
    const item = {
      id: id, title: title, date: date, source: group.source, diet: group.diet || '素',
      folder: primary.folder,
      primaryExt: primary.ext, primaryKind: primary.kind,
      variants: files.map(function(f) { return { ext: f.ext, size: f.size, kind: f.kind, path: f.path }; }),
      dateSort: date || '0000-00-00', mtime: primary.mtime || 0, size: primary.size || 0, path: primary.path,
    };
    entries.push(item);
    byId.set(id, item);
    sourceCounts.set(item.source, (sourceCounts.get(item.source) || 0) + 1);
  }
  entries.sort(function(a, b) {
    return String(b.dateSort).localeCompare(String(a.dateSort)) || (b.mtime - a.mtime) || a.title.localeCompare(b.title);
  });
  const sources = Array.from(sourceCounts.entries()).sort(function(a, b) {
    return (b[1] - a[1]) || String(a[0]).localeCompare(String(b[0]));
  }).map(function(pair) { return pair[0]; });
  indexCache = { entries: entries, byId: byId, roots: roots, sources: sources, at: now };
  indexAt = now;
  return indexCache;
}

function publicItem(item) {
  const meta = metaForItem(item);
  return {
    id: item.id, title: item.title, date: item.date, dateSort: item.dateSort || '',
    source: item.source, diet: item.diet || '素', folder: item.folder,
    primaryExt: item.primaryExt, primaryKind: item.primaryKind,
    variants: item.variants.map(function(v) { return { ext: v.ext, size: v.size, kind: v.kind }; }),
    duration: meta && typeof meta.duration === 'number' ? meta.duration : null,
    hasAudio: meta && typeof meta.hasAudio === 'boolean' ? meta.hasAudio : null,
    mtime: Math.round(Number(item.mtime) || 0),
    size: Number(item.size) || 0,
  };
}
function indexOrReply() {
  indexCache = buildIndex(false);
  return indexCache;
}

function requestContext(req) {
  const secret = String(appConfig.helperProxySecret || '');
  if (!secret || String(req.headers['x-kikoeru-proxy-secret'] || '') !== secret) return null;
  let owner = String(req.headers['x-kikoeru-user'] || '');
  let group = String(req.headers['x-kikoeru-group'] || '');
  try { owner = decodeURIComponent(owner); } catch (e) {}
  try { group = decodeURIComponent(group); } catch (e) {}
  return { owner: owner.trim(), group: group.trim(), admin: group.trim() === 'administrator' };
}
function sendJson(res, status, body) {
  if (res.headersSent) return;
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
  });
  res.end(text);
}

function escapeXml(text) {
  return String(text || '').replace(/[<>&"']/g, function(c) { return { '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]; });
}
function fallbackSvg(item) {
  const title = escapeXml(item.source || '录播');
  const date = escapeXml(item.date || '');
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360">' +
    '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#1f2937"/><stop offset="1" stop-color="#0b1220"/></linearGradient></defs>' +
    '<rect width="640" height="360" fill="url(#g)"/>' +
    '<circle cx="320" cy="164" r="46" fill="rgba(255,255,255,.16)" stroke="rgba(255,255,255,.55)" stroke-width="2"/>' +
    '<path d="M306 142 L352 164 L306 186 Z" fill="#fff"/>' +
    '<text x="320" y="276" text-anchor="middle" fill="rgba(255,255,255,.86)" font-family="Microsoft YaHei, Noto Sans CJK SC, sans-serif" font-size="23">' + title + '</text>' +
    '<text x="320" y="310" text-anchor="middle" fill="rgba(255,255,255,.5)" font-family="Arial, sans-serif" font-size="16">' + date + '</text>' +
    '</svg>';
  return Buffer.from(svg, 'utf8');
}

function ffmpegPath() {
  const probe = String(appConfig.ffprobe || '');
  if (probe) return path.join(path.dirname(probe), process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  return 'ffmpeg';
}
function ffprobePath() {
  return String(appConfig.ffprobe || 'ffprobe');
}
async function videoCodecFor(id, file) {
  let cacheKey = id + '|' + file;
  try {
    const stat = fs.statSync(file);
    cacheKey += '|' + stat.size + '|' + Math.round(stat.mtimeMs);
  } catch (e) {}
  if (codecCache.has(cacheKey)) return codecCache.get(cacheKey);
  let codec = 'unknown';
  try {
    const result = await execFileAsync(ffprobePath(), ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name', '-of', 'default=nw=1:nk=1', file], {
      windowsHide: true, timeout: 8000, maxBuffer: 1024 * 1024,
    });
    codec = String(result.stdout || '').trim().toLowerCase() || 'unknown';
  } catch (e) { codec = 'invalid'; }
  codecCache.set(cacheKey, codec);
  return codec;
}
const metaCachePath = appConfig.recordingMetaPath || path.join(dataDir, 'recordings-meta-cache.json');
let metaCache = null;
let metaSaveTimer = 0;
let metaActive = 0;
const metaQueue = [];
const metaQueued = new Set();
const META_CONCURRENCY = 4;
function loadMetaCache() {
  if (metaCache) return metaCache;
  try {
    const raw = JSON.parse(fs.readFileSync(metaCachePath, 'utf8'));
    metaCache = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch (e) { metaCache = {}; }
  return metaCache;
}
function saveMetaCacheSoon() {
  if (metaSaveTimer) return;
  metaSaveTimer = setTimeout(function() {
    metaSaveTimer = 0;
    try {
      fs.mkdirSync(path.dirname(metaCachePath), { recursive: true });
      const tmp = metaCachePath + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(metaCache || {}), 'utf8');
      fs.renameSync(tmp, metaCachePath);
    } catch (e) {}
  }, 1000);
}
function metaSignature(item) {
  const primary = item.variants && item.variants[0];
  return item.primaryExt + '|' + (primary ? primary.size : 0) + '|' + Math.round(Number(item.mtime) || 0);
}
function metaForItem(item) {
  const cache = loadMetaCache();
  const meta = cache[item.id];
  return meta && meta.sig === metaSignature(item) ? meta : null;
}
async function probeFormatDuration(file) {
  const result = await execFileAsync(ffprobePath(), ['-v', 'error', '-show_entries', 'format=duration', '-of', 'json', file], {
    windowsHide: true, timeout: 12000, maxBuffer: 1024 * 1024,
  });
  try {
    const data = JSON.parse(result.stdout || '{}');
    const duration = parseFloat(data.format && data.format.duration);
    return isFinite(duration) && duration > 0 ? duration : null;
  } catch (e) { return null; }
}
async function probeMeta(item) {
  const primary = item.variants && item.variants[0];
  if (!primary || !primary.path) return null;
  let hasAudio = item.variants.some(function(v) { return v.kind === 'audio'; });
  let duration = null;
  try {
    const result = await execFileAsync(ffprobePath(), ['-v', 'error', '-show_entries', 'format=duration', '-show_entries', 'stream=codec_type', '-of', 'json', primary.path], {
      windowsHide: true, timeout: 12000, maxBuffer: 1024 * 1024,
    });
    const data = JSON.parse(result.stdout || '{}');
    const streams = Array.isArray(data.streams) ? data.streams : [];
    if (streams.some(function(s) { return s.codec_type === 'audio'; })) hasAudio = true;
    const d = parseFloat(data.format && data.format.duration);
    if (isFinite(d) && d > 0) duration = d;
  } catch (e) {}
  if (duration === null) {
    const alt = item.variants.find(function(v) { return v.path !== primary.path; });
    if (alt && alt.path) {
      try { duration = await probeFormatDuration(alt.path); } catch (e) {}
    }
  }
  return { sig: metaSignature(item), duration: duration !== null ? Math.round(duration * 10) / 10 : null, hasAudio: hasAudio };
}
function pumpMeta() {
  while (metaActive < META_CONCURRENCY && metaQueue.length) {
    const id = metaQueue.shift();
    const idx = indexCache;
    const item = idx && idx.byId.get(id);
    if (!item || metaForItem(item)) { metaQueued.delete(id); continue; }
    metaActive++;
    probeMeta(item).then(function(meta) {
      if (!meta) return;
      const cache = loadMetaCache();
      cache[id] = meta;
      saveMetaCacheSoon();
    }).catch(function() {}).finally(function() {
      metaActive--;
      metaQueued.delete(id);
      pumpMeta();
    });
  }
}
function warmMeta(entries) {
  loadMetaCache();
  let queued = 0;
  for (const item of entries) {
    if (metaForItem(item) || metaQueued.has(item.id)) continue;
    metaQueued.add(item.id);
    metaQueue.push(item.id);
    queued++;
  }
  if (queued) pumpMeta();
}
function metaPendingCount(entries) {
  let pending = 0;
  for (const item of entries) if (!metaForItem(item)) pending++;
  return pending;
}
async function ensureThumb(item) {
  const target = path.join(coverRoot, item.id + '.jpg');
  try { if (fs.existsSync(target) && fs.statSync(target).size > 100) return target; } catch (e) {}
  if (!item.variants.some(function(v) { return v.kind === 'video'; })) return null;
  if (thumbPromises.has(item.id)) return thumbPromises.get(item.id);
  const promise = (async function() {
    const fresh = buildIndex(false).byId.get(item.id);
    if (!fresh) return null;
    const video = fresh.variants.find(function(v) { return v.kind === 'video'; });
    const sourcePath = video && video.path;
    if (!sourcePath) return null;
    try { fs.mkdirSync(coverRoot, { recursive: true }); } catch (e) {}
    const tmp = target + '.' + process.pid + '.' + Date.now() + '.tmp.jpg';
    const argsBase = ['-hide_banner', '-loglevel', 'error', '-y'];
    for (const seek of ['3', '0']) {
      try {
        await execFileAsync(ffmpegPath(), argsBase.concat(['-ss', seek, '-i', sourcePath, '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '4', tmp]), { windowsHide: true, timeout: 30000, maxBuffer: 4 * 1024 * 1024 });
        if (fs.existsSync(tmp) && fs.statSync(tmp).size > 100) {
          try { fs.renameSync(tmp, target); } catch (e) {}
          return target;
        }
      } catch (e) {}
      try { fs.rmSync(tmp, { force: true }); } catch (e) {}
    }
    return null;
  })().finally(function() { thumbPromises.delete(item.id); });
  thumbPromises.set(item.id, promise);
  return promise;
}

function parseRange(header, size) {
  if (!header) return null;
  const m = String(header).match(/^bytes=(\d*)-(\d*)$/);
  if (!m) return false;
  let start, end;
  if (m[1] === '' && m[2] === '') return false;
  if (m[1] === '') {
    const suffix = Number(m[2]);
    if (!Number.isFinite(suffix) || suffix <= 0) return false;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Number(m[2]);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return false;
    end = Math.min(end, size - 1);
  }
  if (start > end || start >= size) return false;
  return { start: start, end: end };
}

async function handle(req, res, url) {
  try {
    const ctx = requestContext(req);
    if (!ctx) return sendJson(res, 401, { error: '未授权' });
    if (!ctx.admin) return sendJson(res, 403, { error: '仅管理员可以访问录播' });
    const p = url.pathname;
    const index = indexOrReply();

    if (req.method === 'GET' && p === '/api/recordings/list') {
      const refresh = url.searchParams.get('refresh') === '1';
      if (refresh) { indexCache = buildIndex(true); }
      const idx = indexCache;
      const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
      const source = String(url.searchParams.get('source') || '').trim();
      const diet = String(url.searchParams.get('diet') || '').trim();
      let items = idx.entries;
      if (diet) items = items.filter(function(it) { return it.diet === diet; });
      if (source) items = items.filter(function(it) { return it.source === source; });
      if (q) items = items.filter(function(it) { return (it.title + ' ' + it.source + ' ' + it.diet + ' ' + it.folder).toLowerCase().indexOf(q) >= 0; });
      warmMeta(idx.entries);
      return sendJson(res, 200, {
        items: items.map(publicItem), total: items.length, allTotal: idx.entries.length,
        diets: ['素', '荤'],
        sources: Array.isArray(idx.sources) ? idx.sources : idx.roots.map(function(r) { return r.name; }),
        updatedAt: idx.at,
        metaPending: metaPendingCount(idx.entries),
      });
    }
    if (req.method === 'GET' && p === '/api/recordings/item') {
      const item = indexCache.byId.get(String(url.searchParams.get('id') || ''));
      if (!item) return sendJson(res, 404, { error: '录播不存在或已从目录移除' });
      const out = publicItem(item);
      const video = item.variants.find(function(v) { return v.kind === 'video'; });
      if (video) out.videoCodec = await videoCodecFor(item.id, video.path);
      return sendJson(res, 200, out);
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && p === '/api/recordings/thumb') {
      const item = indexCache.byId.get(String(url.searchParams.get('id') || ''));
      if (!item) return sendJson(res, 404, { error: '录播不存在' });
      const img = await ensureThumb(item);
      if (img) {
        const size = fs.statSync(img).size;
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': size, 'Cache-Control': 'private, max-age=86400' });
        if (req.method === 'HEAD') return res.end();
        return fs.createReadStream(img).pipe(res);
      }
      const svg = fallbackSvg(item);
      res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Content-Length': svg.length, 'Cache-Control': 'private, max-age=3600' });
      return res.end(req.method === 'HEAD' ? undefined : svg);
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && p === '/api/recordings/media') {
      const item = indexCache.byId.get(String(url.searchParams.get('id') || ''));
      if (!item) return sendJson(res, 404, { error: '录播不存在' });
      const ext = String(url.searchParams.get('ext') || item.primaryExt).toLowerCase();
      const variant = item.variants.find(function(v) { return v.ext === ext; });
      if (!variant) return sendJson(res, 404, { error: '没有这个格式的录播文件' });
      const fresh = buildIndex(false).byId.get(item.id) || item;
      const freshVariant = fresh.variants.find(function(v) { return v.ext === ext; }) || variant;
      const filePath = freshVariant.path;
      if (!filePath) return sendJson(res, 404, { error: '录播文件不存在' });
      let stat;
      try { stat = fs.statSync(filePath); } catch (e) { return sendJson(res, 404, { error: '录播文件不存在' }); }
      const size = stat.size;
      const range = parseRange(req.headers.range, size);
      if (range === false) {
        res.writeHead(416, { 'Content-Range': 'bytes */' + size, 'Accept-Ranges': 'bytes' });
        return res.end();
      }
      const start = range ? range.start : 0;
      const end = range ? range.end : size - 1;
      const headers = {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Content-Length': end - start + 1,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'private, max-age=0, no-store',
      };
      if (range) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size;
      res.writeHead(range ? 206 : 200, headers);
      if (req.method === 'HEAD') return res.end();
      const stream = fs.createReadStream(filePath, { start: start, end: end });
      stream.on('error', function() { if (!res.headersSent) res.writeHead(500); res.destroy(); });
      res.on('close', function() { try { stream.destroy(); } catch (e) {} });
      stream.pipe(res);
      return;
    }
    return sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    console.error('[recordings]', err && err.message || err);
    if (!res.headersSent) return sendJson(res, 500, { error: String(err.message || err) });
  }
}

// Warm duration/audio metadata in the background after startup so the
// recordings gallery can render it without delaying the list response.
setTimeout(function() {
  try {
    const idx = buildIndex(false);
    warmMeta(idx.entries);
  } catch (e) {}
}, 1200);

module.exports = { handle };
