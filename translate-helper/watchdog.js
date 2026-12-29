'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const nodeExe = process.execPath;
const helperDir = __dirname;
const logDir = path.join(helperDir, 'logs');
const MAX_LOG_BYTES = 5 * 1024 * 1024;

try { fs.mkdirSync(logDir, { recursive: true }); } catch (e) {}

const services = [
  { name: 'translate/Telegram helper', expectedService: 'kikoeru-translate-helper', script: 'server.js', logFile: 'server.log', health: 28900, child: null, failures: 0, nextStartAt: 0 },
  { name: 'books helper', expectedService: 'kikoeru-books-helper', script: 'books-service.js', logFile: 'books-service.log', health: 28902, child: null, failures: 0, nextStartAt: 0 },
  { name: 'zh translation helper', expectedService: 'kikoeru-zh-helper', script: 'zh-service.js', logFile: 'zh-service.log', health: 28904, child: null, failures: 0, nextStartAt: 0 },
];

let checking = false;
let shuttingDown = false;

function rotateAndOpenLogFd(fileName) {
  const full = path.join(logDir, fileName);
  try {
    if (fs.existsSync(full) && fs.statSync(full).size > MAX_LOG_BYTES) {
      const bak = full + '.1';
      try { fs.rmSync(bak, { force: true }); } catch (_) {}
      fs.renameSync(full, bak);
    }
    return fs.openSync(full, 'a');
  } catch (e) {
    return 'ignore';
  }
}

function checkHealth(port, expectedService) {
  return new Promise(resolve => {
    const req = http.get('http://127.0.0.1:' + port + '/health', { timeout: 5000 }, res => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { if (raw.length < 4096) raw += chunk; });
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve(false);
        if (!expectedService) return resolve(true);
        try {
          const parsed = JSON.parse(raw);
          resolve(!!(parsed && parsed.ok && (!parsed.service || parsed.service === expectedService)));
        } catch (e) {
          resolve(false);
        }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

async function ensureServer() {
  if (checking || shuttingDown) return;
  checking = true;
  try {
    const now = Date.now();
    for (const service of services) {
      const healthy = await checkHealth(service.health, service.expectedService);
      if (healthy) {
        service.failures = 0;
        continue;
      }
      if (service.child && !service.child.killed) continue;
      if (now < service.nextStartAt) continue;

      const logFd = rotateAndOpenLogFd(service.logFile);
      const stdio = typeof logFd === 'number' ? ['ignore', logFd, logFd] : 'ignore';
      const startedAt = Date.now();
      const child = spawn(nodeExe, [path.join(helperDir, service.script)], {
        cwd: helperDir,
        stdio,
        windowsHide: true,
      });
      if (typeof logFd === 'number') {
        try { fs.closeSync(logFd); } catch (_) {}
      }
      service.child = child;
      child.on('exit', function() {
        if (service.child === child) service.child = null;
        if (shuttingDown) return;
        if (Date.now() - startedAt < 10000) {
          service.failures = Math.min(6, service.failures + 1);
          service.nextStartAt = Date.now() + Math.min(60000, 2000 * Math.pow(2, service.failures - 1));
        } else {
          service.failures = 0;
        }
      });
      child.on('error', function() {
        if (service.child === child) service.child = null;
      });
    }
  } finally {
    checking = false;
  }
}

function shutdownChildren() {
  shuttingDown = true;
  for (const service of services) {
    if (service.child && !service.child.killed) {
      try { service.child.kill(); } catch (e) {}
    }
  }
}

process.on('SIGINT', () => { shutdownChildren(); process.exit(0); });
process.on('SIGTERM', () => { shutdownChildren(); process.exit(0); });
process.on('exit', shutdownChildren);

ensureServer();
setInterval(ensureServer, 30000);
