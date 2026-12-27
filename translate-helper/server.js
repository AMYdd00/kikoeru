'use strict';

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { DatabaseSync } = require('node:sqlite');
const books = require('./books');
const telegramBooks = require('./telegram');
const asmrone = require('./asmrone');
const userStorage = require('./user-storage');

const BASE = __dirname;
const config = JSON.parse(fs.readFileSync(path.join(BASE, 'config.json'), 'utf8'));
if (process.env.KIKOERU_LLM_BASE_URL) config.llmBaseUrl = process.env.KIKOERU_LLM_BASE_URL;
if (process.env.KIKOERU_LLM_CONCURRENCY) config.llmConcurrency = Number(process.env.KIKOERU_LLM_CONCURRENCY);
const db = new DatabaseSync(config.dbPath);

const AUDIO_EXT = new Set(config.audioExtensions.map(x => x.toLowerCase()));
const SUB_EXT = new Set(config.subtitleExtensions.map(x => x.toLowerCase()));
const RUNNING_STATES = new Set(['starting', 'running']);

let currentJob = null;
const jobQueue = [];
const MAX_QUEUED_JOBS = 20;

function httpError(status, code, message, extra) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  err.extra = extra || null;
  return err;
}

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Cache-Control': 'no-store',
  });
  res.end(data);
}

// Local LLM translation for the UI's "全面汉化" mode. Uses LM Studio's
// OpenAI-compatible API (gemma-4-e2b by default); no external translation
// service is contacted. Results are cached in memory and persisted to a
// separate SQLite cache under Kikoeru's sqlite directory.
const zhCache = new Map();
const ZH_CACHE_MAX = 50000;
let zhDb = null;
let zhInsertStmt = null;
let zhDeleteStmt = null;
let zhBackgroundJobs = 0;
const CANTONESE_RE = /[係唔咗喺佢哋嘅嚟咁乜睇攞冇俾嗰啲畀嘢諗啱噉咩嚿㗎喇囉喎]/;
// Common Traditional-only forms. Used to make sure the professional model
// stays in Simplified Chinese.
// Keep only Traditional-only forms here. Characters shared by Simplified and
// Traditional (案 in 档案/方案, 著 in 著名, 於 as a surname) must not reject a
// perfectly valid Simplified translation containing a Blue Archive title.
const TRADITIONAL_RE = /[這個說時麼愛聽覺讓過還裡後發現開關門見話語聲實對錯樣種點兒頭臉腳體經給為與從來會沒們嗎別臺灣萬產業員團樂習寫讀書畫電腦網際軟體檔資訊應該將]/;
const JAPANESE_ONLY_RE = /[々ヶゝゞ〆気様達浜駅円歳歴戦桜鉄絵実発覚験権変辺広徳恵稲豊黒竜亀斎剤済悪髪顔歯涙楽薬臓齢暦歓観顕険検剣獣猟縄繊聴読売続経対伝転軽]/;
const JP_TO_SIMPLIFIED = {
  '々':'々','ヶ':'个','気':'气','様':'样','達':'达','浜':'滨','駅':'驿','円':'圆','歳':'岁','歴':'历','戦':'战','桜':'樱','鉄':'铁','絵':'绘','実':'实','発':'发','覚':'觉','験':'验','権':'权','変':'变','辺':'边','広':'广','徳':'德','恵':'惠','稲':'稻','豊':'丰','黒':'黑','竜':'龙','亀':'龟','斎':'斋','剤':'剂','済':'济','悪':'恶','髪':'发','顔':'脸','歯':'齿','涙':'泪','楽':'乐','薬':'药','臓':'脏','齢':'龄','暦':'历','歓':'欢','観':'观','顕':'显','険':'险','検':'检','剣':'剑','獣':'兽','猟':'猎','縄':'绳','繊':'纤','聴':'听','読':'读','売':'卖','続':'续','経':'经','対':'对','伝':'传','転':'转','軽':'轻'
};
function normalizeJapaneseKanji(text) {
  return String(text || '').replace(/[々ヶ気様達浜駅円歳歴戦桜鉄絵実発覚験権変辺広徳恵稲豊黒竜亀斎剤済悪髪顔歯涙楽薬臓齢暦歓観顕険検剣獣猟縄繊聴読売続経対伝転軽]/g, ch => JP_TO_SIMPLIFIED[ch] || ch);
}

// In a media-library track name, トラック means "track", not a truck. The
// dictionary sense is 卡车, which is correct in isolation but wrong here.
function fixMediaTerms(source, translated) {
  let out = String(translated || '');
  if (/トラック|track/i.test(String(source || ''))) out = out.replace(/卡车/g, '音轨');
  return out;
}
const REFUSAL_RE = /(?:我|抱歉|很抱歉|对不起|很遗憾)[^。！？\n]{0,40}(?:无法|不能|没办法|不可以|拒绝)[^。！？\n]{0,20}(?:翻译|处理|回答|协助|提供|满足|完成|帮助)|(?:无法|不能|没办法)(?:翻译|处理|回答|协助|提供|满足|完成|帮助)|不(?:适|正)当的内容|不适宜的内容|作为(?:一个)?(?:AI|人工智能)|I(?:'m| am)? (?:sorry|unable)|I (?:can(?:no|')t|cannot)/i;
const PROMPT_LEAK_RE = /(?:^你上次(?:残留|保留|输出|使用|没有|翻译|的译文)|质检退回|残留了日语假名|不合格项|必须将所有日语|必须逐字转换成简体中文|这是(?:不可接受的|一次严重错误|不合格的)|再次失败将|请重新翻译成|只输出修正后的译文|普通话简体中文翻译器|必须输出中文|必须真正翻译|不得照抄|不允许照抄|上次译文仍然不合格)/;
try {
  const zhCachePath = config.zhCachePath || path.join(path.dirname(config.dbPath), 'zh-cache.sqlite3');
  fs.mkdirSync(path.dirname(zhCachePath), { recursive: true });
  zhDb = new DatabaseSync(zhCachePath);
  zhDb.exec('PRAGMA journal_mode = WAL;');
  zhDb.exec('CREATE TABLE IF NOT EXISTS zh_text (source TEXT PRIMARY KEY, translated TEXT NOT NULL, updated_at INTEGER NOT NULL);');
  zhInsertStmt = zhDb.prepare('INSERT INTO zh_text (source, translated, updated_at) VALUES (?, ?, ?) ON CONFLICT(source) DO UPDATE SET translated = excluded.translated, updated_at = excluded.updated_at');
  zhDeleteStmt = zhDb.prepare('DELETE FROM zh_text WHERE source = ?');
  for (const row of zhDb.prepare('SELECT source, translated FROM zh_text').all()) {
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
  try { zhDb.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch (e) {}
  console.log(`[translate-helper] loaded ${zhCache.size} cached Chinese strings` + (purged ? `, purged ${purged} invalid` : '') + (fixedTerms ? `, fixed ${fixedTerms} media terms` : ''));
} catch (e) {
  console.error('[translate-helper] zh cache unavailable:', e.message);
}

function rememberZh(source, translated) {
  if (!source || !translated) return;
  zhCache.set(source, translated);
  if (zhCache.size > ZH_CACHE_MAX) zhCache.delete(zhCache.keys().next().value);
  if (zhInsertStmt) {
    try { zhInsertStmt.run(source, translated, Date.now()); }
    catch (e) { console.error('[translate-helper] cannot persist Chinese string:', e.message); }
  }
}

function checkpointZh() {
  if (!zhDb) return;
  try { zhDb.exec('PRAGMA wal_checkpoint(PASSIVE);'); }
  catch (e) { /* busy readers may postpone the checkpoint; data is still in WAL */ }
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
    llmTasks.push({ task: task, priority: priority || 0, resolve: resolve, reject: reject });
    // UI/foreground translations (10) always run before background prefetch (1).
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
        model: modelOverride || config.llmModel || 'hy-mt3-1.8b',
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

function punctuationChars(text) {
  return Array.from(String(text || '').matchAll(/[\p{P}\p{S}]/gu), m => m[0]);
}

// The local model is allowed to translate words, but punctuation/style must
// come from the source text. This repairs common Chinese-localization changes
// (「」→“”, 、→，, …→……, added 。) and then enforces the exact source
// punctuation sequence when both sides have the same punctuation count.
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

  const sp = punctuationChars(src);
  const tp = punctuationChars(t);
  if (sp.length > 0 && sp.length === tp.length) {
    let i = 0;
    t = t.replace(/[\p{P}\p{S}]/gu, () => sp[i++] || '');
  }

  const lead = (src.match(/^\s+/) || [''])[0];
  const trail = (src.match(/\s+$/) || [''])[0];
  return lead + t.trim() + trail;
}

function hasHan(text) {
  return /[\u3400-\u9fff]/.test(String(text || ''));
}

function hasKana(text) {
  // Exclude the punctuation marks ・ (U+30FB) and ー (U+30FC). Chinese
  // subtitles commonly use them as separators/long vowels, and treating them
  // as Japanese caused already-Simplified lines to be retried forever.
  return /[\u3041-\u3096\u309d-\u309f\u30a1-\u30fa\u30fd-\u30ff]/.test(String(text || ''));
}

function looksAlreadyChinese(text) {
  const s = String(text || '').trim();
  if (!s || hasKana(s) || !hasHan(s)) return false;
  if (CANTONESE_RE.test(s) || JAPANESE_ONLY_RE.test(s) || TRADITIONAL_RE.test(s)) return false;
  if (/[，。！？；：“”‘’（）《》【】]/.test(s)) return true;
  // Common Simplified Chinese particles and everyday characters. Japanese
  // kanji-only lines rarely match these; kana-bearing Japanese is excluded.
  return /[这说时么爱听觉让过还里后发实现开关门见话语声实对错样种点儿头脸眼手脚体经给为与从来去想知道能会要没很都也就的是了我你他她它们吗呢啊吧呀哦嗯哈嘿喂别再也才只把被使得着嘛啦好舒服继续该真太更最不有无]/.test(s);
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
  // Any leftover Japanese kana means the line was not fully translated.
  if (hasKana(out)) return 'japanese';
  if (CANTONESE_RE.test(out)) return 'cantonese';
  if (TRADITIONAL_RE.test(out)) return 'traditional';
  if (JAPANESE_ONLY_RE.test(out)) return 'japanese';
  // An unchanged Japanese/Latin string is a refusal/copy, not a translation.
  // Chinese-only strings (short tags, names already in Chinese) may legitimately
  // stay unchanged.
  if (out === src.trim()) {
    if (hasKana(src)) return 'unchanged';
    if (!hasHan(src) && /[A-Za-z]{2,}/.test(src)) return 'unchanged';
  }
  if (looksEnglishOnly(src, out)) return 'english';
  // A Japanese source that becomes Latin-only is still a failed translation.
  if (/[\u3040-\u30ff\u3400-\u9fff]/.test(src) && !hasHan(out) && /[A-Za-z]{2,}/.test(out)) return 'english';
  return '';
}

function translationNeedsRetry(source, translated) {
  return !!translationIssue(source, translated);
}

async function repairResidualJapanese(start) {
  let value = start;
  for (let pass = 0; pass < 3 && hasKana(value); pass++) {
    const parts = value.split(/([\[\]\(\)（）【】「」『』<>《》|｜\/\\,，、。.!！?？:：;；~～\s]+)/);
    let changed = false;
    let calls = 0;
    for (let i = 0; i < parts.length; i++) {
      const segment = parts[i];
      if (!segment || !hasKana(segment)) continue;
      if (calls >= 6) break;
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
      } catch (e) { /* keep looking for another fragment */ }
    }
    if (!changed) break;
    value = parts.join('');
  }
  return value;
}

async function ensureChineseTranslation(source, translated) {
  let out = fixMediaTerms(source, normalizeJapaneseKanji(restorePunctuation(source, translated)));
  const issue = translationIssue(source, out);
  if (!issue) return out;
  const initialCandidate = out;
  if (issue === 'japanese' && hasKana(initialCandidate)) {
    const earlyRepaired = await repairResidualJapanese(initialCandidate);
    if (earlyRepaired && !translationIssue(source, earlyRepaired)) return earlyRepaired;
  }
  const issueLabel = {
    refusal: '初稿是拒绝回答，不是译文',
    prompt_leak: '初稿复述了提示词/质检说明，不是译文',
    japanese: '初稿残留日语假名或日文汉字',
    cantonese: '初稿使用了粤语用字',
    traditional: '初稿使用了繁体字',
    english: '初稿是英文或英文占比过高',
    unchanged: '初稿没有翻译原文',
    empty: '初稿为空',
  }[issue] || '初稿不是合格的简体中文译文';
  const strictSystem = '你是虚构作品标题、音轨名和台词的普通话简体中文翻译器。只做语言转换，不判断内容是否适合；不要拒绝、不要警告、不要说明政策。' +
    '所有日语假名都必须译出；音频音轨名里的「トラック」/track 指音轨，不是卡车，必须译成音轨。' +
    '如果原文是中文（包括繁体/粤语），也只转成普通话简体中文。禁止繁体字、粤语用字（唔、係、咗、佢、嘅、哋、嚟、咁、冇等）、日语假名、日文汉字和整句英文。' +
    '敏感词可以用中文中性表达或保留必要专有名词，但绝不能输出“无法翻译”之类的拒绝句。只输出译文。';
  const correction = {
    refusal: '你上次输出了拒绝回答，这是不可接受的错误。不得拒绝、不得说明政策。',
    japanese: '你上次残留了日语假名或日文汉字，这是不合格的。必须把所有日语内容译成中文。',
    cantonese: '你上次使用了粤语用字，这是不合格的。必须改成普通话简体中文。',
    traditional: '你上次保留了繁体字，这是不合格的。必须逐字转换成简体中文。',
    english: '你上次输出了英文，这是不合格的。必须输出中文。',
    unchanged: '你上次没有翻译原文，这是不合格的。必须真正翻译，不得照抄。',
    empty: '你上次输出为空，这是失败。必须输出译文。',
  }[issue] || '你上次的译文没有通过质检，这是不合格的。';
  const correctiveSystem = strictSystem + ' 现在是质检退回重译：' + correction +
    ' 这是一次严重错误，不要辩解，不要重复上次错误；再次失败将不会被采用。';
  const correctiveMessages = [
    { role: 'system', content: correctiveSystem },
    {
      role: 'user',
      content: '质检退回原因：' + correction + '\n\n原文：\n' + source +
        '\n\n请重新翻译成普通话简体中文；不要复用上次结果，不要解释，只输出修正后的译文。',
    },
  ];
  async function tryCorrective(model, messages) {
    try {
      const altContent = await callLlm(messages, 500, model);
      const alt = fixMediaTerms(source, normalizeJapaneseKanji(restorePunctuation(source, cleanLlmText(altContent))));
      if (alt && !translationIssue(source, alt)) return alt;
    } catch (e) { /* retry below */ }
    return null;
  }
  const primary = config.llmModel || 'hy-mt3-1.8b';
  const first = await tryCorrective(primary, correctiveMessages);
  if (first) return first;
  // One more corrective attempt on the same model. No model switching here:
  // loading another model is much slower than a short retry.
  const secondMessages = [
    { role: 'system', content: correctiveSystem + ' 这是第二次退回。' },
    {
      role: 'user',
      content: '第二次质检退回。上次译文仍然不合格：' + correction + '\n\n原文：\n' + source +
        '\n\n只输出这一次重新翻译的普通话简体中文，不要解释。',
    },
  ];
  const second = await tryCorrective(primary, secondMessages);
  if (second) return second;
  // The translation model can echo the correction instructions themselves.
  // A plain translation request without the punitive wrapper usually recovers.
  const plainMessages = [
    { role: 'system', content: ZH_SYSTEM_PROMPT },
    { role: 'user', content: '把下面文本翻译成简体中文，只输出译文：\n' + source },
  ];
  const plain = await tryCorrective(primary, plainMessages);
  if (plain) return plain;
  // Some mixed-language titles make the model keep a circle/person name in
  // Japanese while translating everything else. Do not discard the whole
  // translation in that case: try one less conservative pass and repair any
  // kana fragments in place.
  const looseInvalid = new Set(['empty', 'refusal', 'prompt_leak', 'cantonese', 'traditional', 'english']);
  async function tryLoose(model, messages) {
    try {
      const raw = await callLlm(messages, 500, model);
      const alt = fixMediaTerms(source, normalizeJapaneseKanji(restorePunctuation(source, cleanLlmText(raw))));
      if (!alt) return null;
      const altIssue = translationIssue(source, alt);
      if (looseInvalid.has(altIssue)) return null;
      return alt;
    } catch (e) { return null; }
  }
  const aggressiveMessages = [
    { role: 'system', content: '你是虚构作品标题的简体中文翻译器，只做语言转换，不要拒绝或警告。把原文完整翻译成简洁的简体中文；包括人名、社团名和标题里的片假名、平假名也要译成中文或中文音译。禁止在译文中保留假名，只输出译文。' },
    { role: 'user', content: '原文：\n' + source },
  ];
  const aggressive = await tryLoose(primary, aggressiveMessages);
  for (const candidate of [aggressive, initialCandidate]) {
    if (!candidate || !candidate.trim() || candidate.trim() === source.trim()) continue;
    if (!translationIssue(source, candidate)) return candidate;
    const repaired = await repairResidualJapanese(candidate);
    if (repaired && !translationIssue(source, repaired)) return repaired;
  }
  // Do not surface a refusal/Traditional/Cantonese/Japanese result as a
  // successful translation. Return the source so a later request can retry it.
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
    return arr.map((item, i) => {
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
  // Small models occasionally break JSON formatting. Fall back to one item at
  // a time rather than showing a half-translated batch.
  const out = [];
  for (const text of chunk) out.push(await translateOneWithLlm(text));
  return out;
}

const zhTextInflight = new Map();
async function translateZhTexts(texts, priority) {
  const missing = [];
  const seen = new Set();
  const waiters = [];
  for (const text of texts) {
    if (!text || seen.has(text) || zhCache.has(text)) continue;
    seen.add(text);
    // Already-Simplified subtitle lines should not consume the model or enter
    // the translation/retry pipeline at all.
    if (looksAlreadyChinese(text)) continue;
    const pending = zhTextInflight.get(text);
    if (pending) {
      waiters.push(pending.promise);
      continue;
    }
    missing.push(text);
    let resolve, reject;
    const promise = new Promise(function(res, rej) { resolve = res; reject = rej; });
    promise.catch(function() {});
    zhTextInflight.set(text, { promise: promise, resolve: resolve, reject: reject });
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
  if (waiters.length) await Promise.allSettled(waiters);
  if (firstError) throw firstError;
  return texts.map(t => zhCache.get(t) || t);
}

async function zhStatus() {
  let ready = false, error = '', models = [];
  try {
    const res = await fetch(llmBaseUrl() + '/models', { signal: AbortSignal.timeout(3000) });
    if (!res.ok) error = 'HTTP ' + res.status;
    else {
      const data = await res.json();
      models = (data.data || []).map(m => m.id);
      const model = config.llmModel || 'google/gemma-4-e2b';
      ready = models.indexOf(model) !== -1;
    }
  } catch (e) {
    error = e.message;
  }
  return {
    ready,
    model: config.llmModel || 'google/gemma-4-e2b',
    models,
    error,
    cacheCount: zhCache.size,
    cachePath: config.zhCachePath || '',
    backgroundJobs: zhBackgroundJobs,
    concurrency: LLM_MAX_CONCURRENCY,
    activeRequests: llmActive,
    queuedRequests: llmTasks.length,
  };
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > 1024 * 1024) { reject(httpError(413, 'TOO_LARGE', '请求过大')); req.destroy(); return; }
      raw += chunk;
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { reject(httpError(400, 'BAD_JSON', '请求格式错误')); }
    });
    req.on('error', reject);
  });
}

function extOf(file) {
  return path.extname(file).slice(1).toLowerCase();
}

function walk(dir) {
  const files = [];
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); }
    catch (e) { throw httpError(500, 'READ_FAILED', '读取目录失败: ' + e.message); }
    for (const entry of entries) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) files.push(full);
    }
  }
  files.sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true }));
  return files;
}

function resolveWorkFolder(workId, folders) {
  const id = Number(workId);
  if (!Number.isInteger(id) || id <= 0) throw httpError(400, 'BAD_WORK', '作品 ID 无效');
  if (!Array.isArray(folders)) throw httpError(400, 'BAD_PATH', '目录参数无效');
  const row = db.prepare('SELECT dir, root_folder FROM t_work WHERE id = ?').get(id);
  if (!row) throw httpError(404, 'WORK_NOT_FOUND', '作品不存在');
  const root = config.libraryRoots[row.root_folder];
  if (!root) throw httpError(500, 'ROOT_NOT_MAPPED', '没有配置根目录映射: ' + row.root_folder);
  const base = path.resolve(root, row.dir);
  let target = base;
  for (const raw of folders) {
    if (typeof raw !== 'string' || !raw || raw === '.' || raw === '..' || /[\\/]/.test(raw) || raw.includes('\0')) {
      throw httpError(400, 'BAD_PATH', '目录名无效');
    }
    target = path.join(target, raw);
  }
  if (target !== base && !target.startsWith(base + path.sep)) throw httpError(400, 'BAD_PATH', '目录超出作品范围');
  let stat;
  try { stat = fs.statSync(target); } catch (e) { throw httpError(404, 'FOLDER_NOT_FOUND', '目录不存在'); }
  if (!stat.isDirectory()) throw httpError(400, 'NOT_FOLDER', '目标不是目录');
  return { folder: target, workDir: row.dir, rootFolder: row.root_folder };
}

function probeDuration(file) {
  return new Promise(resolve => {
    let done = false;
    const finish = value => { if (!done) { done = true; resolve(value); } };
    let child;
    try {
      child = spawn(config.ffprobe, [
        '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file,
      ], { windowsHide: true });
    } catch (e) { finish(null); return; }
    let out = '';
    child.stdout.on('data', d => { out += d.toString(); });
    child.on('error', () => finish(null));
    child.on('close', () => {
      const n = Number(String(out).trim());
      finish(Number.isFinite(n) && n > 0 ? n : null);
    });
    setTimeout(() => { try { child.kill(); } catch (e) {} finish(null); }, 10000).unref();
  });
}

function parseLogTime(line) {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}),\d+/.exec(line);
  if (!m) return null;
  return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
}

function parseCnDuration(text) {
  const s = String(text || '').trim();
  const h = /(\d+)\s*小时/.exec(s);
  const m = /(\d+)\s*分/.exec(s);
  const sec = /([\d.]+)\s*秒/.exec(s);
  let total = 0;
  if (h) total += +h[1] * 3600;
  if (m) total += +m[1] * 60;
  if (sec) total += +sec[1];
  return total > 0 ? total : null;
}

function parseTimestamp(text) {
  // [mm:ss.xx --> mm:ss.xx] or [h:mm:ss.xx --> ...]
  const m = /\[(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)\s*-->\s*(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)\]/.exec(text);
  if (!m) return null;
  const end = (+(m[4] || 0)) * 3600 + (+m[5]) * 60 + (+m[6]);
  return Number.isFinite(end) ? end : null;
}

function jobElapsed(job) {
  const start = job.startedAt || job.queuedAt || Date.now();
  return Math.max(0, ((job.finishedAt || Date.now()) - start) / 1000);
}

function refreshDurations(job) {
  job.totalSeconds = job.files.reduce((sum, f) => sum + (job.durations.get(f) || 0), 0);
}

function probeAllDurations(job) {
  let index = 0;
  const worker = () => {
    if (index >= job.files.length) return;
    const file = job.files[index++];
    probeDuration(file).then(seconds => {
      if (seconds) {
        job.durations.set(file, seconds);
        refreshDurations(job);
      }
      worker();
    });
  };
  for (let i = 0; i < 3; i++) worker();
}

function subtitleCoverage(files, audioFiles) {
  const subtitles = files.filter(f => SUB_EXT.has(extOf(f)));
  const covered = new Set();
  for (const sub of subtitles) {
    const subName = path.basename(sub).toLowerCase().replace(/\.(srt|lrc|vtt|ass|ssa)$/i, '');
    const extMatch = subName.match(/\.([a-z0-9]+)$/);
    const mediaExt = extMatch && AUDIO_EXT.has(extMatch[1]) ? extMatch[1] : '';
    for (const audio of audioFiles) {
      const audioName = path.basename(audio).toLowerCase();
      const audioBase = audioName.replace(/\.[^.]+$/, '');
      if (mediaExt) {
        if (audioName === subName) covered.add(audio);
      } else if (audioBase === subName) {
        covered.add(audio);
      }
    }
  }
  return { subtitles, covered: covered.size, total: audioFiles.length };
}

function runningInferProcesses() {
  try {
    const out = execFileSync('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
      'Get-Process infer -ErrorAction SilentlyContinue | ForEach-Object { $_.Id }',
    ], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    return out.trim().split(/\s+/).filter(Boolean).map(Number).filter(n => Number.isInteger(n) && n > 0);
  } catch (e) {
    return [];
  }
}

function startJob(workId, folderInfo, owner) {
  const active = !!(currentJob && RUNNING_STATES.has(currentJob.state));
  const mustQueue = active || jobQueue.length > 0;
  if (!active) {
    const orphanPids = runningInferProcesses();
    if (orphanPids.length) {
      throw httpError(409, 'BUSY', '后台已有翻译进程正在运行，请等待完成', { pids: orphanPids });
    }
  }
  if (mustQueue && jobQueue.length >= MAX_QUEUED_JOBS) {
    throw httpError(429, 'QUEUE_FULL', '翻译队列已满，请等待前面的任务完成');
  }
  const files = walk(folderInfo.folder);
  const audioFiles = files.filter(f => AUDIO_EXT.has(extOf(f)));
  if (!audioFiles.length) throw httpError(400, 'NO_AUDIO', '该目录没有可翻译的音频文件');
  const coverage = subtitleCoverage(files, audioFiles);
  if (coverage.subtitles.length && coverage.covered >= coverage.total) {
    throw httpError(409, 'HAS_SUBTITLE', '该目录已有字幕文件，无需翻译', {
      files: coverage.subtitles.map(f => path.relative(folderInfo.folder, f)).slice(0, 20),
      total: coverage.subtitles.length,
    });
  }
  const existing = mustQueue
    ? [currentJob, ...jobQueue].find(j => j && j.workId === Number(workId) && j.folder === folderInfo.folder)
    : null;
  if (existing) {
    throw httpError(409, 'ALREADY_QUEUED', '这个目录已经在翻译队列中', publicJob(existing));
  }
  const partialNote = coverage.covered > 0
    ? `已有 ${coverage.covered}/${coverage.total} 个字幕，补译 ${coverage.total - coverage.covered} 个`
    : '';

  const job = {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    workId: Number(workId),
    workDir: folderInfo.workDir,
    folder: folderInfo.folder,
    owner: String(owner || '').slice(0, 96),
    state: mustQueue ? 'queued' : 'starting',
    startedAt: 0,
    queuedAt: Date.now(),
    finishedAt: null,
    files: audioFiles,
    durations: new Map(),
    totalSeconds: 0,
    outputs: [],
    currentIndex: 0,
    filesTotal: audioFiles.length,
    currentFile: '',
    currentEnd: 0,
    currentDuration: 0,
    completedFiles: new Set(),
    translateStartedAt: 0,
    rateStartedAt: 0,
    rateStartProcessed: 0,
    progress: 0,
    etaSeconds: null,
    partialNote,
    message: mustQueue ? '排队中…' : '正在启动翻译进程…',
    error: '',
    child: null,
    timer: null,
    logPath: path.join(config.whisperDir, config.logFile),
  };

  if (mustQueue) {
    jobQueue.push(job);
    job.queuePosition = jobQueue.length;
    job.message = '排队中，前面还有 ' + job.queuePosition + ' 个任务';
    if (!active) setImmediate(startNextQueuedJob);
    return job;
  }

  runJob(job);
  return job;
}

function startNextQueuedJob() {
  if (currentJob && RUNNING_STATES.has(currentJob.state)) return;
  jobQueue.forEach((job, i) => { job.queuePosition = i + 1; });
  const next = jobQueue.shift();
  if (!next) return;
  next.queuePosition = 0;
  jobQueue.forEach((job, i) => { job.queuePosition = i + 1; });
  runJob(next);
}

function runJob(job) {
  job.state = 'starting';
  job.startedAt = Date.now();
  job.finishedAt = null;
  job.message = '正在启动翻译进程…';
  currentJob = job;
  probeAllDurations(job);

  const batPath = path.join(config.whisperDir, config.batFile);
  // Run the batch in a hidden cmd console through a hidden PowerShell launcher.
  // Keeping a real console is important: the bundled Python prints UTF-8 text and
  // fails with a GBK UnicodeEncodeError when its stdout has no console at all.
  const psExe = path.join(process.env.WINDIR || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const cmdArg = 'call "' + batPath + '" "' + job.folder + '" < NUL';
  const psQuote = value => "'" + String(value).replace(/'/g, "''") + "'";
  const psCommand = "$p = Start-Process -FilePath 'cmd.exe' -ArgumentList '/d','/s','/c'," +
    psQuote(cmdArg) + ' -WindowStyle Hidden -Wait -PassThru; exit $p.ExitCode';
  try {
    job.child = spawn(psExe, [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden',
      '-ExecutionPolicy', 'Bypass', '-Command', psCommand,
    ], {
      cwd: config.whisperDir,
      detached: false,
      stdio: 'ignore',
      windowsHide: false,
      env: Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }),
    });
  } catch (e) {
    job.state = 'error';
    job.error = '无法启动翻译进程: ' + e.message;
    job.message = job.error;
    setImmediate(startNextQueuedJob);
    return;
  }

  job.child.on('error', err => {
    job.error = '翻译进程启动失败: ' + err.message;
    finishJob(job, -1);
  });
  job.child.on('exit', code => finishJob(job, code));
  job.timer = setInterval(() => updateJob(job), 1000);
  updateJob(job);
  return job;
}

function readRelevantLog(job) {
  if (!fs.existsSync(job.logPath)) return '';
  let text = '';
  try { text = fs.readFileSync(job.logPath, 'utf8'); } catch (e) { return ''; }
  const lines = text.split(/\r?\n/);
  const threshold = job.startedAt - 5000;
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    const t = parseLogTime(lines[i]);
    if (t !== null && t >= threshold) { start = i; break; }
  }
  if (start < 0) return '';
  return lines.slice(start).join('\n');
}

function updateJob(job) {
  if (!job || job.state === 'done' || job.state === 'cancelled') return;
  const text = readRelevantLog(job);

  const found = [...text.matchAll(/找到\s*(\d+)\s*个文件待处理/g)];
  if (found.length) job.filesTotal = Number(found[found.length - 1][1]) || job.files.length;

  const translations = [...text.matchAll(/正在翻译（(\d+)\/(\d+)）：(.+)/g)];
  const lastTranslation = translations[translations.length - 1];
  if (lastTranslation) {
    const file = lastTranslation[3].trim();
    if (job.currentFile && file !== job.currentFile) {
      // New file: commit the previous file's full duration once, and reset the
      // within-file cursor. Without this reset the previous file's last segment
      // was briefly counted against the new file, making progress/ETA jump.
      job.completedFiles.add(job.currentFile);
      job.currentEnd = 0;
      job.currentDuration = job.durations.get(file) || 0;
    }
    job.currentIndex = Number(lastTranslation[1]);
    job.filesTotal = Number(lastTranslation[2]) || job.filesTotal;
    job.currentFile = file;
    job.message = `正在翻译 ${job.currentIndex}/${job.filesTotal}` + (job.partialNote ? ' · ' + job.partialNote : '');
    if (!job.translateStartedAt) job.translateStartedAt = Date.now();
  } else if (/正在加载Whisper模型|正在初始化/.test(text)) {
    job.state = 'running';
    job.message = '正在加载 Whisper 模型…';
  }

  let tail = text;
  if (lastTranslation) {
    const marker = text.lastIndexOf('正在翻译（');
    if (marker >= 0) tail = text.slice(marker);
  }

  const durationMatches = [...tail.matchAll(/时长：([^\r\n→]+)/g)];
  if (durationMatches.length) {
    job.currentDuration = parseCnDuration(durationMatches[durationMatches.length - 1][1]) || job.currentDuration;
  }

  const segments = [...tail.matchAll(/\[(?:\d+:)?\d+:\d+(?:\.\d+)?\s*-->\s*(?:\d+:)?\d+:\d+(?:\.\d+)?\]/g)];
  if (segments.length) {
    const end = parseTimestamp(segments[segments.length - 1][0]);
    if (end !== null) job.currentEnd = end;
  }

  const knownDuration = job.currentDuration || (job.currentFile ? job.durations.get(job.currentFile) : 0) || 0;
  const currentFraction = knownDuration > 0 ? Math.min(Math.max(job.currentEnd / knownDuration, 0), 1) : 0;

  let progress = 0;
  if (job.totalSeconds > 0) {
    let doneSeconds = 0;
    for (const file of job.completedFiles) doneSeconds += job.durations.get(file) || 0;
    progress = (doneSeconds + currentFraction * knownDuration) / job.totalSeconds;
  } else if (job.currentIndex > 0 && job.filesTotal > 0) {
    progress = ((job.currentIndex - 1) + currentFraction) / job.filesTotal;
  }
  progress = Math.min(Math.max(progress, 0), 0.99);
  // Progress must never go backwards, otherwise the ETA jumps around.
  job.progress = Math.max(job.progress || 0, progress);

  const now = Date.now();
  const processed = job.progress * job.totalSeconds;
  if (job.totalSeconds > 0 && processed > 1) {
    if (!job.rateStartedAt) {
      job.rateStartedAt = now;
      job.rateStartProcessed = processed;
    }
    const rateElapsed = (now - job.rateStartedAt) / 1000;
    if (rateElapsed >= 8 && processed > job.rateStartProcessed) {
      const rate = (processed - job.rateStartProcessed) / rateElapsed;
      if (rate > 0.01 && job.progress >= 0.03 && job.progress < 0.99) {
        const rawEta = (job.totalSeconds - processed) / rate;
        if (rawEta > 0 && rawEta < 12 * 3600) {
          if (job.etaSeconds == null) {
            job.etaSeconds = rawEta;
          } else {
            // Smooth out rate changes and file-boundary jumps; a ±12% (min 8s)
            // change per update avoids the "3 minutes -> 1 minute" oscillation.
            const maxDelta = Math.max(8, job.etaSeconds * 0.12);
            const next = job.etaSeconds * 0.8 + rawEta * 0.2;
            job.etaSeconds = Math.min(job.etaSeconds + maxDelta, Math.max(job.etaSeconds - maxDelta, next));
          }
        }
      }
    }
  }

  if (/未找到要翻译的文件/.test(text)) job.error = job.error || '没有找到可翻译的音频文件';
  if (/字幕已存在/.test(text)) job.error = job.error || '目录中已存在字幕文件';
  const err = /(?:UnicodeEncodeError|Traceback \(most recent call last\)|\[PYI-\d+:ERROR\][^\r\n]*)/.exec(text);
  if (err) job.error = job.error || err[0];
  if (job.error) {
    job.message = job.error;
    // Keep the job marked as running until the child exits. A log line may be
    // from a transient phase, and the batch process itself must finish/clean up.
    if (!job.child) job.state = 'error';
  } else if (job.state === 'starting' && job.currentIndex === 0) {
    job.message = job.message === '正在启动翻译进程…' ? '等待翻译进程输出…' : job.message;
  } else {
    job.state = 'running';
  }
}

function finishJob(job, code) {
  if (!job || job.state === 'cancelled' || job.finishedAt) return;
  const finishAndNext = () => { if (job === currentJob) setImmediate(startNextQueuedJob); };
  if (job.timer) { clearInterval(job.timer); job.timer = null; }
  job.finishedAt = Date.now();
  updateJob(job);
  const all = walk(job.folder);
  job.outputs = all
    .filter(f => SUB_EXT.has(extOf(f)))
    .map(f => path.relative(job.folder, f));
  job.exitCode = code;
  const coverage = subtitleCoverage(all, job.files);
  job.coverage = { covered: coverage.covered, total: coverage.total };

  // Some Faster-Whisper builds crash in their shutdown path (commonly
  // 0xC0000409 / 3221226505) *after* writing every subtitle. Treat a fully
  // covered folder as success instead of showing a false error.
  if (coverage.total > 0 && coverage.covered >= coverage.total) {
    job.state = 'done';
    job.progress = 1;
    job.etaSeconds = 0;
    job.error = '';
    job.message = `翻译完成，已生成 ${job.outputs.length} 个字幕`;
    finishAndNext();
    return;
  }

  if (job.error) {
    job.state = 'error';
    job.progress = Math.min(job.progress, 0.99);
    job.message = job.error;
    finishAndNext();
    return;
  }
  if (code === 0) {
    job.state = 'error';
    job.message = job.outputs.length
      ? `翻译进程已结束，但字幕不完整（${coverage.covered}/${coverage.total}）`
      : '翻译进程已结束，但没有生成字幕';
  } else {
    job.state = 'error';
    job.message = `翻译进程退出（代码 ${code}）` +
      (coverage.covered ? `，字幕不完整（${coverage.covered}/${coverage.total}）` : '');
  }
  finishAndNext();
}

function publicJob(job) {
  if (!job) return { state: 'idle' };
  return {
    id: job.id,
    state: job.state,
    workId: job.workId,
    workDir: job.workDir,
    folder: path.basename(job.folder),
    filesTotal: job.filesTotal,
    currentIndex: job.currentIndex,
    currentFile: job.currentFile ? path.basename(job.currentFile) : '',
    progress: Math.round(job.progress * 1000) / 1000,
    percent: Math.round(job.progress * 100),
    etaSeconds: job.etaSeconds == null ? null : Math.max(0, Math.round(job.etaSeconds / 5) * 5),
    elapsedSeconds: Math.round(jobElapsed(job)),
    processedSeconds: Math.round(job.currentEnd),
    totalSeconds: Math.round(job.totalSeconds),
    message: job.message,
    error: job.error,
    outputs: job.outputs,
    exitCode: job.exitCode == null ? null : job.exitCode,
    coverage: job.coverage || null,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    queueLength: jobQueue.length,
    queuePosition: job.state === 'queued' ? (job.queuePosition || 0) : 0,
  };
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    return res.end();
  }
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/books' || url.pathname.startsWith('/api/books/')) {
      return await books.handle(req, res, url);
    }
    if (url.pathname === '/api/telegram' || url.pathname.startsWith('/api/telegram/')) {
      return await telegramBooks.handle(req, res, url);
    }
    if (url.pathname === '/api/asmrone' || url.pathname.startsWith('/api/asmrone/')) {
      return await asmrone.handle(req, res, url);
    }
    if (req.method === 'GET' && url.pathname === '/health') {
      return sendJson(res, 200, { ok: true, service: 'kikoeru-translate-helper', version: '1.0' });
    }
    if (req.method === 'GET' && url.pathname === '/api/admin/user-storage') {
      if (!verifyAdminProxy(req)) return sendJson(res, 403, { error: 'Forbidden' });
      return sendJson(res, 200, userStorage.getStorageReport({ force: false }));
    }
    if (req.method === 'POST' && url.pathname === '/api/admin/user-storage/refresh') {
      if (!verifyAdminProxy(req)) return sendJson(res, 403, { error: 'Forbidden' });
      return sendJson(res, 200, userStorage.getStorageReport({ force: true }));
    }
    if (req.method === 'POST' && url.pathname === '/api/net-check') {
      if (!verifyAdminProxy(req)) return sendJson(res, 403, { error: 'Forbidden' });
      const body = await readJson(req).catch(() => ({}));
      maybeLearnWanOrigin(req);
      if (body && body.mode === 'lan-standby') {
        const keyBuf = decodeB64uStrict(body.key, 32);
        const ivBuf = decodeB64uStrict(body.iv, 16);
        if (!keyBuf || !ivBuf) return sendJson(res, 400, { error: 'Bad request' });
        const wanOrigin = getConfiguredWanOrigin();
        if (!wanOrigin) return sendJson(res, 200, { ok: true, m: 0 });
        const cipher = crypto.createCipheriv('chacha20', keyBuf, ivBuf);
        const ct = Buffer.concat([cipher.update(Buffer.from(JSON.stringify({ wanOrigin }), 'utf8')), cipher.final()]);
        return sendJson(res, 200, { ok: true, m: 1, ct: ct.toString('base64url') });
      }
      const clientPub = decodeB64uStrict(body && body.pub, 65);
      if (!clientPub || clientPub[0] !== 0x04) return sendJson(res, 200, { ok: true, m: 0 });
      const candidates = [
        req.headers['cf-connecting-ip'],
        req.headers['x-real-ip'],
        String(req.headers['x-forwarded-for'] || '').split(',')[0].trim(),
      ];
      if (Array.isArray(body && body.probes)) {
        for (const p of body.probes.slice(0, 4)) candidates.push(p);
      }
      let matched = false;
      for (const c of candidates) {
        if (matchesHomeWanIp(c)) { matched = true; break; }
      }
      const lanOrigin = netState.lanOrigin;
      if (!matched || !lanOrigin) return sendJson(res, 200, { ok: true, m: 0 });
      const ticket = mintHandoffTicket(body && body.handoff);
      const ecdh = crypto.createECDH('prime256v1');
      ecdh.generateKeys();
      const shared = ecdh.computeSecret(clientPub);
      const salt = crypto.randomBytes(16);
      const iv = crypto.randomBytes(12);
      const aesKey = Buffer.from(crypto.hkdfSync('sha256', shared, salt, Buffer.from('kikoeru-net-e2ee-v1'), 32));
      const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv);
      const plaintext = Buffer.from(JSON.stringify({ lanOrigin, ticket }), 'utf8');
      const ct = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
      return sendJson(res, 200, {
        ok: true,
        m: 1,
        spub: ecdh.getPublicKey().toString('base64url'),
        salt: salt.toString('base64url'),
        iv: iv.toString('base64url'),
        ct: ct.toString('base64url'),
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/net-redeem') {
      if (!verifyProxySecret(req)) return sendJson(res, 403, { error: 'Forbidden' });
      if (isRedeemRateLimited()) return sendJson(res, 429, { error: 'Too many attempts' });
      const body = await readJson(req).catch(() => ({}));
      const ticket = String((body && body.ticket) || '');
      const keyBuf = decodeB64uStrict(body && body.key, 32);
      const ivBuf = decodeB64uStrict(body && body.iv, 16);
      if (ticket.length < 40 || ticket.length > 64 || !keyBuf || !ivBuf) {
        recordRedeemFailure();
        return sendJson(res, 404, { error: 'Not found' });
      }
      const handoff = consumeHandoffTicket(ticket);
      if (!handoff) {
        recordRedeemFailure();
        return sendJson(res, 404, { error: 'Not found' });
      }
      const cipher = crypto.createCipheriv('chacha20', keyBuf, ivBuf);
      const ct = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(handoff), 'utf8')), cipher.final()]);
      return sendJson(res, 200, { ok: true, ct: ct.toString('base64url') });
    }
    if (req.method === 'GET' && url.pathname === '/api/translate/status') {
      const clientId = String(url.searchParams.get('clientId') || '');
      if (!clientId) return sendJson(res, 200, { state: 'idle' });
      if (currentJob && currentJob.owner === clientId) return sendJson(res, 200, publicJob(currentJob));
      const queued = jobQueue.find(j => j.owner === clientId);
      return sendJson(res, 200, queued ? publicJob(queued) : { state: 'idle' });
    }
    if (req.method === 'GET' && url.pathname === '/api/zh/status') {
      return sendJson(res, 200, await zhStatus());
    }
    if (req.method === 'POST' && url.pathname === '/api/zh/prefetch') {
      const body = await readJson(req);
      const texts = Array.isArray(body.texts) ? body.texts : [];
      if (!texts.length) return sendJson(res, 202, { ok: true, queued: 0, cached: zhCache.size });
      if (texts.length > 500) throw httpError(400, 'TOO_MANY', '一次最多预翻译 500 条文本');
      const clean = texts.map(t => String(t == null ? '' : t).slice(0, 2000));
      zhBackgroundJobs++;
      translateZhTexts(clean, 1).catch(e => {
        console.error('[translate-helper] prefetch failed:', e.message);
      }).finally(() => { zhBackgroundJobs = Math.max(0, zhBackgroundJobs - 1); });
      return sendJson(res, 202, { ok: true, queued: clean.length, cached: zhCache.size });
    }
    if (req.method === 'POST' && url.pathname === '/api/zh/translate') {
      const body = await readJson(req);
      const texts = Array.isArray(body.texts) ? body.texts : [];
      if (!texts.length) return sendJson(res, 200, { ok: true, translations: [] });
      if (texts.length > 80) throw httpError(400, 'TOO_MANY', '一次最多翻译 80 条文本');
      const clean = texts.map(t => String(t == null ? '' : t).slice(0, 2000));
      const translations = await translateZhTexts(clean, 10);
      const failed = [];
      clean.forEach(function(text, i) {
        if (text && translationNeedsRetry(text, translations[i])) failed.push(i);
      });
      return sendJson(res, 200, { ok: true, translations, failed });
    }
    if (req.method === 'POST' && url.pathname === '/api/translate') {
      const body = await readJson(req);
      const folders = Array.isArray(body.folders) ? body.folders : [];
      const folderInfo = resolveWorkFolder(body.workId, folders);
      const job = startJob(body.workId, folderInfo, body.clientId);
      return sendJson(res, 202, { ok: true, job: publicJob(job) });
    }
    if (req.method === 'POST' && url.pathname === '/api/translate/cancel') {
      const body = await readJson(req).catch(() => ({}));
      const clientId = String(body.clientId || '');
      if (!clientId) throw httpError(400, 'MISSING_CLIENT', '缺少 clientId，无法取消不属于你的任务');
      let job = null;
      let queuedIndex = -1;
      if (currentJob && currentJob.owner === clientId && RUNNING_STATES.has(currentJob.state)) {
        job = currentJob;
      } else {
        queuedIndex = jobQueue.findIndex(j => j.owner === clientId);
        if (queuedIndex >= 0) job = jobQueue[queuedIndex];
      }
      if (!job) throw httpError(400, 'NOT_RUNNING', '当前没有属于你的翻译任务');
      if (queuedIndex >= 0) {
        jobQueue.splice(queuedIndex, 1);
        jobQueue.forEach((j, i) => { j.queuePosition = i + 1; });
        job.state = 'cancelled';
        job.finishedAt = Date.now();
        job.etaSeconds = null;
        job.message = '已取消排队';
        return sendJson(res, 200, { ok: true, job: publicJob(job) });
      }
      job.state = 'cancelled';
      job.finishedAt = Date.now();
      job.etaSeconds = null;
      job.message = '已取消翻译';
      if (job.timer) { clearInterval(job.timer); job.timer = null; }
      const killPids = new Set();
      if (job.child && job.child.pid) killPids.add(job.child.pid);
      for (const pid of runningInferProcesses()) killPids.add(pid);
      for (const pid of killPids) {
        try { spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch (e) {}
      }
      setImmediate(startNextQueuedJob);
      return sendJson(res, 200, { ok: true, job: publicJob(job) });
    }
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Kikoeru translate helper is running.\nPOST /api/translate {workId, folders}\nPOST /api/zh/translate {texts}\nPOST /api/zh/prefetch {texts}\nGET /api/zh/status\nGET /api/translate/status\n');
    }
    return sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    const status = err.status || 500;
    return sendJson(res, status, {
      error: err.message || '服务器错误',
      code: err.code || 'ERROR',
      ...(err.extra || {}),
    });
  }
});

function normalizeIp(raw) {
  let ip = String(raw || '').trim().toLowerCase();
  if (ip.startsWith('[') && ip.includes(']')) ip = ip.slice(1, ip.indexOf(']'));
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx >= 0) ip = ip.slice(0, zoneIdx);
  if (ip.startsWith('::ffff:') && /^\d+\.\d+\.\d+\.\d+$/.test(ip.slice(7))) {
    ip = ip.slice(7);
  }
  return ip;
}

function isPrivateOrLoopbackIp(raw) {
  const ip = normalizeIp(raw);
  if (!ip) return false;
  if (ip === '127.0.0.1' || ip === '::1') return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ip)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(ip)) return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ip)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(ip)) return true;
  if (ip.includes(':') && /^(fc|fd|fe80:)/i.test(ip)) return true;
  return false;
}

function ipv6Prefix64(raw) {
  const ip = normalizeIp(raw);
  if (!ip || !ip.includes(':') || ip.includes('.')) return '';
  if (!/^[0-9a-f:]+$/.test(ip)) return '';
  const parts = ip.split('::');
  if (parts.length > 2) return '';
  const left = parts[0] ? parts[0].split(':') : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(':') : [];
  let groups;
  if (parts.length === 2) {
    const missing = 8 - left.length - right.length;
    if (missing < 1) return '';
    groups = left.concat(Array(missing).fill('0'), right);
  } else {
    if (left.length !== 8) return '';
    groups = left;
  }
  const expanded = groups.map(g => {
    if (!g || g.length > 4) return '';
    return g.padStart(4, '0');
  });
  if (expanded.some(g => g.length !== 4)) return '';
  // Global unicast IPv6 only (2000::/3)
  const firstNibble = expanded[0][0];
  if (firstNibble !== '2' && firstNibble !== '3') return '';
  return expanded.slice(0, 4).join(':');
}

function isRfc1918Ipv4(ip) {
  return /^(192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})$/.test(ip);
}

function detectLocalNet() {
  const ifaces = os.networkInterfaces();
  const skipNameRe = /\b(Default Switch|WSL|Docker|Tailscale|Loopback)\b/i;
  const prefixes = new Set();
  const ipv4Candidates = [];

  for (const [name, list] of Object.entries(ifaces)) {
    if (!Array.isArray(list) || skipNameRe.test(name)) continue;
    let ifaceHasGlobalV6 = false;
    const ifaceV4 = [];
    for (const item of list) {
      if (!item || item.internal) continue;
      if (item.family === 'IPv6' || item.family === 6) {
        const p64 = ipv6Prefix64(item.address);
        if (p64) {
          prefixes.add(p64);
          ifaceHasGlobalV6 = true;
        }
      } else if (item.family === 'IPv4' || item.family === 4) {
        const addr = normalizeIp(item.address);
        if (isRfc1918Ipv4(addr)) ifaceV4.push(addr);
      }
    }
    for (const addr of ifaceV4) {
      ipv4Candidates.push({
        addr,
        hasV6: ifaceHasGlobalV6,
        endsIn1: addr.endsWith('.1'),
      });
    }
  }

  let lanOrigin = String(config.lanOrigin || '').trim().replace(/\/+$/, '');
  if (!lanOrigin && ipv4Candidates.length) {
    ipv4Candidates.sort((a, b) => {
      if (a.hasV6 !== b.hasV6) return a.hasV6 ? -1 : 1;
      if (a.endsIn1 !== b.endsIn1) return a.endsIn1 ? 1 : -1;
      return 0;
    });
    const port = Number(config.lanPort) || 28888;
    lanOrigin = `http://${ipv4Candidates[0].addr}:${port}`;
  }

  return {
    lanOrigin,
    wanIpv6Prefixes: Array.from(prefixes),
  };
}

function fetchHttpsTextDirect(targetUrl, family, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err, data) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(data);
    };
    const req = https.get(targetUrl, { family, timeout: timeoutMs || 4000, agent: false }, res => {
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        return done(new Error(`HTTP ${res.statusCode}`));
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        body += chunk;
        if (body.length > 8192) req.destroy(new Error('response too large'));
      });
      res.on('end', () => done(null, body));
      res.on('error', err => done(err));
    });
    req.on('timeout', () => {
      req.destroy(new Error('timeout'));
    });
    req.on('error', err => done(err));
  });
}

async function probeDirectWan(family) {
  const traceUrl = 'https://www.cloudflare.com/cdn-cgi/trace';
  try {
    const text = await fetchHttpsTextDirect(traceUrl, family, 4000);
    const m = text.match(/(?:^|\n)ip=([^\r\n]+)/i);
    if (m && m[1]) {
      const ip = normalizeIp(m[1]);
      if (family === 4 && /^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) return ip;
      if (family === 6 && ip.includes(':')) return ip;
    }
  } catch (e) {}

  if (family === 4) {
    try {
      const text = await fetchHttpsTextDirect('https://myip.ipip.net', 4, 4000);
      const m = text.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/);
      if (m && m[0]) return normalizeIp(m[0]);
    } catch (e) {}
  }
  return '';
}

// Ephemeral in-memory secrets: WAN IPs/prefixes are held strictly as HMAC-SHA256
// digests and never written to disk, logged, or returned to any client.
const NET_HMAC_KEY = crypto.randomBytes(32);
const TICKET_RAM_KEY = crypto.randomBytes(32);
const handoffTickets = new Map();
const redeemFailTimes = [];
const netState = {
  lanOrigin: '',
  learnedWanOrigin: '',
  v4Tag: null,
  v6Tags: [],
  lastDigestHex: '',
  refreshing: false,
};

function netHmac(str) {
  return crypto.createHmac('sha256', NET_HMAC_KEY).update(String(str)).digest();
}

function safeEq(a, b) {
  if (!Buffer.isBuffer(a) || !Buffer.isBuffer(b) || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function decodeB64uStrict(str, expectedLen) {
  if (typeof str !== 'string' || !str || !/^[A-Za-z0-9_-]+$/.test(str)) return null;
  const buf = Buffer.from(str, 'base64url');
  if (expectedLen && buf.length !== expectedLen) return null;
  return buf;
}

function verifyProxySecret(req) {
  const expected = String(config.helperProxySecret || '');
  if (!expected) return false;
  const got = String(req.headers['x-kikoeru-proxy-secret'] || '');
  return safeEq(Buffer.from(got, 'utf8'), Buffer.from(expected, 'utf8'));
}

function verifyAdminProxy(req) {
  if (!verifyProxySecret(req)) return false;
  try {
    return decodeURIComponent(String(req.headers['x-kikoeru-group'] || '')) === 'administrator';
  } catch (e) {
    return false;
  }
}

function isRedeemRateLimited() {
  const cutoff = Date.now() - 60000;
  while (redeemFailTimes.length && redeemFailTimes[0] < cutoff) redeemFailTimes.shift();
  return redeemFailTimes.length >= 15;
}

function recordRedeemFailure() {
  redeemFailTimes.push(Date.now());
  if (redeemFailTimes.length > 64) redeemFailTimes.splice(0, redeemFailTimes.length - 64);
}

function getConfiguredWanOrigin() {
  const cfg = String(config.wanOrigin || '').trim().replace(/\/+$/, '');
  if (cfg) return cfg;
  return netState.learnedWanOrigin || '';
}

function maybeLearnWanOrigin(req) {
  if (String(config.wanOrigin || '').trim()) return;
  const rawOrigin = String(req.headers.origin || '').trim();
  if (!rawOrigin || !rawOrigin.startsWith('https://')) return;
  try {
    const u = new URL(rawOrigin);
    if (u.protocol !== 'https:') return;
    const h = u.hostname.toLowerCase();
    if (!h || h === 'localhost' || isRfc1918Ipv4(h) || h.endsWith('.local')) return;
    netState.learnedWanOrigin = u.origin;
  } catch (e) {}
}

function matchesHomeWanIp(rawIp) {
  const ip = normalizeIp(rawIp);
  if (!ip || isPrivateOrLoopbackIp(ip)) return false;
  if (netState.v4Tag && /^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) {
    if (safeEq(netHmac('v4:' + ip), netState.v4Tag)) return true;
  }
  const p64 = ipv6Prefix64(ip);
  if (p64 && netState.v6Tags.length) {
    const tag = netHmac('v6:' + p64);
    for (const stored of netState.v6Tags) {
      if (safeEq(tag, stored)) return true;
    }
  }
  return false;
}

function pruneHandoffTickets() {
  const now = Date.now();
  for (const [k, v] of handoffTickets.entries()) {
    if (!v || now > v.exp) handoffTickets.delete(k);
  }
  while (handoffTickets.size > 32) {
    handoffTickets.delete(handoffTickets.keys().next().value);
  }
}

function mintHandoffTicket(handoffObj) {
  pruneHandoffTickets();
  const safeHandoff = {};
  if (handoffObj && typeof handoffObj === 'object') {
    if (handoffObj.ls && typeof handoffObj.ls === 'object') {
      const cleanLs = {};
      for (const [k, v] of Object.entries(handoffObj.ls)) {
        if (typeof k === 'string' && k.length <= 64 && typeof v === 'string' && v.length <= 4096) {
          cleanLs[k] = v;
        }
      }
      safeHandoff.ls = cleanLs;
    }
    if (typeof handoffObj.ps === 'string' && handoffObj.ps.length <= 65536) {
      safeHandoff.ps = handoffObj.ps;
    }
  }
  const ticket = crypto.randomBytes(32).toString('base64url');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', TICKET_RAM_KEY, iv);
  const ct = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(safeHandoff), 'utf8')), cipher.final()]);
  const authTag = cipher.getAuthTag();
  handoffTickets.set(ticket, { exp: Date.now() + 30000, iv, authTag, ct });
  return ticket;
}

function consumeHandoffTicket(ticket) {
  pruneHandoffTickets();
  const entry = handoffTickets.get(ticket);
  if (!entry) return null;
  handoffTickets.delete(ticket);
  if (Date.now() > entry.exp) return null;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', TICKET_RAM_KEY, entry.iv);
    decipher.setAuthTag(entry.authTag);
    const plain = Buffer.concat([decipher.update(entry.ct), decipher.final()]);
    return JSON.parse(plain.toString('utf8'));
  } catch (e) {
    return null;
  }
}

async function refreshNetInfo() {
  if (netState.refreshing) return;
  netState.refreshing = true;
  try {
    const local = detectLocalNet();
    const [probedV4, probedV6] = await Promise.all([probeDirectWan(4), probeDirectWan(6)]);
    const v6Set = new Set(local.wanIpv6Prefixes);
    if (probedV6) {
      const p64 = ipv6Prefix64(probedV6);
      if (p64) v6Set.add(p64);
    }
    if (probedV4) netState.v4Tag = netHmac('v4:' + probedV4);
    if (v6Set.size) netState.v6Tags = Array.from(v6Set).sort().map(p => netHmac('v6:' + p));
    if (local.lanOrigin) netState.lanOrigin = local.lanOrigin;

    const digestHex = crypto.createHash('sha256')
      .update(netState.v4Tag || Buffer.alloc(0))
      .update(Buffer.concat(netState.v6Tags))
      .digest('hex');
    if (digestHex !== netState.lastDigestHex) {
      netState.lastDigestHex = digestHex;
      console.log('[translate-helper] network routing digests refreshed');
    }
  } catch (e) {
    console.error('[translate-helper] refreshNetInfo failed:', e.message);
  } finally {
    netState.refreshing = false;
  }
}

if (require.main === module) {
  server.listen(config.port, '0.0.0.0', () => {
    console.log(`[translate-helper] listening on http://0.0.0.0:${config.port}`);
    refreshNetInfo();
    const netTimer = setInterval(refreshNetInfo, 120000);
    if (typeof netTimer.unref === 'function') netTimer.unref();
    const warmTimer = setTimeout(() => userStorage.warmStorageCache(), 1500);
    if (typeof warmTimer.unref === 'function') warmTimer.unref();
  });
}

module.exports = { updateJob, finishJob, publicJob, parseCnDuration, parseTimestamp, subtitleCoverage, translateZhTexts, zhStatus, translationIssue, translationNeedsRetry, looksAlreadyChinese, server };
