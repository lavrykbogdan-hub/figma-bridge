// Наскрізна перевірка: команда проходить весь справжній шлях
// MCP → місток → черга → конверт job → плагін → rpc → результат.
//
// Потрібна тому, що всі інші набори або говорять із містком заглушкою, або
// кличуть rpc() напряму розібраним об'єктом. Через цю прогалину перевірка
// параметрів, додана заради відсічення одруківок, почала відхиляти КОЖНУ
// команду з дроту — конверт містка несе requestId, якого немає в реєстрі —
// і жоден із 619 тестів цього не побачив.

import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { readFileSync, existsSync, rmSync } from 'node:fs';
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
const TOKEN = 'e2e-token-0123456789abcdef0123456789ab';

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) pass++;
  else { fail++; failures.push(name + (detail ? '  → ' + detail : '')); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

// --- справжній плагін у пісочниці, з тим самим підставним Figma ---
const opsTest = readFileSync(join(HERE, 'test_figma_ops.mjs'), 'utf8');
const prelude = opsTest.slice(opsTest.indexOf('const MIXED'), opsTest.indexOf('const sandbox = {'));
const harness = `
${prelude}
// Мінімальна сцена: макет на сторінці з одним текстом усередині.
const e2eFrame = makeNode('FRAME', { name: 'екран', width: 300, height: 200 });
page.appendChild(e2eFrame);
const e2eText = makeNode('TEXT', { name: 'напис', characters: 'ПРИВІТ' });
e2eFrame.appendChild(e2eText);

globalThis.__figma = figma;
globalThis.__makeNode = makeNode;
globalThis.__page = page;
`;
const ctx = { console, setTimeout, clearTimeout, Symbol, JSON, Object, Array, Math, Date, Promise,
              String, Number, Boolean, Error, RegExp, Uint8Array, TextEncoder, isNaN, parseInt, parseFloat };
vm.createContext(ctx);
vm.runInContext(harness.replace(/^import[^\n]*\n/gm, ''), ctx);
const figma = ctx.__figma;
ctx.__html__ = '';
ctx.figma = figma;
vm.runInContext(readFileSync(join(DIR, 'code.js'), 'utf8'), ctx);
check('плагін завантажився', typeof ctx.rpc === 'function');

// --- місток ---
const srv = spawn(process.execPath, [join(DIR, 'bridge.mjs')], {
  env: { ...process.env, FIGMA_BRIDGE_PORT: String(PORT), FIGMA_BRIDGE_OUT: TEST_OUT, FIGMA_BRIDGE_TOKEN: TOKEN },
  stdio: 'pipe'
});
process.on('exit', () => { try { srv.kill('SIGKILL'); } catch {} });
let up = false;
for (let i = 0; i < 40; i++) {
  try { await fetch(BASE + '/health'); up = true; break; } catch { await sleep(100); }
}
check('місток піднявся', up);
if (!up) { srv.kill(); console.log('пройдено: ' + pass + '   провалено: ' + fail); process.exit(1); }

// --- вікно плагіна: виконуємо СПРАВЖНІЙ скрипт з ui.html ---
// Своя копія циклу опитування ховала цілий клас поломок: рукостискання
// ключем, підстановку словника, передачу partial. Усі три були зелені в
// тестах і мертві в житті, бо жоден тест не чіпав ui.html.
const uiSrc = readFileSync(join(DIR, 'ui.html'), 'utf8');
// Єдина підміна у справжньому скрипті: перелік портів. Вікно перебирає ті,
// що дозволені маніфестом, а тест бере вільний, щоб не зіткнутись із
// містком із попереднього прогону.
const uiScript = uiSrc.slice(uiSrc.indexOf('<script>') + 8, uiSrc.lastIndexOf('</script>'))
  .replace(/var PORTS = \[[^\]]*\];/, 'var PORTS = [' + PORT + '];');

const seenJobs = [];
let looping = true;

// Мінімальний DOM і міст postMessage між «вікном» і «пісочницею плагіна».
const uiToPlugin = [];
const elements = {};
function el(id) {
  if (!elements[id]) elements[id] = { id, value: '', textContent: '', className: '',
                                      checked: true, onclick: null, onchange: null,
                                      style: {}, appendChild() {}, focus() {} };
  return elements[id];
}
const uiCtx = {
  console, setTimeout, clearTimeout, setInterval, clearInterval, fetch, Promise, JSON,
  Math, Date, String, Number, Boolean, Object, Array, Error, encodeURIComponent,
  TextEncoder, Uint8Array, Blob, crypto,
  document: { getElementById: el, createElement: () => el('нове'), body: el('body'),
              addEventListener() {}, querySelectorAll: () => [], querySelector: () => null },
  // Повідомлення з вікна йдуть у пісочницю плагіна і назад.
  parent: {
    postMessage(payload) {
      const msg = payload && payload.pluginMessage;
      if (!msg) return;
      Promise.resolve().then(async () => {
        if (msg.type === 'load-token') { uiCtx.onmessage({ data: { pluginMessage: { type: 'token', token: TOKEN } } }); return; }
        if (msg.type === 'save-token') { uiCtx.onmessage({ data: { pluginMessage: { type: 'token', token: msg.token } } }); return; }
        if (msg.type === 'progress') { uiCtx.onmessage({ data: { pluginMessage: { type: 'progress', progress: ctx.progress } } }); return; }
        if (msg.type !== 'rpc') return;
        seenJobs.push(msg.op);
        let answer;
        try {
          // Бінарні дані мусять пройти справжній канал вивантаження в ui.html:
          // раніше харнес викидав sink, і вся гілка /file лишалась поза
          // перевіркою — саме там ховалась мовчазна втрата файлів.
          const sink = [];
          const data = ctx.extractBinary(await ctx.rpc(msg.op), sink);
          answer = { type: 'rpc-done', requestId: msg.requestId, ok: true, data,
                     binary: sink.length ? sink : null };
        } catch (e) {
          answer = { type: 'rpc-done', requestId: msg.requestId, ok: false,
                     error: String(e && e.message ? e.message : e),
                     partial: (e && e.partial) || undefined };
        }
        uiCtx.onmessage({ data: { pluginMessage: answer } });
      });
    }
  },
  onmessage: null
};
vm.createContext(uiCtx);
vm.runInContext(uiScript, uiCtx);
check('скрипт вікна плагіна виконався', typeof uiCtx.onmessage === 'function');

async function exec(op) {
  const r = await fetch(BASE + '/exec', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-bridge-token': TOKEN },
    body: JSON.stringify(op)
  });
  return r.json();
}

// Вікну треба мить, щоб отримати ключ і знайти місток за рукостисканням.
// Якщо рукостискання зламане, тут усе і стане — тому чекаємо з межею.
let handshake = false;
for (let i = 0; i < 40; i++) {
  await sleep(150);
  const h = await (await fetch(BASE + '/health', { headers: { 'x-bridge-token': TOKEN } })).json();
  if (h.pluginConnected) { handshake = true; break; }
}
check('вікно плагіна знайшло місток за рукостисканням', handshake,
      'за 6 с плагін так і не почав опитувати чергу');
if (!handshake) {
  srv.kill('SIGKILL');
  console.log('');
  console.log('наскрізь — пройдено: ' + pass + '   провалено: ' + (fail || 1));
  console.log('  ✗ рукостискання плагін↔місток не працює — далі перевіряти нічого');
  process.exit(1);
}

// --- читання ---
{
  const r = await exec({ op: 'ping' });
  check('ping доходить до документа', r.ok === true && r.data.pong === true, JSON.stringify(r));
  check('конверт справді несе службові поля',
        seenJobs.length && seenJobs[0].requestId !== undefined, JSON.stringify(seenJobs[0]));
}
{
  const r = await exec({ op: 'find', type: 'TEXT', limit: 5 });
  check('пошук проходить повний шлях', r.ok === true && typeof r.data.total === 'number',
        JSON.stringify(r).slice(0, 200));
}
{
  const r = await exec({ op: 'inventory', exclude: ['design'] });
  check('інвентаризація проходить', r.ok === true && !!r.data.strings, JSON.stringify(r).slice(0, 160));
}

// --- запис ---
{
  const found = await exec({ op: 'find', type: 'TEXT', limit: 1 });
  const id = found.data.nodes[0].id;
  const r = await exec({ op: 'setProps', id, props: { name: 'перейменований наскрізно' } });
  check('запис проходить повний шлях', r.ok === true, JSON.stringify(r).slice(0, 200));
  const back = await exec({ op: 'get', id });
  check('зміна справді в документі', back.data.name === 'перейменований наскрізно', back.data.name);
}

// --- складене ---
{
  const r = await exec({ op: 'batch', quiet: true, ops: [{ op: 'ping' }, { op: 'pages' }] });
  check('batch проходить повний шлях', r.ok === true && r.data.ops === 2, JSON.stringify(r).slice(0, 200));
}
{
  const r = await exec({ op: 'call', path: 'figma.currentPage.name' });
  check('call проходить повний шлях', r.ok === true && typeof r.data.value === 'string',
        JSON.stringify(r).slice(0, 160));
}

// --- плагін не віддає ключ самозванцю ---
{
  // Це найважливіший запобіжник у ui.html, і він перевірявся лише скануванням
  // тексту: 54 з 86 інструкцій там можна було видалити безкарно. Піднімаємо
  // «місток», який правильно називає службу і вигадує доказ.
  const http = await import('node:http');
  let leaked = null;
  const fakePort = await freePort();
  const fake = http.createServer((req, res) => {
    if (req.headers['x-bridge-token']) leaked = req.headers['x-bridge-token'];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, service: 'figma-bridge', up: true,
                             proof: 'вигаданий-доказ-' + 'f'.repeat(60) }));
  });
  await new Promise(r => fake.listen(fakePort, '127.0.0.1', r));

  // Той самий справжній скрипт вікна, лише з переліком портів на самозванця.
  const probeSrc = uiSrc.slice(uiSrc.indexOf('<script>') + 8, uiSrc.lastIndexOf('</script>'))
    .replace(/var PORTS = \[[^\]]*\];/, 'var PORTS = [' + fakePort + '];');
  const probeCtx = Object.assign({}, uiCtx, { onmessage: null });
  probeCtx.parent = {
    postMessage(payload) {
      const msg = payload && payload.pluginMessage;
      if (msg && msg.type === 'load-token') {
        Promise.resolve().then(() =>
          probeCtx.onmessage({ data: { pluginMessage: { type: 'token', token: TOKEN } } }));
      }
    }
  };
  vm.createContext(probeCtx);
  vm.runInContext(probeSrc, probeCtx);
  await sleep(2500);

  check('ключ самозванцю не віддано', leaked === null, String(leaked));
  fake.close();
}

// --- бінарний канал: файли мусять справді лягати на диск ---
{
  const r = await exec({ op: 'export', format: 'png', scale: 1 });
  check('експорт проходить повний шлях', r.ok === true, JSON.stringify(r).slice(0, 200));
  const saved = (r.data && r.data.saved) || [];
  check('файли збережено через справжній канал',
        saved.length > 0 && saved.every(f => f.path && !f.error), JSON.stringify(saved).slice(0, 200));
  for (const f of saved) {
    check('файл ' + f.name + ' справді на диску', existsSync(f.path), f.path);
    if (existsSync(f.path)) rmSync(f.path, { force: true });
  }
}
{
  // Формат за замовчуванням нової операції не приймався містком, і команда
  // звітувала успіхом при відсутньому файлі.
  const r = await exec({ op: 'exportTokens', format: 'css' });
  check('токени проходять повний шлях', r.ok === true, JSON.stringify(r).slice(0, 250));
  const saved = (r.data && r.data.saved) || [];
  check('файл токенів справді на диску',
        saved.length === 1 && saved[0].path && existsSync(saved[0].path),
        JSON.stringify(saved).slice(0, 200));
  if (saved[0] && saved[0].path) {
    const css = readFileSync(saved[0].path, 'utf8');
    check('у файлі справжній CSS', /:root \{/.test(css), css.slice(0, 80));
    rmSync(saved[0].path, { force: true });
  }
}
{
  // Місток не приймає довільних розширень; провал збереження не має
  // виглядати як успіх.
  // [].every() вакуумно істинний, тож попередня форма перевірки не могла
  // провалитись. Беремо ім'я, яке місток справді відхиляє за розширенням.
  const r = await exec({ op: 'export', format: 'png', prefix: 'перевірка' });
  const saved0 = (r.data && r.data.saved) || [];
  check('успішне збереження має шляхи', saved0.length > 0 && saved0.every(f => f.path),
        JSON.stringify(saved0).slice(0, 160));
  for (const f of saved0) if (f.path && existsSync(f.path)) rmSync(f.path, { force: true });

  // А тепер справжній провал: місток не приймає такого розширення.
  const bad = await fetch(BASE + '/file?name=шкідливий.exe', {
    method: 'POST', headers: { 'x-bridge-token': TOKEN }, body: 'x'
  });
  check('місток відхиляє чуже розширення', bad.status === 400, String(bad.status));
  const body = await bad.json();
  check('і пояснює причину', /розширення/.test(body.error || ''), body.error);
}

// --- одруківка мусить відсікатись і на цьому шляху ---
{
  const r = await exec({ op: 'find', type: 'TEXT', nameContins: 'х' });
  check('одруківка не проходить і по дроту',
        r.ok === false && /не знає параметра/.test(r.error || ''), JSON.stringify(r).slice(0, 200));
  check('службові поля конверта при цьому не сварять',
        !/requestId/.test(r.error || ''), r.error);
}

// --- підробити номер команди не можна ---
{
  const r = await exec({ op: 'ping', requestId: 'ПІДРОБКА' });
  check('номер команди задає місток, а не тіло запиту',
        r.requestId !== 'ПІДРОБКА' && r.ok === true, JSON.stringify(r).slice(0, 160));
}

looping = false;
await sleep(150);
srv.kill('SIGKILL');

console.log('');
console.log('наскрізь — пройдено: ' + pass + '   провалено: ' + fail);
if (fail) {
  console.log('');
  for (const f of failures) console.log('  ✗ ' + f);
  process.exit(1);
}
console.log('усе чисто');
process.exit(0);
