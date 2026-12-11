#!/usr/bin/env node
// MCP-обгортка над містком: дає підключити Figma Bridge як звичайний
// MCP-сервер, а не смикати його через термінал.
//
// Підключення (.mcp.json або налаштування клієнта):
//   { "mcpServers": { "figma": { "command": "node",
//     "args": ["/абсолютний/шлях/до/figma-bridge/mcp-server.mjs"] } } }
//
// Транспорт stdio: одне повідомлення JSON-RPC на рядок.
//
// Інструменти розділені за рівнем ризику навмисно. Дозволи в клієнті
// видаються на ІМʼЯ інструмента, тож один спільний туль означав би або
// підтвердження на кожне читання, або мовчазний дозвіл на видалення вузлів.

import { readFileSync, readdirSync, existsSync, statSync, realpathSync } from 'node:fs';
import { join, dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';

const HERE = dirname(fileURLToPath(import.meta.url));
// Та сама перевірка, що й у містку: інакше половинки розійдуться на
// FIGMA_BRIDGE_PORT=off і MCP шукатиме місток не там, де він слухає.
const rawPort = Number(process.env.FIGMA_BRIDGE_PORT);
const PORT = Number.isFinite(rawPort) && rawPort > 0 ? rawPort : 8787;
const BASE = `http://127.0.0.1:${PORT}`;
// Та сама тека, що й у містка: тести підставляють свою через оточення.
const OUT_DIR = process.env.FIGMA_BRIDGE_OUT || join(HERE, 'out');
const TOKEN_FILE = join(OUT_DIR, '.bridge-token');
const DICT_DIR = process.env.FIGMA_BRIDGE_DICTS || join(HERE, 'dicts');
const BRIDGE = join(HERE, 'bridge.mjs');

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Сигнатури форматів, які приймає figma.createImage.
function isImageBytes(buf) {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]))) return true;
  if (buf.length >= 3 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return true;
  if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.subarray(0, 6).toString('latin1'))) return true;
  return false;
}

function token() {
  if (process.env.FIGMA_BRIDGE_TOKEN) return process.env.FIGMA_BRIDGE_TOKEN;
  try { return readFileSync(TOKEN_FILE, 'utf8').trim(); } catch { return ''; }
}

// Словники локалізації живуть окремими файлами, щоб інструмент не знав
// нічого про конкретного клієнта.
function loadDict(name, lang) {
  // Назва приходить з дроту: без перевірки меж «../..» витягав би сторонній
  // файл, вміст якого поїхав би просто в чужий документ.
  const path = join(DICT_DIR, name + '.json');
  if (!resolve(path).startsWith(resolve(DICT_DIR) + sep)) {
    throw new Error('Словник «' + name + '» лежить поза текою словників');
  }
  const cfg = JSON.parse(readFileSync(path, 'utf8'));
  const langs = cfg.languages || {};
  if (!lang) throw new Error('Вкажи мову. У словнику «' + name + '» є: ' + Object.keys(langs).join(', '));
  if (!langs[lang]) throw new Error('У словнику «' + name + '» немає мови ' + lang +
                                    '. Є: ' + Object.keys(langs).join(', '));
  return { dict: langs[lang], exclude: cfg.exclude };
}

function knownDicts() {
  try { return readdirSync(DICT_DIR).filter(f => f.endsWith('.json')).map(f => f.replace('.json', '')); }
  catch { return []; }
}

// ---------------------------------------------------------------- місток

// Те саме взаємне рукостискання, що й у вікні плагіна. Раніше обгортка
// вважала містком усе, що відповіло JSON-ом на /health, і віддавала ключ
// разом із тілом команди першому, хто зайняв порт. Запобіжник був збудований
// лише з одного боку каналу.
let handshaken = false;
async function proveBridge(timeoutMs = 1500) {
  const key = token();
  if (!key) throw new Error('Немає ключа містка: запусти bridge.mjs, він створить out/.bridge-token');
  const nonce = randomBytes(16).toString('hex') + '-' + Date.now();
  const claim = createHmac('sha256', key).update(nonce).digest('hex');
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  let body;
  try {
    const res = await fetch(BASE + '/health?nonce=' + encodeURIComponent(nonce) +
                            '&claim=' + encodeURIComponent(claim), { signal: ctrl.signal });
    body = await res.json();
  } finally { clearTimeout(t); }
  const want = createHmac('sha256', key).update(nonce + '|' + PORT + '|назустріч').digest('hex');
  if (!body || body.service !== 'figma-bridge' || body.proof !== want) {
    // Це не «містка немає»: хтось відповідає і не доводить, що знає ключ.
    // Піднімати свій на зайнятому порту марно, а мовчати небезпечно.
    const err = new Error('На порту ' + PORT + ' відповідає не наш місток: він не довів, ' +
                          'що знає ключ. Ключ і команду туди не надсилаю. ' +
                          'Звільни порт або постав інший через FIGMA_BRIDGE_PORT.');
    err.impostor = true;
    throw err;
  }
  handshaken = true;
  // Доказ отримано — тепер можна питати повний стан із ключем.
  const res2 = await fetch(BASE + '/health', { headers: { 'x-bridge-token': key } });
  return res2.json();
}

async function health(timeoutMs = 1500) {
  // Спершу доводимо одне одному знання ключа, і лише тоді ходимо з ним.
  if (!handshaken) return proveBridge(timeoutMs);
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(BASE + '/health',
                            { signal: ctrl.signal, headers: { 'x-bridge-token': token() } });
    return await res.json();
  } finally { clearTimeout(t); }
}

// Три кроки налаштування замість одного були головною причиною не відкривати
// інструмент. Місток піднімаємо самі, якщо порт мовчить.
// Одна спроба підйому на процес, спільна для всіх паралельних викликів:
// без цього три одночасні команди давали дві хибні відмови «підніми вручну»,
// поки місток саме піднімався.
let starting = null;
async function ensureBridge() {
  try { return await health(); }
  catch (e) {
    // «Не відповідає» і «відповідає чужий» це різні ситуації: у другій
    // піднімати власний місток на зайнятому порту немає сенсу.
    if (e && e.impostor) throw e;
  }
  if (!existsSync(BRIDGE)) throw new Error('Не знайшов bridge.mjs за шляхом ' + BRIDGE);
  if (!starting) starting = startBridge();
  return starting;
}

async function startBridge() {
  handshaken = false;
  let why = '';
  const child = spawn(process.execPath, [BRIDGE], { detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
  // Причину падіння читаємо, а не ковтаємо: найчастіша з них — зайнятий порт,
  // і без неї модель бачить безпорадне «запусти вручну».
  child.stderr.on('data', d => { why += d.toString(); });
  child.unref();
  for (let i = 0; i < 40; i++) {
    await sleep(150);
    try { return await health(); } catch {}
  }
  starting = null;
  throw new Error('Місток не піднявся' + (why ? ': ' + why.trim().slice(0, 300) : '') +
                  '. Спробуй вручну: node ' + BRIDGE);
}

// Де ми зараз. Питаємо плагін один раз і оновлюємо після кожного usePage:
// щоразу ходити по це означало б подвоїти кількість круго-обігів.
let known = null;
async function currentContext() {
  if (known) return known;
  try {
    const res = await callBridge({ op: 'ping' });
    if (res && res.ok && res.data) known = { file: res.data.file, page: res.data.page };
  } catch { known = null; }
  return known;
}

async function callBridge(op) {
  const h = await ensureBridge();
  // Без цього кожна команда при закритому плагіні чекала б повний таймаут
  // виконання замість того, щоб одразу сказати, що робити.
  if (!h.pluginConnected) {
    throw new Error('Плагін не на зв\'язку. Відкрий у Figma: Plugins → Development → Figma Bridge. ' +
                    'Місток працює, у черзі: ' + h.queued + '.');
  }
  const res = await fetch(BASE + '/exec', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-bridge-token': token() },
    body: JSON.stringify(op)
  });
  if (res.status === 401) throw new Error('Місток не прийняв ключ. Перезапусти bridge.mjs.');
  return res.json();
}

// ---------------------------------------------------------------- групи операцій

const READ_OPS = ['ping', 'ops', 'pages', 'selection', 'find', 'get', 'tree', 'dump', 'inventory',
                  'components', 'componentProps', 'styles', 'variables', 'libraryVariables',
                  'imageInfo', 'getPluginData', 'verifyText', 'getReactions', 'contrast'];

const WRITE_OPS = ['usePage', 'createPage', 'setSelection', 'setText', 'setTexts', 'setFontSize',
                   'setFont', 'setProp', 'setProps', 'resize', 'setFill', 'setStroke', 'create',
                   'clone', 'remove', 'reparent', 'setAutoLayout', 'setEffects', 'order', 'group',
                   'ungroup', 'align', 'distribute', 'createInstance', 'createComponent',
                   'combineAsVariants', 'setComponentProps', 'detach', 'resetOverrides',
                   'swapComponent', 'createStyle', 'applyStyle', 'createVariableCollection',
                   'createVariable', 'setVariable', 'bindVariable', 'addMode', 'setNodeMode',
                   'importVariable', 'importComponent', 'setReactions', 'importSvg', 'flatten',
                   'aliasVariable', 'setCodeSyntax',
                   'booleanOp', 'outlineStroke', 'setImage', 'setPluginData', 'checkpoint'];

const LOCALIZE_OPS = ['replaceText', 'verifyText', 'replaceAndVerify'];

const OPS_HINT =
  'Точний перелік операцій з параметрами: figma_read з op:"ops" (додай full:true для пояснень). ' +
  'До будь-якої операції можна додати expectFile / expectPage — команда не виконається, ' +
  'якщо відкрито не той файл чи сторінку.';

const TOOLS = [
  {
    name: 'figma_read',
    description:
      'Прочитати відкритий файл Figma: структура, вузли, тексти, стилі, змінні, компоненти. ' +
      'Нічого не змінює.\n' +
      'Операції: ping, ops, pages, selection, find, get, tree, dump, inventory, components, ' +
      'componentProps, styles, variables, libraryVariables, imageInfo, getPluginData, verifyText.\n' +
      'dump віддає піддерево з layout, кольорами, типографікою і токенами — усе, що треба, ' +
      'щоб відтворити макет у коді, за один похід замість tree плюс get на кожен вузол.\n' +
      'find уміє агрегувати: countBy:"fill" віддасть розподіл кольорів замість сотень id — ' +
      'саме так дешево робиться аудит.\n' +
      'contrast перевіряє читабельність тексту за WCAG і типово віддає лише те, що не ' +
      'проходить: питання «де тут нечитабельно» інакше закривається скріншотом і оком.\n' +
      'Економія: у find/get/inventory вказуй fields і limit. inventory за замовчуванням віддає ' +
      'зведення — подробиці по кожному шару треба попросити через detail:true. ' +
      'find шукає на поточній сторінці; scope:"file" по всьому файлу, withinId у піддереві. ' +
      'Для аудиту дизайн-системи у find є фільтри bound, hasStyle, detached, fillEquals.\n' + OPS_HINT,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: READ_OPS, description: 'Назва операції' },
        params: { type: 'object', description: 'Параметри операції', additionalProperties: true }
      },
      required: ['op']
    }
  },
  {
    name: 'figma_write',
    description:
      'Змінити відкритий файл Figma: текст, властивості, кольори, автолейаут, структура, ' +
      'компоненти, стилі, змінні, вектор.\n' +
      'Перед першою правкою за сесію плагін сам ставить точку відновлення в історії версій.\n' +
      'Багато операцій приймають ids[] замість id — та сама правка на десятках вузлів ' +
      'за один похід, із підсумком замість луни. Точний перелік: op:"ops" (там, де в ' +
      'сигнатурі стоїть id|ids[]). Для різного тексту в різні шари є setTexts{items}.\n' +
      'Масовий шлях пропускає замкнені й приховані шари і спиняється, якщо частина ' +
      'вузлів не піддалась.\n' +
      'setImage приймає path — шлях до файлу на диску; місток прочитає його сам, ' +
      'і мегабайтний PNG не поїде через діалог у base64.\n' +
      'Обережно: setFill без index замінює ВЕСЬ стек заливок, setEffects з порожнім списком ' +
      'знімає всі тіні.\n' + OPS_HINT,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: WRITE_OPS, description: 'Назва операції' },
        params: { type: 'object', description: 'Параметри операції', additionalProperties: true }
      },
      required: ['op']
    }
  },
  {
    name: 'figma_localize',
    description:
      'Масова заміна тексту за словником з приймальним контролем.\n' +
      'dict можна вказати назвою файлу словника (' + (knownDicts().join(', ') || 'словників поки немає') +
      ') разом з lang, або передати об\'єктом {оригінал: переклад}.\n' +
      'replaceAndVerify робить обидва кроки за один похід і окремо повідомляє про знахідки ' +
      'ПОЗА обсягом заміни — саме там ховається хибне «чисто».\n' +
      'Замкнені й приховані шари пропускаються; шари зі змішаним стилем ідуть у needsManual, ' +
      'бо заміна там їде візуально.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: LOCALIZE_OPS, description: 'replaceText | verifyText | replaceAndVerify' },
        params: { type: 'object', description: 'dict, lang, exclude, dryRun, fit, allowMixed', additionalProperties: true }
      },
      required: ['op']
    }
  },
  {
    name: 'figma_export',
    description:
      'Вивантажити макети на диск (PNG/JPG/SVG/PDF). Файли не потрапляють у діалог — ' +
      'у відповіді лише кількість і шляхи. Для десятків макетів додай zip:true: буде ' +
      'один архів замість купи файлів. Повний перелік вивантаженого — listing:true.\n' +
      'exportTokens збирає змінні файлу в css / scss / tailwind / dtcg і кладе файлом: ' +
      'переказувати сотні токенів діалогом коштувало б тисячі токенів контексту.\n' +
      'Щоб ПОДИВИТИСЬ на макет, а не зберегти його, є окремий інструмент figma_see.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['export', 'snapshot', 'exportTokens'] },
        params: { type: 'object', description: 'scale, format, ids, match, prefix, exclude, zip, zipName, listing', additionalProperties: true }
      },
      required: ['op']
    }
  },
  {
    name: 'figma_batch',
    description:
      'Кілька команд за один похід до плагіна. Головний засіб економії: сорок правок ' +
      'коштують один круго-обіг замість сорока.\n' +
      'За замовчуванням спиняється на першій помилці і каже, скільки лишилось невиконаним. ' +
      'quiet:true повертає лише підсумок замість луни кожної операції.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        ops: { type: 'array', items: { type: 'object', additionalProperties: true },
               description: 'Список команд у форматі {op, ...параметри}' },
        quiet: { type: 'boolean', description: 'Повернути лише підсумок' },
        continueOnError: { type: 'boolean', description: 'Не спинятись на помилці' }
      },
      required: ['ops']
    }
  },
  {
    name: 'figma_call',
    description:
      'Будь-що з Figma Plugin API за рядковим шляхом — коли потрібної операції немає в реєстрі. ' +
      'Знімає стелю набору операцій.\n' +
      'Приклади: {"path":"figma.currentPage.name"}; {"path":"figma.createRectangle","args":[]}; ' +
      '{"on":"1:23","path":"setPluginData","args":["k","v"]}; {"on":"1:23","path":"opacity","set":0.5}.\n' +
      'Вузол в аргументах передається як {"$node":"1:23"}, змінна як {"$var":"..."}, стиль як {"$style":"..."}.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Шлях через крапку, напр. figma.currentPage.findAll' },
        on: { type: 'string', description: 'id вузла, або "page" / "root" / "figma"' },
        args: { type: 'array', items: {}, description: 'Аргументи виклику' },
        set: { description: 'Нове значення властивості замість виклику' },
        full: { type: 'boolean', description: 'Повний опис вузлів у відповіді' }
      },
      required: ['path']
    }
  },
  {
    name: 'figma_see',
    description:
      'Подивитись на макет: робить PNG вузла (або поточної сторінки) і повертає ' +
      'КАРТИНКУ в діалог, а не шлях до файлу.\n' +
      'Без id бере виділений вузол — цілу сторінку зняти не можна, у Figma немає ' +
      'такої операції.\n' +
      'Потрібно там, де перевірка текстом не працює: чи не наліз переклад на сусідній ' +
      'елемент, чи не намалювала Figma порожній прямокутник замість діакритики, ' +
      'чи не поїхала верстка після масової правки.\n' +
      'Коштує приблизно як дамп того ж екрана, а відповідає на питання, на які ' +
      'дамп не відповідає взагалі. Для орієнтування в структурі однаково бери ' +
      'figma_read: там дешевше і точніше.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Вузол; без нього — те, що виділено в Figma' },
        maxSize: { type: 'number', description: 'Довша сторона в пікселях, типово 900' }
      }
    }
  },
  {
    name: 'figma_status',
    description: 'Стан містка і плагіна: чи піднятий сервер, чи плагін на зв\'язку, скільки команд у черзі.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'figma_result',
    description:
      'Забрати відповідь на команду, яка не встигла за таймаут. Коли інструмент повернув ' +
      '«ще виконується» з номером команди — це єдиний правильний шлях. ' +
      'НЕ повторюй саму команду: вона могла вже застосуватись.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: { requestId: { type: 'string', description: 'Номер команди з попередньої відповіді' } },
      required: ['requestId']
    }
  }
];

// Будуємо з ТИХ САМИХ схем, що бачить клієнт: два окремі переліки вже одного
// разу розійшлись, і нова операція виявилась недосяжною через єдиний робочий
// інтерфейс, лишаючись при цьому в описі інструмента.
const TOOL_OPS = {};
for (const tool of TOOLS) {
  const en = tool.inputSchema && tool.inputSchema.properties &&
             tool.inputSchema.properties.op && tool.inputSchema.properties.op.enum;
  if (en) TOOL_OPS[tool.name] = en;
}

// ---------------------------------------------------------------- виконання

function formatOut(out) {
  if (out.big) {
    return 'Відповідь завелика для діалогу, лежить у файлі:\n' + out.path +
           '\nПідсумок: ' + JSON.stringify(out.summary) +
           '\nЧитай його grep-ом або jq, не цілком.';
  }
  // Команда, що не встигла, це НЕ помилка: робота триває, і повтор може
  // застосувати ту саму мутацію вдруге.
  if (out.pending) {
    return 'Команда ще виконується, номер ' + out.requestId + '.\n' +
           'НЕ повторюй її. Забери відповідь інструментом figma_result з цим номером.';
  }
  // Відповідь без ok і без даних це поламаний канал, а не порожній результат:
  // раніше модель бачила рядок «undefined» замість алярму.
  if (!out || typeof out !== 'object') {
    throw new Error('Місток повернув не відповідь: ' + String(out).slice(0, 200));
  }
  if (out.ok === true && out.data === undefined) {
    throw new Error('Місток каже «успіх», але даних немає — схоже, відповідає не він.');
  }
  if (!out.ok) {
    // Після обриву на тридцятому з сорока шарів найважливіше не сам текст
    // помилки, а перелік того, що вже змінилось: без нього неможливо ні
    // продовжити, ні відкотити точково.
    if (out.partial) {
      const err = new Error(out.error || 'Невідома помилка містка');
      err.partial = out.partial;
      throw err;
    }
    throw new Error(out.error || 'Невідома помилка містка');
  }
  return JSON.stringify(out.data);
}

// Запобіжник мусить або стояти, або голосно про себе сказати. Раніше один
// невдалий ping тихо знімав його: currentContext повертав null, блок не
// спрацьовував, і правка йшла без охорони без жодного слова у відповіді.
const unguarded = [];
async function addGuards(op) {
  if (WRITE_OPS.indexOf(op.op) === -1 && LOCALIZE_OPS.indexOf(op.op) === -1 &&
      op.op !== 'batch') return;
  const где = await currentContext();
  if (!где) {
    unguarded.push(op.op);
    return;
  }
  if (op.expectFile === undefined && где.file) op.expectFile = где.file;
  // Сторінку не нав'язуємо операціям, які самі її перемикають.
  if (op.expectPage === undefined && где.page && op.op !== 'usePage' && op.op !== 'createPage') {
    op.expectPage = где.page;
  }
}

async function runTool(name, args) {
  if (name === 'figma_status') {
    try {
      const h = await health();
      const pr = h.progress
        ? ` Виконується ${h.progress.op || '?'}: ${h.progress.done} з ${h.progress.total}.`
        : '';
      return h.pluginConnected
        ? `Місток працює, плагін на зв'язку. У черзі: ${h.queued}, в роботі: ${h.waiting}, ` +
          `запізнілих відповідей: ${h.late}.` + pr
        : `Місток працює, але плагін не на зв'язку. Відкрий плагін Figma Bridge у Figma.`;
    } catch {
      return 'Місток не запущено. Він підніметься сам при першій команді, або: node ' + BRIDGE;
    }
  }

  if (name === 'figma_see') {
    const out = await callBridge({ op: 'snapshot', id: args.id,
                                   maxSize: args.maxSize === undefined ? 900 : args.maxSize });
    if (out.pending) return formatOut(out);
    if (!out.ok) throw new Error(out.error || 'Не вдалось зробити знімок');
    const saved = (out.data && out.data.saved && out.data.saved[0]) || null;
    if (!saved || !saved.path || !existsSync(saved.path)) {
      throw new Error('Знімок не збережено: ' + JSON.stringify(out.data));
    }
    // Шлях приходить у відповіді плагіна. Сьогодні його формує сам місток, але
    // покладатись на це не можна: читання довільного файлу з диска прямо в
    // діалог не має залежати від того, що прийшло по мережі.
    if (!resolve(saved.path).startsWith(resolve(OUT_DIR) + sep)) {
      throw new Error('Знімок лежить поза робочою текою, читати не буду: ' + saved.path);
    }
    const bytes = statSync(saved.path).size;
    // Картинка в контексті коштує дорого, а надто велика ще й не доїде.
    if (bytes > 3 * 1024 * 1024) {
      return 'Знімок завеликий для діалогу (' + Math.round(bytes / 1024) + ' КБ). ' +
             'Зменш maxSize. Файл: ' + saved.path;
    }
    return {
      content: [
        { type: 'image', data: readFileSync(saved.path).toString('base64'), mimeType: 'image/png' },
        { type: 'text', text: 'Знімок ' + (out.data.node || saved.name) + ', також збережено: ' + saved.path }
      ]
    };
  }

  if (name === 'figma_result') {
    await ensureBridge();
    const res = await fetch(BASE + '/result/' + encodeURIComponent(args.requestId),
                            { headers: { 'x-bridge-token': token() } });
    if (res.status === 404) throw new Error('Такої команди немає: вона або вже віддана, або не існувала.');
    if (res.status === 202) {
      // Два різні стани злипались в один: «плагін ще не забирав» означає, що
      // документ не чіпали взагалі, а «виконується» — що вже могли.
      const body = await res.json().catch(() => ({}));
      return body.executed === false
        ? 'Команда ще чекає в черзі — плагін її не забирав, змін у документі немає. ' +
          'Перевір figma_status: можливо, вікно плагіна закрите.'
        : 'Ще виконується. Спробуй за кілька секунд.';
    }
    return formatOut(await res.json());
  }

  // Обидва виходили раніше за блок із запобіжниками, тобто саме масовий шлях
  // і довільний виклик лишались без охорони «той файл, та сторінка».
  if (name === 'figma_batch') {
    const op = { op: 'batch', ops: args.ops || [],
                 quiet: args.quiet, continueOnError: args.continueOnError };
    await addGuards(op);
    return formatOut(await callBridge(op));
  }

  if (name === 'figma_call') {
    const op = { op: 'call', path: args.path, on: args.on,
                 args: args.args, set: args.set, full: args.full };
    // call читання чи мутація залежно від параметрів — питаємо ту саму умову.
    if (args.set !== undefined || args.args !== undefined) {
      const где = await currentContext();
      if (где) {
        if (где.file) op.expectFile = где.file;
        if (где.page) op.expectPage = где.page;
      } else unguarded.push('call');
    }
    return formatOut(await callBridge(op));
  }

  // Картинка, передана через діалог у base64, коштує сотні тисяч символів:
  // мегабайтний PNG це приблизно півмільйона токенів. Місток — звичайний
  // процес Node, тож він може прочитати файл сам, а модель лише називає шлях.
  // Шлях називає агент, а агента можна підбити чужим текстом. Тому з диска
  // їде лише справжня картинка: звичайний файл після розкриття симлінків, з
  // розширенням і першими байтами PNG, JPEG чи GIF. Інакше setImage став би
  // способом винести будь-який файл (ключ, конфіг) у хмарний документ.
  if (args.params && typeof args.params.path === 'string' && args.op === 'setImage') {
    const asked = resolve(args.params.path);
    if (!existsSync(asked)) throw new Error('Немає файлу ' + asked);
    const imgPath = realpathSync(asked);
    const st = statSync(imgPath);
    if (!st.isFile()) throw new Error('Це не файл: ' + imgPath);
    if (!/\.(png|jpe?g|gif)$/i.test(imgPath)) {
      throw new Error('setImage бере з диска лише PNG, JPEG або GIF: ' + imgPath);
    }
    if (st.size > 40 * 1024 * 1024) {
      throw new Error('Картинка більша за 40 МБ (' + Math.round(st.size / 1048576) + ' МБ)');
    }
    const buf = readFileSync(imgPath);
    if (!isImageBytes(buf)) {
      throw new Error('Файл ' + imgPath + ' не є PNG, JPEG чи GIF за першими байтами');
    }
    args = Object.assign({}, args, {
      params: Object.assign({}, args.params, {
        base64: buf.toString('base64'),
        path: undefined
      })
    });
    delete args.params.path;
  }

  const allowed = TOOL_OPS[name];
  if (!allowed) throw new Error('Невідомий інструмент: ' + name);
  if (allowed.indexOf(args.op) === -1) {
    throw new Error('Операція «' + args.op + '» не з цього інструмента. ' +
                    name + ' уміє: ' + allowed.join(', '));
  }

  // Саме в такому порядку і з подальшою звіркою: params.op перекривав
  // перевірений args.op, і тоді figma_read міг видалити вузол. Дозволи в
  // клієнті видаються на імʼя інструмента, тож поділ за ризиком був би
  // просто декорацією.
  const op = Object.assign({}, args.params || {}, { op: args.op });
  if (args.params && args.params.op !== undefined && args.params.op !== args.op) {
    throw new Error('У params не можна підміняти op: інструмент ' + name +
                    ' виконує лише ' + allowed.join(', ') + '.');
  }

  // Словник можна назвати рядком — підставимо вміст файлу.
  if (typeof op.dict === 'string') {
    const loaded = loadDict(op.dict, op.lang);
    op.dict = loaded.dict;
    if (op.exclude === undefined && loaded.exclude) op.exclude = loaded.exclude;
    // lang існує лише для вибору мови зі словника: плагін такого параметра
    // не знає і чесно відмовляв — тобто головний шлях локалізації був мертвий.
    delete op.lang;
  }

  // Запобіжник згадувався в описі, але ніхто його не проставляв. Команда
  // може пролежати в черзі до трьох хвилин, а дизайнер тим часом перемкне
  // сторінку — і масова заміна ляже не туди. Беремо орієнтир із першого
  // виклику за сесію і додаємо його самі.
  await addGuards(op);
  const out = await callBridge(op);
  // Сторінка щойно змінилась — орієнтир застарів.
  if (op.op === 'usePage' || op.op === 'createPage') known = null;
  return formatOut(out);
}

// ---------------------------------------------------------------- транспорт

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}
// Коди за специфікацією JSON-RPC: -32601 саме для невідомого методу,
// -32000 лишається для помилок застосунку.
function replyError(id, message, code) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: code || -32000, message } }) + '\n');
}

const rl = createInterface({ input: process.stdin });

rl.on('line', async line => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }

  try {
    if (msg.method === 'initialize') {
      // Луною повертати запитану версію означає обіцяти підтримку, якої немає.
      // Віддаємо свою, якщо клієнтської не знаємо: за протоколом він або
      // погодиться, або від'єднається — і те, і те чесніше за мовчазну неправду.
      const SUPPORTED = ['2025-06-18', '2025-03-26', '2024-11-05'];
      const asked = msg.params && msg.params.protocolVersion;
      reply(msg.id, {
        protocolVersion: SUPPORTED.indexOf(asked) !== -1 ? asked : SUPPORTED[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'figma-bridge', version: '2.0.0' }
      });

    } else if (msg.method === 'tools/list') {
      reply(msg.id, { tools: TOOLS });

    } else if (msg.method === 'tools/call') {
      const out = await runTool(msg.params.name, msg.params.arguments || {});
      const parts = out && out.content ? out.content : [{ type: 'text', text: String(out) }];
      // Мовчазно зняти охорону гірше, ніж не мати її: про це треба сказати
      // просто у відповіді, бо саме тут ухвалюється рішення про наступний крок.
      if (unguarded.length) {
        parts.push({ type: 'text',
                     text: 'УВАГА: не вдалось визначити відкритий файл і сторінку, ' +
                           'тож правка пішла без запобіжника «той файл, та сторінка». ' +
                           'Перевір figma_status, перш ніж продовжувати.' });
        unguarded.length = 0;
      }
      reply(msg.id, { content: parts });

    } else if (msg.method === 'ping') {
      reply(msg.id, {});

    } else if (msg.id !== undefined) {
      replyError(msg.id, 'Метод не підтримується: ' + msg.method, -32601);
    }
    // повідомлення без id це нотифікації, відповідь не потрібна
  } catch (e) {
    if (msg.id !== undefined) {
      // Помилку віддаємо як результат інструмента, щоб модель побачила текст,
      // а не отримала обрив протоколу.
      if (msg.method === 'tools/call') {
        const parts = [{ type: 'text', text: 'Помилка: ' + (e && e.message ? e.message : e) }];
        if (e && e.partial) {
          parts.push({ type: 'text',
                       text: 'Що встигло змінитись до помилки:\n' + JSON.stringify(e.partial) });
        }
        reply(msg.id, { content: parts, isError: true });
      } else {
        replyError(msg.id, String(e && e.message ? e.message : e));
      }
    }
  }
});
