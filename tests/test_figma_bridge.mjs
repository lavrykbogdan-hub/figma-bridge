// Перевірка містка без Figma: замість плагіна працює заглушка, яка так само
// опитує /poll, виконує «операцію» і віддає /result. Так перевіряється весь
// маршрут: команда → черга → плагін → результат → відповідь.

import { spawn } from 'node:child_process';
import { readFileSync, rmSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const BRIDGE = join(HERE, '..', 'bridge.mjs');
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
const OUT = TEST_OUT;
const BASE = `http://127.0.0.1:${PORT}`;

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) pass++;
  else { fail++; failures.push(name + (detail ? '  → ' + detail : '')); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

const srv = spawn(process.execPath, [BRIDGE], {
  // Короткий таймаут, щоб перевірити механізм запізнілої відповіді
  // без двохвилинного очікування.
  env: { ...process.env, FIGMA_BRIDGE_PORT: String(PORT), FIGMA_BRIDGE_OUT: TEST_OUT, FIGMA_BRIDGE_EXEC_TIMEOUT: '1500',
         FIGMA_BRIDGE_JOB_TTL: '2000', FIGMA_BRIDGE_POLL_TIMEOUT: '800' },
  stdio: 'pipe'
});
let srvErr = '';
srv.stderr.on('data', d => { srvErr += d.toString(); });

function stop() { try { srv.kill('SIGKILL'); } catch {} }
process.on('exit', stop);

// --- чекаємо, доки підніметься ---
let up = false;
for (let i = 0; i < 40; i++) {
  try { await fetch(BASE + '/health'); up = true; break; } catch { await sleep(100); }
}
check('місток піднявся', up, srvErr.slice(0, 300));
if (!up) { stop(); console.log('пройдено: ' + pass + '   провалено: ' + fail); process.exit(1); }

// --- поки плагін мовчить, health це показує ---
// Без ключа здоровʼя віддає лише «місток живий»: стан черги й назва поточної
// операції це відомості про роботу користувача, а їх читає будь-яка сторінка
// з пісочного iframe (вона шле Origin: null і проходить перевірку походження).
let h = await (await fetch(BASE + '/health')).json();
check('без ключа здоровʼя не розповідає зайвого',
      h.up === true && h.pluginConnected === undefined && h.queued === undefined,
      JSON.stringify(h));

const TOKEN = readFileSync(join(TEST_OUT, '.bridge-token'), 'utf8').trim();
const withKey = () => fetch(BASE + '/health', { headers: { 'x-bridge-token': TOKEN } }).then(r => r.json());
h = await withKey();
check('health бачить, що плагіна немає', h.pluginConnected === false, JSON.stringify(h));
check('місток має ключ', TOKEN.length >= 32, 'довжина ' + TOKEN.length);

// --- заглушка плагіна ---
let stubOn = true;
let slowMs = 0;
const handled = [];
// Покоління: зупинений стаб міг висіти на довгому /poll і, повернувшись,
// побачити вже піднятий прапорець — тоді працювали два цикли одночасно і
// перевірка «плагін відпав» ставала лотереєю.
let stubGen = 0;
async function stub() {
  const gen = ++stubGen;
  while (stubOn && gen === stubGen) {
    let job;
    try { job = await (await fetch(BASE + '/poll', { headers: { 'x-bridge-token': TOKEN } })).json(); }
    catch { await sleep(50); continue; }
    if (!job || !job.requestId) continue;
    handled.push(job);

    let payload;
    if (job.op === 'ping') payload = { ok: true, data: { pong: true, page: 'brand HU' } };
    else if (job.op === 'bigtsv') payload = { ok: true, data: { tsv: 'колонка\tзначення\n'.repeat(1500) } };
    else if (job.op === 'big') payload = { ok: true, data: { rows: Array.from({ length: 400 }, (_, i) => ({ i, text: 'рядок ' + i })) } };
    else if (job.op === 'boom') payload = { ok: false, error: 'Немає вузла з id 1:1' };
    else if (job.op === 'slow') { await sleep(slowMs); payload = { ok: true, data: { slow: true } }; }
    else if (job.op === 'withFile') {
      const body = new Blob([new Uint8Array([1, 2, 3, 4, 5])]);
      const up2 = await fetch(BASE + '/file?name=test-frame.png',
        { method: 'POST', headers: { 'x-bridge-token': TOKEN }, body });
      const info = await up2.json();
      payload = { ok: true, data: { saved: [info] } };
    } else payload = { ok: false, error: 'Невідома операція: ' + job.op };

    await fetch(BASE + '/result', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-bridge-token': TOKEN },
      body: JSON.stringify({ requestId: job.requestId, ...payload })
    });
  }
}
stub();

await sleep(300);
h = await withKey();
check('health бачить підключений плагін', h.pluginConnected === true, JSON.stringify(h));

async function exec(op, opts) {
  opts = opts || {};
  const headers = { 'Content-Type': 'application/json' };
  if (!opts.noToken) headers['x-bridge-token'] = opts.token || TOKEN;
  const init = { method: 'POST', headers, body: JSON.stringify(op) };
  if (opts.origin) init.headers['Origin'] = opts.origin;
  const r = await fetch(BASE + '/exec', init);
  const body = await r.json();
  return opts.withStatus ? { status: r.status, body } : body;
}

// --- захист: без ключа команду не покласти ---
{
  const r = await exec({ op: 'ping' }, { noToken: true, withStatus: true });
  check('без ключа /exec віддає 401', r.status === 401, JSON.stringify(r));
}
{
  const r = await exec({ op: 'ping' }, { token: 'wrong-token-0000', withStatus: true });
  check('з чужим ключем /exec віддає 401', r.status === 401, JSON.stringify(r));
}

// --- ключ звіряється ПОСИМВОЛЬНО, а не лише по довжині ---
{
  // Усі попередні перевірки брали ключі іншої довжини, тож працювало саме
  // порівняння довжин. Вирізання посимвольної звірки лишало набір зеленим,
  // а місток пускав будь-який ключ правильної довжини.
  const same = TOKEN.slice(0, -1) + (TOKEN.slice(-1) === 'a' ? 'b' : 'a');
  check('підмінений ключ тієї самої довжини не проходить',
        same.length === TOKEN.length && same !== TOKEN, 'ключ для проби зібрано невірно');
  const r = await exec({ op: 'ping' }, { token: same, withStatus: true });
  check('/exec з таким ключем віддає 401', r.status === 401, JSON.stringify(r));
  const poll = await fetch(BASE + '/poll', { headers: { 'x-bridge-token': same } });
  check('/poll з таким ключем віддає 401', poll.status === 401, String(poll.status));
  const flipped = 'X' + TOKEN.slice(1);
  const r2 = await exec({ op: 'ping' }, { token: flipped, withStatus: true });
  check('розбіжність у першому символі теж ловиться', r2.status === 401, JSON.stringify(r2));
}

// --- захист: сторінка з чужого домену не достукається ---
{
  const r = await exec({ op: 'ping' }, { origin: 'https://evil.example', withStatus: true });
  check('запит із зовнішнім Origin відбито', r.status === 403, JSON.stringify(r));
}
{
  const r = await fetch(BASE + '/poll', { headers: { Origin: 'https://evil.example' } });
  check('/poll теж закритий для зовнішнього Origin', r.status === 403);
}
{
  const r = await fetch(BASE + '/file?name=x.bin', {
    method: 'POST', headers: { Origin: 'https://evil.example' }, body: 'x'
  });
  check('/file теж закритий для зовнішнього Origin', r.status === 403);
}
// Origin: null це вікно плагіна Figma — його пускаємо.
{
  const r = await fetch(BASE + '/health', { headers: { Origin: 'null' } });
  check('Origin null (плагін) пропускається', r.status === 200);
}

// --- проста операція ---
const ping = await exec({ op: 'ping' });
check('ping повернувся успішно', ping.ok === true, JSON.stringify(ping));
check('ping приніс дані з документа', ping.data && ping.data.pong === true && ping.data.page === 'brand HU');

// --- помилка з плагіна доходить як помилка, а не як зависання ---
const boom = await exec({ op: 'boom' });
check('помилка передається', boom.ok === false && /Немає вузла/.test(boom.error || ''), JSON.stringify(boom));

// --- велика відповідь не летить у консоль, а лягає у файл ---
const big = await exec({ op: 'big' });
check('велика відповідь позначена як big', big.big === true, JSON.stringify(big).slice(0, 200));
check('файл великої відповіді існує', big.path && existsSync(big.path));
// Підсумок мусить бути змістовним, інакше сенс «не читати весь файл» втрачається.
check('підсумок великої відповіді не порожній',
      big.summary && big.summary.rows === 400, JSON.stringify(big.summary));
// Сторож на 1200 символів згортав обʼєкти й масиви, а рядок проходив крізь
// обидві гілки цілим. Для format:"tsv" підсумок через це дорівнював самим
// даним: вони йшли і у файл, і в діалог — рівно той шлях, який продається
// як економія контексту, коштував удвічі.
{
  const t = await exec({ op: 'bigtsv' });
  const sum = JSON.stringify(t.summary || {});
  check('рядкова навантага теж спливає у файл', t.big === true, JSON.stringify(t).slice(0, 120));
  check('підсумок не дорівнює даним', sum.length < t.bytes / 10,
        'підсумок ' + sum.length + ' проти даних ' + t.bytes);
  check('і чесно каже, скільки там було', /символів/.test(sum), sum.slice(0, 160));
  if (t.path && existsSync(t.path)) {
    const raw = readFileSync(t.path, 'utf8');
    // Файл пишеться вже порахованим компактним JSON, а не другою повною
    // серіалізацією в pretty: за коментарем у bridge.mjs той на 35-45% більший.
    check('файл написано компактно, без другої серіалізації',
          raw.length === t.bytes && !raw.includes('\n  '), String(raw.length) + ' vs ' + t.bytes);
    rmSync(t.path, { force: true });
  }
}

if (big.path && existsSync(big.path)) {
  const parsed = JSON.parse(readFileSync(big.path, 'utf8'));
  check('у файлі всі 400 рядків', parsed.rows && parsed.rows.length === 400);
  rmSync(big.path, { force: true });
}

// --- бінарний канал ---
const withFile = await exec({ op: 'withFile' });
check('бінарний файл збережено', withFile.ok === true && withFile.data.saved[0].bytes === 5, JSON.stringify(withFile));
const savedPath = join(OUT, 'test-frame.png');
check('файл лежить у теці out', existsSync(savedPath));
if (existsSync(savedPath)) {
  const bytes = readFileSync(savedPath);
  check('вміст файлу цілий', bytes.length === 5 && bytes[0] === 1 && bytes[4] === 5);
  rmSync(savedPath, { force: true });
}

// --- кілька команд поспіль не плутаються між собою ---
const [a, b, c] = await Promise.all([exec({ op: 'ping' }), exec({ op: 'ping' }), exec({ op: 'boom' })]);
check('три паралельні команди отримали свої відповіді',
      a.ok === true && b.ok === true && c.ok === false,
      JSON.stringify([a.ok, b.ok, c.ok]));

// --- повільна команда: результат не губиться після таймауту ---
{
  // Заглушка навмисно відповідає довше за таймаут.
  slowMs = 2500;
  const r = await exec({ op: 'slow' });
  check('на повільну команду приходить чесний статус «ще виконується»',
        r.ok === false && r.pending === true, JSON.stringify(r).slice(0, 200));
  check('у відповіді сказано, де забрати результат', /\/result\//.test(r.error || ''), r.error);

  await sleep(2500);
  const late = await fetch(BASE + '/result/' + r.requestId, { headers: { 'x-bridge-token': TOKEN } });
  const body = await late.json();
  check('запізніла відповідь збереглась і віддається', body.ok === true && body.data.slow === true,
        JSON.stringify(body).slice(0, 200));

  const again = await fetch(BASE + '/result/' + r.requestId, { headers: { 'x-bridge-token': TOKEN } });
  check('повторно ту саму відповідь не віддають', again.status === 404, String(again.status));
  slowMs = 0;
}

// --- протухла команда мусить казати правду, а не «ще виконується» ---
{
  stubOn = false;              // плагін «відпав»: завдання нікому забрати
  await sleep(1500);           // доки закінчиться його поточне опитування
  const r = await exec({ op: 'ping' });
  check('без плагіна команда не зависає', r.ok === false, JSON.stringify(r).slice(0, 150));

  // Чекаємо, доки прибиральник викине завдання з черги (TTL у тесті короткий).
  let verdict = null;
  for (let i = 0; i < 40; i++) {
    await sleep(500);
    const res = await fetch(BASE + '/result/' + r.requestId, { headers: { 'x-bridge-token': TOKEN } });
    if (res.status === 200) { verdict = await res.json(); break; }
  }
  check('вердикт по протухлій команді зберігається', !!verdict,
        'за 20 с так і лишилось «ще виконується»');
  check('сказано прямо, що виконана НЕ була',
        verdict && verdict.executed === false && /НЕ була/.test(verdict.error), JSON.stringify(verdict));
  stubOn = true; stub();
  await sleep(300);
}

// --- доказ, за яким плагін упізнає саме цей місток ---
{
  const h2 = await withKey();
  check('здоровʼя несе підпис служби', h2.service === 'figma-bridge', JSON.stringify(h2.service));

  // Назва служби публічна, тож чужий процес просто повторив би її і забрав
  // ключ. Доказ — підпис випадкового числа, який без ключа не підробити.
  const { createHmac } = await import('node:crypto');
  const nonce = 'проба-' + PORT;
  const ask = n => fetch(BASE + '/health?nonce=' + encodeURIComponent(n),
                         { headers: { 'x-bridge-token': TOKEN } }).then(r => r.json());
  const signed = await ask(nonce);
  // Підпис привʼязаний до ПОРТУ: інакше сторонній процес на сусідньому порту
  // переказав би запит справжньому містку і повернув його підпис як свій.
  const want = createHmac('sha256', TOKEN).update(nonce + '|' + PORT).digest('hex');
  check('на випадкове число приходить підпис', signed.proof === want,
        String(signed.proof).slice(0, 20) + ' vs ' + want.slice(0, 20));
  const other = await ask('інше');
  check('інше число дає інший підпис', other.proof !== signed.proof);
  check('без числа підпису немає', h2.proof === undefined);
  const wrongPort = createHmac('sha256', TOKEN).update(nonce + '|' + (PORT + 1)).digest('hex');
  check('підпис не збігається для іншого порту', signed.proof !== wrongPort);
  const noKey = await (await fetch(BASE + '/health?nonce=' + encodeURIComponent(nonce))).json();
  check('без ключа доказу не видають — інакше це оракул', noKey.proof === undefined,
        JSON.stringify(noKey));
}

// --- команда, що досі в черзі, не має вважатись частково виконаною ---
{
  stubOn = false;
  await sleep(1500);
  const r = await exec({ op: 'ping' });
  const res = await fetch(BASE + '/result/' + r.requestId, { headers: { 'x-bridge-token': TOKEN } });
  const body = await res.json();
  check('про команду в черзі кажуть правду',
        body.executed === false && /чекає в черзі/.test(body.error || ''), JSON.stringify(body));
  check('і не шлють відкочувати недоторканий файл', !/могла застосуватись/.test(body.error || ''));
  stubOn = true; stub(); await sleep(300);
}

// --- службові імена не можна перезаписати через канал файлів ---
{
  const bad = await fetch(BASE + '/file?name=result-123.json',
    { method: 'POST', headers: { 'x-bridge-token': TOKEN }, body: 'x' });
  check('зарезервоване імʼя відхиляється', bad.status === 400, String(bad.status));
}

// --- службові імена резервуються без огляду на регістр ---
{
  // На регістронечутливій файловій системі «RESULT-….JSON» перезаписував
  // збережену велику відповідь.
  for (const name of ['result-abc.JSON', 'RESULT-abc.json', 'Error-1.TXT']) {
    const r = await fetch(BASE + '/file?name=' + encodeURIComponent(name) + '&overwrite=1',
      { method: 'POST', headers: { 'x-bridge-token': TOKEN }, body: 'x' });
    check('зарезервоване імʼя «' + name + '» відхиляється', r.status === 400, String(r.status));
  }
}

// --- невідомий шлях ---
{
  const withKey = await fetch(BASE + '/nope', { headers: { 'x-bridge-token': TOKEN } });
  check('невідомий шлях із ключем віддає 404', withKey.status === 404, String(withKey.status));
  const noKey = await fetch(BASE + '/nope');
  check('невідомий шлях без ключа віддає 401', noKey.status === 401, String(noKey.status));
}

// --- ключ обов'язковий і на службових шляхах плагіна ---
{
  const poll = await fetch(BASE + '/poll');
  check('/poll без ключа віддає 401', poll.status === 401, String(poll.status));
  const result = await fetch(BASE + '/result', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ requestId: 'підроблений', ok: true, data: { clean: true } })
  });
  check('/result без ключа віддає 401 — підробити приймання не вийде',
        result.status === 401, String(result.status));
  const file = await fetch(BASE + '/file?name=hack.bin', { method: 'POST', body: 'x' });
  check('/file без ключа віддає 401', file.status === 401, String(file.status));
}

// --- номер команди несе мітку запуску, щоб відповіді не переплутались ---
{
  const r = await exec({ op: 'ping' });
  check('номер команди має мітку сесії',
        typeof r.requestId === 'string' && /^[0-9a-f]{8}-\d+$/.test(r.requestId), String(r.requestId));
}

// --- health доступний без ключа, щоб можна було перевірити стан ---
{
  const h2 = await fetch(BASE + '/health');
  check('health працює без ключа', h2.status === 200);
}

stubOn = false;
await sleep(150);
stop();

console.log('');
console.log('пройдено: ' + pass + '   провалено: ' + fail);
if (fail) {
  console.log('');
  for (const f of failures) console.log('  ✗ ' + f);
  process.exit(1);
}
console.log('усе чисто');
process.exit(0);
