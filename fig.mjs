#!/usr/bin/env node
// Клієнт до містка Figma. Шле операцію в плагін і друкує відповідь.
//
//   node fig.mjs ping
//   node fig.mjs ops                  # перелік операцій із сигнатурами
//   node fig.mjs '{"op":"find","type":"TEXT","textContains":"SALE"}'
//   node fig.mjs '{"op":"setText","id":"123:45","text":"USE CODE"}'
//   node fig.mjs '{"op":"replaceAndVerify","dict":"example","lang":"HU"}'
//   node fig.mjs '{"op":"export","scale":1,"zip":true}'
//   node fig.mjs '{"op":"call","path":"figma.currentPage.name"}'
//
// Великі відповіді місток кладе у файл і повертає шлях — у консоль вони не летять.

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHmac, randomBytes } from 'node:crypto';

const HERE = dirname(fileURLToPath(import.meta.url));
const PORT = process.env.FIGMA_BRIDGE_PORT || 8787;
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN_FILE = join(HERE, 'out', '.bridge-token');

function token() {
  if (process.env.FIGMA_BRIDGE_TOKEN) return process.env.FIGMA_BRIDGE_TOKEN;
  try { return readFileSync(TOKEN_FILE, 'utf8').trim(); }
  catch { return ''; }
}

const raw = process.argv.slice(2).join(' ').trim();
if (!raw) {
  console.error('Вкажи операцію: назву (ping, ops, pages) або JSON.\n' +
                'Перелік з параметрами: node fig.mjs ops');
  process.exit(2);
}

let op;
if (raw.startsWith('{')) {
  try { op = JSON.parse(raw); }
  catch (e) { console.error('Некоректний JSON: ' + e.message); process.exit(2); }
} else {
  op = { op: raw };
}

// Словник підставляється з файлу, а не зашитий у плагін: {"dict":"example","lang":"HU"}
// підтягне dicts/example.json і візьме з нього потрібну мову.
if (typeof op.dict === 'string') {
  const path = join(process.env.FIGMA_BRIDGE_DICTS || join(HERE, 'dicts'), op.dict + '.json');
  let cfg;
  try { cfg = JSON.parse(readFileSync(path, 'utf8')); }
  catch (e) { console.error('Не читається словник ' + path + ': ' + e.message); process.exit(2); }

  const langs = cfg.languages || {};
  if (!op.lang) {
    console.error('Вкажи мову. У словнику є: ' + Object.keys(langs).join(', '));
    process.exit(2);
  }
  if (!langs[op.lang]) {
    console.error('У словнику немає мови ' + op.lang + '. Є: ' + Object.keys(langs).join(', '));
    process.exit(2);
  }
  op.dict = langs[op.lang];
  // `lang` це параметр КЛІЄНТА: він лише вибирає гілку словника. Плагін про
  // нього не знає і відхиляє весь виклик як невідомий параметр, тому прибираємо.
  delete op.lang;
  if (op.exclude === undefined && cfg.exclude) op.exclude = cfg.exclude;
}

// Те саме взаємне рукостискання, що й у вікні плагіна та MCP-обгортці: ключ
// їде лише тому, хто довів, що вже його знає. Інакше ключ і тіло команди
// отримав би будь-який процес, що зайняв порт раніше за місток.
async function proveBridge(key) {
  const nonce = randomBytes(16).toString('hex') + '-' + Date.now();
  const claim = createHmac('sha256', key).update(nonce).digest('hex');
  const res = await fetch(BASE + '/health?nonce=' + encodeURIComponent(nonce) +
                          '&claim=' + encodeURIComponent(claim));
  const body = await res.json();
  const want = createHmac('sha256', key).update(nonce + '|' + PORT + '|назустріч').digest('hex');
  return !!body && body.service === 'figma-bridge' && body.proof === want;
}

async function main() {
  const key = token();
  if (!key) {
    console.error('Немає ключа містка: запусти bridge.mjs, він створить ' + TOKEN_FILE);
    process.exit(1);
  }
  let proven;
  try { proven = await proveBridge(key); }
  catch {
    console.error('Місток не запущено. Виконай: node bridge.mjs');
    process.exit(1);
  }
  if (!proven) {
    console.error('На порту ' + PORT + ' відповідає не наш місток: він не довів, що знає ключ. ' +
                  'Ключ і команду туди не надсилаю. Якщо це твій місток, ключ у ' + TOKEN_FILE +
                  ' застарів: перезапусти bridge.mjs.');
    process.exit(1);
  }

  let health;
  try {
    // Ключ обовʼязковий: без нього місток віддає лише «я живий» і НЕ віддає
    // pluginConnected, через що перевірка нижче показувала «плагін не на
    // звʼязку» при реально підключеному плагіні.
    health = await (await fetch(BASE + '/health',
      { headers: { 'x-bridge-token': key } })).json();
  } catch {
    console.error('Місток не запущено. Виконай: node bridge.mjs');
    process.exit(1);
  }
  if (!health.pluginConnected) {
    console.error('Місток працює, але плагін не на звʼязку. Відкрий плагін у Figma і натисни «Підключитись».');
    process.exit(1);
  }

  const res = await fetch(BASE + '/exec', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-bridge-token': token() },
    body: JSON.stringify(op)
  });
  const out = await res.json();

  if (res.status === 401) {
    console.error('місток не прийняв ключ. Перезапусти bridge.mjs — він перезапише ' + TOKEN_FILE);
    process.exit(1);
  }

  if (out.big) {
    console.log('результат у файлі: ' + out.path + '  (' + out.bytes + ' байт)');
    console.log('підсумок: ' + JSON.stringify(out.summary));
  } else if (out.ok) {
    console.log(JSON.stringify(out.data, null, 2));
  } else {
    console.error('помилка: ' + out.error);
    process.exit(1);
  }
}

main();
