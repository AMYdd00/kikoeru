'use strict';

// Main translate-helper service (127.0.0.1:28900):
// - Faster-Whisper GPU subtitle translation queue (/api/translate*)
// - Telegram books & account management (/api/telegram*)
// - asmr.one favorites/playlists sync (/api/asmrone*)
// - Admin per-user storage analyzer (/api/admin/user-storage*)
// - LAN/WAN handoff & discovery (/api/net-check, /api/net-wan, /api/net-redeem)
//
// Note: books.sqlite3 is owned exclusively by books-service.js (28902) and
// zh-cache.sqlite3 is owned exclusively by zh-service.js (28904).

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const os = require('os');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { spawn, execFile } = require('child_process');
const { promisify } = require('util');
const {
  httpError,
  verifyProxySecret,
  verifyRequestContext,
  readJsonBody,
  sendJson,
  openSqlite,
} = require('./http-common');

const execFileAsync = promisify(execFile);

const telegramBooks = require('./telegram');
const asmrone = require('./asmrone');
const userStorage = require('./user-storage');

const BASE = __dirname;
const config = JSON.parse(fs.readFileSync(path.join(BASE, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
const proxySecret = String(config.helperProxySecret || '');
const bindHost = process.env.KIKOERU_BIND_HOST || '127.0.0.1';
const booksPort = Number(config.booksServicePort) || 28902;
const zhPort = Number(process.env.KIKOERU_ZH_PORT || config.zhServicePort) || 28904;

// Open Kikoeru's main DB strictly read-only with busy_timeout so we never contend with Kikoeru's own writes
const db = openSqlite(config.dbPath, { readOnly: true });

const AUDIO_EXT = new Set((config.audioExtensions || []).map(x => String(x).toLowerCase()));
const SUB_EXT = new Set((config.subtitleExtensions || []).map(x => String(x).toLowerCase()));
const RUNNING_STATES = new Set(['starting', 'running', 'cancelling']);

let currentJob = null;
const jobQueue = [];
const MAX_QUEUED_JOBS = 20;
const ACTIVE_JOB_STATE_FILE = path.join(BASE, '.active-translate-job.json');
let externalInferWaitTimer = null;
let lastOrphanAttachProbeAt = 0;
let orphanAttachInFlight = null;

function extOf(file) {
  return path.extname(file).slice(1).toLowerCase();
}

async function walkAsync(dir) {
  const files = [];
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    let entries;
    try { entries = await fsp.readdir(d, { withFileTypes: true }); }
    catch (e) { throw httpError(500, 'READ_FAILED', '读取目录失败: ' + e.message); }
    for (const entry of entries) {
      if (entry.isSymbolicLink && entry.isSymbolicLink()) continue;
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
  const root = config.libraryRoots && config.libraryRoots[row.root_folder];
  if (!root) throw httpError(500, 'ROOT_NOT_MAPPED', '没有配置根目录映射: ' + row.root_folder);
  const base = path.resolve(root, row.dir);
  let target = base;
  for (const raw of folders) {
    if (typeof raw !== 'string' || !raw || raw === '.' || raw === '..' || /[\\/]/.test(raw) || raw.includes('\0')) {
      throw httpError(400, 'BAD_PATH', '目录名无效');
    }
    target = path.join(target, raw);
  }
  const rel = path.relative(base, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw httpError(400, 'BAD_PATH', '目录超出作品范围');
  }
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
      // Ignore stderr pipe to prevent 64KB pipe buffer deadlock on malformed media
      child = spawn(config.ffprobe, [
        '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file,
      ], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch (e) { finish(null); return; }
    let out = '';
    child.stdout.on('data', d => { if (out.length < 1024) out += d.toString(); });
    child.on('error', () => finish(null));
    child.on('close', () => {
      const n = Number(String(out).trim());
      finish(Number.isFinite(n) && n > 0 ? n : null);
    });
    setTimeout(() => { try { child.kill(); } catch (e) {} finish(null); }, 10000).unref();
  });
}

function normalizeTrackPathKey(p) {
  return path.resolve(String(p || '')).toLowerCase();
}

function buildFileLookupMap(files) {
  const byResolved = new Map();
  const baseCounts = new Map();
  const byUniqueBase = new Map();
  for (const f of files) {
    byResolved.set(normalizeTrackPathKey(f), f);
    const base = path.basename(f).toLowerCase();
    baseCounts.set(base, (baseCounts.get(base) || 0) + 1);
    byUniqueBase.set(base, f);
  }
  for (const [base, count] of baseCounts.entries()) {
    if (count > 1) byUniqueBase.delete(base);
  }
  return { byResolved, byUniqueBase };
}

function matchCanonicalJobFile(job, rawFile) {
  if (!job || !rawFile) return '';
  if (job.durations.has(rawFile)) return rawFile;
  const lookup = job.fileLookup;
  if (!lookup) return rawFile;
  const cand1 = lookup.byResolved.get(normalizeTrackPathKey(rawFile));
  if (cand1) return cand1;
  const cand2 = lookup.byResolved.get(normalizeTrackPathKey(path.join(job.folder, rawFile)));
  if (cand2) return cand2;
  const cand3 = lookup.byUniqueBase.get(path.basename(rawFile).toLowerCase());
  if (cand3) return cand3;
  return rawFile;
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
  const m = /\[(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)\s*-->\s*(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)\]/.exec(text);
  if (!m) return null;
  const end = (+(m[4] || 0)) * 3600 + (+m[5]) * 60 + (+m[6]);
  return Number.isFinite(end) ? end : null;
}

function parseVadChunkLine(text) {
  const m = /Smart VAD chunk\s+(\d+)\/(\d+)\s*:\s*(?:(\d+):)?(\d+):(\d+(?:[.,]\d+)?)\s*-->\s*(?:(\d+):)?(\d+):(\d+(?:[.,]\d+)?)/i.exec(text);
  if (!m) return null;
  const idx = Number(m[1]);
  const total = Number(m[2]);
  const start = (+(m[3] || 0)) * 3600 + (+m[4]) * 60 + (+String(m[5]).replace(',', '.'));
  const end = (+(m[6] || 0)) * 3600 + (+m[7]) * 60 + (+String(m[8]).replace(',', '.'));
  return {
    index: idx,
    total,
    start: Number.isFinite(start) ? start : 0,
    end: Number.isFinite(end) ? end : 0,
  };
}

function readLogHeadSync(logPath) {
  let fd = null;
  try {
    const st = fs.statSync(logPath);
    if (!st.size) return { size: 0, head: '' };
    const len = Math.min(256, st.size);
    const buf = Buffer.alloc(len);
    fd = fs.openSync(logPath, 'r');
    const n = fs.readSync(fd, buf, 0, len, 0);
    return { size: st.size, head: buf.slice(0, n).toString('base64') };
  } catch (e) {
    return { size: 0, head: '' };
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
  }
}

async function readLogHeadAsync(logPath, stSize) {
  let fh = null;
  try {
    if (!stSize) return '';
    const len = Math.min(256, stSize);
    const buf = Buffer.alloc(len);
    fh = await fsp.open(logPath, 'r');
    const { bytesRead } = await fh.read(buf, 0, len, 0);
    return buf.slice(0, bytesRead).toString('base64');
  } catch (e) {
    return '';
  } finally {
    if (fh) {
      try { await fh.close(); } catch (_) {}
    }
  }
}

function saveActiveJobState(job) {
  if (!job) return;
  try {
    const payload = {
      id: job.id,
      workId: job.workId,
      workDir: job.workDir,
      folder: job.folder,
      owner: job.owner,
      startedAt: job.startedAt,
      partialNote: job.partialNote || '',
    };
    fs.writeFileSync(ACTIVE_JOB_STATE_FILE, JSON.stringify(payload), 'utf8');
  } catch (e) {}
}

function clearActiveJobState(jobId) {
  try {
    if (!fs.existsSync(ACTIVE_JOB_STATE_FILE)) return;
    if (jobId) {
      const saved = JSON.parse(fs.readFileSync(ACTIVE_JOB_STATE_FILE, 'utf8'));
      if (saved && saved.id && saved.id !== jobId) return;
    }
    fs.unlinkSync(ACTIVE_JOB_STATE_FILE);
  } catch (e) {}
}

function loadActiveJobState() {
  try {
    if (!fs.existsSync(ACTIVE_JOB_STATE_FILE)) return null;
    return JSON.parse(fs.readFileSync(ACTIVE_JOB_STATE_FILE, 'utf8'));
  } catch (e) {
    return null;
  }
}

function jobElapsed(job) {
  const start = job.startedAt || job.queuedAt || Date.now();
  return Math.max(0, ((job.finishedAt || Date.now()) - start) / 1000);
}

function refreshDurations(job) {
  job.totalSeconds = job.files.reduce((sum, f) => sum + (job.durations.get(f) || 0), 0);
}

function probeAllDurations(job) {
  if (!job || !job.files.length) {
    if (job) job.durationsReady = true;
    return;
  }
  let index = 0;
  let completed = 0;
  const total = job.files.length;
  const worker = () => {
    if (!job || job.state === 'cancelled' || job.finishedAt || index >= total) return;
    const file = job.files[index++];
    probeDuration(file).then(seconds => {
      if (job.state === 'cancelled' || job.finishedAt) return;
      if (seconds) {
        job.durations.set(file, seconds);
        refreshDurations(job);
      }
      completed++;
      if (completed >= total) {
        job.durationsReady = true;
      }
      worker();
    });
  };
  const concurrency = Math.min(3, total);
  for (let i = 0; i < concurrency; i++) worker();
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

async function runningInferProcessesAsync() {
  try {
    const { stdout } = await execFileAsync('tasklist.exe', [
      '/FI', 'IMAGENAME eq infer.exe', '/FO', 'CSV', '/NH',
    ], { encoding: 'utf8', windowsHide: true, timeout: 4000 });
    const pids = [];
    for (const line of String(stdout || '').split(/\r?\n/)) {
      const m = /^"infer\.exe","(\d+)"/i.exec(line.trim());
      if (m) {
        const pid = Number(m[1]);
        if (Number.isInteger(pid) && pid > 0) pids.push(pid);
      }
    }
    return pids;
  } catch (e) {
    return [];
  }
}

async function runningInferProcessDetailsAsync() {
  const pids = await runningInferProcessesAsync();
  if (!pids.length) return [];
  const psExe = path.join(process.env.WINDIR || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    const { stdout } = await execFileAsync(psExe, [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
      "Get-CimInstance Win32_Process -Filter \"Name='infer.exe'\" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress",
    ], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    const trimmed = String(stdout || '').trim();
    if (!trimmed) return pids.map(pid => ({ pid, commandLine: '' }));
    const parsed = JSON.parse(trimmed);
    const arr = Array.isArray(parsed) ? parsed : [parsed];
    return arr
      .filter(item => item && Number(item.ProcessId) > 0)
      .map(item => ({ pid: Number(item.ProcessId), commandLine: String(item.CommandLine || '') }));
  } catch (e) {
    return pids.map(pid => ({ pid, commandLine: '' }));
  }
}

function extractFolderFromInferCommandLine(cmdLine) {
  const s = String(cmdLine || '').trim();
  if (!s) return '';
  const quoted = [];
  const re = /"([^"]+)"/g;
  let m;
  while ((m = re.exec(s)) !== null) quoted.push(m[1]);
  for (let i = quoted.length - 1; i >= 0; i--) {
    const cand = quoted[i];
    if (!cand || /infer\.exe$/i.test(cand) || cand.includes('=')) continue;
    try {
      if (fs.existsSync(cand) && fs.statSync(cand).isDirectory()) return path.resolve(cand);
    } catch (e) {}
  }
  return '';
}

function findWorkForLibraryFolder(folderPath) {
  const resolvedFolder = path.resolve(String(folderPath || ''));
  const normFolder = resolvedFolder.toLowerCase();
  const roots = config.libraryRoots || {};
  for (const [rootName, rootPath] of Object.entries(roots)) {
    const resolvedRoot = path.resolve(String(rootPath || ''));
    const rel = path.relative(resolvedRoot, resolvedFolder);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    const topDir = rel.split(path.sep)[0];
    if (!topDir) continue;
    const rows = db.prepare('SELECT id, dir, root_folder FROM t_work WHERE root_folder = ?').all(rootName);
    let best = null;
    for (const row of rows) {
      const workBase = path.resolve(resolvedRoot, row.dir).toLowerCase();
      if (normFolder === workBase || normFolder.startsWith(workBase + path.sep)) {
        if (!best || workBase.length > best.len) best = { workId: Number(row.id), workDir: row.dir, len: workBase.length };
      }
    }
    if (best) return { workId: best.workId, workDir: best.workDir, rootFolder: rootName };
  }
  return null;
}

function clearExternalInferWatcher() {
  if (externalInferWaitTimer) {
    clearInterval(externalInferWaitTimer);
    externalInferWaitTimer = null;
  }
}

function ensureExternalInferWatcher() {
  if (externalInferWaitTimer) return;
  externalInferWaitTimer = setInterval(async () => {
    if ((currentJob && RUNNING_STATES.has(currentJob.state)) || !jobQueue.length) {
      clearExternalInferWatcher();
      return;
    }
    const pids = await runningInferProcessesAsync();
    if (!pids.length) {
      clearExternalInferWatcher();
      startNextQueuedJob();
    }
  }, 3000);
  if (typeof externalInferWaitTimer.unref === 'function') externalInferWaitTimer.unref();
}

async function tryAttachOrphanKikoeruJob(opts) {
  opts = opts || {};
  if (currentJob && RUNNING_STATES.has(currentJob.state)) return currentJob;
  const now = Date.now();
  if (!opts.force && now - lastOrphanAttachProbeAt < 3000) return null;
  if (orphanAttachInFlight) return orphanAttachInFlight;
  lastOrphanAttachProbeAt = now;
  orphanAttachInFlight = (async () => {
    try {
      const details = await runningInferProcessDetailsAsync();
      if (!details.length) return null;
      const saved = loadActiveJobState();
      for (const proc of details) {
        const folder = extractFolderFromInferCommandLine(proc.commandLine);
        if (!folder) continue;
        const matchSaved = saved && saved.folder && normalizeTrackPathKey(saved.folder) === normalizeTrackPathKey(folder) ? saved : null;
        const workMatch = matchSaved
          ? { workId: Number(matchSaved.workId), workDir: matchSaved.workDir }
          : findWorkForLibraryFolder(folder);
        if (!workMatch) continue;

        let files = [];
        try { files = await walkAsync(folder); } catch (e) { continue; }
        const audioFiles = files.filter(f => AUDIO_EXT.has(extOf(f)));
        if (!audioFiles.length) continue;

        const logPath = path.join(config.whisperDir, config.logFile);
        const job = {
          id: (matchSaved && matchSaved.id) || (Date.now().toString(36) + Math.random().toString(36).slice(2, 6)),
          workId: Number(workMatch.workId) || 0,
          workDir: workMatch.workDir || path.basename(folder),
          folder,
          owner: (matchSaved && matchSaved.owner) || 'admin',
          state: 'running',
          startedAt: (matchSaved && matchSaved.startedAt) || Date.now(),
          queuedAt: (matchSaved && matchSaved.startedAt) || Date.now(),
          finishedAt: null,
          files: audioFiles,
          fileLookup: buildFileLookupMap(audioFiles),
          durations: new Map(),
          durationsReady: false,
          totalSeconds: 0,
          outputs: [],
          currentIndex: 0,
          filesTotal: audioFiles.length,
          currentFile: '',
          currentEnd: 0,
          currentDuration: 0,
          currentChunkIndex: 0,
          currentChunkTotal: 0,
          completedFiles: new Set(),
          translateStartedAt: 0,
          rateStartedAt: 0,
          rateStartProcessed: 0,
          progress: 0,
          etaSeconds: null,
          partialNote: (matchSaved && matchSaved.partialNote) || '',
          message: '正在翻译中…',
          error: '',
          child: null,
          attachedPid: proc.pid,
          timer: null,
          updating: false,
          logPath,
          logStartOffset: 0,
          logCursorOffset: 0,
          logPrevHead: '',
          logResetSeen: true,
          logRemainder: '',
        };
        currentJob = job;
        saveActiveJobState(job);
        probeAllDurations(job);
        job.timer = setInterval(async () => {
          await updateJob(job);
          if (job.state === 'done' || job.state === 'cancelled' || job.state === 'cancelling' || job.finishedAt) return;
          const livePids = await runningInferProcessesAsync();
          if (!livePids.includes(job.attachedPid)) {
            finishJob(job, 0);
          }
        }, 1200);
        await updateJob(job);
        console.log(`[translate-helper] re-attached live infer.exe PID ${proc.pid} for work ${job.workId} (${path.basename(folder)})`);
        return job;
      }
      return null;
    } finally {
      orphanAttachInFlight = null;
    }
  })();
  return orphanAttachInFlight;
}

async function startJob(workId, folderInfo, owner) {
  if (!(currentJob && RUNNING_STATES.has(currentJob.state))) {
    await tryAttachOrphanKikoeruJob({ force: true });
  }
  const active = !!(currentJob && RUNNING_STATES.has(currentJob.state));
  let externalInferRunning = false;
  if (!active) {
    const orphanPids = await runningInferProcessesAsync();
    if (orphanPids.length) {
      externalInferRunning = true;
    }
  }
  const mustQueue = active || externalInferRunning || jobQueue.length > 0;
  if (mustQueue && jobQueue.length >= MAX_QUEUED_JOBS) {
    throw httpError(429, 'QUEUE_FULL', '翻译队列已满，请等待前面的任务完成');
  }
  const files = await walkAsync(folderInfo.folder);
  const audioFiles = files.filter(f => AUDIO_EXT.has(extOf(f)));
  if (!audioFiles.length) throw httpError(400, 'NO_AUDIO', '该目录没有可翻译的音频文件');
  const coverage = subtitleCoverage(files, audioFiles);
  if (coverage.subtitles.length && coverage.covered >= coverage.total) {
    throw httpError(409, 'HAS_SUBTITLE', '该目录已有字幕文件，无需翻译', {
      total: coverage.subtitles.length,
    });
  }
  const activeList = active ? [currentJob, ...jobQueue] : jobQueue;
  const existing = mustQueue
    ? activeList.find(j => j && j.workId === Number(workId) && normalizeTrackPathKey(j.folder) === normalizeTrackPathKey(folderInfo.folder))
    : null;
  if (existing) {
    throw httpError(409, 'ALREADY_QUEUED', '这个目录已经在翻译队列中', publicJob(existing));
  }
  const partialNote = coverage.covered > 0
    ? `已有 ${coverage.covered}/${coverage.total} 个字幕，补译 ${coverage.total - coverage.covered} 个`
    : '';

  const logPath = path.join(config.whisperDir, config.logFile);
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
    fileLookup: buildFileLookupMap(audioFiles),
    durations: new Map(),
    durationsReady: false,
    totalSeconds: 0,
    outputs: [],
    currentIndex: 0,
    filesTotal: audioFiles.length,
    currentFile: '',
    currentEnd: 0,
    currentDuration: 0,
    currentChunkIndex: 0,
    currentChunkTotal: 0,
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
    attachedPid: 0,
    timer: null,
    updating: false,
    logPath,
    logStartOffset: 0,
    logCursorOffset: 0,
    logPrevHead: '',
    logResetSeen: false,
    logRemainder: '',
  };

  if (mustQueue) {
    jobQueue.push(job);
    job.queuePosition = jobQueue.length;
    job.message = externalInferRunning && !active
      ? '后台翻译任务进行中，已加入队列等待…'
      : ('排队中，前面还有 ' + job.queuePosition + ' 个任务');
    if (externalInferRunning && !active) {
      ensureExternalInferWatcher();
    } else if (!active) {
      setImmediate(startNextQueuedJob);
    }
    return job;
  }

  runJob(job);
  return job;
}

function startNextQueuedJob() {
  if (currentJob && RUNNING_STATES.has(currentJob.state)) return;
  if (!jobQueue.length) {
    clearExternalInferWatcher();
    return;
  }
  runningInferProcessesAsync().then(pids => {
    if (currentJob && RUNNING_STATES.has(currentJob.state)) return;
    if (pids.length) {
      ensureExternalInferWatcher();
      return;
    }
    clearExternalInferWatcher();
    jobQueue.forEach((job, i) => { job.queuePosition = i + 1; });
    const next = jobQueue.shift();
    if (!next) return;
    next.queuePosition = 0;
    jobQueue.forEach((job, i) => {
      job.queuePosition = i + 1;
      job.message = '排队中，前面还有 ' + job.queuePosition + ' 个任务';
    });
    runJob(next);
  });
}

function runJob(job) {
  job.state = 'starting';
  job.startedAt = Date.now();
  job.finishedAt = null;
  job.message = '正在启动翻译进程…';
  const snap = readLogHeadSync(job.logPath);
  job.logStartOffset = snap.size;
  job.logCursorOffset = snap.size;
  job.logPrevHead = snap.head;
  job.logResetSeen = snap.size === 0;
  job.logRemainder = '';
  currentJob = job;
  saveActiveJobState(job);
  probeAllDurations(job);

  const batPath = path.join(config.whisperDir, config.batFile);
  const psExe = path.join(process.env.WINDIR || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // Security: pass untrusted directory path strictly via environment variables ($env:WHISPER_BAT_PATH /
  // $env:WHISPER_TARGET_FOLDER) instead of dynamic cmd.exe string concatenation!
  const psCommand = [
    '$bat = """" + ($env:WHISPER_BAT_PATH -replace """", "") + """"',
    '$dir = """" + ($env:WHISPER_TARGET_FOLDER -replace """", "") + """"',
    '$cmdLine = "/d /s /c ""call " + $bat + " " + $dir + " < NUL"""',
    "$p = Start-Process -FilePath 'cmd.exe' -ArgumentList $cmdLine -WindowStyle Hidden -Wait -PassThru",
    'exit $p.ExitCode',
  ].join('; ');

  try {
    job.child = spawn(psExe, [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden',
      '-ExecutionPolicy', 'Bypass', '-Command', psCommand,
    ], {
      cwd: config.whisperDir,
      detached: false,
      stdio: 'ignore',
      windowsHide: false,
      env: Object.assign({}, process.env, {
        PYTHONIOENCODING: 'utf-8',
        PYTHONUTF8: '1',
        WHISPER_BAT_PATH: batPath,
        WHISPER_TARGET_FOLDER: job.folder,
      }),
    });
  } catch (e) {
    job.state = 'error';
    job.error = '无法启动翻译进程: ' + e.message;
    job.message = job.error;
    clearActiveJobState(job.id);
    setImmediate(startNextQueuedJob);
    return;
  }

  job.child.on('error', err => {
    job.error = '翻译进程启动失败: ' + err.message;
    finishJob(job, -1);
  });
  job.child.on('exit', code => {
    if (job.state === 'cancelling' || job.state === 'cancelled') {
      if (job.timer) { clearInterval(job.timer); job.timer = null; }
      job.state = 'cancelled';
      job.finishedAt = job.finishedAt || Date.now();
      job.child = null;
      clearActiveJobState(job.id);
      if (job === currentJob) setImmediate(startNextQueuedJob);
      return;
    }
    finishJob(job, code);
  });
  job.timer = setInterval(() => { updateJob(job); }, 1000);
  updateJob(job);
  return job;
}

async function readIncrementalLogChunk(job) {
  let fh = null;
  try {
    const st = await fsp.stat(job.logPath);
    if (!job.logResetSeen) {
      if (st.size < job.logCursorOffset) {
        job.logCursorOffset = 0;
        job.logRemainder = '';
        job.logForeignRun = false;
        job.logResetSeen = true;
      } else if (st.size > 0) {
        const curHead = await readLogHeadAsync(job.logPath, st.size);
        if (curHead && curHead !== job.logPrevHead) {
          job.logCursorOffset = 0;
          job.logRemainder = '';
          job.logForeignRun = false;
          job.logResetSeen = true;
        } else {
          // Old latest.log hasn't been recreated by the new infer.exe yet
          return '';
        }
      } else {
        return '';
      }
    } else if (st.size < job.logCursorOffset) {
      job.logCursorOffset = 0;
      job.logRemainder = '';
      job.logForeignRun = false;
    }
    const delta = st.size - job.logCursorOffset;
    if (delta <= 0) return '';
    const maxRead = Math.min(delta, 512 * 1024);
    const readFrom = st.size - maxRead;
    fh = await fsp.open(job.logPath, 'r');
    const buf = Buffer.alloc(maxRead);
    const { bytesRead } = await fh.read(buf, 0, maxRead, readFrom);
    job.logCursorOffset = readFrom + bytesRead;
    if (bytesRead <= 0) return '';
    return buf.slice(0, bytesRead).toString('utf8');
  } catch (e) {
    return '';
  } finally {
    if (fh) {
      try { await fh.close(); } catch (_) {}
    }
  }
}

function processLogDelta(job, deltaText) {
  if (!deltaText) return;
  const combined = (job.logRemainder || '') + deltaText;
  const lastNl = combined.lastIndexOf('\n');
  let completeText = combined;
  if (lastNl >= 0) {
    completeText = combined.slice(0, lastNl + 1);
    job.logRemainder = combined.slice(lastNl + 1);
  } else if (combined.length > 16384) {
    job.logRemainder = '';
  } else {
    job.logRemainder = combined;
    return;
  }

  for (const line of completeText.split(/\r?\n/)) {
    if (!line) continue;
    const baseDirsMatch = /'base_dirs':\s*\['([^']+)'\]/.exec(line);
    if (baseDirsMatch && job.folder) {
      const loggedDir = baseDirsMatch[1].replace(/\\\\/g, '\\');
      job.logForeignRun = normalizeTrackPathKey(loggedDir) !== normalizeTrackPathKey(job.folder);
    }
    if (job.logForeignRun) continue;

    const foundMatch = /找到\s*(\d+)\s*个文件待处理/.exec(line);
    if (foundMatch) {
      job.filesTotal = Number(foundMatch[1]) || job.files.length;
    }

    // Support both Faster-Whisper v1.10 ("正在处理（translate，1/8）：...") and legacy ("正在翻译（1/8）：...")
    const transMatch = /正在处理[（(](?:translate|transcribe)[,，]\s*(\d+)\/(\d+)[)）]\s*[:：]\s*(.+)/i.exec(line)
      || /正在翻译[（(](\d+)\/(\d+)[)）]\s*[:：]\s*(.+)/.exec(line);
    if (transMatch) {
      const rawFile = transMatch[3].trim();
      const canonicalFile = matchCanonicalJobFile(job, rawFile);
      if (job.folder && !job.durations.has(canonicalFile) &&
          !normalizeTrackPathKey(canonicalFile).startsWith(normalizeTrackPathKey(job.folder))) {
        continue;
      }
      if (job.currentFile && canonicalFile !== job.currentFile) {
        job.completedFiles.add(job.currentFile);
      }
      job.currentEnd = 0;
      job.currentChunkIndex = 0;
      job.currentChunkTotal = 0;
      job.currentIndex = Number(transMatch[1]);
      job.filesTotal = Number(transMatch[2]) || job.filesTotal;
      job.currentFile = canonicalFile;
      job.currentDuration = job.durations.get(canonicalFile) || 0;
      job.state = 'running';
      job.message = `正在翻译 ${job.currentIndex}/${job.filesTotal}` + (job.partialNote ? ' · ' + job.partialNote : '');
      if (!job.translateStartedAt) job.translateStartedAt = Date.now();
      continue;
    }

    if (/正在加载Whisper模型|正在初始化|增强VAD|自动选择计算类型/.test(line) && job.currentIndex === 0) {
      job.state = 'running';
      job.message = '正在加载 Whisper 模型…';
    }

    const planMatch = /Smart VAD split planned\s+(\d+)\s+chunk/i.exec(line);
    if (planMatch) {
      job.currentChunkTotal = Number(planMatch[1]) || 0;
      job.currentChunkIndex = 0;
    }

    const vadChunk = parseVadChunkLine(line);
    if (vadChunk) {
      job.currentChunkIndex = vadChunk.index;
      if (vadChunk.total > 0) job.currentChunkTotal = vadChunk.total;
      if (vadChunk.start > job.currentEnd) job.currentEnd = vadChunk.start;
      if (job.currentIndex > 0) job.state = 'running';
    }

    const durMatch = /时长[：:]\s*([^\r\n→]+)/.exec(line);
    if (durMatch) {
      const parsedDur = parseCnDuration(durMatch[1]);
      if (parsedDur) {
        job.currentDuration = parsedDur;
        if (job.currentFile && !job.durations.has(job.currentFile)) {
          job.durations.set(job.currentFile, parsedDur);
          refreshDurations(job);
        }
      }
    }

    if (/正在写入[：:]\s*(.+)/.test(line) && job.currentFile) {
      const knownDur = job.currentDuration || job.durations.get(job.currentFile) || 0;
      if (knownDur > 0) job.currentEnd = Math.max(job.currentEnd, knownDur);
      job.completedFiles.add(job.currentFile);
    }

    const segMatch = /\[(?:\d+:)?\d+:\d+(?:\.\d+)?\s*-->\s*(?:\d+:)?\d+:\d+(?:\.\d+)?\]/.exec(line);
    if (segMatch) {
      const end = parseTimestamp(segMatch[0]);
      if (end !== null && end > job.currentEnd) job.currentEnd = end;
    }

    if (/未找到要翻译的文件/.test(line)) job.error = job.error || '没有找到可翻译的音频文件';
    if (/字幕已存在/.test(line)) job.error = job.error || '目录中已存在字幕文件';
    const errMatch = /(?:UnicodeEncodeError|Traceback \(most recent call last\)|\[PYI-\d+:ERROR\][^\r\n]*)/.exec(line);
    if (errMatch) job.error = job.error || errMatch[0];
  }
}

async function updateJob(job) {
  if (!job || job.updating || job.state === 'done' || job.state === 'cancelled' || job.state === 'cancelling') return;
  job.updating = true;
  try {
    const delta = await readIncrementalLogChunk(job);
    processLogDelta(job, delta);

    // Periodic disk-output fallback (every 8s) so progress still advances per newly written track even if latest.log is disrupted
    const nowTick = Date.now();
    if (!job.lastDiskCheckAt || nowTick - job.lastDiskCheckAt >= 8000) {
      job.lastDiskCheckAt = nowTick;
      try {
        const diskFiles = await walkAsync(job.folder);
        const minMtime = (job.startedAt || 0) - 2000;
        const freshSubBases = new Set();
        for (const f of diskFiles) {
          if (!SUB_EXT.has(extOf(f))) continue;
          try {
            const fst = await fsp.stat(f);
            if (fst.size > 0 && (!job.startedAt || fst.mtimeMs >= minMtime)) {
              freshSubBases.add(path.basename(f).toLowerCase().replace(/\.(srt|lrc|vtt|ass|ssa)$/i, ''));
            }
          } catch (_) {}
        }
        if (freshSubBases.size) {
          for (const af of job.files) {
            const aName = path.basename(af).toLowerCase();
            const aBase = aName.replace(/\.[^.]+$/, '');
            if (freshSubBases.has(aName) || freshSubBases.has(aBase)) {
              job.completedFiles.add(af);
            }
          }
          if (job.completedFiles.size > 0 && job.currentIndex === 0) {
            job.state = 'running';
            job.message = `已完成 ${job.completedFiles.size}/${job.filesTotal} 个文件` + (job.partialNote ? ' · ' + job.partialNote : '');
          }
        }
      } catch (e) {}
    }

    const knownDuration = job.currentDuration || (job.currentFile ? job.durations.get(job.currentFile) : 0) || 0;
    let currentFraction = 0;
    if (job.currentFile && job.completedFiles.has(job.currentFile)) {
      currentFraction = 1;
    } else if (knownDuration > 0 && job.currentEnd > 0) {
      currentFraction = Math.min(Math.max(job.currentEnd / knownDuration, 0), 1);
    } else if (job.currentChunkTotal > 0 && job.currentChunkIndex > 0) {
      currentFraction = Math.min(Math.max((job.currentChunkIndex - 1) / job.currentChunkTotal, 0), 0.99);
    }

    let progress = 0;
    if (job.durationsReady && job.totalSeconds > 0) {
      let doneSeconds = 0;
      for (const file of job.completedFiles) doneSeconds += job.durations.get(file) || 0;
      const inFlightSec = (job.currentFile && !job.completedFiles.has(job.currentFile))
        ? currentFraction * knownDuration
        : 0;
      progress = (doneSeconds + inFlightSec) / job.totalSeconds;
    } else if (job.currentIndex > 0 && job.filesTotal > 0) {
      const doneBeforeCurrent = Math.max(job.currentIndex - 1, job.completedFiles.size - (job.currentFile && job.completedFiles.has(job.currentFile) ? 1 : 0));
      progress = (doneBeforeCurrent + currentFraction) / job.filesTotal;
    }
    progress = Math.min(Math.max(progress, 0), 0.99);
    job.progress = Math.max(job.progress || 0, progress);

    const now = Date.now();
    const processed = job.progress * job.totalSeconds;
    if (job.durationsReady && job.totalSeconds > 0 && processed > 1) {
      if (!job.rateStartedAt) {
        job.rateStartedAt = now;
        job.rateStartProcessed = processed;
      }
      const rateElapsed = (now - job.rateStartedAt) / 1000;
      if (rateElapsed >= 8 && processed > job.rateStartProcessed) {
        const rate = (processed - job.rateStartProcessed) / rateElapsed;
        if (rate > 0.01 && (job.progress >= 0.01 || processed >= 15) && job.progress < 0.99) {
          const rawEta = (job.totalSeconds - processed) / rate;
          if (rawEta > 0 && rawEta < 12 * 3600) {
            if (job.etaSeconds == null) {
              job.etaSeconds = rawEta;
            } else {
              const maxDelta = Math.max(8, job.etaSeconds * 0.12);
              const next = job.etaSeconds * 0.8 + rawEta * 0.2;
              job.etaSeconds = Math.min(job.etaSeconds + maxDelta, Math.max(job.etaSeconds - maxDelta, next));
            }
          }
        }
      }
    }

    if (job.error) {
      job.message = job.error;
      if (!job.child && !job.attachedPid) job.state = 'error';
    } else if (job.state === 'starting' && job.currentIndex === 0) {
      job.message = job.message === '正在启动翻译进程…' ? '等待翻译进程输出…' : job.message;
    } else {
      job.state = 'running';
    }
  } finally {
    job.updating = false;
  }
}

async function finishJob(job, code) {
  if (!job || job.state === 'cancelled' || job.state === 'cancelling' || job.finishedAt) return;
  const finishAndNext = () => {
    job.child = null;
    job.attachedPid = 0;
    clearActiveJobState(job.id);
    if (job === currentJob) setImmediate(startNextQueuedJob);
  };
  if (job.timer) { clearInterval(job.timer); job.timer = null; }
  job.finishedAt = Date.now();
  await updateJob(job);
  let all = [];
  try { all = await walkAsync(job.folder); } catch (e) {}
  job.outputs = all
    .filter(f => SUB_EXT.has(extOf(f)))
    .map(f => path.relative(job.folder, f));
  job.exitCode = code;
  const coverage = subtitleCoverage(all, job.files);
  job.coverage = { covered: coverage.covered, total: coverage.total };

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
  if (!job) return { state: 'idle', queueLength: jobQueue.length, queueItems: [] };
  const reportedState = job.state === 'cancelling' ? 'cancelled' : job.state;
  return {
    id: job.id,
    state: reportedState,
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
    queueItems: jobQueue.map(j => ({
      id: j.id,
      workId: j.workId,
      folder: path.basename(j.folder),
      queuePosition: j.queuePosition || 0,
    })),
  };
}

// ============================================================================
// LAN / WAN discovery & authenticated handoff (key stays in URL #fragment)
// ============================================================================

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
  const expanded = groups.map(g => (!g || g.length > 4) ? '' : g.padStart(4, '0'));
  if (expanded.some(g => g.length !== 4)) return '';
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
      ipv4Candidates.push({ addr, hasV6: ifaceHasGlobalV6, endsIn1: addr.endsWith('.1') });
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

  return { lanOrigin, wanIpv6Prefixes: Array.from(prefixes) };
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
    req.on('timeout', () => req.destroy(new Error('timeout')));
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
  return '';
}

const NET_HMAC_KEY = crypto.randomBytes(32);
const handoffTickets = new Map();
const redeemFailTimes = [];
const netState = {
  lanOrigin: '',
  v4Tag: null,
  v6Tags: [],
  lastDigestHex: '',
  refreshing: false,
};

function netHmac(str) {
  return crypto.createHmac('sha256', NET_HMAC_KEY).update(String(str)).digest();
}

function safeEqBuf(a, b) {
  if (!Buffer.isBuffer(a) || !Buffer.isBuffer(b) || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function decodeB64uStrict(str, expectedLen) {
  if (typeof str !== 'string' || !str || !/^[A-Za-z0-9_-]+$/.test(str)) return null;
  const buf = Buffer.from(str, 'base64url');
  if (expectedLen && buf.length !== expectedLen) return null;
  return buf;
}

function getConfiguredWanOrigin() {
  return String(config.wanOrigin || '').trim().replace(/\/+$/, '');
}

function getConfiguredLanHttpsOrigin() {
  const raw = String(config.lanHttpsOrigin || '').trim().replace(/\/+$/, '');
  return /^https:\/\//i.test(raw) ? raw : '';
}

function matchesHomeWanIp(rawIp) {
  const ip = normalizeIp(rawIp);
  if (!ip || isPrivateOrLoopbackIp(ip)) return false;
  if (netState.v4Tag && /^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) {
    if (safeEqBuf(netHmac('v4:' + ip), netState.v4Tag)) return true;
  }
  const p64 = ipv6Prefix64(ip);
  if (p64 && netState.v6Tags.length) {
    const tag = netHmac('v6:' + p64);
    for (const stored of netState.v6Tags) {
      if (safeEqBuf(tag, stored)) return true;
    }
  }
  return false;
}

const handoffMintTimes = [];

function isHandoffMintRateLimited() {
  const cutoff = Date.now() - 60000;
  while (handoffMintTimes.length && handoffMintTimes[0] < cutoff) handoffMintTimes.shift();
  return handoffMintTimes.length >= 30;
}

function recordHandoffMint() {
  handoffMintTimes.push(Date.now());
  if (handoffMintTimes.length > 64) handoffMintTimes.splice(0, handoffMintTimes.length - 64);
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

function pruneHandoffTickets() {
  const now = Date.now();
  for (const [k, v] of handoffTickets.entries()) {
    if (!v || now > v.exp) handoffTickets.delete(k);
  }
  while (handoffTickets.size > 32) {
    handoffTickets.delete(handoffTickets.keys().next().value);
  }
}

function sanitizeHandoffPayload(handoffObj) {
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
  return safeHandoff;
}

// Pre-encrypt handoff using a one-time client fragment key (encKey || macKey derived from 32-byte secret).
// Plain HTTP /api/net-redeem NEVER receives or transmits the key!
function mintHandoffTicket(handoffObj) {
  pruneHandoffTickets();
  const safeHandoff = sanitizeHandoffPayload(handoffObj);
  const ticket = crypto.randomBytes(32).toString('base64url');
  const fragmentKey = crypto.randomBytes(32);
  const encKey = crypto.createHash('sha256').update(Buffer.concat([Buffer.from('enc:'), fragmentKey])).digest();
  const macKey = crypto.createHash('sha256').update(Buffer.concat([Buffer.from('mac:'), fragmentKey])).digest();
  const iv = crypto.randomBytes(16);
  // Force counter=0 in first 4 bytes LE for deterministic RFC 8439 ChaCha20 compatibility
  iv.writeUInt32LE(0, 0);
  const cipher = crypto.createCipheriv('chacha20', encKey, iv);
  const ct = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(safeHandoff), 'utf8')), cipher.final()]);
  const mac = crypto.createHmac('sha256', macKey).update(iv).update(ct).digest();

  handoffTickets.set(ticket, {
    exp: Date.now() + 45000,
    iv: iv.toString('base64url'),
    mac: mac.toString('base64url'),
    ct: ct.toString('base64url'),
  });
  return {
    ticket,
    key: fragmentKey.toString('base64url'),
  };
}

function consumeHandoffTicket(ticket) {
  pruneHandoffTickets();
  const entry = handoffTickets.get(ticket);
  if (!entry) return null;
  handoffTickets.delete(ticket);
  if (Date.now() > entry.exp) return null;
  return entry;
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

function proxyLocalService(req, res, targetPort) {
  const upstream = http.request({
    host: '127.0.0.1',
    port: targetPort,
    path: req.url,
    method: req.method,
    headers: req.headers,
  }, upRes => {
    res.writeHead(upRes.statusCode || 502, upRes.headers);
    upRes.pipe(res);
  });
  upstream.on('error', () => {
    if (!res.headersSent) sendJson(req, res, 502, { error: '下游辅助服务暂不可用' });
    else res.destroy();
  });
  req.pipe(upstream);
}

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch (e) {
    return sendJson(req, res, 400, { error: 'bad request' });
  }

  if (req.method === 'GET' && url.pathname === '/health') {
    return sendJson(req, res, 200, { ok: true, service: 'kikoeru-translate-helper', version: '1.1', pid: process.pid });
  }

  // Unified authentication barrier: every route except /health requires x-kikoeru-proxy-secret
  if (!verifyProxySecret(req, proxySecret)) {
    return sendJson(req, res, 401, { error: '未授权的辅助服务请求', code: 'PROXY_UNAUTHORIZED' });
  }

  try {
    // Delegate decoupled services cleanly without opening duplicate SQLite connections in this process
    if (url.pathname === '/api/books' || url.pathname.startsWith('/api/books/')) {
      return proxyLocalService(req, res, booksPort);
    }
    if (url.pathname === '/api/zh' || url.pathname.startsWith('/api/zh/')) {
      return proxyLocalService(req, res, zhPort);
    }
    if (url.pathname === '/api/telegram' || url.pathname.startsWith('/api/telegram/')) {
      return await telegramBooks.handle(req, res, url);
    }
    if (url.pathname === '/api/asmrone' || url.pathname.startsWith('/api/asmrone/')) {
      return await asmrone.handle(req, res, url);
    }

    if (req.method === 'GET' && url.pathname === '/api/admin/user-storage') {
      verifyRequestContext(req, proxySecret, { requireAdmin: true });
      return sendJson(req, res, 200, userStorage.getStorageReport({ force: false }));
    }
    if (req.method === 'POST' && url.pathname === '/api/admin/user-storage/refresh') {
      verifyRequestContext(req, proxySecret, { requireAdmin: true });
      return sendJson(req, res, 200, userStorage.getStorageReport({ force: true }));
    }

    if (req.method === 'GET' && url.pathname === '/api/net-wan') {
      const cfIp = String(req.headers['cf-connecting-ip'] || '').trim();
      const xReal = String(req.headers['x-real-ip'] || '').trim();
      const xFwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
      const proxyIp = cfIp || xReal || xFwd;
      const trustedCaller = !proxyIp
        ? true
        : (isPrivateOrLoopbackIp(normalizeIp(proxyIp)) || matchesHomeWanIp(proxyIp));
      return sendJson(req, res, 200, {
        ok: true,
        wanOrigin: trustedCaller ? getConfiguredWanOrigin() : '',
        lanHttpsOrigin: trustedCaller ? getConfiguredLanHttpsOrigin() : '',
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/net-handoff') {
      if (isHandoffMintRateLimited()) return sendJson(req, res, 429, { error: 'Too many handoffs' });
      const body = await readJsonBody(req, 128 * 1024).catch(() => ({}));
      recordHandoffMint();
      const minted = mintHandoffTicket(body && body.handoff);
      return sendJson(req, res, 200, {
        ok: true,
        ticket: minted.ticket,
        key: minted.key,
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/net-check') {
      const body = await readJsonBody(req, 128 * 1024).catch(() => ({}));
      if (body && body.mode === 'lan-standby') {
        const wanOrigin = getConfiguredWanOrigin();
        return sendJson(req, res, 200, { ok: true, m: wanOrigin ? 1 : 0, wanOrigin });
      }
      const clientPub = decodeB64uStrict(body && body.pub, 65);
      if (!clientPub || clientPub[0] !== 0x04) return sendJson(req, res, 200, { ok: true, m: 0 });

      // Security: only trust reverse-proxy connection headers, never client-supplied body.probes
      const candidates = [
        req.headers['cf-connecting-ip'],
        req.headers['x-real-ip'],
        String(req.headers['x-forwarded-for'] || '').split(',')[0].trim(),
      ];
      let matched = false;
      for (const c of candidates) {
        if (matchesHomeWanIp(c)) { matched = true; break; }
      }
      const lanOrigin = netState.lanOrigin;
      if (!matched || !lanOrigin) return sendJson(req, res, 200, { ok: true, m: 0 });

      let minted = null;
      if (body && body.mintTicket !== false && !isHandoffMintRateLimited()) {
        recordHandoffMint();
        minted = mintHandoffTicket(body && body.handoff);
      }
      const ecdh = crypto.createECDH('prime256v1');
      ecdh.generateKeys();
      const shared = ecdh.computeSecret(clientPub);
      const salt = crypto.randomBytes(16);
      const iv = crypto.randomBytes(12);
      const aesKey = Buffer.from(crypto.hkdfSync('sha256', shared, salt, Buffer.from('kikoeru-net-e2ee-v1'), 32));
      const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv);
      const lanHttpsOrigin = getConfiguredLanHttpsOrigin();
      const replyObj = minted
        ? { lanOrigin, lanHttpsOrigin, ticket: minted.ticket, key: minted.key, wanOrigin: getConfiguredWanOrigin() }
        : { lanOrigin, lanHttpsOrigin, wanOrigin: getConfiguredWanOrigin() };
      const plaintext = Buffer.from(JSON.stringify(replyObj), 'utf8');
      const ct = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
      return sendJson(req, res, 200, {
        ok: true,
        m: 1,
        spub: ecdh.getPublicKey().toString('base64url'),
        salt: salt.toString('base64url'),
        iv: iv.toString('base64url'),
        ct: ct.toString('base64url'),
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/net-redeem') {
      if (isRedeemRateLimited()) return sendJson(req, res, 429, { error: 'Too many attempts' });
      const body = await readJsonBody(req, 16 * 1024).catch(() => ({}));
      const ticket = String((body && body.ticket) || '');
      if (ticket.length < 40 || ticket.length > 64) {
        recordRedeemFailure();
        return sendJson(req, res, 404, { error: 'Not found' });
      }
      const encryptedEntry = consumeHandoffTicket(ticket);
      if (!encryptedEntry) {
        recordRedeemFailure();
        return sendJson(req, res, 404, { error: 'Not found' });
      }
      return sendJson(req, res, 200, {
        ok: true,
        iv: encryptedEntry.iv,
        mac: encryptedEntry.mac,
        ct: encryptedEntry.ct,
      });
    }

    // Whisper GPU Subtitle Translation routes (authenticated via Kikoeru user identity)
    if (req.method === 'GET' && url.pathname === '/api/translate/status') {
      const ctx = verifyRequestContext(req, proxySecret, { unauthCode: 'TRANSLATE_UNAUTHORIZED' });
      if (!(currentJob && RUNNING_STATES.has(currentJob.state))) {
        await tryAttachOrphanKikoeruJob();
      }
      if (currentJob && (currentJob.owner === ctx.owner || ctx.admin)) {
        return sendJson(req, res, 200, publicJob(currentJob));
      }
      const queued = jobQueue.find(j => j.owner === ctx.owner);
      if (queued) return sendJson(req, res, 200, publicJob(queued));
      return sendJson(req, res, 200, {
        state: 'idle',
        queueLength: jobQueue.length,
        queueItems: [],
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/translate') {
      const ctx = verifyRequestContext(req, proxySecret, { unauthCode: 'TRANSLATE_UNAUTHORIZED' });
      const body = await readJsonBody(req, 64 * 1024);
      const folderInfo = resolveWorkFolder(body.workId, body.folders || []);
      const job = await startJob(body.workId, folderInfo, ctx.owner);
      return sendJson(req, res, 202, publicJob(job));
    }

    if (req.method === 'POST' && url.pathname === '/api/translate/cancel') {
      const ctx = verifyRequestContext(req, proxySecret, { unauthCode: 'TRANSLATE_UNAUTHORIZED' });
      const queuedIndex = jobQueue.findIndex(j => j.owner === ctx.owner);
      if ((!currentJob || (currentJob.owner !== ctx.owner && !ctx.admin) || !RUNNING_STATES.has(currentJob.state)) && queuedIndex !== -1) {
        const cancelled = jobQueue.splice(queuedIndex, 1)[0];
        jobQueue.forEach((job, i) => {
          job.queuePosition = i + 1;
          job.message = '排队中，前面还有 ' + job.queuePosition + ' 个任务';
        });
        cancelled.state = 'cancelled';
        cancelled.finishedAt = Date.now();
        cancelled.queuePosition = 0;
        cancelled.message = '已取消排队';
        return sendJson(req, res, 200, publicJob(cancelled));
      }
      if (!currentJob || !RUNNING_STATES.has(currentJob.state)) {
        return sendJson(req, res, 200, publicJob(currentJob && (currentJob.owner === ctx.owner || ctx.admin) ? currentJob : null));
      }
      if (currentJob.owner !== ctx.owner && !ctx.admin) {
        return sendJson(req, res, 200, { state: 'idle', queueLength: jobQueue.length, queueItems: [] });
      }
      const jobToCancel = currentJob;
      if (jobToCancel.timer) { clearInterval(jobToCancel.timer); jobToCancel.timer = null; }
      jobToCancel.state = 'cancelling';
      jobToCancel.finishedAt = Date.now();
      jobToCancel.message = '已取消翻译';
      clearActiveJobState(jobToCancel.id);

      // Only terminate the active job's own process tree, and wait for child 'exit'
      // (with a 6s safety fallback) before starting the next queued GPU job!
      const killPid = (jobToCancel.child && jobToCancel.child.pid) || jobToCancel.attachedPid || 0;
      if (killPid) {
        try {
          spawn('taskkill', ['/pid', String(killPid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        } catch (e) {}
        setTimeout(() => {
          if (jobToCancel.state === 'cancelling') {
            jobToCancel.state = 'cancelled';
            jobToCancel.child = null;
            jobToCancel.attachedPid = 0;
            if (currentJob === jobToCancel) startNextQueuedJob();
          }
        }, 6000).unref();
      } else {
        jobToCancel.state = 'cancelled';
        setImmediate(startNextQueuedJob);
      }
      return sendJson(req, res, 200, publicJob(jobToCancel));
    }

    return sendJson(req, res, 404, { error: 'Not found' });
  } catch (err) {
    const status = err.status || 500;
    const payload = { error: err.message || '服务器错误', code: err.code || 'INTERNAL_ERROR' };
    if (err.extra) Object.assign(payload, err.extra);
    return sendJson(req, res, status, payload);
  }
});

if (require.main === module) {
  server.listen(config.port, bindHost, () => {
    console.log(`[translate-helper] listening on http://${bindHost}:${config.port}`);
    tryAttachOrphanKikoeruJob({ force: true }).catch(() => {});
    refreshNetInfo();
    const netTimer = setInterval(refreshNetInfo, 120000);
    if (typeof netTimer.unref === 'function') netTimer.unref();
    const warmTimer = setTimeout(() => userStorage.warmStorageCache(), 1500);
    if (typeof warmTimer.unref === 'function') warmTimer.unref();
  });
}

module.exports = {
  updateJob,
  finishJob,
  publicJob,
  processLogDelta,
  parseCnDuration,
  parseTimestamp,
  parseVadChunkLine,
  subtitleCoverage,
  server,
};
