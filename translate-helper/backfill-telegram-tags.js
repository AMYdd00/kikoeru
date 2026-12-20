'use strict';

// One-off/manual reindex of tags from Telegram Saved Messages. It does not
// download any books and can run beside the normal helper process.
// Usage: node backfill-telegram-tags.js

const fs = require('fs');
const path = require('path');
const base = __dirname;
const appConfig = JSON.parse(fs.readFileSync(path.join(base, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
const loginConfig = JSON.parse(fs.readFileSync(path.join(base, 'telegram-config.json'), 'utf8').replace(/^\uFEFF/, ''));
const session = fs.readFileSync(path.join(base, 'telegram-session.txt'), 'utf8').trim();
const { TelegramClient } = require(path.join(base, 'node_modules/teleproto'));
const { StringSession } = require(path.join(base, 'node_modules/teleproto/sessions'));
const tagsModule = require('./telegram-tags');

function proxyConfig() {
  try {
    const u = new URL(appConfig.nhentaiProxy);
    return { socksType: 5, ip: u.hostname, port: Number(u.port), timeout: 10 };
  } catch (e) { return undefined; }
}
function extractLinks(message) {
  const found = [];
  const seen = new Set();
  function push(raw) {
    const link = String(raw || '').trim().replace(/[),.;!?，。；、）】]+$/u, '');
    if (!/^https?:\/\/(?:www\.)?telegra\.ph\//i.test(link) || seen.has(link)) return;
    seen.add(link);
    found.push(link);
  }
  const text = String((message && message.message) || '');
  (text.match(/https?:\/\/(?:www\.)?telegra\.ph\/[^\s<>"']+/gi) || []).forEach(push);
  for (const entity of ((message && message.entities) || [])) {
    if (entity && typeof entity.url === 'string') push(entity.url);
  }
  return found;
}

(async function() {
  const client = new TelegramClient(new StringSession(session), Number(loginConfig.apiId), loginConfig.apiHash, {
    connectionRetries: 5,
    proxy: proxyConfig(),
  });
  await client.connect();
  let offsetId = 0;
  let read = 0;
  let links = 0;
  let taggedLinks = 0;
  while (read < 5000) {
    const params = { limit: 100 };
    if (offsetId) params.offsetId = offsetId;
    const messages = await client.getMessages('me', params);
    if (!messages || !messages.length) break;
    for (const message of messages) {
      const messageLinks = extractLinks(message);
      if (!messageLinks.length) continue;
      const tags = tagsModule.parseTagsFromText(String(message.message || ''));
      for (const link of messageLinks) {
        tagsModule.ensureIndexed(link, tags);
        links++;
        if (tags.length) taggedLinks++;
      }
    }
    read += messages.length;
    if (messages.length < 100) break;
    offsetId = messages[messages.length - 1].id;
    if (!offsetId) break;
    if (read % 500 === 0) console.log('read', read, 'links', links, 'tagged', taggedLinks);
  }
  await client.disconnect();
  console.log(JSON.stringify({ read: read, links: links, taggedLinks: taggedLinks }));
})().catch(function(err) {
  console.error(err && err.stack || err);
  process.exit(1);
});
