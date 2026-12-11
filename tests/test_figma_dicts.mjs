// Перевірка словників локалізації. Це дані, а не ядро:
// ядро перевіряється окремо в test_figma_plugin.mjs і про ці файли не знає.

import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const DIR = process.env.FIGMA_BRIDGE_DICTS || join(HERE, '..', 'dicts');

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) pass++;
  else { fail++; failures.push(name + (detail ? '  → ' + detail : '')); }
}

const files = readdirSync(DIR).filter(f => f.endsWith('.json'));
check('словники знайдено', files.length > 0, DIR);

for (const file of files) {
  const label = file.replace('.json', '');
  let cfg;
  try { cfg = JSON.parse(readFileSync(join(DIR, file), 'utf8')); }
  catch (e) { check(label + ': читається', false, e.message); continue; }
  check(label + ': читається', true);

  check(label + ': має назву клієнта', typeof cfg.client === 'string' && cfg.client.length > 0);
  check(label + ': має мову оригіналу', typeof cfg.source === 'string');
  check(label + ': має розділ мов', cfg.languages && typeof cfg.languages === 'object');
  if (!cfg.languages) continue;

  const langs = Object.keys(cfg.languages);
  check(label + ': є хоч одна мова', langs.length > 0);

  // Усі мови мусять покривати однаковий набір ключів, інакше частина рядків
  // лишиться неперекладеною саме в одній мові — і це помітять уже в ефірі.
  const keySets = langs.map(l => Object.keys(cfg.languages[l]).sort());
  for (let i = 1; i < keySets.length; i++) {
    const missing = keySets[0].filter(k => !keySets[i].includes(k));
    const extra = keySets[i].filter(k => !keySets[0].includes(k));
    check(`${label}: ${langs[i]} покриває той самий набір, що й ${langs[0]}`,
          missing.length === 0 && extra.length === 0,
          (missing.length ? 'бракує: ' + missing.join(', ') : '') +
          (extra.length ? ' зайве: ' + extra.join(', ') : ''));
  }

  for (const lang of langs) {
    const dict = cfg.languages[lang];
    for (const [key, val] of Object.entries(dict)) {
      const target = typeof val === 'string' ? val : val && val.one;
      check(`${label}/${lang}: «${key}» має ціль`,
            typeof target === 'string' && target.length > 0);

      // Порожній переклад гірший за відсутній: він мовчки зітре текст у макеті.
      check(`${label}/${lang}: «${key}» не порожній`, String(target || '').trim().length > 0);

      if (val && val.two !== undefined) {
        check(`${label}/${lang}: «${key}» дворядковий варіант має перенос`, /\n/.test(val.two));
        check(`${label}/${lang}: «${key}» обидва варіанти з тих самих слів`,
              val.two.replace(/\s+/g, ' ').trim() === val.one.replace(/\s+/g, ' ').trim(),
              JSON.stringify(val));
      }
    }
  }

  // Лапки в промокоді мусять бути прямими: типографські видно на макеті одразу.
  for (const lang of langs) {
    for (const [key, val] of Object.entries(cfg.languages[lang])) {
      const target = typeof val === 'string' ? val : val.one;
      if (!/["“”]/.test(key)) continue;
      check(`${label}/${lang}: «${key}» без типографських лапок`, !/[“”]/.test(target), target);
    }
  }
}

// Окремо: приклад у dicts/example.json мусить лишатись робочим зразком, бо з
// нього копіюють новий словник. Угорська діакритика — те місце, де ручний ввід
// уже губив літери; промокод не перекладається в жодній мові.
const examplePath = join(DIR, 'example.json');
try {
  const ex = JSON.parse(readFileSync(examplePath, 'utf8'));
  const need = ['Rabat 20%', 'Rabat', '20%', 'UŻYJ KODU', '"WIOSNA"',
                'TWOJA OFERTA KAŻDEGO DNIA', 'ODBIERZ RABAT', 'RABAT 20% + UŻYJ KODU '];
  for (const lang of Object.keys(ex.languages)) {
    for (const k of need) check('приклад: ' + lang + ' має «' + k + '»', !!ex.languages[lang][k]);
    check('приклад/' + lang + ': промокод не перекладено',
          ex.languages[lang]['"WIOSNA"'].one === '"WIOSNA"', ex.languages[lang]['"WIOSNA"'].one);
  }
  const hu = ex.languages.HU;
  check('приклад/HU кнопка з діакритикою', hu['ODBIERZ RABAT'].one === 'KÉREM A KEDVEZMÉNYT', hu['ODBIERZ RABAT'].one);
  check('приклад/HU заклик', hu['UŻYJ KODU'].one === 'HASZNÁLD A KÓDOT', hu['UŻYJ KODU'].one);
  check('приклад: службовий макет виключено', (ex.exclude || []).includes('design'));
} catch (e) {
  check('приклад словника читається', false, e.message);
}

console.log('');
console.log('словники — пройдено: ' + pass + '   провалено: ' + fail);
if (fail) {
  console.log('');
  for (const f of failures) console.log('  ✗ ' + f);
  process.exit(1);
}
console.log('усе чисто');
