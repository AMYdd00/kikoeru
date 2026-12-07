'use strict';

const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const helperDir = __dirname;
const serverJs = path.join(helperDir, 'server.js');
const nodeExe = process.execPath;
const healthUrl = 'http://127.0.0.1:28900/health';
let child = null;
let checking = false;

function checkHealth() {
  return new Promise(resolve => {
    const req = http.get(healthUrl, { timeout: 2500 }, res => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

async function ensureServer() {
  if (checking) return;
  checking = true;
  try {
    const healthy = await checkHealth();
    if (healthy) return;
    if (child && !child.killed) return;
    child = spawn(nodeExe, [serverJs], {
      cwd: helperDir,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.on('exit', () => { child = null; });
    child.on('error', () => { child = null; });
  } finally {
    checking = false;
  }
}

ensureServer();
setInterval(ensureServer, 30000);
