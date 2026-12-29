'use strict';

// Standalone local LLM Chinese translation module ("全面汉化").
// Owns the single write connection to zh-cache.sqlite3 (run via zh-service.js on 127.0.0.1:28904).

const fs = require('fs');
const path = require('path');
const { httpError, openSqlite } = require('./http-common');

const BASE = __dirname;
const config = JSON.parse(fs.readFileSync(path.join(BASE, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
if (process.env.KIKOERU_LLM_BASE_URL) config.llmBaseUrl = process.env.KIKOERU_LLM_BASE_URL;
if (process.env.KIKOERU_LLM_CONCURRENCY) config.llmConcurrency = Number(process.env.KIKOERU_LLM_CONCURRENCY);

const DEFAULT_LLM_MODEL = 'hy-mt3-1.8b';
const ZH_CACHE_MAX = 50000;
const MAX_LLM_QUEUED_TASKS = 2000;
const FAILED_COOLDOWN_MS = 30 * 60 * 1000;

const zhCache = new Map();
const zhFailedCooldown = new Map();
let zhDb = null;
let zhInsertStmt = null;
let zhDeleteStmt = null;
let zhBackgroundJobs = 0;

// Note: exclude Mandarin everyday characters like 咩 (羊咩咩) and 喇 (喇叭).
const CANTONESE_RE = /[係唔咗喺佢哋嘅嚟咁乜睇攞冇俾嗰啲畀嘢諗啱噉嚿㗎囉喎]/;
const TRADITIONAL_RE = /[這個說時麼愛聽覺讓過還裡後發現開關門見話語聲實對錯樣種點兒頭臉腳體經給為與從來會沒們嗎別臺灣萬產業員團樂習寫讀書畫電腦網際軟體檔資訊應該將課姊]/;
const JAPANESE_ONLY_RE = /[々ヶゝゞ〆気様達浜駅円歳歴戦桜鉄絵実発覚験権変辺広徳恵稲豊黒竜亀斎剤済悪髪顔歯涙楽薬臓齢暦歓観顕険検剣獣猟縄繊聴読売続経対伝転軽姉]/;
const JP_TO_SIMPLIFIED = {
  '々': '々', 'ヶ': '个', '気': '气', '様': '样', '達': '达', '浜': '滨', '駅': '驿', '円': '圆', '歳': '岁', '歴': '历',
  '戦': '战', '桜': '樱', '鉄': '铁', '絵': '绘', '実': '实', '発': '发', '覚': '觉', '験': '验', '権': '权', '変': '变',
  '辺': '边', '広': '广', '徳': '德', '恵': '惠', '稲': '稻', '豊': '丰', '黒': '黑', '竜': '龙', '亀': '龟', '斎': '斋',
  '剤': '剂', '済': '济', '悪': '恶', '髪': '发', '顔': '脸', '歯': '齿', '涙': '泪', '楽': '乐', '薬': '药', '臓': '脏',
  '齢': '龄', '暦': '历', '歓': '欢', '観': '观', '顕': '显', '険': '险', '検': '检', '剣': '剑', '獣': '兽', '猟': '猎',
  '縄': '绳', '繊': '纤', '聴': '听', '読': '读', '売': '卖', '続': '续', '経': '经', '対': '对', '伝': '传', '転': '转',
  '軽': '轻', '姉': '姐',
};

function normalizeJapaneseKanji(text) {
  return String(text || '').replace(/[々ヶ気様達浜駅円歳歴戦桜鉄絵実発覚験権変辺広徳恵稲豊黒竜亀斎剤済悪髪顔歯涙楽薬臓齢暦歓観顕険検剣獣猟縄繊聴読売続経対伝転軽姉]/g, ch => JP_TO_SIMPLIFIED[ch] || ch);
}

function fixMediaTerms(source, translated) {
  let out = String(translated || '');
  if (/トラック|track/i.test(String(source || ''))) out = out.replace(/卡车/g, '音轨');
  return out;
}

const REFUSAL_RE = /(?:我|抱歉|很抱歉|对不起|很遗憾)[^。！？\n]{0,40}(?:无法|不能|没办法|不可以|拒绝)[^。！？\n]{0,20}(?:翻译|处理|回答|协助|提供|满足|完成|帮助)|(?:无法|不能|没办法)(?:翻译|处理|回答|协助|提供|满足|完成|帮助)|不(?:适|正)当的内容|不适宜的内容|作为(?:一个)?(?:AI|人工智能)|I(?:'m| am)? (?:sorry|unable)|I (?:can(?:no|')t|cannot)/i;
const PROMPT_LEAK_RE = /(?:^你上次(?:残留|保留|输出|使用|没有|翻译|的译文)|质检退回|残留了日语假名|不合格项|必须将所有日语|必须逐字转换成简体中文|这是(?:不可接受的|一次严重错误|不合格的)|再次失败将|请重新翻译成|只输出修正后的译文|普通话简体中文翻译器|必须输出中文|必须真正翻译|不得照抄|不允许照抄|上次译文仍然不合格)/;

function hasHan(text) {
  return /[\u3400-\u9fff]/.test(String(text || ''));
}

function hasKana(text) {
  return /[\u3041-\u3096\u309d-\u309f\u30a1-\u30fa\u30fd-\u30ff]/.test(String(text || ''));
}

function isNonCjkPassThrough(text) {
  const s = String(text || '').trim();
  if (!s) return true;
  // Pure ASCII / numbers / symbols / Latin acronyms (ASMR, BGM, WAV, FLAC, Track 01, KU100)
  // contain no Japanese kana or CJK characters and should not waste LLM calls.
  if (!hasKana(s) && !hasHan(s)) return true;
  return false;
}

function looksAlreadyChinese(text) {
  const s = String(text || '').trim();
  if (!s || hasKana(s)) return false;
  if (!hasHan(s)) return true;
  if (CANTONESE_RE.test(s) || JAPANESE_ONLY_RE.test(s) || TRADITIONAL_RE.test(s)) return false;
  if (/[，。！？；：“”‘’（）《》【】]/.test(s)) return true;
  return /[这说时么爱听觉让过还里后发实现开关门见话语声实对错样种点儿头脸眼手脚体经给为与从来去想知道能会要没很都也就的是了我你他她它们吗呢啊吧呀哦嗯哈嘿喂别再也才只把被使得着嘛啦好舒服继续该真太更最不有无纯催眠耳舐巨乳双子女仆白丝黑丝姐妹学姐老师妈妈青梅竹马同居治愈哄睡掏耳舔耳呼吸心跳娇喘剧情无口傲娇病娇温柔独占羞耻调教恶魔天使猫娘狐娘兔女郎魔法异世界温泉夏日冬日录音音声作品音轨字幕合集特典无损]/.test(s);
}

function looksEnglishOnly(source, translated) {
  const src = String(source || '');
  const out = String(translated || '');
  if (!/[\u3040-\u30ff\u3400-\u9fff]/.test(src)) return false;
  if (hasHan(out)) return false;
  return /[A-Za-z]{2,}/.test(out);
}

function translationIssue(source, translated) {
  const src = String(source || '');
  const out = String(translated || '').trim();
  if (!out) return 'empty';
  if (REFUSAL_RE.test(out)) return 'refusal';
  if (PROMPT_LEAK_RE.test(out)) return 'prompt_leak';
  if (hasKana(out)) return 'japanese';
  if (CANTONESE_RE.test(out)) return 'cantonese';
  if (TRADITIONAL_RE.test(out)) return 'traditional';
  if (JAPANESE_ONLY_RE.test(out)) return 'japanese';
  if (out === src.trim()) {
    if (hasKana(src) || JAPANESE_ONLY_RE.test(src) || TRADITIONAL_RE.test(src)) return 'unchanged';
  }
  if (looksEnglishOnly(src, out)) return 'english';
  return '';
}

function translationNeedsRetry(source, translated) {
  return !!translationIssue(source, translated);
}

function getCachedZh(source) {
  if (!zhCache.has(source)) return undefined;
  const val = zhCache.get(source);
  // True LRU refresh
  zhCache.delete(source);
  zhCache.set(source, val);
  return val;
}

function initZhDb() {
  if (zhDb) return;
  try {
    const zhCachePath = config.zhCachePath || path.join(path.dirname(config.dbPath), 'zh-cache.sqlite3');
    zhDb = openSqlite(zhCachePath);
    zhDb.exec('CREATE TABLE IF NOT EXISTS zh_text (source TEXT PRIMARY KEY, translated TEXT NOT NULL, updated_at INTEGER NOT NULL);');
    zhInsertStmt = zhDb.prepare('INSERT INTO zh_text (source, translated, updated_at) VALUES (?, ?, ?) ON CONFLICT(source) DO UPDATE SET translated = excluded.translated, updated_at = excluded.updated_at');
    zhDeleteStmt = zhDb.prepare('DELETE FROM zh_text WHERE source = ?');
    const rows = zhDb.prepare('SELECT source, translated FROM zh_text ORDER BY updated_at ASC').all();
    const startIdx = Math.max(0, rows.length - ZH_CACHE_MAX);
    for (let i = startIdx; i < rows.length; i++) {
      const row = rows[i];
      if (row && row.source && row.translated) zhCache.set(String(row.source), String(row.translated));
    }
    let purged = 0;
    for (const [source, translated] of Array.from(zhCache.entries())) {
      if (!translationNeedsRetry(source, translated)) continue;
      zhCache.delete(source);
      try { zhDeleteStmt.run(source); } catch (e) {}
      purged++;
    }
    let fixedTerms = 0;
    for (const [source, translated] of Array.from(zhCache.entries())) {
      const fixed = fixMediaTerms(source, translated);
      if (fixed === translated) continue;
      zhCache.set(source, fixed);
      try { zhInsertStmt.run(source, fixed, Date.now()); } catch (e) {}
      fixedTerms++;
    }
    try { zhDb.exec('PRAGMA wal_checkpoint(PASSIVE);'); } catch (e) {}
    console.log(`[zh-service] loaded ${zhCache.size} cached Chinese strings` + (purged ? `, purged ${purged} invalid` : '') + (fixedTerms ? `, fixed ${fixedTerms} media terms` : ''));
  } catch (e) {
    console.error('[zh-service] zh cache unavailable:', e.message);
  }
}

function rememberZh(source, translated) {
  initZhDb();
  if (!source || !translated) return;
  if (zhCache.has(source)) zhCache.delete(source);
  zhCache.set(source, translated);
  while (zhCache.size > ZH_CACHE_MAX) {
    zhCache.delete(zhCache.keys().next().value);
  }
  zhFailedCooldown.delete(source);
  if (zhInsertStmt) {
    try { zhInsertStmt.run(source, translated, Date.now()); }
    catch (e) { console.error('[zh-service] cannot persist Chinese string:', e.message); }
  }
}

function checkpointZh() {
  if (!zhDb) return;
  try { zhDb.exec('PRAGMA wal_checkpoint(PASSIVE);'); } catch (e) {}
}

const ZH_SYSTEM_PROMPT = '你是日语→简体中文翻译器。只把日语词句翻译成简体中文，不要改写、润色、总结或补充内容。' +
  '所有日语假名和日语词都必须译出，不得保留日语原文；如果原文已经是中文，只把繁体转成简体，不要翻译成英文或日文。' +
  '音频音轨名里的「トラック」/track 指音轨，不是卡车，必须译成音轨。' +
  '必须输出普通话简体中文，禁止繁体字和粤语用字。只输出译文，不解释，不输出 Markdown。';

const LLM_MAX_CONCURRENCY = Math.max(1, Math.min(8, Number(config.llmConcurrency) || 4));
let llmActive = 0;
const llmTasks = [];

function pumpLlm() {
  while (llmActive < LLM_MAX_CONCURRENCY && llmTasks.length) {
    const item = llmTasks.shift();
    llmActive++;
    Promise.resolve()
      .then(item.task)
      .then(item.resolve, item.reject)
      .finally(function() {
        llmActive = Math.max(0, llmActive - 1);
        pumpLlm();
      });
  }
}

function queueLlm(task, priority) {
  return new Promise(function(resolve, reject) {
    if (llmTasks.length >= MAX_LLM_QUEUED_TASKS) {
      if ((priority || 0) <= 1) {
        return reject(httpError(429, 'LLM_QUEUE_FULL', '后台预翻译队列已满'));
      }
      // Drop lowest-priority prefetch task to make room for interactive UI translation
      const lowIdx = llmTasks.findIndex(t => t.priority <= 1);
      if (lowIdx >= 0) {
        const dropped = llmTasks.splice(lowIdx, 1)[0];
        dropped.reject(httpError(429, 'LLM_PREEMPTED', '预翻译被前台请求抢占'));
      } else {
        return reject(httpError(429, 'LLM_QUEUE_FULL', '翻译请求队列已满，请稍后再试'));
      }
    }
    llmTasks.push({ task: task, priority: priority || 0, resolve: resolve, reject: reject });
    llmTasks.sort(function(a, b) { return b.priority - a.priority; });
    pumpLlm();
  });
}

function llmBaseUrl() {
  return String(config.llmBaseUrl || 'http://127.0.0.1:31234/v1').replace(/\/+$/, '');
}

async function callLlm(messages, maxTokens, modelOverride) {
  const timeout = Number(config.llmTimeoutMs) || 120000;
  let res;
  try {
    res = await fetch(llmBaseUrl() + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: modelOverride || config.llmModel || DEFAULT_LLM_MODEL,
        messages,
        temperature: 0.1,
        max_tokens: maxTokens,
        stream: false,
        reasoning_effort: 'none',
        chat_template_kwargs: { enable_thinking: false },
      }),
      signal: AbortSignal.timeout(timeout),
    });
  } catch (e) {
    throw httpError(502, 'LLM_UNAVAILABLE', '无法连接 LM Studio（' + llmBaseUrl() + '）: ' + e.message);
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw httpError(502, 'LLM_ERROR', 'LM Studio 翻译失败: HTTP ' + res.status + (body ? ' ' + body.slice(0, 200) : ''));
  }
  const data = await res.json();
  const content = data && data.choices && data.choices[0] && data.choices[0].message
    ? data.choices[0].message.content : '';
  return typeof content === 'string' ? content : '';
}

function cleanLlmText(text) {
  let out = String(text || '').trim();
  out = out.replace(/^```(?:json|text)?\s*/i, '').replace(/\s*```$/i, '').trim();
  out = out.replace(/^(?:译文|翻译|简体中文)\s*[：:]\s*/i, '').trim();
  if ((out.startsWith('"') && out.endsWith('"')) || (out.startsWith('“') && out.endsWith('”'))) {
    try { out = JSON.parse(out); } catch (e) { out = out.slice(1, -1); }
  }
  return out.trim();
}

function restorePunctuation(source, translated) {
  let t = String(translated || '').trim();
  const src = String(source || '');
  if (!t || !src) return t;

  const srcDouble = (src.match(/[『』]/g) || []).length;
  const srcSingle = (src.match(/[「」]/g) || []).length;
  if (srcDouble >= 2) t = t.replace(/“/g, '『').replace(/”/g, '』');
  else if (srcSingle >= 2) t = t.replace(/“/g, '「').replace(/”/g, '」');

  if (srcDouble >= 2 && src.trim().startsWith('『') && src.trim().endsWith('』') && !/[『』]/.test(t)) {
    t = '『' + t + '』';
  } else if (srcSingle >= 2 && src.trim().startsWith('「') && src.trim().endsWith('」') && !/[「」]/.test(t)) {
    t = '「' + t + '」';
  }

  if (src.includes('、') && !src.includes('，')) t = t.replace(/，/g, '、');
  if (src.includes('，') && !src.includes('、')) t = t.replace(/、/g, '，');

  const srcEll = (src.match(/…/g) || []).length;
  const tgtEll = (t.match(/…/g) || []).length;
  if (srcEll === 1 && tgtEll > 1) t = t.replace(/…+/g, '…');
  else if (srcEll >= 2 && tgtEll === 1) t = t.replace(/…/g, '……');
  if (src.includes('…') && /\.\.\./.test(t)) t = t.replace(/\.\.\./g, '…');

  const srcTrim = src.trim();
  const srcEndsPeriod = /[。．.]$/.test(srcTrim);
  if (!srcEndsPeriod && /。$/.test(t.trim()) && !/[」』）】》〉]$/.test(srcTrim)) {
    t = t.trim().replace(/。$/, '');
  }

  // Note: Removed blind positional punctuation overwrite when punctuation counts
  // match, because word-order changes in JP->ZH translation caused brackets and
  // colons to scramble (e.g. "[CV:山田] 第1話・耳かき" -> "第1话[掏耳 :CV]山田・").
  const lead = (src.match(/^\s+/) || [''])[0];
  const trail = (src.match(/\s+$/) || [''])[0];
  return lead + t.trim() + trail;
}

async function repairResidualJapanese(start) {
  let value = start;
  const parts = value.split(/([\[\]\(\)（）【】「」『』<>《》|｜\/\\,，、。.!！?？:：;；~～\s]+)/);
  let changed = false;
  let calls = 0;
  for (let i = 0; i < parts.length; i++) {
    const segment = parts[i];
    if (!segment || !hasKana(segment)) continue;
    if (calls >= 3) break;
    calls++;
    try {
      const raw = await callLlm([
        { role: 'system', content: '你是日语标题片段翻译器。只把输入片段翻成简体中文，所有假名必须译成中文或中文音译，不能保留假名；只输出这一段译文，不要解释。' },
        { role: 'user', content: '翻译这一段：\n' + segment },
      ], 160);
      const alt = normalizeJapaneseKanji(cleanLlmText(raw));
      if (!alt || hasKana(alt)) continue;
      if (REFUSAL_RE.test(alt) || PROMPT_LEAK_RE.test(alt) || TRADITIONAL_RE.test(alt) || CANTONESE_RE.test(alt)) continue;
      parts[i] = alt;
      changed = true;
    } catch (e) {}
  }
  return changed ? parts.join('') : value;
}

async function ensureChineseTranslation(source, translated) {
  let out = fixMediaTerms(source, normalizeJapaneseKanji(restorePunctuation(source, translated)));
  const issue = translationIssue(source, out);
  if (!issue) return out;
  const initialCandidate = out;

  // Bounded retry budget: at most 1 fragment repair + 1 corrective retry + 1 plain fallback
  if (issue === 'japanese' && hasKana(initialCandidate)) {
    const repaired = await repairResidualJapanese(initialCandidate);
    if (repaired && !translationIssue(source, repaired)) return repaired;
  }

  const primary = config.llmModel || DEFAULT_LLM_MODEL;
  const strictSystem = '你是虚构作品标题、音轨名和台词的普通话简体中文翻译器。只做语言转换，不判断内容是否适合；不要拒绝、不要警告。' +
    '所有日语假名都必须译出（含人名/社团名片假名音译）；音频音轨名里的「トラック」/track 必须译成音轨。' +
    '禁止繁体字、粤语用字、日语假名、日文汉字和整句英文。只输出修正后的简体中文译文。';
  try {
    const altContent = await callLlm([
      { role: 'system', content: strictSystem },
      { role: 'user', content: '把下面文本完整翻译成普通话简体中文，不得保留任何日语假名，只输出译文：\n' + source },
    ], 500, primary);
    let alt = fixMediaTerms(source, normalizeJapaneseKanji(restorePunctuation(source, cleanLlmText(altContent))));
    if (alt && !translationIssue(source, alt)) return alt;
    if (alt && hasKana(alt)) {
      alt = await repairResidualJapanese(alt);
      if (alt && !translationIssue(source, alt)) return alt;
    }
  } catch (e) {}

  zhFailedCooldown.set(source, Date.now() + FAILED_COOLDOWN_MS);
  if (zhFailedCooldown.size > 5000) {
    zhFailedCooldown.delete(zhFailedCooldown.keys().next().value);
  }
  return source;
}

function parseLlmArray(content, expected) {
  let text = String(content || '').trim();
  text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start < 0 || end <= start) return null;
  try {
    const arr = JSON.parse(text.slice(start, end + 1));
    if (!Array.isArray(arr) || arr.length !== expected) return null;
    return arr.map(item => {
      if (typeof item !== 'string' || !item.trim()) return null;
      return cleanLlmText(item);
    });
  } catch (e) {
    return null;
  }
}

async function translateOneWithLlm(text) {
  const content = await callLlm([
    { role: 'system', content: ZH_SYSTEM_PROMPT },
    { role: 'user', content: '把下面文本中的日语翻译成简体中文，不要润色或增删内容：\n' + text },
  ], 300);
  return ensureChineseTranslation(text, cleanLlmText(content) || text);
}

async function translateChunkWithLlm(chunk) {
  const content = await callLlm([
    { role: 'system', content: ZH_SYSTEM_PROMPT },
    {
      role: 'user',
      content: '将以下 JSON 数组中的每一项翻译成简体中文，不要润色或增删内容。只返回同样长度的 JSON 字符串数组，不要 Markdown，不要解释：\n' + JSON.stringify(chunk),
    },
  ], Math.min(3600, Math.max(500, chunk.length * 100)));
  const parsed = parseLlmArray(content, chunk.length);
  if (parsed && parsed.every(Boolean)) {
    const out = [];
    for (let i = 0; i < chunk.length; i++) {
      out.push(await ensureChineseTranslation(chunk[i], parsed[i]));
    }
    return out;
  }
  const out = [];
  for (const text of chunk) out.push(await translateOneWithLlm(text));
  return out;
}

const zhTextInflight = new Map();

async function translateZhTexts(texts, priority) {
  initZhDb();
  const now = Date.now();
  const missing = [];
  const seen = new Set();
  const waiters = [];

  for (const text of texts) {
    if (!text || seen.has(text) || getCachedZh(text) !== undefined) continue;
    seen.add(text);
    if (isNonCjkPassThrough(text) || looksAlreadyChinese(text)) continue;
    const cooldownUntil = zhFailedCooldown.get(text) || 0;
    if (cooldownUntil > now) continue;
    if (cooldownUntil) zhFailedCooldown.delete(text);

    const pending = zhTextInflight.get(text);
    if (pending) {
      waiters.push(pending.promise);
      continue;
    }
    missing.push(text);
    let resolve, reject;
    const promise = new Promise(function(res, rej) { resolve = res; reject = rej; });
    promise.catch(function() {});
    zhTextInflight.set(text, { promise, resolve, reject });
  }

  const chunks = [];
  for (let i = 0; i < missing.length;) {
    const chunk = [];
    let chars = 0;
    while (i < missing.length && chunk.length < 6) {
      const next = missing[i];
      if (chunk.length && chars + next.length > 6000) break;
      chunk.push(next);
      chars += next.length;
      i++;
    }
    chunks.push(chunk);
  }

  let firstError = null;
  await Promise.all(chunks.map(async function(chunk) {
    let translated;
    try {
      translated = await queueLlm(() => translateChunkWithLlm(chunk), priority || 0);
    } catch (e) {
      firstError = firstError || e;
      chunk.forEach(function(text) {
        const entry = zhTextInflight.get(text);
        if (!entry) return;
        entry.reject(e);
        zhTextInflight.delete(text);
      });
      return;
    }
    chunk.forEach(function(text, idx) {
      const value = translated[idx];
      if (typeof value === 'string' && value && !translationNeedsRetry(text, value)) {
        rememberZh(text, value);
      }
      const entry = zhTextInflight.get(text);
      if (entry) {
        entry.resolve();
        zhTextInflight.delete(text);
      }
    });
    checkpointZh();
  }));

  if (waiters.length) {
    const settled = await Promise.allSettled(waiters);
    for (const s of settled) {
      if (s.status === 'rejected' && !firstError) firstError = s.reason;
    }
  }
  if (firstError) throw firstError;
  return texts.map(t => getCachedZh(t) || t);
}

function enqueuePrefetch(texts) {
  initZhDb();
  if (!texts.length) return false;
  zhBackgroundJobs++;
  translateZhTexts(texts, 1)
    .catch(err => {
      if (!err || (err.code !== 'LLM_QUEUE_FULL' && err.code !== 'LLM_PREEMPTED')) {
        console.error('[zh-service] background zh prefetch failed:', err && err.message ? err.message : err);
      }
    })
    .finally(() => { zhBackgroundJobs = Math.max(0, zhBackgroundJobs - 1); });
  return true;
}

async function zhStatus(includeAdminFields) {
  initZhDb();
  const configuredModel = config.llmModel || DEFAULT_LLM_MODEL;
  let ready = false, error = '', models = [];
  try {
    const res = await fetch(llmBaseUrl() + '/models', { signal: AbortSignal.timeout(3000) });
    if (!res.ok) error = 'HTTP ' + res.status;
    else {
      const data = await res.json();
      models = (data.data || []).map(m => m.id);
      ready = models.indexOf(configuredModel) !== -1;
    }
  } catch (e) {
    error = e.message;
  }
  const out = {
    ready,
    model: configuredModel,
    models,
    error,
    cacheCount: zhCache.size,
    backgroundJobs: zhBackgroundJobs,
    concurrency: LLM_MAX_CONCURRENCY,
    activeRequests: llmActive,
    queuedRequests: llmTasks.length,
  };
  if (includeAdminFields) out.cachePath = config.zhCachePath || '';
  return out;
}

function sanitizeInputTexts(rawList, maxItems) {
  if (!Array.isArray(rawList)) return null;
  return rawList
    .slice(0, maxItems)
    .map(x => (typeof x === 'string' ? x.slice(0, 4000) : ''));
}

module.exports = {
  initZhDb,
  translateZhTexts,
  enqueuePrefetch,
  zhStatus,
  sanitizeInputTexts,
  translationIssue,
  translationNeedsRetry,
  looksAlreadyChinese,
};
