'use strict';

// Telegram-book tag index. Supports shared DB handle when loaded inside server.js
// (single writer) and read-only mode when loaded inside books-service.js.

const fs = require('fs');
const path = require('path');
const { verifyRequestContext, sendJson, openSqlite } = require('./http-common');

const BASE = __dirname;
const appConfig = JSON.parse(fs.readFileSync(path.join(BASE, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
const dataDir = path.dirname(appConfig.dbPath || path.join(BASE, 'kikoeru.sqlite'));
const tgDbPath = appConfig.telegramDbPath || path.join(dataDir, 'telegram-books.sqlite3');
const booksDbPath = appConfig.bookDbPath || path.join(dataDir, 'books.sqlite3');
const zhDbPath = appConfig.zhCachePath || path.join(dataDir, 'zh-cache.sqlite3');
const proxySecret = String(appConfig.helperProxySecret || '');

const isReadOnlyRole = process.env.KIKOERU_HELPER_ROLE === 'books-service';
let db = null;

function ensureSchema(targetDb) {
  targetDb.exec(`
    CREATE TABLE IF NOT EXISTS tg_link_tags (
      owner TEXT NOT NULL DEFAULT 'admin',
      source_url TEXT NOT NULL,
      tags_json TEXT NOT NULL DEFAULT '[]',
      updated_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (owner, source_url)
    );
  `);
  const cols = targetDb.prepare('PRAGMA table_info(tg_link_tags)').all();
  const hasOwner = cols.some(c => c.name === 'owner');
  const pkCols = cols.filter(c => c.pk > 0).map(c => c.name);
  if (!hasOwner || !(pkCols.length === 2 && pkCols.includes('owner') && pkCols.includes('source_url'))) {
    targetDb.exec('BEGIN IMMEDIATE');
    try {
      targetDb.exec('ALTER TABLE tg_link_tags RENAME TO tg_link_tags_old_mig');
      targetDb.exec(`
        CREATE TABLE tg_link_tags (
          owner TEXT NOT NULL DEFAULT 'admin',
          source_url TEXT NOT NULL,
          tags_json TEXT NOT NULL DEFAULT '[]',
          updated_at INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (owner, source_url)
        );
      `);
      if (hasOwner) {
        targetDb.exec(`
          INSERT OR REPLACE INTO tg_link_tags (owner, source_url, tags_json, updated_at)
          SELECT COALESCE(NULLIF(owner, ''), 'admin'), source_url, tags_json, updated_at
          FROM tg_link_tags_old_mig
        `);
      } else {
        targetDb.exec(`
          INSERT OR REPLACE INTO tg_link_tags (owner, source_url, tags_json, updated_at)
          SELECT 'admin', source_url, tags_json, updated_at
          FROM tg_link_tags_old_mig
        `);
      }
      targetDb.exec('DROP TABLE tg_link_tags_old_mig');
      targetDb.exec('COMMIT');
    } catch (e) {
      try { targetDb.exec('ROLLBACK'); } catch (_) {}
      throw e;
    }
  }
}

function getDb() {
  if (db) return db;
  if (isReadOnlyRole && fs.existsSync(tgDbPath)) {
    // Check once if migration is already applied; if not, apply writable migration then reopen readOnly
    let needsMig = false;
    try {
      const ro = openSqlite(tgDbPath, { readOnly: true });
      const cols = ro.prepare('PRAGMA table_info(tg_link_tags)').all();
      const pkCols = cols.filter(c => c.pk > 0).map(c => c.name);
      needsMig = !cols.length || !(pkCols.length === 2 && pkCols.includes('owner') && pkCols.includes('source_url'));
      ro.close();
    } catch (e) {
      needsMig = true;
    }
    if (needsMig) {
      const rw = openSqlite(tgDbPath, { readOnly: false });
      try { ensureSchema(rw); } finally { try { rw.close(); } catch (_) {} }
    }
    db = openSqlite(tgDbPath, { readOnly: true });
  } else {
    db = openSqlite(tgDbPath, { readOnly: false });
    ensureSchema(db);
  }
  return db;
}

function attachDb(sharedWritableDb) {
  if (!sharedWritableDb) return;
  if (db && db !== sharedWritableDb) {
    try { db.close(); } catch (_) {}
  }
  db = sharedWritableDb;
  ensureSchema(db);
}

const RESOURCES_TTL_MS = 5 * 60 * 1000;
let resources = null;
let resourcesAt = 0;

function normalizeValue(value) {
  return String(value || '').normalize('NFKC').trim().toLowerCase();
}
function stripPunctuation(value) {
  return String(value || '').trim().replace(/^#+/, '').replace(/[，。；;,.!！?？:：]+$/u, '');
}
function displayTagName(value) {
  const cleaned = stripPunctuation(value).replace(/\p{Extended_Pictographic}|\uFE0F|\u200D/gu, '').trim();
  return cleaned || stripPunctuation(value);
}

function loadResources() {
  const now = Date.now();
  if (resources && now - resourcesAt < RESOURCES_TTL_MS) return resources;
  let aliasDoc = {};
  try {
    aliasDoc = JSON.parse(fs.readFileSync(path.join(BASE, 'tag-aliases.json'), 'utf8').replace(/^\uFEFF/, ''));
  } catch (e) {
    console.warn('[telegram-tags] failed to read tag-aliases.json:', e.message);
    if (resources) return resources;
  }
  const variantToCanonical = new Map();
  const canonicalAliases = new Map();
  for (const [canonical, variants] of Object.entries(aliasDoc)) {
    const set = new Set();
    for (const variant of variants || []) {
      const normalized = normalizeValue(variant);
      if (normalized) {
        variantToCanonical.set(normalized, canonical);
        set.add(String(variant));
        set.add(normalized);
      }
    }
    set.add(canonical);
    canonicalAliases.set(canonical, Array.from(set));
  }

  const nhentaiByLower = new Map();
  const nhentaiBySlug = new Map();
  const nhentaiByZh = new Map();
  let booksDb = null;
  try {
    if (fs.existsSync(booksDbPath)) {
      booksDb = openSqlite(booksDbPath, { readOnly: true });
      const rows = booksDb.prepare(`
        SELECT DISTINCT json_extract(j.value, '$.name') AS name,
          json_extract(j.value, '$.slug') AS slug,
          json_extract(j.value, '$.type') AS type
        FROM books, json_each(books.tags_json) AS j
        WHERE json_extract(j.value, '$.name') IS NOT NULL
      `).all();
      for (const row of rows) {
        if (!row.name || !row.slug) continue;
        nhentaiByLower.set(normalizeValue(row.name), row);
        nhentaiBySlug.set(normalizeValue(row.slug), row);
      }
    }
  } catch (e) {
    console.warn('[telegram-tags] books DB read skipped:', e.message);
  } finally {
    try { if (booksDb) booksDb.close(); } catch (_) {}
  }

  const zhBySource = new Map();
  const zhByTranslated = new Map();
  let zhDb = null;
  try {
    if (fs.existsSync(zhDbPath)) {
      zhDb = openSqlite(zhDbPath, { readOnly: true });
      const rows = zhDb.prepare('SELECT source, translated FROM zh_text').all();
      for (const row of rows) {
        const source = String(row.source || '');
        const translated = String(row.translated || '');
        if (!source || !translated) continue;
        if (!zhBySource.has(source)) zhBySource.set(source, []);
        zhBySource.get(source).push(translated);
        if (!zhByTranslated.has(translated)) zhByTranslated.set(translated, []);
        zhByTranslated.get(translated).push(source);
        const nt = nhentaiByLower.get(normalizeValue(source));
        if (nt && !nhentaiByZh.has(translated)) nhentaiByZh.set(translated, nt);
      }
    }
  } catch (e) {
    console.warn('[telegram-tags] zh cache read skipped:', e.message);
  } finally {
    try { if (zhDb) zhDb.close(); } catch (_) {}
  }

  resources = {
    variantToCanonical, canonicalAliases, nhentaiByLower, nhentaiBySlug, nhentaiByZh,
    zhBySource, zhByTranslated,
  };
  resourcesAt = now;
  return resources;
}

function enrichTag(rawName, rawType) {
  const res = loadResources();
  const originalName = stripPunctuation(rawName);
  const name = displayTagName(rawName);
  if (!name) return null;
  const normalizedName = normalizeValue(name);
  const originalLower = normalizeValue(originalName);
  let canonical = res.variantToCanonical.get(originalLower) || res.variantToCanonical.get(normalizedName) || '';
  let nhentaiTag = null;
  if (canonical) {
    nhentaiTag = res.nhentaiBySlug.get(canonical) || res.nhentaiByLower.get(canonical) || null;
  }
  if (!canonical) {
    nhentaiTag = res.nhentaiByLower.get(normalizedName) || res.nhentaiBySlug.get(normalizedName) || null;
    if (nhentaiTag) canonical = nhentaiTag.slug;
  }
  if (!canonical) {
    const sources = res.zhByTranslated.get(name) || res.zhByTranslated.get(originalName) || [];
    for (const source of sources) {
      const nt = res.nhentaiByLower.get(normalizeValue(source));
      if (nt) { nhentaiTag = nt; canonical = nt.slug; break; }
    }
  }
  if (!canonical) {
    const translations = res.zhBySource.get(name) || res.zhBySource.get(originalName) || [];
    for (const translated of translations) {
      const nt = res.nhentaiByZh.get(translated);
      if (nt) { nhentaiTag = nt; canonical = nt.slug; break; }
    }
  }
  if (!canonical) canonical = 'tg:' + encodeURIComponent(normalizedName || originalName);

  const aliases = new Set();
  const add = function(value) { if (value) aliases.add(String(value)); };
  add(originalName); add(name); add(normalizedName);
  add(canonical);
  if (!canonical.startsWith('tg:')) add(canonical.replace(/-/g, ' '));
  for (const variant of (res.canonicalAliases.get(canonical) || [])) add(variant);
  if (nhentaiTag) {
    add(nhentaiTag.name);
    for (const translated of (res.zhBySource.get(nhentaiTag.name) || [])) {
      add(translated);
      for (const source of (res.zhByTranslated.get(translated) || []).slice(0, 10)) add(source);
    }
  }
  for (const translated of (res.zhBySource.get(originalName) || [])) add(translated);
  for (const translated of (res.zhBySource.get(name) || [])) add(translated);
  for (const source of (res.zhByTranslated.get(name) || []).slice(0, 12)) add(source);

  return {
    name: name,
    original: originalName,
    type: String(rawType || 'tag'),
    canonical: canonical,
    aliases: Array.from(aliases).filter(Boolean).slice(0, 40),
  };
}

function parseTagsFromText(text) {
  const source = String(text || '');
  const out = [];
  const seen = new Set();
  function addTag(rawName, rawType) {
    const tag = enrichTag(rawName, rawType);
    if (!tag) return;
    const key = tag.type + '\u0000' + normalizeValue(tag.name);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(tag);
  }
  const labelMap = {
    '语言': 'language', '原作': 'parody', '角色': 'character', '艺术家': 'artist',
    '团队': 'group', '社团': 'group', '社團': 'group', '女性': 'female', '男性': 'male',
    '混合': 'mixed', '其他': 'other', '作者': 'artist', '系列作品': 'series', '系列': 'series',
  };
  const labelRe = /(语言|原作|角色|艺术家|团队|女性|男性|混合|其他|标签(?:\s*\/\s*Tag)?|作者|社团|社團|系列作品|系列)\s*[:：]/gi;
  const matches = Array.from(source.matchAll(labelRe));
  for (let i = 0; i < matches.length; i++) {
    const match = matches[i];
    const rawLabel = String(match[1] || '').replace(/\s+/g, '');
    const type = /^标签/i.test(rawLabel) ? 'tag' : (labelMap[rawLabel] || 'tag');
    const end = i + 1 < matches.length ? matches[i + 1].index : source.length;
    const segment = source.slice(match.index + match[0].length, end);
    for (const hash of segment.matchAll(/#([^\s#，,;；]+)/g)) addTag(hash[1], type);
  }
  for (const hash of source.matchAll(/(?:^|\s)#([^\s#，,;；]+)/g)) {
    const raw = hash[1];
    const any = out.some(function(tag) { return normalizeValue(tag.original) === normalizeValue(raw); });
    if (!any) addTag(raw, 'tag');
  }
  return out;
}

function ensureIndexed(sourceUrl, tags, owner) {
  const cleanOwner = String(owner || 'admin').trim() || 'admin';
  getDb().prepare(`
    INSERT INTO tg_link_tags (owner, source_url, tags_json, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(owner, source_url) DO UPDATE SET
      tags_json = excluded.tags_json,
      updated_at = excluded.updated_at
  `).run(cleanOwner, String(sourceUrl), JSON.stringify(tags || []), Date.now());
}

function publicBook(row) {
  return {
    id: row.id, source_url: row.source_url, username: row.username, chat_id: row.chat_id,
    message_id: row.message_id, title: row.title || ('Telegram #' + row.id),
    page_count: row.page_count || 0, pages: row.page_count || 0,
    readable: row.status === 'done' && (row.page_count || 0) > 0,
    status: row.status, error: row.error || '', created_at: row.created_at, source_date: row.source_date,
  };
}

function booksWithTags(owner) {
  return getDb().prepare(`
    SELECT b.*,
      COALESCE(l.tags_json, la.tags_json) AS link_tags_json
    FROM tg_books b
    LEFT JOIN tg_link_tags l ON l.owner = b.owner AND l.source_url = b.source_url
    LEFT JOIN tg_link_tags la ON l.source_url IS NULL AND la.owner = 'admin' AND la.source_url = b.source_url
    WHERE b.owner = ? AND b.status = 'done'
    ORDER BY COALESCE(NULLIF(b.source_date, 0), b.created_at) DESC, b.id DESC
  `).all(owner).map(function(row) {
    let tags = [];
    try { tags = JSON.parse(row.link_tags_json || '[]'); } catch (e) {}
    const out = publicBook(row);
    out.tags = Array.isArray(tags) ? tags : [];
    out.caption = row.caption || '';
    return out;
  });
}

async function handle(req, res, url) {
  try {
    const ctx = verifyRequestContext(req, proxySecret, { unauthCode: 'TG_TAGS_UNAUTHORIZED' });
    const p = url.pathname;
    if (req.method === 'GET' && p === '/api/telegram-tags/book') {
      const id = Number(url.searchParams.get('id') || 0);
      const row = getDb().prepare(`
        SELECT b.id, COALESCE(l.tags_json, la.tags_json) AS link_tags_json
        FROM tg_books b
        LEFT JOIN tg_link_tags l ON l.owner = b.owner AND l.source_url = b.source_url
        LEFT JOIN tg_link_tags la ON l.source_url IS NULL AND la.owner = 'admin' AND la.source_url = b.source_url
        WHERE b.id = ? AND b.owner = ?
      `).get(id, ctx.owner);
      if (!row) return sendJson(req, res, 404, { error: 'Telegram 本子不存在' });
      let tags = [];
      try { tags = JSON.parse(row.link_tags_json || '[]'); } catch (e) {}
      return sendJson(req, res, 200, { id: id, tags: Array.isArray(tags) ? tags : [] });
    }
    if (req.method === 'GET' && p === '/api/telegram-tags/search') {
      const q = String(url.searchParams.get('q') || '').trim().replace(/^#+/, '');
      const tag = String(url.searchParams.get('tag') || '').trim();
      const limit = Math.max(1, Math.min(100, Number(url.searchParams.get('limit') || 100)));
      const offset = Math.max(0, Number(url.searchParams.get('offset') || 0));
      const needle = normalizeValue(q);
      let rows = booksWithTags(ctx.owner);
      if (tag) {
        let wanted = tag;
        try { wanted = decodeURIComponent(tag); } catch (e) {}
        rows = rows.filter(function(row) {
          return (row.tags || []).some(function(t) { return t.canonical === wanted || t.canonical === tag; });
        });
      } else if (needle) {
        rows = rows.filter(function(row) {
          if (normalizeValue(row.title).includes(needle)) return true;
          if (normalizeValue(row.caption).includes(needle)) return true;
          return (row.tags || []).some(function(t) {
            if (normalizeValue(t.name).includes(needle) || normalizeValue(t.canonical).includes(needle)) return true;
            return (t.aliases || []).some(function(alias) { return normalizeValue(alias).includes(needle); });
          });
        });
      } else {
        rows = [];
      }
      return sendJson(req, res, 200, { books: rows.slice(offset, offset + limit), total: rows.length });
    }
    return sendJson(req, res, 404, { error: 'Not found' });
  } catch (err) {
    return sendJson(req, res, err.status || 500, { error: String(err.message || err) });
  }
}

module.exports = { handle, parseTagsFromText, enrichTag, ensureIndexed, attachDb, getDb };
