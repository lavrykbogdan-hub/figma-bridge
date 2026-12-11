// Перевірка ядра Figma Bridge — універсальної частини, без прив'язки до клієнта.
// Тест читає ТОЙ САМИЙ code.js, який виконується у Figma, вирізає секцію між
// маркерами PURE і виконує її, тобто перевіряється робочий код, а не копія.
// Перевірки конкретного клієнта живуть окремо: test_figma_dicts.mjs

import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = join(HERE, '..');
const CODE = join(PLUGIN_DIR, 'code.js');

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) pass++;
  else { fail++; failures.push(name + (detail ? '  → ' + detail : '')); }
}
function eq(name, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  check(name, ok, ok ? '' : `отримано ${JSON.stringify(got)}, очікувалось ${JSON.stringify(want)}`);
}

const src = readFileSync(CODE, 'utf8');
const uiSrc = readFileSync(join(PLUGIN_DIR, 'ui.html'), 'utf8');
const mcpSrc = readFileSync(join(PLUGIN_DIR, 'mcp-server.mjs'), 'utf8');
const bridgeSrc = readFileSync(join(PLUGIN_DIR, 'bridge.mjs'), 'utf8');
const figSrc = readFileSync(join(HERE, '..', 'fig.mjs'), 'utf8');

// --- витягуємо чисту секцію ---
const start = src.indexOf('// ---- PURE START ----');
const end = src.indexOf('// ---- PURE END ----');
check('маркери PURE присутні', start !== -1 && end > start);
if (start === -1 || end <= start) { console.log('немає секції PURE'); process.exit(1); }

const tmp = mkdtempSync(join(tmpdir(), 'figbridge-'));
const modPath = join(tmp, 'pure.mjs');
writeFileSync(modPath, src.slice(start, end) +
  '\nexport { norm, pickTarget, safeName, rgbToHex, hexToRgb, pickFields, crc32, utf8Bytes, buildZip };\n');
const M = await import(pathToFileURL(modPath).href);

// --- 1. нормалізація ---
eq('схлопує перенос рядка', M.norm('TWOJA OFERTA\nKAŻDEGO DNIA'), 'TWOJA OFERTA KAŻDEGO DNIA');
eq('прибирає крайні пробіли', M.norm('  ODBIERZ RABAT  '), 'ODBIERZ RABAT');
eq('схлопує подвійні пробіли', M.norm('Rabat  20%   taniej'), 'Rabat 20% taniej');
eq('порожній рядок', M.norm('   '), '');

// --- 2. вибір цілі зі збереженням верстки ---
const entry = { one: 'ONE LINE', two: 'TWO\nLINES' };
eq('однорядковий оригінал → однорядкова ціль', M.pickTarget('ABC', entry), 'ONE LINE');
eq('дворядковий оригінал → дворядкова ціль', M.pickTarget('A\nB', entry), 'TWO\nLINES');
eq('без варіанту two віддає one навіть при переносі',
   M.pickTarget('A\nB', { one: 'ONE' }), 'ONE');
eq('простий рядок замість об\'єкта теж приймається', M.pickTarget('A', 'ЦІЛЬ'), 'ЦІЛЬ');
eq('немає запису → null', M.pickTarget('A', undefined), null);

// --- 3. кольори в обидва боки ---
eq('білий', M.rgbToHex({ r: 1, g: 1, b: 1 }), '#FFFFFF');
eq('чорний', M.rgbToHex({ r: 0, g: 0, b: 0 }), '#000000');
eq('поза діапазоном затискається', M.rgbToHex({ r: 1.4, g: -0.2, b: 0.5 }), '#FF0080');
eq('без кольору → null', M.rgbToHex(null), null);
eq('hex → rgb і назад', M.rgbToHex(M.hexToRgb('#FF2885')), '#FF2885');
eq('коротка форма', M.rgbToHex(M.hexToRgb('#0AF')), '#00AAFF');
eq('без решітки', M.rgbToHex(M.hexToRgb('123456')), '#123456');
check('сміття замість кольору кидає помилку', (() => {
  try { M.hexToRgb('нецвіт'); return false; } catch { return true; }
})());

// --- 4. зріз полів: головний важіль економії відповіді ---
eq('лишає лише названі поля',
   M.pickFields({ id: '1', name: 'a', type: 'TEXT', box: '10×10' }, ['id', 'name']),
   { id: '1', name: 'a' });
eq('без списку віддає все як є',
   M.pickFields({ id: '1', name: 'a' }, null), { id: '1', name: 'a' });
eq('невідомі поля просто пропускаються',
   M.pickFields({ id: '1' }, ['id', 'немає']), { id: '1' });

// --- 5. safeName ---
eq('чистить слеш', M.safeName('col-left/350'), 'col-left_350');
eq('лишає звичайну назву', M.safeName('head-desk-1000x130'), 'head-desk-1000x130');

// --- 6. zip: збираємо і розпаковуємо системними засобами ---
eq('crc32 еталонного рядка', M.crc32(M.utf8Bytes('123456789')), 0xCBF43926);
eq('crc32 порожнього', M.crc32(new Uint8Array(0)), 0);
eq('utf8 діакритика Ó', Array.from(M.utf8Bytes('Ó')), [0xC3, 0x93]);
eq('utf8 кирилиця', Array.from(M.utf8Bytes('б')), [0xD0, 0xB1]);

const f1 = M.utf8Bytes('перший файл, українською');
const f2 = new Uint8Array(5000);
for (let i = 0; i < f2.length; i++) f2[i] = (i * 37) & 0xFF;
const zipPath = join(tmp, 'test.zip');
writeFileSync(zipPath, Buffer.from(M.buildZip([
  { name: 'head-desk-1000x130.png', bytes: f1 },
  { name: 'col-left-350x800.png', bytes: f2 }
])));

let unzipOk = false, listing = '';
try {
  execFileSync('unzip', ['-t', zipPath], { stdio: 'pipe' });
  listing = execFileSync('unzip', ['-l', zipPath], { encoding: 'utf8' });
  unzipOk = true;
} catch (e) { listing = String(e.stdout || e.message); }
check('архів цілий', unzipOk, listing.slice(0, 200));
check('в архіві обидва імені',
      listing.includes('head-desk-1000x130.png') && listing.includes('col-left-350x800.png'));
if (unzipOk) {
  const outDir = join(tmp, 'out');
  execFileSync('unzip', ['-o', '-q', zipPath, '-d', outDir], { stdio: 'pipe' });
  check('вміст першого файлу байт у байт',
        Buffer.compare(readFileSync(join(outDir, 'head-desk-1000x130.png')), Buffer.from(f1)) === 0);
  check('вміст другого файлу байт у байт',
        Buffer.compare(readFileSync(join(outDir, 'col-left-350x800.png')), Buffer.from(f2)) === 0);
}
const emptyPath = join(tmp, 'empty.zip');
writeFileSync(emptyPath, Buffer.from(M.buildZip([])));
try {
  const out = execFileSync('python3',
    ['-c', 'import zipfile,sys; print(len(zipfile.ZipFile(sys.argv[1]).namelist()))', emptyPath],
    { encoding: 'utf8' });
  check('порожній архів валідний', out.trim() === '0', out.trim());
} catch (e) { check('порожній архів валідний', false, String(e.stderr || e.message).slice(0, 150)); }

// --- 7. ядро не знає нічого про конкретного клієнта ---
check('у коді плагіна немає вшитого словника', !/var DICT\s*=/.test(src));
check('немає вшитих польських рядків клієнта', !/UŻYJ KODU|ODBIERZ RABAT|KAŻDEGO/.test(src));
check('немає вшитого списку виключених макетів', !/EXCLUDE_FRAMES\s*=\s*\[\s*'/.test(src));
check('словник приходить параметром операції', /replaceText\(op\.dict, op\)/.test(src));
check('виключення теж параметр', /collectTexts\(opts\.exclude\)/.test(src));
check('інтерфейс не має кнопок під одну мову', !/runEN|runHU|dryEN|dryHU/.test(uiSrc));
check('інтерфейс дозволяє довільну команду', /runManual/.test(uiSrc) && /JSON\.parse/.test(uiSrc));

// --- 8. набір операцій ---
const OPS = ['ping', 'ops', 'pages', 'usePage', 'createPage', 'selection', 'setSelection',
             'find', 'get', 'tree', 'inventory', 'snapshot',
             'setText', 'setFontSize', 'setFont', 'setProp', 'setProps', 'resize', 'setFill', 'setStroke',
             'create', 'clone', 'remove', 'reparent', 'setAutoLayout',
             'setEffects', 'order', 'group', 'ungroup',
             'componentProps', 'setComponentProps',
             'components', 'createInstance', 'styles', 'variables',
             'setVariable', 'bindVariable', 'setImage', 'imageInfo',
             'checkpoint', 'replaceText', 'verifyText', 'replaceAndVerify', 'export', 'batch'];
// Ці 44 перевірки лишались зеленими після повного вирізання тіла операції:
// вони питали, чи є рядок «case 'X'», а не чи він щось робить. Одна чесна
// перевірка замість сорока чотирьох декоративних: реєстр і реалізація
// збігаються, а поведінку кожної операції перевіряє tests/test_figma_ops.mjs,
// де є вимога «кожна операція реєстру виконувалась хоча б раз».
{
  const implemented = new Set((src.match(/case '([a-zA-Z]+)':/g) || [])
    .map(x => x.replace(/case '/, '').replace(/':/, '')));
  const missing = OPS.filter(op => !implemented.has(op));
  check('усі очікувані операції реалізовані', missing.length === 0, 'бракує: ' + missing.join(', '));
}
check('плагін уміє перелічити себе', /case 'ops'/.test(src) && /var OPS = \[/.test(src));
{
  const declared = src.match(/var OPS = \[([\s\S]*?)\n\];/);
  check('перелік операцій оголошено', !!declared);
  if (declared) {
    const listed = (declared[1].match(/\{ op: '([a-zA-Z]+)'/g) || [])
      .map(s => s.replace(/\{ op: '/, '').replace(/'/, ''));
    const missing = OPS.filter(o => !listed.includes(o));
    check('перелік збігається з реалізованими', missing.length === 0, 'бракує: ' + missing.join(', '));
    // Кирилиця токенізується вдвічі-втричі гірше за латиницю, а ключі
    // відповіді повторюються на кожному елементі кожного списку.
    const cyrKeys = (src.match(/(?:result|out|item|entry|rep)\.[\u0400-\u04FF]+\s*=/g) || []);
    check('ключі відповідей латиницею', cyrKeys.length === 0, cyrKeys.join(', '));
    check('самоопис несе параметри, а не лише назви', /params: \[/.test(declared[1]));
    // Кириличні ключі в машинному каналі коштують удвічі-втричі більше токенів
    // за латиницю, а летять вони в кожній відповіді.
    check('самоопис пояснює кожну операцію', (declared[1].match(/about:/g) || []).length >= 60,
          String((declared[1].match(/about:/g) || []).length));
    check('у самоописі немає кириличних ключів',
          !/[,{]\s*[\u0400-\u04FF]+\s*:/.test(declared[1]));
  }
}

// --- 9. регресії, на які вже наступали ---
check('шрифти вантажаться з самого шару', /getStyledTextSegments\(\['fontName'\]\)/.test(src));
check('кеш шрифтів тримає проміс, не результат', /FONT_CACHE\[key\] = figma\.loadFontAsync/.test(src));
check('масова заміна вантажить шрифти одним заходом', /await preloadFonts\(/.test(src));
check('кегль підганяється лише для авторозміру по ширині',
      /textAutoResize !== 'WIDTH_AND_HEIGHT'/.test(src));
check('ширина читається один раз', /var w = node\.width;/.test(src));
check('макети збираються і з секцій', /p\.type === 'PAGE' \|\| p\.type === 'SECTION'/.test(src));
check('визначення макета зупиняється на секції',
      /cur\.parent\.type !== 'PAGE' && cur\.parent\.type !== 'SECTION'/.test(src));
check('один обхід дерева на всі потреби', /function collectTexts/.test(src));
check('width і height не пишуться напряму', /width і height змінюються операцією resize/.test(src));
check('список властивостей на запис закритий', /var WRITABLE_PROPS = \[/.test(src));
check('невідома властивість кидає помилку, а не тихо створюється',
      /не дозволена/.test(src) && /!\(vk in pn\)/.test(src));
// Перевірка мусить іти ДО першого присвоєння: інакше одруківка в другому полі
// лишає перше вже записаним, а помилка читається як «нічого не сталось».
check('ключі перевіряються до запису, а не всередині циклу',
      src.indexOf("for (var vk in props)") < src.indexOf("pn[key] = props[key]"));
check('є точка відновлення перед масовою правкою',
      /case 'checkpoint'/.test(src) && /saveVersionHistoryAsync/.test(src));
check('є швидкий знімок вузла', /case 'snapshot'/.test(src) && /maxSize/.test(src));
check('бінарні дані витягуються рекурсивно, навіть з batch',
      /function extractBinary/.test(src) && /Array\.isArray\(data\)/.test(src));
check('помилка одного макета не губить решту експорту',
      /catch\(function \(e\) \{ return \{ node: n, error/.test(src));
check('describe може взяти вже відомий макет', /knownFrame/.test(src));
check('заміна і приймання ділять один обхід', /repOpts\.sharedScope = shared/.test(src));
// Конверт дозволяє scope усім операціям, тож внутрішнє поле не сміє
// зватися так само: рядок «file» звідти підмінив би зібраний обсяг.
check('внутрішній обсяг не зветься як параметр конверта',
      !/opts\.scope \|\|/.test(src) && /opts\.sharedScope \|\|/.test(src));
check('картинка приймається у base64', /function base64ToBytes/.test(src));
check('пошук можна гортати', /op\.offset/.test(src) && /more:/.test(src));
check('дерево обмежене і в ширину', /maxWide/.test(src));
check('невдалий макет доїжджає до викликача', /if \(res\.failed\) out3\.failed/.test(src));
check('змінні можна писати, не лише читати',
      /case 'setVariable'/.test(src) && /setValueForMode/.test(src));
check('змінну можна прив\'язати до властивості',
      /case 'bindVariable'/.test(src) && /setBoundVariableForPaint/.test(src));
check('id вузла беремо асинхронно', /getNodeByIdAsync/.test(src));
check('сторінка перемикається асинхронно', /setCurrentPageAsync/.test(src));
check('batch не падає цілком через одну помилку', /results\.push\(\{ ok: false/.test(src));
check('помилка повертається містку з номером',
      /type: 'rpc-done', requestId: msg\.requestId, ok: false/.test(src));
check('команду можна прив\'язати до файлу і сторінки',
      /op\.expectFile/.test(src) && /op\.expectPage/.test(src));

// --- 10. безпека містка ---
check('слухає лише локальний інтерфейс', /server\.listen\(PORT, '127\.0\.0\.1'/.test(bridgeSrc));
check('відсікає чуже походження', /function originAllowed/.test(bridgeSrc));
check('ключ потрібен на всіх шляхах, крім перевірки стану',
      /url\.pathname !== '\/health' && !tokenOk\(req\)/.test(bridgeSrc));
check('ключ переживає перезапуск', /readFileSync\(TOKEN_FILE/.test(bridgeSrc));
check('права на файл ключа обмежені', /chmodSync\(TOKEN_FILE, 0o600\)/.test(bridgeSrc));
check('номер команди має мітку запуску', /function makeRequestId/.test(bridgeSrc) && /SESSION/.test(bridgeSrc));
check('обробник загорнутий, процес не падає від однієї помилки',
      /handle\(req, res\)\.catch/.test(bridgeSrc));
check('є запобіжник на неперехоплені помилки',
      /uncaughtException/.test(bridgeSrc) && /unhandledRejection/.test(bridgeSrc));
check('лог пишеться у файл, не лише в консоль', /appendFileSync\(LOG_FILE/.test(bridgeSrc));
check('лог не росте безкінечно', /LOG_MAX/.test(bridgeSrc) && /bridge-access\.log\.1/.test(bridgeSrc));
check('підсумок не ховає часткові невдачі',
      /function countFailures/.test(bridgeSrc) && /failed/.test(bridgeSrc));
check('стара вивантаженина прибирається', /function sweepOut/.test(bridgeSrc));
check('великі відповіді лягають у файл', /big: true/.test(bridgeSrc));
check('підсумок великої відповіді рахує місток', /function summarize/.test(bridgeSrc));
// Дві команди в документі одночасно дають переплетені зміни, які неможливо
// ні пояснити, ні відкотити.
check('команди в документі виконуються по одній',
      /var docLock = Promise\.resolve\(\)/.test(src) && /function serialized/.test(src));
check('ручний запуск іде тим самим шлюзом', /serialized\(function \(\) \{ return handleMessage/.test(src));
// Запит стану мусить відповідати ПОКИ операція йде, інакше він щоразу
// дочекається кінця тієї самої операції, про яку питає.
check('запит прогресу не стає в чергу документа',
      /if \(msg && msg\.type === 'progress'\)[\s\S]{0,200}?return;/.test(src));
// Плагін не має віддавати ключ доступу до чужого файлу першому, хто відповів.
// Назва служби лежить у відкритому коді, тож самої її мало: чужий процес
// повторив би цей рядок і отримав ключ доступу до відкритого файлу.
check('плагін вимагає доказ володіння ключем, а не лише назву',
      /body\.proof/.test(uiSrc) && /crypto\.subtle/.test(uiSrc));
check('місток підписує випадкове число ключем',
      /createHmac\('sha256', TOKEN\)/.test(bridgeSrc));
check('числові змінні оточення перевіряються',
      /Number\.isFinite/.test(bridgeSrc) && /function envNum/.test(bridgeSrc));
check('ключ з оточення не перезаписує спільний файл',
      /if \(!process\.env\.FIGMA_BRIDGE_TOKEN\) writeFileSync\(TOKEN_FILE/.test(bridgeSrc));
check('завислий виклик знімається з очікування', /не завершилась за 10 хвилин/.test(uiSrc));
// Точка відновлення позначається успішною лише після збереження.
check('прапорець точки відновлення ставиться після успіху',
      src.indexOf('await figma.saveVersionHistoryAsync') < src.indexOf('checkpointDone = true;'));
check('вимикач точок живе в плагіні, не в команді',
      /if \(!CHECKPOINTS_OFF\)/.test(src) && !/op\.allowNoCheckpoint/.test(src));
// Схема і перелік дозволених операцій уже одного разу розійшлись, і нова
// операція виявилась недосяжною через єдиний робочий інтерфейс.
check('перелік дозволених операцій будується зі схем, а не окремим списком',
      /for \(const tool of TOOLS\)/.test(mcpSrc) && !/figma_export: \[/.test(mcpSrc));
// Відповідь 400 не є reject для fetch: без явної перевірки помилка губилась,
// а команда лишалась «успішною» при відсутньому на диску файлі.
check('провал вивантаження не ковтається', /info\.ok !== true/.test(uiSrc));
check('частковий провал вивантаження робить команду невдалою',
      /Не збереглось файлів/.test(uiSrc));
check('є таймаут очікування плагіна', /Плагін ще не відповів/.test(bridgeSrc));
// Дорога робота не повинна пропадати через те, що ми перестали чекати.
check('запізніла відповідь зберігається, а не викидається',
      /lateResults\.set/.test(bridgeSrc) && /запізніла відповідь/.test(bridgeSrc));
check('за нею можна прийти пізніше', /url\.pathname\.startsWith\('\/result\/'\)/.test(bridgeSrc));
check('стан показує, скільки таких відповідей чекає', /late: lateResults\.size/.test(bridgeSrc));
check('плагін передає ключ у всіх запитах',
      /headers\(\)/.test(uiSrc) && /'x-bridge-token'\]\s*=\s*token/.test(uiSrc));
check('ключ зберігається у сховищі плагіна', /clientStorage/.test(src));
check('файли вивантажуються паралельно, але з обмеженням',
      /Promise\.all\(chunk\.map/.test(uiSrc) && /LANES/.test(uiSrc));
check('клієнт передає ключ', /'x-bridge-token': token\(\)/.test(figSrc));
check('клієнт підставляє словник із файлу', /FIGMA_BRIDGE_DICTS/.test(figSrc));

// --- 10б. самоопис не має відставати від коду ---
// Увесь задум інструмента в тому, що агент вчиться з {"op":"ops"}, а не з
// документації. Тому розходження між тим, що код ЧИТАЄ, і тим, що реєстр
// ОБІЦЯЄ, це не косметика: параметр, якого немає в довідці, ніхто не викличе,
// а параметр, який є в довідці, але не читається, тихо не спрацює.
{
  // Службові поля конверта є в кожній операції і в params не дублюються.
  const ENVELOPE = new Set(['op', 'id', 'ids', 'expectFile', 'expectPage', 'full',
                            'fields', 'noCheckpoint', 'allowNoCheckpoint', 'scope',
                            'continueOnError', 'skipLocked', 'skipHidden', 'ops', 'quiet']);

  // Тіло кожного case тягнеться до наступного.
  const bodies = {};
  const caseRe = /case '([a-zA-Z]+)':/g;
  const marks = [];
  let m;
  while ((m = caseRe.exec(src)) !== null) marks.push({ name: m[1], at: m.index });
  // Останній case тягнеться до default, а не до кінця файлу: інакше в його
  // тіло потрапляють усі допоміжні функції нижче.
  const stop = src.indexOf('    default:', marks.length ? marks[marks.length - 1].at : 0);
  for (let i = 0; i < marks.length; i++) {
    const end = i + 1 < marks.length ? marks[i + 1].at : (stop > 0 ? stop : src.length);
    bodies[marks[i].name] = src.slice(marks[i].at, end);
  }

  // Реєстр: назва → перелік згаданих параметрів.
  const opsBlock = src.slice(src.indexOf('var OPS = ['));
  const declared = {};
  // Обережно з межею списку: параметр 'id|ids[]' сам містить дужку,
  // тому читаємо до самого 'about:', а не до першої закритої.
  const entryRe = /\{ op: '([a-zA-Z]+)', params: \[([\s\S]*?)\],\s*\n?\s*about:/g;
  while ((m = entryRe.exec(opsBlock)) !== null) {
    // 'items[{id,text}]' це ОДИН параметр items, а не три. Беремо перше
    // імʼя кожного елемента, а вкладену структуру ігноруємо.
    declared[m[1]] = (m[2].match(/'([^']+)'/g) || [])
      .map(x => x.slice(1, -1))
      .flatMap(x => x.split('|'))
      .map(x => (x.match(/^[a-zA-Z]+/) || [''])[0])
      .filter(Boolean);
  }

  const undocumented = [];
  const phantom = [];
  for (const [name, body] of Object.entries(bodies)) {
    if (!declared[name]) continue;                       // не операція реєстру
    const used = new Set((body.match(/\bop\.([a-zA-Z]+)/g) || [])
                          .map(x => x.slice(3))
                          .filter(x => !ENVELOPE.has(x)));
    const listed = new Set(declared[name]);
    for (const u of used) if (!listed.has(u)) undocumented.push(name + '.' + u);
    for (const d of listed) {
      if (ENVELOPE.has(d) || used.has(d)) continue;
      // Деякі операції передають параметри далі цілим об'єктом (op, opts),
      // тому відсутність op.X у тілі ще не означає, що його не читають.
      if (/\b(op|opts)\b\s*\)/.test(body) || /\(op\)/.test(body)) continue;
      phantom.push(name + '.' + d);
    }
  }
  check('кожен читаний параметр є в самоописі', undocumented.length === 0,
        'немає в params: ' + undocumented.join(', '));
  check('у самоописі немає параметрів, яких код не читає', phantom.length === 0,
        'обіцяно, але не читається: ' + phantom.join(', '));
}

// --- 11. манифест ---
const man = JSON.parse(readFileSync(join(PLUGIN_DIR, 'manifest.json'), 'utf8'));
for (const field of ['name', 'id', 'api', 'main', 'ui', 'editorType', 'networkAccess']) {
  check('манифест має поле ' + field, man[field] !== undefined);
}
const domains = (man.networkAccess && man.networkAccess.allowedDomains) || [];
// Порт можна змінити через FIGMA_BRIDGE_PORT, а маніфест Figma підстановок не
// приймає — тому дозволено вузький діапазон, а не одна адреса.
check('дозволених адрес небагато', domains.length >= 1 && domains.length <= 6, JSON.stringify(domains));
// Перевірено на живій Figma: адресу з IP вона відхиляє, localhost із портом приймає.
check('усі адреси це localhost із портом',
      domains.every(d => /^http:\/\/localhost:\d+$/.test(d)), JSON.stringify(domains));
check('зовнішніх адрес немає', domains.every(d => d.indexOf('localhost') !== -1));
{
  // Порт жив у трьох місцях і розходився з FIGMA_BRIDGE_PORT: плагін стукав у
  // 8787, місток слухав інший, команди тихо протухали в черзі.
  const list = uiSrc.match(/var PORTS = \[([^\]]+)\]/);
  check('інтерфейс знає перелік портів', !!list, 'PORTS не знайдено');
  const uiPorts = list[1].split(',').map(x => Number(x.trim()));
  const manPorts = domains.map(d => Number(d.split(':')[2]));
  check('порти інтерфейсу і манифеста збігаються',
        JSON.stringify(uiPorts) === JSON.stringify(manPorts),
        JSON.stringify(uiPorts) + ' vs ' + JSON.stringify(manPorts));
  check('інтерфейс сам шукає, де слухає місток', /async function findBridge/.test(uiSrc));
  check('невдале опитування має відкат, а не цикл на повній швидкості',
        /function backoff/.test(uiSrc) && /Math\.pow\(2/.test(uiSrc));
}
check('інтерфейс не ходить за межі localhost',
      !/https?:\/\/(?!localhost|127\.0\.0\.1)/.test(uiSrc.replace(/https?:\/\/www\.w3\.org[^"']*/g, '')));
check('інтерфейс не тягне зовнішніх скриптів', !/<script[^>]+src=/i.test(uiSrc));

// --- 12. синтаксис ---
for (const [label, file] of [['code.js', CODE],
                             ['bridge.mjs', join(PLUGIN_DIR, 'bridge.mjs')],
                             ['fig.mjs', join(HERE, '..', 'fig.mjs')]]) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
    check(label + ' синтаксично валідний', true);
  } catch (e) {
    check(label + ' синтаксично валідний', false, String(e.stderr || e.message).slice(0, 200));
  }
}
{
  const m = uiSrc.match(/<script>([\s\S]*?)<\/script>/);
  check('інтерфейс містить скрипт', !!m);
  if (m) {
    const p = join(tmp, 'ui-inline.js');
    writeFileSync(p, '(async function(){\n' + m[1] + '\n})();');
    try {
      execFileSync(process.execPath, ['--check', p], { stdio: 'pipe' });
      check('скрипт інтерфейсу валідний', true);
    } catch (e) {
      check('скрипт інтерфейсу валідний', false, String(e.stderr || e.message).slice(0, 200));
    }
  }
}

rmSync(tmp, { recursive: true, force: true });

console.log('');
console.log('ядро — пройдено: ' + pass + '   провалено: ' + fail);
if (fail) {
  console.log('');
  for (const f of failures) console.log('  ✗ ' + f);
  process.exit(1);
}
console.log('усе чисто');
