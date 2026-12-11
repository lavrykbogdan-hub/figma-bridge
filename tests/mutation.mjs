// Мутаційний прогін: по черзі вирізає тіло кожної операції і дивиться, чи
// набір це помітить. Операція, яка переживає видалення власного тіла, не
// перевіряється нічим — байдуже, скільки тестів її згадують.
//
// Двічі поспіль виявлялось, що покриття було уявним: спершу перевірки питали
// про наявність рядка «case 'X'», потім лічильник рахував спроби замість
// успіхів. Ця перевірка не питає нічого — вона ламає і дивиться.
//
//   node tests/mutation.mjs            # тіла операцій у code.js
//   node tests/mutation.mjs setText    # лише названі операції
//   node tests/mutation.mjs --transport            # порядкова мутація транспорту
//   node tests/mutation.mjs --transport bridge.mjs # лише один файл
//
// Режим --transport важливіший, ніж здається: тіла операцій закриті повністю,
// а місток, вікно плагіна і MCP-обгортка перевірялись переважно регулярками по
// тексту. Такі перевірки тримають рядок на місці й нічого не кажуть про те,
// що станеться, коли він зникне.

import { readFileSync, writeFileSync, mkdtempSync, cpSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const DIR = join(HERE, '..');
const only = process.argv.slice(2);

// Скільки чекати один прогін набору. Транспортні набори піднімають процеси,
// тож їм треба більше.
const RUN_TIMEOUT = 180000;

if (process.argv.includes('--transport')) {
  // argv[0] це node, argv[1] — сам скрипт: без slice у перелік файлів
  // потрапляв шлях до інтерпретатора.
  await transportSweep(process.argv.slice(2).filter(a => a !== '--transport'));
  process.exit(0);
}

const src = readFileSync(join(DIR, 'code.js'), 'utf8');

// Межі кожного case у диспетчері: від «case 'X':» до наступного case або default.
const marks = [];
const re = /\n    case '([a-zA-Z]+)':/g;
let m;
while ((m = re.exec(src)) !== null) marks.push({ op: m[1], at: m.index, head: m[0].length });
const stop = src.indexOf('\n    default:', marks.length ? marks[marks.length - 1].at : 0);

const ops = marks
  .map((mk, i) => ({
    op: mk.op,
    from: mk.at + mk.head,
    to: i + 1 < marks.length ? marks[i + 1].at : stop
  }))
  .filter(o => o.to > o.from)
  .filter(o => !only.length || only.includes(o.op));

// Кілька case підряд без тіла (спільна гілка) вирізати нема сенсу.
const targets = ops.filter(o => src.slice(o.from, o.to).trim().length > 40);

// Контрольний прогін НЕмутованої копії. Без нього вся перевірка вакуумна:
// якщо набір уже червоний, кожне «вбивство» зараховується автоматично, і
// прогін бадьоро рапортує «без покриття: 0», не перевіривши нічого.
{
  const work = mkdtempSync(join(tmpdir(), 'figma-mutation-control-'));
  try {
    cpSync(DIR, work, {
      recursive: true,
      filter: p => !p.includes('/out') && !p.includes('/.git') && !p.includes('node_modules')
    });
    try {
      execFileSync(process.execPath, [join(work, 'tests', 'test_figma_ops.mjs')],
                   { stdio: 'pipe', timeout: 120000 });
    } catch {
      console.log('контрольний прогін чистої копії впав: набір операцій червоний');
      console.log('поки він червоний, мутації нічого не доводять. Спершу `npm test`.');
      process.exit(2);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

console.log('операцій до перевірки: ' + targets.length);
const survivors = [];
let checked = 0;

for (const t of targets) {
  const work = mkdtempSync(join(tmpdir(), 'figma-mutation-'));
  try {
    cpSync(DIR, work, {
      recursive: true,
      filter: p => !p.includes('/out') && !p.includes('/.git') && !p.includes('node_modules')
    });
    // Тіло замінюємо на мінімальну відповідь: операція «є», але не робить нічого.
    const broken = src.slice(0, t.from) +
      "\n      return { id: op.id, mutated: true };\n" +
      src.slice(t.to);
    writeFileSync(join(work, 'code.js'), broken);

    let caught = false;
    try {
      execFileSync(process.execPath, [join(work, 'tests', 'test_figma_ops.mjs')],
                   { stdio: 'pipe', timeout: 120000 });
    } catch { caught = true; }

    checked++;
    if (!caught) survivors.push(t.op);
    process.stdout.write(caught ? '.' : ('\n  ✗ ' + t.op + ' переживає вирізання тіла\n'));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

console.log('');
console.log('перевірено: ' + checked + '   без покриття: ' + survivors.length);
if (survivors.length) {
  console.log('');
  console.log('операції, тіло яких можна видалити із зеленим набором:');
  for (const s of survivors) console.log('  ' + s);
  process.exit(1);
}
console.log('усе покрито');


// ---------------------------------------------------------------- транспорт

// Порядкова мутація: по черзі видаляє окремі інструкції і дивиться, чи набір
// помітить. Мутант, який вижив, це рядок, що не тримається нічим — його можна
// прибрати наступною правкою, і жоден тест не заперечить.
async function transportSweep(only) {
  const files = only.length ? only : ['bridge.mjs', 'mcp-server.mjs', 'ui.html'];
  const suites = ['tests/test_figma_bridge.mjs', 'tests/test_figma_mcp.mjs',
                  'tests/test_figma_e2e.mjs', 'tests/test_figma_plugin.mjs'];

  // Контрольний прогін: якщо чиста копія падає, всі «вбивства» будуть фальшиві.
  const control = mkdtempSync(join(tmpdir(), 'figma-control-'));
  cpSync(DIR, control, { recursive: true,
    filter: p => !p.includes('/out') && !p.includes('/.git') && !p.includes('node_modules') });
  cpSync(join(DIR, 'dicts'), join(control, 'dicts'),
         { recursive: true, force: true, errorOnExist: false });
  let controlOk = true;
  for (const suite of suites) {
    try { execFileSync(process.execPath, [join(control, suite)], { stdio: 'pipe', timeout: RUN_TIMEOUT }); }
    catch { controlOk = false; break; }
  }
  rmSync(control, { recursive: true, force: true });
  if (!controlOk) {
    console.log('контрольний прогін чистої копії впав — мутація дала б самі фальшиві вбивства');
    process.exit(2);
  }

  const survivors = [];
  let total = 0;

  for (const file of files) {
    const text = readFileSync(join(DIR, file), 'utf8');
    const lines = text.split('\n');
    // Беремо лише виконувані рядки: коментарі, порожні, дужки й самі рядкові
    // константи описів нічого не стережуть.
    const idx = lines.map((l, i) => [l.trim(), i])
      .filter(([l]) => l.length > 12 && !l.startsWith('//') && !l.startsWith('*') &&
                       !/^[)}\];,]+$/.test(l) && !/^'/.test(l) && !/^\+ '/.test(l))
      .map(([, i]) => i);

    console.log(file + ': ' + idx.length + ' рядків');
    for (const i of idx) {
      const work = mkdtempSync(join(tmpdir(), 'figma-tr-'));
      try {
        cpSync(DIR, work, { recursive: true,
          filter: p => !p.includes('/out') && !p.includes('/.git') && !p.includes('node_modules') });
        cpSync(join(DIR, 'dicts'), join(work, 'dicts'),
               { recursive: true, force: true, errorOnExist: false });
        const broken = lines.slice();
        broken[i] = '';
        writeFileSync(join(work, file), broken.join('\n'));

        // Синтаксично зламаний мутант нічого не доводить.
        try {
          if (file.endsWith('.mjs')) execFileSync(process.execPath, ['--check', join(work, file)], { stdio: 'pipe' });
          else {
            const html = readFileSync(join(work, file), 'utf8');
            new Function(html.slice(html.indexOf('<script>') + 8, html.lastIndexOf('</script>')));
          }
        } catch { rmSync(work, { recursive: true, force: true }); continue; }

        total++;
        let caught = false;
        for (const suite of suites) {
          try { execFileSync(process.execPath, [join(work, suite)], { stdio: 'pipe', timeout: RUN_TIMEOUT }); }
          catch { caught = true; break; }
        }
        if (!caught) survivors.push(file + ':' + (i + 1) + '  ' + lines[i].trim().slice(0, 90));
        process.stdout.write(caught ? '.' : 'x');
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    }
    console.log('');
  }

  console.log('');
  console.log('мутантів: ' + total + '   вижило: ' + survivors.length +
              '   (' + Math.round(survivors.length / Math.max(1, total) * 100) + '%)');
  if (survivors.length) {
    console.log('');
    console.log('рядки, які нічим не тримаються:');
    for (const s of survivors) console.log('  ' + s);
  }
}
