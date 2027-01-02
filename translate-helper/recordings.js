'use strict';

// Local recordings library: scans configured host folders asynchronously,
// groups video/audio variants, serves thumbnails and byte-range media streams.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { pipeline } = require('stream');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { verifyRequestContext, sendJson, safeSendFile, httpError } = require('./http-common');

const execFileAsync = promisify(execFile);
const BASE = __dirname;
const appConfig = JSON.parse(fs.readFileSync(path.join(BASE, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
const dataDir = path.dirname(appConfig.dbPath || path.join(BASE, 'kikoeru.sqlite'));
const coverRoot = appConfig.recordingCoverRoot || path.join(dataDir, 'recordings-covers');
const audioCacheRoot = appConfig.recordingAudioCacheRoot || path.join(BASE, '..', 'books', 'temp', 'recordings-audio-cache');
const AUDIO_CACHE_MAX_BYTES = Number(appConfig.recordingAudioCacheMaxBytes) || (3 * 1024 * 1024 * 1024);
const AUDIO_CACHE_MAX_FILES = Number(appConfig.recordingAudioCacheMaxFiles) || 40;
const AUDIO_EXTRACT_CONCURRENCY = 2;
const M4A_COPY_CODECS = new Set(['aac', 'mp3', 'alac']);
const proxySecret = String(appConfig.helperProxySecret || '');

const VIDEO_EXTS = ['mp4', 'mkv', 'webm', 'mov', 'm4v'];
const AUDIO_EXTS = ['m4a', 'mp3', 'aac', 'wav', 'flac', 'ogg', 'opus', 'wma'];
const MEDIA_EXTS = new Set(VIDEO_EXTS.concat(AUDIO_EXTS));
const IGNORED_TEMP_RE = /(?:\.(?:tmp|temp|merging)\.[^.]+$|\.(?:tmp|temp|part|ytdl|download)$|\.part-frag\d+|\.f\d{2,4}\.[^.]+$)/i;
const SAFE_STEM_TRUNC_RE = /_[0-9a-f]{6}$/;

function isIgnoredTempFile(fileName) {
  const name = String(fileName || '');
  if (!name || name.startsWith('.') || name.startsWith('~')) return true;
  return IGNORED_TEMP_RE.test(name);
}
const MIME = {
  mp4: 'video/mp4', mkv: 'video/x-matroska', webm: 'video/webm', mov: 'video/quicktime', m4v: 'video/mp4',
  m4a: 'audio/mp4', mp3: 'audio/mpeg', aac: 'audio/aac', wav: 'audio/wav', flac: 'audio/flac',
  ogg: 'audio/ogg', opus: 'audio/ogg', wma: 'audio/x-ms-wma',
};
const INDEX_TTL_MS = 180000;
let indexCache = null;
let indexAt = 0;
let indexRefreshPromise = null;

const thumbPromises = new Map();
const failedThumbs = new Map();
let thumbActive = 0;
const thumbQueue = [];
const THUMB_CONCURRENCY = 2;

const audioExtractPromises = new Map();
let audioExtractActive = 0;
const audioExtractQueue = [];
let audioPruneTimer = 0;

function normalizeTitle(text) {
  return String(text || '').replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '').replace(/\s+/g, ' ').trim();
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

function getRoots() {
  const raw = Array.isArray(appConfig.recordingRoots) ? appConfig.recordingRoots : [];
  return raw.map(function(item) {
    if (typeof item === 'string') {
      const p = String(item);
      const name = path.basename(p);
      return {
        name,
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
      name,
      path: p,
      diet,
      subfolderAsSource: !!item.subfolderAsSource || name === '录播',
      dedupe: !!item.dedupe,
    };
  }).filter(function(root) { return root && root.path && fs.existsSync(root.path); });
}

const STREAMER_ALIAS_ENTRIES = Object.entries(STREAMER_ALIASES).sort((a, b) => b[0].length - a[0].length);

function canonicalStreamerName(raw) {
  const s = normalizeTitle(raw);
  if (!s || s === '.') return '';
  const lower = s.toLowerCase();
  if (lower === 'manual') return '';
  if (STREAMER_ALIASES[lower]) return STREAMER_ALIASES[lower];
  for (let i = 0; i < STREAMER_ALIAS_ENTRIES.length; i++) {
    if (lower.indexOf(STREAMER_ALIAS_ENTRIES[i][0]) >= 0) return STREAMER_ALIAS_ENTRIES[i][1];
  }
  return s;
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

async function buildIndexAsync(force) {
  const now = Date.now();
  if (!force && indexCache && now - indexAt < INDEX_TTL_MS) return indexCache;
  if (indexRefreshPromise) return indexRefreshPromise;

  indexRefreshPromise = (async function() {
    const roots = getRoots();
    const groups = new Map();
    const seenCanonical = new Set();

    for (let rootIndex = 0; rootIndex < roots.length; rootIndex++) {
      const root = roots[rootIndex];
      const walk = async function(dir) {
        let list;
        try { list = await fsp.readdir(dir, { withFileTypes: true }); } catch (e) { return; }
        for (const ent of list) {
          if (ent.isSymbolicLink && ent.isSymbolicLink()) continue;
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) {
            await walk(full);
            continue;
          }
          if (!ent.isFile()) continue;
          if (isIgnoredTempFile(ent.name)) continue;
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
          const truncPrefixKey = (normalized.length > 115)
            ? ('p:' + sourceName + '\u0000' + normalized.slice(0, 120).trim())
            : '';
          const archivedPrefixKey = (normalized.length > 110 && SAFE_STEM_TRUNC_RE.test(normalized))
            ? ('p:' + sourceName + '\u0000' + normalized.slice(0, -7).trim())
            : '';
          if (root.dedupe && (seenCanonical.has(canonicalKey) || (truncPrefixKey && seenCanonical.has(truncPrefixKey)))) continue;
          const diet = classifyDiet(root, relFolder, cleanTitle);
          const baseKey = rootIndex + '\u0000' + normalized;
          const existingBase = groups.get(baseKey);
          const key = existingBase && existingBase.source !== sourceName
            ? (rootIndex + '\u0000' + sourceName + '\u0000' + normalized)
            : baseKey;
          let group = groups.get(key);
          if (!group) {
            group = {
              key,
              base: cleanTitle,
              title: cleanTitle,
              root,
              rootIndex,
              source: sourceName,
              diet,
              files: [],
            };
            groups.set(key, group);
          } else if (diet === '荤') {
            group.diet = '荤';
          }
          let stat = null;
          try { stat = await fsp.stat(full); } catch (e) {}
          group.files.push({
            ext, path: full, size: stat ? stat.size : 0, mtime: stat ? stat.mtimeMs : 0,
            kind: VIDEO_EXTS.indexOf(ext) >= 0 ? 'video' : 'audio',
            folder: relFolder,
          });
          if (!root.dedupe) {
            seenCanonical.add(canonicalKey);
            if (archivedPrefixKey) seenCanonical.add(archivedPrefixKey);
            if (truncPrefixKey) seenCanonical.add(truncPrefixKey);
          }
        }
      };
      await walk(root.path);
    }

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
        id, title, date, source: group.source, diet: group.diet || '素',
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
    const finishedAt = Date.now();
    indexCache = { entries, byId, roots, sources, at: finishedAt };
    indexAt = finishedAt;
    return indexCache;
  })().finally(function() {
    indexRefreshPromise = null;
  });

  return indexRefreshPromise;
}

async function ensureIndexReady(force) {
  if (force || !indexCache) return buildIndexAsync(true);
  if (Date.now() - indexAt >= INDEX_TTL_MS && !indexRefreshPromise) {
    // Refresh in background without blocking media or gallery requests
    buildIndexAsync(true).catch(err => console.warn('[recordings] background index refresh failed:', err.message));
  }
  return indexCache;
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

const metaCachePath = appConfig.recordingMetaPath || path.join(dataDir, 'recordings-meta-cache.json');
let metaCache = null;
let metaSaveTimer = 0;
let metaSaving = false;
let metaDirty = false;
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

async function flushMetaCache() {
  if (metaSaving || !metaDirty) return;
  metaSaving = true;
  metaDirty = false;
  const tmp = metaCachePath + '.' + process.pid + '.tmp';
  try {
    await fsp.mkdir(path.dirname(metaCachePath), { recursive: true });
    await fsp.writeFile(tmp, JSON.stringify(metaCache || {}), 'utf8');
    try {
      await fsp.rename(tmp, metaCachePath);
    } catch (renameErr) {
      if (renameErr && (renameErr.code === 'EPERM' || renameErr.code === 'EBUSY' || renameErr.code === 'EACCES')) {
        await new Promise(r => setTimeout(r, 250));
        await fsp.rename(tmp, metaCachePath);
      } else {
        throw renameErr;
      }
    }
  } catch (e) {
    metaDirty = true;
    console.warn('[recordings] failed to persist meta cache:', e.message);
    try { await fsp.rm(tmp, { force: true }); } catch (_) {}
  } finally {
    metaSaving = false;
    if (metaDirty) saveMetaCacheSoon();
  }
}

function saveMetaCacheSoon() {
  metaDirty = true;
  if (metaSaveTimer) return;
  metaSaveTimer = setTimeout(function() {
    metaSaveTimer = 0;
    flushMetaCache();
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

async function videoCodecFor(item, file) {
  const existingMeta = metaForItem(item);
  if (existingMeta && existingMeta.videoCodec) return existingMeta.videoCodec;
  let codec = 'unknown';
  try {
    const result = await execFileAsync(ffprobePath(), ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name', '-of', 'default=nw=1:nk=1', file], {
      windowsHide: true, timeout: 8000, maxBuffer: 1024 * 1024,
    });
    codec = String(result.stdout || '').trim().toLowerCase() || 'unknown';
  } catch (e) { codec = 'invalid'; }
  const cache = loadMetaCache();
  const sig = metaSignature(item);
  cache[item.id] = Object.assign({}, existingMeta || { sig, duration: null, hasAudio: null }, { sig, videoCodec: codec });
  saveMetaCacheSoon();
  return codec;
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
  let videoCodec = null;
  try {
    const result = await execFileAsync(ffprobePath(), ['-v', 'error', '-show_entries', 'format=duration', '-show_entries', 'stream=codec_type,codec_name', '-of', 'json', primary.path], {
      windowsHide: true, timeout: 12000, maxBuffer: 1024 * 1024,
    });
    const data = JSON.parse(result.stdout || '{}');
    const streams = Array.isArray(data.streams) ? data.streams : [];
    if (streams.some(function(s) { return s.codec_type === 'audio'; })) hasAudio = true;
    const vStream = streams.find(function(s) { return s.codec_type === 'video' && s.codec_name; });
    if (vStream) videoCodec = String(vStream.codec_name).toLowerCase();
    const d = parseFloat(data.format && data.format.duration);
    if (isFinite(d) && d > 0) duration = d;
  } catch (e) {}
  if (duration === null) {
    const alt = item.variants.find(function(v) { return v.path !== primary.path; });
    if (alt && alt.path) {
      try { duration = await probeFormatDuration(alt.path); } catch (e) {}
    }
  }
  const out = { sig: metaSignature(item), duration: duration !== null ? Math.round(duration * 10) / 10 : null, hasAudio };
  if (videoCodec) out.videoCodec = videoCodec;
  return out;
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
      cache[id] = Object.assign({}, cache[id] || {}, meta);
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

function runWithThumbSlot(fn) {
  return new Promise((resolve, reject) => {
    const run = () => {
      thumbActive++;
      Promise.resolve().then(fn).then(resolve, reject).finally(() => {
        thumbActive = Math.max(0, thumbActive - 1);
        if (thumbQueue.length) thumbQueue.shift()();
      });
    };
    if (thumbActive < THUMB_CONCURRENCY) run();
    else thumbQueue.push(run);
  });
}

async function ensureThumb(item) {
  const target = path.join(coverRoot, item.id + '.jpg');
  try {
    const st = await fsp.stat(target);
    if (st.size > 100) return target;
  } catch (e) {}
  const video = item.variants.find(function(v) { return v.kind === 'video'; });
  if (!video || !video.path) return null;
  const sig = metaSignature(item);
  if (failedThumbs.get(item.id) === sig) return null;
  if (thumbPromises.has(item.id)) return thumbPromises.get(item.id);

  const promise = runWithThumbSlot(async function() {
    try {
      const st = await fsp.stat(target);
      if (st.size > 100) return target;
    } catch (e) {}
    const sourcePath = video.path;
    try { await fsp.mkdir(coverRoot, { recursive: true }); } catch (e) {}
    const tmp = target + '.' + process.pid + '.' + Date.now() + '.tmp.jpg';
    const argsBase = ['-hide_banner', '-loglevel', 'error', '-y'];
    for (const seek of ['3', '0']) {
      try {
        await execFileAsync(ffmpegPath(), argsBase.concat(['-ss', seek, '-i', sourcePath, '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '4', tmp]), {
          windowsHide: true, timeout: 30000, maxBuffer: 4 * 1024 * 1024,
        });
        const st = await fsp.stat(tmp).catch(() => null);
        if (st && st.size > 100) {
          await fsp.rename(tmp, target).catch(() => {});
          return target;
        }
      } catch (e) {}
      await fsp.rm(tmp, { force: true }).catch(() => {});
    }
    failedThumbs.set(item.id, sig);
    if (failedThumbs.size > 2000) failedThumbs.delete(failedThumbs.keys().next().value);
    return null;
  }).finally(function() { thumbPromises.delete(item.id); });

  thumbPromises.set(item.id, promise);
  return promise;
}

function runWithAudioSlot(fn) {
  return new Promise((resolve, reject) => {
    const run = () => {
      audioExtractActive++;
      Promise.resolve().then(fn).then(resolve, reject).finally(() => {
        audioExtractActive = Math.max(0, audioExtractActive - 1);
        if (audioExtractQueue.length) audioExtractQueue.shift()();
      });
    };
    if (audioExtractActive < AUDIO_EXTRACT_CONCURRENCY) run();
    else audioExtractQueue.push(run);
  });
}

async function pruneAudioCache() {
  let entries;
  try { entries = await fsp.readdir(audioCacheRoot, { withFileTypes: true }); } catch (e) { return; }
  const now = Date.now();
  const files = [];
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    const full = path.join(audioCacheRoot, ent.name);
    let st;
    try { st = await fsp.stat(full); } catch (e) { continue; }
    if (ent.name.includes('.tmp.')) {
      if (now - st.mtimeMs > 30 * 60 * 1000) {
        await fsp.rm(full, { force: true }).catch(() => {});
      }
      continue;
    }
    if (!ent.name.endsWith('.m4a')) continue;
    files.push({ full, size: st.size, mtimeMs: st.mtimeMs });
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let totalBytes = 0;
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const overCount = i >= AUDIO_CACHE_MAX_FILES;
    const overSize = totalBytes + f.size > AUDIO_CACHE_MAX_BYTES && i > 0;
    if (overCount || overSize) {
      await fsp.rm(f.full, { force: true }).catch(() => {});
    } else {
      totalBytes += f.size;
    }
  }
}

function pruneAudioCacheSoon() {
  if (audioPruneTimer) return;
  audioPruneTimer = setTimeout(function() {
    audioPruneTimer = 0;
    pruneAudioCache().catch(err => console.warn('[recordings] audio cache prune failed:', err.message));
  }, 5000);
  if (audioPruneTimer.unref) audioPruneTimer.unref();
}

async function probeAudioCodec(file) {
  try {
    const result = await execFileAsync(ffprobePath(), [
      '-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name', '-of', 'default=nw=1:nk=1', file,
    ], { windowsHide: true, timeout: 10000, maxBuffer: 1024 * 1024 });
    return String(result.stdout || '').trim().toLowerCase();
  } catch (e) {
    return '';
  }
}

async function ensureAudioTrack(item, filePath, srcStat) {
  const sigHash = crypto.createHash('sha1')
    .update(filePath + '|' + srcStat.size + '|' + Math.round(Number(srcStat.mtimeMs) || 0))
    .digest('hex')
    .slice(0, 12);
  const cacheName = item.id + '-' + sigHash + '.m4a';
  const target = path.join(audioCacheRoot, cacheName);

  try {
    const st = await fsp.stat(target);
    if (st.size > 0) {
      const now = new Date();
      fsp.utimes(target, now, now).catch(() => {});
      return target;
    }
  } catch (e) {}

  if (audioExtractPromises.has(cacheName)) return audioExtractPromises.get(cacheName);

  const promise = runWithAudioSlot(async function() {
    try {
      const st = await fsp.stat(target);
      if (st.size > 0) return target;
    } catch (e) {}

    const codec = await probeAudioCodec(filePath);
    if (!codec) {
      throw httpError(404, 'NO_AUDIO_STREAM', '该录播视频没有音轨');
    }

    await fsp.mkdir(audioCacheRoot, { recursive: true });
    const tmp = path.join(audioCacheRoot, cacheName + '.' + process.pid + '.' + Date.now() + '.tmp.m4a');
    const baseArgs = ['-hide_banner', '-loglevel', 'error', '-y', '-i', filePath, '-map', '0:a:0', '-vn', '-sn', '-dn'];

    const attempts = [];
    if (M4A_COPY_CODECS.has(codec)) {
      attempts.push({
        args: baseArgs.concat(['-c:a', 'copy', '-movflags', '+faststart', tmp]),
        timeout: 180000,
      });
    }
    attempts.push({
      args: baseArgs.concat(['-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', tmp]),
      timeout: 300000,
    });

    let lastErr = null;
    for (const attempt of attempts) {
      try {
        await execFileAsync(ffmpegPath(), attempt.args, {
          windowsHide: true, timeout: attempt.timeout, maxBuffer: 4 * 1024 * 1024,
        });
        const st = await fsp.stat(tmp).catch(() => null);
        if (st && st.size > 0) {
          try {
            await fsp.rename(tmp, target);
          } catch (renameErr) {
            const existing = await fsp.stat(target).catch(() => null);
            await fsp.rm(tmp, { force: true }).catch(() => {});
            if (existing && existing.size > 0) return target;
            throw renameErr;
          }
          pruneAudioCacheSoon();
          return target;
        }
      } catch (e) {
        lastErr = e;
        await fsp.rm(tmp, { force: true }).catch(() => {});
      }
    }
    throw httpError(500, 'AUDIO_EXTRACT_FAILED', '提取音轨失败：' + ((lastErr && lastErr.message) || 'ffmpeg 错误'));
  }).finally(function() {
    audioExtractPromises.delete(cacheName);
  });

  audioExtractPromises.set(cacheName, promise);
  return promise;
}

function parseRange(header, size) {
  if (!header) return null;
  const raw = String(header).trim();
  // RFC 9110: ignore unknown range units or multi-part ranges and fall back to 200 OK
  if (!raw.startsWith('bytes=') || raw.includes(',')) return null;
  if (size <= 0) return false;
  const m = raw.match(/^bytes=(\d*)-(\d*)$/);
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
  return { start, end };
}

async function handle(req, res, url) {
  try {
    verifyRequestContext(req, proxySecret, { requireAdmin: true, unauthCode: 'RECORDINGS_UNAUTHORIZED' });
    const p = url.pathname;
    const idx = await ensureIndexReady(false);

    if (req.method === 'GET' && p === '/api/recordings/list') {
      const refresh = url.searchParams.get('refresh') === '1';
      const activeIdx = refresh ? await ensureIndexReady(true) : idx;
      const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
      const source = String(url.searchParams.get('source') || '').trim();
      const diet = String(url.searchParams.get('diet') || '').trim();
      let items = activeIdx.entries;
      if (diet) items = items.filter(function(it) { return it.diet === diet; });
      if (source) items = items.filter(function(it) { return it.source === source; });
      if (q) items = items.filter(function(it) { return (it.title + ' ' + it.source + ' ' + it.diet + ' ' + it.folder).toLowerCase().indexOf(q) >= 0; });
      warmMeta(activeIdx.entries);
      return sendJson(req, res, 200, {
        items: items.map(publicItem), total: items.length, allTotal: activeIdx.entries.length,
        diets: ['素', '荤'],
        sources: Array.isArray(activeIdx.sources) ? activeIdx.sources : activeIdx.roots.map(function(r) { return r.name; }),
        updatedAt: activeIdx.at,
        metaPending: metaPendingCount(activeIdx.entries),
      });
    }

    if (req.method === 'GET' && p === '/api/recordings/item') {
      const item = idx.byId.get(String(url.searchParams.get('id') || ''));
      if (!item) return sendJson(req, res, 404, { error: '录播不存在或已从目录移除' });
      const out = publicItem(item);
      const video = item.variants.find(function(v) { return v.kind === 'video'; });
      if (video) out.videoCodec = await videoCodecFor(item, video.path);
      return sendJson(req, res, 200, out);
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && p === '/api/recordings/thumb') {
      const item = idx.byId.get(String(url.searchParams.get('id') || ''));
      if (!item) return sendJson(req, res, 404, { error: '录播不存在' });
      const img = await ensureThumb(item);
      if (img) {
        return safeSendFile(req, res, img, [coverRoot], {
          contentType: 'image/jpeg',
          cacheControl: 'private, max-age=86400',
        });
      }
      const svg = fallbackSvg(item);
      res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Content-Length': svg.length, 'Cache-Control': 'private, max-age=3600' });
      return res.end(req.method === 'HEAD' ? undefined : svg);
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && p === '/api/recordings/media') {
      const item = idx.byId.get(String(url.searchParams.get('id') || ''));
      if (!item) return sendJson(req, res, 404, { error: '录播不存在' });
      const ext = String(url.searchParams.get('ext') || item.primaryExt).toLowerCase();
      const audioOnly = url.searchParams.get('audio') === '1';
      const variant = item.variants.find(function(v) { return v.ext === ext; });
      if (!variant || !variant.path) return sendJson(req, res, 404, { error: '没有这个格式的录播文件' });
      let filePath = variant.path;
      let stat;
      try {
        stat = await fsp.stat(filePath);
      } catch (e) {
        // Trigger background index refresh if file moved/deleted
        ensureIndexReady(true).catch(() => {});
        return sendJson(req, res, 404, { error: '录播文件不存在' });
      }
      let contentType = MIME[ext] || 'application/octet-stream';
      let servedAudioTrack = false;
      if (audioOnly && variant.kind === 'video') {
        filePath = await ensureAudioTrack(item, filePath, stat);
        stat = await fsp.stat(filePath);
        contentType = 'audio/mp4';
        servedAudioTrack = true;
      }
      const size = stat.size;
      const lastModified = stat.mtime.toUTCString();

      // Safe empty-file handling: never call fs.createReadStream with end = -1
      if (size === 0) {
        if (req.headers.range) {
          res.writeHead(416, { 'Content-Range': 'bytes */0', 'Accept-Ranges': 'bytes' });
          return res.end();
        }
        res.writeHead(200, {
          'Content-Type': contentType,
          'Content-Length': 0,
          'Accept-Ranges': 'bytes',
          'Last-Modified': lastModified,
          'Cache-Control': 'private, max-age=60',
        });
        return res.end();
      }

      const range = parseRange(req.headers.range, size);
      if (range === false) {
        res.writeHead(416, { 'Content-Range': 'bytes */' + size, 'Accept-Ranges': 'bytes' });
        return res.end();
      }
      const start = range ? range.start : 0;
      const end = range ? range.end : size - 1;
      const headers = {
        'Content-Type': contentType,
        'Content-Length': end - start + 1,
        'Accept-Ranges': 'bytes',
        'Last-Modified': lastModified,
        'Cache-Control': 'private, max-age=3600',
      };
      if (servedAudioTrack) headers['X-Recording-Audio-Only'] = '1';
      if (range) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size;
      res.writeHead(range ? 206 : 200, headers);
      if (req.method === 'HEAD') return res.end();
      const stream = fs.createReadStream(filePath, { start, end });
      pipeline(stream, res, () => {});
      return;
    }

    return sendJson(req, res, 404, { error: 'Not found' });
  } catch (err) {
    if (!err || err.status !== 401) {
      console.error('[recordings]', (err && err.message) || err);
    }
    if (!res.headersSent) return sendJson(req, res, err.status || 500, { error: String((err && err.message) || err) });
  }
}

setTimeout(function() {
  buildIndexAsync(false)
    .then(idx => warmMeta(idx.entries))
    .catch(err => console.warn('[recordings] initial warm failed:', err.message));
}, 1200).unref();

module.exports = { handle };
