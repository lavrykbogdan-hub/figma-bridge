// Figma Bridge — універсальний доступ до відкритого документа з коду.
//
// Задум: працювати з будь-яким дизайнерським файлом програмно, без скріншотів
// і браузерної автоматизації. Плагін не знає нічого про конкретного клієнта:
// словники, виключення і правила приходять параметрами операцій.
//
// У пісочниці Figma немає eval, тому канал зроблено як іменований реєстр
// операцій плюс batch для композиції. Нова операція додається одним case.

// ---- PURE START ----
// Усе між маркерами не залежить від Figma API і покривається тестами
// в tests/test_figma_plugin.mjs — тести читають саме цей файл, не копію.

// Нормалізація для зіставлення: переноси рядків і подвійні пробіли не мають
// значення, бо той самий рядок у різних макетах верстається то в один, то в два.
function norm(s) {
  return String(s).replace(/\s+/g, ' ').trim();
}

// Обирає цільовий рядок, зберігаючи однорядковість чи дворядковість оригіналу.
// Формат запису словника: { one: "…", two: "…\n…" }, two необов'язковий.
function pickTarget(original, entry) {
  if (!entry) return null;
  if (typeof entry === 'string') return entry;
  if (/\n/.test(String(original)) && entry.two) return entry.two;
  return entry.one;
}

// Ім'я файлу без символів, які ламають шлях чи zip.
function safeName(name) {
  return String(name).replace(/[\/\\:*?"<>|]+/g, '_').replace(/\s+/g, ' ').trim();
}

// Колір Figma (0..1 по каналу) у звичний HEX.
function rgbToHex(color) {
  if (!color) return null;
  function ch(v) {
    var n = Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16);
    return n.length === 1 ? '0' + n : n;
  }
  return ('#' + ch(color.r) + ch(color.g) + ch(color.b)).toUpperCase();
}

// HEX у формат Figma. Приймає #RGB, #RRGGBB і без решітки.
function hexToRgb(hex) {
  var h = String(hex).replace('#', '').trim();
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  if (!/^[0-9a-fA-F]{6}$/.test(h)) throw new Error('Не колір: ' + hex);
  return {
    r: parseInt(h.slice(0, 2), 16) / 255,
    g: parseInt(h.slice(2, 4), 16) / 255,
    b: parseInt(h.slice(4, 6), 16) / 255
  };
}

// Канал до плагіна текстовий, тому картинка приходить у base64.
// atob у пісочниці Figma немає, тож розбираємо самі.
var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function base64ToBytes(str) {
  var clean = String(str).replace(/^data:[^,]*,/, '').replace(/[^A-Za-z0-9+/=]/g, '');
  var pad = clean.indexOf('=') === -1 ? 0 : clean.length - clean.indexOf('=');
  var out = new Uint8Array(Math.floor(clean.length * 3 / 4) - pad);
  var p = 0, buffer = 0, bits = 0;
  for (var i = 0; i < clean.length; i++) {
    if (clean[i] === '=') break;
    var v = B64.indexOf(clean[i]);
    if (v === -1) continue;
    buffer = (buffer << 6) | v;
    bits += 6;
    if (bits >= 8) { bits -= 8; out[p++] = (buffer >> bits) & 0xFF; }
  }
  return out.subarray(0, p);
}

// Три переліки (змінні, стилі, компоненти) віддавали геть усе: на реальній
// системі це по дві-три тисячі токенів, які щоразу спливали у файл. Ті самі
// важелі, що вже є в find: звузити, обрізати, віддати таблицею.
function narrow(rows, op) {
  var out = rows;
  if (op.nameContains !== undefined) {
    var needle = norm(op.nameContains);
    out = out.filter(function (r) { return norm(r.name || '').indexOf(needle) !== -1; });
  }
  if (op.nameMatches !== undefined) {
    var re2 = new RegExp(op.nameMatches);
    out = out.filter(function (r) { return re2.test(r.name || ''); });
  }
  var total = out.length;
  var offset = op.offset || 0;
  if (op.limit !== undefined && (typeof op.limit !== 'number' || op.limit < 1)) {
    throw new Error('limit має бути додатним числом, а не ' + JSON.stringify(op.limit));
  }
  var limit = op.limit || 0;
  var page = limit ? out.slice(offset, offset + limit) : out.slice(offset);
  var rows2 = page.map(function (r) { return pickFields(r, op.fields); });
  var res = { total: total, returned: rows2.length };
  if (offset) res.offset = offset;
  if (offset + rows2.length < total) res.more = true;
  if (pickEnum(op.format, ['json', 'tsv'], 'json', 'format') === 'tsv') res.tsv = toTsv(rows2);
  else res.items = rows2;
  return res;
}

// Однорідний список у JSON платить за повтор ключів на кожному рядку.
// Таблиця віддає ті самі дані приблизно на третину дешевше.
function toTsv(rows) {
  if (!rows.length) return '';
  var cols = [];
  for (var i = 0; i < rows.length; i++) {
    for (var k in rows[i]) if (cols.indexOf(k) === -1) cols.push(k);
  }
  var out = [cols.join('\t')];
  for (var r = 0; r < rows.length; r++) {
    var line = [];
    for (var c = 0; c < cols.length; c++) {
      var v = rows[r][cols[c]];
      if (v === undefined || v === null) v = '';
      else if (typeof v === 'object') v = JSON.stringify(v);
      // Табуляція і перенос усередині значення зламали б таблицю.
      line.push(String(v).replace(/[\t\n\r]+/g, ' '));
    }
    out.push(line.join('\t'));
  }
  return out.join('\n');
}

// Лишає в об'єкті лише потрібні поля. Головний важіль економії: відповідь
// на сотню вузлів у повному вигляді важить у рази більше, ніж у зрізаному.
function pickFields(obj, fields) {
  if (!fields || !fields.length) return obj;
  var out = {};
  for (var i = 0; i < fields.length; i++) {
    if (obj[fields[i]] !== undefined) out[fields[i]] = obj[fields[i]];
  }
  return out;
}

// --- ZIP без стиснення (store). PNG уже стиснений, deflate дав би одиниці відсотків. ---

var CRC_TABLE = (function () {
  var t = new Int32Array(256);
  for (var i = 0; i < 256; i++) {
    var c = i;
    for (var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c;
  }
  return t;
})();

function crc32(bytes) {
  var c = 0 ^ (-1);
  for (var i = 0; i < bytes.length; i++) c = (c >>> 8) ^ CRC_TABLE[(c ^ bytes[i]) & 0xFF];
  return (c ^ (-1)) >>> 0;
}

function utf8Bytes(str) {
  var out = [];
  for (var i = 0; i < str.length; i++) {
    var cp = str.codePointAt(i);
    if (cp > 0xFFFF) i++;
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xC0 | (cp >> 6), 0x80 | (cp & 63));
    else if (cp < 0x10000) out.push(0xE0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
    else out.push(0xF0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
  }
  return new Uint8Array(out);
}

// files: [{ name: string, bytes: Uint8Array }] -> Uint8Array із валідним zip
function buildZip(files) {
  var chunks = [];
  var central = [];
  var offset = 0;

  function u16(v) { return [v & 0xFF, (v >> 8) & 0xFF]; }
  function u32(v) { return [v & 0xFF, (v >> 8) & 0xFF, (v >> 16) & 0xFF, (v >>> 24) & 0xFF]; }

  for (var i = 0; i < files.length; i++) {
    var nameBytes = utf8Bytes(files[i].name);
    var data = files[i].bytes;
    var crc = crc32(data);

    var local = [].concat(
      u32(0x04034b50), u16(20), u16(0x0800), u16(0),
      u16(0), u16(0),                       // час і дата нулі, щоб збірка була відтворюваною
      u32(crc), u32(data.length), u32(data.length),
      u16(nameBytes.length), u16(0)
    );
    chunks.push(new Uint8Array(local), nameBytes, data);

    central.push([].concat(
      // Версія «зроблено» зі старшим байтом 3 (Unix). З байтом 0 (MS-DOS)
      // Info-ZIP ігнорує прапорець UTF-8 і читає імена як CP437, тож
      // кириличні файли не розпаковувались штатним unzip узагалі.
      u32(0x02014b50), u16(0x0314), u16(20), u16(0x0800), u16(0),
      u16(0), u16(0),
      u32(crc), u32(data.length), u32(data.length),
      u16(nameBytes.length), u16(0), u16(0), u16(0), u16(0),
      // Права 0644 у старших 16 бітах зовнішніх атрибутів: без них Unix-розпакувальник
      // створює файли з нульовими правами.
      u32(0x81A40000), u32(offset)
    ), nameBytes);

    offset += local.length + nameBytes.length + data.length;
  }

  var centralChunks = [];
  var centralSize = 0;
  for (var j = 0; j < central.length; j += 2) {
    var head = new Uint8Array(central[j]);
    var nm = central[j + 1];
    centralChunks.push(head, nm);
    centralSize += head.length + nm.length;
  }

  var end = new Uint8Array([].concat(
    u32(0x06054b50), u16(0), u16(0),
    u16(files.length), u16(files.length),
    u32(centralSize), u32(offset), u16(0)
  ));

  var total = 0;
  var all = chunks.concat(centralChunks, [end]);
  for (var k = 0; k < all.length; k++) total += all[k].length;

  var out = new Uint8Array(total);
  var pos = 0;
  for (var m = 0; m < all.length; m++) { out.set(all[m], pos); pos += all[m].length; }
  return out;
}
// ---- PURE END ----

// ============================ робота з документом ============================

// Кеш завантажених шрифтів на всю сесію. Один шрифт трапляється в десятках
// шарів, і без кешу кожна заміна тексту чекала б на нього заново.
var FONT_CACHE = {};
function fontKey(f) { return f.family + '||' + f.style; }

function loadFont(f) {
  var key = fontKey(f);
  if (!FONT_CACHE[key]) {
    // Кешуємо саме проміс, щоб паралельні виклики не вантажили шрифт двічі.
    // Але відмову з кешу знімаємо: інакше «шрифт не встановлений» лишався б
    // назавжди, і встановити його посеред сесії не допомогло б.
    FONT_CACHE[key] = figma.loadFontAsync(f).catch(function (e) {
      delete FONT_CACHE[key];
      throw e;
    });
  }
  return FONT_CACHE[key];
}

async function loadFontsFor(node) {
  var segs = node.getStyledTextSegments(['fontName']);
  var seen = {}, jobs = [];
  for (var i = 0; i < segs.length; i++) {
    var f = segs[i].fontName;
    if (seen[fontKey(f)]) continue;
    seen[fontKey(f)] = true;
    jobs.push(loadFont(f));
  }
  await Promise.all(jobs);
}

// Збирає шрифти набору шарів і вантажить паралельно за один прохід.
async function preloadFonts(nodes) {
  var seen = {}, jobs = [];
  for (var i = 0; i < nodes.length; i++) {
    var segs = nodes[i].getStyledTextSegments(['fontName']);
    for (var s = 0; s < segs.length; s++) {
      var f = segs[s].fontName;
      if (seen[fontKey(f)]) continue;
      seen[fontKey(f)] = true;
      jobs.push(loadFont(f));
    }
  }
  // Один відсутній шрифт не повинен зривати переклад усієї сторінки:
  // збираємо, що не вийшло, і віддаємо переліком.
  var settled = await Promise.all(jobs.map(function (jb) {
    return jb.then(function () { return null; }, function (e) { return String(e && e.message ? e.message : e); });
  }));
  var names = Object.keys(seen), bad = [];
  for (var b = 0; b < settled.length; b++) if (settled[b]) bad.push({ font: names[b], error: settled[b] });
  return { fonts: names, missing: bad };
}

// Піднімається до макета верхнього рівня. Зупинка і на сторінці, і на секції:
// інакше для макетів усередині секції поверталася б назва секції.
// Правка всередині інстанса живе лише як override і зникає при оновленні
// бібліотеки. Відрізнити це від правки майстра можна тільки тут.
function inInstance(node) {
  var cur = node.parent;
  while (cur) { if (cur.type === 'INSTANCE') return true; cur = cur.parent; }
  return false;
}

function frameOf(node) {
  var cur = node;
  while (cur && cur.parent && cur.parent.type !== 'PAGE' && cur.parent.type !== 'SECTION') cur = cur.parent;
  return cur;
}

function pathOf(node, stopAt) {
  var parts = [], cur = node;
  while (cur && (!stopAt || cur.id !== stopAt.id)) { parts.unshift(cur.name); cur = cur.parent; }
  return parts.join(' / ');
}

// Макети не завжди лежать просто на сторінці — часто їх обгортають секцією.
function topLevelFrames(includeComponents) {
  return figma.currentPage.findAll(function (n) {
    if (n.type !== 'FRAME' && !(includeComponents && (n.type === 'COMPONENT' || n.type === 'COMPONENT_SET'))) return false;
    var p = n.parent;
    return !!p && (p.type === 'PAGE' || p.type === 'SECTION');
  });
}

// Один обхід сторінки на всі потреби. Раніше інвентаризація і приймання ходили
// по дереву окремо, ще й по кожному макету всередині.
function collectTexts(exclude) {
  var skip = {};
  (exclude || []).forEach(function (n) { skip[n] = true; });

  var frames = topLevelFrames(true);
  var byId = {}, order = [];
  for (var i = 0; i < frames.length; i++) {
    if (skip[frames[i].name]) continue;
    byId[frames[i].id] = frames[i];
    order.push(frames[i]);
  }

  var texts = figma.currentPage.findAll(function (n) { return n.type === 'TEXT'; });
  var byFrame = {}, inScope = [];
  // Тексти поза макетами (у групі верхнього рівня чи просто на полотні)
  // заміна не чіпає. Якщо про них мовчати, приймання підтверджує саме себе.
  // Обидва переліки збираються за ОДИН прохід: раніше був другий такий самий
  // цикл, який удруге кликав frameOf на кожному тексті, а frameOf піднімається
  // по всьому ланцюгу батьків.
  var outOfScope = [];
  for (var t = 0; t < texts.length; t++) {
    var owner = frameOf(texts[t]);
    if (!owner || !byId[owner.id]) { outOfScope.push(texts[t]); continue; }
    if (!byFrame[owner.id]) byFrame[owner.id] = [];
    byFrame[owner.id].push(texts[t]);
    inScope.push(texts[t]);
  }
  return { frames: order, byFrame: byFrame, texts: inScope, all: texts, outOfScope: outOfScope };
}

function describeFills(node) {
  var fills = node.fills;
  if (fills === figma.mixed) return ['mixed'];
  if (!fills || !fills.length) return [];
  var out = [];
  for (var i = 0; i < fills.length; i++) {
    var f = fills[i];
    if (f.visible === false) continue;
    if (f.type === 'SOLID') {
      out.push(rgbToHex(f.color) + (f.opacity !== undefined && f.opacity < 1 ? ' @' + Math.round(f.opacity * 100) + '%' : ''));
    } else if (f.type === 'IMAGE') {
      out.push('image');
    } else {
      var stops = (f.gradientStops || []).map(function (s) { return rgbToHex(s.color); });
      out.push(f.type.toLowerCase().replace('gradient_', 'gradient ') + '(' + stops.join(',') + ')');
    }
  }
  return out;
}

// Компактний опис вузла. Повний варіант потрібен рідко, тому за замовчуванням
// віддаємо короткий — це прямо впливає на розмір відповіді.
// Усе, що віддає стислий опис. Просять поле поза цим набором — потрібен повний,
// інакше pickFields мовчки поверне менше, ніж просили.
var SHORT_FIELDS = ['id', 'name', 'type', 'text'];

function describe(node, full, knownFrame, withPage) {
  var out = {
    id: node.id,
    name: node.name,
    type: node.type
  };
  if (node.type === 'TEXT') out.text = node.characters;
  // Сторінку дописуємо ДО виходу: після пошуку по файлу id знайдено, а куди
  // перемикатись — ні, і саме це питання ставлять одразу після find.
  if (withPage) {
    var pgEarly = node;
    while (pgEarly && pgEarly.type !== 'PAGE') pgEarly = pgEarly.parent;
    out.page = pgEarly ? pgEarly.name : null;
  }
  if (!full) return out;
  if (node.type === 'TEXT') {
    // Шрифт і кегль однакові на десятках шарів — у стислій відповіді це чистий
    // повтор. Кому треба саме їх, візьме через fields.
    out.font = node.fontName === figma.mixed ? 'mixed' : (node.fontName.family + ' ' + node.fontName.style);
    out.size = node.fontSize === figma.mixed ? 'mixed' : Math.round(node.fontSize * 100) / 100;
  }

  // Макет часто вже відомий викликачеві — тоді не піднімаємось по дереву вдруге.
  // knownFrame === false означає «шлях і макет не потрібні зовсім»: dump
  // однаково видаляє обидва поля, а pathOf на кожному вузлі піднімається аж до
  // кореня документа і будує рядок, який летить у смітник. Окреме значення, а
  // не null, бо null передає ще й гілка countBy — і ЇЙ шлях буває потрібен.
  if (knownFrame !== false) {
    var frame = knownFrame !== undefined ? knownFrame : frameOf(node);
    out.frame = frame ? frame.name : null;
    out.path = frame ? pathOf(node, frame) : pathOf(node, null);
  }
  // Падуче поле не має валити весь опис: get і find через це переставали
  // працювати на цілому вузлі замість того, щоб позначити одне місце.
  safeField(out, 'box', function () {
    return node.width === undefined ? undefined : Math.round(node.width) + '×' + Math.round(node.height);
  });
  safeField(out, 'at', function () {
    return node.x === undefined ? undefined : Math.round(node.x) + ',' + Math.round(node.y);
  });
  try { out.fill = describeFills(node).join(' + '); }
  catch (e) { out.fill = 'помилка читання: ' + (e.message || e); }
  // Пишемо лише те, що відрізняється від звичайного: інакше «видимий» і
  // «незамкнений» повторюються на кожному вузлі й з'їдають шосту частину відповіді.
  if (node.visible === false) out.visible = false;
  if (node.locked === true) out.locked = true;
  if (node.type === 'TEXT') out.autoResize = node.textAutoResize;
  if (node.opacity !== undefined && node.opacity < 1) out.opacity = node.opacity;
  describeExtras(node, out);
  return out;
}

// Поля, які інструмент уміє ПИСАТИ, мусять бути видні й на читання — інакше
// цілий клас задач «подивись, як зараз, і приведи до системи» неможливий.
// Кожне поле додається лише коли воно змістовне: за порожні значення
// відповідь не платить.
// Кожне поле окремо: раніше один catch на всю функцію знімав усі extras
// разом, тож одне зіпсоване поле ховало решту опису.
function safeField(out, key, read) {
  try {
    var v = read();
    if (v !== undefined) out[key] = v;
  } catch (e) {
    out[key] = 'помилка читання: ' + (e && e.message ? e.message : e);
  }
}

function describeExtras(node, out) {
  try {
    if (node.layoutMode && node.layoutMode !== 'NONE') {
      // Одним рядком замість восьми полів: те саме читається, а коштує вчетверо менше.
      var pad = [node.paddingTop, node.paddingRight, node.paddingBottom, node.paddingLeft];
      var samePad = pad.every(function (v) { return v === pad[0]; });
      out.layout = node.layoutMode.toLowerCase() +
                   ' gap' + node.itemSpacing +
                   ' pad' + (samePad ? pad[0] : pad.join('/')) +
                   (node.layoutWrap === 'WRAP' ? ' wrap' : '') +
                   ' ' + node.primaryAxisAlignItems + '/' + node.counterAxisAlignItems;
    }
    if (node.layoutSizingHorizontal) {
      out.sizing = node.layoutSizingHorizontal + '×' + node.layoutSizingVertical;
    }
    if (node.constraints && (node.constraints.horizontal !== 'MIN' || node.constraints.vertical !== 'MIN')) {
      out.constraints = node.constraints.horizontal + ',' + node.constraints.vertical;
    }
    if (node.cornerRadius !== undefined && node.cornerRadius !== 0) {
      out.radius = node.cornerRadius === figma.mixed
        ? [node.topLeftRadius, node.topRightRadius, node.bottomRightRadius, node.bottomLeftRadius].join('/')
        : node.cornerRadius;
    }
    if (node.effects && node.effects.length) {
      // Сам тип тіні нічого не дає: без радіуса, зсуву й кольору її не відтворити.
      var vis = node.effects.filter(function (e) { return e.visible !== false; });
      if (vis.length) {
        out.effects = vis.map(function (e) {
          if (e.type === 'LAYER_BLUR' || e.type === 'BACKGROUND_BLUR') {
            return e.type.toLowerCase() + ' ' + e.radius;
          }
          return e.type.toLowerCase().replace('_shadow', '') + ' ' +
                 (e.offset ? e.offset.x + ',' + e.offset.y : '0,0') + ' ' +
                 e.radius + (e.spread ? '/' + e.spread : '') +
                 (e.color ? ' ' + rgbToHex(e.color) +
                            (e.color.a !== undefined && e.color.a < 1
                              ? '@' + Math.round(e.color.a * 100) + '%' : '') : '');
        }).join(' + ');
      }
    }
    // Кнопка з бордером вивантажувалась безбордерною.
    if (node.strokes && node.strokes.length) {
      out.stroke = describeFills({ fills: node.strokes }).join(' + ') +
                   (node.strokeWeight && node.strokeWeight !== figma.mixed
                      ? ' ' + node.strokeWeight + 'px' : '') +
                   (node.strokeAlign ? ' ' + node.strokeAlign.toLowerCase() : '');
    }
    if (node.layoutGrids && node.layoutGrids.length) {
      out.grids = node.layoutGrids.map(function (g) {
        return g.pattern.toLowerCase() + (g.count ? ' ×' + g.count : '') +
               (g.gutterSize !== undefined ? ' gap' + g.gutterSize : '');
      }).join(' + ');
    }
    if (node.type === 'TEXT') {
      if (node.lineHeight && node.lineHeight !== figma.mixed && node.lineHeight.unit !== 'AUTO') {
        out.lineHeight = node.lineHeight.value + (node.lineHeight.unit === 'PERCENT' ? '%' : '');
      }
      if (node.letterSpacing && node.letterSpacing !== figma.mixed && node.letterSpacing.value) {
        out.letterSpacing = node.letterSpacing.value + (node.letterSpacing.unit === 'PERCENT' ? '%' : '');
      }
      if (node.textCase && node.textCase !== 'ORIGINAL') out.textCase = node.textCase;
      if (node.textDecoration && node.textDecoration !== 'NONE') out.textDecoration = node.textDecoration;
    }

    // Головне для аудиту: відрізнити токен від хардкоду. Без цього прив'язана
    // заливка і сирий хекс виглядають однаково.
    var bound = [];
    if (node.boundVariables) {
      for (var k in node.boundVariables) if (node.boundVariables[k]) bound.push(k);
    }
    // Читаємо один раз у локальну змінну: у пісочниці кожне звернення до
    // node.fills це похід у рушій, який ще й клонує масив. Тут їх було шість
    // на вузол (дві в умові, по одній на оберт і два індексування).
    var _fills = node.fills;
    if (_fills && _fills !== figma.mixed) {
      for (var i = 0; i < _fills.length; i++) {
        if (_fills[i].boundVariables && _fills[i].boundVariables.color) {
          if (bound.indexOf('fills') === -1) bound.push('fills');
          break;   // одного зв'язаного заливання досить, щоб позначити вузол
        }
      }
    }
    if (bound.length) out.bound = bound.join(',');

    // Так само з локальними стилями: «текст поза стилем» видно лише звідси.
    var st = {};
    if (node.fillStyleId) st.fill = node.fillStyleId;
    if (node.strokeStyleId) st.stroke = node.strokeStyleId;
    if (node.textStyleId && node.textStyleId !== figma.mixed) st.text = node.textStyleId;
    if (node.effectStyleId) st.effect = node.effectStyleId;
    if (Object.keys(st).length) out.styles = st;

    // Відірваний інстанс інакше не відрізнити від звичайного фрейма.
    if (node.type === 'INSTANCE') {
      var mc = node.mainComponent;
      out.of = mc ? { id: mc.id, name: mc.name, key: mc.key } : 'відірваний';
    }
    if (node.type === 'COMPONENT' || node.type === 'COMPONENT_SET') {
      if (node.key) out.key = node.key;
    }

    // Абсолютні координати потрібні, щоб вирівнювати вузли з РІЗНИХ контейнерів:
    // локальні x/y між різними батьками непорівнянні.
    if (node.absoluteBoundingBox) {
      out.abs = Math.round(node.absoluteBoundingBox.x) + ',' + Math.round(node.absoluteBoundingBox.y);
    }
  } catch (e) { out.extrasError = String(e.message || e); }
}

// Присвоєння неіснуючого поля в JS мовчки створює його в пам'яті, і виклик
// виглядає успішним, хоча в документі не змінилось нічого. setProps від цього
// захищений давно; ці операції писали навпростець і брехали.
// Перечитати поле і звірити з наміром. Дисципліна «пиши і перевір» була
// застосована до тексту й властивостей, але не до заливок, обводок, ефектів,
// лейауту, змінних і структурних операцій — тринадцять операцій звітували
// успіхом, не подивившись. containsIntent терпить дописані Figma поля і
// округлення, тож хибних провалів не дає.
function verifyWrite(node, field, want, opName) {
  if (want === undefined) return node[field];   // немає наміру — немає що звіряти
  var got = node[field];
  if (got === figma.mixed) return got;
  if (!containsIntent(got, want)) {
    // Кидаємо ПІСЛЯ запису, тож викликач мусить знати, що документ уже
    // зачеплено: інакше найімовірніша його дія — повтор — подвоїть правку
    // на неідемпотентній операції.
    var errW = new Error(opName + ': запис у «' + field + '» не дійшов до документа. ' +
                    'Просили ' + String(JSON.stringify(want)).slice(0, 160) +
                    ', у вузлі ' + String(JSON.stringify(got)).slice(0, 160) +
                    (node.parent && node.parent.layoutMode && node.parent.layoutMode !== 'NONE'
                      ? ' — можливо, значення задає автолейаут «' + node.parent.name + '»' : '') +
                    (node.type === 'INSTANCE' ? ' — можливо, значення задає майстер-компонент' : ''));
    errW.partial = { touched: [node.id], field: field, op: opName };
    throw errW;
  }
  return got;
}

function assertHas(node, field, opName) {
  if (!(field in node)) {
    throw new Error('У вузла ' + node.type + ' немає «' + field + '», ' +
                    'тож ' + opName + ' на ньому не спрацює');
  }
}

// 🔴 `figma.getNodeByIdAsync` НЕ резолвить дітей інстансів. Їхній id має вигляд
// `I<інстанс>;<вузол-у-компоненті>`, і на такому виклик не повертається взагалі:
// обробник плагіна зависає, місток здається через 10 с, і назовні це виглядало
// як «Unable to establish connection to Figma». Заміряно: ping 0,04 с,
// find 0,14 с, get на такому id — 10 с і обрив, щоразу.
// `findAll` при цьому знаходить ці вузли миттєво, бо йде по живому дереву.
// Тому для складених id шукаємо обходом. Кеш на виклик: у пакеті таких
// звернень десятки, а обхід сторінки коштує помітно.
var _byIdCache = null;

function _scanPageForId(id) {
  if (_byIdCache && _byIdCache.page === figma.currentPage.id && _byIdCache.map[id]) {
    return _byIdCache.map[id];
  }
  var map = {};
  var all = figma.currentPage.findAll(function () { return true; });
  for (var i = 0; i < all.length; i++) map[all[i].id] = all[i];
  _byIdCache = { page: figma.currentPage.id, map: map };
  return map[id] || null;
}

async function nodeById(id) {
  var node = null;
  if (String(id).indexOf(';') !== -1) {
    // Дитина інстанса. Прямий пошук по id тут не працює, одразу обхід.
    node = _scanPageForId(id);
  } else {
    node = await figma.getNodeByIdAsync(id);
    if (!node) node = _scanPageForId(id);
  }
  if (!node) throw new Error('Немає вузла з id ' + id);
  return node;
}

// Зменшує кегль так, щоб шар повернувся до ширини, яку мав до заміни.
// Потрібно, коли переклад довший за оригінал і налазить на сусідній елемент.
// Має сенс лише для авторозміру по ширині: у шарів з фіксованою шириною
// текст переноситься сам і кегль чіпати не можна.
function shrinkToWidth(node, widthBefore) {
  if (node.textAutoResize !== 'WIDTH_AND_HEIGHT') return null;
  var w = node.width;
  if (w <= widthBefore + 0.5) return null;
  var ratio = widthBefore / w;
  var segs = node.getStyledTextSegments(['fontSize']);
  var minSize = null;
  for (var i = 0; i < segs.length; i++) {
    var size = Math.max(1, Math.round(segs[i].fontSize * ratio * 100) / 100);
    node.setRangeFontSize(segs[i].start, segs[i].end, size);
    if (minSize === null || size < minSize) minSize = size;
  }
  return { ratio: Math.round(ratio * 1000) / 1000, fontSize: minSize };
}

// ============================ фічі поверх ядра ============================

// Словник це плоский набір «оригінал → переклад», де переклад це рядок або
// {one, two}. Файл словника цілком чи масив — найчастіші одруківки, і без
// перевірки вони мовчки давали «нічого не знайдено, отже чисто».
function assertDictShape(dict) {
  if (Array.isArray(dict)) {
    throw new Error('Словник має бути обʼєктом «оригінал → переклад», а не списком');
  }
  var keys = Object.keys(dict);
  if (keys.indexOf('languages') !== -1) {
    throw new Error('Схоже, передано весь файл словника. Потрібен вміст однієї мови: ' +
                    'languages.<КОД>, або назва словника разом із lang.');
  }
  for (var i = 0; i < keys.length; i++) {
    var v = dict[keys[i]];
    var okShape = typeof v === 'string' ||
                  (v && typeof v === 'object' && !Array.isArray(v) && typeof v.one === 'string');
    if (!okShape) {
      throw new Error('Значення для «' + keys[i] + '» має бути рядком або {one, two}, а не ' +
                      (Array.isArray(v) ? 'списком' : typeof v));
    }
  }
}

// Масова заміна тексту за словником, який приходить ззовні.
// dict: { "оригінал": "ціль" } або { "оригінал": { one, two } }
async function replaceText(dict, opts) {
  if (!dict || typeof dict !== 'object') throw new Error('Потрібен словник у полі dict');
  assertDictShape(dict);
  opts = opts || {};

  // Не opts.scope: конверт дозволяє однойменний параметр, і рядок «file»
  // звідти підмінював би зібраний обсяг об'єктом іншого типу.
  var scope = opts.sharedScope || collectTexts(opts.exclude);
  var texts = scope.texts;

  var index = {};
  Object.keys(dict).forEach(function (k) { index[norm(k)] = dict[k]; });

  var todo = [], skippedLocked = 0, skippedHidden = 0, alreadyDone = 0;
  // Після вдалої заміни оригіналів на сторінці вже немає, тож упізнати
  // «повторний запуск» можна лише по цільових рядках.
  var targetSet = {};
  Object.keys(dict).forEach(function (k) {
    var v = dict[k];
    // Значення покажчика — сам ключ словника. З true всі збіги лягали в один
    // кошик, покриття назавжди дорівнювало одиниці, і гілка «уже перекладено»
    // була недосяжною для будь-якого словника від чотирьох записів.
    if (typeof v === 'string') targetSet[norm(v)] = k;
    else if (v && v.one) { targetSet[norm(v.one)] = k; if (v.two) targetSet[norm(v.two)] = k; }
  });
  // Рахуємо не шари, а РІЗНІ записи словника, чия ціль трапилась на сторінці.
  // Тридцять однакових кнопок «OK» — це один запис, а не тридцять доказів
  // того, що сторінку перекладено.
  var coveredEntries = {};
  for (var ai = 0; ai < texts.length; ai++) {
    var hit = targetSet[norm(texts[ai].characters)];
    if (hit) { alreadyDone++; coveredEntries[hit] = true; }
  }
  var coverage = Object.keys(coveredEntries).length;
  for (var i = 0; i < texts.length; i++) {
    var entry = index[norm(texts[i].characters)];
    if (!entry) continue;
    var target = pickTarget(texts[i].characters, entry);
    if (target === texts[i].characters) continue;
    // Замкнений шар дизайнер замкнув навмисно — це пряме «не чіпай».
    // Прихований може бути чернеткою або дублем під обводку. За замовчуванням
    // обидва пропускаємо; хто знає, що робить, вимикає прапорцем.
    if (opts.skipLocked !== false && texts[i].locked) { skippedLocked++; continue; }
    if (opts.skipHidden !== false && !texts[i].visible) { skippedHidden++; continue; }
    todo.push({ node: texts[i], target: target });
  }

  var report = {
    // Без файлу і сторінки звіт неможливо звірити після обриву, а команда
    // могла пролежати в черзі три хвилини й лягти вже на іншу сторінку.
    file: figma.root.name, page: figma.currentPage.name,
    scanned: texts.length, changed: 0, skipped: texts.length - todo.length,
    shrunk: [], needsManual: [], locked: 0, hidden: 0, errors: [], samples: [],
    inInstance: [], skippedLocked: skippedLocked, skippedHidden: skippedHidden,
    outOfScope: scope.outOfScope ? scope.outOfScope.length : 0
  };

  // Той самий сторож, що вже є в прийманні: словник не з тієї сторінки давав
  // «changed: 0» без жодного слова, і це читається як «міняти не було чого».
  if (!todo.length && texts.length) {
    // Розрізняємо три різні «нуль»: уже перекладено, збіги були але шари
    // замкнені чи сховані, і справді нічого не знайдено. Раніше всі три
    // давали той самий алярм «не та сторінка», зокрема на повторному запуску.
    // Замок важливіший за «вже перекладено»: там є що зробити, просто не дали.
    if (skippedLocked || skippedHidden) {
      report.status = 'УСІ ЗБІГИ ПРОПУЩЕНО: ' + (skippedLocked + skippedHidden) +
                      ' шарів замкнені або сховані. Зняти замок або додати ' +
                      'skipLocked:false / skipHidden:false';
    } else if (coverage >= Math.max(1, Math.ceil(Object.keys(dict).length / 3))) {
      // Міряємо ПОКРИТТЯ словника, а не кількість збігів: тридцять однакових
      // шарів з одним і тим самим рядком — це один запис, і доказом
      // перекладеної сторінки він не є.
      report.status = 'УЖЕ ПЕРЕКЛАДЕНО: покрито ' + coverage + ' з ' +
                      Object.keys(dict).length + ' записів словника (' + alreadyDone +
                      ' шарів), міняти нічого';
    } else {
      report.status = 'ЖОДНОГО ЗБІГУ: серед ' + texts.length +
                      ' текстових шарів не знайшлось жодного рядка словника' +
                      (coverage ? ' (покрито лише ' + coverage + ' з ' +
                                  Object.keys(dict).length + ' записів словника — замало, ' +
                                  'щоб вважати сторінку перекладеною)' : '') +
                      ' — схоже, не та сторінка або не той словник';
    }
  }

  if (opts.dryRun) {
    report.plan = todo.slice(0, opts.limit || 50).map(function (t) {
      return { id: t.node.id, from: t.node.characters, to: t.target };
    });
    report.willChange = todo.length;
    return report;
  }

  await preloadFonts(todo.map(function (t) { return t.node; }));

  var ownsRepProgress = startProgress(todo.length, 'replaceText');
  for (var j = 0; j < todo.length; j++) {
    stepProgress(ownsRepProgress, j);
    var node = todo[j].node, target = todo[j].target;
    try {
      // Шар зі змішаним стилем — єдиний випадок, де заміна ЇДЕ візуально:
      // присвоєння characters розкладає старі стилі по індексах символів нового
      // рядка. Тому за замовчуванням не чіпаємо, а віддаємо на ручну правку.
      if (node.getStyledTextSegments(['fontName', 'fontSize', 'fills']).length > 1) {
        if (!opts.allowMixed) {
          report.needsManual.push({ id: node.id, text: node.characters, to: target,
                                    reason: 'змішаний стиль у межах шару' });
          report.skipped++;
          continue;
        }
        report.mixed = (report.mixed || 0) + 1;
      }
      // Правка всередині інстанса створює локальний override, який зникне при
      // оновленні майстер-компонента. Виглядає як успіх, живе до першого оновлення.
      if (inInstance(node) && report.inInstance.length < 20) {
        report.inInstance.push({ id: node.id, text: target });
      }
      if (node.locked) report.locked++;
      if (!node.visible) report.hidden++;

      var widthBefore = node.width;
      node.characters = target;
      // Решта родини (setText, setTexts) звіряє записане; без цього саме
      // масова заміна лишалась єдиною, що вірить сеттеру на слово.
      if (norm(node.characters) !== norm(target)) {
        report.errors.push({ id: node.id, error: 'текст не прийнявся', text: node.characters });
        continue;
      }
      report.changed++;
      if (report.samples.length < 5) report.samples.push(node.characters);

      if (opts.fit) {
        // Ширина гліфів нелінійна по кеглю, тож одна ітерація не гарантує влучання.
        // Перечитуємо ширину і чесно кажемо, коли не вклались.
        var sh = shrinkToWidth(node, widthBefore);
        if (sh) {
          var entry2 = { id: node.id, text: target, fontSize: sh.fontSize,
                         widthAfter: Math.round(node.width) };
          if (node.width > widthBefore + 0.5) entry2.fitFailed = true;
          report.shrunk.push(entry2);
        }
      }
    } catch (e) {
      report.errors.push({ id: node.id, error: String(e && e.message ? e.message : e) });
    }
  }
  endProgress(ownsRepProgress);
  return report;
}

// Приймання: чи не лишилось на сторінці рядків, які словник мав замінити.
function verifyText(dict, opts) {
  if (!dict || typeof dict !== 'object') throw new Error('Потрібен словник у полі dict');
  // Порожній словник не має чого шукати, тож «чисто» був би тавтологією:
  // саме так виглядає словник, зібраний не під тим ключем.
  if (!Object.keys(dict).length) throw new Error('Словник порожній: приймати нічого');
  // Форма теж має значення: найчастіша одруківка — передати весь файл словника
  // (з полем languages) або масив. Обидва проходили як «словник» і давали «чисто».
  assertDictShape(dict);
  opts = opts || {};

  var index = {}, targets = {};
  Object.keys(dict).forEach(function (k) {
    var raw = dict[k];
    var same = typeof raw === 'string' ? norm(raw) === norm(k)
             : (raw && raw.one ? norm(raw.one) === norm(k) : false);
    // Пара «оригінал → той самий рядок» означає «лишити як є» (бренди,
    // числа, назви). Заміна їх коректно пропускає, а приймання рахувало
    // залишком — і сварилось на кожному запуску з реальним словником.
    if (!same) index[norm(k)] = true;
    // Ціль теж кладемо в окремий покажчик: якщо на сторінці немає ні
    // оригіналів, ні перекладів, значить дивимось не туди — і про це треба
    // сказати, а не рапортувати «чисто».
    var v = dict[k];
    if (typeof v === 'string') targets[norm(v)] = k;
    else if (v && v.one) { targets[norm(v.one)] = k; if (v.two) targets[norm(v.two)] = k; }
  });
  var coveredTargets = {};

  var scope = opts.sharedScope || collectTexts(opts.exclude);
  // Приймання мусить дивитись ШИРШЕ за заміну, інакше воно ходить тією самою
  // сліпою плямою і підтверджує саме себе. Беремо всі тексти сторінки, а не
  // лише ті, які заміна вважала своїми.
  var inScopeIds = {};
  for (var q = 0; q < scope.texts.length; q++) inScopeIds[scope.texts[q].id] = true;
  var pool = scope.all || scope.texts;
  var result = {
    file: figma.root.name, page: figma.currentPage.name,
    checked: scope.texts.length, matched: 0, clean: true, leftovers: [], byFrame: {}
  };

  for (var i = 0; i < pool.length; i++) {
    var node = pool[i];
    var text = norm(node.characters);
    // Рахуємо ОКРЕМО: збіг із джерелом означає «є що перекладати», збіг із
    // ціллю — «схоже, уже переклали». Разом вони давали «чисто» над
    // недоторканим документом на одній випадковій колізії.
    if (index[text]) result.matchedSources = (result.matchedSources || 0) + 1;
    if (targets[text]) {
      result.matchedTargets = (result.matchedTargets || 0) + 1;
      coveredTargets[targets[text]] = true;
    }
    if (targets[text] || index[text]) result.matched = (result.matched || 0) + 1;
    if (!index[text]) continue;
    var frame = frameOf(node);
    var fname = frame ? frame.name : '(поза макетом)';
    var hit = {
      id: node.id, frame: fname, path: frame ? pathOf(node, frame) : node.name,
      text: node.characters, visible: node.visible, locked: node.locked
    };
    if (inScopeIds[node.id]) {
      // Не замінене там, де мали замінити, — це провал приймання.
      result.clean = false;
      result.byFrame[fname] = (result.byFrame[fname] || 0) + 1;
      result.leftovers.push(hit);
    } else {
      // А це знахідка за межами обсягу заміни: у виключеному макеті, у групі
      // верхнього рівня чи просто на полотні. Провалом не рахуємо (виключали
      // навмисно), але й мовчати не можна — саме тут ховається «чисто» при
      // неперекладеному тексті на видному місці.
      if (!result.outsideScope) result.outsideScope = [];
      if (result.outsideScope.length < 50) result.outsideScope.push(hit);
      result.outsideCount = (result.outsideCount || 0) + 1;
    }
  }
  // Нуль перевірених вузлів це не «чисто», це «не туди дивились». Запуск на
  // не тій сторінці інакше виглядав би як успіх.
  if (result.checked === 0) {
    result.clean = false;
    result.status = 'ПОРОЖНІЙ ОБСЯГ: жодного текстового шару не перевірено';
  } else if (!result.matchedSources &&
             Object.keys(coveredTargets).length <
               Math.max(1, Math.ceil(Object.keys(dict).length / 3))) {
    // Жоден рядок словника не трапився на сторінці — типовий запуск не на тій
    // сторінці або не з тим словником. «Чисто» тут означало б, що переклад
    // виконано, хоча його не було де виконувати.
    result.clean = false;
    result.status = 'ЖОДНОГО ЗБІГУ: перевірено ' + result.checked +
                    ' шарів; джерел словника не знайдено, а цілей покрито лише ' +
                    Object.keys(coveredTargets).length + ' з ' + Object.keys(dict).length +
                    ' — замало, щоб вважати ' +
                    'сторінку перекладеною. Схоже, не та сторінка або не той словник';
  }
  return result;
}

// Інвентаризація сторінки: що написано, яким шрифтом і кольором, де лежить.
function inventory(opts) {
  opts = opts || {};
  var scope = collectTexts(opts.exclude);
  var result = { page: figma.currentPage.name, frames: [], strings: {}, palette: {} };
  // Найбільший ризик роздутої відповіді саме тут: сторінка з сотнями текстів,
  // де кожен у повному описі коштує близько трьохсот символів. Зведення (які рядки
  // й кольори є та скільки разів) відповідає на більшість питань і коштує
  // на порядок менше, тому подробиці треба попросити явно: detail:true.
  // limit тут лише обмежує подробиці, а не вмикає їх: інакше «обмеж мені
  // відповідь» давало б удесятеро більшу відповідь, ніж дефолт.
  var detail = opts.detail === true || opts.fields !== undefined;
  var limit = opts.limit || 0;
  var shown = 0;

  function bump(map, key) { if (key) map[key] = (map[key] || 0) + 1; }
  var uniqueStrings = 0;

  for (var i = 0; i < scope.frames.length; i++) {
    var frame = scope.frames[i];
    var texts = scope.byFrame[frame.id] || [];
    var entry = {
      frame: frame.name,
      size: Math.round(frame.width) + '×' + Math.round(frame.height),
      count: texts.length
    };
    if (detail) entry.texts = [];
    for (var t = 0; t < texts.length; t++) {
      // Рядки й палітру рахуємо завжди, а докладний опис можна обмежити.
      if (detail && (!limit || shown < limit)) {
        entry.texts.push(pickFields(describe(texts[t], true, frame), opts.fields));
        shown++;
      } else if (detail) {
        result.truncated = (result.truncated || 0) + 1;
      }
      bump(result.strings, norm(texts[t].characters));
      uniqueStrings++;
      var fills = describeFills(texts[t]);
      for (var f = 0; f < fills.length; f++) bump(result.palette, fills[f]);
    }
    result.frames.push(entry);
  }
  // Навіть зведення має стелю: сторінка на тисячі текстів роздула б і його.
  var cap = opts.strings === undefined ? 300 : opts.strings;
  var keys = Object.keys(result.strings);
  if (keys.length > cap) {
    keys.sort(function (a, b) { return result.strings[b] - result.strings[a]; });
    var trimmed = {};
    for (var kk = 0; kk < cap; kk++) trimmed[keys[kk]] = result.strings[keys[kk]];
    result.strings = trimmed;
    result.stringsTotal = keys.length;
    result.stringsShown = cap;
  }
  // Таблиця замість масиву об'єктів: ті самі дані, приблизно на третину дешевше.
  var fmtIn = pickEnum(opts.format, ['json', 'tsv'], 'json', 'format');
  if (fmtIn === 'tsv' && !detail) {
    // Просив таблицю, а подробиць не просив: таблиці ні з чого будувати.
    // Мовчки віддати JSON означало б проігнорувати прохання.
    throw new Error('format:"tsv" потребує detail:true — інакше подробиць по шарах немає');
  }
  if (fmtIn === 'tsv' && detail) {
    var flat = [];
    for (var fi = 0; fi < result.frames.length; fi++) {
      var fr = result.frames[fi];
      for (var ti = 0; ti < (fr.texts || []).length; ti++) {
        flat.push(Object.assign({ frame: fr.frame }, fr.texts[ti]));
      }
      delete fr.texts;
    }
    result.tsv = toTsv(flat);
  }
  return result;
}

async function exportNodes(opts) {
  opts = opts || {};
  // Раніше розширення бралось із довільного рядка: format:"WEBP" давав
  // ekran.webp, який місток не приймав, а команда звітувала успіхом.
  var format = pickEnum(opts.format, ['png', 'jpg', 'svg', 'pdf'], 'png', 'format').toUpperCase();
  var scale = opts.scale || 1;

  var targets;
  if (opts.ids && !opts.ids.length) {
    // Для запису порожній список це відмова, а тут він мовчки означав
    // «вивантажити все» — тобто розширення обсягу замість звуження.
    throw new Error('Порожній ids[]: вивантажувати нічого. Прибери параметр, ' +
                    'якщо треба всі макети сторінки.');
  }
  if (opts.ids && opts.ids.length) {
    targets = [];
    for (var i = 0; i < opts.ids.length; i++) targets.push(await nodeById(opts.ids[i]));
  } else {
    var skip = {};
    (opts.exclude || []).forEach(function (n) { skip[n] = true; });
    targets = topLevelFrames(false).filter(function (f) { return !skip[f.name]; });
    if (opts.match) {
      var re = new RegExp(opts.match);
      targets = targets.filter(function (f) { return re.test(f.name); });
    }
  }

  var settings = { format: format };
  if (format === 'PNG' || format === 'JPG') settings.constraint = { type: 'SCALE', value: scale };
  // Типово Figma розширює межі експорту тінями й розмиттями, тож банер
  // 120×700 виходить файлом 255×700. Для складання бандла потрібен точний
  // розмір рамки, а не її візуальна обгортка.
  if (opts.absoluteBounds) settings.useAbsoluteBounds = true;

  var files = [], listing = [], failed = [], usedNames = {}, renamed = [];
  // Скільки макетів рендеримо одночасно. Послідовно повільно, всі разом —
  // забагато пам'яті; на дрібних макетах поріг можна піднімати.
  var BATCH = opts.concurrency || 4;
  for (var b = 0; b < targets.length; b += BATCH) {
    var slice = targets.slice(b, b + BATCH);
    // Кожен рендер ловить свою помилку окремо: інакше один проблемний макет
    // викинув би всю вже зроблену роботу і довелось би починати спочатку.
    var done = await Promise.all(slice.map(function (n) {
      return n.exportAsync(settings)
        .then(function (bytes) { return { node: n, bytes: bytes }; })
        .catch(function (e) { return { node: n, error: String(e && e.message ? e.message : e) }; });
    }));
    for (var d = 0; d < done.length; d++) {
      var node = done[d].node;
      var base = safeName((opts.prefix ? opts.prefix + '-' : '') + node.name);
      var ext = '.' + format.toLowerCase();
      var name = base + ext;
      if (done[d].error) {
        failed.push({ name: name, error: done[d].error });
        continue;
      }
      // Два макети з однаковою назвою давали один файл, а звіт рапортував два.
      // Мовчазна втрата половини експорту помічається вже після здачі роботи.
      if (usedNames[name]) {
        var uniq = base + '-' + node.id.replace(/[^0-9A-Za-z]/g, '') + ext;
        renamed.push({ from: name, to: uniq });
        name = uniq;
      }
      usedNames[name] = true;
      files.push({ name: name, bytes: done[d].bytes });
      listing.push({
        name: name,
        size: Math.round(node.width * scale) + '×' + Math.round(node.height * scale),
        bytes: done[d].bytes.length
      });
    }
  }
  var result = { files: files, listing: listing, page: figma.currentPage.name };
  // Нуль файлів легко прочитати як «зроблено», якщо не сказати прямо.
  if (!targets.length) {
    result.status = opts.match
      ? 'ЖОДНОГО ЗБІГУ: під «' + opts.match + '» не підпав жоден макет сторінки'
      : 'НІЧОГО ВИВАНТАЖУВАТИ: на сторінці немає макетів верхнього рівня';
  }
  if (failed.length) result.failed = failed;
  if (renamed.length) result.renamed = renamed;
  return result;
}

// ============================ реєстр операцій ============================

// Ключі, які має право нести будь-яка команда.
// requestId і queuedAt додає сам місток, тому вони мусять бути тут: без них
// перевірка відхиляла КОЖНУ команду, що йшла не з поля плагіна, а по дроту.
// Операції, що нічого не змінюють: у підсумку масової правки вони не мають
// зараховуватись як зроблена робота.

// Навігація: документ не змінюють, але й читанням не є. Раніше кожна з них
// давала +1 до «зроблено», не зачепивши макет.
var NAVIGATION_OPS = ['usePage', 'setSelection', 'checkpoint'];

// Поля, які додає сам місток: викликач їх не пише і бачити в підказці не мусить.
var TRANSPORT_KEYS = ['op', 'requestId', 'queuedAt'];
// Поля, які має право дописати викликач до будь-якої команди.
var CALLER_KEYS = ['expectFile', 'expectPage', 'full', 'fields',
                   'continueOnError', 'skipLocked', 'skipHidden'];
var ENVELOPE_KEYS = TRANSPORT_KEYS.concat(CALLER_KEYS);

// Мапа «операція → дозволені параметри», побудована з того самого реєстру,
// який агент читає через {"op":"ops"}. Одне джерело, тож розійтись вони не можуть.
var PARAM_INDEX = null;
function paramsOf(name) {
  if (!PARAM_INDEX) {
    PARAM_INDEX = Object.create(null);
    for (var i = 0; i < OPS.length; i++) {
      // Без чистого об'єкта назви на кшталт constructor чи __proto__
      // проходили б як дозволені параметри.
      var set = Object.create(null);
      var list = OPS[i].params || [];
      for (var j = 0; j < list.length; j++) {
        // 'id|ids[]' це два імені; 'items[{id,text}]' — одне.
        var parts = String(list[j]).split('|');
        for (var k = 0; k < parts.length; k++) {
          var m = parts[k].match(/^[a-zA-Z][a-zA-Z0-9]*/);   // base64 це одне імʼя, не «base»
          if (m) set[m[0]] = true;
        }
      }
      PARAM_INDEX[OPS[i].op] = set;
    }
  }
  return PARAM_INDEX[name];
}

// Одруківка в назві параметра — найдорожча помилка з можливих: фільтр мовчки
// ігнорується, і замість відмови приходить упевнена відповідь по ВСЬОМУ файлу.
// Тому перевіряємо ключі на вході, а не гілку за гілкою.
function assertKnownParams(op) {
  var allowed = paramsOf(op.op);
  if (!allowed) return;                       // операції немає в реєстрі — розбереться switch
  var bad = [];
  for (var key in op) {
    if (ENVELOPE_KEYS.indexOf(key) !== -1 || allowed[key]) continue;
    bad.push(key);
  }
  if (!bad.length) return;
  var known = Object.keys(allowed).concat(CALLER_KEYS);
  known = known.filter(function (k, i) { return known.indexOf(k) === i; }).sort();
  throw new Error('Операція «' + op.op + '» не знає параметр' +
                  (bad.length > 1 ? 'ів: ' : 'а: ') + bad.join(', ') +
                  '. Приймає: ' + known.join(', '));
}

async function rpc(op) {
  // Команда могла пролежати в черзі, поки перемкнули файл або сторінку.
  if (op.expectFile !== undefined && figma.root.name !== op.expectFile) {
    throw new Error('Відкрито «' + figma.root.name + '», а команда для «' + op.expectFile + '»');
  }
  if (op.expectPage !== undefined && figma.currentPage.name !== op.expectPage) {
    throw new Error('Активна «' + figma.currentPage.name + '», а команда для «' + op.expectPage + '»');
  }

  assertKnownParams(op);

  // Вимикач свідомо не читається з команди: інакше єдиний механізм відкоту
  // знімався б параметром, якого немає в жодному описі.
  if (!CHECKPOINTS_OFF) await autoCheckpoint(op);

  // Одна й та сама правка на десятках вузлів — найчастіший масовий сценарій.
  // Без цього агент або робить N круго-обігів, або вручну складає batch із
  // N майже однакових об'єктів; і те, і те коштує в рази дорожче.
  if (op.ids && FANOUT.indexOf(op.op) !== -1) {
    // Типовий ланцюг find → ids[] → масова правка: якщо фільтр схибив і
    // повернув нуль, правка звітувала «done:0, failed:[]», тобто успіхом.
    if (!op.ids.length) {
      throw new Error('Порожній ids[]: правити нічого. Схоже, пошук нічого не знайшов.');
    }
    var many = { done: 0, failed: [], skippedLocked: 0, skippedHidden: 0 };
    var ownsProgress = startProgress(op.ids.length, op.op);
    for (var fi = 0; fi < op.ids.length; fi++) {
      stepProgress(ownsProgress, fi);
      var one = Object.assign({}, op);
      delete one.ids;
      one.id = op.ids[fi];
      try {
        // ids[] зазвичай приходить з find, який замкнені шари теж віддає.
        // Замок дизайнер поставив навмисно — масовий шлях мусить поважати
        // його так само, як це робить заміна тексту.
        var victim = await nodeById(one.id);
        if (op.skipLocked !== false && victim.locked) { many.skippedLocked++; continue; }
        if (op.skipHidden !== false && victim.visible === false) { many.skippedHidden++; continue; }
        await rpc(one);
        many.done++;
      } catch (e) {
        var item = { id: op.ids[fi], error: String(e && e.message ? e.message : e) };
        // Без стелі перелік невдач на чотирьохстах вузлах сам стає
        // найбільшою частиною відповіді.
        if (many.failed.length >= 50) {
          many.failedMore = (many.failedMore || 0) + 1;
          if (e && e.partial) many.touched = (many.touched || 0) + 1;
          continue;
        }
        // Операція могла впасти вже ПІСЛЯ часткового запису. Без цього
        // «done: 0» читалось як «нічого не сталось», хоча змінилось усе.
        if (e && e.partial) {
          item.partial = e.partial;
          many.touched = (many.touched || 0) + 1;
        }
        many.failed.push(item);
      }
    }
    // Без цього будь-яка операція з ids[] обходила зупинку batch: вона
    // поверталась «успішно» навіть коли впало все, і решта правок лягала
    // на стан, якого ніхто не перевіряв.
    endProgress(ownsProgress);
    if (many.failed.length && op.continueOnError !== true) {
      var err = new Error('Не вдалось на ' + many.failed.length + ' з ' + op.ids.length +
                          ' вузлів. Перший: ' + many.failed[0].error +
                          (many.touched ? '. УВАГА: ' + many.touched +
                           ' вузлів встигли частково змінитись — дивись partial' : '') +
                          '. Додай continueOnError:true, якщо решту треба доробити попри це.');
      err.partial = many;
      throw err;
    }
    return many;
  }

  switch (op.op) {

    // ---- орієнтування ----
    case 'ping':
      return { pong: true, file: figma.root.name, page: figma.currentPage.name, ops: OPS.length };

    // Звільнити канал, якщо це НЕ той документ. Коли у Figma відкрито два
    // вікна і в обох живе плагін, місток роздає команди по черзі: зміряно
    // 14.09, десять пінгів поспіль дали рівно 5 і 5. Втрати даних немає
    // (`expectFile` відхиляє чужі команди), але половина походів іде в нікуди,
    // і людині доводиться закривати зайве вікно руками.
    //
    // Тут навпаки: команда адресована саме ЧУЖОМУ, і чужий іде сам.
    // `expectFile` до неї НЕ додається — інакше її відхилив би той, кому вона
    // й призначена.
    case 'release': {
      var keepFile = String(op.file || '');
      if (!keepFile) throw new Error('release: потрібен file — документ, який лишається');
      if (figma.root.name === keepFile) return { kept: true, file: figma.root.name };
      // Закриваємось ПІСЛЯ відповіді: `closePlugin` уриває плагін негайно, і
      // результат не встиг би дійти до містка, а той чекав би повний таймаут.
      setTimeout(function () { figma.closePlugin(); }, 1200);
      return { released: true, file: figma.root.name, keep: keepFile };
    }

    // Самоопис із параметрами: агент має дізнаватись сигнатуру з самого
    // інструмента, а не з документації, яка застаріває швидше за код.
    case 'ops':
      // Повний реєстр коштує близько семи тисяч символів і дублює опис
      // інструмента, тож за замовчуванням віддаємо самі сигнатури (втричі дешевші).
      if (op.full) return OPS;
      return OPS.map(function (o) {
        return o.op + '(' + (o.params || []).join(',') + ')';
      });

    case 'pages':
      return figma.root.children.map(function (p) { return { id: p.id, name: p.name }; });

    case 'usePage': {
      var target = figma.root.children.filter(function (p) {
        return op.id ? p.id === op.id : p.name === op.name;
      })[0];
      if (!target) throw new Error('Немає сторінки ' + (op.id || op.name));
      await figma.setCurrentPageAsync(target);
      // На цьому тримається весь expectPage: якщо сторінка не перемкнулась,
      // усі наступні команди підуть не туди.
      if (figma.currentPage.id !== target.id) {
        throw new Error('Сторінка не перемкнулась: активна лишилась «' +
                        figma.currentPage.name + '»');
      }
      return { page: target.name, id: target.id };
    }

    case 'createPage': {
      var np = figma.createPage();
      np.name = op.name || 'Page';
      return { id: np.id, name: np.name };
    }

    case 'selection':
      return figma.currentPage.selection.map(function (n) { return describe(n, !!op.full); });

    case 'setSelection': {
      var sel = [];
      for (var s = 0; s < (op.ids || []).length; s++) sel.push(await nodeById(op.ids[s]));
      figma.currentPage.selection = sel;
      if (op.zoom) figma.viewport.scrollAndZoomIntoView(sel);
      // Повертали запитане, а не прочитане — те саме, що вже полагодили в setFont.
      var nowSel = figma.currentPage.selection || [];
      if (nowSel.length !== sel.length) {
        throw new Error('Виділення не прийнялось: просили ' + sel.length +
                        ' вузлів, у документі ' + nowSel.length);
      }
      return { selected: nowSel.length };
    }

    // ---- читання ----
    // Пошук по будь-якому типу вузла. Повертає стислий опис, якщо не просили повний.
    case 'find': {
      // Пошук лише по поточній сторінці блокує і аудит файлу, і роботу в межах
      // одного екрана. Тому обсяг задається явно: піддерево, сторінка або файл.
      if (op.scope !== undefined && op.scope !== 'file' && op.scope !== 'page') {
        throw new Error('scope буває "page" (типово) або "file", а не «' + op.scope + '»');
      }
      var searchIn = [];
      if (op.withinId) searchIn = [await nodeById(op.withinId)];
      else if (op.scope === 'file') {
        // Сторінки в Figma вантажаться на вимогу: без цього пошук по файлу
        // мовчки не бачив тих, у які ще не заходили.
        if (typeof figma.loadAllPagesAsync === 'function') await figma.loadAllPagesAsync();
        for (var pg = 0; pg < figma.root.children.length; pg++) {
          if (typeof figma.root.children[pg].loadAsync === 'function') {
            await figma.root.children[pg].loadAsync();
          }
          searchIn.push(figma.root.children[pg]);
        }
      } else searchIn = [figma.currentPage];

      var match = function (n) {
        if (op.type && n.type !== op.type) return false;
        if (op.nameContains !== undefined && n.name.indexOf(op.nameContains) === -1) return false;
        if (op.nameMatches !== undefined && !new RegExp(op.nameMatches).test(n.name)) return false;
        if (op.textEquals !== undefined) {
          if (n.type !== 'TEXT' || norm(n.characters) !== norm(op.textEquals)) return false;
        }
        if (op.textContains !== undefined) {
          if (n.type !== 'TEXT' || n.characters.indexOf(op.textContains) === -1) return false;
        }
        if (op.visible !== undefined && n.visible !== op.visible) return false;
        if (op.locked !== undefined && n.locked !== op.locked) return false;

        // Фільтри під аудит: знайти хардкод замість токена, текст поза стилем,
        // відірвані інстанси. Без них «знайди всі порушення системи» неможливе.
        if (op.fillEquals !== undefined) {
          var fl = describeFills(n);
          if (fl.indexOf(op.fillEquals.toUpperCase()) === -1 && fl.indexOf(op.fillEquals) === -1) return false;
        }
        if (op.fontFamily !== undefined) {
          if (n.type !== 'TEXT' || n.fontName === figma.mixed || n.fontName.family !== op.fontFamily) return false;
        }
        if (op.fontSize !== undefined) {
          if (n.type !== 'TEXT' || n.fontSize !== op.fontSize) return false;
        }
        if (op.hasStyle !== undefined) {
          // Рядком можна спитати про конкретний тип: hasStyle:"text" знайде
          // текст поза текстовим стилем, навіть якщо заливковий на ньому є.
          var want = op.hasStyle;
          var has;
          if (want === 'text' || want === 'fill' || want === 'stroke' || want === 'effect') {
            has = want === 'text' ? !!(n.textStyleId && n.textStyleId !== figma.mixed)
                : want === 'fill' ? !!n.fillStyleId
                : want === 'stroke' ? !!n.strokeStyleId : !!n.effectStyleId;
            if (!has) return false;
          } else if (typeof want === 'object' && want !== null) {
            for (var wk in want) {
              var got = wk === 'text' ? !!(n.textStyleId && n.textStyleId !== figma.mixed)
                      : wk === 'fill' ? !!n.fillStyleId
                      : wk === 'stroke' ? !!n.strokeStyleId : !!n.effectStyleId;
              if (got !== want[wk]) return false;
            }
          } else {
            has = !!(n.fillStyleId || n.strokeStyleId || n.effectStyleId ||
                     (n.textStyleId && n.textStyleId !== figma.mixed));
            if (has !== want) return false;
          }
        }
        if (op.bound !== undefined) {
          var isBound = false;
          if (n.boundVariables && Object.keys(n.boundVariables).length) isBound = true;
          if (!isBound && n.fills && n.fills !== figma.mixed) {
            for (var bf = 0; bf < n.fills.length; bf++) {
              if (n.fills[bf].boundVariables && n.fills[bf].boundVariables.color) { isBound = true; break; }
            }
          }
          if (isBound !== op.bound) return false;
        }
        // Відірваний шар у Figma перестає бути INSTANCE, тож ловити його типом
        // не можна. Що справді видно — інстанс, чий майстер зник.
        if (op.orphaned === true) {
          if (n.type !== 'INSTANCE' || n.mainComponent) return false;
        }
        if (op.inInstance !== undefined && inInstance(n) !== op.inInstance) return false;
        return true;
      };

      var all = [];
      for (var sc = 0; sc < searchIn.length; sc++) {
        var hits = searchIn[sc].findAll(match);
        for (var hi = 0; hi < hits.length; hi++) all.push(hits[hi]);
      }
      // Зсув потрібен на великих файлах: без нього довелось би звужувати
      // пошук наосліп, аби дістатись до хвоста.
      // fields без full мовчки віддавав {id} на запит {"fields":["id","fill"]}:
      // стислий опис таких полів не має, а pickFields пропускає відсутні без
      // слова. Саме з цього запиту починається аудит хардкоду, тож вмикаємо
      // повний опис самі, коли просять поле, яке лише там і живе.
      // Перелічувати «повні» поля означало б вести другий список, який знову
      // розійдеться з describe. Тому йдемо з іншого боку: стислий опис має
      // рівно чотири поля, все решта живе тільки в повному.
      var needFull = !!op.full;
      if (!needFull && op.fields) {
        for (var ff = 0; ff < op.fields.length; ff++) {
          if (SHORT_FIELDS.indexOf(op.fields[ff]) === -1) { needFull = true; break; }
        }
      }
      // Після пошуку по файлу id знайдено, а куди перемикатись — ні.
      var wantPage = op.scope === 'file';
      var offset = op.offset || 0;
      if (op.limit !== undefined && (typeof op.limit !== 'number' || op.limit < 1)) {
        // limit:0 віддавав усе, а від'ємний різав з кінця через семантику slice.
        throw new Error('limit має бути додатним числом, а не ' + JSON.stringify(op.limit));
      }
      var limit = op.limit || 35;
      var limited = all.slice(offset, offset + limit);
      // Без агрегації аудит коштує сотні id замість одного розподілу.
      if (op.countBy) {
        // Перевіряємо поле на першій же знахідці: одруківка в countBy інакше
        // дає одну групу «(немає)» на весь файл — дорога переконлива неправда.
        // Дивитись на перший знайдений вузол не можна: описи умовні, і поле
        // на кшталт radius або effects з'являється лише там, де воно є. Так
        // countBy падав або не падав залежно від порядку вузлів у файлі.
        if (all.length) {
          var seen = {};
          for (var pb = 0; pb < all.length && pb < 40; pb++) {
            var probe = describe(all[pb], true, null, wantPage);
            for (var pk in probe) seen[pk] = true;
            if (seen[op.countBy]) break;
          }
          if (!seen[op.countBy]) {
            throw new Error('Поля «' + op.countBy + '» немає в жодного з перевірених вузлів. ' +
                            'Трапляються: ' + Object.keys(seen).sort().join(', '));
          }
        }
        var tally = {};
        for (var cb = 0; cb < all.length; cb++) {
          var d = describe(all[cb], true, null, wantPage);
          var key = d[op.countBy];
          if (key && typeof key === 'object') key = JSON.stringify(key);
          key = key === undefined || key === null || key === '' ? '(немає)' : String(key);
          if (!tally[key]) tally[key] = { count: 0, ids: [] };
          tally[key].count++;
          if (tally[key].ids.length < (op.samples === undefined ? 3 : op.samples)) {
            tally[key].ids.push(all[cb].id);
          }
        }
        var ordered = Object.keys(tally).sort(function (a, b) { return tally[b].count - tally[a].count; });
        var grouped = {};
        for (var oi = 0; oi < ordered.length; oi++) grouped[ordered[oi]] = tally[ordered[oi]];
        return { total: all.length, by: op.countBy, groups: grouped };
      }

      var rows = limited.map(function (n) {
        return pickFields(describe(n, needFull, undefined, wantPage), op.fields);
      });
      var res0 = {
        total: all.length,
        offset: offset,
        returned: limited.length,
        more: offset + limited.length < all.length
      };
      if (pickEnum(op.format, ['json', 'tsv'], 'json', 'format') === 'tsv') res0.tsv = toTsv(rows);
      else res0.nodes = rows;
      return res0;
    }

    case 'get': {
      var gnode = await nodeById(op.id);
      // fields лежить у дозволених ключах конверта, тож мовчазне ігнорування
      // тут виглядало як «полів немає», а коштувало вдесятеро дорожче.
      return pickFields(describe(gnode, op.full !== false), op.fields);
    }

    // Структура піддерева з обмеженою глибиною — щоб побачити будову, не тягнучи все.
    case 'tree': {
      var root = op.id ? await nodeById(op.id) : figma.currentPage;
      var maxDepth = op.depth === undefined ? 2 : op.depth;
      // Обмежуємо не лише глибину, а й ширину: контейнер із сотнями дітей
      // роздув би відповідь навіть на одному рівні.
      var maxWide = op.width === undefined ? 40 : op.width;
      function walk(node, depth) {
        var item = { id: node.id, name: node.name, type: node.type };
        if (node.type === 'TEXT') item.text = node.characters;
        var kids = node.children || [];
        if (depth < maxDepth && kids.length) {
          item.children = kids.slice(0, maxWide).map(function (c) { return walk(c, depth + 1); });
          if (kids.length > maxWide) item.more = kids.length - maxWide;
        } else if (kids.length) {
          item.childCount = kids.length;
        }
        return item;
      }
      return walk(root, 0);
    }

    case 'inventory':
      return inventory(op);

    // Піддерево з усім, що потрібно для відтворення: ієрархія плюс layout,
    // кольори, типографіка, прив'язки до токенів. Раніше це коштувало tree
    // плюс окремий get на кожен вузол — десятки походів замість одного.
    case 'dump': {
      var droot = op.id ? await nodeById(op.id) : figma.currentPage;
      var dmax = op.depth === undefined ? 6 : op.depth;
      var dwide = op.width === undefined ? 60 : op.width;
      var counted = 0;
      // Стеля з дроту без верхньої межі дозволяла попросити дамп усього файлу.
      var cap = Math.min(op.limit === undefined ? 400 : op.limit, 2000);
      var hiddenSkipped = 0;

      function dwalk(node, depth) {
        counted++;
        // knownFrame:null не дає describe підніматись деревом заради path і
        // frame, які тут однаково зайві: ієрархія видна вкладеністю.
        var item = pickFields(describe(node, true, false), op.fields);
        var all2 = node.children || [];
        var kids = all2.filter(function (c) { return op.includeHidden ? true : c.visible !== false; });
        if (kids.length !== all2.length) {
          item.hidden = all2.length - kids.length;
          hiddenSkipped += all2.length - kids.length;
        }
        if (depth < dmax && kids.length && counted < cap) {
          item.children = [];
          for (var k = 0; k < kids.length && k < dwide && counted < cap; k++) {
            item.children.push(dwalk(kids[k], depth + 1));
          }
          if (kids.length > dwide) item.more = kids.length - dwide;
        } else if (kids.length) {
          item.childCount = kids.length;
        }
        return item;
      }

      var tree = dwalk(droot, 0);
      var res2 = { root: tree, nodes: counted };
      if (pickEnum(op.format, ['json', 'tsv'], 'json', 'format') === 'tsv') {
        // Плоска таблиця з колонкою глибини: на великому піддереві дешевше за
        // вкладений JSON приблизно на п'яту частину.
        var flatRows = [];
        (function flatten2(node, depth) {
          var row = { depth: depth };
          for (var k in node) if (k !== 'children') row[k] = node[k];
          flatRows.push(row);
          (node.children || []).forEach(function (c) { flatten2(c, depth + 1); });
        })(tree, 0);
        res2.tsv = toTsv(flatRows);
        delete res2.root;
      }
      if (hiddenSkipped) res2.hiddenSkipped = hiddenSkipped;
      if (counted >= cap) res2.truncated = 'досягнуто межі в ' + cap + ' вузлів, звузь id або depth';
      return res2;
    }

    // ---- запис ----
    case 'setText': {
      var tn = await nodeById(op.id);
      if (tn.type !== 'TEXT') throw new Error('Вузол ' + op.id + ' не текстовий (' + tn.type + ')');
      await loadFontsFor(tn);
      var wBefore = tn.width;
      tn.characters = op.text;
      // Тиха зміна типографіки чужого макета неприйнятна за замовчуванням —
      // так само, як у масовій заміні.
      // Перечитуємо: сеттер characters може мовчки не спрацювати (шар в
      // замкненому компоненті, обмеження інстанса), і без звірки це виглядало
      // б як успішна заміна — у головній операції локалізації.
      // Порівнюємо нормалізовано: Figma зводить переноси рядків і подвійні
      // пробіли, і строга рівність рапортувала б провал після вдалого запису.
      if (norm(tn.characters) !== norm(op.text)) {
        throw new Error('Текст не прийнявся: у шарі лишилось «' + tn.characters + '»');
      }
      var shrunk = op.fit ? shrinkToWidth(tn, wBefore) : null;
      var outT = { id: tn.id, shrunk: shrunk };
      if (shrunk && tn.width > wBefore + 0.5) outT.fitFailed = true;
      return outT;
    }

    // Різний текст у кожен шар за один круго-обіг. Шрифти вантажимо разом:
    // послідовне завантаження на сорока шарах саме по собі забирає секунди.
    case 'setTexts': {
      var items = op.items || [];
      if (!items.length) throw new Error('Порожній items[]: міняти нічого.');
      var nodes = [];
      for (var si = 0; si < items.length; si++) nodes.push(await nodeById(items[si].id));
      await preloadFonts(nodes.filter(function (n) { return n.type === 'TEXT'; }));
      var rep2 = { done: 0, failed: [], shrunk: [], skippedLocked: 0, skippedHidden: 0 };
      for (var sj = 0; sj < items.length; sj++) {
        try {
          var tnode = nodes[sj];
          if (tnode.type !== 'TEXT') throw new Error('не текстовий (' + tnode.type + ')');
          // Замок дизайнер поставив навмисно — так само, як у replaceText і
          // в масовому шляху ids[]. Опис інструмента це вже обіцяв.
          if (op.skipLocked !== false && tnode.locked) { rep2.skippedLocked++; continue; }
          if (op.skipHidden !== false && tnode.visible === false) { rep2.skippedHidden++; continue; }
          var wb = tnode.width;
          tnode.characters = items[sj].text;
          if (norm(tnode.characters) !== norm(items[sj].text)) throw new Error('текст не прийнявся');
          var sh = op.fit ? shrinkToWidth(tnode, wb) : null;
          if (sh) {
            var shEntry = { id: tnode.id, fontSize: sh.fontSize, widthAfter: Math.round(tnode.width) };
            if (tnode.width > wb + 0.5) shEntry.fitFailed = true;
            rep2.shrunk.push(shEntry);
          }
          rep2.done++;
        } catch (e) {
          rep2.failed.push({ id: items[sj].id, error: String(e && e.message ? e.message : e) });
        }
      }
      // Той самий принцип, що й у фан-ауті ids[]: часткова невдача не має
      // виглядати успіхом, інакше batch покладе наступні правки на стан,
      // якого ніхто не перевіряв. А локалізація ходить саме цим шляхом.
      if (rep2.failed.length && op.continueOnError !== true) {
        var errT = new Error('Не вдалось на ' + rep2.failed.length + ' з ' + items.length +
                             ' шарів. Перший: ' + rep2.failed[0].error +
                             '. Додай continueOnError:true, якщо решту треба лишити як є.');
        errT.partial = rep2;
        throw errT;
      }
      return rep2;
    }

    case 'setFontSize': {
      var fn = await nodeById(op.id);
      if (fn.type !== 'TEXT') throw new Error('Вузол ' + op.id + ' не текстовий (' + fn.type + ')');
      await loadFontsFor(fn);
      fn.fontSize = op.size;
      // Читали назад, але ні з чим не порівнювали: запит 99 тихо повертав 20.
      if (Math.abs(fn.fontSize - op.size) > 0.01) {
        throw new Error('Кегль не прийнявся: просили ' + op.size + ', у шарі ' + fn.fontSize);
      }
      return { id: fn.id, size: fn.fontSize };
    }

    case 'setFont': {
      var ffn = await nodeById(op.id);
      if (ffn.type !== 'TEXT') throw new Error('Вузол ' + op.id + ' не текстовий');
      var font = { family: op.family, style: op.style || 'Regular' };
      await loadFont(font);
      ffn.fontName = font;
      // Повертали запитане, а не прочитане: на вузлі, де сеттер не спрацював,
      // відповідь бадьоро називала шрифт, якого там немає.
      var got2 = ffn.fontName === figma.mixed ? 'mixed' : ffn.fontName.family + ' ' + ffn.fontName.style;
      if (got2 !== font.family + ' ' + font.style) {
        throw new Error('Гарнітура не прийнялась: у шарі лишилось ' + got2);
      }
      return { id: ffn.id, font: got2 };
    }

    // Кілька властивостей за раз. Список закритий навмисно: присвоєння
    // неіснуючого поля в JS мовчки створює його в пам'яті, і виклик виглядав би
    // успішним, хоча в документі не змінилось нічого.
    case 'setProps': {
      var pn = await nodeById(op.id);
      var applied = {};
      var props = op.props;
      if (!props || typeof props !== 'object' || !Object.keys(props).length) {
        throw new Error('Порожній props: міняти нічого.');
      }
      // Спершу перевіряємо ВСІ ключі і лише потім пишемо. Раніше перевірка
      // жила всередині циклу, тож одруківка в другому полі лишала перше вже
      // записаним, а помилка читалась як «нічого не сталось».
      for (var vk in props) {
        if (vk === 'width' || vk === 'height') {
          throw new Error('width і height змінюються операцією resize');
        }
        if (WRITABLE_PROPS.indexOf(vk) === -1) {
          throw new Error('Властивість «' + vk + '» не дозволена. Можна: ' + WRITABLE_PROPS.join(', '));
        }
        if (!(vk in pn)) {
          throw new Error('У вузла ' + pn.type + ' немає властивості «' + vk + '»');
        }
      }
      for (var key in props) {
        pn[key] = props[key];
        applied[key] = pn[key];
        // Figma мовчки ігнорує частину присвоєнь: x і y всередині автолейауту
        // задає контейнер, а не ми. Але строга рівність JSON давала і зворотну
        // брехню: constraints і layoutGrids лягали правильно, а порядок ключів
        // чи дописані Figma поля робили звірку невдалою. containsIntent
        // перевіряє намір, а не форму — те саме, чим користується call.
        var same = containsIntent(pn[key], props[key]);
        if (!same) {
          var whyErr = null;
          var why = (key === 'x' || key === 'y' || key === 'layoutPositioning') &&
                    pn.parent && pn.parent.layoutMode && pn.parent.layoutMode !== 'NONE'
            ? ' — вузол лежить в автолейауті «' + pn.parent.name + '», де координати задає контейнер'
            : '';
          whyErr = new Error('Запис «' + key + '» не прийнявся: просили ' +
                             JSON.stringify(props[key]) + ', у вузлі ' +
                             JSON.stringify(pn[key]) + why);
          // Те, що вже лягло до збою, мусить бути видно: інакше в batch воно
          // зникає з очей повністю.
          whyErr.partial = { applied: applied };
          throw whyErr;
        }
      }
      return { id: pn.id, applied: applied };
    }

    case 'setProp':
      return await rpc({ op: 'setProps', id: op.id, props: (function () {
        var o = {}; o[op.prop] = op.value; return o;
      })() });

    case 'resize': {
      var rn = await nodeById(op.id);
      if (typeof rn.resize !== 'function') throw new Error('Вузол ' + op.id + ' не змінює розмір');
      if (op.width === undefined && op.height === undefined) {
        throw new Error('Потрібен width або height: інакше resize нічого не міняє.');
      }
      var wantW = op.width !== undefined ? op.width : rn.width;
      var wantH = op.height !== undefined ? op.height : rn.height;
      rn.resize(wantW, wantH);
      // Figma мовчки ігнорує зміну розміру, коли вузол тягне автолейаут.
      if (Math.abs(rn.width - wantW) > 0.5 || Math.abs(rn.height - wantH) > 0.5) {
        throw new Error('Розмір не прийнявся: просили ' + Math.round(wantW) + '×' + Math.round(wantH) +
                        ', у вузлі ' + Math.round(rn.width) + '×' + Math.round(rn.height) +
                        (rn.parent && rn.parent.layoutMode && rn.parent.layoutMode !== 'NONE'
                          ? ' — розмір задає автолейаут «' + rn.parent.name + '»' : ''));
      }
      return { id: rn.id, box: Math.round(rn.width) + '×' + Math.round(rn.height) };
    }

    case 'setFill': {
      var sn = await nodeById(op.id);
      assertHas(sn, 'fills', 'setFill');
      var before = describeFills(sn);
      var paint = { type: 'SOLID', color: hexToRgb(op.color),
                    opacity: op.opacity === undefined ? 1 : op.opacity };
      if (op.index !== undefined) {
        // Точкова заміна однієї заливки зі стека. Без цього шар з градієнтом,
        // картинкою чи прив'язаним токеном після зміни кольору лишався б
        // з однією SOLID, і виглядало б це як звичайна правка.
        var stack = sn.fills === figma.mixed ? [] : sn.fills.slice();
        if (op.index >= stack.length) throw new Error('У вузла лише ' + stack.length + ' заливок');
        stack[op.index] = paint;
        sn.fills = stack;
      } else {
        sn.fills = [paint];
      }
      verifyWrite(sn, 'fills', op.index !== undefined ? undefined : [paint], 'setFill');
      var out = { id: sn.id, fill: describeFills(sn).join(' + ') };
      // Мовчазне знищення стека — найлегший спосіб зіпсувати макет і не помітити.
      if (op.index === undefined && before.length > 1) out.replaced = before;
      return out;
    }

    case 'setStroke': {
      var stn = await nodeById(op.id);
      assertHas(stn, 'strokes', 'setStroke');
      var strokesBefore = describeFills({ fills: stn.strokes });
      stn.strokes = [{ type: 'SOLID', color: hexToRgb(op.color) }];
      if (op.weight !== undefined) stn.strokeWeight = op.weight;
      // Читаємо назад: інакше відповідь підтверджує намір, а не результат.
      verifyWrite(stn, 'strokes', [{ type: 'SOLID', color: hexToRgb(op.color) }], 'setStroke');
      var outS = { id: stn.id, stroke: describeFills({ fills: stn.strokes }).join(' + '),
                   weight: stn.strokeWeight };
      if (strokesBefore.length > 1) outS.replaced = strokesBefore;
      return outS;
    }

    // ---- структура ----
    case 'create': {
      var kind = String(op.kind || 'FRAME').toUpperCase();
      var node;
      if (kind === 'FRAME') node = figma.createFrame();
      else if (kind === 'RECTANGLE') node = figma.createRectangle();
      else if (kind === 'ELLIPSE') node = figma.createEllipse();
      else if (kind === 'LINE') node = figma.createLine();
      else if (kind === 'SECTION') node = figma.createSection();
      else if (kind === 'POLYGON') node = figma.createPolygon();
      else if (kind === 'STAR') node = figma.createStar();
      else if (kind === 'VECTOR') node = figma.createVector();
      else if (kind === 'COMPONENT') node = figma.createComponent();
      else if (kind === 'SLICE') node = figma.createSlice();
      else if (kind === 'AUTOLAYOUT') {
        // Найчастіший контейнер: діти зі структурним зв'язком мають жити в
        // автолейауті, а не на абсолютних координатах.
        node = figma.createFrame();
        node.layoutMode = op.direction ? String(op.direction).toUpperCase() : 'VERTICAL';
        node.primaryAxisSizingMode = 'AUTO';
        node.counterAxisSizingMode = 'AUTO';
        if (op.spacing !== undefined) node.itemSpacing = op.spacing;
        if (op.padding !== undefined) {
          node.paddingTop = node.paddingBottom = node.paddingLeft = node.paddingRight = op.padding;
        }
      }
      else if (kind === 'TEXT') {
        node = figma.createText();
        var f0 = { family: (op.family || 'Inter'), style: (op.style || 'Regular') };
        await loadFont(f0);
        node.fontName = f0;
        if (op.text) node.characters = op.text;
      } else throw new Error('Невідомий тип: ' + kind + '. Можна: FRAME, AUTOLAYOUT, RECTANGLE, ' +
                             'ELLIPSE, LINE, TEXT, SECTION, POLYGON, STAR, VECTOR, COMPONENT, SLICE');

      if (op.name) node.name = op.name;
      if (op.x !== undefined) node.x = op.x;
      if (op.y !== undefined) node.y = op.y;
      if (op.width !== undefined && typeof node.resize === 'function') {
        node.resize(op.width, op.height !== undefined ? op.height : node.height);
      }
      if (op.parentId) {
        var parent = await nodeById(op.parentId);
        parent.appendChild(node);
      }
      return describe(node, !!op.full);
    }

    case 'clone': {
      var cn = await nodeById(op.id);
      var copy = cn.clone();
      if (op.name) copy.name = op.name;
      if (op.x !== undefined) copy.x = op.x;
      if (op.y !== undefined) copy.y = op.y;
      if (op.parentId) (await nodeById(op.parentId)).appendChild(copy);
      return describe(copy, !!op.full);
    }

    case 'remove': {
      var rmn = await nodeById(op.id);
      var was = rmn.name;
      rmn.remove();
      return { removed: op.id, name: was };
    }

    case 'reparent': {
      var child = await nodeById(op.id);
      var newParent = await nodeById(op.parentId);
      if (op.index === undefined) newParent.appendChild(child);
      else newParent.insertChild(op.index, child);
      // Раніше просто називали нового батька: вузол міг лишитись на місці,
      // а відповідь стверджувала протилежне.
      if (!child.parent || child.parent.id !== newParent.id) {
        throw new Error('reparent: вузол лишився в «' +
                        (child.parent ? child.parent.name : 'нікуди') + '»');
      }
      return { id: child.id, parent: newParent.name,
               index: newParent.children ? newParent.children.indexOf(child) : undefined };
    }

    // Тінь і розмиття. Без цього будь-яка робота зі стилістикою впирається
    // в ручне редагування.
    case 'setEffects': {
      var en = await nodeById(op.id);
      assertHas(en, 'effects', 'setEffects');
      var list = (op.effects || []).map(function (e) {
        var kind = String(e.type || 'DROP_SHADOW').toUpperCase();
        if (kind === 'LAYER_BLUR' || kind === 'BACKGROUND_BLUR') {
          return { type: kind, radius: e.radius || 4, visible: true };
        }
        return {
          type: kind,
          color: Object.assign(hexToRgb(e.color || '#000000'),
                               { a: e.opacity === undefined ? 0.25 : e.opacity }),
          // Приймаємо і плаский вигляд {x,y}, і той, який віддає читання: {offset:{x,y}}.
          offset: e.offset ? { x: e.offset.x || 0, y: e.offset.y || 0 }
                           : { x: e.x || 0, y: e.y === undefined ? 4 : e.y },
          radius: e.radius === undefined ? 8 : e.radius,
          spread: e.spread || 0,
          visible: true,
          blendMode: 'NORMAL'
        };
      });
      var effectsBefore = (en.effects || []).length;
      en.effects = list;
      if ((en.effects || []).length !== list.length) {
        throw new Error('setEffects: просили ' + list.length + ' ефектів, у вузлі ' +
                        (en.effects || []).length);
      }
      return { id: en.id, effects: en.effects.length, replaced: effectsBefore };
    }

    // Порядок шарів: часто саме він вирішує, видно елемент чи ні.
    case 'order': {
      var on = await nodeById(op.id);
      var parent = on.parent;
      if (!parent) throw new Error('Вузол не має контейнера');
      var kids = parent.children;
      var where = String(op.to || 'front').toLowerCase();
      var idx = kids.indexOf(on);
      if (where === 'front') parent.appendChild(on);
      else if (where === 'back') parent.insertChild(0, on);
      else if (where === 'forward') parent.insertChild(Math.min(kids.length - 1, idx + 1), on);
      else if (where === 'backward') parent.insertChild(Math.max(0, idx - 1), on);
      else throw new Error('to має бути front|back|forward|backward');
      var newIdx = parent.children.indexOf(on);
      // Крайні положення це не помилка: вузол уже спереду чи ззаду.
      var atEdge = (where === 'front' && idx === kids.length - 1) ||
                   (where === 'back' && idx === 0) ||
                   (where === 'forward' && idx === kids.length - 1) ||
                   (where === 'backward' && idx === 0);
      return { id: on.id, index: newIdx, of: parent.children.length,
               moved: newIdx !== idx, atEdge: atEdge || undefined };
    }

    case 'group': {
      var nodes = [];
      for (var gi = 0; gi < (op.ids || []).length; gi++) nodes.push(await nodeById(op.ids[gi]));
      if (!nodes.length) throw new Error('Потрібен список ids');
      var gparent = op.parentId ? await nodeById(op.parentId) : nodes[0].parent;
      var g = figma.group(nodes, gparent);
      if (op.name) g.name = op.name;
      return describe(g, !!op.full);
    }

    case 'ungroup': {
      var un = await nodeById(op.id);
      var freed = figma.ungroup(un);
      return { freed: freed.map(function (n) { return n.id; }) };
    }

    // Варіанти компонента: у макетах бренду саме через них перемикаються стани.
    case 'componentProps': {
      var cn = await nodeById(op.id);
      if (cn.type === 'INSTANCE') {
        return { id: cn.id, type: 'INSTANCE', properties: cn.componentProperties || {} };
      }
      var owner = cn.type === 'COMPONENT' && cn.parent && cn.parent.type === 'COMPONENT_SET'
                ? cn.parent : cn;
      return { id: owner.id, type: owner.type, definitions: owner.componentPropertyDefinitions || {} };
    }

    case 'setComponentProps': {
      var inst = await nodeById(op.id);
      if (inst.type !== 'INSTANCE') throw new Error('Властивості задаються інстансу, а не ' + inst.type);
      if (!op.props || !Object.keys(op.props).length) {
        // Порожній набір повертав ехо незмінного стану під виглядом роботи.
        throw new Error('Порожній props: міняти нічого. Перелік доступних: {"op":"componentProps"}');
      }
      inst.setProperties(op.props);
      var nowProps = inst.componentProperties || {};
      for (var pk in op.props) {
        var cur3 = nowProps[pk] && nowProps[pk].value !== undefined ? nowProps[pk].value : nowProps[pk];
        if (!containsIntent(cur3, op.props[pk])) {
          throw new Error('setComponentProps: «' + pk + '» не прийнялось, у інстансі ' +
                          String(JSON.stringify(cur3)).slice(0, 80));
        }
      }
      return { id: inst.id, properties: nowProps };
    }

    case 'setAutoLayout': {
      var an = await nodeById(op.id);
      assertHas(an, 'layoutMode', 'setAutoLayout');
      an.layoutMode = (op.direction || 'VERTICAL').toUpperCase();
      if (op.spacing !== undefined) an.itemSpacing = op.spacing;
      if (op.padding !== undefined) {
        an.paddingTop = an.paddingBottom = an.paddingLeft = an.paddingRight = op.padding;
      }
      if (op.align) an.counterAxisAlignItems = op.align;
      if (op.justify) an.primaryAxisAlignItems = op.justify;
      if (op.hug) { an.primaryAxisSizingMode = 'AUTO'; an.counterAxisSizingMode = 'AUTO'; }
      // Раніше віддавали загальний опис, у якому лейауту немає взагалі:
      // перевірити, чи щось лягло, було нічим.
      verifyWrite(an, 'layoutMode', (op.direction || 'VERTICAL').toUpperCase(), 'setAutoLayout');
      return {
        id: an.id, name: an.name,
        layout: an.layoutMode, spacing: an.itemSpacing,
        padding: [an.paddingTop, an.paddingRight, an.paddingBottom, an.paddingLeft].join('/'),
        align: an.counterAxisAlignItems, justify: an.primaryAxisAlignItems,
        sizing: an.layoutSizingHorizontal ? an.layoutSizingHorizontal + '×' + an.layoutSizingVertical : undefined
      };
    }

    // ---- бібліотека ----
    case 'components': {
      // Стилі і змінні читаються по всьому файлу, тож компоненти теж мусять уміти.
      var where = op.scope === 'file' ? figma.root.children : [figma.currentPage];
      if (op.scope === 'file' && figma.loadAllPagesAsync) await figma.loadAllPagesAsync();
      var comps = [];
      for (var pi = 0; pi < where.length; pi++) {
        var found = where[pi].findAll(function (n) {
          return n.type === 'COMPONENT' || n.type === 'COMPONENT_SET';
        });
        for (var fi2 = 0; fi2 < found.length; fi2++) {
          comps.push({ id: found[fi2].id, name: found[fi2].name,
                       type: found[fi2].type, page: where[pi].name });
        }
      }
      // Без звуження перелік компонентів системи це тисячі токенів щоразу.
      if (op.nameContains === undefined && op.nameMatches === undefined &&
          op.limit === undefined && op.fields === undefined &&
          op.format === undefined && op.offset === undefined) {
        return comps;                     // стара форма: простий список
      }
      var outC = narrow(comps, op);
      if (outC.items) { outC.components = outC.items; delete outC.items; }
      return outC;
    }

    case 'createInstance': {
      var comp = await nodeById(op.componentId);
      if (comp.type === 'COMPONENT_SET') comp = comp.defaultVariant;
      var inst = comp.createInstance();
      if (op.x !== undefined) inst.x = op.x;
      if (op.y !== undefined) inst.y = op.y;
      if (op.parentId) (await nodeById(op.parentId)).appendChild(inst);
      return describe(inst, !!op.full);
    }

    case 'styles': {
      var kinds = op.kind ? [op.kind] : ['paint', 'text', 'effect', 'grid'];
      var out = {};
      for (var ki = 0; ki < kinds.length; ki++) {
        var kind2 = kinds[ki];
        var list;
        // Гілки для grid не було, і запит про сітки мовчки повертав тіні.
        // Створювати grid-стилі при цьому вміли — асиметрія, що бреше.
        if (kind2 === 'paint') list = await figma.getLocalPaintStylesAsync();
        else if (kind2 === 'text') list = await figma.getLocalTextStylesAsync();
        else if (kind2 === 'effect') list = await figma.getLocalEffectStylesAsync();
        else if (kind2 === 'grid') list = await figma.getLocalGridStylesAsync();
        else throw new Error('kind: paint|text|effect|grid, а не «' + kind2 + '»');
        // key потрібен, щоб втягнути той самий стиль в іншому файлі.
        var rowsS = list.map(function (s) {
          var item = { id: s.id, name: s.name };
          if (s.key) item.key = s.key;
          if (s.description) item.description = s.description;
          return item;
        });
        if (op.nameContains === undefined && op.nameMatches === undefined &&
            op.limit === undefined && op.fields === undefined &&
            op.format === undefined && op.offset === undefined) {
          out[kind2] = rowsS;
        } else {
          var slice = narrow(rowsS, op);
          out[kind2] = slice.tsv !== undefined ? slice : slice.items;
          if (slice.tsv === undefined && slice.more) out[kind2 + 'More'] = slice.total;
        }
      }
      return out;
    }

    case 'variables': {
      var cols = await figma.variables.getLocalVariableCollectionsAsync();
      var vars = await figma.variables.getLocalVariablesAsync();
      var rows = vars.map(function (v) {
        return { id: v.id, name: v.name, type: v.resolvedType, collection: v.variableCollectionId };
      });
      var outV = narrow(rows, op);
      outV.collections = cols.map(function (c) {
        return {
          id: c.id, name: c.name,
          modes: c.modes.map(function (m) { return { id: m.modeId, name: m.name }; })
        };
      });
      // Стара назва поля лишається, щоб не ламати вже написані виклики.
      if (outV.items) { outV.variables = outV.items; delete outV.items; }
      return outV;
    }

    // Значення змінної для конкретного режиму. Кольори приймаємо в HEX,
    // решту типів як є.
    case 'setVariable': {
      var vr = await figma.variables.getVariableByIdAsync(op.id);
      if (!vr) throw new Error('Немає змінної ' + op.id);
      var coll = await figma.variables.getVariableCollectionByIdAsync(vr.variableCollectionId);
      var modeId = op.modeId;
      if (!modeId) {
        if (op.mode) {
          var found = coll.modes.filter(function (m) { return m.name === op.mode; })[0];
          if (!found) throw new Error('У колекції немає режиму «' + op.mode + '»');
          modeId = found.modeId;
        } else {
          modeId = coll.defaultModeId;
        }
      }
      var value = op.value;
      if (vr.resolvedType === 'COLOR' && typeof value === 'string') value = hexToRgb(value);
      vr.setValueForMode(modeId, value);
      var backV = vr.valuesByMode ? vr.valuesByMode[modeId] : undefined;
      if (backV !== undefined && !containsIntent(backV, value)) {
        throw new Error('setVariable: значення не лягло, у режимі лишилось ' +
                        String(JSON.stringify(backV)).slice(0, 120));
      }
      return { id: vr.id, name: vr.name, mode: modeId, type: vr.resolvedType, value: backV };
    }

    // Прив'язка змінної до властивості вузла: саме так дизайн-токени
    // потрапляють у макет, а не копіюванням значень.
    case 'bindVariable': {
      var bn = await nodeById(op.id);
      var bv = await figma.variables.getVariableByIdAsync(op.variableId);
      if (!bv) throw new Error('Немає змінної ' + op.variableId);

      if (op.field === 'fill' || op.field === 'stroke') {
        var paints = (op.field === 'fill' ? bn.fills : bn.strokes);
        if (paints === figma.mixed || !paints || !paints.length) {
          paints = [{ type: 'SOLID', color: { r: 0, g: 0, b: 0 } }];
        }
        var copy = JSON.parse(JSON.stringify(paints));
        // За замовчуванням прив'язуємо всі заливки: мовчазна прив'язка лише до
        // першої лишала б решту стеку неузгодженою з токеном.
        var targets = op.index !== undefined ? [op.index] : copy.map(function (_, i) { return i; });
        for (var ti = 0; ti < targets.length; ti++) {
          var at = targets[ti];
          if (!copy[at]) continue;
          copy[at] = figma.variables.setBoundVariableForPaint(copy[at], 'color', bv);
        }
        if (op.field === 'fill') bn.fills = copy; else bn.strokes = copy;
      } else {
        bn.setBoundVariable(op.field, bv);
      }
      // Перечитуємо: без цього відповідь просто називала змінну, незалежно
      // від того, чи прив'язка лягла.
      var bound = false;
      if (op.field === 'fill' || op.field === 'stroke') {
        var back = op.field === 'fill' ? bn.fills : bn.strokes;
        if (back && back !== figma.mixed) {
          for (var bi = 0; bi < back.length; bi++) {
            if (back[bi].boundVariables && back[bi].boundVariables.color &&
                back[bi].boundVariables.color.id === bv.id) { bound = true; break; }
          }
        }
      } else {
        bound = !!(bn.boundVariables && bn.boundVariables[op.field]);
      }
      if (!bound) {
        throw new Error('bindVariable: прив\'язка до «' + op.field + '» не лягла' +
                        (bn.type === 'INSTANCE' ? ' — можливо, поле задає майстер-компонент' : ''));
      }
      return { id: bn.id, field: op.field, variable: bv.name, bound: true };
    }

    // ---- зображення ----
    // Байти приходять у base64, бо канал до плагіна текстовий.
    case 'setImage': {
      if (typeof op.base64 !== 'string' || !op.base64) {
        throw new Error('Потрібен base64 з даними картинки. Без нього в документ ' +
                        'лягло б сміття, і виглядало б це як успіх.');
      }
      var imgNode = await nodeById(op.id);
      assertHas(imgNode, 'fills', 'setImage');
      var fillsBefore = describeFills(imgNode);
      var img = figma.createImage(base64ToBytes(op.base64));
      imgNode.fills = [{ type: 'IMAGE', imageHash: img.hash, scaleMode: op.scaleMode || 'FILL' }];
      var dims = await img.getSizeAsync();
      // Хеш брали з картинки, а не з вузла: чи лягла заливка, ніхто не питав.
      verifyWrite(imgNode, 'fills',
                  [{ type: 'IMAGE', imageHash: img.hash }], 'setImage');
      var outImg = { id: imgNode.id, hash: img.hash, imageSize: dims.width + '×' + dims.height };
      // Той самий сторож, що й у setFill: знищення градієнта чи стека заливок
      // не має виглядати як звичайна підстановка картинки.
      if (fillsBefore.length > 1) outImg.replaced = fillsBefore;
      return outImg;
    }

    case 'imageInfo': {
      var infoNode = await nodeById(op.id);
      var out2 = [];
      var ifills = infoNode.fills === figma.mixed ? [] : (infoNode.fills || []);
      for (var fi = 0; fi < ifills.length; fi++) {
        if (ifills[fi].type !== 'IMAGE') continue;
        var im = figma.getImageByHash(ifills[fi].imageHash);
        var sz = im ? await im.getSizeAsync() : null;
        out2.push({ hash: ifills[fi].imageHash, scaleMode: ifills[fi].scaleMode,
                    size: sz ? sz.width + '×' + sz.height : null });
      }
      return { id: infoNode.id, images: out2 };
    }

    // Точка відновлення перед масовою правкою. Покроковий undo на сотні змін
    // непрактичний, а це один клік в історії версій.
    case 'checkpoint': {
      var label = op.label || ('перед правкою ' + new Date().toISOString().slice(0, 16));
      await figma.saveVersionHistoryAsync(label);
      return { saved: label };
    }

    // Швидкий погляд на один вузол під час роботи: маленький PNG замість
    // повного експорту. Розмір обмежений, щоб знімок лишався дешевим.
    case 'snapshot': {
      var sn2 = op.id ? await nodeById(op.id) : figma.currentPage.selection[0];
      if (!sn2) throw new Error('Вкажи id або виділи вузол у Figma');
      var maxSide = op.maxSize || 800;
      var side = Math.max(sn2.width, sn2.height) || 1;
      var k2 = Math.min(op.scale || 1, maxSide / side);
      var shot = await sn2.exportAsync({ format: 'PNG', constraint: { type: 'SCALE', value: k2 } });
      return {
        __binary: [{ name: safeName((op.prefix || 'snapshot') + '-' + sn2.name) + '.png', bytes: shot }],
        listing: [{ name: sn2.name, scale: Math.round(k2 * 1000) / 1000, bytes: shot.length }]
      };
    }

    // ---- масові операції з текстом ----
    case 'replaceText':
      return await replaceText(op.dict, op);

    case 'verifyText':
      return verifyText(op.dict, op);

    case 'replaceAndVerify': {
      // Один обхід на обидві дії: вузли ті самі живі об'єкти, а .characters
      // після заміни вже оновлений, тож повторне сканування нічого не додає.
      if (op.dryRun) throw new Error('replaceAndVerify не працює в режимі показу: ' +
                                     'приймання перевіряло б незмінений текст. Виклич replaceText з dryRun окремо.');
      var shared = collectTexts(op.exclude);
      var repOpts = {}; for (var ro in op) repOpts[ro] = op[ro];
      repOpts.sharedScope = shared;
      var rep = await replaceText(op.dict, repOpts);
      var ver = verifyText(op.dict, repOpts);
      rep.clean = ver.clean;
      rep.leftovers = ver.leftovers;
      rep.checked = ver.checked;
      if (ver.status) rep.status = ver.status;
      // Приймання дивиться і за межі обсягу заміни. Мовчати про це не можна:
      // «чисто» при неперекладеному тексті на видному місці — найгірша брехня.
      if (ver.outsideCount) {
        rep.outsideCount = ver.outsideCount;
        rep.outsideScope = ver.outsideScope;
      }
      return rep;
    }

    // ---- вивантаження ----
    case 'export': {
      var res = await exportNodes(op);
      var payload = res.files;
      // Один архів замість десятків окремих вивантажень: на сотні макетів
      // це різниця між одним походом у мережу і сотнею.
      if (op.zip) {
        payload = [{ name: safeName(op.zipName || res.page) + '.zip', bytes: buildZip(res.files) }];
      }
      var out3 = { __binary: payload, page: res.page };
      if (res.renamed) out3.renamed = res.renamed;
      if (res.status) out3.status = res.status;
      if (op.zip) {
        out3.packed = payload[0].name;
        out3.files = res.listing.length;
        out3.bytes = payload[0].bytes.length;
        // Перелік уже лежить усередині архіву; у відповіді він коштує півтори
        // тисячі символів ні за що. Треба — попроси listing:true.
        if (op.listing) out3.listing = res.listing;
      } else {
        // Вікно плагіна віддає збережені шляхи окремо, і кожен з них це
        // повний абсолютний шлях. Тридцять таких рядків самі по собі
        // перевалювали поріг, тому лишаємо кількість і назви.
        out3.files = res.listing.length;
        // Раніше віддавали ЗАПИТАНІ імена, а місток міг перейменувати файл
        // при збігу — агент посилався на файл, якого немає.
        out3.names = res.listing.map(function (f) { return f.name; });
        if (op.listing) out3.listing = res.listing;
      }
      // Невдалі макети мусять доїхати до викликача разом з рештою,
      // інакше про них не дізнається ніхто.
      if (res.failed) out3.failed = res.failed;
      return out3;
    }

    // ---- стилі ----
    // Перелічити стилі можна було й раніше, а от ЗАСТОСУВАТИ — ні. Через це
    // «привести текст до системи» не робилось узагалі.
    case 'applyStyle': {
      var asn = await nodeById(op.id);
      var kind = (op.kind || 'fill').toLowerCase();
      if (kind === 'fill') await asn.setFillStyleIdAsync(op.styleId);
      else if (kind === 'stroke') await asn.setStrokeStyleIdAsync(op.styleId);
      else if (kind === 'text') await asn.setTextStyleIdAsync(op.styleId);
      else if (kind === 'effect') await asn.setEffectStyleIdAsync(op.styleId);
      else if (kind === 'grid') await asn.setGridStyleIdAsync(op.styleId);
      else throw new Error('kind: fill|stroke|text|effect|grid');
      // Перечитуємо САМЕ те поле, у яке писали: інакше застосування текстового
      // стилю підтверджувалось чужим fillStyleId, що вже стояв на вузлі.
      var got = kind === 'fill' ? asn.fillStyleId
              : kind === 'stroke' ? asn.strokeStyleId
              : kind === 'text' ? asn.textStyleId
              : kind === 'effect' ? asn.effectStyleId : asn.gridStyleId;
      if (got !== op.styleId) {
        throw new Error('Стиль не застосувався: у полі ' + kind + ' лишилось «' + got + '»');
      }
      return { id: asn.id, kind: kind, applied: got };
    }

    case 'createStyle': {
      var sk = (op.kind || 'paint').toLowerCase();
      var st2;
      if (sk === 'paint') {
        st2 = figma.createPaintStyle();
        st2.paints = [{ type: 'SOLID', color: hexToRgb(op.color),
                        opacity: op.opacity === undefined ? 1 : op.opacity }];
      } else if (sk === 'text') {
        st2 = figma.createTextStyle();
        var tf = { family: op.family || 'Inter', style: op.style || 'Regular' };
        await loadFont(tf);
        st2.fontName = tf;
        if (op.size !== undefined) st2.fontSize = op.size;
        if (op.lineHeight !== undefined) st2.lineHeight = op.lineHeight;
        if (op.letterSpacing !== undefined) st2.letterSpacing = op.letterSpacing;
      } else if (sk === 'effect') {
        st2 = figma.createEffectStyle();
        st2.effects = op.effects || [];
      } else if (sk === 'grid') {
        st2 = figma.createGridStyle();
        st2.layoutGrids = op.layoutGrids || [];
      } else throw new Error('kind: paint|text|effect|grid');
      st2.name = op.name || 'Новий стиль';
      if (op.description) st2.description = op.description;
      return { id: st2.id, name: st2.name, key: st2.key };
    }

    // ---- змінні і теми ----
    case 'createVariableCollection': {
      var col = figma.variables.createVariableCollection(op.name || 'Токени');
      var madeModes = [];
      (op.modes || []).forEach(function (m, mi) {
        if (mi === 0) { col.renameMode(col.modes[0].modeId, m); madeModes.push(col.modes[0].modeId); }
        else madeModes.push(col.addMode(m));
      });
      return { id: col.id, name: col.name, modes: col.modes };
    }

    case 'createVariable': {
      var coll = op.collectionId
        ? await figma.variables.getVariableCollectionByIdAsync(op.collectionId)
        : null;
      if (!coll) throw new Error('Потрібен collectionId. Перелік: {"op":"variables"}');
      var vtype = (op.type || 'COLOR').toUpperCase();
      var nv = figma.variables.createVariable(op.name, coll, vtype);
      // Без явних scopes змінна лізе в кожен селектор властивості — майже
      // ніколи не те, чого хочуть.
      nv.scopes = op.scopes || (vtype === 'COLOR' ? ['FRAME_FILL', 'SHAPE_FILL', 'TEXT_FILL'] : ['ALL_SCOPES']);
      if (op.description) nv.description = op.description;
      if (op.value !== undefined) {
        // Та сама семантика, що в setVariable і aliasVariable: mode це НАЗВА,
        // modeId — ідентифікатор, дефолт береться з defaultModeId.
        var nvMode = op.modeId || null;
        if (!nvMode && op.mode) {
          for (var nm = 0; nm < coll.modes.length; nm++) {
            if (coll.modes[nm].name === op.mode) { nvMode = coll.modes[nm].modeId; break; }
          }
          if (!nvMode) throw new Error('У колекції немає режиму «' + op.mode + '»');
        }
        if (!nvMode) nvMode = coll.defaultModeId || coll.modes[0].modeId;
        nv.setValueForMode(nvMode,
                           vtype === 'COLOR' && typeof op.value === 'string' ? hexToRgb(op.value) : op.value);
      }
      return { id: nv.id, name: nv.name, type: nv.resolvedType, scopes: nv.scopes };
    }

    // Семантичний токен поверх примітива (color/bg/primary → color/blue/500)
    // це основа будь-якої дизайн-системи. Раніше збирався вручну через call.
    case 'aliasVariable': {
      var av = await figma.variables.getVariableByIdAsync(op.id);
      if (!av) throw new Error('Немає змінної ' + op.id);
      var toVar = await figma.variables.getVariableByIdAsync(op.to);
      if (!toVar) throw new Error('Немає змінної ' + op.to);
      var acol = await figma.variables.getVariableCollectionByIdAsync(av.variableCollectionId);
      // Тут, як і в setVariable, mode це НАЗВА режиму; modeId — його ідентифікатор.
      var amode = op.modeId || null;
      if (!amode && op.mode && acol) {
        for (var am = 0; am < acol.modes.length; am++) {
          if (acol.modes[am].name === op.mode) { amode = acol.modes[am].modeId; break; }
        }
        if (!amode) throw new Error('У колекції немає режиму «' + op.mode + '»');
      }
      // defaultModeId, а не перший у списку: setVariable бере саме його, і
      // розходження клало псевдонім у чужий режим.
      if (!amode) amode = acol ? (acol.defaultModeId || acol.modes[0].modeId) : null;
      av.setValueForMode(amode, figma.variables.createVariableAlias(toVar));
      var back = av.valuesByMode ? av.valuesByMode[amode] : undefined;
      if (back !== undefined && !(back && back.id === toVar.id)) {
        throw new Error('Псевдонім не записався: у режимі лишилось ' + JSON.stringify(back));
      }
      return { id: av.id, name: av.name, aliasOf: toVar.name, mode: amode };
    }

    // Звʼязок токена з іменем у коді: без нього експорт токенів здогадується.
    case 'setCodeSyntax': {
      var cv = await figma.variables.getVariableByIdAsync(op.id);
      if (!cv) throw new Error('Немає змінної ' + op.id);
      cv.setVariableCodeSyntax(op.platform || 'WEB', op.name);
      var syn = cv.codeSyntax || {};
      if (syn[op.platform || 'WEB'] !== op.name) {
        throw new Error('Імʼя в коді не записалось: ' + JSON.stringify(syn));
      }
      return { id: cv.id, codeSyntax: syn };
    }

    case 'addMode': {
      var mc = await figma.variables.getVariableCollectionByIdAsync(op.collectionId);
      if (!mc) throw new Error('Немає колекції ' + op.collectionId);
      var wantMode = op.name || 'Новий режим';
      var mid = mc.addMode(wantMode);
      if (!mc.modes.some(function (m) { return m.modeId === mid; })) {
        throw new Error('addMode: режим «' + wantMode + '» не з\'явився в колекції');
      }
      return { collection: mc.name, modeId: mid, modes: mc.modes };
    }

    // Саме це і є «перемкнути макет у темну тему»: без нього режими змінних
    // існують, а скористатись ними не можна.
    case 'setNodeMode': {
      var mn = await nodeById(op.id);
      var mcol = await figma.variables.getVariableCollectionByIdAsync(op.collectionId);
      if (!mcol) throw new Error('Немає колекції ' + op.collectionId);
      if (op.modeId === null) mn.clearExplicitVariableModeForCollection(mcol);
      else mn.setExplicitVariableModeForCollection(mcol, op.modeId);
      return { id: mn.id, modes: mn.explicitVariableModes };
    }

    // ---- компоненти ----
    case 'createComponent': {
      var src = op.id ? await nodeById(op.id) : null;
      var comp = src ? figma.createComponentFromNode(src) : figma.createComponent();
      if (op.name) comp.name = op.name;
      if (op.description) comp.description = op.description;
      return { id: comp.id, name: comp.name, key: comp.key };
    }

    case 'combineAsVariants': {
      if (!op.ids || !op.ids.length) throw new Error('Порожній ids[]: збирати варіанти нема з чого.');
      var vnodes = [];
      for (var cv = 0; cv < op.ids.length; cv++) vnodes.push(await nodeById(op.ids[cv]));
      var parentNode = op.parentId ? await nodeById(op.parentId) : figma.currentPage;
      var setNode = figma.combineAsVariants(vnodes, parentNode);
      if (op.name) setNode.name = op.name;
      return { id: setNode.id, name: setNode.name, variants: setNode.children.length };
    }

    case 'detach': {
      var dn = await nodeById(op.id);
      if (dn.type !== 'INSTANCE') throw new Error('Вузол ' + op.id + ' не інстанс (' + dn.type + ')');
      var det = dn.detachInstance();
      // Відірваний шар перестає бути інстансом; якщо тип не змінився,
      // операція не спрацювала.
      if (det.type === 'INSTANCE') {
        throw new Error('detach: вузол лишився інстансом');
      }
      return { id: det.id, name: det.name, type: det.type };
    }

    case 'resetOverrides': {
      var rn2 = await nodeById(op.id);
      if (rn2.type !== 'INSTANCE') throw new Error('Вузол ' + op.id + ' не інстанс');
      // Було просто reset:true — константа, за якою ніхто нічого не звіряв.
      // Порівнюємо кількість локальних правок до і після.
      var before2 = (typeof rn2.overrides !== 'undefined' && rn2.overrides)
        ? rn2.overrides.length : null;
      rn2.resetOverrides();
      var after2 = (typeof rn2.overrides !== 'undefined' && rn2.overrides)
        ? rn2.overrides.length : null;
      if (after2 !== null && after2 > 0) {
        throw new Error('resetOverrides: лишилось ' + after2 + ' локальних правок');
      }
      return { id: rn2.id, reset: true,
               cleared: before2 === null ? undefined : before2 };
    }

    case 'swapComponent': {
      var swn = await nodeById(op.id);
      if (swn.type !== 'INSTANCE') throw new Error('Вузол ' + op.id + ' не інстанс');
      var target2 = op.key
        ? await figma.importComponentByKeyAsync(op.key)
        : await nodeById(op.componentId);
      swn.swapComponent(target2);
      var nowMain = swn.mainComponent;
      if (!nowMain || nowMain.id !== target2.id) {
        throw new Error('swapComponent: майстер не змінився, лишився «' +
                        (nowMain ? nowMain.name : 'невідомий') + '»');
      }
      return { id: swn.id, now: nowMain.name, componentId: nowMain.id };
    }

    // Токени в код. Переказувати сотні змінних діалогом дорого і безглуздо:
    // результат це файл, а у відповідь іде шлях і кілька чисел.
    case 'exportTokens': {
      var fmt = pickEnum(op.format, ['css', 'dtcg', 'tailwind', 'scss', 'json'], 'css', 'format');
      var tcols = await figma.variables.getLocalVariableCollectionsAsync();
      var tvars = await figma.variables.getLocalVariablesAsync();
      var wanted = op.collectionId
        ? tcols.filter(function (c) { return c.id === op.collectionId; })
        : tcols;
      if (!wanted.length) throw new Error('Немає колекції ' + op.collectionId);
      if (op.mode) {
        // Сторож стояв лише на колекції: невідомий режим давав порожній файл
        // із виглядом успіху.
        var haveMode = false;
        for (var wm = 0; wm < wanted.length; wm++) {
          for (var wn = 0; wn < wanted[wm].modes.length; wn++) {
            if (wanted[wm].modes[wn].name === op.mode) { haveMode = true; break; }
          }
        }
        if (!haveMode) {
          var names = [];
          wanted.forEach(function (c) { c.modes.forEach(function (m) { names.push(m.name); }); });
          throw new Error('Немає режиму «' + op.mode + '». Є: ' + names.join(', '));
        }
      }

      // px має сенс лише для розмірних величин. Раніше його чіпляли до всього:
      // lineHeight 1.5 ставав 1.5px, fontWeight 700 — 700px, opacity 0.8 — 0.8px.
      // Браузер такі значення просто ігнорує.
      var SIZE_SCOPES = ['WIDTH_HEIGHT', 'GAP', 'CORNER_RADIUS', 'STROKE_FLOAT',
                         'PARAGRAPH_SPACING', 'PARAGRAPH_INDENT', 'FONT_SIZE'];
      function isSize(v) {
        var sc = v.scopes || [];
        for (var i = 0; i < sc.length; i++) if (SIZE_SCOPES.indexOf(sc[i]) !== -1) return true;
        // Без явного розмірного скоупу вирішуємо за назвою: це надійніше за
        // ALL_SCOPES, який стоїть майже скрізь за замовчуванням.
        return /(size|width|height|radius|gap|spacing|padding|margin|inset|offset|stroke)/i
                 .test(v.name || '');
      }
      function formatNumber(v, raw) {
        if (typeof raw === 'boolean') return String(raw);
        if (typeof raw !== 'number') {
          // Значення приходить із чужого макета. Без екранування рядок
          // «red; } .evil{color:blue} /*» достроково закривав блок :root і
          // вписував стороннє правило у файл, який іде в збірку.
          var str = String(raw).replace(/[\r\n]+/g, ' ');
          // Конфіг tailwind не читають, а виконують як JavaScript: рядок із
          // лапкою чи дужкою там небезпечніший, ніж у CSS.
          if (fmt === 'tailwind') return JSON.stringify(str).slice(1, -1);
          if (fmt === 'dtcg' || fmt === 'json') return str;
          return /[;{}()"'\\\/]/.test(str) ? '"' + str.replace(/["\\]/g, '\\$&') + '"' : str;
        }
        // ALL_SCOPES це дефолт Figma для будь-якої змінної, якій не звужували
        // область. Вважати його ознакою розміру означало чіпляти px до ваги
        // шрифта, прозорості й міжрядка.
        return isSize(v) ? raw + 'px' : String(raw);
      }

      // Один фільтр на всі імена: назви режимів проходили окремим шляхом і
      // після нього лишались самі дефіси, як колись назви змінних.
      function safeComment(raw) {
        return String(raw).replace(/[\r\n]+/g, ' ').replace(/\*\//g, '* /');
      }

      function asciiName(raw, fallback) {
        var out = String(raw).replace(/[\/\s]+/g, '-').replace(/[^0-9A-Za-z_-]/g, '')
                             .replace(/-+/g, '-').replace(/^-|-$/g, '').toLowerCase();
        return out || fallback;
      }

      var usedNames = {}, nameOf = {};
      function tokenName(v) {
        // Кешуємо: та сама змінна питається двічі (як токен і як ціль
        // псевдоніма), і без кешу другий раз отримував би суфікс.
        if (nameOf[v.id]) return nameOf[v.id];
        var syn = v.codeSyntax && (v.codeSyntax.WEB || v.codeSyntax.web);
        var base;
        // Ім'я з коду підставляємо, але чистимо: воно теж приходить з файлу.
        if (syn) base = String(syn).replace(/[^0-9A-Za-z_-]/g, '-');
        else {
          // Після фільтра лишались самі дефіси («---»), а не порожній рядок,
          // тож фолбек не спрацьовував і SCSS виходив синтаксично зламаним.
          base = asciiName(v.name, 'token-' + String(v.id).replace(/[^0-9a-z]/gi, '').slice(-6));
        }
        if (usedNames[base]) {
          // Раніше в перелік зайнятих клали лише базу, тож «Radius/2» і
          // «Radius» після суфікса давали два однакові --radius-2.
          var root3 = base, n3 = usedNames[base];
          do { base = root3 + '-' + (++n3); } while (usedNames[base]);
          usedNames[root3] = n3;
        }
        usedNames[base] = 1;
        // Ідентифікатор із цифри невалідний і в CSS, і в SCSS.
        if (/^[0-9]/.test(base)) base = 't-' + base;
        nameOf[v.id] = base;
        return base;
      }
      function tokenValue(v, modeId) {
        var raw = v.valuesByMode ? v.valuesByMode[modeId] : undefined;
        if (raw && raw.type === 'VARIABLE_ALIAS') {
          var ref = tvars.filter(function (x) { return x.id === raw.id; })[0];
          return { alias: ref ? tokenName(ref) : raw.id,
                   aliasPath: ref ? ref.name.split('/').join('.') : raw.id };
        }
        if (raw && typeof raw === 'object' && raw.r !== undefined) {
          return { color: rgbToHex(raw) +
                          (raw.a !== undefined && raw.a < 1
                            ? Math.round(raw.a * 255).toString(16).toUpperCase().padStart(2, '0') : '') };
        }
        return { plain: raw };
      }

      var lines = [], dtcg = {}, count = 0, modesUsed = [], twItems = [], skippedEmpty = 0;
      var uniqueTokens = {};
      for (var ci = 0; ci < wanted.length; ci++) {
        var coll2 = wanted[ci];
        var mine = tvars.filter(function (v) { return v.variableCollectionId === coll2.id; });
        for (var mi = 0; mi < coll2.modes.length; mi++) {
          var mode2 = coll2.modes[mi];
          if (op.mode && mode2.name !== op.mode) continue;
          modesUsed.push(coll2.name + '/' + mode2.name);
          var block = [];
          for (var vi = 0; vi < mine.length; vi++) {
            var val = tokenValue(mine[vi], mode2.modeId);
            // У цьому режимі значення немає: писати «undefined» у файл, який
            // піде в збірку, гірше за пропуск.
            if (val.plain === undefined && val.alias === undefined && val.color === undefined) {
              skippedEmpty++;
              continue;
            }
            var name2 = tokenName(mine[vi]);
            var printed = val.alias !== undefined
              ? (fmt === 'scss' ? '$' + val.alias : 'var(--' + val.alias + ')')
              : val.color !== undefined ? val.color
              : formatNumber(mine[vi], val.plain);
            count++;
            uniqueTokens[mine[vi].id] = true;
            if (fmt === 'css') block.push('  --' + name2 + ': ' + printed + ';');
            else if (fmt === 'scss') block.push('$' + name2 + ': ' + printed + ';');
            else if (fmt === 'tailwind') {
              // Один ключ на кожен режим давав два однакові рядки, і друга
              // тема тихо затирала першу. Розводимо назвою режиму.
              twItems.push({ name: coll2.modes.length > 1
                               ? asciiName(mode2.name, 'mode' + mi) + '-' + name2 : name2,
                             value: printed,
                             type: mine[vi].resolvedType, size: isSize(mine[vi]) });
            }
            else {
              // Кожен режим — свій піддерево. Раніше всі писались за тим самим
              // шляхом, тож у файл потрапляли значення ОСТАННЬОГО режиму, а
              // відповідь при цьому перелічувала всі.
              var root2 = dtcg;
              if (coll2.modes.length > 1) {
                dtcg[mode2.name] = dtcg[mode2.name] || {};
                root2 = dtcg[mode2.name];
              }
              var path = mine[vi].name.split('/');
              var cur2 = root2;
              for (var pi2 = 0; pi2 < path.length - 1; pi2++) {
                cur2[path[pi2]] = cur2[path[pi2]] || {};
                cur2 = cur2[path[pi2]];
              }
              var kind3 = mine[vi].resolvedType === 'COLOR' ? 'color'
                        : mine[vi].resolvedType === 'FLOAT' ? (isSize(mine[vi]) ? 'dimension' : 'number')
                        : mine[vi].resolvedType === 'BOOLEAN' ? 'boolean' : 'string';
              cur2[path[path.length - 1]] = {
                $type: kind3,
                // Псевдонім у DTCG адресується ШЛЯХОМ через крапку, а не
                // санітизованим CSS-іменем: інакше його ніхто не розбере.
                $value: val.aliasPath !== undefined ? '{' + val.aliasPath + '}' : printed
              };
            }
          }
          if (fmt === 'css') {
            var sel = coll2.modes.length > 1 && mi > 0
              ? '[data-theme="' + asciiName(mode2.name, 'mode' + mi) + '"]' : ':root';
            lines.push(sel + ' {', block.join('\n'), '}');
          } else if (fmt === 'scss') {
            // Префікс режиму, інакше друга тема мовчки перезаписує першу.
            var pref = coll2.modes.length > 1 ? asciiName(mode2.name, 'mode' + mi) + '-' : '';
            // Назва приходить із чужого файлу: перенос рядка в ній перетворював
            // коментар на справжнє оголошення змінної.
            lines.push('// ' + safeComment(coll2.name) + ' / ' + safeComment(mode2.name),
                       pref ? block.join('\n').replace(/^\$/gm, '$' + pref) : block.join('\n'));
          } else if (fmt === 'tailwind') {
            lines.push('      "' + mode2.name.toLowerCase() + '": {', block.join('\n'), '      },');
          }
        }
      }

      var text;
      if (fmt === 'dtcg' || fmt === 'json') text = JSON.stringify(dtcg, null, 2);
      else if (fmt === 'tailwind') {
        // Розкладаємо по розділах: відступи, рядки й булеві під colors давали
        // конфіг, який просто не збереться.
        var sections = { colors: [], spacing: [], other: [] };
        for (var tw = 0; tw < twItems.length; tw++) {
          var it = twItems[tw];
          var target3 = it.type === 'COLOR' ? 'colors' : it.size ? 'spacing' : 'other';
          sections[target3].push('        "' + it.name + '": "' + it.value + '",');
        }
        var parts3 = [];
        ['colors', 'spacing'].forEach(function (k) {
          if (sections[k].length) parts3.push('      ' + k + ': {\n' + sections[k].join('\n') + '\n      },');
        });
        text = 'module.exports = {\n  theme: {\n    extend: {\n' + parts3.join('\n') +
               '\n    }\n  }\n};' +
               (sections.other.length
                 ? '\n\n/* поза theme.extend (' + sections.other.length +
                   ' значень: булеві та рядки) */'
                 : '');
      } else text = lines.join('\n');

      var fname = safeName(op.name || 'tokens') +
                  (fmt === 'css' ? '.css' : fmt === 'scss' ? '.scss'
                   : fmt === 'tailwind' ? '.js' : '.json');
      return {
        __binary: [{ name: fname, bytes: utf8Bytes(text) }],
        // tokens рахував змінна×режим: шість змінних у двох темах давали 12.
        format: fmt, tokens: Object.keys(uniqueTokens).length, values: count,
        modes: modesUsed, bytes: text.length,
        skippedEmpty: skippedEmpty || undefined
      };
    }

    // Контраст тексту до підкладки. Питання «де тут нечитабельно» інакше
    // закривається лише скріншотом і оком; дані для розрахунку вже читаються,
    // тож відповідь коштує як звичайний пошук, а не як картинка.
    case 'contrast': {
      var scopeC = op.withinId ? [await nodeById(op.withinId)] : [figma.currentPage];
      var textsC = [];
      for (var sc2 = 0; sc2 < scopeC.length; sc2++) {
        var hits = scopeC[sc2].findAll(function (n) {
          return n.type === 'TEXT' && n.visible !== false;
        });
        for (var hc = 0; hc < hits.length; hc++) textsC.push(hits[hc]);
      }

      function relLum(rgb) {
        // WCAG 2.1: канал переводиться в лінійний простір, далі зважена сума.
        function ch(v) { return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }
        return 0.2126 * ch(rgb.r) + 0.7152 * ch(rgb.g) + 0.0722 * ch(rgb.b);
      }
      function blend(top, bottom, alpha) {
        return { r: top.r * alpha + bottom.r * (1 - alpha),
                 g: top.g * alpha + bottom.g * (1 - alpha),
                 b: top.b * alpha + bottom.b * (1 - alpha) };
      }
      function solidOf(node) {
        var f = node.fills;
        if (!f || f === figma.mixed) return null;
        for (var i = f.length - 1; i >= 0; i--) {
          if (f[i].visible !== false && f[i].type === 'SOLID') {
            return { color: f[i].color, opacity: f[i].opacity === undefined ? 1 : f[i].opacity };
          }
        }
        return null;
      }
      // Підкладка це найближчий предок із суцільною заливкою.
      function backdropOf(node) {
        var cur = node.parent, acc = null;
        while (cur) {
          var sd = solidOf(cur);
          if (sd) {
            acc = acc ? blend(acc.color, sd.color, acc.opacity) : sd.color;
            if (!sd.opacity || sd.opacity >= 1) return acc;
            acc = { color: acc, opacity: sd.opacity };
          }
          cur = cur.parent;
        }
        return null;
      }

      var report = [], skipped = 0;
      for (var ti = 0; ti < textsC.length; ti++) {
        var tn2 = textsC[ti];
        var fg = solidOf(tn2);
        var bg = backdropOf(tn2);
        if (!fg || !bg) { skipped++; continue; }
        var fgc = fg.opacity < 1 ? blend(fg.color, bg, fg.opacity) : fg.color;
        var l1 = relLum(fgc), l2 = relLum(bg);
        var ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        var size = tn2.fontSize === figma.mixed ? 16 : tn2.fontSize;
        var style = tn2.fontName === figma.mixed ? '' : String(tn2.fontName.style);
        // Великим у WCAG вважається текст від 24px, або від 18.66px напівжирний.
        var big = size >= 24 || (size >= 18.66 && /bold|semibold|black|heavy/i.test(style));
        var need = big ? 3 : 4.5;
        var rounded = Math.round(ratio * 100) / 100;
        if (rounded >= need && !op.all) continue;
        report.push({
          id: tn2.id, text: tn2.characters.slice(0, 40),
          ratio: rounded, need: need,
          level: rounded >= (big ? 4.5 : 7) ? 'AAA' : rounded >= need ? 'AA' : 'мало',
          size: Math.round(size * 10) / 10,
          fg: rgbToHex(fgc), bg: rgbToHex(bg)
        });
      }
      report.sort(function (a, b) { return a.ratio - b.ratio; });
      var cap2 = op.limit === undefined ? 50 : op.limit;
      var res3 = {
        checked: textsC.length,
        failing: report.filter(function (r) { return r.ratio < r.need; }).length,
        // Шар без суцільної заливки або без підкладки порахувати не можна:
        // мовчазний пропуск виглядав би як «усе гаразд».
        undetermined: skipped
      };
      if (pickEnum(op.format, ['json', 'tsv'], 'json', 'format') === 'tsv') {
        res3.tsv = toTsv(report.slice(0, cap2));
      } else {
        res3.items = report.slice(0, cap2);
      }
      if (report.length > cap2) res3.truncated = report.length - cap2;
      return res3;
    }

    // ---- підключені бібліотеки ----
    // getLocal* бачить лише свій файл. На файлі з дизайн-системою це означає
    // «інструмент не працює».
    case 'libraryVariables': {
      var cols = await figma.teamLibrary.getAvailableLibraryVariableCollectionsAsync();
      if (!op.collectionKey) {
        return cols.map(function (c) {
          return { key: c.key, name: c.name, library: c.libraryName };
        });
      }
      var vars = await figma.teamLibrary.getVariablesInLibraryCollectionAsync(op.collectionKey);
      return vars.map(function (v) { return { key: v.key, name: v.name, type: v.resolvedType }; });
    }

    case 'importVariable': {
      var iv = await figma.variables.importVariableByKeyAsync(op.key);
      return { id: iv.id, name: iv.name, type: iv.resolvedType };
    }

    case 'importComponent': {
      var ic = op.setKey
        ? await figma.importComponentSetByKeyAsync(op.setKey)
        : await figma.importComponentByKeyAsync(op.key);
      return { id: ic.id, name: ic.name, type: ic.type };
    }

    // ---- прототип ----
    case 'setReactions': {
      var rxn = await nodeById(op.id);
      var hadReactions = (rxn.reactions || []).length;
      if (!op.reactions || !op.reactions.length) {
        // Прототип можна було знищити, навіть не прочитавши: читальної пари
        // просто не існувало, а порожній список виглядав як звичайний запис.
        if (!op.clear) {
          throw new Error('Порожній список зняв би всі ' + hadReactions +
                          ' звʼязків. Якщо саме це і треба, додай clear:true.');
        }
      }
      await rxn.setReactionsAsync(op.reactions || []);
      var nowR = (rxn.reactions || []).length;
      if (nowR !== (op.reactions || []).length) {
        throw new Error('setReactions: просили ' + (op.reactions || []).length +
                        ' звʼязків, у вузлі ' + nowR);
      }
      return { id: rxn.id, reactions: nowR, replaced: hadReactions };
    }

    case 'getReactions': {
      var grn = await nodeById(op.id);
      return {
        id: grn.id,
        reactions: (grn.reactions || []).map(function (r) {
          var a = r.action || (r.actions && r.actions[0]) || {};
          return {
            trigger: r.trigger && r.trigger.type,
            action: a.type,
            to: a.destinationId || undefined,
            navigation: a.navigation || undefined,
            transition: a.transition && a.transition.type || undefined
          };
        })
      };
    }

    // ---- вектор та іконки ----
    case 'importSvg': {
      var svgNode = figma.createNodeFromSvg(op.svg);
      if (op.name) svgNode.name = op.name;
      if (op.parentId) (await nodeById(op.parentId)).appendChild(svgNode);
      if (op.x !== undefined) svgNode.x = op.x;
      if (op.y !== undefined) svgNode.y = op.y;
      return describe(svgNode, !!op.full);
    }

    case 'flatten': {
      // [] істинний, тож op.ids || [op.id] на порожньому списку давало нуль вузлів.
      var flatIds = (op.ids && op.ids.length) ? op.ids : (op.id ? [op.id] : []);
      if (!flatIds.length) throw new Error('Потрібен id або непорожній ids[]: зводити нічого.');
      var fnodes = [];
      for (var fl2 = 0; fl2 < flatIds.length; fl2++) fnodes.push(await nodeById(flatIds[fl2]));
      var flat = figma.flatten(fnodes, op.parentId ? await nodeById(op.parentId) : undefined);
      return { id: flat.id, name: flat.name };
    }

    case 'booleanOp': {
      var bnodes = [];
      for (var bo = 0; bo < (op.ids || []).length; bo++) bnodes.push(await nodeById(op.ids[bo]));
      var parent2 = op.parentId ? await nodeById(op.parentId) : bnodes[0].parent;
      var kindB = (op.kind || 'union').toLowerCase();
      var made = kindB === 'union' ? figma.union(bnodes, parent2)
               : kindB === 'subtract' ? figma.subtract(bnodes, parent2)
               : kindB === 'intersect' ? figma.intersect(bnodes, parent2)
               : kindB === 'exclude' ? figma.exclude(bnodes, parent2)
               : null;
      if (!made) throw new Error('kind: union|subtract|intersect|exclude');
      if (op.name) made.name = op.name;
      return { id: made.id, name: made.name };
    }

    case 'outlineStroke': {
      var on2 = await nodeById(op.id);
      var outlined = on2.outlineStroke();
      if (!outlined) throw new Error('У вузла немає обводки для перетворення');
      return { id: outlined.id, name: outlined.name };
    }

    // ---- розкладка ----
    // Без цього вирівнювання доводилось рахувати координатами вручну, а для
    // вузлів з різних контейнерів це взагалі не працювало.
    case 'align': {
      var anodes = [];
      for (var al = 0; al < (op.ids || []).length; al++) anodes.push(await nodeById(op.ids[al]));
      if (anodes.length < 2) throw new Error('Потрібно щонайменше два вузли');
      assertNotAutoLayout(anodes, 'align');
      // «X» великою літерою мовчки означало вертикаль, а «centre» верталось
      // луною як прийняте. Невідоме значення це відмова, а не тихий дефолт.
      var horiz = pickEnum(op.axis, ['x', 'y'], 'x', 'axis') === 'x';
      var mode = pickEnum(op.mode, ['min', 'center', 'max'], 'min', 'mode');
      var boxes = anodes.map(function (n) {
        var b = n.absoluteBoundingBox;
        return { n: n, min: horiz ? b.x : b.y, size: horiz ? b.width : b.height };
      });
      var lo = Math.min.apply(null, boxes.map(function (b) { return b.min; }));
      var hi = Math.max.apply(null, boxes.map(function (b) { return b.min + b.size; }));
      var movedA = [];
      try {
      for (var ab = 0; ab < boxes.length; ab++) {
        var want = mode === 'min' ? lo
                 : mode === 'max' ? hi - boxes[ab].size
                 : (lo + hi) / 2 - boxes[ab].size / 2;
        var delta = want - boxes[ab].min;
        if (horiz) boxes[ab].n.x += delta; else boxes[ab].n.y += delta;
        movedA.push(boxes[ab].n.id);
      }
      } catch (eA) {
        // Частина макета вже поїхала: голої помилки тут замало.
        eA.partial = { moved: movedA };
        throw eA;
      }
      return { aligned: anodes.length, axis: horiz ? 'x' : 'y', mode: mode };
    }

    case 'distribute': {
      var dnodes = [];
      for (var di = 0; di < (op.ids || []).length; di++) dnodes.push(await nodeById(op.ids[di]));
      if (dnodes.length < 2) throw new Error('Потрібно щонайменше два вузли');
      assertNotAutoLayout(dnodes, 'distribute');
      var hz = pickEnum(op.axis, ['x', 'y'], 'x', 'axis') === 'x';
      dnodes.sort(function (a, b) {
        return (hz ? a.absoluteBoundingBox.x : a.absoluteBoundingBox.y) -
               (hz ? b.absoluteBoundingBox.x : b.absoluteBoundingBox.y);
      });
      var cursor = hz ? dnodes[0].absoluteBoundingBox.x : dnodes[0].absoluteBoundingBox.y;
      var gap = op.spacing === undefined ? 16 : op.spacing;
      var movedD = [];
      try {
      for (var dd = 0; dd < dnodes.length; dd++) {
        var bb = dnodes[dd].absoluteBoundingBox;
        var shift = cursor - (hz ? bb.x : bb.y);
        if (hz) dnodes[dd].x += shift; else dnodes[dd].y += shift;
        movedD.push(dnodes[dd].id);
        cursor += (hz ? bb.width : bb.height) + gap;
      }
      } catch (eD) {
        eD.partial = { moved: movedD };
        throw eD;
      }
      return { distributed: dnodes.length, axis: hz ? 'x' : 'y', spacing: gap };
    }

    // ---- власні метадані ----
    // Стан робочого процесу не має жити у назвах шарів.
    case 'setPluginData': {
      var pdn = await nodeById(op.id);
      if (op.value === undefined) throw new Error('Потрібен value: інакше в документ ляже рядок «undefined».');
      if (op.shared) pdn.setSharedPluginData(op.namespace || 'bridge', op.key, String(op.value));
      else pdn.setPluginData(op.key, String(op.value));
      var backPd = op.shared ? pdn.getSharedPluginData(op.namespace || 'bridge', op.key)
                             : pdn.getPluginData(op.key);
      if (backPd !== String(op.value)) {
        throw new Error('setPluginData: записане не читається назад (у вузлі «' + backPd + '»)');
      }
      return { id: pdn.id, key: op.key, value: backPd };
    }

    case 'getPluginData': {
      var gdn = await nodeById(op.id);
      return {
        id: gdn.id,
        value: op.shared ? gdn.getSharedPluginData(op.namespace || 'bridge', op.key)
                         : gdn.getPluginData(op.key)
      };
    }

    // ---- довільний скрипт ----
    // 🔴 «У пісочниці Figma немає eval» — це твердження стояло в шапці цього
    // файлу від першого дня і НІКОЛИ не перевірялось. Перевірено 10.09.2026:
    // `figma.constructor.constructor` це конструктор Function, він доступний,
    // отже довільний код виконати МОЖНА. Через це припущення весь місток два
    // тижні жив як реєстр із 76 іменованих операцій, де кожна правка це окремий
    // обіг: читання, обчислення на нашому боці, запис. Один скрипт робить те
    // саме за один обіг.
    //
    // Контракт свідомо той самий, що в офіційного `use_figma`, щоб рецепти з
    // його довідників лягали без переписування:
    //   * код виконується як тіло async-функції, доступний top-level await;
    //   * значення повертається через `return`, серіалізується автоматично;
    //   * console.log НЕ повертається.
    //
    // ⚠️ Чого код звідси НЕ бачить (перевірено живим прогоном 14.09, не здогадом):
    // у пісочниці Figma `globalThis` містить рівно девʼять імен — atob, btoa,
    // clearInterval, clearTimeout, console, fetch, figma, setInterval, setTimeout.
    // Функцій цього файлу (`rpc`, `describe`, `verifyWrite`) там НЕМАЄ: Figma
    // виконує плагін не в глобальній області. Node `vm` натомість кладе їх у
    // глобаль контексту, тож тест у стенді показував би протилежне — і показував.
    // Отже exec не може ні кликати реєстр, ні позичати звірку запису: усе, що
    // йому потрібно, він мусить принести з собою.
    //
    // ⚠️ Заборони ті самі, що в `call`, і з тієї ж причини: канал звʼязку не є
    // частиною документа. Дозволивши figma.ui.*, ми дозволили б підробити
    // ВІДПОВІДЬ, зокрема приймання, на яке спирається слово «чисто».
    case 'exec': {
      var src = String(op.code || '');
      if (!src.trim()) throw new Error('exec без коду');
      // ⚠️ Перелік дивиться на ТЕКСТ коду, тож складене імʼя (figma['u'+'i'])
      // його обходить. Це поручень від власної необачності, а НЕ захист від
      // зловмисника: щоб дійти сюди, ключ до містка вже треба мати, а всередині
      // пісочниці глобальний `figma` дістається в обхід параметра. Те, що
      // справді тримається структурно, це знімок CHECKPOINTS_OFF нижче.
      var BANNED = [/\bfigma\s*\.\s*ui\b/, /\bshowUI\b/, /\bclosePlugin\b/,
                    /\bclientStorage\b/];
      for (var bi = 0; bi < BANNED.length; bi++) {
        if (BANNED[bi].test(src)) {
          throw new Error('exec: у коді є звернення до каналу звʼязку ' +
                          '(' + BANNED[bi] + '). Через нього можна підробити ' +
                          'відповідь, тому цей шлях перекрито.');
        }
      }
      // `new AsyncFn` будує функцію в ГЛОБАЛЬНІЙ області, а top-level `var` у
      // пісочниці лягає на глобальний обʼєкт. Тому код із дроту дістає
      // CHECKPOINTS_OFF і одним рядком знімає єдиний механізм відкоту — усупереч
      // тексту, який плагін сам друкує нижче. Знімаємо знімок і звіряємо після.
      var checkpointsWere = CHECKPOINTS_OFF;
      var AsyncFn = Object.getPrototypeOf(async function () {}).constructor;
      var fn = new AsyncFn('figma', src);
      var out;
      try {
        out = await fn(figma);
      } finally {
        // Саме у finally: код міг зняти запобіжник і аж потім кинути помилку.
        if (CHECKPOINTS_OFF !== checkpointsWere) CHECKPOINTS_OFF = checkpointsWere;
      }
      return { value: out === undefined ? null : out };
    }

    // ---- універсальний доступ ----
    // Реєстр операцій завжди має стелю: чого в ньому немає, того зробити не
    // можна. eval у пісочниці Figma недоступний, але доступ до властивостей і
    // методів за рядковим іменем — так. Тому будь-що з Plugin API дістається
    // звідси, без випуску нової версії плагіна.
    //   {"op":"call","path":"figma.currentPage.name"}
    //   {"op":"call","path":"figma.createRectangle","args":[]}
    //   {"op":"call","path":"setPluginData","on":"1:23","args":["ключ","значення"]}
    case 'call': {
      // Транспорт не є частиною Plugin API документа. Дозволивши figma.ui.*,
      // ми дозволили б підробити ВІДПОВІДЬ — зокрема приймання, на яке
      // спираємось у слові «чисто». Це знищило б довіру до всіх звітів.
      // Обидві форми кожного шляху: з префіксом figma. і без нього, бо
      // receiver задається окремо через on. showUI підміняє вікно плагіна
      // довільним HTML, яке має ту саму мережу і може попросити ключ.
      var FORBIDDEN = [/^figma\.ui\b/, /^ui\b/,
                       /^figma\.closePlugin/, /^closePlugin/,
                       /^figma\.clientStorage/, /^clientStorage/,
                       /^figma\.showUI/, /^showUI/];
      for (var fb = 0; fb < FORBIDDEN.length; fb++) {
        if (FORBIDDEN[fb].test(String(op.path || ''))) {
          throw new Error('Шлях «' + op.path + '» закритий: це канал зв\'язку, а не документ. ' +
                          'Через нього можна підробити відповідь, тому call туди не пускає.');
        }
      }
      var root = { figma: figma, page: figma.currentPage, root: figma.root };
      var owner = root, holder = null;
      if (op.on) {
        owner = op.on === 'page' ? figma.currentPage
              : op.on === 'root' ? figma.root
              : op.on === 'figma' ? figma
              : await anyById(op.on);
      }
      var parts = String(op.path || '').split('.');
      if (!parts.length || !parts[0]) throw new Error('Потрібен path, напр. "figma.currentPage.name"');
      var cur = owner;
      for (var pi = 0; pi < parts.length; pi++) {
        if (cur === null || cur === undefined) {
          throw new Error('Шлях обірвався на «' + parts.slice(0, pi).join('.') + '»');
        }
        holder = cur;
        cur = cur[parts[pi]];
        if (cur === undefined && !(parts[pi] in Object(holder))) {
          throw new Error('Немає «' + parts[pi] + '» у ' +
                          (holder.type || typeof holder) + '. Шлях: ' + op.path);
        }
      }

      var value = cur;
      if (typeof cur === 'function') {
        if (op.args === undefined && op.call !== true) {
          throw new Error('«' + op.path + '» це метод. Додай args (можна порожній) для виклику.');
        }
        value = cur.apply(holder, await resolveArgs(op.args || []));
      } else if (op.set !== undefined) {
        var want = (await resolveArgs([op.set]))[0];
        holder[parts[parts.length - 1]] = want;
        // Частину властивостей (fills, strokes, effects, layoutGrids, reactions)
        // Figma віддає КЛОНОМ. Присвоєння в такий клон нічого не змінює в
        // документі, а читання назад із того самого клона показує «успіх».
        // Тому перечитуємо шлях з нуля і порівнюємо з наміром.
        var reread = owner;
        for (var ri = 0; ri < parts.length && reread !== null && reread !== undefined; ri++) {
          reread = reread[parts[ri]];
        }
        // Figma нормалізує об'єкти: до paint дописує visible, opacity, blendMode.
        // Рівність цілком через це не збігалась навіть при вдалому записі, і
        // операція казала «не вийшло» після того, як усе вийшло.
        if (!containsIntent(reread, want)) {
          throw new Error('Запис у «' + op.path + '» не дійшов до документа. ' +
                          'Figma віддає цю властивість копією, тож писати треба в неї цілком: ' +
                          'прочитай усю властивість, зміни потрібний елемент і присвой назад одним set.');
        }
        value = reread;
      }
      if (value && typeof value.then === 'function') value = await value;
      return { value: serializeValue(value, !!op.full) };
    }

    // ---- композиція ----
    case 'batch': {
      var results = [], bad = [], sink = [], stopped = null;
      // Сорок правок ідуть хвилину, і весь цей час агент не знає, чи щось
      // рухається. Лічильник видно збоку через /health.
      var ownsBatchProgress = startProgress(op.ops.length, 'batch');
      for (var b2 = 0; b2 < op.ops.length; b2++) {
        try {
          // Сорок правок ідуть хвилину, і дизайнер може перемкнути вкладку
          // посеред них. Запобіжник конверта успадковують усі під-операції.
          var sub = op.ops[b2];
          if (op.expectFile !== undefined && sub.expectFile === undefined) {
            sub = Object.assign({}, sub, { expectFile: op.expectFile });
          }
          if (op.expectPage !== undefined && sub.expectPage === undefined) {
            sub = Object.assign({}, sub, { expectPage: op.expectPage });
          }
          stepProgress(ownsBatchProgress, b2, sub.op);
          // Позначаємо вкладеність, щоб внутрішній batch не ковтав зупинку.
          if (sub.op === 'batch' && sub.nested === undefined) {
            sub = Object.assign({}, sub, { nested: true });
          }
          var one = await rpc(sub);
          stepProgress(ownsBatchProgress, b2 + 1, sub.op);
          if (op.quiet) extractBinary(one, sink);
          results.push({ ok: true, data: one });
        } catch (err) {
          var msg = String(err && err.message ? err.message : err);
          results.push({ ok: false, error: msg, op: op.ops[b2].op });
          bad.push({ i: b2, op: op.ops[b2].op, error: msg });
          if (err && err.partial) bad[bad.length - 1].partial = err.partial;
          // За замовчуванням спиняємось: якщо тридцята правка впала, решта
          // двадцять найімовірніше лягли б на зіпсований стан. Продовжити
          // можна явно, коли операції справді незалежні.
          if (op.continueOnError !== true) {
            stopped = { at: b2, done: b2, remaining: op.ops.length - b2 - 1 };
            break;
          }
        }
      }
      // Сорок правок повертають сорок описів — це тисячі символів луни на
      // відповідь «усе вийшло». З quiet лишається тільки те, що не вийшло.
      if (op.quiet) {
        // Раніше done рахував під-операції, що не кинули помилку. Порожній
        // ids[], повністю замкнена вибірка чи items:[] давали «зроблено 3»
        // при незміненому документі — а quiet рекомендований саме для масових правок.
        var changed = 0, skippedL = 0, skippedH = 0, noop = 0, reads = 0, skipped2 = 0;
        for (var qi = 0; qi < results.length; qi++) {
          if (!results[qi].ok) continue;
          var d = results[qi].data;
          // Різні операції звітують по-різному: done, changed, distributed,
          // aligned. Дивитись лише на done означало рахувати заміну, яка
          // нічого не змінила, як зроблену роботу.
          var n = d && (typeof d.done === 'number' ? d.done
                      : typeof d.changed === 'number' ? d.changed
                      : typeof d.distributed === 'number' ? d.distributed
                      : typeof d.aligned === 'number' ? d.aligned : null);
          if (n !== null) {
            changed += n;
            skippedL += d.skippedLocked || 0;
            skippedH += d.skippedHidden || 0;
            if (!n) noop++;
          } else {
            var sub2 = op.ops[qi] || {};
            // call читання чи мутація залежно від параметрів, тож питаємо не
            // список, а ту саму перевірку, якою користується точка відновлення.
            if (NAVIGATION_OPS.indexOf(sub2.op) !== -1) skipped2++;
            else if (!isMutating(sub2)) reads++;
            else changed++;
          }
        }
        var quietOut = { done: changed, ops: results.length - bad.length, failed: bad };
        if (reads) quietOut.reads = reads;
        if (skipped2) quietOut.navigation = skipped2;
        if (noop) quietOut.noop = noop;
        if (skippedL) quietOut.skippedLocked = skippedL;
        if (skippedH) quietOut.skippedHidden = skippedH;
        if (stopped) quietOut.stopped = stopped;
        if (sink.length) quietOut.__binary = sink;
        endProgress(ownsBatchProgress);
        // Тиха гілка поверталась ДО перевірки вкладеності, тож quiet — саме
        // той режим, що радять для масових правок — знімав зупинку на помилці.
        if (stopped) {
          var errQ = new Error((op.nested ? 'Вкладений batch' : 'batch') +
                               ' спинився на ' + stopped.at + ' з ' + op.ops.length +
                               ': ' + bad[0].error);
          errQ.partial = quietOut;
          throw errQ;
        }
        return quietOut;
      }
      endProgress(ownsBatchProgress);
      if (stopped) {
        // Кидає і зовнішній теж: інакше batch, що спинився на тридцятій з
        // сорока правок, приходить моделі без ознаки помилки, а stopped
        // лежить десь усередині JSON.
        if (true) {
          var errN = new Error((op.nested ? 'Вкладений batch' : 'batch') +
                               ' спинився на ' + stopped.at + ' з ' + op.ops.length +
                               ': ' + bad[0].error);
          errN.partial = { results: results, stopped: stopped };
          throw errN;
        }
        return { results: results, stopped: stopped };
      }
      return results;
    }

    default:
      throw new Error('Невідома операція «' + op.op + '». Список: {"op":"ops"}');
  }
}

// Властивості, які дозволено писати через setProps.
// Операції, що змінюють документ. Перед першою з них за сесію самі ставимо
// точку відновлення: інакше єдиний механізм відкоту лишався б на дисципліні
// викликача, а масова правка не має шляху назад.
var MUTATING = ['setText', 'setTexts', 'setFontSize', 'setFont', 'setProp', 'setProps',
                'resize', 'setFill', 'setStroke', 'create', 'clone', 'remove', 'reparent',
                'setAutoLayout', 'setEffects', 'order', 'group', 'ungroup', 'createInstance',
                'setComponentProps', 'setVariable', 'bindVariable', 'setImage',
                'replaceText', 'replaceAndVerify', 'createPage', 'applyStyle',
                'createVariable', 'createVariableCollection', 'addMode', 'setNodeMode',
                'detach', 'resetOverrides', 'swapComponent', 'createComponent',
                'combineAsVariants', 'importSvg', 'flatten', 'booleanOp', 'setReactions',
                'createStyle', 'align', 'distribute', 'setPluginData',
                'outlineStroke', 'importVariable', 'importComponent',
                'aliasVariable', 'setCodeSyntax',
                // exec виконує довільний код над документом, тобто це найширша
                // мутація з усіх. Саме на ній точка відновлення найпотрібніша.
                'exec'];

// call сам по собі читання; мутацією він стає лише коли щось присвоює чи кличе.
function isMutating(op) {
  if (op.op === 'call') return op.set !== undefined || op.args !== undefined || op.call === true;
  return MUTATING.indexOf(op.op) !== -1;
}
var CHECKPOINTS_OFF = false;   // перемикається лише з вікна плагіна
var progress = null;      // скільки з-під операцій batch уже зроблено
// Вкладена масова операція не має ні перебивати лічильник зовнішньої, ні
// обнуляти його на своєму виході: інакше зовнішній цикл падає на null.
function startProgress(total, name) {
  if (progress) return false;
  progress = { total: total, done: 0, op: name };
  return true;
}
function stepProgress(owned, done, name) {
  if (!owned || !progress) return;
  progress.done = done;
  if (name) progress.op = name;
}
function endProgress(owned) { if (owned) progress = null; }
var checkpointDone = false;
var checkpointAt = 0;
// Вікно плагіна може бути відкрите весь день. Без цього правки о десятій і о
// пʼятій мали б спільну точку відкату на ранок, тобто «шлях назад» існував би
// тільки для першої сесії роботи.
var CHECKPOINT_TTL = 30 * 60 * 1000;

var checkpointFailed = null;

async function autoCheckpoint(op) {
  if (checkpointDone && Date.now() - checkpointAt < CHECKPOINT_TTL) return null;
  if (!isMutating(op)) return null;
  try {
    await figma.saveVersionHistoryAsync('до правок агента');
    // Позначаємо ПІСЛЯ успіху. Раніше прапорець ставився до виклику, тож
    // перша мутація чесно спинялась, а друга проходила мовчки вже без
    // жодної точки відновлення — тобто запобіжник вимикав сам себе рівно
    // тоді, коли він найпотрібніший.
    checkpointDone = true;
    checkpointAt = Date.now();
    checkpointFailed = null;
    return null;
  } catch (e) {
    // Мовчазна відмова тут найгірша: уся історія «масова правка має шлях
    // назад» тримається саме на цьому виклику. Тому не ковтаємо, а спиняємось.
    checkpointFailed = String(e && e.message ? e.message : e);
    throw new Error('Точку відновлення зберегти не вдалось (' + checkpointFailed + '), ' +
                    'тому правка не виконана: відкотити її не було б чим. ' +
                    'Перевір права на історію версій. Працювати без шляху назад можна, ' +
                    'але вимикач для цього лише у вікні плагіна.');
  }
}

// Операції, для яких ids[] означає «те саме на кожному з цих вузлів».
var FANOUT = ['setProps', 'setProp', 'setFill', 'setStroke', 'resize', 'setFontSize',
              'setFont', 'setText', 'remove', 'order', 'setEffects', 'reparent',
              'setAutoLayout', 'bindVariable', 'detach', 'resetOverrides', 'applyStyle',
              'swapComponent', 'setReactions', 'setComponentProps', 'setPluginData'];

var WRITABLE_PROPS = ['name', 'visible', 'locked', 'x', 'y', 'opacity', 'rotation',
                      'blendMode', 'cornerRadius', 'characters', 'textAutoResize',
                      'letterSpacing', 'lineHeight', 'textAlignHorizontal', 'textAlignVertical',
                      'strokeWeight', 'strokeAlign', 'clipsContent', 'expanded',
                      'itemSpacing', 'paddingTop', 'paddingBottom', 'paddingLeft', 'paddingRight',
                      'layoutMode', 'primaryAxisAlignItems', 'counterAxisAlignItems',
                      'primaryAxisSizingMode', 'counterAxisSizingMode',
                      'layoutSizingHorizontal', 'layoutSizingVertical', 'layoutAlign', 'layoutGrow',
                      // адаптив і констрейнти: без них верстка екрана неповна
                      'constraints', 'layoutWrap', 'counterAxisSpacing', 'layoutPositioning',
                      'minWidth', 'maxWidth', 'minHeight', 'maxHeight', 'itemReverseZIndex',
                      'topLeftRadius', 'topRightRadius', 'bottomLeftRadius', 'bottomRightRadius',
                      'strokeCap', 'strokeJoin', 'dashPattern', 'strokeTopWeight',
                      'strokeBottomWeight', 'strokeLeftWeight', 'strokeRightWeight',
                      'textCase', 'textDecoration', 'paragraphSpacing', 'paragraphIndent',
                      'textTruncation', 'maxLines', 'hyperlink', 'counterAxisAlignContent',
                      'isMask', 'exportSettings', 'layoutGrids', 'gridStyleId', 'overflowDirection'];

// Самоопис із параметрами. Агент дізнається сигнатуру з інструмента, а не з
// документації: {"op":"ops"} віддає стислі сигнатури, {"op":"ops","full":true} —
// повний перелік з поясненнями (учетверо дорожчий).
var OPS = [
  { op: 'ping', params: [], about: 'перевірка зв\'язку, назва файлу і сторінки' },
  { op: 'ops', params: ['full?'], about: 'цей перелік; без full — самі сигнатури' },
  { op: 'pages', params: [], about: 'список сторінок' },
  { op: 'usePage', params: ['name|id'], about: 'перемкнути активну сторінку' },
  { op: 'createPage', params: ['name'], about: 'нова сторінка' },
  { op: 'selection', params: ['full?'], about: 'що зараз виділено' },
  { op: 'setSelection', params: ['ids[]', 'zoom?'], about: 'виділити вузли' },

  { op: 'find', params: ['format?', 'scope?', 'type?', 'nameContains?', 'nameMatches?', 'textEquals?', 'textContains?',
                         'visible?', 'locked?', 'withinId?', 'fillEquals?', 'fontFamily?',
                         'fontSize?', 'hasStyle?', 'bound?', 'orphaned?', 'inInstance?',
                         'countBy?', 'samples?', 'limit?', 'offset?', 'fields?', 'full?'],
    about: 'пошук; scope:"file" по всьому файлу, withinId у піддереві; ' +
           'countBy:"fill" віддає розподіл замість переліку (аудит на порядок дешевший); ' +
           'hasStyle приймає тип ("text") або набір ({text:false}); orphaned — інстанс без майстра' },
  { op: 'get', params: ['id', 'full?'], about: 'опис вузла' },
  { op: 'tree', params: ['id?', 'depth?', 'width?'], about: 'структура піддерева з обмеженням глибини і ширини' },
  { op: 'dump', params: ['id?', 'depth?', 'width?', 'limit?', 'fields?', 'format?', 'includeHidden?'],
    about: 'піддерево з layout, кольорами, типографікою і токенами — усе для відтворення в коді' },
  { op: 'inventory', params: ['exclude?', 'detail?', 'format?', 'limit?', 'fields?', 'strings?'],
    about: 'зведення текстів сторінки; detail:true додає подробиці по кожному шару' },
  { op: 'snapshot', params: ['id?', 'maxSize?', 'scale?', 'prefix?'], about: 'швидкий PNG одного вузла' },

  { op: 'setText', params: ['id|ids[]', 'text', 'fit?'], about: 'замінити текст' },
  { op: 'setTexts', params: ['items', 'fit?', 'skipLocked?', 'skipHidden?'],
    about: 'різний текст у багато шарів за раз: items:[{id,text}]' },
  { op: 'setFontSize', params: ['id|ids[]', 'size'], about: 'кегль' },
  { op: 'setFont', params: ['id|ids[]', 'family', 'style?'], about: 'гарнітура' },
  { op: 'setProp', params: ['id|ids[]', 'prop', 'value'], about: 'одна властивість' },
  { op: 'setProps', params: ['id|ids[]', 'props{}'], about: 'кілька властивостей' },
  { op: 'resize', params: ['id|ids[]', 'width?', 'height?'], about: 'розмір' },
  { op: 'setFill', params: ['id|ids[]', 'color', 'opacity?', 'index?'],
    about: 'заливка HEX; без index замінює ВЕСЬ стек заливок' },
  { op: 'setStroke', params: ['id|ids[]', 'color', 'weight?'], about: 'обводка' },

  { op: 'create', params: ['kind', 'name?', 'x?', 'y?', 'width?', 'height?', 'text?', 'parentId?',
                           'family?', 'style?', 'direction?', 'spacing?', 'padding?', 'full?'],
    about: 'новий вузол: FRAME|AUTOLAYOUT|RECTANGLE|ELLIPSE|LINE|TEXT|SECTION|POLYGON|STAR|VECTOR|COMPONENT|SLICE' },
  { op: 'clone', params: ['id', 'parentId?', 'x?', 'y?', 'name?'], about: 'копія вузла' },
  { op: 'remove', params: ['id|ids[]'], about: 'видалити вузол' },
  { op: 'reparent', params: ['id|ids[]', 'parentId', 'index?'], about: 'перенести в інший контейнер' },
  { op: 'setAutoLayout', params: ['id|ids[]', 'direction?', 'spacing?', 'padding?', 'align?', 'justify?', 'hug?'],
    about: 'автолейаут' },
  { op: 'setEffects', params: ['id|ids[]', 'effects[]'],
    about: 'тіні та розмиття: {type,color,x,y,radius,spread,opacity}; порожній список знімає всі' },
  { op: 'order', params: ['id|ids[]', 'to'], about: 'порядок шару: front|back|forward|backward' },
  { op: 'group', params: ['ids[]', 'name?', 'parentId?'], about: 'згрупувати вузли' },
  { op: 'ungroup', params: ['id'], about: 'розгрупувати' },
  { op: 'align', params: ['ids[]', 'axis?', 'mode?'], about: 'вирівняти: axis x|y, mode min|center|max' },
  { op: 'distribute', params: ['ids[]', 'axis?', 'spacing?'], about: 'розкласти з рівним кроком' },

  { op: 'components', params: ['scope?', 'nameContains?', 'nameMatches?', 'limit?', 'offset?', 'fields?', 'format?'],
    about: 'компоненти: сторінки або всього файлу (scope:"file"); звужується як find' },
  { op: 'createInstance', params: ['componentId', 'parentId?', 'x?', 'y?'], about: 'інстанс компонента' },
  { op: 'createComponent', params: ['id?', 'name?', 'description?'], about: 'компонент, зокрема з наявного вузла' },
  { op: 'combineAsVariants', params: ['ids[]', 'name?', 'parentId?'], about: 'зібрати варіанти в набір' },
  { op: 'componentProps', params: ['id'], about: 'властивості компонента чи інстанса' },
  { op: 'setComponentProps', params: ['id|ids[]', 'props{}'], about: 'перемкнути варіант або значення властивості' },
  { op: 'detach', params: ['id|ids[]'], about: 'відірвати інстанс від майстра' },
  { op: 'resetOverrides', params: ['id|ids[]'], about: 'скинути локальні правки інстанса' },
  { op: 'swapComponent', params: ['id|ids[]', 'componentId|key'], about: 'підмінити майстра інстанса' },

  { op: 'styles', params: ['kind?', 'nameContains?', 'nameMatches?', 'limit?', 'offset?', 'fields?', 'format?'],
    about: 'локальні стилі: paint|text|effect|grid; з key для імпорту; звужується як find' },
  { op: 'createStyle', params: ['kind', 'name', 'color?', 'opacity?', 'family?', 'style?', 'size?',
                                'lineHeight?', 'letterSpacing?', 'effects?', 'layoutGrids?', 'description?'],
    about: 'новий стиль: paint|text|effect|grid' },
  { op: 'applyStyle', params: ['id|ids[]', 'styleId', 'kind?'], about: 'застосувати стиль до вузла' },

  { op: 'variables', params: ['nameContains?', 'nameMatches?', 'limit?', 'offset?', 'fields?', 'format?'],
    about: 'колекції та змінні файлу з режимами; звужується як find' },
  { op: 'createVariableCollection', params: ['name', 'modes?'], about: 'нова колекція токенів' },
  { op: 'createVariable', params: ['collectionId', 'name', 'type?', 'scopes?', 'value?', 'mode?', 'modeId?', 'description?'],
    about: 'нова змінна; scopes звужують, де вона пропонується' },
  { op: 'setVariable', params: ['id', 'value', 'mode?', 'modeId?'], about: 'значення змінної в режимі' },
  { op: 'bindVariable', params: ['id|ids[]', 'variableId', 'field?', 'index?'], about: 'прив\'язати змінну до вузла' },
  { op: 'aliasVariable', params: ['id', 'to', 'mode?', 'modeId?'], about: 'зробити змінну псевдонімом іншої (семантичний токен)' },
  { op: 'setCodeSyntax', params: ['id', 'name', 'platform?'], about: 'імʼя токена в коді: WEB|ANDROID|iOS' },
  { op: 'addMode', params: ['collectionId', 'name'], about: 'новий режим у колекції' },
  { op: 'setNodeMode', params: ['id', 'collectionId', 'modeId'], about: 'перемкнути піддерево в режим (тема)' },

  { op: 'contrast', params: ['withinId?', 'all?', 'limit?', 'format?'],
    about: 'контраст тексту до підкладки за WCAG; типово лише те, що не проходить' },
  { op: 'exportTokens', params: ['format?', 'collectionId?', 'mode?', 'name?'],
    about: 'токени в код файлом: css|scss|tailwind|dtcg; у відповідь іде шлях, не вміст' },
  { op: 'libraryVariables', params: ['collectionKey?'], about: 'колекції та змінні з підключених бібліотек' },
  { op: 'importVariable', params: ['key'], about: 'втягнути змінну з бібліотеки' },
  { op: 'importComponent', params: ['key|setKey'], about: 'втягнути компонент з бібліотеки' },

  { op: 'setReactions', params: ['id|ids[]', 'reactions[]', 'clear?'],
    about: 'прототипні зв\'язки; порожній список стирає всі, тому вимагає clear:true' },
  { op: 'getReactions', params: ['id'], about: 'прочитати прототипні зв\'язки вузла' },
  { op: 'importSvg', params: ['svg', 'parentId?', 'name?', 'x?', 'y?'], about: 'вставити SVG як вектор' },
  { op: 'flatten', params: ['id|ids[]', 'parentId?'], about: 'звести у єдиний контур' },
  { op: 'booleanOp', params: ['ids[]', 'kind', 'parentId?', 'name?'], about: 'union|subtract|intersect|exclude' },
  { op: 'outlineStroke', params: ['id'], about: 'перетворити обводку на форму' },

  { op: 'setImage', params: ['id', 'base64', 'scaleMode?'],
    about: 'картинка заливкою; через MCP можна дати path — місток прочитає файл сам' },
  { op: 'imageInfo', params: ['id'], about: 'що за картинка лежить у заливці' },

  { op: 'setPluginData', params: ['id|ids[]', 'key', 'value', 'shared?', 'namespace?'], about: 'власні метадані на вузлі' },
  { op: 'getPluginData', params: ['id', 'key', 'shared?', 'namespace?'], about: 'прочитати їх назад' },

  { op: 'release', params: ['file'], about: 'закрити цей плагін, якщо документ НЕ той (звільнити канал)' },
  { op: 'checkpoint', params: ['label?'], about: 'точка відновлення в історії версій' },
  { op: 'replaceText', params: ['dict', 'exclude?', 'dryRun?', 'fit?', 'skipLocked?', 'skipHidden?', 'allowMixed?'],
    about: 'масова заміна за словником; замкнені й сховані пропускаються' },
  { op: 'verifyText', params: ['dict', 'exclude?'], about: 'приймання: чи не лишилось вихідних рядків' },
  { op: 'replaceAndVerify', params: ['dict', 'exclude?', 'dryRun?', 'fit?', 'allowMixed?'],
    about: 'заміна і приймання одним заходом; окремо доповідає про знахідки ПОЗА обсягом' },

  { op: 'export', params: ['scale?', 'format?', 'ids?', 'match?', 'prefix?', 'exclude?', 'zip?', 'zipName?', 'listing?', 'concurrency?', 'absoluteBounds?'],
    about: 'вивантаження на диск; zip:true — один архів' },

  { op: 'exec', params: ['code'],
    about: 'довільний JS у документі: тіло async-функції, top-level await, ' +
           'значення через return. Один обіг замість сотень — цикл із рішенням ' +
           'на кожному вузлі крутиться всередині Figma. Канал звʼязку закритий, ' +
           'як у call. Перед правкою кликати checkpoint' },
  { op: 'call', params: ['path', 'on?', 'args?', 'set?', 'call?', 'full?'],
    about: 'будь-що з Plugin API за рядковим шляхом, коли операції немає в реєстрі; ' +
           'у args вузол передається як {"$node":"1:23"}' },
  { op: 'batch', params: ['ops[]', 'quiet?', 'continueOnError?', 'nested?'],
    about: 'кілька команд за один похід; за замовчуванням спиняється на першій помилці' }
];

// ============================ міст до інтерфейсу ============================

figma.showUI(__html__, { width: 460, height: 560 });

// Байти можуть лежати не лише на верхньому рівні: export чи snapshot усередині
// batch ховає їх глибше. Без рекурсивного витягу вони серіалізувались би в JSON
// побайтово — величезна зламана відповідь і жодного збереженого файлу.
// Чи містить те, що прочиталось назад, усе, що ми просили. Зайві поля, які
// дописала Figma, порушенням не вважаємо.
function containsIntent(got, want) {
  // Figma квантує числа: попросив 0.333, у документі 0.3333333333333333.
  // Без допуску операція казала «не дійшло» після цілком вдалого запису.
  if (typeof want === 'number' && typeof got === 'number') return Math.abs(got - want) < 0.01;
  if (want === null || typeof want !== 'object') return got === want;
  if (Array.isArray(want)) {
    if (!Array.isArray(got) || got.length !== want.length) return false;
    for (var i = 0; i < want.length; i++) if (!containsIntent(got[i], want[i])) return false;
    return true;
  }
  if (got === null || typeof got !== 'object') return false;
  for (var k in want) if (!containsIntent(got[k], want[k])) return false;
  return true;
}

// Всередині автолейауту Figma сама розкладає дітей і присвоєння x/y ігнорує.
// Без цієї перевірки операція повертала б «вирівняно 3», не змінивши нічого.
// Значення з фіксованого переліку: тихий дефолт на одруківці — це та сама
// впевнена неправда, що й проігнорований фільтр.
function pickEnum(value, allowed, fallback, name) {
  if (value === undefined || value === null) return fallback;
  var v = String(value).toLowerCase();
  if (allowed.indexOf(v) === -1) {
    throw new Error('Параметр ' + name + ' буває ' + allowed.join('|') + ', а не «' + value + '»');
  }
  return v;
}

function assertNotAutoLayout(nodes, opName) {
  for (var i = 0; i < nodes.length; i++) {
    var p = nodes[i].parent;
    if (p && p.layoutMode && p.layoutMode !== 'NONE') {
      throw new Error('«' + nodes[i].name + '» лежить в автолейауті «' + p.name + '», ' +
                      'де координати задає контейнер, а не ' + opName + '. ' +
                      'Керуй через itemSpacing, padding і порядок дітей (order/reparent).');
    }
  }
}

// Аргументи можуть посилатись на вузли: {"$node":"1:23"} стає живим об'єктом.
// Без цього половина Plugin API (appendChild, setBoundVariable, insertChild)
// недосяжна через рядковий інтерфейс.
// Змінна, колекція і стиль це не вузли, тож nodeById їх не знайде. Без цього
// перейменувати чи видалити токен було неможливо жодним шляхом.
async function anyById(id) {
  var s = String(id);
  if (s.indexOf('VariableID:') === 0) {
    var v = await figma.variables.getVariableByIdAsync(s);
    if (!v) throw new Error('Немає змінної ' + s);
    return v;
  }
  if (s.indexOf('VariableCollectionId:') === 0) {
    var c = await figma.variables.getVariableCollectionByIdAsync(s);
    if (!c) throw new Error('Немає колекції ' + s);
    return c;
  }
  if (/^S:/.test(s)) {
    var st = await figma.getStyleByIdAsync(s);
    if (!st) throw new Error('Немає стилю ' + s);
    return st;
  }
  return await nodeById(s);
}

async function resolveArgs(args) {
  var out = [];
  for (var i = 0; i < args.length; i++) {
    var a = args[i];
    if (a && typeof a === 'object' && a.$node) out.push(await nodeById(a.$node));
    else if (a && typeof a === 'object' && a.$style) out.push(await figma.getStyleByIdAsync(a.$style));
    else if (a && typeof a === 'object' && a.$var) out.push(await figma.variables.getVariableByIdAsync(a.$var));
    else if (a && typeof a === 'object' && a.$collection) {
      out.push(await figma.variables.getVariableCollectionByIdAsync(a.$collection));
    }
    else out.push(a);
  }
  return out;
}

// Вузол Figma не серіалізується в JSON (циклічні посилання на батька і дітей),
// тому будь-що з id і type згортаємо в опис.
function serializeValue(v, full, depth) {
  depth = depth || 0;
  if (v === null || v === undefined) return v === undefined ? null : null;
  if (typeof v === 'function') return '[метод]';
  if (v === figma.mixed) return 'mixed';
  if (Array.isArray(v)) {
    if (depth > 2) return '[' + v.length + ' елементів]';
    return v.slice(0, 200).map(function (x) { return serializeValue(x, full, depth + 1); });
  }
  if (typeof v === 'object') {
    if (v.id && v.type) return describe(v, full);
    if (v instanceof Uint8Array) return { __bytes: v.length };
    if (depth > 2) return '[об\'єкт]';
    var o = {};
    for (var k in v) {
      if (k === 'parent' || k === 'children' || k === 'masterComponent') continue;
      // Порожній catch прибирав поле з відповіді без сліду: «немає» і
      // «не змогли прочитати» виглядали однаково.
      try { o[k] = serializeValue(v[k], full, depth + 1); }
      catch (e) { o[k] = 'помилка читання: ' + (e && e.message ? e.message : e); }
    }
    return o;
  }
  return v;
}

function extractBinary(data, sink) {
  if (!data || typeof data !== 'object') return data;

  if (Array.isArray(data)) {
    for (var i = 0; i < data.length; i++) data[i] = extractBinary(data[i], sink);
    return data;
  }
  if (data.__binary) {
    for (var b = 0; b < data.__binary.length; b++) sink.push(data.__binary[b]);
    var rest = {};
    // Далі теж треба спуститись: на цьому ж рівні можуть лежати вкладені результати.
    for (var k in data) {
      if (k === '__binary') continue;
      rest[k] = (data[k] && typeof data[k] === 'object') ? extractBinary(data[k], sink) : data[k];
    }
    return rest;
  }
  for (var key in data) {
    if (data[key] && typeof data[key] === 'object') data[key] = extractBinary(data[key], sink);
  }
  return data;
}

// Команди мусять виконуватись по одній. Figma не серіалізує onmessage, тож
// ручний запуск з поля посеред масової правки давав переплетені зміни в
// документі — стан, який неможливо ні пояснити, ні відкотити.
var docLock = Promise.resolve();
function serialized(fn) {
  var run = docLock.then(fn, fn);
  docLock = run.then(function () {}, function () {});
  return run;
}

figma.ui.onmessage = function (msg) {
  // Запит стану мусить відповідати ПОКИ операція йде. Якщо пустити його
  // спільною чергою, він дочекається кінця тієї самої операції, про яку
  // питає, і завжди прийде порожнім.
  if (msg && msg.type === 'progress') {
    figma.ui.postMessage({ type: 'progress', progress: progress });
    return;
  }
  serialized(function () { return handleMessage(msg); });
};

async function handleMessage(msg) {
  try {
    if (msg.type === 'rpc') {
      var data = await rpc(msg.op);
      var sink = [];
      data = extractBinary(data, sink);
      figma.ui.postMessage({
        type: 'rpc-done', requestId: msg.requestId, ok: true,
        data: data, binary: sink.length ? sink : null
      });

    // Ключ до містка зберігається в сховищі плагіна, щоб не вводити щоразу.
    } else if (msg.type === 'checkpoints') {
      CHECKPOINTS_OFF = !msg.on;
      figma.ui.postMessage({ type: 'checkpoints', on: !CHECKPOINTS_OFF });

    } else if (msg.type === 'load-token') {
      var saved = await figma.clientStorage.getAsync('bridgeToken');
      figma.ui.postMessage({ type: 'token', token: saved || '' });

    } else if (msg.type === 'save-token') {
      await figma.clientStorage.setAsync('bridgeToken', msg.token || '');
      figma.ui.postMessage({ type: 'token', token: msg.token || '' });

    } else if (msg.type === 'close') {
      figma.closePlugin();
    }
  } catch (e) {
    var text = String(e && e.message ? e.message : e);
    if (msg && msg.type === 'rpc') {
      // Помилку теж треба повернути містку, інакше він чекатиме дві хвилини даремно.
      // Перелік того, що встигло записатись, губився на межі плагін→місток:
      // після обриву на тридцятому з сорока шарів лишався тільки рядок
      // «не вдалось на 10 з 40», без жодної підказки, що саме змінилось.
      figma.ui.postMessage({ type: 'rpc-done', requestId: msg.requestId, ok: false,
                             error: text, partial: (e && e.partial) || undefined });
    } else {
      figma.ui.postMessage({ type: 'error', message: String(e && e.stack ? e.stack : e) });
    }
  }
};
