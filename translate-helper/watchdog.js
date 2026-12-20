'use strict';

const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const nodeExe = process.execPath;
const helperDir = __dirname;
const services = [
  { name: 'translate/Telegram helper', script: 'server.js', health: 28900, child: null },
  { name: 'books helper', script: 'books-service.js', health: 28902, child: null },
  { name: 'zh translation helper', script: 'zh-service.js', health: 28904, child: null },
];
let checking = false;

function checkHealth(port) {
  return new Promise(resolve => {
    const req = http.get('http://127.0.0.1:' + port + '/health', { timeout: 2500 }, res => {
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
    for (const service of services) {
      const healthy = await checkHealth(service.health);
      if (healthy) continue;
      if (service.child && !service.child.killed) continue;
      service.child = spawn(nodeExe, [path.join(helperDir, service.script)], {
        cwd: helperDir,
        stdio: 'ignore',
        windowsHide: true,
      });
      service.child.on('exit', function() { service.child = null; });
      service.child.on('error', function() { service.child = null; });
    }
  } finally {
    checking = false;
  }
}

ensureServer();
setInterval(ensureServer, 30000);
