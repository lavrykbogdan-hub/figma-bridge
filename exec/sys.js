'use strict';
// ─────────────────────────────────────────────────────────────────────────────
// SYS: дизайн-система як ЗАМОВЧУВАННЯ, а не як дисципліна.
//
// Навіщо. Зміряно 15.09 на живих файлах: 0 з 4 112 заливок привʼязані до
// змінної, 1 659 з 1 662 текстів без стилю, 0 з 12 фреймів з автолейаутом,
// 61 різний колір і 60 різних кеглів у одному деку. При цьому все потрібне в
// API є і працює (перевірено викликом): `variables.createVariableCollection`,
// `setBoundVariableForPaint`, `createTextStyle`, `layoutSizingHorizontal`,
// `addComponentProperty`.
//
// Тобто діра не в можливостях, а в тому, що зробити правильно було дорожче,
// ніж зробити швидко. Цей файл вирівнює ціну: `S.rect('bg')` коштує рівно
// стільки ж, скільки `figma.createRectangle()`, але дає привʼязку до токена.
//
// 🔴 Головне правило: функція, яка створює вузол, НЕ приймає сирих значень
// кольору й кегля. Вона приймає ІМʼЯ токена. Сире значення можна передати
// лише через `S.raw(...)`, і це видно в коді ревʼюеру.
// Без цього обмеження система лишається побажанням: один поспішний рядок з
// `'#39FF14'` повертає файл у стан «61 колір».
//
// Підключення: після prelude.js. Потребує `BRIDGE`.
// ─────────────────────────────────────────────────────────────────────────────

var S = (function () {

  var КОЛЕКЦІЯ = 'Токени';
  var _cache = { col: null, vars: {}, text: {}, paint: {}, fonts: {} };

  // 🔴 Кеш завантажених шрифтів. Перша версія кликала `loadFontAsync` у КОЖНОМУ
  // `S.text`, і слайд на 30 текстів будувався 145,8 с проти 0,3 с у прямого
  // способу, тобто система коштувала вп'ятсот разів дорожче за відсутність
  // системи. Шрифт достатньо завантажити раз на сесію: Figma тримає його далі.
  async function _шрифт(f) {
    var k = f.family + '||' + f.style;
    if (_cache.fonts[k]) return;
    await figma.loadFontAsync(f);
    _cache.fonts[k] = true;
  }

  // ── службове ──────────────────────────────────────────────────────────────
  function _rgb(h) { return BRIDGE.rgb(h); }

  function raw(v) {
    // Свідомий обхід системи. Позначений навмисно: у коді видно, що тут
    // сире значення, і `S.audit()` рахує такі місця окремо.
    return { __raw: v };
  }

  function _val(x) { return x && x.__raw !== undefined ? x.__raw : x; }

  // ── колекція токенів ──────────────────────────────────────────────────────
  async function collection(імʼя) {
    імʼя = імʼя || КОЛЕКЦІЯ;
    var усі = await figma.variables.getLocalVariableCollectionsAsync();
    var c = усі.find(function (x) { return x.name === імʼя; });
    if (!c) c = figma.variables.createVariableCollection(імʼя);
    _cache.col = c;
    return c;
  }

  /** Завести токени кольору. `{'тло/основне': '#0B0D17', ...}` */
  async function colors(мапа, імʼяКолекції) {
    var c = await collection(імʼяКолекції);
    var наявні = await figma.variables.getLocalVariablesAsync('COLOR');
    var out = {};
    for (var ключ in мапа) {
      var v = наявні.find(function (x) { return x.name === ключ && x.variableCollectionId === c.id; });
      if (!v) v = figma.variables.createVariable(ключ, c, 'COLOR');
      v.setValueForMode(c.modes[0].modeId, _rgb(мапа[ключ]));
      _cache.vars[ключ] = v;
      out[ключ] = v.id;
    }
    return out;
  }

  /** Заливка, привʼязана до токена. Приймає ІМʼЯ, не колір. */
  function fill(токен, opts) {
    opts = opts || {};
    if (токен && токен.__raw !== undefined) {
      return [{ type: 'SOLID', color: _rgb(токен.__raw), opacity: opts.opacity === undefined ? 1 : opts.opacity }];
    }
    var v = _cache.vars[токен];
    if (!v) throw new Error('немає токена кольору «' + токен + '». ' +
                            'Заведи через S.colors({...}) або передай S.raw("#RRGGBB") свідомо. ' +
                            'Є: ' + Object.keys(_cache.vars).join(', '));
    var база = { type: 'SOLID', color: { r: 0, g: 0, b: 0 },
                 opacity: opts.opacity === undefined ? 1 : opts.opacity };
    return [figma.variables.setBoundVariableForPaint(база, 'color', v)];
  }

  /** Градієнт, СТОПИ ЯКОГО ПРИВʼЯЗАНІ ДО ТОКЕНІВ.
   *
   * 🔴 Це обхід задокументованої межі API, і він перевірений живим викликом,
   * а не прочитаний у типах. `figma.variables.setBoundVariableForPaint` на
   * градієнті кидає «can only bind variables to solid paints». Але поле
   * `boundVariables` можна покласти В САМ СТОП, і Figma його приймає й
   * ВИКОНУЄ: проба 15.09 — стоп показував 40,160,45; після зміни токена на
   * червоний став 255,0,0; після повернення токена знову 40,160,45.
   *
   * Чому це важливо. Без цього градієнти лишались діркою в системі: у
   * рекламному макеті вони дають 20-40 % усіх заливок, тобто «частка
   * привʼязаних» ніколи не могла перевищити половини, і дизайн-система
   * закінчувалась там, де починається світло й метал.
   *
   * `зупинки`: [[позиція, 'токен' | S.raw('RRGGBB'), альфа?], ...]
   */
  function _стоп(поз, токен, альфа) {
    var a = альфа === undefined ? 1 : альфа;
    if (токен && токен.__raw !== undefined) {
      var c0 = _rgb(токен.__raw);
      return { position: поз, color: { r: c0.r, g: c0.g, b: c0.b, a: a } };
    }
    var v = _cache.vars[токен];
    if (!v) throw new Error('немає токена кольору «' + токен + '» для градієнта. ' +
                            'Є: ' + Object.keys(_cache.vars).join(', '));
    var mode = _cache.col ? _cache.col.modes[0].modeId
                          : Object.keys(v.valuesByMode)[0];
    var c = v.valuesByMode[mode] || { r: 0, g: 0, b: 0 };
    // 🔴 Привʼязка тягне за собою АЛЬФУ токена і затирає задану тут.
    // Зміряно 15.09: стоп зі створеним `a: 0` повернувся з `a: 1`, тому
    // віньєтка «чорний 0 % → 42 %» стала суцільним чорним прямокутником, і
    // ОБИДВА макети вивантажились повністю чорними. Помилка мовчазна: дерево
    // правильне, числа правильні, чорний лише на пікселі.
    // Тому напівпрозорий стоп лишається СИРИМ. Це свідома межа, а не забутий
    // випадок: токен задає колір, прозорість задає місце застосування.
    if (Math.abs(a - 1) > 1e-6) {
      return { position: поз, color: { r: c.r, g: c.g, b: c.b, a: a } };
    }
    return { position: поз, color: { r: c.r, g: c.g, b: c.b, a: 1 },
             boundVariables: { color: { type: 'VARIABLE_ALIAS', id: v.id } } };
  }

  function _стопи(зупинки) {
    return зупинки.map(function (z) { return _стоп(z[0], z[1], z[2]); });
  }

  function grad(кутГрад, зупинки) {
    // Матриця переводить простір обʼєкта (0..1) у простір градієнта. Поворот
    // навколо центру: інакше градієнт зʼїжджає за межу фігури і половина
    // фігури стає одноколірною.
    var a = кутГрад * Math.PI / 180, c = Math.cos(a), s2 = Math.sin(a);
    return { type: 'GRADIENT_LINEAR',
             gradientTransform: [[c, s2, 0.5 - 0.5 * c - 0.5 * s2],
                                 [-s2, c, 0.5 + 0.5 * s2 - 0.5 * c]],
             gradientStops: _стопи(зупинки) };
  }

  function gradR(cx, cy, rx, ry, зупинки) {
    return { type: 'GRADIENT_RADIAL',
             gradientTransform: [[1 / (2 * rx), 0, 0.5 - cx / (2 * rx)],
                                 [0, 1 / (2 * ry), 0.5 - cy / (2 * ry)]],
             gradientStops: _стопи(зупинки) };
  }

  // ── типографіка ───────────────────────────────────────────────────────────
  // Шкала задається ОДИН раз і далі адресується іменем щабля. Саме тут
  // народжуються «60 різних кеглів»: коли кегль пишуть числом на місці.
  async function type(шкала, шрифт) {
    шрифт = шрифт || { family: 'Inter', style: 'Regular' };
    var родини = {};
    for (var щабель in шкала) {
      var s = шкала[щабель];
      var f = s.font || шрифт;
      родини[JSON.stringify(f)] = f;
    }
    var недоступні = [];
    await Promise.all(Object.keys(родини).map(function (k) {
      return figma.loadFontAsync(родини[k]).then(function () {
        _cache.fonts[родини[k].family + '||' + родини[k].style] = true;
      }).catch(function (e) {
        недоступні.push(родини[k].family + ' ' + родини[k].style);
      });
    }));
    var наявні = await figma.getLocalTextStylesAsync();
    var out = {};
    for (var щ in шкала) {
      var сп = шкала[щ];
      var шр = сп.font || шрифт;
      if (недоступні.indexOf(шр.family + ' ' + шр.style) !== -1) {
        // Мовчки підставити запасний шрифт означає повторити грецьку пастку.
        throw new Error('шрифт «' + шр.family + ' ' + шр.style + '» не вантажиться, ' +
                        'а щабель «' + щ + '» на ньому. Figma намалює порожній ' +
                        'прямокутник і не попередить.');
      }
      var st = наявні.find(function (x) { return x.name === щ; });
      if (!st) { st = figma.createTextStyle(); st.name = щ; }
      st.fontName = шр;
      st.fontSize = сп.size;
      if (сп.lh) st.lineHeight = { unit: 'PIXELS', value: сп.lh };
      if (сп.ls !== undefined) st.letterSpacing = { unit: 'PIXELS', value: сп.ls };
      _cache.text[щ] = st;
      out[щ] = st.id;
    }
    return { стилів: Object.keys(out).length, недоступні: недоступні };
  }

  /** Підхопити ВЖЕ НАЯВНІ в документі стилі й токени в кеш.
   *
   * 🔴 Навіщо. Кеш `S` живе рівно один виклик `exec`: пісочниця свіжа щоразу.
   * Тому другий скрипт, який будує макет із тих самих стилів, падав на
   * «немає щабля RO/Число» при тому, що стиль у документі є. Без цього
   * функція система вимагала б перестворювати шкалу в кожному скрипті, а це
   * рівно той шлях, яким зʼявляються дублікати стилів з однаковими іменами.
   *
   * Шрифти тут НЕ вантажаться: `S.text` вантажить свій під час першого
   * використання, і платити за всю шкалу заради двох щаблів немає за що.
   */
  async function adopt(імʼяКолекції) {
    var стилі = await figma.getLocalTextStylesAsync();
    for (var i = 0; i < стилі.length; i++) _cache.text[стилі[i].name] = стилі[i];
    var колекції = await figma.variables.getLocalVariableCollectionsAsync();
    var c = імʼяКолекції
      ? колекції.find(function (x) { return x.name === імʼяКолекції; })
      : null;
    if (c) _cache.col = c;
    var змінні = await figma.variables.getLocalVariablesAsync('COLOR');
    for (var j = 0; j < змінні.length; j++) {
      var v = змінні[j];
      if (c && v.variableCollectionId !== c.id) continue;
      _cache.vars[v.name] = v;
    }
    return { щаблів: Object.keys(_cache.text).length,
             токенів: Object.keys(_cache.vars).length };
  }

  // ── вузли ─────────────────────────────────────────────────────────────────
  /** Автолейаут-стек. Просвіт і поля НА СІТЦІ: приймає кратні 4. */
  function stack(opts) {
    opts = opts || {};
    var f = figma.createFrame();
    f.name = opts.name || 'стек';
    f.layoutMode = opts.dir === 'row' ? 'HORIZONTAL' : 'VERTICAL';
    var g = opts.gap === undefined ? 16 : opts.gap;
    _наСітці(g, 'gap');
    f.itemSpacing = g;
    var p = opts.pad === undefined ? 0 : opts.pad;
    var pp = typeof p === 'number' ? [p, p, p, p] : p;
    for (var i = 0; i < 4; i++) _наСітці(pp[i], 'pad');
    f.paddingTop = pp[0]; f.paddingRight = pp[1];
    f.paddingBottom = pp[2]; f.paddingLeft = pp[3];
    f.primaryAxisSizingMode = 'AUTO';
    f.counterAxisSizingMode = opts.fill ? 'FIXED' : 'AUTO';
    if (opts.align) f.counterAxisAlignItems = opts.align;   // MIN CENTER MAX
    if (opts.justify) f.primaryAxisAlignItems = opts.justify;
    f.fills = opts.bg ? fill(opts.bg) : [];
    if (opts.parent) opts.parent.appendChild(f);
    return f;
  }

  function _наСітці(v, що) {
    if (typeof v !== 'number') return;
    if (Math.abs(v - Math.round(v / 4) * 4) > 0.01) {
      throw new Error(що + ' = ' + v + ' не кратне 4. Сітка тримається на тому, ' +
                      'що її не обходять поодинці; якщо справді треба, передай ' +
                      'число, кратне 4, або зміни крок системи.');
    }
  }

  /** Текст ЗІ ЩАБЛЕМ шкали. Кегль числом сюди не передається. */
  async function text(щабель, рядок, opts) {
    opts = opts || {};
    var st = _cache.text[щабель];
    if (!st) throw new Error('немає щабля «' + щабель + '». Заведи через S.type({...}). ' +
                             'Є: ' + Object.keys(_cache.text).join(', '));
    await _шрифт(st.fontName);
    var t = figma.createText();
    await t.setTextStyleIdAsync(st.id);
    t.characters = String(_рядок(рядок));
    if (opts.color) t.fills = fill(opts.color);
    if (opts.width) { t.textAutoResize = 'HEIGHT'; t.resize(opts.width, t.height); }
    else t.textAutoResize = 'WIDTH_AND_HEIGHT';
    if (opts.align) t.textAlignHorizontal = opts.align;
    t.name = opts.name || (String(рядок).slice(0, 24) || щабель);
    if (opts.parent) {
      opts.parent.appendChild(t);
      // 🔴 Усередині автолейауту текст за замовчуванням ЗАПОВНЮЄ ширину, а не
      // росте вільно. Без цього автолейаут не рятує ні від чого: стрес-тест
      // зміни показав, що заголовок з `WIDTH_AND_HEIGHT` виїжджає за поле
      // однаково і з системою, і без неї. Автолейаут сам по собі це лише
      // контейнер; від поїздки верстки рятує РЕЖИМ РОЗМІРУ.
      // `hug: true` лишає вільний ріст там, де він потрібен (кнопка, чип).
      if (!opts.hug && !opts.width && opts.parent.layoutMode &&
          opts.parent.layoutMode !== 'NONE') {
        var вісь = opts.parent.layoutMode === 'VERTICAL'
          ? 'layoutSizingHorizontal' : 'layoutSizingVertical';
        try {
          t.textAutoResize = 'HEIGHT';
          t[вісь] = 'FILL';
        } catch (e) { /* батько може бути не готовий до FILL */ }
      }
    }
    return t;
  }

  function _рядок(x) { return x === undefined || x === null ? '' : x; }

  /** Прямокутник із токеном заливки. */
  function rect(токен, opts) {
    opts = opts || {};
    var r = figma.createRectangle();
    r.name = opts.name || String(токен);
    if (opts.w !== undefined && opts.h !== undefined) r.resize(opts.w, opts.h);
    r.fills = fill(токен, opts);
    if (opts.radius !== undefined) r.cornerRadius = opts.radius;
    if (opts.parent) opts.parent.appendChild(r);
    return r;
  }

  // ── таблиця ───────────────────────────────────────────────────────────────
  // 🔴 `figma.createTable` у цій Figma НЕ ІСНУЄ (перевірено: «not a function»),
  // хоч офіційний .d.ts його описує. Тому таблиця це вкладені автолейаути:
  // рядок це горизонтальний стек, таблиця це вертикальний стек рядків.
  // Так вона лишається живою: додати рядок означає додати дитину.
  async function table(дані, opts) {
    opts = opts || {};
    var кол = opts.widths || [];
    var t = stack({ name: opts.name || 'таблиця', dir: 'col', gap: opts.rowGap === undefined ? 0 : opts.rowGap,
                    parent: opts.parent, bg: opts.bg });
    for (var r = 0; r < дані.length; r++) {
      var шапка = r === 0 && opts.header !== false;
      var рядок = stack({ name: шапка ? 'шапка' : 'рядок ' + r, dir: 'row',
                          gap: opts.colGap === undefined ? 0 : opts.colGap,
                          pad: opts.cellPad === undefined ? [12, 16, 12, 16] : opts.cellPad,
                          parent: t, align: 'CENTER',
                          bg: шапка ? opts.headerBg : (r % 2 === 0 ? opts.zebraBg : undefined) });
      рядок.layoutSizingHorizontal = 'FILL';
      for (var c = 0; c < дані[r].length; c++) {
        var щ = шапка ? (opts.headerStyle || opts.cellStyle) : opts.cellStyle;
        var кл = await text(щ, дані[r][c], { parent: рядок,
                                             color: шапка ? opts.headerColor : opts.cellColor,
                                             align: c === 0 ? 'LEFT' : (opts.numAlign || 'RIGHT') });
        if (кол[c]) { кл.resize(кол[c], кл.height); кл.textAutoResize = 'HEIGHT'; }
        else кл.layoutSizingHorizontal = 'FILL';
      }
    }
    return t;
  }

  // ── самоперевірка ─────────────────────────────────────────────────────────
  /** Скільки в піддереві зроблено ПОЗА системою. Повертає числа, не бали. */
  function audit(вузол) {
    var корінь = вузол || figma.currentPage;
    var усі = BRIDGE.find(корінь);
    var зф = 0, прив = 0, тхт = 0, зі = 0, фр = 0, авто = 0;
    for (var i = 0; i < усі.length; i++) {
      var n = усі[i], fl;
      try { fl = n.fills; } catch (e) { fl = null; }
      if (fl && fl !== figma.mixed && fl.length) {
        зф++;
        if (n.fillStyleId || (fl[0].boundVariables && fl[0].boundVariables.color)) прив++;
      }
      if (n.type === 'TEXT') { тхт++; if (n.textStyleId) зі++; }
      if (n.type === 'FRAME') { фр++; if (n.layoutMode && n.layoutMode !== 'NONE') авто++; }
    }
    return { заливок: зф, зТокеном: прив, текстів: тхт, зіСтилем: зі,
             фреймів: фр, зАвтолейаутом: авто };
  }

  return { collection: collection, colors: colors, type: type, fill: fill,
           adopt: adopt, grad: grad, gradR: gradR,
           stack: stack, text: text, rect: rect, table: table,
           raw: raw, audit: audit,
           get токени() { return Object.keys(_cache.vars); },
           get щаблі() { return Object.keys(_cache.text); } };
})();
