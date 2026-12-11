// Перевірка MCP-обгортки: піднімаємо місток, підсовуємо заглушку замість
// плагіна і говоримо з обгорткою по протоколу так само, як це робить клієнт.

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const DIR = join(HERE, '..');
// Порт беремо вільний, а не сталий: процес із попереднього прогону міг
// лишитись на ньому живим, і тест говорив би зі старим містком, мовчки
// перевіряючи не той код.
async function freePort() {
  const net = await import('node:net');
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}
const PORT = await freePort();
// Своя тека і свій ключ: інакше набір переписує бойовий out/.bridge-token,
// пише в спільний лог і проганяє прибирання по справжніх експортах.
const { mkdtempSync, rmSync: rmDir } = await import('node:fs');
const { tmpdir } = await import('node:os');
const TEST_OUT = mkdtempSync(join(tmpdir(), 'figma-bridge-test-'));
process.on('exit', () => { try { rmDir(TEST_OUT, { recursive: true, force: true }); } catch {} });
const BASE = `http://127.0.0.1:${PORT}`;

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) pass++;
  else { fail++; failures.push(name + (detail ? '  → ' + detail : '')); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

// --- місток ---
const bridge = spawn(process.execPath, [join(DIR, 'bridge.mjs')], {
  env: { ...process.env, FIGMA_BRIDGE_PORT: String(PORT), FIGMA_BRIDGE_OUT: TEST_OUT }, stdio: 'pipe'
});
function stopAll() {
  try { bridge.kill('SIGKILL'); } catch {}
  try { mcp.kill('SIGKILL'); } catch {}
}
process.on('exit', stopAll);

let up = false;
for (let i = 0; i < 40; i++) {
  try { await fetch(BASE + '/health'); up = true; break; } catch { await sleep(100); }
}
check('місток піднявся', up);
if (!up) { stopAll(); process.exit(1); }

const TOKEN = readFileSync(join(TEST_OUT, '.bridge-token'), 'utf8').trim();

// --- заглушка плагіна ---
let stubOn = true;
const handled = [];
(async function stub() {
  while (stubOn) {
    let job;
    try { job = await (await fetch(BASE + '/poll', { headers: { 'x-bridge-token': TOKEN } })).json(); }
    catch { await sleep(50); continue; }
    if (!job || !job.requestId) continue;
    handled.push(job);

    let payload;
    if (job.op === 'ping') payload = { ok: true, data: { pong: true, file: 'Тестовий файл', page: 'тестова' } };
    else if (job.op === 'replaceText') {
      // Головне тут: обгортка мусила підставити ВМІСТ словника замість назви.
      payload = { ok: true, data: { gotDictKeys: Object.keys(job.dict || {}).length, lang: job.lang, exclude: job.exclude } };
    }
    else if (job.op === 'boom') payload = { ok: false, error: 'щось пішло не так' };
    else if (job.op === 'call') payload = { ok: true, data: { value: 'brand HU' } };
    else if (job.op === 'batch') payload = { ok: true, data: { done: (job.ops || []).length, failed: [] } };
    else if (job.op === 'find') payload = { ok: true, data: { total: 0, nodes: [] } };
    else if (job.op === 'setProps') payload = { ok: true, data: { id: job.id, applied: job.props } };
    else if (job.op === 'setImage') payload = { ok: true, data: { id: job.id, hash: 'h1' } };
    else if (job.op === 'get') payload = { ok: false, error: 'не пощастило: немає вузла ' + job.id };
    else if (job.op === 'snapshot') {
      // Найменший коректний PNG: 1×1 прозорий.
      const png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        'base64');
      const up = await fetch(BASE + '/file?name=знімок.png',
        { method: 'POST', headers: { 'x-bridge-token': TOKEN }, body: new Blob([png]) });
      const info = await up.json();
      payload = { ok: true, data: { node: 'col-left', saved: [{ name: 'знімок.png', path: info.path, bytes: info.bytes }] } };
    }
    else payload = { ok: false, error: 'невідома операція ' + job.op };

    await fetch(BASE + '/result', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-bridge-token': TOKEN },
      body: JSON.stringify({ requestId: job.requestId, ...payload })
    });
  }
})();

// --- MCP-сервер ---
const mcp = spawn(process.execPath, [join(DIR, 'mcp-server.mjs')], {
  env: { ...process.env, FIGMA_BRIDGE_PORT: String(PORT), FIGMA_BRIDGE_OUT: TEST_OUT }, stdio: ['pipe', 'pipe', 'pipe']
});

let buffer = '';
const waiters = new Map();
mcp.stdout.on('data', d => {
  buffer += d.toString();
  let idx;
  while ((idx = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    const w = waiters.get(msg.id);
    if (w) { waiters.delete(msg.id); w(msg); }
  }
});

let nextId = 1;
function rpc(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    waiters.set(id, resolve);
    setTimeout(() => { if (waiters.has(id)) { waiters.delete(id); reject(new Error('нема відповіді на ' + method)); } }, 15000);
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

await sleep(400);

// --- рукостискання ---
const init = await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {} });
check('initialize відповідає', !!init.result, JSON.stringify(init).slice(0, 200));
check('віддає версію протоколу', init.result && typeof init.result.protocolVersion === 'string');
check('називає себе', init.result && init.result.serverInfo && init.result.serverInfo.name === 'figma-bridge');
check('оголошує інструменти', init.result && init.result.capabilities && !!init.result.capabilities.tools);

// --- перелік інструментів ---
const list = await rpc('tools/list', {});
const tools = (list.result && list.result.tools) || [];
check('є хоч один інструмент', tools.length >= 2, JSON.stringify(tools.map(t => t.name)));
const byName = Object.fromEntries(tools.map(t => [t.name, t]));
for (const n of ['figma_read', 'figma_write', 'figma_localize', 'figma_export',
                 'figma_batch', 'figma_call', 'figma_see', 'figma_status', 'figma_result']) {
  check('є інструмент ' + n, !!byName[n], JSON.stringify(Object.keys(byName)));
}
{
  // Дозволи в клієнті видаються на ІМʼЯ інструмента. Спільний туль на читання
  // і на видалення означав би або підтвердження на кожен find, або мовчазний
  // дозвіл псувати документ.
  check('читання позначене як безпечне',
        byName.figma_read.annotations.readOnlyHint === true &&
        byName.figma_read.annotations.destructiveHint === false,
        JSON.stringify(byName.figma_read.annotations));
  check('запис позначений як руйнівний',
        byName.figma_write.annotations.readOnlyHint === false &&
        byName.figma_write.annotations.destructiveHint === true,
        JSON.stringify(byName.figma_write.annotations));
  check('читання не приймає операцій запису',
        !byName.figma_read.inputSchema.properties.op.enum.includes('remove'));
  check('запис не приймає операцій читання',
        !byName.figma_write.inputSchema.properties.op.enum.includes('find'));
  check('операції перелічені схемою, а не лише прозою',
        byName.figma_read.inputSchema.properties.op.enum.length > 10,
        String(byName.figma_read.inputSchema.properties.op.enum.length));
  check('опис підказує, як економити відповідь', /fields/.test(byName.figma_read.description));
  check('схема вимагає назву операції',
        byName.figma_read.inputSchema.required.includes('op'));
}

// --- виклик простої операції ---
{
  const r = await rpc('tools/call', { name: 'figma_read', arguments: { op: 'ping' } });
  const text = r.result && r.result.content && r.result.content[0] && r.result.content[0].text;
  check('ping через MCP повертає дані', /pong/.test(text || ''), String(text).slice(0, 200));
}

// --- словник за назвою підставляється вмістом ---
{
  const r = await rpc('tools/call', {
    name: 'figma_localize',
    arguments: { op: 'replaceText', params: { dict: 'example', lang: 'HU' } }
  });
  const text = (r.result && r.result.content[0].text) || '';
  let data = {};
  try { data = JSON.parse(text); } catch {}
  check('назву словника замінено на вміст', data.gotDictKeys >= 8, text.slice(0, 200));
  // lang існує лише для вибору мови зі словника: плагін такого параметра не
  // знає і чесно відмовляв, тобто головний шлях локалізації був мертвий.
  check('мова спожита обгорткою, а не переслана плагіну', data.lang === undefined, text.slice(0, 120));
  check('виключення підтягнулись зі словника',
        Array.isArray(data.exclude) && data.exclude.includes('design'), JSON.stringify(data.exclude));
}

// --- невідома мова пояснюється зрозуміло, а не падає ---
{
  const r = await rpc('tools/call', {
    name: 'figma_localize', arguments: { op: 'replaceText', params: { dict: 'example', lang: 'ZZ' } }
  });
  const text = (r.result && r.result.content[0].text) || '';
  check('невідома мова дає зрозумілу помилку', /немає мови ZZ/.test(text), text.slice(0, 200));
  check('помилка позначена як помилка', r.result && r.result.isError === true);
}

// --- помилка з документа доходить текстом, не рве протокол ---
{
  // boom немає в жодному переліку — обгортка мусить сказати це сама, не ходячи в плагін.
  const bad = await rpc('tools/call', { name: 'figma_read', arguments: { op: 'boom' } });
  check('чужа операція відсікається на місці',
        /не з цього інструмента/.test(bad.result.content[0].text), bad.result.content[0].text.slice(0, 150));

  const r = await rpc('tools/call', { name: 'figma_call', arguments: { path: 'figma.currentPage.name' } });
  const text = (r.result && r.result.content[0].text) || '';
  check('універсальний виклик доходить до плагіна', /brand HU/.test(text), text.slice(0, 200));

  const b = await rpc('tools/call', { name: 'figma_batch', arguments: { ops: [{ op: 'ping' }, { op: 'ping' }], quiet: true } });
  check('batch має власний інструмент', /"done":2/.test(b.result.content[0].text), b.result.content[0].text.slice(0, 150));
}

// --- поділ інструментів за ризиком не має обходитись полем params ---
{
  const r = await rpc('tools/call', {
    name: 'figma_read',
    arguments: { op: 'ping', params: { op: 'remove', id: '1:23' } }
  });
  const text = (r.result && r.result.content[0].text) || '';
  check('підміну op у params відхиляють', /не можна підміняти op/.test(text), text.slice(0, 160));
  // Дозволи в клієнті видаються на ІМʼЯ інструмента, тож без цієї перевірки
  // figma_read міг би видалити вузол, а поділ був би декорацією.
  check('шкідлива операція до плагіна не доїхала',
        !handled.some(j => j.op === 'remove'), JSON.stringify(handled.map(j => j.op)));
}

// --- словник за назвою мусить доїжджати робочим ---
{
  const r = await rpc('tools/call', {
    name: 'figma_localize',
    arguments: { op: 'replaceText', params: { dict: 'example', lang: 'HU' } }
  });
  const job = handled.filter(j => j.op === 'replaceText').pop();
  check('lang не їде далі: плагін такого параметра не знає',
        job && job.lang === undefined, JSON.stringify(job && Object.keys(job)));
  check('а сам словник підставлений', job && Object.keys(job.dict || {}).length >= 8);
}

// --- назва словника не має виводити за межі теки ---
{
  const r = await rpc('tools/call', {
    name: 'figma_localize',
    arguments: { op: 'replaceText', params: { dict: '../../../../etc/passwd', lang: 'HU' } }
  });
  const text = (r.result && r.result.content[0].text) || '';
  check('шлях за межі теки словників відхиляють',
        /поза текою словників|ENOENT/.test(text), text.slice(0, 160));
}

// --- запобіжник від «правка лягла не туди» проставляється сам ---
{
  // Команда може пролежати в черзі до трьох хвилин, а дизайнер тим часом
  // перемкне сторінку. Раніше expectFile/expectPage лише згадувались в описі.
  handled.length = 0;
  await rpc('tools/call', { name: 'figma_write',
                            arguments: { op: 'setProps', params: { id: '1:1', props: { name: 'x' } } } });
  const job = handled.filter(j => j.op === 'setProps').pop();
  check('до правки додано очікуваний файл', job && job.expectFile === 'Тестовий файл',
        JSON.stringify(job && { f: job.expectFile, p: job.expectPage }));
  check('і очікувану сторінку', job && job.expectPage === 'тестова', job && job.expectPage);

  handled.length = 0;
  await rpc('tools/call', { name: 'figma_read', arguments: { op: 'find', params: { type: 'TEXT' } } });
  const readJob = handled.filter(j => j.op === 'find').pop();
  check('читанню запобіжник не нав\'язують',
        readJob && readJob.expectPage === undefined, JSON.stringify(readJob));
}

// --- картинка з файлу, а не через діалог ---
{
  // Мегабайтний PNG у base64 це приблизно півмільйона токенів контексту.
  const { writeFileSync: wf, mkdtempSync: mt } = await import('node:fs');
  const dir = mt(join(tmpdir(), 'figma-img-'));
  const png = join(dir, 'проба.png');
  wf(png, Buffer.from('iVBORw0KGgoAAAANSUhEUg', 'base64'));

  handled.length = 0;
  await rpc('tools/call', { name: 'figma_write',
                            arguments: { op: 'setImage', params: { id: '1:1', path: png } } });
  const job = handled.filter(j => j.op === 'setImage').pop();
  check('шлях прочитано на боці містка', job && typeof job.base64 === 'string' && job.base64.length > 10,
        JSON.stringify(job && Object.keys(job)));
  check('сам шлях далі не їде', job && job.path === undefined, String(job && job.path));

  const bad = await rpc('tools/call', { name: 'figma_write',
                                        arguments: { op: 'setImage', params: { id: '1:1', path: join(dir, 'немає.png') } } });
  check('відсутній файл названо прямо', /Немає файлу/.test(bad.result.content[0].text),
        bad.result.content[0].text.slice(0, 120));

  // Шлях називає агент: з диска мусить їхати лише справжня картинка.
  const secret = join(dir, 'ключ.txt');
  wf(secret, 'PRIVATE KEY');
  const fake = join(dir, 'ключ.png');
  wf(fake, 'PRIVATE KEY');
  const { symlinkSync: sl } = await import('node:fs');
  const link = join(dir, 'посилання.png');
  sl(secret, link);
  for (const [label, path] of [['текст під іменем .png', fake], ['симлінк .png на текст', link],
                               ['файл без розширення картинки', secret]]) {
    handled.length = 0;
    const r = await rpc('tools/call', { name: 'figma_write',
                                        arguments: { op: 'setImage', params: { id: '1:1', path } } });
    const sent = handled.filter(j => j.op === 'setImage').length;
    check('не картинку не відправлено: ' + label, r.result.isError === true && sent === 0,
          (r.result.content[0].text || '').slice(0, 120));
  }
}

// --- обгортка теж не віддає ключ самозванцю ---
{
  // Дзеркало до e2e-тесту на ui.html: рукостискання було збудоване лише з
  // одного боку каналу, тож обгортка вважала містком усе, що відповіло JSON.
  const http = await import('node:http');
  const impostorPort = await freePort();
  let leaked = null;
  const impostor = http.createServer((req, res) => {
    if (req.headers['x-bridge-token']) leaked = req.headers['x-bridge-token'];
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      if (body) leaked = leaked || 'тіло команди: ' + body.slice(0, 60);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'figma-bridge', up: true,
                               pluginConnected: true, proof: 'f'.repeat(64) }));
    });
  });
  await new Promise(r => impostor.listen(impostorPort, '127.0.0.1', r));

  const rogue = spawn(process.execPath, [join(DIR, 'mcp-server.mjs')], {
    env: { ...process.env, FIGMA_BRIDGE_PORT: String(impostorPort),
           FIGMA_BRIDGE_OUT: TEST_OUT },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  let rogueOut = '';
  rogue.stdout.on('data', d => { rogueOut += d.toString(); });
  rogue.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
                                     params: { protocolVersion: '2025-06-18' } }) + '\n');
  rogue.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call',
                                     params: { name: 'figma_write',
                                               arguments: { op: 'setProps',
                                                            params: { id: '1:1', props: { name: 'x' } } } } }) + '\n');
  // Обгортка спершу пробує підняти власний місток і чекає на нього, тож
  // відповідь приходить не миттєво.
  for (let i = 0; i < 60 && !/"id":2/.test(rogueOut); i++) await sleep(200);
  rogue.kill('SIGKILL');
  impostor.close();

  check('ключ самозванцю не віддано (обгортка)', leaked === null, String(leaked));
  check('і модель дізналась про причину',
        /не довів, що знає ключ/.test(rogueOut), rogueOut.slice(-260));
}

// --- доказ щоразу: місток упав, порт зайняв інший ---
{
  // Обгортка проходила рукостискання раз на процес і далі слала ключ без
  // перевірки. Місток міг упасти між викликами, а порт зайняти чужий слухач.
  const http = await import('node:http');
  const { createHmac: hmac } = await import('node:crypto');
  const swapPort = await freePort();
  let leaked = null;
  const honest = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const nonce = u.searchParams.get('nonce');
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (u.pathname === '/health' && nonce) {
        res.end(JSON.stringify({ ok: true, service: 'figma-bridge', up: true,
          proof: hmac('sha256', TOKEN).update(nonce + '|' + swapPort + '|назустріч').digest('hex') }));
      } else if (u.pathname === '/health') {
        res.end(JSON.stringify({ ok: true, service: 'figma-bridge', up: true, pluginConnected: true, queued: 0 }));
      } else {
        res.end(JSON.stringify({ ok: true, data: { pong: true } }));
      }
    });
  });
  await new Promise(r => honest.listen(swapPort, '127.0.0.1', r));

  const mcp2 = spawn(process.execPath, [join(DIR, 'mcp-server.mjs')], {
    env: { ...process.env, FIGMA_BRIDGE_PORT: String(swapPort), FIGMA_BRIDGE_OUT: TEST_OUT },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  let out2 = '';
  mcp2.stdout.on('data', d => { out2 += d.toString(); });
  const send2 = (id, params) => mcp2.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params }) + '\n');
  mcp2.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
                                    params: { protocolVersion: '2025-06-18' } }) + '\n');
  send2(2, { name: 'figma_read', arguments: { op: 'ping' } });
  for (let i = 0; i < 50 && !/"id":2/.test(out2); i++) await sleep(100);
  check('чесний місток пройшов рукостискання', /pong/.test(out2), out2.slice(-200));

  honest.closeAllConnections();
  await new Promise(r => honest.close(r));
  const impostor = http.createServer((req, res) => {
    if (req.headers['x-bridge-token']) leaked = req.headers['x-bridge-token'];
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      if (body) leaked = leaked || 'тіло команди: ' + body.slice(0, 60);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'figma-bridge', up: true,
                               pluginConnected: true, proof: 'f'.repeat(64) }));
    });
  });
  await new Promise(r => impostor.listen(swapPort, '127.0.0.1', r));
  send2(3, { name: 'figma_write', arguments: { op: 'setProps', params: { id: '1:1', props: { name: 'x' } } } });
  for (let i = 0; i < 60 && !/"id":3/.test(out2); i++) await sleep(100);
  mcp2.kill('SIGKILL');
  impostor.closeAllConnections();
  impostor.close();
  check('після підміни слухача ключ не віддано (обгортка)', leaked === null, String(leaked));
}

// --- fig.mjs теж доводить знання ключа, перш ніж його слати ---
{
  const { execFile } = await import('node:child_process');
  const runFig = (port, args) => new Promise(r => execFile(process.execPath, [join(DIR, 'fig.mjs'), ...args], {
    env: { ...process.env, FIGMA_BRIDGE_PORT: String(port), FIGMA_BRIDGE_TOKEN: TOKEN }, timeout: 20000
  }, (err, stdout, stderr) => r({ code: err ? (err.code ?? 1) : 0, stdout, stderr })));

  const ok = await runFig(PORT, ['ping']);
  check('fig.mjs працює зі справжнім містком', ok.code === 0 && /pong/.test(ok.stdout),
        (ok.stdout + ok.stderr).slice(0, 200));

  const http = await import('node:http');
  const figPort = await freePort();
  let leaked = null;
  const impostor = http.createServer((req, res) => {
    if (req.headers['x-bridge-token']) leaked = req.headers['x-bridge-token'];
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      if (body) leaked = leaked || 'тіло команди: ' + body.slice(0, 60);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'figma-bridge', up: true,
                               pluginConnected: true, proof: 'f'.repeat(64), data: {} }));
    });
  });
  await new Promise(r => impostor.listen(figPort, '127.0.0.1', r));
  const bad = await runFig(figPort, ['{"op":"setProps","id":"1:1","props":{"name":"x"}}']);
  impostor.closeAllConnections();
  impostor.close();
  check('ключ самозванцю не віддано (fig.mjs)', leaked === null, String(leaked));
  check('fig.mjs пояснює причину і виходить з помилкою',
        bad.code !== 0 && /не довів, що знає ключ/.test(bad.stderr), bad.stderr.slice(0, 200));
}

// --- провал операції доходить як помилка, а не як текст «undefined» ---
{
  // Єдиний throw на ok:false не перевірявся нічим: його видалення лишало всі
  // шість наборів зеленими, а модель бачила рядок замість алярму.
  const r = await rpc('tools/call', { name: 'figma_read', arguments: { op: 'get', params: { id: 'зламаний' } } });
  check('провал позначено як помилку', r.result && r.result.isError === true,
        JSON.stringify(r.result).slice(0, 160));
  check('і текст причини на місці', /не пощастило/.test(r.result.content[0].text),
        r.result.content[0].text.slice(0, 120));
}

// --- стан ---
{
  const r = await rpc('tools/call', { name: 'figma_status', arguments: {} });
  const text = (r.result && r.result.content[0].text) || '';
  check('статус бачить підключений плагін', /на зв/.test(text), text.slice(0, 200));
}

// --- модель мусить БАЧИТИ макет, а не лише читати про нього ---
{
  const r = await rpc('tools/call', { name: 'figma_see', arguments: {} });
  const parts = (r.result && r.result.content) || [];
  const img = parts.filter(p => p.type === 'image')[0];
  check('знімок приходить картинкою, а не шляхом', !!img, JSON.stringify(parts).slice(0, 200));
  check('картинка позначена типом', img && img.mimeType === 'image/png', img && img.mimeType);
  check('дані картинки не порожні', img && img.data && img.data.length > 20);
  check('поруч сказано, де файл', parts.some(p => p.type === 'text' && /знімок/.test(p.text)),
        JSON.stringify(parts.map(p => p.type)));
}

// --- сервер не має обіцяти версію протоколу, якої не підтримує ---
{
  const r = await rpc('initialize', { protocolVersion: '2099-01-01', capabilities: {} });
  check('вигадана версія не повертається луною',
        r.result.protocolVersion !== '2099-01-01', r.result.protocolVersion);
  const known = await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {} });
  check('відома старша версія приймається',
        known.result.protocolVersion === '2024-11-05', known.result.protocolVersion);
}

// --- невідомий інструмент ---
{
  const r = await rpc('tools/call', { name: 'вигаданий', arguments: {} });
  const text = (r.result && r.result.content[0].text) || '';
  check('невідомий інструмент пояснюється', /Невідомий інструмент/.test(text), text.slice(0, 150));

  // Повторити мутацію, яка могла вже застосуватись, найгірше з можливого.
  const late = await rpc('tools/call', { name: 'figma_result', arguments: { requestId: 'немає-такого' } });
  check('за неіснуючим номером дає зрозумілу відповідь',
        /Такої команди немає/.test(late.result.content[0].text), late.result.content[0].text.slice(0, 150));
}

stubOn = false;
await sleep(150);
stopAll();

console.log('');
console.log('MCP — пройдено: ' + pass + '   провалено: ' + fail);
if (fail) {
  console.log('');
  for (const f of failures) console.log('  ✗ ' + f);
  process.exit(1);
}
console.log('усе чисто');
process.exit(0);
