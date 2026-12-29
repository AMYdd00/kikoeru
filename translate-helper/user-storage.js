'use strict';

// Async, incrementally cached per-user storage analyzer for the Kikoeru admin panel.
// Reads library metadata strictly read-only and stores disk-size cache entries in
// sqlite/storage-cache.sqlite3 so admin requests return immediately without blocking
// on multi-terabyte HDD walks.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const BASE = __dirname;
const config = JSON.parse(fs.readFileSync(path.join(BASE, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));

const DATA_DIR = path.dirname(config.dbPath || path.join(BASE, 'kikoeru.sqlite'));
const APP_ROOT = path.dirname(DATA_DIR);
const CACHE_DB_PATH = config.storageCacheDbPath || path.join(DATA_DIR, 'storage-cache.sqlite3');
const BOOKS_DB_PATH = config.bookDbPath || path.join(DATA_DIR, 'books.sqlite3');
const TG_DB_PATH = config.telegramDbPath || path.join(DATA_DIR, 'telegram-books.sqlite3');
const ASMRONE_DB_PATH = config.asmroneDbPath || path.join(DATA_DIR, 'asmrone.sqlite3');
const AUDIO_COVERS_DIR = path.join(APP_ROOT, 'covers');
const RECORDING_COVER_ROOT = config.recordingCoverRoot || path.join(DATA_DIR, 'recordings-covers');

const RECORDING_MEDIA_EXTS = new Set([
  'mp4', 'mkv', 'webm', 'mov', 'm4v',
  'm4a', 'mp3', 'aac', 'wav', 'flac', 'ogg', 'opus', 'wma',
]);
const PERIODIC_REFRESH_MS = 10 * 60 * 1000;
const SCAN_CONCURRENCY = 4;

let cacheDb = null;
let upsertStmt = null;
let selectAllStmt = null;

function ensureCacheDb() {
  if (cacheDb) return cacheDb;
  fs.mkdirSync(path.dirname(CACHE_DB_PATH), { recursive: true });
  cacheDb = new DatabaseSync(CACHE_DB_PATH);
  cacheDb.exec('PRAGMA busy_timeout = 5000;');
  cacheDb.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
  cacheDb.exec(`
    CREATE TABLE IF NOT EXISTS item_sizes (
      kind TEXT NOT NULL,
      item_key TEXT NOT NULL,
      sig TEXT NOT NULL,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      file_count INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (kind, item_key)
    );
  `);
  upsertStmt = cacheDb.prepare(`
    INSERT INTO item_sizes (kind, item_key, sig, size_bytes, file_count, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(kind, item_key) DO UPDATE SET
      sig = excluded.sig,
      size_bytes = excluded.size_bytes,
      file_count = excluded.file_count,
      updated_at = excluded.updated_at
  `);
  selectAllStmt = cacheDb.prepare(
    'SELECT kind, item_key, sig, size_bytes, file_count, updated_at FROM item_sizes'
  );
  return cacheDb;
}

function readCacheMap() {
  ensureCacheDb();
  const map = new Map();
  for (const row of selectAllStmt.all()) {
    map.set(row.kind + '\u0000' + row.item_key, {
      kind: row.kind,
      itemKey: row.item_key,
      sig: String(row.sig || ''),
      sizeBytes: Number(row.size_bytes) || 0,
      fileCount: Number(row.file_count) || 0,
      updatedAt: Number(row.updated_at) || 0,
    });
  }
  return map;
}

function writeCacheEntry(kind, itemKey, sig, sizeBytes, fileCount, updatedAt) {
  ensureCacheDb();
  upsertStmt.run(kind, itemKey, String(sig || ''), Math.max(0, Math.round(sizeBytes || 0)), Math.max(0, Math.round(fileCount || 0)), updatedAt);
}

function withReadOnlyDb(dbPath, fn, fallback) {
  if (!dbPath || !fs.existsSync(dbPath)) return fallback;
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    try { db.exec('PRAGMA busy_timeout = 5000;'); } catch (_) {}
    return fn(db);
  } catch (e) {
    console.error('[user-storage] read error for', dbPath, e.message);
    return fallback;
  } finally {
    if (db) {
      try { db.close(); } catch (e) {}
    }
  }
}

function getRecordingRoots() {
  const raw = Array.isArray(config.recordingRoots) ? config.recordingRoots : [];
  return raw.map(item => {
    if (typeof item === 'string') return item.trim();
    if (item && typeof item === 'object' && item.path) return String(item.path).trim();
    return '';
  }).filter(Boolean);
}

function loadSnapshot() {
  const mainData = withReadOnlyDb(config.dbPath, db => {
    const users = db.prepare(
      'SELECT name, "group" FROM t_user ORDER BY CASE WHEN name = \'admin\' THEN 0 WHEN "group" = \'administrator\' THEN 1 ELSE 2 END, name'
    ).all();
    const works = db.prepare(
      'SELECT id, root_folder, dir, updated_at FROM t_work'
    ).all();
    let reviews = [];
    try {
      reviews = db.prepare('SELECT user_name, work_id FROM t_review').all();
    } catch (e) {}
    return { users, works, reviews };
  }, { users: [], works: [], reviews: [] });

  const asmroneRows = withReadOnlyDb(ASMRONE_DB_PATH, db => {
    try {
      return db.prepare('SELECT owner, work_id FROM asmrone_playlist_works').all();
    } catch (e) {
      return [];
    }
  }, []);

  const books = withReadOnlyDb(BOOKS_DB_PATH, db => {
    try {
      return db.prepare(
        'SELECT id, owner, download_state, cover_file, zip_file, extract_dir FROM books'
      ).all();
    } catch (e) {
      return [];
    }
  }, []);

  const tgBooks = withReadOnlyDb(TG_DB_PATH, db => {
    try {
      return db.prepare(
        "SELECT id, owner, status, page_count, cover_file, dir FROM tg_books WHERE status = 'done' AND page_count > 0"
      ).all();
    } catch (e) {
      return [];
    }
  }, []);

  return {
    users: mainData.users || [],
    works: mainData.works || [],
    reviews: mainData.reviews || [],
    asmroneRows: asmroneRows || [],
    books: books || [],
    tgBooks: tgBooks || [],
    recordingRoots: getRecordingRoots(),
  };
}

function normPathKey(p) {
  return path.resolve(String(p)).toLowerCase();
}

async function statFileSize(filePath) {
  if (!filePath) return 0;
  try {
    const st = await fsp.lstat(filePath);
    if (!st.isFile()) return 0;
    return st.size || 0;
  } catch (e) {
    return 0;
  }
}

async function calcDirSize(rootDir) {
  if (!rootDir) return { bytes: 0, files: 0 };
  let bytes = 0;
  let files = 0;
  const stack = [rootDir];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try {
      entries = await fsp.readdir(cur, { withFileTypes: true });
    } catch (e) {
      continue;
    }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile()) {
        try {
          const st = await fsp.lstat(full);
          if (st.isFile()) {
            bytes += st.size || 0;
            files += 1;
          }
        } catch (e) {}
      }
    }
  }
  return { bytes, files };
}

async function calcRecordingsRoot(rootDir, seenPaths) {
  if (!rootDir) return { bytes: 0, files: 0 };
  let bytes = 0;
  let files = 0;
  const stack = [rootDir];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try {
      entries = await fsp.readdir(cur, { withFileTypes: true });
    } catch (e) {
      continue;
    }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile()) {
        const dot = ent.name.lastIndexOf('.');
        const ext = dot >= 0 ? ent.name.slice(dot + 1).toLowerCase() : '';
        if (!RECORDING_MEDIA_EXTS.has(ext)) continue;
        const key = seenPaths ? normPathKey(full) : null;
        if (key && seenPaths.has(key)) continue;
        try {
          const st = await fsp.lstat(full);
          if (st.isFile()) {
            if (key) seenPaths.add(key);
            bytes += st.size || 0;
            files += 1;
          }
        } catch (e) {}
      }
    }
  }
  return { bytes, files };
}

function getDirMtimeMinuteSig(dirPath) {
  try {
    const st = fs.statSync(dirPath);
    return String(Math.floor((st.mtimeMs || 0) / 60000));
  } catch (e) {
    return 'missing';
  }
}

function resolveWorkDir(w) {
  const roots = config.libraryRoots || {};
  const rootPath = w && w.root_folder ? roots[w.root_folder] : '';
  if (!rootPath || !w || !w.dir) return '';
  return path.join(String(rootPath), String(w.dir));
}

function buildTasks(snapshot) {
  const tasks = [];
  for (const w of snapshot.works) {
    const itemKey = String(w.id);
    const sig = String(w.root_folder || '') + ':' + String(w.dir || '') + ':' + String(w.updated_at || '');
    const fullDir = resolveWorkDir(w);
    tasks.push({
      kind: 'audio',
      itemKey,
      sig,
      periodic: false,
      run: async () => {
        const r = await calcDirSize(fullDir);
        return { sizeBytes: r.bytes, fileCount: r.files };
      },
    });
  }

  tasks.push({
    kind: 'audio_covers',
    itemKey: 'covers',
    sig: getDirMtimeMinuteSig(AUDIO_COVERS_DIR),
    periodic: true,
    run: async () => {
      const r = await calcDirSize(AUDIO_COVERS_DIR);
      return { sizeBytes: r.bytes, fileCount: r.files };
    },
  });

  for (const b of snapshot.books) {
    const owner = String(b.owner || 'admin');
    const itemKey = owner + ':' + String(b.id);
    const sig = [
      b.download_state || '',
      b.zip_file || '',
      b.extract_dir || '',
      b.cover_file || '',
    ].join('|');
    tasks.push({
      kind: 'book',
      itemKey,
      sig,
      periodic: false,
      run: async () => {
        const seen = new Set();
        let total = 0;
        let files = 0;
        for (const fp of [b.cover_file, b.zip_file]) {
          if (!fp) continue;
          const k = normPathKey(fp);
          if (seen.has(k)) continue;
          seen.add(k);
          const sz = await statFileSize(fp);
          if (sz > 0) {
            total += sz;
            files += 1;
          }
        }
        if (b.extract_dir) {
          const dk = normPathKey(b.extract_dir);
          if (!seen.has(dk)) {
            seen.add(dk);
            const r = await calcDirSize(b.extract_dir);
            total += r.bytes;
            files += r.files;
          }
        }
        return { sizeBytes: total, fileCount: files };
      },
    });
  }

  for (const t of snapshot.tgBooks) {
    const owner = String(t.owner || 'admin');
    const itemKey = owner + ':' + String(t.id);
    const sig = [
      t.status || '',
      t.page_count || 0,
      t.dir || '',
      t.cover_file || '',
    ].join('|');
    tasks.push({
      kind: 'tg',
      itemKey,
      sig,
      periodic: false,
      run: async () => {
        const seen = new Set();
        let total = 0;
        let files = 0;
        if (t.cover_file) {
          const k = normPathKey(t.cover_file);
          seen.add(k);
          const sz = await statFileSize(t.cover_file);
          if (sz > 0) {
            total += sz;
            files += 1;
          }
        }
        if (t.dir) {
          const dk = normPathKey(t.dir);
          if (!seen.has(dk)) {
            seen.add(dk);
            const r = await calcDirSize(t.dir);
            total += r.bytes;
            files += r.files;
          }
        }
        return { sizeBytes: total, fileCount: files };
      },
    });
  }

  const seenRecPaths = new Set();
  for (const rootPath of snapshot.recordingRoots) {
    tasks.push({
      kind: 'recordings',
      itemKey: rootPath,
      sig: 'v1',
      periodic: true,
      run: async () => {
        const r = await calcRecordingsRoot(rootPath, seenRecPaths);
        return { sizeBytes: r.bytes, fileCount: r.files };
      },
    });
  }

  tasks.push({
    kind: 'recording_covers',
    itemKey: 'covers',
    sig: getDirMtimeMinuteSig(RECORDING_COVER_ROOT),
    periodic: true,
    run: async () => {
      const r = await calcDirSize(RECORDING_COVER_ROOT);
      return { sizeBytes: r.bytes, fileCount: r.files };
    },
  });

  return tasks;
}

function taskNeedsRefresh(task, cached, now, force) {
  if (force || !cached) return true;
  if (cached.sig !== task.sig) return true;
  if (task.periodic && now - cached.updatedAt > PERIODIC_REFRESH_MS) return true;
  return false;
}

function findPrimaryAdminName(users) {
  const exact = users.find(u => u && u.name === 'admin');
  if (exact) return exact.name;
  const anyAdmin = users.find(u => u && u.group === 'administrator');
  return anyAdmin ? anyAdmin.name : null;
}

function aggregateReport(snapshot, cacheMap) {
  const primaryAdmin = findPrimaryAdminName(snapshot.users);

  const favSets = new Map();
  for (const r of snapshot.reviews) {
    const u = String(r.user_name || '');
    if (!u || r.work_id == null) continue;
    let set = favSets.get(u);
    if (!set) { set = new Set(); favSets.set(u, set); }
    set.add(String(r.work_id));
  }
  for (const r of snapshot.asmroneRows) {
    const u = String(r.owner || '');
    if (!u || r.work_id == null) continue;
    let set = favSets.get(u);
    if (!set) { set = new Set(); favSets.set(u, set); }
    set.add(String(r.work_id));
  }

  const byUser = new Map();
  for (const u of snapshot.users) {
    const name = String(u.name || '');
    byUser.set(name, {
      name,
      group: String(u.group || 'user'),
      isPrimaryAdmin: name === primaryAdmin,
      audioCount: 0,
      audioWorksBytes: 0,
      audioCoversBytes: 0,
      audioBytes: 0,
      booksCount: 0,
      booksBytes: 0,
      tgCount: 0,
      tgBytes: 0,
      recordingsCount: 0,
      recordingsMediaBytes: 0,
      recordingCoversBytes: 0,
      recordingsBytes: 0,
      favAudioCount: favSets.has(name) ? favSets.get(name).size : 0,
      totalBytes: 0,
    });
  }

  let audioCountTotal = 0;
  let audioWorksBytesTotal = 0;
  for (const w of snapshot.works) {
    audioCountTotal += 1;
    const c = cacheMap.get('audio\u0000' + String(w.id));
    if (c) audioWorksBytesTotal += c.sizeBytes;
  }
  const audioCoversCached = cacheMap.get('audio_covers\u0000covers');
  const audioCoversBytesTotal = audioCoversCached ? audioCoversCached.sizeBytes : 0;

  let recordingsCountTotal = 0;
  let recordingsMediaBytesTotal = 0;
  for (const rootPath of snapshot.recordingRoots) {
    const c = cacheMap.get('recordings\u0000' + rootPath);
    if (c) {
      recordingsCountTotal += c.fileCount;
      recordingsMediaBytesTotal += c.sizeBytes;
    }
  }
  const recCoversCached = cacheMap.get('recording_covers\u0000covers');
  const recordingCoversBytesTotal = recCoversCached ? recCoversCached.sizeBytes : 0;

  if (primaryAdmin && byUser.has(primaryAdmin)) {
    const adminRow = byUser.get(primaryAdmin);
    adminRow.audioCount = audioCountTotal;
    adminRow.audioWorksBytes = audioWorksBytesTotal;
    adminRow.audioCoversBytes = audioCoversBytesTotal;
    adminRow.audioBytes = audioWorksBytesTotal + audioCoversBytesTotal;
    adminRow.recordingsCount = recordingsCountTotal;
    adminRow.recordingsMediaBytes = recordingsMediaBytesTotal;
    adminRow.recordingCoversBytes = recordingCoversBytesTotal;
    adminRow.recordingsBytes = recordingsMediaBytesTotal + recordingCoversBytesTotal;
  }

  let booksCountTotal = 0;
  let booksBytesTotal = 0;
  for (const b of snapshot.books) {
    const owner = String(b.owner || 'admin');
    const c = cacheMap.get('book\u0000' + owner + ':' + String(b.id));
    const sz = c ? c.sizeBytes : 0;
    const isDone = b.download_state === 'done';
    if (isDone) booksCountTotal += 1;
    booksBytesTotal += sz;
    const row = byUser.get(owner);
    if (row) {
      if (isDone) row.booksCount += 1;
      row.booksBytes += sz;
    }
  }

  let tgCountTotal = 0;
  let tgBytesTotal = 0;
  for (const t of snapshot.tgBooks) {
    const owner = String(t.owner || 'admin');
    const c = cacheMap.get('tg\u0000' + owner + ':' + String(t.id));
    const sz = c ? c.sizeBytes : 0;
    tgCountTotal += 1;
    tgBytesTotal += sz;
    const row = byUser.get(owner);
    if (row) {
      row.tgCount += 1;
      row.tgBytes += sz;
    }
  }

  const users = Array.from(byUser.values()).map(u => {
    u.totalBytes = u.audioBytes + u.booksBytes + u.tgBytes + u.recordingsBytes;
    return u;
  });

  let latestUpdatedAt = 0;
  for (const c of cacheMap.values()) {
    if (c.updatedAt > latestUpdatedAt) latestUpdatedAt = c.updatedAt;
  }

  const audioBytesTotal = audioWorksBytesTotal + audioCoversBytesTotal;
  const recordingsBytesTotal = recordingsMediaBytesTotal + recordingCoversBytesTotal;

  return {
    updatedAt: latestUpdatedAt || null,
    totals: {
      audioCount: audioCountTotal,
      audioWorksBytes: audioWorksBytesTotal,
      audioCoversBytes: audioCoversBytesTotal,
      audioBytes: audioBytesTotal,
      booksCount: booksCountTotal,
      booksBytes: booksBytesTotal,
      tgCount: tgCountTotal,
      tgBytes: tgBytesTotal,
      recordingsCount: recordingsCountTotal,
      recordingsMediaBytes: recordingsMediaBytesTotal,
      recordingCoversBytes: recordingCoversBytesTotal,
      recordingsBytes: recordingsBytesTotal,
      totalBytes: audioBytesTotal + booksBytesTotal + tgBytesTotal + recordingsBytesTotal,
    },
    users,
  };
}

const scanState = {
  running: false,
  done: 0,
  total: 0,
  startedAt: 0,
  lastFinishedAt: 0,
  lastError: null,
};

function runBackgroundScan(force) {
  if (scanState.running) return false;
  let snapshot;
  let tasks;
  let pending;
  try {
    snapshot = loadSnapshot();
    const cacheMap = readCacheMap();
    const now = Date.now();
    tasks = buildTasks(snapshot);
    pending = tasks.filter(t => taskNeedsRefresh(t, cacheMap.get(t.kind + '\u0000' + t.itemKey), now, !!force));
  } catch (e) {
    scanState.lastError = e.message || String(e);
    console.error('[user-storage] scan preparation failed:', e.message);
    return false;
  }

  if (!pending.length) {
    scanState.done = 0;
    scanState.total = 0;
    scanState.lastFinishedAt = Date.now();
    scanState.lastError = null;
    return false;
  }

  scanState.running = true;
  scanState.done = 0;
  scanState.total = pending.length;
  scanState.startedAt = Date.now();
  scanState.lastError = null;

  const recordingsPending = pending.filter(t => t.kind === 'recordings');
  const parallelPending = pending.filter(t => t.kind !== 'recordings');

  (async () => {
    try {
      // Run recordings sequentially so shared seenRecPaths deduplication stays exact.
      for (const task of recordingsPending) {
        try {
          const res = await task.run();
          writeCacheEntry(task.kind, task.itemKey, task.sig, res.sizeBytes, res.fileCount, Date.now());
        } catch (e) {
          console.error('[user-storage] task failed:', task.kind, task.itemKey, e.message);
        } finally {
          scanState.done += 1;
        }
      }

      let cursor = 0;
      const workerCount = Math.min(SCAN_CONCURRENCY, parallelPending.length);
      const workers = [];
      for (let i = 0; i < workerCount; i++) {
        workers.push((async () => {
          while (cursor < parallelPending.length) {
            const idx = cursor++;
            const task = parallelPending[idx];
            try {
              const res = await task.run();
              writeCacheEntry(task.kind, task.itemKey, task.sig, res.sizeBytes, res.fileCount, Date.now());
            } catch (e) {
              console.error('[user-storage] task failed:', task.kind, task.itemKey, e.message);
            } finally {
              scanState.done += 1;
            }
          }
        })());
      }
      await Promise.all(workers);
      try { ensureCacheDb().exec('PRAGMA wal_checkpoint(PASSIVE);'); } catch (e) {}
      cachedReport = null;
    } catch (e) {
      scanState.lastError = e.message || String(e);
      console.error('[user-storage] background scan failed:', e.message);
    } finally {
      scanState.running = false;
      scanState.lastFinishedAt = Date.now();
      cachedReport = null;
    }
  })();

  return true;
}

let cachedReport = null;
let cachedReportAt = 0;
const REPORT_CACHE_TTL_MS = 15000;

function getStorageReport(opts) {
  const force = !!(opts && opts.force);
  const now = Date.now();

  if (!force && cachedReport && now - cachedReportAt < REPORT_CACHE_TTL_MS) {
    return Object.assign({}, cachedReport, {
      scanning: scanState.running,
      progress: {
        done: scanState.done,
        total: scanState.total,
      },
    });
  }

  const snapshot = loadSnapshot();
  const cacheMap = readCacheMap();

  if (force && !scanState.running) {
    runBackgroundScan(true);
  } else if (!scanState.running) {
    const tasks = buildTasks(snapshot);
    const hasStale = tasks.some(t => taskNeedsRefresh(t, cacheMap.get(t.kind + '\u0000' + t.itemKey), now, false));
    if (hasStale) runBackgroundScan(false);
  }

  const agg = aggregateReport(snapshot, cacheMap);
  const result = {
    ok: true,
    scanning: scanState.running,
    progress: {
      done: scanState.done,
      total: scanState.total,
    },
    updatedAt: agg.updatedAt || (scanState.lastFinishedAt || null),
    totals: agg.totals,
    users: agg.users,
  };
  cachedReport = result;
  cachedReportAt = now;
  return result;
}

function warmStorageCache() {
  try {
    runBackgroundScan(false);
  } catch (e) {
    console.error('[user-storage] warm failed:', e.message);
  }
}

module.exports = {
  getStorageReport,
  warmStorageCache,
};
