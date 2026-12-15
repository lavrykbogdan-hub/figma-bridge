// Локальний місток між AI-агентом (або скриптом) і плагіном у Figma.
//
// Навіщо: Figma не дає програмно писати у файл через REST API, а MCP упирається
// в ліміт платного плану. Плагін має повний доступ до документа, але сам по собі
// не вміє приймати команди ззовні. Цей сервер і є той канал.
//
// Потік: я кладу команду через POST /exec → плагін забирає її з GET /poll →
// виконує в Figma → повертає результат у POST /result → я отримую відповідь на /exec.
//
// Запуск:  node bridge.mjs
// Перевірка: curl -s http://127.0.0.1:8787/health

import http from 'node:http';
import { writeFileSync, readFileSync, mkdirSync, existsSync, chmodSync,
         appendFileSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { randomBytes, createHmac } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
// Тека для файлів. Тести підставляють свою через оточення: інакше вони
// переписують бойовий ключ, пишуть у спільний лог і проганяють прибирання
// по справжніх експортах користувача.
const OUT = process.env.FIGMA_BRIDGE_OUT || join(HERE, 'out');
const PORT = envNum('FIGMA_BRIDGE_PORT', 8787);
const POLL_TIMEOUT_MS = envNum('FIGMA_BRIDGE_POLL_TIMEOUT', 25000);
// Скільки чекати на відповідь плагіна, перш ніж віддати «ще виконується».
// Number('off') це NaN, а NaN мовчки знімає будь-яку стелю: setInterval(fn, NaN)
// крутиться сотні разів за секунду, а перевірка розміру тіла завжди хибна.
function envNum(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    console.error('Змінна ' + name + '=«' + raw + '» не число; беру ' + fallback);
    return fallback;
  }
  return n;
}

const EXEC_TIMEOUT_MS = envNum('FIGMA_BRIDGE_EXEC_TIMEOUT', 120000);

if (!existsSync(OUT)) mkdirSync(OUT, { recursive: true });

// Місток приймає команди, які виконуються у відкритому робочому файлі, тож
// доступ до нього треба обмежити. Два рівні.
//
// Перший: перевірка Origin. Вікно плагіна Figma це iframe з непрозорим походженням,
// тому браузер шле йому Origin: null. Локальні процеси (мій клієнт, curl) Origin
// не шлють узагалі. А ось звичайна вкладка на будь-якому сайті завжди підставить
// свій домен — і саме її ми відсікаємо. Без цього будь-яка відкрита сторінка могла б
// слати команди в документ, поки місток працює.
//
// Другий: секрет для /exec. Він живе у файлі поруч, читається лише локальним
// процесом і не дає покласти команду в чергу нікому іншому.
// Ключ живе між перезапусками: плагін вводить його один раз і запам'ятовує,
// інакше після кожного рестарту довелося б вводити наново.
const TOKEN_FILE = join(OUT, '.bridge-token');
let TOKEN = process.env.FIGMA_BRIDGE_TOKEN || '';
if (!TOKEN) {
  try { TOKEN = readFileSync(TOKEN_FILE, 'utf8').trim(); } catch {}
}
if (!TOKEN) TOKEN = randomBytes(16).toString('hex');
// Права ставимо ПРИ створенні: між write і chmod було вікно, у якому
// файл лежав з правами за umask.
// Ключ із оточення належить тому, хто його задав: перезаписувати ним спільний
// файл означає непомітно розлогінити вже підключений плагін.
if (!process.env.FIGMA_BRIDGE_TOKEN) writeFileSync(TOKEN_FILE, TOKEN, { mode: 0o600 });
try { chmodSync(TOKEN_FILE, 0o600); } catch {}

// Origin: null шле і вікно плагіна, і будь-який sandbox-iframe, який може
// створити довільна сторінка. Тому перевіряємо ще й Host: браузер підставляє
// туди реальну адресу, і підробити її зі сторінки не можна.
function hostAllowed(req) {
  const host = String(req.headers.host || '');
  // [::1]:8787 не ріжеться по першій двокрапці, тому спершу знімаємо порт з кінця.
  const name = host.replace(/:\d+$/, '');
  return name === '127.0.0.1' || name === 'localhost' || name === '[::1]' || name === '::1';
}

function originAllowed(req) {
  const origin = req.headers.origin;
  if (origin === undefined || origin === 'null') return true;   // локальний процес або iframe плагіна
  try {
    const host = new URL(origin).hostname;
    // Десктопна Figma подеколи підставляє власний домен замість null.
    return host === 'localhost' || host === '127.0.0.1' ||
           host === 'figma.com' || host.endsWith('.figma.com');
  } catch {
    return false;
  }
}

// Токен потрібен на ВСІХ шляхах, не лише на постановці команди. Інакше будь-який
// інший локальний процес міг би забрати команду з черги або підсунути свою
// відповідь із вгаданим номером — і підробити саме те приймання, на яке ми
// спираємось, коли кажемо «чисто».
function tokenOk(req) {
  const got = req.headers['x-bridge-token'];
  if (typeof got !== 'string' || got.length !== TOKEN.length) return false;
  // Порівняння за сталий час: звичайне === завершується на першому
  // розбіжному символі й тим підказує, скільки початку вгадано.
  let diff = 0;
  for (let i = 0; i < TOKEN.length; i++) diff |= got.charCodeAt(i) ^ TOKEN.charCodeAt(i);
  return diff === 0;
}

// Номер команди несе мітку запуску: після перезапуску містка лічильник
// починається заново, і відповідь на стару команду могла б приписатись новій.
const SESSION = randomBytes(4).toString('hex');
function makeRequestId(n) { return SESSION + '-' + n; }

const LOG_FILE = join(OUT, 'bridge-access.log');
const LOG_MAX = 2 * 1024 * 1024;   // понад це лог перевертається, щоб не ріс вічно

// Рядки доступу йдуть ТІЛЬКИ у файл, який ротується. Раніше console.log
// дублював кожен з них у stdout, а stdout при запуску через `node bridge.mjs &`
// перенаправляють у out/bridge.log — повз ротацію і повз фільтр sweepOut.
// Результат: 15,2 МБ (88% теки out) за 21,5 години роботи, 0,74 МБ/год, з яких
// 79% це холостий пульс GET /poll. Описові події друкуються через note().
// `quiet` вимикає лише stdout, у файл пишеться завжди. Замовчування гучне
// навмисно: тихий за замовчуванням означав би, що нова подія зникне непомітно.
function logLine(text, quiet) {
  const line = new Date().toISOString().slice(0, 19).replace('T', ' ') + '  ' + text;
  if (!quiet) console.log(line);
  try {
    // Кожен опит плагіна дописує рядок, тож без ротації файл росте безкінечно.
    if (existsSync(LOG_FILE) && statSync(LOG_FILE).size > LOG_MAX) {
      writeFileSync(join(OUT, 'bridge-access.log.1'), readFileSync(LOG_FILE));
      writeFileSync(LOG_FILE, '');
    }
    appendFileSync(LOG_FILE, line + '\n');
  } catch {}
}

// Тека з вивантаженим накопичується щодня. Прибираємо старе при старті,
// щоб інструмент не з'їдав диск непомітно.
function sweepOut(days) {
  const limit = Date.now() - days * 24 * 3600 * 1000;
  let removed = 0;
  const removedNames = [];
  try {
    for (const name of readdirSync(OUT)) {
      // Чистимо тільки власні тимчасові відповіді. Експорти користувача
      // лежать у цій же теці, і мовчки видаляти їх не можна.
      if (!/^result-.*\.json$/i.test(name) &&
          !/^partial-.*\.json$/i.test(name) &&
          !/^error-.*\.txt$/i.test(name) &&
          !/^bridge-access\.log\.\d+$/.test(name)) continue;
      const p = join(OUT, name);
      try {
        if (statSync(p).mtimeMs < limit) { unlinkSync(p); removed++; removedNames.push(name); }
      } catch {}
    }
  } catch {}
  if (removed) logLine('прибрано старих відповідей: ' + removedNames.join(', '));
  return removed;
}

let nextId = 1;
const queue = [];            // команди, які чекають, доки плагін їх забере
const waiting = new Map();   // requestId -> resolve для /exec
// Команди, що перевищили таймаут і ще в роботі. Зі стелею: якщо вікно
// закрили, запис не зникне сам, і Set ріс би весь час роботи містка.
const pendingLate = new Set();
function rememberLate(id) {
  pendingLate.add(id);
  while (pendingLate.size > 200) {
    const oldest = pendingLate.values().next().value;
    pendingLate.delete(oldest);
    // Просто забути означало б відповісти «такої команди не існувало» про
    // команду, яка досі в черзі й виконається — і викликач пішов би її
    // повторювати. Лишаємо чесний вердикт.
    if (!lateResults.has(oldest)) {
      // Наступна гілка /result уже вміє це розрізняти; тут вердикт ставився
      // наосліп і слав людину відкочувати недоторканий файл.
      const at = queue.findIndex(j => j.requestId === oldest);
      if (at !== -1) {
        // Сказати «не виконана» і лишити команду в черзі означає збрехати
        // двічі: плагін підключиться, забере її та виконає, а викликач тим
        // часом повторить правку. Тому спершу знімаємо з черги — тоді
        // «повторювати безпечно» стає правдою. Так само робить прибирання
        // протухлих завдань сорока рядками вище.
        queue.splice(at, 1);
        lateResults.set(oldest, {
          requestId: oldest, ok: false, executed: false,
          error: 'Команду знято з черги через переповнення: плагін її не забирав, ' +
                 'змін у документі немає, повторювати безпечно.'
        });
      } else {
        lateResults.set(oldest, {
          requestId: oldest, ok: false,
          error: 'Стан невідомий: за командою перестали стежити через переповнення. ' +
                 'Перевір документ, перш ніж повторювати.'
        });
      }
    }
    // Стеля потрібна й тут: інакше сховище пізніх відповідей росте на кожному
    // виштовхуванні.
    while (lateResults.size > 200) lateResults.delete(lateResults.keys().next().value);
  }
}
const lateResults = new Map();  // requestId -> відповідь, що прийшла після таймауту
const pollers = [];          // відкриті довгі запити від плагіна
let lastSeen = 0;            // час останнього звернення плагіна
// Опитування черги вміє робити лише плагін. Решта шляхів доступна будь-кому
// з ключем, тож рахувати їх ознакою «плагін живий» означало б брехати.
let lastPoll = 0;
let lastProgress = null;     // {total, done, op} довгої операції, щоб не сидіти наосліп

// Скільки команда може пролежати в черзі, перш ніж її викидати. Без цього
// мутація, кинута в закритий плагін, чекала б вічно і виконалась би тоді,
// коли дизайнер відкриє плагін — можливо, вже на іншому файлі.
const JOB_TTL_MS = envNum('FIGMA_BRIDGE_JOB_TTL', 180000);

function dropStaleJobs(reason) {
  const now = Date.now();
  let dropped = 0;
  for (let i = queue.length - 1; i >= 0; i--) {
    if (reason || now - queue[i].queuedAt > JOB_TTL_MS) {
      const job = queue.splice(i, 1)[0];
      dropped++;
      const verdict = {
        requestId: job.requestId, ok: false, executed: false,
        error: reason || 'Команда протухла в черзі: плагін не забрав її за ' +
               Math.round(JOB_TTL_MS / 1000) + ' с. Виконана НЕ була, повторювати безпечно.'
      };
      const resolve = waiting.get(job.requestId);
      waiting.delete(job.requestId);
      pendingLate.delete(job.requestId);
      if (resolve) resolve(verdict);
      // Якщо на цю команду вже відповіли по таймауту, вердикт треба ЗБЕРЕГТИ:
      // інакше id лишався в підвішених назавжди, і єдиний правильний шлях
      // (забрати результат за номером) відповідав «чекай» про те, що ніколи
      // не виконається.
      else lateResults.set(job.requestId, verdict);
    }
  }
  if (dropped) logLine('викинуто з черги: ' + dropped + (reason ? ' (' + reason + ')' : ' (протухли)'));
  return dropped;
}
// Крок прибирання не має бути більшим за половину життя команди,
// інакше вердикт «протухла» приходить пізніше, ніж його спитають.
setInterval(() => dropStaleJobs(), Math.min(30000, Math.max(1000, JOB_TTL_MS / 2))).unref();

function pump() {
  while (queue.length && pollers.length) {
    const poller = pollers.shift();
    clearTimeout(poller.timer);
    // З'єднання могло вмерти, поки завдання чекало. Віддати роботу в мертвий
    // сокет означає тихо її втратити, тому спершу перевіряємо.
    if (poller.res.writableEnded || poller.res.destroyed) continue;
    const job = queue.shift();
    send(poller.res, 200, job);
  }
}

function send(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    // Не '*': інакше будь-яка відкрита сторінка могла б читати тіла відповідей.
    'Access-Control-Allow-Origin': 'null',
    'Access-Control-Allow-Headers': 'content-type,x-bridge-token',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    // Без цього браузер шле OPTIONS перед КОЖНИМ запитом: 23 529 з 56 649
    // рядків лога (41,5%) це холостий префлайт. У часі копійки, але лог
    // і syscall на кожен похід реальні.
    'Access-Control-Max-Age': '600'
  });
  res.end(body);
}

// Короткий опис великої відповіді, щоб не читати весь файл заради «скільки чого».
// Головне тут — не проковтнути часткову невдачу: у batch і в переліку збережених
// файлів кожен елемент несе свій ok/error, і «половина впала» мусить бути видно
// одразу, а не лише тому, хто відкриє файл руками.
function countFailures(arr) {
  let failed = 0;
  const reasons = [];
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    const bad = item.ok === false || (item.error !== undefined && item.error !== null);
    if (!bad) continue;
    failed++;
    if (reasons.length < 3) reasons.push(String(item.error || 'без пояснення').slice(0, 120));
  }
  return { failed, reasons };
}

function describeArray(arr) {
  const { failed, reasons } = countFailures(arr);
  if (!failed) return arr.length;
  return { total: arr.length, failed, examples: reasons };
}

// Скільки символів відповіді ще не шкода пустити в діалог. Міряємо компактний
// JSON — саме він іде на дріт; pretty на 35-45% більший, і через це відповіді
// на 2700-4000 символів спливали у файл абсолютно даремно.
const BIG_RESPONSE = envNum('FIGMA_BRIDGE_BIG', 4000);

function spillIfBig(data, requestId) {
  const json = JSON.stringify(data);
  if (json.length <= BIG_RESPONSE) return null;
  const path = join(OUT, 'result-' + requestId + '.json');
  // Уже порахований компактний JSON, не друга повна серіалізація тих самих
  // даних у pretty: за коментарем вище він на 35-45% більший, а читають цей
  // файл лише машинно (_unwrap і _collect беруть JSON цілком).
  writeFileSync(path, json);
  return { ok: true, requestId, big: true, path, bytes: json.length, summary: summarize(data) };
}

// Сторож нижче згортає обʼєкти й масиви, але рядок проходив крізь обидві гілки
// цілим. Для format:"tsv" підсумок через це дорівнював самим даним: вони йшли і
// у файл, і в діалог, тобто рівно той шлях, який продається як економний,
// коштував удвічі. Зачіпало find, dump, inventory, contrast, components,
// styles, variables.
const SUMMARY_STR = 400;
function brief(v) {
  return typeof v === 'string' && v.length > SUMMARY_STR
    ? v.slice(0, SUMMARY_STR) + '… (' + v.length + ' символів)'
    : v;
}

function summarize(data) {
  if (Array.isArray(data)) {
    const { failed, reasons } = countFailures(data);
    const out = { type: 'array', length: data.length };
    if (failed) { out.failed = failed; out.examples = reasons; }
    return out;
  }
  if (data && typeof data === 'object') {
    const out = {};
    for (const [key, value] of Object.entries(data)) {
      if (Array.isArray(value)) out[key] = describeArray(value);
      else if (value && typeof value === 'object') {
        out[key] = shrink(value);
      }
      else out[key] = brief(value);
    }
    // Сторож: підсумок, довший за самі дані, це не економія, а подвійна плата.
    // На dump саме так і виходило — усе дерево лежить під одним ключем root.
    const asText = JSON.stringify(out);
    if (asText.length > 1200) {
      const short = {};
      for (const [k, v] of Object.entries(out)) {
        short[k] = (v && typeof v === 'object')
          ? (Array.isArray(v) ? v.length + ' елементів' : Object.keys(v).length + ' полів')
          : brief(v);
      }
      return short;
    }
    return out;
  }
  return { type: typeof data };
}

// Зрізає вкладений об'єкт до огляду: що це і скільки його.
function shrink(value, depth = 0) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return depth >= 1 ? value.length + ' елементів'
                      : { length: value.length, sample: value.slice(0, 2).map(v => shrink(v, depth + 1)) };
  }
  const keys = Object.keys(value);
  const whole = JSON.stringify(value);
  if (whole.length <= 300) return value;
  if (depth >= 1) return keys.length + ' полів';
  const numeric = keys.length > 0 && keys.every(k => typeof value[k] === 'number');
  if (numeric) {
    const ordered = keys.slice().sort((a, b) => value[b] - value[a]);
    const top = {};
    for (const k of ordered.slice(0, 12)) top[k] = value[k];
    return { total: keys.length, top };
  }
  const out = {};
  for (const k of keys.slice(0, 8)) out[k] = shrink(value[k], depth + 1);
  if (keys.length > 8) out['…'] = (keys.length - 8) + ' ще';
  return out;
}


// Стеля на тіло запиту: PNG на 4× з великого макета це десятки мегабайт,
// але без межі один зациклений відправник з'їв би всю пам'ять процесу.
const MAX_BODY = envNum('FIGMA_BRIDGE_MAX_BODY', 200 * 1024 * 1024);

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) {
        // Спершу відмова з поясненням, і лише потім розрив: інакше клієнт
        // бачить обірване з'єднання і не знає причини.
        const mb = MAX_BODY / 1048576;
        reject(new Error('Тіло запиту більше за ' +
                         (mb >= 1 ? Math.round(mb) + ' МБ' : Math.round(MAX_BODY / 1024) + ' КБ')));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  // Видно, хто саме стукає: без цього неможливо зрозуміти, чи запит від плагіна
  // взагалі дійшов, чи його відрізала Figma на своєму боці.
  // `quiet`: рядок доступу йде лише у файл. 79% обсягу лога це холостий пульс
  // GET /poll кожні 25 с, і дублювати його у stdout означає ростити bridge.log
  // на 0,74 МБ/год повз будь-яку ротацію.
  logLine(req.method + ' ' + url.pathname +
          '  origin=' + (req.headers.origin === undefined ? '(немає)' : req.headers.origin), true);

  // Хост підробити зі сторінки не можна, на відміну від Origin.
  if (!hostAllowed(req)) {
    send(res, 403, { ok: false, error: 'Заборонено: місток слухає лише локальну адресу' });
    return;
  }

  // Сторінка з чужого домену сюди не потрапить.
  if (!originAllowed(req)) {
    send(res, 403, { ok: false, error: 'Заборонено: запит із зовнішнього походження ' + req.headers.origin });
    return;
  }

  // Preflight пропускаємо аж ПІСЛЯ перевірок походження: інакше чужий домен
  // діставав би «так» ще до того, як його відсічуть.
  if (req.method === 'OPTIONS') { send(res, 200, {}); return; }

  // Ключ обов'язковий скрізь, крім перевірки стану.
  if (url.pathname !== '/health' && !tokenOk(req)) {
    send(res, 401, { ok: false, error: 'Немає або невірний x-bridge-token. ' +
                                       'Ключ лежить у файлі .bridge-token у теці out поруч із містком.' });
    return;
  }

  // --- службове ---
  if (url.pathname === '/health') {
    // Двобічний виклик. Плагін не може просто попросити підпис: тоді місток
    // став би оракулом, який підписує будь-що будь-кому. І не може прикласти
    // сирий ключ: тоді він віддав би його першому, хто відповів на порту.
    // Тому плагін сам доводить знання ключа підписом свого числа, і лише у
    // відповідь отримує зустрічний доказ.
    const nonce = url.searchParams.get('nonce');
    const claim = url.searchParams.get('claim');
    const proves = nonce && claim &&
      claim === createHmac('sha256', TOKEN).update(String(nonce)).digest('hex');
    // Плагін висить на довгому /poll до 25 с, тому «мовчання» саме по собі нічого
    // не означає. Підключеним вважаємо, якщо зараз є відкритий запит від нього
    // або він озивався в межах повного циклу опитування із запасом.
    // Без ключа віддаємо лише те, що потрібно, аби зрозуміти «місток живий».
    // Стан черги й назва поточної операції це відомості про роботу користувача,
    // а сторінка з пісочного iframe шле Origin: null і проходить перевірку.
    if (!tokenOk(req)) {
      // Зустрічний доказ прив'язаний і до порту (щоб сусідній процес не
      // переказав запит справжньому містку), і до самого числа.
      const answer = { ok: true, service: 'figma-bridge', up: true };
      if (proves) {
        answer.proof = createHmac('sha256', TOKEN)
          .update(String(nonce) + '|' + PORT + '|назустріч').digest('hex');
      }
      send(res, 200, answer);
      return;
    }
    send(res, 200, {
      ok: true,
      // Підпис, за яким плагін упізнає саме цей місток. Без нього він
      // залатався б на будь-який локальний слухач, що відповів 200, і
      // віддав би йому ключ доступу до відкритого файлу.
      service: 'figma-bridge',
      // Підпис рахується від ключа, тож підробити його, не знаючи ключа, не вийде.
      // Підписуємо nonce РАЗОМ із портом, на який стукали: інакше сторонній
      // процес на сусідньому порту просто перекаже запит справжньому містку,
      // поверне його підпис і забере ключ. З портом такий підпис не зійдеться.
      proof: nonce
        ? createHmac('sha256', TOKEN)
            .update(String(nonce) + '|' + PORT + (proves ? '|назустріч' : '')).digest('hex')
        : undefined,
      pluginConnected: pollers.length > 0 || (Date.now() - lastPoll < POLL_TIMEOUT_MS + 15000),
      openPolls: pollers.length,
      lastSeenMsAgo: lastSeen ? Date.now() - lastSeen : null,
      queued: queue.length,
      waiting: waiting.size,
      // Прогрес, що приїхав після результату, лишався б висіти назавжди
      // фантомною «операцією в роботі».
      progress: (lastProgress && Date.now() - lastProgress.at < 15000) ? lastProgress : null,
      late: lateResults.size,
      out: OUT
    });
    return;
  }

  // --- плагін питає, чи є для нього робота ---
  if (url.pathname === '/poll') {
    lastSeen = Date.now();
    lastPoll = lastSeen;
    if (queue.length) { send(res, 200, queue.shift()); return; }
    const poller = { res, timer: null };
    const forget = () => {
      const i = pollers.indexOf(poller);
      if (i !== -1) pollers.splice(i, 1);
    };
    poller.timer = setTimeout(() => {
      forget();
      send(res, 200, {});          // порожньо — плагін просто спитає ще раз
    }, POLL_TIMEOUT_MS);
    // Вікно плагіна закрили або Figma приспала iframe: без цього мертвий
    // поллер лишався б у списку і pump() віддав би йому роботу в нікуди.
    res.on('close', () => { clearTimeout(poller.timer); forget(); });
    pollers.push(poller);
    return;
  }

  // --- плагін повертає результат ---
  // Плагін доповідає, скільки з-під операцій batch уже зроблено.
  if (url.pathname === '/progress' && req.method === 'POST') {
    lastSeen = Date.now();
    const raw = JSON.parse((await readBody(req)).toString('utf8'));
    // Приймаємо лише очікувану форму: інакше figma_status спіткнеться на
    // h.progress.done, а в /health лежатиме будь-що, що встигло надійти.
    lastProgress = (raw && typeof raw === 'object' && typeof raw.total === 'number' &&
                    typeof raw.done === 'number')
      ? { total: raw.total, done: raw.done, op: String(raw.op || ''), at: Date.now() }
      : null;
    send(res, 200, { ok: true });
    return;
  }

  if (url.pathname === '/result' && req.method === 'POST') {
    lastSeen = Date.now();
    lastProgress = null;
    const body = JSON.parse((await readBody(req)).toString('utf8'));
    const resolve = waiting.get(body.requestId);
    if (resolve) {
      waiting.delete(body.requestId);
      pendingLate.delete(body.requestId);
      resolve(body);
    } else {
      // Відповідь на команду, за якою вже перестали чекати — зберігаємо,
      // щоб дорога робота не пропала намарне.
      lateResults.set(body.requestId, body);
      pendingLate.delete(body.requestId);
      // Те саме і тут: мовчазне забуття гірше за чесне «стан невідомий».
      if (lateResults.size > 200) lateResults.delete(lateResults.keys().next().value);
      logLine('запізніла відповідь на ' + body.requestId + ' збережена');
    }
    send(res, 200, { ok: true });
    return;
  }

  // --- забрати відповідь, що прийшла після таймауту ---
  if (url.pathname.startsWith('/result/') && req.method === 'GET') {
    const id = url.pathname.slice('/result/'.length);
    // Питають саме зараз — тож і перевіримо саме зараз, не чекаючи таймера.
    dropStaleJobs();
    if (lateResults.has(id)) {
      const body = lateResults.get(id);
      // Викидаємо ПІСЛЯ того, як відповідь пішла цілком. Раніше запис зникав
      // до відправки, тож обрив між res.end() і читанням клієнта губив
      // результат назавжди: повторний GET давав 404, а для малих відповідей
      // вони не лежать більше ніде.
      res.on('finish', () => lateResults.delete(id));
      // Без цього довга інвентаризація на десятки кілобайт приїжджала в
      // контекст цілком — дірка рівно в тому механізмі, який мав його берегти.
      if (body.ok && body.data !== undefined) {
        const spilled = spillIfBig(body.data, id);
        if (spilled) { send(res, 200, spilled); return; }
      }
      send(res, 200, body);
    } else if (pendingLate.has(id) || waiting.has(id)) {
      // Якщо завдання ДОСІ в черзі, плагін його навіть не бачив. Казати
      // «частина змін могла застосуватись» означає слати людину відкочувати
      // недоторканий файл.
      if (queue.some(j => j.requestId === id)) {
        send(res, 202, { ok: false, pending: true, executed: false,
                         error: 'Команда ще чекає в черзі, плагін її не забирав. ' +
                                'Змін у документі поки немає.' });
        return;
      }
      const alive = pollers.length > 0 || (Date.now() - lastPoll < POLL_TIMEOUT_MS + 15000);
      if (alive) {
        send(res, 202, { ok: false, pending: true, error: 'Ще виконується' });
      } else {
        // Плагін відпав, поки команда була в роботі. Казати «виконується»
        // означає обіцяти відповідь, якої вже не буде: частина правок могла
        // застосуватись, і про це треба знати, а не чекати далі.
        send(res, 200, {
          ok: false, requestId: id,
          // Останній відомий лічильник — найцінніша підказка в цю мить:
          // «17 з 40» звужує пошук набагато краще за «невідомо».
          progress: lastProgress || undefined,
          error: 'Плагін відпав, поки команда виконувалась. Стан невідомий: ' +
                 'частина змін могла застосуватись' +
                 (lastProgress ? ' (останнє відоме: ' + lastProgress.done + ' з ' +
                                 lastProgress.total + ' у ' + lastProgress.op + ')' : '') +
                 '. Перевір документ або відкоти до точки відновлення. ' +
                 'НЕ повторюй команду наосліп.'
        });
      }
    } else {
      send(res, 404, { ok: false, error: 'Немає такої команди' });
    }
    return;
  }

  // --- плагін віддає бінарний файл (експорт картинок) ---
  if (url.pathname === '/file' && req.method === 'POST') {
    lastSeen = Date.now();
    let name = (url.searchParams.get('name') || 'file.bin').replace(/[\/\\]/g, '_');
    // Ім'я з крапки на початку дозволяло перезаписати .bridge-token, а без
    // білого списку розширень — будь-що інше в теці.
    name = name.replace(/^\.+/, '_');
    if (!/\.(png|jpe?g|svg|pdf|zip|json|txt|css|scss|js|ts|md|tsv|csv)$/i.test(name)) {
      send(res, 400, { ok: false, error: 'Недозволене розширення файлу: ' + name });
      return;
    }
    const buf = await readBody(req);
    let path = join(OUT, name);
    let renamedFrom = null;
    // Дедуплікація всередині одного експорту вже є, але другий запуск на тій
    // самій сторінці мовчки затирав перший. Втрату помічають уже після здачі.
    // Без /i на регістронечутливій файловій системі «RESULT-….JSON»
    // перезаписував збережену велику відповідь.
    // snapshot-*.png прибирається через тиждень, тож експорт шару з такою
    // назвою тихо зникав би. Резерв мусить збігатися з тим, що чистить sweepOut.
    // Знімки плагін називає saме snapshot-<ім'я>.png, тож резервувати цей
    // префікс означало відхиляти власні файли: figma_see падав цілком.
    // Службові імена містка мають власний, ні з чим не змішуваний префікс.
    if (/^(result|error|partial)-.*\.(json|txt)$/i.test(name)) {
      send(res, 400, { ok: false, error: 'Це імʼя зарезервоване містком: ' + name });
      return;
    }
    if (existsSync(path) && url.searchParams.get('overwrite') !== '1') {
      const dot = name.lastIndexOf('.');
      const base = dot > 0 ? name.slice(0, dot) : name;
      const ext = dot > 0 ? name.slice(dot) : '';
      let n = 2;
      while (existsSync(join(OUT, base + '-' + n + ext)) && n < 1000) n++;
      renamedFrom = name;
      name = base + '-' + n + ext;
      path = join(OUT, name);
    }
    writeFileSync(path, buf);
    const info = { ok: true, path, bytes: buf.length };
    if (renamedFrom) info.renamedFrom = renamedFrom;
    send(res, 200, info);
    return;
  }

  // --- я кладу команду і чекаю на відповідь ---
  if (url.pathname === '/exec' && req.method === 'POST') {
    const op = JSON.parse((await readBody(req)).toString('utf8'));
    const requestId = makeRequestId(nextId++);
    // Саме в такому порядку: інакше requestId з тіла запиту перекриває
    // згенерований, і чужа команда в роботі розв'язується цим результатом.
    const job = Object.assign({}, op, { requestId });

    // Довга команда (великий експорт, batch на сотні правок) може не встигнути
    // за таймаут. Раніше запис просто викидався, і коли плагін таки відповідав,
    // результат летів у нікуди — а викликач бачив хибне «не відповів».
    // Тепер очікувач лишається, а відповідь можна забрати пізніше за номером.
    const answer = new Promise(resolve => {
      waiting.set(requestId, resolve);
      setTimeout(() => {
        if (!waiting.has(requestId)) return;
        // Знімаємо очікувача: інакше пізня відповідь потрапить у вже
        // вирішений проміс і тихо пропаде замість того, щоб зберегтись.
        waiting.delete(requestId);
        rememberLate(requestId);
        resolve({
          requestId, ok: false, pending: true,
          error: 'Плагін ще не відповів за ' + Math.round(EXEC_TIMEOUT_MS / 1000) +
                 ' с. Команда лишається в роботі — забери результат: GET /result/' +
                 requestId + ' , або перевір /health.'
        });
      }, EXEC_TIMEOUT_MS);
    });

    job.queuedAt = Date.now();
    queue.push(job);
    pump();

    let result = await answer;

    // Великі відповіді не тягнемо в консоль: кладемо у файл, віддаємо шлях і підсумок.
    // Підсумок рахуємо тут, а не в плагіні: плагін віддає сирі дані й нічого не знає
    // про те, що відповідь завелика.
    // Перелік того, що встигло змінитись, буває більшим за саму помилку:
    // на чотирьохстах вузлах це десятки кілобайт просто в діалог. Кладемо у
    // файл, лишаючи в відповіді підсумок і кілька перших рядків.
    if (result.partial !== undefined) {
      const asText = JSON.stringify(result.partial);
      if (asText.length > BIG_RESPONSE) {
        const path = join(OUT, 'partial-' + requestId + '.json');
        writeFileSync(path, JSON.stringify(result.partial, null, 2));
        result = Object.assign({}, result, {
          partial: summarize(result.partial),
          partialPath: path, partialBytes: asText.length
        });
      }
    }

    if (result.ok && result.data !== undefined) {
      const spilled = spillIfBig(result.data, requestId);
      if (spilled) { send(res, 200, spilled); return; }
    } else if (result.error && String(result.error).length > BIG_RESPONSE) {
      // Довгий текст помилки так само з'їдає контекст. Лишаємо початок,
      // де майже завжди і лежить причина, решту кладемо у файл.
      const path = join(OUT, 'error-' + requestId + '.txt');
      writeFileSync(path, String(result.error));
      send(res, 200, Object.assign({}, result, {
        error: String(result.error).slice(0, 1500) + '\n…текст обрізано, повністю: ' + path,
        big: true, path
      }));
      return;
    }
    send(res, 200, result);
    return;
  }

  send(res, 404, { ok: false, error: 'not found' });
}

// Одна погана відповідь або переповнений диск не повинні валити місток разом
// із чергою команд, тому обробник загорнутий, а процес має останній запобіжник.
const server = http.createServer((req, res) => {
  handle(req, res).catch(err => {
    logLine('ПОМИЛКА ' + req.url + ': ' + (err && err.message ? err.message : err));
    try { send(res, 500, { ok: false, error: String(err && err.message ? err.message : err) }); } catch {}
  });
});

process.on('uncaughtException', err => logLine('НЕПЕРЕХОПЛЕНО: ' + (err && err.stack ? err.stack : err)));
process.on('unhandledRejection', err => logLine('ВІДХИЛЕНО: ' + (err && err.stack ? err.stack : err)));

// Без цього зайнятий порт давав рядок у лог і код виходу НУЛЬ: скрипт, що
// стартує місток і дивиться на код, бачив успіх при мертвому містку. А
// маніфест дозволяє чотири порти саме на випадок зайнятого — тобто це штатна
// ситуація, а не рідкість.
server.on('error', err => {
  if (err && err.code === 'EADDRINUSE') {
    console.error('Порт ' + PORT + ' зайнятий. Або місток уже працює, ' +
                  'або постав інший через FIGMA_BRIDGE_PORT (і впиши його в manifest.json).');
  } else {
    console.error('Місток не піднявся: ' + (err && err.message ? err.message : err));
  }
  process.exit(1);
});

// macOS резолвить localhost СПЕРШУ в ::1, а вікно плагіна стукає саме на
// localhost (маніфест Figma не приймає IP-адрес). Слухаючи лише 127.0.0.1,
// місток був недосяжний для плагіна: з'єднання не встановлювалось узагалі,
// і в лозі не лишалось навіть сліду спроби.
const server6 = http.createServer((req, res) => {
  handle(req, res).catch(err => {
    logLine('ПОМИЛКА ' + req.url + ': ' + (err && err.message ? err.message : err));
    try { send(res, 500, { ok: false, error: String(err && err.message ? err.message : err) }); } catch {}
  });
});
server6.on('error', err => {
  if (err && err.code === 'EADDRINUSE') {
    // Плагін стукає саме на localhost, який резолвиться в ::1 першим. Якщо
    // там сидить хтось інший, мовчазне «лишаюсь на 127.0.0.1» означає, що
    // плагін піде до нього, а ми не дізнаємось.
    console.error('Порт ' + PORT + ' на IPv6-петлі [::1] зайнятий іншим процесом. ' +
                  'Плагін стукає на localhost і потрапив би саме туди. Звільни порт.');
    process.exit(1);
  }
  logLine('IPv6-петля недоступна (' + (err && err.code) + '), лишаюсь на 127.0.0.1');
});
server6.listen(PORT, '::1', () => {
  logLine('місток слухає також http://[::1]:' + PORT);
});

const KEEP_DAYS = envNum('FIGMA_BRIDGE_KEEP_DAYS', 7);
// Прибирання лише при старті означає, що місток, піднятий на тиждень, не
// прибирає нічого: цей був піднятий 11.09, і останнє прибирання сталось за
// 2,6 доби до заміру. Кожні 6 годин, і `unref`, щоб таймер не тримав процес.
setInterval(() => {
  const n = sweepOut(KEEP_DAYS);
  if (n) logLine('прибрано старих файлів: ' + n);
}, 6 * 3600 * 1000).unref();

server.listen(PORT, '127.0.0.1', () => {
  const swept = sweepOut(KEEP_DAYS);
  logLine('місток слухає http://127.0.0.1:' + PORT + '  сесія ' + SESSION +
          (swept ? '  прибрано старих файлів: ' + swept : ''));
  console.log('файли складаються в ' + OUT);
  console.log('ключ у ' + TOKEN_FILE);
});
