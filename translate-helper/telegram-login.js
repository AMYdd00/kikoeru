'use strict';

// One-time local Telegram login for Kikoeru's Telegram bookshelf.
// Credentials stay in this folder and are never sent anywhere except Telegram.

const fs = require('fs');
const path = require('path');
const readline = require('readline/promises');
const { stdin, stdout } = require('process');
const { TelegramClient } = require('teleproto');
const { StringSession } = require('teleproto/sessions');

const BASE = __dirname;
const configPath = path.join(BASE, 'telegram-config.json');
const sessionPath = path.join(BASE, 'telegram-session.txt');
const helperConfig = JSON.parse(fs.readFileSync(path.join(BASE, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));

function proxyOptions() {
  const raw = String(helperConfig.nhentaiProxy || '').trim();
  if (!raw) return undefined;
  try {
    const u = new URL(raw);
    if (!u.hostname || !u.port) return undefined;
    return { socksType: 5, ip: u.hostname, port: Number(u.port), timeout: 10 };
  } catch (e) {
    return undefined;
  }
}

async function main() {
  const rl = readline.createInterface({ input: stdin, output: stdout });
  const ask = async (label) => (await rl.question(label)).trim();
  try {
    let cfg = {};
    if (fs.existsSync(configPath)) {
      cfg = JSON.parse(fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''));
    }
    if (!cfg.apiId) cfg.apiId = Number(await ask('Telegram API ID: '));
    if (!cfg.apiHash) cfg.apiHash = await ask('Telegram API Hash: ');
    if (!cfg.apiId || !cfg.apiHash || !Number.isFinite(cfg.apiId)) {
      throw new Error('API ID / API Hash 无效');
    }
    fs.writeFileSync(configPath, JSON.stringify({ apiId: cfg.apiId, apiHash: cfg.apiHash }, null, 2), 'utf8');
    console.log('正在连接 Telegram...');
    const client = new TelegramClient(new StringSession(''), cfg.apiId, cfg.apiHash, {
      connectionRetries: 5,
      proxy: proxyOptions(),
    });
    await client.start({
      phoneNumber: async () => ask('手机号（含国际区号，例如 +86...）: '),
      password: async () => ask('两步验证密码（没有就留空）: '),
      phoneCode: async () => ask('Telegram 登录验证码: '),
      onError: async (err) => { console.error('Telegram 登录错误:', err.message || err); return true; },
    });
    const session = client.session.save();
    fs.writeFileSync(sessionPath, String(session || ''), 'utf8');
    await client.disconnect();
    console.log('登录成功，session 已保存。');
    console.log('现在可以关闭此窗口；不需要把 session 或 API Hash 发到聊天里。');
  } finally {
    rl.close();
  }
}

main().catch((err) => {
  console.error('登录失败:', err.message || err);
  process.exitCode = 1;
});
