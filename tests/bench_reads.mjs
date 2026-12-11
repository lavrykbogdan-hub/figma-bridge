// Лічильник читань властивостей: у пісочниці Figma кожне таке читання це IPC
// у рушій, тож їх кількість і є ціна операції. Міряємо dump на дереві,
// схожому на робочий макет.
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

let reads = 0, frameOfCalls = 0, pathOfCalls = 0;
const HOT = new Set(['fills', 'parent', 'name', 'children', 'type', 'visible']);

let seq = 0;
function mk(type, name, kids, parent) {
  const raw = { _t: type, _n: name, _k: kids || [], _p: parent || null,
                _id: (++seq) + ':1', _fills: [{ type: 'SOLID', color: { r: 1, g: 0, b: 0 } }] };
  raw._raw = raw;
  const node = new Proxy(raw, {
    get(t, p) {
      if (typeof p === 'string' && p[0] === '_') return t[p];   // службове, не рахуємо
      if (HOT.has(p)) reads++;
      switch (p) {
        case '_raw': return t;
        case 'id': return t._id;
        case 'name': return t._n;
        case 'type': return t._t;
        case 'parent': return t._p;
        case 'children': return t._k;
        case 'fills': return t._fills;
        case 'visible': return true;
        case 'characters': return 'текст';
        case 'fontName': return { family: 'Inter', style: 'Regular' };
        case 'fontSize': return 14;
        case 'textAutoResize': return 'NONE';
        case 'opacity': return 1;
        case 'absoluteBoundingBox': return { x: 0, y: 0, width: 10, height: 10 };
        case 'x': case 'y': return 0;
        case 'width': case 'height': return 10;
        default: return undefined;
      }
    }
  });

  raw._self = node;
  for (const k of raw._k) k._raw._p = node;
  return node;
}
// сторінка → секція → 4 макети → по 25 шарів, тобто 100 вузлів глибиною 4
function tree() {
  const page = mk('PAGE', 'Сторінка', []);
  const frames = [];
  for (let f = 0; f < 4; f++) {
    const kids = [];
    for (let i = 0; i < 25; i++) kids.push(mk('TEXT', 'шар ' + i, []));
    const fr = mk('FRAME', 'Макет ' + f, kids);
    frames.push(fr);
  }
  return { page, frames };
}

const src = readFileSync(process.argv[2], 'utf8');
const figma = { mixed: Symbol('mixed'), currentPage: { id: 'p', name: 'Сторінка' }, root: { children: [] },
                ui: { postMessage() {}, onmessage: null }, on() {}, notify() {},
                showUI() {}, closePlugin() {}, clientStorage: { getAsync: async () => null } };
const sandbox = { figma, console, __html__: '', setTimeout, clearTimeout };
vm.createContext(sandbox);
vm.runInContext(src, sandbox);

const { frames } = tree();
const describe = sandbox.describe;
for (const [label, kf] of [['countBy (knownFrame=null)', null], ['dump (knownFrame=false)', false]]) {
  reads = 0;
  for (const fr of frames) for (const kid of fr.children) describe(kid, true, kf);
  console.log('  ' + process.argv[3] + '  ' + label.padEnd(28) + ' = ' + reads + ' читань на 100 вузлів');
}
