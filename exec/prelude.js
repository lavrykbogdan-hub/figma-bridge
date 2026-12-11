'use strict';
// ─────────────────────────────────────────────────────────────────────────────
// Прелюдія exec: те, що пісочниця Figma не дає, а реєстр операцій має.
//
// Навіщо. Перевірено живим прогоном 14.09: усередині `exec` globalThis містить
// рівно девʼять імен (atob, btoa, clearInterval, clearTimeout, console, fetch,
// figma, setInterval, setTimeout). Функцій плагіна там НЕМАЄ: ні `rpc`, ні
// `describe`, ні `verifyWrite`. Тобто код, посланий дротом, не може позичити
// жодного запобіжника реєстру і мусить принести все з собою.
//
// Без цього файлу кожен exec-скрипт пише свої помічники заново, і саме там
// живуть тихі відмови: `new AsyncFn` будує функцію в НЕСТРОГОМУ режимі
// (code.js:2982), тож одруківка в назві властивості нічого не пише і нічого
// не кидає. Перший рядок цього файлу закриває цілий той клас: `'use strict'`
// стоїть першим виразом тіла async-функції, отже діє на ВЕСЬ код, включно з
// користувацьким, який приклеюється нижче (перевірено: undeclared = 1 кидає
// ReferenceError).
//
// Три правила, які тут втілені, а не описані:
//   1. Запис звіряється перечитуванням. «Зроблено» без звірки нічого не варте:
//      Figma мовчки ігнорує присвоєння в полях, які задає автолейаут або
//      майстер-компонент.
//   2. Замок і сховане поважаються за замовчуванням і рахуються в звіті.
//      Нуль замін це не «чисто», це «не туди дивились».
//   3. Помилка посеред масової правки несе перелік ВЖЕ зробленого. Інакше
//      найімовірніша дія викликача (повтор) подвоїть неідемпотентну правку.
//
// 🔴 Імʼя `BRIDGE`, не одна літера. Прелюдія ділить область видимості зі
// скриптом користувача, а `const A = …` після `var A` у тій самій області це
// SyntaxError: коротке імʼя мовчки ламало б чужі скрипти, і видно це було б
// аж у Figma, посеред прогону.
//
// Підключення: клієнт склеює цей файл, рядок `var ARGS = {...}` і ваш скрипт
// та шле результат операцією `exec`. Реєстр про ARGS не знає, підстановка йде
// на боці клієнта, правок у плагіні нуль.
// ─────────────────────────────────────────────────────────────────────────────

var BRIDGE = (function () {

  // ── журнал і лічильники ───────────────────────────────────────────────────
  var journal = [];                       // {id, name, prop, було, стало}
  var skipped = { locked: 0, hidden: 0 };
  var failed = [];                        // {id, prop, чому}
  var DRY = false;                        // сухий прогін: рахувати, не писати

  // ── звірка наміру ─────────────────────────────────────────────────────────
  // Дзеркало containsIntent з code.js:3428. Тримаємо копію свідомо: пісочниця
  // не дає дотягнутись до оригіналу, а розходження семантики між реєстром і
  // exec було б гіршим за дублювання двадцяти рядків.
  function containsIntent(got, want) {
    // Figma квантує числа: попросив 0.333, у документі 0.3333333333333333.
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

  function short(v) {
    try { return String(JSON.stringify(v)).slice(0, 140); } catch (e) { return String(v); }
  }

  // ── пошук ─────────────────────────────────────────────────────────────────
  // findAllWithCriteria фільтрує в рушії, findAll смикає JS-колбек на КОЖЕН
  // вузол дерева. Зміряно на живій сторінці (1 234 вузли): 6 мс проти 1 мс,
  // набори тотожні (1 662 проти 1 662, нуль розбіжностей).
  function find(root, types) {
    var scope = root || figma.currentPage;
    if (!types) return scope.findAll(function () { return true; });
    return scope.findAllWithCriteria({ types: [].concat(types) });
  }
  function texts(root) { return find(root, 'TEXT'); }
  function instances(root) { return find(root, 'INSTANCE'); }

  // ── кольори ───────────────────────────────────────────────────────────────
  function hex(c) {
    if (!c) return null;
    if (c.color) c = c.color;                       // приймаємо і Paint, і RGB
    if (typeof c === 'string') return c.toUpperCase();
    function two(x) { var s = Math.round(x * 255).toString(16).toUpperCase(); return s.length < 2 ? '0' + s : s; }
    return '#' + two(c.r) + two(c.g) + two(c.b);
  }
  function rgb(h) {
    var s = String(h).replace('#', '');
    if (s.length === 3) s = s[0] + s[0] + s[1] + s[1] + s[2] + s[2];
    return { r: parseInt(s.slice(0, 2), 16) / 255,
             g: parseInt(s.slice(2, 4), 16) / 255,
             b: parseInt(s.slice(4, 6), 16) / 255 };
  }

  // ── шрифти ────────────────────────────────────────────────────────────────
  // Кожен шрифт вантажиться ОКРЕМО і невдача не валить прогін. На робочому
  // файлі частина шрифтів документа не вантажиться взагалі, і падіння на
  // «The font could not be loaded» знімало цілий прохід замість одного шару.
  async function fonts(nodes) {
    var want = new Map();
    var list = [].concat(nodes || []);
    for (var i = 0; i < list.length; i++) {
      var n = list[i];
      if (!n || n.type !== 'TEXT') continue;
      // Змішаний стиль означає кілька шрифтів у одному шарі: беремо всі,
      // інакше setText розкладе старі стилі по індексах нового рядка.
      if (n.fontName === figma.mixed) {
        var segs = n.getStyledTextSegments(['fontName']);
        for (var s = 0; s < segs.length; s++) want.set(JSON.stringify(segs[s].fontName), segs[s].fontName);
      } else if (n.fontName) {
        want.set(JSON.stringify(n.fontName), n.fontName);
      }
    }
    var missing = [];
    var all = Array.from(want.values());
    await Promise.all(all.map(function (f) {
      return figma.loadFontAsync(f).catch(function (e) {
        missing.push({ font: f.family + ' ' + f.style, чому: String(e && e.message ? e.message : e) });
      });
    }));
    return { просили: all.length, завантажено: all.length - missing.length, недоступні: missing };
  }

  // ── запис ─────────────────────────────────────────────────────────────────
  // Повертає { ok, пропущено?, було, стало }. НЕ кидає на пропуску: замок це
  // не помилка, а рішення дизайнера. Кидає лише коли запис не дійшов.
  function write(node, prop, value, opts) {
    opts = opts || {};
    if (!node) { failed.push({ id: null, prop: prop, чому: 'вузол не переданий' }); return { ok: false }; }
    if (node.locked && opts.skipLocked !== false) { skipped.locked++; return { ok: false, пропущено: 'locked' }; }
    if (node.visible === false && opts.skipHidden !== false) { skipped.hidden++; return { ok: false, пропущено: 'hidden' }; }

    var було;
    try { було = node[prop]; } catch (e) { було = undefined; }
    // Клоновані властивості (fills, strokes, effects) читаються копією:
    // мутувати її марно, треба присвоїти новий масив цілком.
    if (було && typeof було === 'object') { try { було = JSON.parse(JSON.stringify(було)); } catch (e) {} }

    if (DRY) { journal.push({ id: node.id, name: node.name, prop: prop, було: було, стало: value, сухий: true }); return { ok: true, сухий: true, було: було }; }

    try {
      node[prop] = value;
    } catch (e) {
      var errSet = new Error(prop + ': присвоєння відхилене — ' + (e && e.message ? e.message : e));
      errSet.partial = report();
      throw errSet;
    }

    var стало;
    try { стало = node[prop]; } catch (e) { стало = undefined; }
    if (стало !== figma.mixed && !containsIntent(стало, value)) {
      var err = new Error(
        prop + ': запис у «' + node.name + '» (' + node.id + ') не дійшов до документа. ' +
        'Просили ' + short(value) + ', у вузлі ' + short(стало) +
        (node.parent && node.parent.layoutMode && node.parent.layoutMode !== 'NONE'
          ? ' — можливо, значення задає автолейаут «' + node.parent.name + '»' : '') +
        (node.type === 'INSTANCE' ? ' — можливо, значення задає майстер-компонент' : ''));
      // Перелік уже зробленого їде разом з помилкою: без нього викликач
      // найімовірніше повторить команду і подвоїть неідемпотентну правку.
      err.partial = report();
      failed.push({ id: node.id, prop: prop, чому: 'не дійшло' });
      throw err;
    }
    journal.push({ id: node.id, name: node.name, prop: prop, було: було, стало: value });
    return { ok: true, було: було, стало: стало };
  }

  function writeAll(nodes, prop, value, opts) {
    var out = { записано: 0, пропущено: 0 };
    var list = [].concat(nodes || []);
    for (var i = 0; i < list.length; i++) {
      var r = write(list[i], prop, value, opts);
      if (r.ok) out.записано++; else out.пропущено++;
    }
    return out;
  }

  // ── звіт ──────────────────────────────────────────────────────────────────
  // Нуль записів при нулі оглянутих це НЕ «чисто», а «не туди дивились»,
  // і звіт мусить їх розрізняти.
  function report() {
    // Сухі записи рахуються ОКРЕМО. Інакше сухий прогін звітував би «записано N»
    // про документ, якого не чіпав, і це найгірший різновид неправди: він
    // виглядає як успіх.
    var реальні = journal.filter(function (j) { return !j.сухий; });
    var сухі = journal.length - реальні.length;
    return {
      записано: реальні.length,
      заплановано: сухі || undefined,
      пропущено: { замкнених: skipped.locked, схованих: skipped.hidden },
      невдач: failed.length,
      невдачі: failed.slice(0, 20),
      журнал: journal,
      сторінка: figma.currentPage.name,
      файл: figma.root.name
    };
  }
  function reset() { journal = []; skipped = { locked: 0, hidden: 0 }; failed = []; }

  // ── геометрія ─────────────────────────────────────────────────────────────
  function box(n) {
    // Вузол без батька (щойно створений, або сама сторінка) і вузол без
    // absoluteBoundingBox це НЕ помилка, а «не можу сказати». Падіння тут
    // валило б цілий аудит через один нетиповий шар.
    if (!n) return null;
    var b = n.absoluteBoundingBox;
    return b ? { x: b.x, y: b.y, w: b.width, h: b.height, r: b.x + b.width, b: b.y + b.height } : null;
  }
  // Чи вилазить вузол за межі предка. Рахуємо в абсолютних координатах:
  // `x` це координата від батька, і текст в INSTANCE проти плашки на фреймі
  // це числа з різних систем відліку.
  function overflows(n, parent, tol) {
    var a = box(n), p = box(parent || n.parent);
    if (!a || !p) return null;
    var t = tol === undefined ? 0.5 : tol;
    return (a.x < p.x - t) || (a.y < p.y - t) || (a.r > p.r + t) || (a.b > p.b + t);
  }

  return {
    write: write, writeAll: writeAll, report: report, reset: reset,
    find: find, texts: texts, instances: instances,
    fonts: fonts, hex: hex, rgb: rgb, box: box, overflows: overflows,
    containsIntent: containsIntent,
    dry: function (on) { DRY = on !== false; return DRY; },
    get журнал() { return journal; }
  };
})();
