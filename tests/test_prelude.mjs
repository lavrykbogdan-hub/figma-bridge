// Перевірка прелюдії exec (exec/prelude.js).
//
// 🔴 Межа цього набору, названа чесно. Прелюдія виконується в пісочниці Figma,
// а тут вона крутиться в node з підставним `figma`. Стенд НЕ відтворює три речі,
// і жодного твердження про них тут немає:
//   * область видимості (у node `vm` top-level функції видно, у Figma ні),
//   * тихі сеттери Figma (width у підставному вузлі просто присвоюється),
//   * клон-пастку fills (тут це звичайний масив).
// Тому поведінку, що залежить від САМОЇ Figma, перевіряють живим прогоном у
// відкритому файлі: він вимагає піднятого містка і вікна плагіна, тож у npm test не йде.
//
// Тут перевіряється те, що однакове в обох середовищах: чиста логіка звірки,
// кольори, геометрія, облік у журналі й лічильниках, сухий прогін.

import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PRELUDE = join(HERE, '..', 'exec', 'prelude.js');

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) pass++;
  else { fail++; failures.push(name + (detail ? '  → ' + detail : '')); }
}

// ── підставна Figma ─────────────────────────────────────────────────────────
const MIXED = Symbol('figma.mixed');
function node(props) {
  return Object.assign({
    id: 'n' + Math.floor(props._i || 1), name: 'вузол', type: 'RECTANGLE',
    locked: false, visible: true, opacity: 1, parent: null,
    absoluteBoundingBox: { x: 0, y: 0, width: 100, height: 50 }
  }, props);
}
const figma = {
  mixed: MIXED,
  currentPage: { name: 'Стор', findAll: () => [], findAllWithCriteria: () => [] },
  root: { name: 'Файл' },
  loadFontAsync: async (f) => { if (String(f.family).includes('Нема')) throw new Error('could not be loaded'); }
};

const sandbox = { figma, console, Promise, Map, Array, Object, JSON, Math, String, Number, Symbol };
vm.createContext(sandbox);
// Прелюдія оголошує `var A`, тож у контексті vm вона стає властивістю глобалі.
vm.runInContext(readFileSync(PRELUDE, 'utf8'), sandbox);
const BRIDGE = sandbox.BRIDGE;

// ── звірка наміру ───────────────────────────────────────────────────────────
{
  check('число з допуском на квантування', BRIDGE.containsIntent(0.3333333333333333, 0.333));
  check('число поза допуском не проходить', !BRIDGE.containsIntent(0.5, 0.9));
  check('рядок точно', BRIDGE.containsIntent('так', 'так') && !BRIDGE.containsIntent('так', 'ні'));
  check('масив по елементах', BRIDGE.containsIntent([1, 2], [1, 2]) && !BRIDGE.containsIntent([1], [1, 2]));
  // Дописані Figma поля порушенням не вважаються: перевіряємо лише намір.
  check('зайві поля не заважають',
        BRIDGE.containsIntent({ a: 1, дописане: 2 }, { a: 1 }));
  check('брак потрібного поля ловиться', !BRIDGE.containsIntent({ a: 1 }, { a: 1, b: 2 }));
}

// ── кольори ─────────────────────────────────────────────────────────────────
{
  check('rgb -> hex', BRIDGE.hex({ r: 1, g: 0, b: 0 }) === '#FF0000', BRIDGE.hex({ r: 1, g: 0, b: 0 }));
  check('Paint теж приймається', BRIDGE.hex({ type: 'SOLID', color: { r: 0, g: 0, b: 0 } }) === '#000000');
  check('однозначні складові доповнюються нулем',
        BRIDGE.hex({ r: 0, g: 0.0392, b: 0 }) === '#000A00', BRIDGE.hex({ r: 0, g: 0.0392, b: 0 }));
  const back = BRIDGE.rgb('#39FF14');
  check('hex -> rgb і назад', BRIDGE.hex(back) === '#39FF14', BRIDGE.hex(back));
  check('коротка форма #abc розгортається', BRIDGE.hex(BRIDGE.rgb('#F00')) === '#FF0000');
}

// ── геометрія ───────────────────────────────────────────────────────────────
{
  const батько = node({ absoluteBoundingBox: { x: 0, y: 0, width: 100, height: 100 } });
  const усередині = node({ absoluteBoundingBox: { x: 10, y: 10, width: 50, height: 50 }, parent: батько });
  const вилазить = node({ absoluteBoundingBox: { x: 10, y: 10, width: 200, height: 50 }, parent: батько });
  check('вузол усередині не вилазить', BRIDGE.overflows(усередині) === false);
  check('ширший за батька вилазить', BRIDGE.overflows(вилазить) === true);
  // Допуск потрібен: Figma тримає дробові координати, і рівний край дає 0.0001.
  const край = node({ absoluteBoundingBox: { x: 0, y: 0, width: 100.3, height: 100 }, parent: батько });
  check('допуск 0.5 не вважає рівний край переповненням', BRIDGE.overflows(край) === false);
  check('без absoluteBoundingBox чесно повертає null',
        BRIDGE.overflows(node({ absoluteBoundingBox: null })) === null);
}

// ── запис: звірка, замки, журнал ────────────────────────────────────────────
{
  BRIDGE.reset();
  const n = node({ id: 'n1', name: 'звичайний' });
  const r = BRIDGE.write(n, 'opacity', 0.5);
  check('звичайний запис проходить', r.ok === true && n.opacity === 0.5, JSON.stringify(r));
  check('журнал памʼятає було і стало',
        BRIDGE.report().журнал[0].було === 1 && BRIDGE.report().журнал[0].стало === 0.5,
        JSON.stringify(BRIDGE.report().журнал[0]));

  // Тихий сеттер: властивість «приймає» присвоєння, але значення не міняється.
  // Саме так поводиться Figma з x усередині автолейауту і з полями інстанса.
  const глухий = node({ id: 'n2', name: 'глухий' });
  Object.defineProperty(глухий, 'x', { get: () => 0, set: () => {}, configurable: true });
  let спіймано = null;
  try { BRIDGE.write(глухий, 'x', 137); } catch (e) { спіймано = e; }
  check('тихий сеттер ловиться звіркою', спіймано !== null,
        спіймано ? 'ок' : 'НЕ спіймано — запобіжник мертвий');
  check('помилка називає і намір, і факт',
        спіймано && /Просили 137/.test(спіймано.message) && /у вузлі 0/.test(спіймано.message),
        спіймано && спіймано.message.slice(0, 120));
  check('помилка несе перелік уже зробленого',
        спіймано && спіймано.partial && спіймано.partial.записано === 1,
        спіймано && JSON.stringify(спіймано.partial && спіймано.partial.записано));

  // Замок це рішення дизайнера, не помилка: пропускаємо і рахуємо.
  BRIDGE.reset();
  const замкнений = node({ id: 'n3', locked: true });
  const rl = BRIDGE.write(замкнений, 'opacity', 0.2);
  check('замкнений пропускається без помилки', rl.ok === false && rl.пропущено === 'locked');
  check('замкнений лічиться у звіті', BRIDGE.report().пропущено.замкнених === 1);
  check('і НЕ правиться', замкнений.opacity === 1, String(замкнений.opacity));
  check('явний skipLocked:false таки пише',
        BRIDGE.write(замкнений, 'opacity', 0.2, { skipLocked: false }).ok === true);

  const схований = node({ id: 'n4', visible: false });
  BRIDGE.write(схований, 'opacity', 0.2);
  check('схований пропускається і лічиться', BRIDGE.report().пропущено.схованих === 1);
}

// ── сухий прогін ────────────────────────────────────────────────────────────
{
  BRIDGE.reset();
  const n = node({ id: 'n5', opacity: 0.7 });
  BRIDGE.dry(true);
  BRIDGE.write(n, 'opacity', 0.1);
  BRIDGE.write(n, 'opacity', 0.2);
  BRIDGE.dry(false);
  const rep = BRIDGE.report();
  check('сухий прогін нічого не пише', n.opacity === 0.7, String(n.opacity));
  // Найважливіше: сухий запис НЕ лічиться як «записано». Інакше сухий прогін
  // звітував би успіхом про документ, якого не чіпав.
  check('сухі не потрапляють у «записано»', rep.записано === 0, String(rep.записано));
  check('а лічаться окремо як «заплановано»', rep.заплановано === 2, String(rep.заплановано));
  check('план видно в журналі', rep.журнал.length === 2 && rep.журнал[0].сухий === true);
}

// ── writeAll ────────────────────────────────────────────────────────────────
{
  BRIDGE.reset();
  const список = [node({ id: 'a' }), node({ id: 'b', locked: true }), node({ id: 'c' })];
  const out = BRIDGE.writeAll(список, 'opacity', 0.4);
  check('writeAll рахує записані й пропущені',
        out.записано === 2 && out.пропущено === 1, JSON.stringify(out));
}

// ── звіт розрізняє «чисто» і «не туди дивились» ─────────────────────────────
{
  BRIDGE.reset();
  const rep = BRIDGE.report();
  check('порожній звіт не вдає успіх', rep.записано === 0 && rep.невдач === 0);
  check('звіт називає файл і сторінку', rep.файл === 'Файл' && rep.сторінка === 'Стор',
        JSON.stringify([rep.файл, rep.сторінка]));
}

// ── шрифти: невдача одного не валить решту ──────────────────────────────────
{
  const тексти = [
    node({ id: 't1', type: 'TEXT', fontName: { family: 'Inter', style: 'Regular' } }),
    node({ id: 't2', type: 'TEXT', fontName: { family: 'НемаТакого', style: 'Bold' } }),
    node({ id: 't3', type: 'TEXT', fontName: { family: 'Inter', style: 'Regular' } })
  ];
  const r = await BRIDGE.fonts(тексти);
  check('однакові шрифти дедуплікуються', r.просили === 2, JSON.stringify(r));
  check('недоступний шрифт не валить прогін', r.завантажено === 1 && r.недоступні.length === 1,
        JSON.stringify(r));
  check('і названий поіменно', /НемаТакого Bold/.test(r.недоступні[0].font), JSON.stringify(r.недоступні));

  // Змішаний стиль: шрифти беруться з сегментів, інакше присвоєння тексту
  // розкладе старі стилі по індексах нового рядка.
  const змішаний = node({
    id: 't4', type: 'TEXT', fontName: MIXED,
    getStyledTextSegments: () => ([{ fontName: { family: 'Inter', style: 'Bold' } },
                                   { fontName: { family: 'Inter', style: 'Regular' } }])
  });
  const r2 = await BRIDGE.fonts([змішаний]);
  check('змішаний стиль дає всі свої шрифти', r2.просили === 2, JSON.stringify(r2));
}

console.log('');
console.log('прелюдія — пройдено: ' + pass + '   провалено: ' + fail);
if (fail) {
  console.log('');
  for (const f of failures) console.log('  ✗ ' + f);
  process.exit(1);
}
console.log('усе чисто');
