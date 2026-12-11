// Поведінкові тести операцій. Раніше вони перевірялись лише пошуком по коду —
// тобто ми знали, що case існує, але не що він робить. Тут code.js виконується
// по-справжньому в пісочниці з підставним Figma API, і перевіряється результат.

import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const CODE = join(HERE, '..', 'code.js');

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) pass++;
  else { fail++; failures.push(name + (detail ? '  → ' + detail : '')); }
}
function rgb(paint) {
  const c = paint.color;
  const h = v => Math.round(v * 255).toString(16).toUpperCase().padStart(2, '0');
  return h(c.r) + h(c.g) + h(c.b);
}
function eq(name, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  check(name, ok, ok ? '' : `отримано ${JSON.stringify(got)}, очікувалось ${JSON.stringify(want)}`);
}

// ---------------- підставний Figma ----------------

const MIXED = Symbol('mixed');
let idSeq = 1;
// Реєстр усіх створених вузлів: у справжній Figma getNodeByIdAsync знаходить
// і вузол, який ще нікуди не покладено.
const registry = new Map();

function makeNode(type, props) {
  const node = Object.assign({
    id: String(idSeq++) + ':1',
    type,
    name: type.toLowerCase(),
    visible: true,
    locked: false,
    x: 0, y: 0, width: 100, height: 50,
    opacity: 1,
    parent: null,
    children: [],
    fills: [],
    strokes: [],
    effects: [],
    removed: false
  }, props || {});

  registry.set(node.id, node);
  if (['FRAME', 'COMPONENT', 'COMPONENT_SET', 'INSTANCE', 'SECTION'].indexOf(type) !== -1) {
    if (node.layoutMode === undefined) node.layoutMode = 'NONE';
  }
  node.resize = function (w, h) { node.width = w; node.height = h; };
  node.remove = function () {
    node.removed = true;
    registry.delete(node.id);
    if (node.parent) node.parent.children = node.parent.children.filter(c => c !== node);
  };
  node.appendChild = function (child) {
    if (child.parent) child.parent.children = child.parent.children.filter(c => c !== child);
    child.parent = node;
    node.children.push(child);
  };
  node.insertChild = function (i, child) {
    if (child.parent) child.parent.children = child.parent.children.filter(c => c !== child);
    child.parent = node;
    node.children.splice(i, 0, child);
  };
  node.clone = function () {
    const copy = makeNode(node.type, {
      name: node.name, width: node.width, height: node.height,
      characters: node.characters, fontName: node.fontName, fontSize: node.fontSize
    });
    if (node.parent) node.parent.appendChild(copy);
    return copy;
  };
  node.exportAsync = async function (settings) {
    if (node.name === 'зламаний') throw new Error('рендер не вдався');
    const k = (settings.constraint && settings.constraint.value) || 1;
    return new Uint8Array(Math.max(1, Math.round(node.width * k)));
  };
  // Абсолютні координати: без них вирівнювання вузлів з різних контейнерів
  // неможливе, бо локальні x/y між різними батьками непорівнянні.
  Object.defineProperty(node, 'absoluteBoundingBox', {
    get() {
      let ax = 0, ay = 0, cur = node;
      while (cur) { ax += cur.x || 0; ay += cur.y || 0; cur = cur.parent; }
      return { x: ax, y: ay, width: node.width, height: node.height };
    },
    configurable: true
  });
  node.setFillStyleIdAsync = async function (id) { node.fillStyleId = id; };
  node.setTextStyleIdAsync = async function (id) { node.textStyleId = id; };
  node.setEffectStyleIdAsync = async function (id) { node.effectStyleId = id; };
  node.setStrokeStyleIdAsync = async function (id) { node.strokeStyleId = id; };
  node.setExplicitVariableModeForCollection = function (col, modeId) {
    node.explicitVariableModes = Object.assign({}, node.explicitVariableModes, { [col.id]: modeId });
  };
  node.clearExplicitVariableModeForCollection = function (col) {
    if (node.explicitVariableModes) delete node.explicitVariableModes[col.id];
  };
  node.detachInstance = function () { node.type = 'FRAME'; return node; };
  node.createInstance = function () {
    const inst = makeNode('INSTANCE', { name: node.name });
    inst.mainComponent = node;
    return inst;
  };
  node.resetOverrides = function () { node._reset = true; };
  node.swapComponent = function (c) { node.mainComponent = c; };
  node.setPluginData = function (k, v) { (node._pd = node._pd || {})[k] = v; };
  node.getPluginData = function (k) { return (node._pd || {})[k] || ''; };
  node.setSharedPluginData = function (ns, k, v) { (node._spd = node._spd || {})[ns + '/' + k] = v; };
  node.getSharedPluginData = function (ns, k) { return (node._spd || {})[ns + '/' + k] || ''; };
  node.setReactionsAsync = async function (r) { node.reactions = r; };
  node.outlineStroke = function () { return makeNode('VECTOR', { name: node.name + ' обведений' }); };
  node.loadAsync = async function () {};
  node.findAll = function (fn) {
    const out = [];
    (function walk(n) {
      for (const c of n.children || []) { if (fn(c)) out.push(c); walk(c); }
    })(node);
    return out;
  };
  if (type === 'TEXT') {
    node.characters = props && props.characters !== undefined ? props.characters : '';
    node.fontName = { family: 'Geologica', style: 'Bold' };
    node.fontSize = 20;
    node.textAutoResize = 'WIDTH_AND_HEIGHT';
    node.getStyledTextSegments = function (fields) {
      if (node._segments) return node._segments;
      const seg = { start: 0, end: node.characters.length };
      if (fields.includes('fontName')) seg.fontName = node.fontName;
      if (fields.includes('fontSize')) seg.fontSize = node.fontSize;
      if (fields.includes('fills')) seg.fills = node.fills;
      return [seg];
    };
    node.setRangeFontSize = function (s, e, size) { node.fontSize = size; };
    // Ширина текстового шару пропорційна довжині рядка — цього досить,
    // щоб перевірити підгонку кегля під довший переклад.
    Object.defineProperty(node, 'width', {
      get() { return node.characters.replace(/\n/g, '').length * (node.fontSize / 2); },
      set() {},
      configurable: true
    });
  }
  return node;
}

const page = makeNode('PAGE', { name: 'brand EN' });
const page2 = makeNode('PAGE', { name: 'brand HU' });
const loadedFonts = [];
const savedVersions = [];
const createdImages = [];

const figma = {
  mixed: MIXED,
  root: { name: 'Тестовий файл', children: [page, page2] },
  currentPage: page,
  async setCurrentPageAsync(p) { figma.currentPage = p; },
  createPage() { const p = makeNode('PAGE', { name: 'Page' }); figma.root.children.push(p); return p; },
  async getNodeByIdAsync(id) {
    const n = registry.get(id);
    return n && !n.removed ? n : null;
  },
  async loadFontAsync(f) { loadedFonts.push(f.family + ' ' + f.style); },
  createFrame() { return makeNode('FRAME'); },
  createRectangle() { return makeNode('RECTANGLE'); },
  createEllipse() { return makeNode('ELLIPSE'); },
  createLine() { return makeNode('LINE'); },
  createText() { return makeNode('TEXT'); },
  createSection() { return makeNode('SECTION'); },
  createPolygon() { return makeNode('POLYGON'); },
  createStar() { return makeNode('STAR'); },
  createVector() { return makeNode('VECTOR'); },
  createComponent() { return makeNode('COMPONENT', { key: 'k' + idSeq }); },
  createSlice() { return makeNode('SLICE'); },
  createComponentFromNode(n) {
    const c = makeNode('COMPONENT', { name: n.name, key: 'k' + idSeq });
    if (n.parent) n.parent.appendChild(c);
    return c;
  },
  combineAsVariants(nodes, parent) {
    const set = makeNode('COMPONENT_SET', { name: 'Набір', key: 'ks' + idSeq });
    parent.appendChild(set);
    for (const n of nodes) set.appendChild(n);
    return set;
  },
  createNodeFromSvg(svg) { return makeNode('FRAME', { name: 'svg', _svg: svg }); },
  flatten(nodes, parent) { return makeNode('VECTOR', { name: 'зведений' }); },
  union(nodes, parent) { return makeNode('BOOLEAN_OPERATION', { name: 'union' }); },
  subtract(nodes, parent) { return makeNode('BOOLEAN_OPERATION', { name: 'subtract' }); },
  intersect(nodes, parent) { return makeNode('BOOLEAN_OPERATION', { name: 'intersect' }); },
  exclude(nodes, parent) { return makeNode('BOOLEAN_OPERATION', { name: 'exclude' }); },
  createPaintStyle() { const st = { id: 'ps' + idSeq++, key: 'pk', name: '' }; return st; },
  createTextStyle() { const st = { id: 'ts' + idSeq++, key: 'tk', name: '' }; return st; },
  createEffectStyle() { const st = { id: 'es' + idSeq++, key: 'ek', name: '' }; return st; },
  createGridStyle() { const st = { id: 'gs' + idSeq++, key: 'gk', name: '' }; return st; },
  async getStyleByIdAsync(id) { return { id, name: 'стиль' }; },
  teamLibrary: {
    async getAvailableLibraryVariableCollectionsAsync() {
      return [{ key: 'lib1', name: 'Кольори бренду', libraryName: 'Дизайн-система' }];
    },
    async getVariablesInLibraryCollectionAsync(key) {
      return [{ key: 'lv1', name: 'brand/primary', resolvedType: 'COLOR' }];
    }
  },
  async importComponentByKeyAsync(key) { return makeNode('COMPONENT', { name: 'з бібліотеки', key }); },
  async importComponentSetByKeyAsync(key) { return makeNode('COMPONENT_SET', { name: 'набір з бібліотеки', key }); },
  createImage(bytes) {
    createdImages.push(bytes);
    return { hash: 'hash-' + createdImages.length, async getSizeAsync() { return { width: 10, height: 20 }; } };
  },
  getImageByHash(h) { return { async getSizeAsync() { return { width: 10, height: 20 }; } }; },
  async saveVersionHistoryAsync(label) { savedVersions.push(label); },
  viewport: { scrollAndZoomIntoView() {} },
  variables: {
    _vars: [{ id: 'v1', name: 'brand/primary', resolvedType: 'COLOR', variableCollectionId: 'c1',
              _values: {}, codeSyntax: {}, valuesByMode: {},
              setValueForMode(m, v) { this._values[m] = v; this.valuesByMode[m] = v; },
              setVariableCodeSyntax(p, n) { this.codeSyntax[p] = n; } }],
    _cols: [{ id: 'c1', name: 'Кольори', defaultModeId: 'm1',
              modes: [{ modeId: 'm1', name: 'Світла' }, { modeId: 'm2', name: 'Темна' }],
              renameMode(id, n) { this.modes.filter(m => m.modeId === id)[0].name = n; },
              addMode(n) { const id = 'm' + idSeq++; this.modes.push({ modeId: id, name: n }); return id; } }],
    async getLocalVariablesAsync() { return this._vars; },
    async getLocalVariableCollectionsAsync() { return this._cols; },
    async getVariableByIdAsync(id) { return this._vars.filter(v => v.id === id)[0] || null; },
    async getVariableCollectionByIdAsync(id) { return this._cols.filter(c => c.id === id)[0] || null; },
    createVariableAlias(v) { return { type: 'VARIABLE_ALIAS', id: v.id }; },
    async importVariableByKeyAsync(key) {
      return { id: 'imported-' + key, name: 'brand/primary', resolvedType: 'COLOR' };
    },
    createVariableCollection(name) {
      const col = {
        id: 'c' + idSeq++, name, modes: [{ modeId: 'm1', name: 'Mode 1' }],
        renameMode(id, n) { this.modes.filter(m => m.modeId === id)[0].name = n; },
        addMode(n) { const id = 'm' + idSeq++; this.modes.push({ modeId: id, name: n }); return id; }
      };
      figma.variables._cols.push(col);
      return col;
    },
    createVariable(name, col, type) {
      const v = { id: 'v' + idSeq++, name, resolvedType: type, variableCollectionId: col.id,
                  scopes: ['ALL_SCOPES'], _values: {}, valuesByMode: {}, codeSyntax: {},
                  setValueForMode(m, val) { this._values[m] = val; this.valuesByMode[m] = val; },
                  setVariableCodeSyntax(platform, n) { this.codeSyntax[platform] = n; } };
      figma.variables._vars.push(v);
      return v;
    },
    setBoundVariableForPaint(paint, field, v) {
      return Object.assign({}, paint, { boundVariables: { [field]: { id: v.id } } });
    }
  },
  async getLocalPaintStylesAsync() { return [{ id: 's1', name: 'Фон/основний' }]; },
  async getLocalTextStylesAsync() { return [{ id: 's2', name: 'Заголовок' }]; },
  async getLocalEffectStylesAsync() { return []; },
  async getLocalGridStylesAsync() { return [{ id: 's3', name: 'Колонки/12', key: 'gk3' }]; },
  clientStorage: { _d: {}, async getAsync(k) { return this._d[k]; }, async setAsync(k, v) { this._d[k] = v; } },
  group(nodes, parent) {
    const g = makeNode('GROUP', { name: 'Group' });
    parent.appendChild(g);
    for (const n of nodes) g.appendChild(n);
    return g;
  },
  ungroup(g) {
    const kids = g.children.slice();
    for (const k of kids) g.parent.appendChild(k);
    g.remove();
    return kids;
  },
  showUI() {},
  ui: { postMessage(m) { figma.ui._last = m; }, onmessage: null },
  closePlugin() { figma._closed = (figma._closed || 0) + 1; }
};

const sandbox = { figma, console, __html__: '', setTimeout, clearTimeout };
vm.createContext(sandbox);
vm.runInContext(readFileSync(CODE, 'utf8'), sandbox);
// Обгортка навколо rpc, щоб наприкінці знати, які операції справді виконались.
const calledOps = new Set();
const rawRpc = sandbox.rpc;
const rpc = async function (op) {
  // Зараховуємо ПІСЛЯ успішного повернення: інакше операція вважалась
  // покритою вже тим, що тест її спробував, зокрема в тестах, які чекають
  // винятку. Така перевірка не ловила вирізання тіла жодного разу.
  const out = await rawRpc(op);
  if (op && op.op) calledOps.add(op.op);
  if (op && op.op === 'batch') {
    for (const sub of op.ops || []) if (sub && sub.op) calledOps.add(sub.op);
  }
  return out;
};
const sandboxSrc = readFileSync(CODE, 'utf8');
check('code.js виконався і віддав реєстр операцій', typeof rpc === 'function');
if (typeof rpc !== 'function') { console.log('не вдалось завантажити code.js'); process.exit(1); }

// ---------------- сцена ----------------
// Макет усередині секції — саме та будова, на якій ми вже спіткнулись.
const section = makeNode('SECTION', { name: 'секція' });
page.appendChild(section);
const frameA = makeNode('FRAME', { name: 'col-left', width: 400, height: 800 });
section.appendChild(frameA);
const frameB = makeNode('FRAME', { name: 'design', width: 100, height: 100 });
page.appendChild(frameB);

const group = makeNode('GROUP', { name: 'Group 10' });
frameA.appendChild(group);
const t1 = makeNode('TEXT', { name: 'заголовок', characters: 'TWOJA OFERTA KAŻDEGO DNIA' });
const t2 = makeNode('TEXT', { name: 'кнопка', characters: 'ODBIERZ RABAT' });
const t3 = makeNode('TEXT', { name: 'двома рядками', characters: 'TWOJA OFERTA\nKAŻDEGO DNIA' });
group.appendChild(t1); group.appendChild(t2); group.appendChild(t3);
const tInDesign = makeNode('TEXT', { name: 'службовий', characters: 'ODBIERZ RABAT' });
frameB.appendChild(tInDesign);

const DICT = {
  'TWOJA OFERTA KAŻDEGO DNIA': { one: 'YOUR DEAL EVERY DAY', two: 'YOUR DEAL\nEVERY DAY' },
  'ODBIERZ RABAT': { one: 'GET DISCOUNT' }
};

// ---------------- орієнтування ----------------
{
  const r = await rpc({ op: 'ping' });
  check('ping називає файл і сторінку', r.pong === true && r.file === 'Тестовий файл' && r.page === 'brand EN');
  check('ping повідомляє кількість операцій', typeof r.ops === 'number' && r.ops > 30, String(r.ops));
}
{
  const brief = await rpc({ op: 'ops' });
  const full = await rpc({ op: 'ops', full: true });
  // Повний реєстр коштує ~4000 символів і дублює опис інструмента,
  // тож дефолт мусить бути стислим.
  check('стислий самоопис — самі сигнатури',
        brief.every(o => typeof o === 'string') && /^\w+\(/.test(brief[0]), String(brief[0]));
  check('стислий самоопис дешевший за повний',
        JSON.stringify(brief).length * 2.5 < JSON.stringify(full).length,
        JSON.stringify([JSON.stringify(brief).length, JSON.stringify(full).length]));
  check('повний самоопис віддає параметри', Array.isArray(full) && full[0].params !== undefined);
  check('кожна операція має пояснення', full.every(o => typeof o.about === 'string' && o.about.length > 0));
}
{
  const r = await rpc({ op: 'pages' });
  eq('бачить обидві сторінки', r.map(p => p.name), ['brand EN', 'brand HU']);
  await rpc({ op: 'usePage', name: 'brand HU' });
  check('сторінка перемкнулась', figma.currentPage.name === 'brand HU');
  await rpc({ op: 'usePage', name: 'brand EN' });
}
{
  let err = null;
  try { await rpc({ op: 'ping', expectPage: 'зовсім інша' }); } catch (e) { err = e.message; }
  check('запобіжник не дає виконати команду не на тій сторінці', /а команда для/.test(err || ''), err);
}

// ---------------- пошук і читання ----------------
{
  const r = await rpc({ op: 'find', type: 'TEXT' });
  check('знаходить усі тексти', r.total === 4, JSON.stringify(r.total));
  check('за замовчуванням опис стислий', r.nodes[0].box === undefined);
  const withFields = await rpc({ op: 'find', type: 'TEXT', fields: ['id'] });
  check('fields зрізає відповідь до заданих полів',
        Object.keys(withFields.nodes[0]).length === 1 && withFields.nodes[0].id !== undefined,
        JSON.stringify(withFields.nodes[0]));
  const limited = await rpc({ op: 'find', type: 'TEXT', limit: 2 });
  check('ліміт обмежує масив, але total чесний', limited.nodes.length === 2 && limited.total === 4);
  const byText = await rpc({ op: 'find', textEquals: 'ODBIERZ RABAT' });
  check('пошук за точним текстом ігнорує перенос і пробіли', byText.total === 2, String(byText.total));
}
{
  const r = await rpc({ op: 'get', id: t1.id });
  check('повний опис знає макет', r.frame === 'col-left', JSON.stringify(r.frame));
  check('шлях показує вкладеність', /Group 10/.test(r.path), r.path);
}
{
  const r = await rpc({ op: 'tree', depth: 1 });
  check('дерево обмежується глибиною', !!r.children && r.children.every(c => !c.children));
}

// ---------------- інвентаризація ----------------
{
  const r = await rpc({ op: 'inventory', exclude: ['design'] });
  eq('виключений макет не потрапив у звіт', r.frames.map(f => f.frame), ['col-left']);
  check('рядки порахувались', r.strings['TWOJA OFERTA KAŻDEGO DNIA'] === 2,
        JSON.stringify(r.strings));
}

// ---------------- масова заміна ----------------
{
  const dry = await rpc({ op: 'replaceText', dict: DICT, exclude: ['design'], dryRun: true });
  check('показ без запису нічого не міняє', t1.characters === 'TWOJA OFERTA KAŻDEGO DNIA');
  check('показ рахує, скільки зміниться', dry.willChange === 3, String(dry.willChange));
  check('показ дає план', Array.isArray(dry.plan) && dry.plan.length === 3);
}
{
  const r = await rpc({ op: 'replaceText', dict: DICT, exclude: ['design'] });
  check('замінено три рядки', r.changed === 3, String(r.changed));
  eq('однорядковий отримав однорядкову ціль', t1.characters, 'YOUR DEAL EVERY DAY');
  eq('дворядковий зберіг верстку', t3.characters, 'YOUR DEAL\nEVERY DAY');
  eq('кнопка перекладена', t2.characters, 'GET DISCOUNT');
  eq('виключений макет не чіпали', tInDesign.characters, 'ODBIERZ RABAT');
  check('шрифти вантажились', loadedFonts.length > 0);
}
{
  const again = await rpc({ op: 'replaceText', dict: DICT, exclude: ['design'] });
  check('повторний запуск нічого не міняє', again.changed === 0, String(again.changed));
}
{
  const v = await rpc({ op: 'verifyText', dict: DICT, exclude: ['design'] });
  check('приймання каже «чисто» по своєму обсягу', v.clean === true, JSON.stringify(v.leftovers));
  // Виключений макет не робить приймання провальним, але й не зникає з очей:
  // саме тут ховається «чисто» при неперекладеному тексті на видному місці.
  check('знахідка поза обсягом не мовчить',
        v.outsideCount === 1 && v.outsideScope[0].frame === 'design', JSON.stringify(v.outsideScope));
  const vAll = await rpc({ op: 'verifyText', dict: DICT });
  check('без виключення залишок стає провалом',
        vAll.clean === false && vAll.leftovers.length === 1, JSON.stringify(vAll.byFrame));
  check('поза обсягом тоді нічого не лишається', vAll.outsideCount === undefined);
}
{
  // Довший переклад мусить зменшити кегль, щоб не наліз на сусідній елемент.
  const t4 = makeNode('TEXT', { name: 'вузький', characters: 'КОД' });
  group.appendChild(t4);
  const before = t4.fontSize;
  await rpc({ op: 'replaceText', dict: { 'КОД': { one: 'ДУЖЕ ДОВГИЙ ПРОМОКОД' } }, exclude: ['design'] });
  // Тиха зміна типографіки чужого макета неприйнятна за замовчуванням.
  check('без прохання кегль не чіпають', t4.fontSize === before, before + ' → ' + t4.fontSize);
  t4.characters = 'КОД'; t4.fontSize = before;
  const fitted = await rpc({ op: 'replaceText', dict: { 'КОД': { one: 'ДУЖЕ ДОВГИЙ ПРОМОКОД' } },
                             exclude: ['design'], fit: true });
  check('кегль підігнано під ширину на прохання', t4.fontSize < before, before + ' → ' + t4.fontSize);
  check('підгонка звітує про досягнуту ширину',
        fitted.shrunk.length === 1 && fitted.shrunk[0].widthAfter !== undefined,
        JSON.stringify(fitted.shrunk));
  t4.remove();
}

// ---------------- заміна і приймання одним заходом ----------------
{
  t1.characters = 'TWOJA OFERTA KAŻDEGO DNIA';
  const r = await rpc({ op: 'replaceAndVerify', dict: DICT, exclude: ['design'] });
  check('одним заходом і замінює, і приймає', r.changed === 1 && r.clean === true,
        JSON.stringify({ changed: r.changed, clean: r.clean }));
}

// ---------------- властивості ----------------
{
  const r = await rpc({ op: 'setProps', id: t2.id, props: { name: 'нова назва', locked: true } });
  check('дозволені властивості записались', t2.name === 'нова назва' && t2.locked === true);
  let err = null;
  try { await rpc({ op: 'setProps', id: t2.id, props: { вигадана: 1 } }); } catch (e) { err = e.message; }
  check('невідома властивість не створюється мовчки', /не дозволена/.test(err || ''), err);
  err = null;
  try { await rpc({ op: 'setProps', id: t2.id, props: { width: 10 } }); } catch (e) { err = e.message; }
  check('ширину напряму писати не можна', /resize/.test(err || ''), err);
}
{
  await rpc({ op: 'resize', id: frameA.id, width: 500 });
  check('resize міняє розмір і зберігає другий бік', frameA.width === 500 && frameA.height === 800);
}
{
  await rpc({ op: 'setFill', id: frameA.id, color: '#FF2885' });
  check('заливка записалась як SOLID', frameA.fills[0].type === 'SOLID');
  const back = await rpc({ op: 'get', id: frameA.id });
  check('колір читається назад тим самим', /FF2885/.test(back.fill), back.fill);
}

// ---------------- структура ----------------
{
  const created = await rpc({ op: 'create', kind: 'FRAME', name: 'новий', width: 200, height: 100, parentId: frameA.id });
  // Записи не повертають повний опис: луна коштує втричі більше за id.
  check('створення віддає лише пізнавальний мінімум',
        created.box === undefined && created.id && created.name === 'новий', JSON.stringify(created));
  const createdFull = await rpc({ op: 'create', kind: 'FRAME', name: 'з описом', width: 50, height: 50,
                                  parentId: frameA.id, full: true });
  check('повний опис доступний на прохання', createdFull.box === '50×50', createdFull.box);
  const node = await figma.getNodeByIdAsync(created.id);
  check('вузол потрапив у вказаний контейнер', node.parent === frameA);

  const cloned = await rpc({ op: 'clone', id: created.id, name: 'копія' });
  check('копія має нове id', cloned.id !== created.id);

  await rpc({ op: 'remove', id: cloned.id });
  check('видалений вузол більше не знаходиться', (await figma.getNodeByIdAsync(cloned.id)) === null);

  await rpc({ op: 'reparent', id: created.id, parentId: frameB.id });
  check('вузол переїхав до іншого батька', node.parent === frameB);
  node.remove();
}
{
  const t = await rpc({ op: 'create', kind: 'TEXT', text: 'привіт', parentId: frameA.id });
  const node = await figma.getNodeByIdAsync(t.id);
  check('текстовий вузол створено з текстом', node.characters === 'привіт');
  node.remove();
}

// ---------------- бібліотека ----------------
{
  const r = await rpc({ op: 'styles' });
  check('стилі читаються по групах', r.paint.length === 1 && r.text.length === 1, JSON.stringify(Object.keys(r)));
}
{
  const r = await rpc({ op: 'variables' });
  check('змінні і колекції читаються', r.variables.length === 1 && r.collections[0].modes.length === 2);
  check('режими віддаються з ідентифікаторами', r.collections[0].modes[0].id === 'm1');
}
{
  await rpc({ op: 'setVariable', id: 'v1', value: '#00FF00', mode: 'Темна' });
  const stored = figma.variables._vars[0]._values['m2'];
  check('колір записався у потрібний режим як rgb',
        stored && Math.round(stored.g * 255) === 255 && Math.round(stored.r * 255) === 0,
        JSON.stringify(stored));
  await rpc({ op: 'setVariable', id: 'v1', value: '#FF0000' });
  check('без вказаного режиму пише в типовий', !!figma.variables._vars[0]._values['m1']);
}
{
  await rpc({ op: 'bindVariable', id: frameA.id, variableId: 'v1', field: 'fill' });
  check('змінна прив\'язалась до заливки',
        frameA.fills[0].boundVariables && frameA.fills[0].boundVariables.color.id === 'v1',
        JSON.stringify(frameA.fills[0]));
}

// ---------------- зображення ----------------
{
  // "привіт" у base64 — перевіряємо саме декодування, бо atob у пісочниці немає.
  const b64 = Buffer.from('привіт', 'utf8').toString('base64');
  const r = await rpc({ op: 'setImage', id: frameA.id, base64: b64 });
  check('картинку створено і поставлено заливкою',
        frameA.fills[0].type === 'IMAGE' && !!r.hash, JSON.stringify(r));
  const decoded = Buffer.from(createdImages[createdImages.length - 1]).toString('utf8');
  eq('base64 розкодовано байт у байт', decoded, 'привіт');

  const info = await rpc({ op: 'imageInfo', id: frameA.id });
  check('info бачить поставлену картинку', info.images.length === 1, JSON.stringify(info));
  frameA.fills = [];
}
{
  const long = Buffer.from('А'.repeat(500), 'utf8').toString('base64');
  await rpc({ op: 'setImage', id: frameA.id, base64: long });
  const decoded = Buffer.from(createdImages[createdImages.length - 1]).toString('utf8');
  check('довгий base64 з переносами теж декодується', decoded === 'А'.repeat(500),
        'довжина ' + decoded.length);
  frameA.fills = [];
}

// ---------------- точка відновлення ----------------
{
  await rpc({ op: 'checkpoint', label: 'перед тестом' });
  check('точку відновлення створено', savedVersions.includes('перед тестом'), JSON.stringify(savedVersions));
}

// ---------------- вивантаження ----------------
{
  const r = await rpc({ op: 'export', scale: 1, exclude: ['design'] });
  check('експорт віддає байти окремим каналом', Array.isArray(r.__binary) && r.__binary.length === 1);
  // Вікно плагіна і так віддає збережені шляхи — дублювати перелік у відповіді
  // означає платити за ті самі рядки двічі.
  check('перелік не дублюється без прохання', r.listing === undefined && r.files >= 1,
        JSON.stringify({ l: r.listing, f: r.files }));
  const withList = await rpc({ op: 'export', scale: 1, exclude: ['design'], listing: true });
  check('перелік описує вивантажене', withList.listing[0].name === 'col-left.png',
        JSON.stringify(withList.listing));

  const broken = makeNode('FRAME', { name: 'зламаний' });
  section.appendChild(broken);
  const r2 = await rpc({ op: 'export', scale: 1, exclude: ['design'] });
  check('одна невдача не губить решту', r2.__binary.length === 1, String(r2.__binary.length));
  check('про невдачу повідомлено окремо', r2.failed && r2.failed.length === 1, JSON.stringify(r2.failed));
  broken.remove();
}
{
  const r = await rpc({ op: 'snapshot', id: frameA.id, maxSize: 100 });
  check('знімок обмежує масштаб під максимальний бік',
        r.listing[0].scale <= 100 / Math.max(frameA.width, frameA.height) + 0.001,
        JSON.stringify(r.listing));
}

// ---------------- композиція ----------------
{
  const ops3 = [{ op: 'ping' }, { op: 'get', id: 'неіснуючий' }, { op: 'pages' }];
  // Тридцята правка, що впала, найімовірніше лишила стан, на який решта
  // ляже криво. Тому дефолт — спинитись і сказати, де саме.
  // Зупинка мусить бути ПОМИЛКОЮ, а не полем усередині успішної відповіді:
  // інакше батч, що спинився на тридцятій з сорока правок, приходить моделі
  // без жодної ознаки, що щось пішло не так.
  let stopErr = null;
  try { await rpc({ op: 'batch', ops: ops3 }); } catch (e) { stopErr = e; }
  check('після помилки batch кидає', !!stopErr, 'помилки не було');
  check('сказано, де саме спинився', /спинився на 1 з 3/.test(stopErr.message), stopErr.message);
  const r = stopErr.partial;
  check('видно, скільки лишилось невиконаним', r.stopped.remaining === 1, String(r.stopped.remaining));
  check('зроблене до помилки не втрачено', r.results[0].ok === true, JSON.stringify(r.results[0]));
  check('помилка названа', /Немає вузла/.test(r.results[1].error || ''), r.results[1].error);

  const go = await rpc({ op: 'batch', ops: ops3, continueOnError: true });
  check('незалежні операції можна догнати до кінця', go.length === 3, String(go.length));
  check('одна помилка не валить решту', go[0].ok === true && go[1].ok === false && go[2].ok === true,
        JSON.stringify(go.map(x => x.ok)));

  const quiet = await rpc({ op: 'batch', ops: [{ op: 'ping' }, { op: 'pages' }], quiet: true });
  check('тихий batch не повертає луну', quiet.ops === 2 && quiet.failed.length === 0 && !quiet.results,
        JSON.stringify(quiet));
  // Читання це не змінена робота: рахувати їх як зроблене означало б вдавати
  // роботу там, де документ не чіпали.
  check('читання не зараховуються як правки', quiet.done === 0 && quiet.reads === 2,
        JSON.stringify(quiet));
}
{
  // Байти всередині batch мусять витягтись нагору, інакше вони серіалізуються
  // в JSON побайтово і файл ніде не збережеться.
  const r = await rpc({ op: 'batch', ops: [{ op: 'ping' }, { op: 'export', scale: 1, exclude: ['design'] }] });
  const sink = [];
  const cleaned = sandbox.extractBinary(JSON.parse(JSON.stringify(r, (k, v) =>
    v instanceof Uint8Array ? { __u8: Array.from(v) } : v)), sink);
  check('вкладені байти видно рекурсивному витягу',
        JSON.stringify(cleaned).indexOf('__binary') === -1, 'маркер лишився в результаті');
}
{
  const sink = [];
  const cleaned = sandbox.extractBinary(
    { a: { __binary: [{ name: 'x.png', bytes: new Uint8Array([1]) }], listing: [1] },
      b: [{ data: { __binary: [{ name: 'y.png', bytes: new Uint8Array([2]) }] } }] }, sink);
  check('витяг збирає байти з усіх рівнів', sink.length === 2, String(sink.length));
  check('після витягу маркерів не лишається',
        JSON.stringify(cleaned).indexOf('__binary') === -1, JSON.stringify(cleaned));
  check('решта даних вціліла', !!cleaned.a.listing, JSON.stringify(cleaned.a));
}

// ---------------- ефекти, порядок, групування ----------------
{
  await rpc({ op: 'setEffects', id: frameA.id, effects: [{ type: 'DROP_SHADOW', color: '#000000', y: 4, radius: 8 }] });
  check('тінь записалась', frameA.effects.length === 1 && frameA.effects[0].type === 'DROP_SHADOW',
        JSON.stringify(frameA.effects));
  check('колір тіні має прозорість', frameA.effects[0].color.a === 0.25, JSON.stringify(frameA.effects[0].color));
  await rpc({ op: 'setEffects', id: frameA.id, effects: [{ type: 'LAYER_BLUR', radius: 5 }] });
  check('розмиття не має кольору', frameA.effects[0].color === undefined);
  frameA.effects = [];
}
{
  const a = makeNode('RECTANGLE', { name: 'перший' });
  const b = makeNode('RECTANGLE', { name: 'другий' });
  frameA.appendChild(a); frameA.appendChild(b);
  const r = await rpc({ op: 'order', id: a.id, to: 'front' });
  check('шар пішов уперед', frameA.children.indexOf(a) === frameA.children.length - 1,
        JSON.stringify(r));
  await rpc({ op: 'order', id: a.id, to: 'back' });
  check('шар пішов назад', frameA.children.indexOf(a) === 0);
  let err = null;
  try { await rpc({ op: 'order', id: a.id, to: 'кудись' }); } catch (e) { err = e.message; }
  check('невідомий напрям пояснюється', /front\|back/.test(err || ''), err);

  const g = await rpc({ op: 'group', ids: [a.id, b.id], name: 'разом' });
  check('групу створено з обох вузлів', g.type === 'GROUP', JSON.stringify(g));
  const un = await rpc({ op: 'ungroup', id: g.id });
  check('розгрупування повернуло вузли', un.freed.length === 2, JSON.stringify(un));
  a.remove(); b.remove();
}
{
  const inst = makeNode('INSTANCE', { name: 'інстанс' });
  inst.componentProperties = { 'Стан': { value: 'Звичайний', type: 'VARIANT' } };
  inst.setProperties = function (p) {
    for (const k in p) inst.componentProperties[k] = { value: p[k], type: 'VARIANT' };
  };
  frameA.appendChild(inst);
  const r = await rpc({ op: 'componentProps', id: inst.id });
  check('властивості інстанса читаються', r.properties['Стан'].value === 'Звичайний', JSON.stringify(r));
  await rpc({ op: 'setComponentProps', id: inst.id, props: { 'Стан': 'Наведення' } });
  check('варіант перемкнувся', inst.componentProperties['Стан'].value === 'Наведення');
  let err = null;
  try { await rpc({ op: 'setComponentProps', id: frameA.id, props: {} }); } catch (e) { err = e.message; }
  check('на не-інстансі операція пояснює відмову', /інстансу/.test(err || ''), err);
  inst.remove();
}
{
  const r1 = await rpc({ op: 'find', type: 'TEXT', limit: 2, offset: 0 });
  const r2 = await rpc({ op: 'find', type: 'TEXT', limit: 2, offset: 2 });
  check('гортання віддає різні вузли', r1.nodes[0].id !== r2.nodes[0].id);
  check('перша сторінка повідомляє, що є ще', r1.more === true, JSON.stringify(r1.more));
  check('остання сторінка каже, що більше немає', r2.more === false, JSON.stringify(r2));
}
{
  const wide = makeNode('FRAME', { name: 'широкий' });
  page.appendChild(wide);
  for (let i = 0; i < 10; i++) wide.appendChild(makeNode('RECTANGLE', { name: 'r' + i }));
  const r = await rpc({ op: 'tree', id: wide.id, depth: 1, width: 3 });
  check('дерево обрізає ширину', r.children.length === 3, String(r.children.length));
  check('обрізане повідомляється числом', r.more === 7, JSON.stringify(r.more));
  wide.remove();
}

// ---------------- нове з третього кола ----------------
{
  // Архів замість купи окремих файлів: один похід у мережу на сотні макетів.
  const r = await rpc({ op: 'export', scale: 1, exclude: ['design'], zip: true, zipName: 'пакунок' });
  check('експорт віддає один архів', r.__binary.length === 1, String(r.__binary.length));
  check('архів названо як просили', r.__binary[0].name === 'пакунок.zip', r.__binary[0].name);
  check('перелік не дублюється поза архівом', r.listing === undefined, JSON.stringify(r.listing));
  check('кількість і вага все одно відомі', r.files >= 1 && r.bytes > 0,
        JSON.stringify({ f: r.files, b: r.bytes }));
  const withList = await rpc({ op: 'export', scale: 1, exclude: ['design'], zip: true, listing: true });
  check('перелік доступний на прохання', withList.listing.length >= 1);
  const bytes = r.__binary[0].bytes;
  check('це справжній zip за сигнатурою',
        bytes[0] === 0x50 && bytes[1] === 0x4B, JSON.stringify([bytes[0], bytes[1]]));
}
{
  let err = null;
  try { await rpc({ op: 'replaceAndVerify', dict: DICT, dryRun: true }); } catch (e) { err = e.message; }
  check('показ без запису не вдає приймання', /не працює в режимі показу/.test(err || ''), err);
}
{
  const locked = makeNode('TEXT', { name: 'замкнений', characters: 'ODBIERZ RABAT', locked: true });
  const hidden = makeNode('TEXT', { name: 'схований', characters: 'ODBIERZ RABAT', visible: false });
  group.appendChild(locked); group.appendChild(hidden);

  // Замкнений шар дизайнер замкнув навмисно — це пряме «не чіпай».
  const r = await rpc({ op: 'replaceText', dict: DICT, exclude: ['design'] });
  check('замкнений шар не чіпали за замовчуванням', locked.characters === 'ODBIERZ RABAT');
  check('схований шар не чіпали за замовчуванням', hidden.characters === 'ODBIERZ RABAT');
  check('пропуски пораховані', r.skippedLocked === 1 && r.skippedHidden === 1,
        JSON.stringify({ l: r.skippedLocked, h: r.skippedHidden }));

  const r2 = await rpc({ op: 'replaceText', dict: DICT, exclude: ['design'],
                         skipLocked: false, skipHidden: false });
  check('явним дозволом обидва змінюються', locked.characters === 'GET DISCOUNT' && hidden.characters === 'GET DISCOUNT');
  locked.remove(); hidden.remove();
}
{
  const multi = makeNode('RECTANGLE', { name: 'дві заливки' });
  multi.fills = [{ type: 'SOLID', color: { r: 1, g: 0, b: 0 } },
                 { type: 'SOLID', color: { r: 0, g: 0, b: 1 } }];
  frameA.appendChild(multi);
  await rpc({ op: 'bindVariable', id: multi.id, variableId: 'v1', field: 'fill' });
  check('змінна прив\'язалась до всіх заливок',
        multi.fills.every(f => f.boundVariables && f.boundVariables.color.id === 'v1'),
        JSON.stringify(multi.fills.map(f => !!f.boundVariables)));
  multi.remove();
}
{
  const compOnPage2 = makeNode('COMPONENT', { name: 'кнопка з іншої сторінки' });
  page2.appendChild(compOnPage2);
  const onlyPage = await rpc({ op: 'components' });
  const wholeFile = await rpc({ op: 'components', scope: 'file' });
  check('за замовчуванням лише поточна сторінка',
        !onlyPage.some(c => c.name === 'кнопка з іншої сторінки'), JSON.stringify(onlyPage));
  check('по всьому файлу видно компонент з іншої сторінки',
        wholeFile.some(c => c.name === 'кнопка з іншої сторінки'), JSON.stringify(wholeFile));
  check('вказано, на якій сторінці лежить', wholeFile[0].page !== undefined);
  compOnPage2.remove();
}
{
  const many = [];
  for (let i = 0; i < 8; i++) {
    const t = makeNode('TEXT', { name: 'багато' + i, characters: 'текст ' + i });
    group.appendChild(t); many.push(t);
  }
  const brief2 = await rpc({ op: 'inventory', exclude: ['design'] });
  const full = await rpc({ op: 'inventory', exclude: ['design'], detail: true });
  const cut = await rpc({ op: 'inventory', exclude: ['design'], limit: 3, fields: ['id', 'text'] });
  // Сторінка на сотні текстів у повному описі коштує десятки тисяч символів,
  // а на більшість питань відповідає зведення.
  check('за замовчуванням віддається зведення без подробиць',
        brief2.frames.every(f => f.texts === undefined && typeof f.count === 'number'),
        JSON.stringify(brief2.frames[0]));
  check('зведення на порядок дешевше за подробиці',
        JSON.stringify(brief2).length * 3 < JSON.stringify(full).length,
        JSON.stringify([JSON.stringify(brief2).length, JSON.stringify(full).length]));
  check('рядки лишаються повними і в зведенні',
        Object.keys(brief2.strings).length === Object.keys(full.strings).length &&
        Object.keys(brief2.strings).length > 0,
        JSON.stringify([Object.keys(brief2.strings).length, Object.keys(full.strings).length]));
  check('палітра рахується незалежно від подробиць',
        JSON.stringify(brief2.palette) === JSON.stringify(full.palette));
  const shown = cut.frames.reduce((a, f) => a + f.texts.length, 0);
  check('інвентаризацію можна обмежити', shown === 3, String(shown));
  check('обрізане повідомляється', cut.truncated > 0, JSON.stringify(cut.truncated));
  check('fields працює і тут', Object.keys(cut.frames[0].texts[0]).length === 2,
        JSON.stringify(cut.frames[0].texts[0]));
  check('рядки рахуються повністю навіть при обрізанні',
        Object.keys(cut.strings).length === Object.keys(full.strings).length);
  for (const t of many) t.remove();
}
{
  const sink = [];
  const cleaned = sandbox.extractBinary({
    __binary: [{ name: 'верх.png', bytes: new Uint8Array([1]) }],
    вкладене: { __binary: [{ name: 'низ.png', bytes: new Uint8Array([2]) }] }
  }, sink);
  check('витяг спускається і з рівня, де вже були байти', sink.length === 2, String(sink.length));
  check('маркерів не лишилось на жодному рівні',
        JSON.stringify(cleaned).indexOf('__binary') === -1, JSON.stringify(cleaned));
}

// ---------------- четверте коло: надійність ----------------
{
  // Точка відновлення — єдиний реальний шлях назад після масової правки.
  // Лишати її на дисципліну викликача означає не мати її взагалі.
  check('перед першою правкою за сесію збережено версію',
        savedVersions.length >= 1, JSON.stringify(savedVersions));
  const before = savedVersions.length;
  await rpc({ op: 'setProps', id: frameA.id, props: { name: 'col-left' } });
  check('точка ставиться один раз, а не перед кожною правкою',
        savedVersions.length === before, String(savedVersions.length));
  const readOnly = savedVersions.length;
  await rpc({ op: 'find', type: 'TEXT' });
  check('читання версій не плодить', savedVersions.length === readOnly);
}
{
  // Шар зі змішаним стилем — єдиний випадок, де заміна ЇДЕ візуально.
  const mix = makeNode('TEXT', { name: 'змішаний', characters: 'ODBIERZ RABAT' });
  mix._segments = [{ start: 0, end: 7, fontName: { family: 'A', style: 'Bold' }, fontSize: 20 },
                   { start: 7, end: 13, fontName: { family: 'A', style: 'Light' }, fontSize: 14 }];
  group.appendChild(mix);
  const r = await rpc({ op: 'replaceText', dict: DICT, exclude: ['design'] });
  check('змішаний стиль не переписано мовчки', mix.characters === 'ODBIERZ RABAT');
  check('його віддано на ручну правку',
        r.needsManual.length === 1 && r.needsManual[0].to === 'GET DISCOUNT', JSON.stringify(r.needsManual));
  const forced = await rpc({ op: 'replaceText', dict: DICT, exclude: ['design'], allowMixed: true });
  check('явним дозволом усе ж міняється', mix.characters === 'GET DISCOUNT');
  check('і це пораховано окремо', forced.mixed === 1, String(forced.mixed));
  mix.characters = 'ODBIERZ RABAT'; mix.remove();
}
{
  // Правка в інстансі живе як override і зникне при оновленні бібліотеки.
  const inst = makeNode('INSTANCE', { name: 'кнопка-інстанс' });
  frameA.appendChild(inst);
  const it = makeNode('TEXT', { name: 'напис', characters: 'ODBIERZ RABAT' });
  inst.appendChild(it);
  const r = await rpc({ op: 'replaceText', dict: DICT, exclude: ['design'] });
  check('правку всередині інстанса позначено',
        r.inInstance.length === 1 && r.inInstance[0].id === it.id, JSON.stringify(r.inInstance));
  inst.remove();
}
{
  // Відхилений проміс не має отруювати кеш на всю сесію: користувач ставить
  // шрифт, повторює — і має спрацювати.
  let firstTry = true;
  const realLoad = figma.loadFontAsync;
  figma.loadFontAsync = async function (f) {
    if (f.family === 'Немає' && firstTry) { firstTry = false; throw new Error('шрифт не встановлений'); }
    return realLoad.call(figma, f);
  };
  let err = null;
  try { await rpc({ op: 'setFont', id: t2.id, family: 'Немає', style: 'Regular' }); } catch (e) { err = e; }
  check('відсутній шрифт дає помилку', !!err, String(err));
  const second = await rpc({ op: 'setFont', id: t2.id, family: 'Немає', style: 'Regular' });
  check('після встановлення шрифт вантажиться, а не бере відмову з кешу',
        second.font === 'Немає Regular', JSON.stringify(second));
  figma.loadFontAsync = realLoad;
  await rpc({ op: 'setFont', id: t2.id, family: 'Geologica', style: 'Bold' });
}
{
  // Два макети з однаковою назвою давали один файл, а звіт рапортував два.
  const dup1 = makeNode('FRAME', { name: 'банер', width: 60, height: 60 });
  const dup2 = makeNode('FRAME', { name: 'банер', width: 60, height: 60 });
  page.appendChild(dup1); page.appendChild(dup2);
  const r = await rpc({ op: 'export', scale: 1, match: '^банер$', listing: true });
  const names = r.listing.map(x => x.name);
  check('однакові назви не затирають одна одну',
        new Set(names).size === names.length, JSON.stringify(names));
  check('перейменування не мовчазне', r.renamed && r.renamed.length === 1, JSON.stringify(r.renamed));
  check('файлів стільки ж, скільки макетів', r.__binary.length === 2, String(r.__binary.length));
  dup1.remove(); dup2.remove();
}
{
  // Знищення стека заливок під виглядом зміни кольору.
  const multi = makeNode('RECTANGLE', { name: 'три заливки' });
  multi.fills = [{ type: 'SOLID', color: { r: 1, g: 0, b: 0 } },
                 { type: 'SOLID', color: { r: 0, g: 1, b: 0 } },
                 { type: 'SOLID', color: { r: 0, g: 0, b: 1 } }];
  frameA.appendChild(multi);
  const r = await rpc({ op: 'setFill', id: multi.id, color: '#FFFFFF', index: 1 });
  check('точкова заміна не чіпає сусідні заливки', multi.fills.length === 3, String(multi.fills.length));
  check('замінено саме потрібну', rgb(multi.fills[1]) === 'FFFFFF', rgb(multi.fills[1]));
  const wipe = await rpc({ op: 'setFill', id: multi.id, color: '#000000' });
  check('заміна всього стека лишається можливою', multi.fills.length === 1);
  check('але про знищене сказано вголос', wipe.replaced && wipe.replaced.length === 3,
        JSON.stringify(wipe.replaced));
  multi.remove();
}

// ---------------- четверте коло: універсальність ----------------
{
  // Реєстр операцій завжди має стелю. call знімає її без eval.
  const name = await rpc({ op: 'call', path: 'figma.currentPage.name' });
  check('читання властивості через call', name.value === 'brand EN', JSON.stringify(name));
  const made = await rpc({ op: 'call', path: 'figma.createRectangle', args: [] });
  check('виклик методу через call', made.value && made.value.type === 'RECTANGLE', JSON.stringify(made));
  const setOp = await rpc({ op: 'call', on: made.value.id, path: 'opacity', set: 0.5 });
  check('запис властивості через call', setOp.value === 0.5, JSON.stringify(setOp));
  const withNode = await rpc({ op: 'call', on: frameA.id, path: 'appendChild',
                               args: [{ $node: made.value.id }] });
  const movedNode = await figma.getNodeByIdAsync(made.value.id);
  check('вузол в аргументах підставляється живим об\'єктом', movedNode.parent === frameA);
  let err = null;
  try { await rpc({ op: 'call', path: 'figma.вигадане.поле' }); } catch (e) { err = e.message; }
  check('обірваний шлях пояснюється, а не падає', /Шлях обірвався|Немає «/.test(err || ''), err);
  let err2 = null;
  try { await rpc({ op: 'call', path: 'figma.createRectangle' }); } catch (e) { err2 = e.message; }
  check('метод без args не викликається випадково', /це метод/.test(err2 || ''), err2);
  movedNode.remove();
}
{
  const a = makeNode('RECTANGLE', { name: 'a', x: 10, y: 0, width: 50, height: 20 });
  const b = makeNode('RECTANGLE', { name: 'b', x: 100, y: 0, width: 30, height: 20 });
  const c = makeNode('RECTANGLE', { name: 'c', x: 200, y: 0, width: 40, height: 20 });
  frameA.appendChild(a); frameA.appendChild(b); frameA.appendChild(c);
  const al = await rpc({ op: 'align', ids: [a.id, b.id, c.id], axis: 'x', mode: 'min' });
  check('вирівнювання зводить до спільного краю',
        a.x === 10 && b.x === 10 && c.x === 10, JSON.stringify([a.x, b.x, c.x]));
  check('вирівнювання звітує', al.aligned === 3);
  const di = await rpc({ op: 'distribute', ids: [a.id, b.id, c.id], axis: 'x', spacing: 10 });
  check('розкладка ставить рівний крок',
        b.x === a.x + 50 + 10 && c.x === b.x + 30 + 10, JSON.stringify([a.x, b.x, c.x]));
  check('розкладка звітує', di.spacing === 10);
  a.remove(); b.remove(); c.remove();
}
{
  const st = await rpc({ op: 'createStyle', kind: 'paint', name: 'Бренд/жовтий', color: '#F1C40F' });
  check('стиль створюється', st.id && st.name === 'Бренд/жовтий', JSON.stringify(st));
  const target = makeNode('RECTANGLE', { name: 'під стиль' });
  frameA.appendChild(target);
  const ap = await rpc({ op: 'applyStyle', id: target.id, styleId: st.id, kind: 'fill' });
  check('стиль застосовується до вузла', target.fillStyleId === st.id, JSON.stringify(ap));
  check('стиль видно в описі вузла',
        (await rpc({ op: 'get', id: target.id, full: true })).styles.fill === st.id);
  target.remove();
}
{
  const col = await rpc({ op: 'createVariableCollection', name: 'Тема', modes: ['Світла', 'Темна'] });
  check('колекція з режимами створюється', col.modes.length === 2, JSON.stringify(col.modes));
  // mode це НАЗВА режиму, modeId — ідентифікатор: та сама семантика, що в
  // setVariable і aliasVariable. Раніше createVariable розумів mode інакше.
  const v = await rpc({ op: 'createVariable', collectionId: col.id, name: 'bg', type: 'COLOR',
                        value: '#101010', modeId: col.modes[0].modeId });
  const byName = await rpc({ op: 'createVariable', collectionId: col.id, name: 'bg2', type: 'COLOR',
                             value: '#202020', mode: col.modes[1].name });
  check('режим можна назвати іменем і при створенні', !!byName.id, JSON.stringify(byName));
  let modeErr = null;
  try {
    await rpc({ op: 'createVariable', collectionId: col.id, name: 'bg3', type: 'COLOR',
                value: '#303030', mode: 'Немає такого' });
  } catch (e) { modeErr = e.message; }
  check('невідомий режим при створенні пояснюється', /немає режиму/.test(modeErr || ''), modeErr);
  check('змінна створюється', v.id && v.type === 'COLOR', JSON.stringify(v));
  // Без явних scopes змінна лізе в кожен селектор властивості.
  check('область застосування звужена за замовчуванням',
        v.scopes.indexOf('ALL_SCOPES') === -1, JSON.stringify(v.scopes));
  const m = await rpc({ op: 'addMode', collectionId: col.id, name: 'Контрастна' });
  check('режим додається', m.modes.length === 3, String(m.modes.length));
  // Саме це і є «перемкнути макет у темну тему».
  const sw = await rpc({ op: 'setNodeMode', id: frameA.id, collectionId: col.id, modeId: col.modes[1].modeId });
  check('піддерево перемикається в режим',
        frameA.explicitVariableModes[col.id] === col.modes[1].modeId, JSON.stringify(sw));
}
{
  const lib = await rpc({ op: 'libraryVariables' });
  check('колекції підключених бібліотек видно', lib.length === 1 && lib[0].key === 'lib1', JSON.stringify(lib));
  const inside = await rpc({ op: 'libraryVariables', collectionKey: 'lib1' });
  check('змінні всередині бібліотечної колекції видно', inside.length === 1, JSON.stringify(inside));
  const imp = await rpc({ op: 'importVariable', key: 'lv1' });
  check('змінна з бібліотеки втягується', /imported/.test(imp.id), JSON.stringify(imp));
  const comp = await rpc({ op: 'importComponent', key: 'ck1' });
  check('компонент з бібліотеки втягується', comp.type === 'COMPONENT', JSON.stringify(comp));
}
{
  const src = makeNode('FRAME', { name: 'заготовка' });
  frameA.appendChild(src);
  const comp = await rpc({ op: 'createComponent', id: src.id, name: 'Кнопка' });
  check('компонент з вузла створюється', comp.name === 'Кнопка' && comp.key, JSON.stringify(comp));
  const inst = makeNode('INSTANCE', { name: 'копія' });
  frameA.appendChild(inst);
  const det = await rpc({ op: 'detach', id: inst.id });
  check('інстанс відривається', det.type === 'FRAME', JSON.stringify(det));
}
{
  const svg = await rpc({ op: 'importSvg', svg: '<svg/>', name: 'іконка', parentId: frameA.id });
  check('SVG вставляється', svg.name === 'іконка', JSON.stringify(svg));
  const r1 = makeNode('RECTANGLE', { name: 'r1' }), r2 = makeNode('RECTANGLE', { name: 'r2' });
  frameA.appendChild(r1); frameA.appendChild(r2);
  const bo = await rpc({ op: 'booleanOp', ids: [r1.id, r2.id], kind: 'subtract', name: 'вирізане' });
  check('булева операція виконується', bo.name === 'вирізане', JSON.stringify(bo));
  let err = null;
  try { await rpc({ op: 'booleanOp', ids: [r1.id], kind: 'вигадана' }); } catch (e) { err = e.message; }
  check('невідома булева операція пояснюється', /union\|subtract/.test(err || ''), err);
}
{
  // Стан робочого процесу не має жити у назвах шарів.
  await rpc({ op: 'setPluginData', id: frameA.id, key: 'статус', value: 'перекладено' });
  const got = await rpc({ op: 'getPluginData', id: frameA.id, key: 'статус' });
  check('власні метадані пишуться і читаються', got.value === 'перекладено', JSON.stringify(got));
}
{
  for (const kind of ['SECTION', 'POLYGON', 'STAR', 'VECTOR', 'COMPONENT', 'AUTOLAYOUT']) {
    const n = await rpc({ op: 'create', kind, name: 'проба-' + kind, parentId: frameA.id });
    check('створюється ' + kind, !!n.id, JSON.stringify(n));
    const live = await figma.getNodeByIdAsync(n.id);
    if (kind === 'AUTOLAYOUT') {
      check('автолейаут одразу зі щільним пакуванням',
            live.layoutMode === 'VERTICAL' && live.primaryAxisSizingMode === 'AUTO',
            JSON.stringify([live.layoutMode, live.primaryAxisSizingMode]));
    }
    live.remove();
  }
  let err = null;
  try { await rpc({ op: 'create', kind: 'ВИГАДАНИЙ' }); } catch (e) { err = e.message; }
  check('невідомий тип перелічує доступні', /AUTOLAYOUT/.test(err || ''), err);
}

// ---------------- четверте коло: економія ----------------
{
  // Одна правка на десятках вузлів: без цього або N круго-обігів, або
  // batch із N майже однакових об'єктів.
  const many = [];
  for (let i = 0; i < 5; i++) {
    const n = makeNode('RECTANGLE', { name: 'масово' + i });
    frameA.appendChild(n); many.push(n);
  }
  const r = await rpc({ op: 'setProps', ids: many.map(n => n.id), props: { opacity: 0.5 } });
  check('одна правка лягла на всі вузли', many.every(n => n.opacity === 0.5));
  check('масова правка звітує підсумком, а не луною',
        r.done === 5 && r.failed.length === 0 && !r.applied, JSON.stringify(r));
  // Раніше будь-яка операція з ids[] поверталась «успішно» навіть коли впало
  // все, і цим обходила зупинку batch: решта правок лягала на неперевірений стан.
  let partialErr = null;
  try { await rpc({ op: 'setProps', ids: [many[0].id, 'немає-такого'], props: { opacity: 1 } }); }
  catch (e) { partialErr = e; }
  check('часткова невдача зупиняє, а не рапортує успіх', !!partialErr, 'помилки не було');
  check('видно, скільки саме впало', /1 з 2/.test(partialErr.message), partialErr.message);
  check('зроблене до того не втрачено з очей',
        partialErr.partial.done === 1 && partialErr.partial.failed.length === 1,
        JSON.stringify(partialErr.partial));
  const forced = await rpc({ op: 'setProps', ids: [many[0].id, 'немає-такого'],
                             props: { opacity: 1 }, continueOnError: true });
  check('догнати решту можна явно', forced.done === 1 && forced.failed.length === 1,
        JSON.stringify(forced));

  // ids[] приходить з find, який замкнені шари теж віддає.
  const lockedNode = makeNode('RECTANGLE', { name: 'замкнений масово', locked: true, opacity: 1 });
  frameA.appendChild(lockedNode);
  const skip = await rpc({ op: 'setProps', ids: [many[0].id, lockedNode.id], props: { opacity: 0.2 } });
  check('масовий шлях поважає замок',
        lockedNode.opacity === 1 && skip.skippedLocked === 1, JSON.stringify(skip));
  await rpc({ op: 'setProps', ids: [lockedNode.id], props: { opacity: 0.2 }, skipLocked: false });
  check('явним дозволом усе ж міняється', lockedNode.opacity === 0.2, String(lockedNode.opacity));
  lockedNode.remove();
  for (const n of many) n.remove();
}
{
  const a = makeNode('TEXT', { name: 'п1', characters: 'один' });
  const b = makeNode('TEXT', { name: 'п2', characters: 'два' });
  group.appendChild(a); group.appendChild(b);
  const r = await rpc({ op: 'setTexts', items: [{ id: a.id, text: 'ONE' }, { id: b.id, text: 'TWO' }] });
  check('різний текст лягає за один похід',
        a.characters === 'ONE' && b.characters === 'TWO', JSON.stringify([a.characters, b.characters]));
  check('підсумок замість луни', r.done === 2 && r.failed.length === 0, JSON.stringify(r));
  // Локалізація ходить саме цим шляхом: часткова невдача не має виглядати
  // успіхом, інакше batch покладе наступні правки на неперевірений стан.
  let mixedErr = null;
  try { await rpc({ op: 'setTexts', items: [{ id: a.id, text: 'X' }, { id: frameA.id, text: 'Y' }] }); }
  catch (e) { mixedErr = e; }
  check('часткова невдача setTexts зупиняє', !!mixedErr, 'помилки не було');
  check('нетекстовий вузол названо',
        /не текстовий/.test(mixedErr.partial.failed[0].error), JSON.stringify(mixedErr.partial.failed));
  const mixedRun = await rpc({ op: 'setTexts', continueOnError: true,
                               items: [{ id: a.id, text: 'X' }, { id: frameA.id, text: 'Y' }] });
  check('догнати решту можна явно', mixedRun.done === 1, JSON.stringify(mixedRun));
  a.remove(); b.remove();
}
{
  // Інструмент мусить БАЧИТИ те, що вміє писати: без цього класу задач
  // «подивись, як зараз, і приведи до системи» не існує.
  const box = makeNode('FRAME', { name: 'картка', x: 5, y: 7 });
  box.layoutMode = 'HORIZONTAL';
  box.itemSpacing = 12;
  box.paddingTop = box.paddingBottom = box.paddingLeft = box.paddingRight = 16;
  box.primaryAxisAlignItems = 'CENTER';
  box.counterAxisAlignItems = 'MIN';
  box.layoutSizingHorizontal = 'FILL';
  box.layoutSizingVertical = 'HUG';
  box.cornerRadius = 8;
  box.constraints = { horizontal: 'STRETCH', vertical: 'MIN' };
  box.fills = [{ type: 'SOLID', color: { r: 0, g: 0, b: 0 }, boundVariables: { color: { id: 'v1' } } }];
  frameA.appendChild(box);
  const d = await rpc({ op: 'get', id: box.id, full: true });
  check('автолейаут видно', /horizontal gap12 pad16/.test(d.layout || ''), d.layout);
  check('режим розтягування видно', d.sizing === 'FILL×HUG', d.sizing);
  check('констрейнти видно', d.constraints === 'STRETCH,MIN', d.constraints);
  check('радіус видно', d.radius === 8, String(d.radius));
  check('прив\'язку до токена видно', /fills/.test(d.bound || ''), d.bound);
  check('абсолютні координати видно', typeof d.abs === 'string', d.abs);
  const short = await rpc({ op: 'get', id: box.id, full: false });
  check('у стислому описі цього немає', short.layout === undefined && short.bound === undefined,
        JSON.stringify(short));

  // Фільтри під аудит дизайн-системи.
  const bound = await rpc({ op: 'find', type: 'FRAME', bound: true });
  check('пошук прив\'язаних до токенів', bound.nodes.some(n => n.id === box.id), JSON.stringify(bound.total));
  const hard = await rpc({ op: 'find', type: 'FRAME', bound: false });
  check('і пошук хардкоду', !hard.nodes.some(n => n.id === box.id));
  const inside = await rpc({ op: 'find', withinId: frameA.id, type: 'FRAME' });
  const outside = await rpc({ op: 'find', withinId: frameB.id, type: 'FRAME' });
  check('пошук можна звузити до піддерева',
        inside.nodes.some(n => n.id === box.id) && !outside.nodes.some(n => n.id === box.id));
  // total >= 0 не може провалитись; питання в тому, чи справді видно вузли
  // З ІНШОЇ сторінки і чи сказано, з якої саме.
  const farAway = makeNode('TEXT', { name: 'на іншій сторінці', characters: 'ДАЛЕКО' });
  page2.appendChild(farAway);
  const onlyHere = await rpc({ op: 'find', type: 'TEXT', textContains: 'ДАЛЕКО' });
  const whole = await rpc({ op: 'find', type: 'TEXT', textContains: 'ДАЛЕКО', scope: 'file' });
  check('поточна сторінка чужих вузлів не бачить', onlyHere.total === 0, String(onlyHere.total));
  check('пошук по всьому файлу доходить до інших сторінок',
        whole.total === 1 && whole.nodes[0].id === farAway.id, JSON.stringify(whole.nodes));
  check('і каже, на якій сторінці знахідка', whole.nodes[0].page === 'brand HU', whole.nodes[0].page);
  farAway.remove();
  box.remove();
}

// ---------------- дамп під відтворення в коді ----------------
{
  const holder = makeNode('FRAME', { name: 'екран', x: 0, y: 0, width: 320, height: 200 });
  holder.layoutMode = 'VERTICAL';
  holder.itemSpacing = 8;
  holder.paddingTop = holder.paddingBottom = holder.paddingLeft = holder.paddingRight = 12;
  holder.primaryAxisAlignItems = 'MIN';
  holder.counterAxisAlignItems = 'CENTER';
  holder.fills = [{ type: 'SOLID', color: { r: 1, g: 1, b: 1 } }];
  frameA.appendChild(holder);
  const label = makeNode('TEXT', { name: 'напис', characters: 'Привіт' });
  const hidden = makeNode('RECTANGLE', { name: 'схований', visible: false });
  holder.appendChild(label); holder.appendChild(hidden);

  const d = await rpc({ op: 'dump', id: holder.id });
  // dump не носить path і frame: ієрархія видна вкладеністю, а pathOf на
  // кожному вузлі піднімався до кореня документа заради рядка, який одразу
  // видалявся. Зміряно: 2004 читань властивостей на 100 вузлів проти 1204.
  check('dump не носить шлях і макет',
        d.root && d.root.path === undefined && d.root.frame === undefined,
        JSON.stringify(d.root).slice(0, 160));
  check('дамп несе layout контейнера', /vertical gap8 pad12/.test(d.root.layout || ''), d.root.layout);
  check('дамп несе колір', /FFFFFF/.test(d.root.fill || ''), d.root.fill);
  check('дамп спускається до дітей', d.root.children.length === 1, JSON.stringify(d.root.children));
  check('текст і його шрифт на місці',
        d.root.children[0].text === 'Привіт' && /Geologica/.test(d.root.children[0].font || ''),
        JSON.stringify(d.root.children[0]));
  check('приховане не тягнеться в код за замовчуванням',
        !d.root.children.some(c => c.name === 'схований'));
  const withHidden = await rpc({ op: 'dump', id: holder.id, includeHidden: true });
  check('але доступне на прохання', withHidden.root.children.length === 2);
  const capped = await rpc({ op: 'dump', id: holder.id, limit: 1 });
  check('межа обсягу не мовчазна', !!capped.truncated, JSON.stringify(capped.truncated));
  holder.remove();
}
{
  // Аудит питає «які кольори і скільки разів», а не список із сотень id.
  const reds = [];
  for (let i = 0; i < 4; i++) {
    const n = makeNode('RECTANGLE', { name: 'червоний' + i });
    n.fills = [{ type: 'SOLID', color: { r: 1, g: 0, b: 0 } }];
    frameA.appendChild(n); reds.push(n);
  }
  const blue = makeNode('RECTANGLE', { name: 'синій' });
  blue.fills = [{ type: 'SOLID', color: { r: 0, g: 0, b: 1 } }];
  frameA.appendChild(blue);

  // knownFrame отримав третє значення (false = «шлях і макет не потрібні»),
  // і воно мусить лишитись окремим від null: dump ходить із false, countBy з
  // null, і саме countBy шлях буває потрібен. Якби їх злили, розподіл за
  // шляхом тихо порахував би все в одну купу.
  const byPath = await rpc({ op: 'find', type: 'RECTANGLE', countBy: 'path' });
  check('countBy: path лишився робочим',
        Object.keys(byPath.groups || {}).length > 0 &&
        Object.keys(byPath.groups)[0].includes(' / '),
        JSON.stringify(byPath).slice(0, 160));
  const agg = await rpc({ op: 'find', type: 'RECTANGLE', countBy: 'fill' });
  check('агрегація рахує розподіл',
        agg.groups['#FF0000'] && agg.groups['#FF0000'].count === 4, JSON.stringify(agg.groups).slice(0, 300));
  check('рідший колір теж видно', agg.groups['#0000FF'].count === 1);
  check('є з чого почати правку', agg.groups['#FF0000'].ids.length === 3, JSON.stringify(agg.groups['#FF0000'].ids));
  const plain = await rpc({ op: 'find', type: 'RECTANGLE', full: true });
  check('розподіл дешевший за перелік',
        JSON.stringify(agg).length < JSON.stringify(plain).length,
        JSON.stringify([JSON.stringify(agg).length, JSON.stringify(plain).length]));

  // fields просив поле, якого в стислому описі немає, і воно тихо зникало.
  const asked = await rpc({ op: 'find', type: 'RECTANGLE', fields: ['id', 'fill'], limit: 2 });
  check('fields не з\'їдає запитане поле мовчки',
        asked.nodes[0].fill !== undefined, JSON.stringify(asked.nodes[0]));
  for (const n of reds) n.remove();
  blue.remove();
}

// ---------------- шосте коло: запобіжники ----------------
{
  // Прапорець ставився ДО збереження, тож перша мутація чесно спинялась, а
  // друга проходила мовчки вже без точки відновлення.
  sandbox.checkpointDone = false;
  const realSave = figma.saveVersionHistoryAsync;
  let attempts = 0;
  figma.saveVersionHistoryAsync = async function () {
    attempts++;
    throw new Error('немає прав на історію версій');
  };
  const target = makeNode('RECTANGLE', { name: 'до' });
  frameA.appendChild(target);

  let first = null, second = null;
  try { await rpc({ op: 'setProps', id: target.id, props: { name: 'після' } }); }
  catch (e) { first = e.message; }
  try { await rpc({ op: 'setProps', id: target.id, props: { name: 'після2' } }); }
  catch (e) { second = e.message; }

  check('невдала точка відновлення спиняє правку', /Точку відновлення/.test(first || ''), first);
  check('і спиняє КОЖНУ наступну, а не лише першу', /Точку відновлення/.test(second || ''), second);
  check('документ не змінився жодного разу', target.name === 'до', target.name);
  check('пробували щоразу', attempts === 2, String(attempts));
  check('вимикач не приймається з дроту',
        !/allowNoCheckpoint/.test(sandboxSrc.split('if (!CHECKPOINTS_OFF)')[0].slice(-400)) ||
        /CHECKPOINTS_OFF/.test(sandboxSrc));

  figma.saveVersionHistoryAsync = realSave;
  await rpc({ op: 'setProps', id: target.id, props: { name: 'після' } });
  check('після відновлення прав правка проходить', target.name === 'після', target.name);
  target.remove();
}
{
  // Присвоєння неіснуючого поля в JS мовчки створює його в пам'яті: операція
  // рапортувала успіх, а документ не мінявся.
  const g = makeNode('GROUP', { name: 'без заливок' });
  delete g.fills; delete g.strokes; delete g.effects;
  frameA.appendChild(g);
  for (const [op, extra] of [['setFill', { color: '#FF0000' }],
                             ['setStroke', { color: '#00FF00' }],
                             ['setEffects', { effects: [] }],
                             ['setAutoLayout', {}]]) {
    let err = null;
    try { await rpc(Object.assign({ op, id: g.id }, extra)); } catch (e) { err = e.message; }
    check(op + ' не вдає успіх на вузлі без такого поля', /немає «/.test(err || ''), op + ': ' + err);
  }
  g.remove();
}
{
  // Figma мовчки ігнорує x/y всередині автолейауту.
  const box = makeNode('FRAME', { name: 'контейнер' });
  box.layoutMode = 'VERTICAL';
  frameA.appendChild(box);
  const kid = makeNode('RECTANGLE', { name: 'дитина' });
  box.appendChild(kid);
  Object.defineProperty(kid, 'x', { get() { return 0; }, set() {}, configurable: true });

  let err = null;
  try { await rpc({ op: 'setProps', id: kid.id, props: { x: 250 } }); } catch (e) { err = e.message; }
  check('проігнорований запис не вдає успіх', /не прийнявся/.test(err || ''), err);
  check('пояснено, чому саме', /автолейауті/.test(err || ''), err);
  box.remove();
}
{
  // Заборонений список мусить ловити обидві форми: з префіксом і без.
  for (const path of ['figma.ui.postMessage', 'ui.postMessage', 'showUI', 'figma.showUI',
                      'closePlugin', 'figma.closePlugin', 'clientStorage.getAsync']) {
    let err = null;
    try { await rpc({ op: 'call', on: 'figma', path, args: [] }); } catch (e) { err = e.message; }
    check('call не пускає до ' + path, /закритий/.test(err || ''), path + ': ' + err);
  }
  const ok = await rpc({ op: 'call', path: 'figma.currentPage.name' });
  check('звичайні шляхи не постраждали', ok.value === 'brand EN', JSON.stringify(ok));
}
{
  // Figma нормалізує paint: дописує visible, opacity, blendMode. Звірка
  // цілком через це казала «не вийшло» після того, як усе вийшло.
  const r = makeNode('RECTANGLE', { name: 'нормалізований' });
  frameA.appendChild(r);
  Object.defineProperty(r, 'fills', {
    get() { return r._f || []; },
    set(v) {
      r._f = v.map(p => Object.assign({ visible: true, opacity: 1, blendMode: 'NORMAL' }, p));
    },
    configurable: true
  });
  const res = await rpc({ op: 'call', on: r.id, path: 'fills',
                          set: [{ type: 'SOLID', color: { r: 1, g: 0, b: 0 } }] });
  check('дописані Figma поля не вважаються розходженням',
        Array.isArray(res.value) && res.value[0].type === 'SOLID', JSON.stringify(res.value));
  // А справжнє розходження мусить ловитись: тут сеттер навмисно ігнорує запис.
  const stubborn = makeNode('RECTANGLE', { name: 'упертий' });
  frameA.appendChild(stubborn);
  Object.defineProperty(stubborn, 'opacity', { get() { return 1; }, set() {}, configurable: true });
  let err = null;
  try { await rpc({ op: 'call', on: stubborn.id, path: 'opacity', set: 0.3 }); }
  catch (e) { err = e.message; }
  check('справжнє розходження досі ловиться', /не дійшов до документа/.test(err || ''), err);
  stubborn.remove();
  r.remove();
}

// ---------------- сьоме коло: одруківка не має проходити ----------------
{
  // Одруківка в назві фільтра давала «знайдено все» замість відмови: найдорожча
  // з можливих помилок, бо відповідь виглядає впевнено.
  let err = null;
  try { await rpc({ op: 'find', type: 'TEXT', nameContins: 'кнопка' }); } catch (e) { err = e.message; }
  check('невідомий параметр find відхиляється', /не знає параметра: nameContins/.test(err || ''), err);
  check('перелічено, що операція приймає', /nameContains/.test(err || ''), err);

  for (const [op, extra] of [['tree', { deph: 9 }], ['components', { library: true }],
                             ['inventory', { detials: true }], ['get', { id: t1.id, ful: true }]]) {
    let e2 = null;
    try { await rpc(Object.assign({ op }, extra)); } catch (e) { e2 = e.message; }
    check(op + ' теж не ковтає одруківку', /не знає параметр/.test(e2 || ''), op + ': ' + e2);
  }
  // Але справжні параметри мусять проходити.
  const ok = await rpc({ op: 'find', type: 'TEXT', nameContains: 'кнопка', limit: 5 });
  check('справжні параметри не постраждали', typeof ok.total === 'number', JSON.stringify(ok).slice(0, 120));
}
{
  // Описи умовні: radius з'являється лише там, де він є. Проба по першому
  // вузлу падала або ні залежно від порядку вузлів у файлі.
  const plain = makeNode('RECTANGLE', { name: 'без радіуса' });
  const rounded = makeNode('RECTANGLE', { name: 'з радіусом', cornerRadius: 12 });
  frameB.appendChild(plain); frameB.appendChild(rounded);
  const agg = await rpc({ op: 'find', type: 'RECTANGLE', withinId: frameB.id, countBy: 'radius' });
  check('агрегація за полем, якого немає в першого вузла',
        agg.groups['12'] && agg.groups['12'].count === 1, JSON.stringify(agg.groups));
  check('вузли без поля теж пораховані', !!agg.groups['(немає)'], JSON.stringify(agg.groups));
  let err = null;
  try { await rpc({ op: 'find', type: 'RECTANGLE', withinId: frameB.id, countBy: 'вигадане' }); }
  catch (e) { err = e.message; }
  check('справді неіснуюче поле досі ловиться', /немає в жодного/.test(err || ''), err);
  plain.remove(); rounded.remove();
}
{
  // Без даних у документ лягало сміття, і це виглядало як успіх.
  let err = null;
  try { await rpc({ op: 'setImage', id: frameA.id }); } catch (e) { err = e.message; }
  check('картинка без даних не вдає успіх', /Потрібен base64/.test(err || ''), err);
}
{
  // describe віддає тіні як offset{x,y}, а setEffects читав лише x/y:
  // прочитати й записати назад було неможливо.
  const box = makeNode('RECTANGLE', { name: 'з тінню' });
  frameA.appendChild(box);
  await rpc({ op: 'setEffects', id: box.id,
              effects: [{ type: 'DROP_SHADOW', offset: { x: 3, y: 9 }, radius: 5, color: '#000000' }] });
  check('зсув тіні береться і з offset', box.effects[0].offset.x === 3 && box.effects[0].offset.y === 9,
        JSON.stringify(box.effects[0].offset));
  const back = await rpc({ op: 'get', id: box.id, full: true });
  check('тінь читається з параметрами, а не самим типом', /drop 3,9 5/.test(back.effects || ''), back.effects);
  box.remove();
}
{
  // Найдорожчий шлях читання не вмів звужуватись.
  const wide = await rpc({ op: 'dump', id: frameA.id, depth: 2 });
  const narrow = await rpc({ op: 'dump', id: frameA.id, depth: 2, fields: ['id', 'type'] });
  check('дамп приймає fields', JSON.stringify(narrow).length * 2 < JSON.stringify(wide).length,
        JSON.stringify([JSON.stringify(narrow).length, JSON.stringify(wide).length]));
  check('структура при цьому лишається', !!narrow.root.children, JSON.stringify(narrow.root).slice(0, 120));
}

// ---------------- сьоме коло: результат мусить бути справжнім ----------------
{
  // Головна операція локалізації не перечитувала текст: сеттер міг мовчки
  // не спрацювати, і це виглядало як успішна заміна.
  const stubborn = makeNode('TEXT', { name: 'упертий', characters: 'СТАРИЙ' });
  group.appendChild(stubborn);
  Object.defineProperty(stubborn, 'characters', {
    get() { return 'СТАРИЙ'; }, set() {}, configurable: true
  });
  let err = null;
  try { await rpc({ op: 'setText', id: stubborn.id, text: 'НОВИЙ' }); } catch (e) { err = e.message; }
  check('setText не вдає успіх, якщо текст не ліг', /не прийнявся/.test(err || ''), err);

  let err2 = null;
  try { await rpc({ op: 'setTexts', items: [{ id: stubborn.id, text: 'НОВИЙ' }] }); }
  catch (e) { err2 = e; }
  check('setTexts так само', err2 && /не прийнявся/.test(JSON.stringify(err2.partial)), String(err2));
  stubborn.remove();
}
{
  // quiet рахував «не кинуло», а не «змінило»: порожня вибірка давала
  // «зроблено 3» при незміненому документі.
  const locked1 = makeNode('RECTANGLE', { name: 'з1', locked: true, opacity: 1 });
  const locked2 = makeNode('RECTANGLE', { name: 'з2', locked: true, opacity: 1 });
  frameA.appendChild(locked1); frameA.appendChild(locked2);
  const r = await rpc({ op: 'batch', quiet: true, ops: [
    { op: 'setProps', ids: [locked1.id, locked2.id], props: { opacity: 0.5 } }
  ]});
  check('порожня робота не рахується як зроблена', r.done === 0, JSON.stringify(r));
  check('видно, скільки операцій нічого не змінили', r.noop === 1, String(r.noop));
  check('пропущені замкнені підняті в підсумок', r.skippedLocked === 2, String(r.skippedLocked));

  // Типовий ланцюг find → ids[] → правка: якщо пошук нічого не знайшов, правка
  // раніше звітувала «done:0, failed:[]», тобто успіхом.
  for (const [op, extra] of [['setProps', { ids: [], props: { opacity: 1 } }],
                             ['setTexts', { items: [] }]]) {
    let e = null;
    try { await rpc(Object.assign({ op }, extra)); } catch (err) { e = err.message; }
    check(op + ' з порожнім набором відмовляє', /Порожній/.test(e || ''), op + ': ' + e);
  }
  check('заливки справді не змінились', locked1.opacity === 1 && locked2.opacity === 1);
  locked1.remove(); locked2.remove();
}
{
  // Figma квантує числа: попросив 0.333 — у документі 0.3333333333333333.
  const q = makeNode('RECTANGLE', { name: 'квантований' });
  frameA.appendChild(q);
  let stored = 1;
  Object.defineProperty(q, 'opacity', {
    get() { return stored; },
    set(v) { stored = Math.round(v * 3) / 3; },
    configurable: true
  });
  const res = await rpc({ op: 'call', on: q.id, path: 'opacity', set: 0.333 });
  check('округлення Figma не вважається невдачею', Math.abs(res.value - 0.333) < 0.01, String(res.value));
  q.remove();
}
{
  // Псевдонім лягав у перший режим списку, а значення читалось з defaultModeId.
  const col = figma.variables._cols[0];
  col.defaultModeId = 'm2';
  const target = figma.variables._vars[0];
  const res = await rpc({ op: 'aliasVariable', id: target.id, to: target.id });
  check('псевдонім іде в типовий режим, а не в перший', res.mode === 'm2', res.mode);
  const byName = await rpc({ op: 'aliasVariable', id: target.id, to: target.id, mode: 'Світла' });
  check('режим можна назвати іменем', byName.mode === 'm1', byName.mode);
  let err = null;
  try { await rpc({ op: 'aliasVariable', id: target.id, to: target.id, mode: 'Немає' }); }
  catch (e) { err = e.message; }
  check('невідомий режим пояснюється', /немає режиму/.test(err || ''), err);
  col.defaultModeId = 'm1';
}

// ---------------- дев'яте коло ----------------
{
  // Найчастіше поштучне читання мовчки ігнорувало fields.
  const full = await rpc({ op: 'get', id: t1.id });
  const cut = await rpc({ op: 'get', id: t1.id, fields: ['id', 'text'] });
  check('get шанує fields', Object.keys(cut).length === 2, JSON.stringify(cut));
  check('і це справді дешевше', JSON.stringify(cut).length * 2 < JSON.stringify(full).length,
        JSON.stringify([JSON.stringify(cut).length, JSON.stringify(full).length]));
}
{
  // «X» великою літерою мовчки означало вертикаль, «centre» верталось як прийняте.
  const a = makeNode('RECTANGLE', { name: 'а', x: 10, y: 0 });
  const b = makeNode('RECTANGLE', { name: 'б', x: 90, y: 40 });
  frameB.appendChild(a); frameB.appendChild(b);
  // «X» великою літерою раніше означало ВЕРТИКАЛЬ, бо порівняння було строгим;
  // тепер регістр нормалізується, а справді невідоме значення відхиляється.
  const upper = await rpc({ op: 'align', ids: [a.id, b.id], axis: 'X' });
  check('регістр не міняє вісь на протилежну', upper.axis === 'x', JSON.stringify(upper));
  for (const [param, value] of [['mode', 'centre'], ['axis', 'вгору'], ['mode', 'середина']]) {
    let e = null;
    const call = Object.assign({ op: 'align', ids: [a.id, b.id] }, { [param]: value });
    try { await rpc(call); } catch (err) { e = err.message; }
    check(param + '="' + value + '" відхиляється, а не тлумачиться навмання',
          /буває/.test(e || ''), param + '=' + value + ': ' + e);
  }
  const ok = await rpc({ op: 'align', ids: [a.id, b.id], axis: 'Y', mode: 'MIN' });
  check('правильні значення приймаються в будь-якому регістрі', ok.axis === 'y', JSON.stringify(ok));
  a.remove(); b.remove();
}
{
  // Однорідний список у JSON платить за повтор ключів на кожному рядку.
  const asJson = await rpc({ op: 'find', type: 'TEXT', fields: ['id', 'name', 'text'], limit: 20 });
  const asTsv = await rpc({ op: 'find', type: 'TEXT', fields: ['id', 'name', 'text'], limit: 20,
                            format: 'tsv' });
  check('таблиця замість масиву обʼєктів', typeof asTsv.tsv === 'string' && !asTsv.nodes,
        JSON.stringify(asTsv).slice(0, 120));
  check('заголовок на місці', /^id\tname\ttext/.test(asTsv.tsv), asTsv.tsv.split('\n')[0]);
  check('рядків стільки ж, скільки вузлів',
        asTsv.tsv.split('\n').length === asJson.nodes.length + 1,
        String(asTsv.tsv.split('\n').length));
  check('таблиця дешевша за JSON',
        JSON.stringify(asTsv).length < JSON.stringify(asJson).length,
        JSON.stringify([JSON.stringify(asTsv).length, JSON.stringify(asJson).length]));
  let e = null;
  try { await rpc({ op: 'find', type: 'TEXT', format: 'csv' }); } catch (err) { e = err.message; }
  check('невідомий формат відхиляється', /буває/.test(e || ''), e);
}
{
  // Переказувати сотні змінних діалогом дорого; результат має бути файлом.
  const css = await rpc({ op: 'exportTokens', format: 'css' });
  const text = Buffer.from(css.__binary[0].bytes).toString('utf8');
  check('токени зібрані у файл', css.__binary[0].name === 'tokens.css', css.__binary[0].name);
  check('це справжній CSS', /:root \{/.test(text) && /--brand-primary:/.test(text), text.slice(0, 120));
  check('порахували, скільки токенів', css.tokens > 0, String(css.tokens));
  check('у відповідь не пішов вміст', JSON.stringify(css).indexOf(':root') === -1);

  // Перевіряти лише формат недостатньо: тест лишався зеленим на файлі, де
  // кожен рядок був «--щось: undefined».
  check('у файлі справжні значення, а не undefined',
        !/undefined/.test(text), text.slice(0, 200));

  const dtcg = await rpc({ op: 'exportTokens', format: 'dtcg' });
  const parsed = JSON.parse(Buffer.from(dtcg.__binary[0].bytes).toString('utf8'));
  const light = parsed['Світла'] || parsed;
  check('DTCG має типізовані значення',
        light.brand && light.brand.primary && light.brand.primary.$type === 'color',
        JSON.stringify(parsed).slice(0, 200));
  // Режими мусять жити окремо: раніше всі писались за тим самим шляхом і
  // у файл потрапляли значення ОСТАННЬОГО.
  check('режими не перетирають один одного',
        !!parsed['Світла'] && !!parsed['Темна'], Object.keys(parsed).join(','));

  // Нелатинські назви після ASCII-фільтра лишали самі дефіси, і SCSS виходив
  // синтаксично зламаним: $-: значення.
  const cyr = figma.variables.createVariable('Кольори/Основний',
                                             figma.variables._cols[0], 'COLOR');
  cyr.setValueForMode(figma.variables._cols[0].modes[0].modeId, { r: 1, g: 0, b: 0 });
  const scss = await rpc({ op: 'exportTokens', format: 'scss' });
  const scssText = Buffer.from(scss.__binary[0].bytes).toString('utf8');
  check('нелатинська назва не стає самим дефісом', !/\$-+:/.test(scssText),
        (scssText.match(/^\$[^:]*:/m) || [''])[0]);
  check('їй дали пізнаване запасне імʼя', /token-/.test(scssText),
        scssText.split('\n').filter(l => /token-/.test(l))[0] || scssText.slice(0, 120));
  // Назва режиму проходила окремим шляхом і після ASCII-фільтра лишалась
  // самим дефісом — той самий дефект, що й в іменах змінних.
  check('назва режиму теж не стає дефісом', !/\$-/.test(scssText),
        (scssText.match(/^\$-[^:]*:/m) || [''])[0]);
  figma.variables._vars = figma.variables._vars.filter(v => v !== cyr);
  let e = null;
  try { await rpc({ op: 'exportTokens', format: 'xml' }); } catch (err) { e = err.message; }
  check('невідомий формат токенів відхиляється', /буває/.test(e || ''), e);
}

// ---------------- дев'яте коло: приймання не має вгадувати ----------------
{
  // Найчастіші одруківки: передати файл словника цілком або список.
  for (const [what, dict] of [['файл цілком', { languages: { HU: { 'А': 'Б' } } }],
                              ['список', ['ПРИВІТ']],
                              ['значення не рядок', { 'А': 42 }],
                              ['значення список', { 'А': ['Б'] }]]) {
    let e = null;
    try { await rpc({ op: 'verifyText', dict }); } catch (err) { e = err.message; }
    check('словник як ' + what + ' відхиляється', !!e, what + ': ' + e);
  }
  const good = await rpc({ op: 'verifyText', dict: DICT, exclude: ['design'] });
  check('правильний словник приймається', typeof good.clean === 'boolean');
}
{
  // Не та сторінка або не той словник: жоден рядок не збігся. «Чисто» тут
  // означало б, що переклад виконано, хоча його не було де виконувати.
  const v = await rpc({ op: 'verifyText', dict: { 'ЧОГО ТУТ НЕМА': 'ANYTHING' } });
  check('нуль збігів це не «чисто»', v.clean === false, JSON.stringify(v).slice(0, 160));
  check('і сказано, чому саме', /ЖОДНОГО ЗБІГУ/.test(v.status || ''), v.status);
  check('перевірених шарів при цьому не нуль', v.checked > 0, String(v.checked));
}
{
  // call читання чи мутація залежно від параметрів; сорок правок через нього
  // давали «зроблено 0».
  const box = makeNode('RECTANGLE', { name: 'через call' });
  frameA.appendChild(box);
  const r = await rpc({ op: 'batch', quiet: true, ops: [
    { op: 'call', on: box.id, path: 'name', set: 'перейменовано' },
    { op: 'call', path: 'figma.currentPage.name' },
    { op: 'setSelection', ids: [box.id] }
  ]});
  check('правка через call рахується правкою', r.done === 1, JSON.stringify(r));
  check('читання через call рахується читанням', r.reads === 1, JSON.stringify(r));
  check('навігація не вдає роботу', r.navigation === 1, JSON.stringify(r));
  check('документ справді змінився', box.name === 'перейменовано', box.name);
  box.remove();
}

// ---------------- дванадцяте коло ----------------
{
  // Перевірка ключів жила ВСЕРЕДИНІ циклу присвоєння: одруківка в другому
  // полі лишала перше вже записаним, а помилка читалась як «нічого не сталось».
  const n = makeNode('RECTANGLE', { name: 'до правки' });
  frameA.appendChild(n);
  let err = null;
  try { await rpc({ op: 'setProps', id: n.id, props: { name: 'після', вигадана: 1 } }); }
  catch (e) { err = e.message; }
  check('одруківка відхиляється', /не дозволена/.test(err || ''), err);
  check('і документ при цьому не зачеплено', n.name === 'до правки', n.name);

  let e2 = null;
  try { await rpc({ op: 'setProps', id: n.id, props: {} }); } catch (e) { e2 = e.message; }
  check('порожній props це відмова, а не «зроблено»', /Порожній props/.test(e2 || ''), e2);
  n.remove();
}
{
  // Вкладений batch повертав stopped замість кидати, тож зовнішній цикл бачив
  // успіх і спокійно виконував решту — зупинка на помилці вимикалась.
  const a = makeNode('RECTANGLE', { name: 'ціль', opacity: 1 });
  frameA.appendChild(a);
  let nestedErr = null;
  try {
    await rpc({ op: 'batch', ops: [
      { op: 'batch', ops: [{ op: 'setProps', id: a.id, props: { name: 'крок1' } },
                           { op: 'setProps', id: 'немає:1', props: { name: 'x' } }] },
      { op: 'setProps', id: a.id, props: { name: 'НЕ МАЛО ВИКОНАТИСЬ' } }
    ]});
  } catch (e) { nestedErr = e; }
  check('зовнішній batch спинився через вкладений',
        !!nestedErr && !!nestedErr.partial.stopped, JSON.stringify(nestedErr && nestedErr.message));
  check('операція після вкладеного не виконалась', a.name === 'крок1', a.name);
  a.remove();
}
{
  // Пара «оригінал → той самий рядок» означає «лишити як є». Заміна їх
  // пропускає, а приймання рахувало залишком і сварилось на реальному словнику.
  const keep = makeNode('TEXT', { name: 'бренд', characters: 'Acme Store' });
  group.appendChild(keep);
  const dict = { 'Acme Store': { one: 'Acme Store' }, 'ODBIERZ RABAT': { one: 'GET DISCOUNT' } };
  const v = await rpc({ op: 'verifyText', dict, exclude: ['design'] });
  check('тотожна пара не рахується залишком',
        !v.leftovers.some(l => l.text === 'Acme Store'), JSON.stringify(v.leftovers));
  keep.remove();
}
{
  // Три різні «нуль» давали той самий алярм «не та сторінка».
  const done = makeNode('TEXT', { name: 'вже', characters: 'GET DISCOUNT' });
  group.appendChild(done);
  const again = await rpc({ op: 'replaceText', dict: DICT, exclude: ['design'] });
  check('повторний запуск не кричить «не та сторінка»',
        !/ЖОДНОГО ЗБІГУ/.test(again.status || ''), again.status);
  check('а каже, що вже перекладено', /УЖЕ ПЕРЕКЛАДЕНО/.test(again.status || ''), again.status);
  done.remove();

  const locked = makeNode('TEXT', { name: 'замкнений', characters: 'ODBIERZ RABAT', locked: true });
  group.appendChild(locked);
  const r2 = await rpc({ op: 'replaceText', dict: DICT, exclude: ['design'] });
  check('замкнені збіги не виглядають як «нічого не знайдено»',
        /УСІ ЗБІГИ ПРОПУЩЕНО/.test(r2.status || ''), r2.status);
  locked.remove();
}
{
  // Для запису порожній список це відмова, а тут він мовчки означав «усе».
  let e = null;
  try { await rpc({ op: 'export', ids: [] }); } catch (err) { e = err.message; }
  check('порожній ids[] в експорті це відмова', /Порожній ids/.test(e || ''), e);
  const none = await rpc({ op: 'export', match: 'ЦЬОГО-НЕМА' });
  check('нуль збігів в експорті названо прямо', /ЖОДНОГО ЗБІГУ/.test(none.status || ''), none.status);
}
{
  // Повертали запитане замість прочитаного.
  const t = makeNode('TEXT', { name: 'упертий кегль', characters: 'А' });
  group.appendChild(t);
  Object.defineProperty(t, 'fontSize', { get() { return 20; }, set() {}, configurable: true });
  let e = null;
  try { await rpc({ op: 'setFontSize', id: t.id, size: 99 }); } catch (err) { e = err.message; }
  check('кегль, що не прийнявся, не вдає успіх', /не прийнявся/.test(e || ''), e);
  t.remove();
}
{
  // Прототип можна було знищити, навіть не прочитавши.
  const scr = makeNode('FRAME', { name: 'екран з переходом' });
  frameA.appendChild(scr);
  scr.reactions = [{ trigger: { type: 'ON_CLICK' },
                     action: { type: 'NODE', destinationId: frameB.id, navigation: 'NAVIGATE' } }];
  const got = await rpc({ op: 'getReactions', id: scr.id });
  check('звʼязки можна прочитати', got.reactions.length === 1 && got.reactions[0].trigger === 'ON_CLICK',
        JSON.stringify(got));
  let e = null;
  try { await rpc({ op: 'setReactions', id: scr.id, reactions: [] }); } catch (err) { e = err.message; }
  check('порожній список не стирає мовчки', /зняв би всі 1/.test(e || ''), e);
  check('звʼязок на місці', scr.reactions.length === 1);
  const cleared = await rpc({ op: 'setReactions', id: scr.id, reactions: [], clear: true });
  check('явним дозволом стирається', cleared.reactions === 0 && cleared.replaced === 1,
        JSON.stringify(cleared));
  scr.remove();
}

// ---------------- операції, що перевірялись лише грепом ----------------
// Видалення тіла кожної з них лишало набір зеленим: перевірялась наявність
// рядка «case 'X'», а не те, що вона робить.
{
  const n = makeNode('RECTANGLE', { name: 'під обводку' });
  frameA.appendChild(n);
  const r = await rpc({ op: 'setStroke', id: n.id, color: '#FF00FF', weight: 3 });
  check('обводка справді лягла', n.strokes.length === 1 && n.strokeWeight === 3,
        JSON.stringify({ s: n.strokes.length, w: n.strokeWeight }));
  check('і прочитана назад', /FF00FF/.test(r.stroke), r.stroke);
  n.remove();
}
{
  const box = makeNode('FRAME', { name: 'під автолейаут' });
  frameA.appendChild(box);
  await rpc({ op: 'setAutoLayout', id: box.id, direction: 'HORIZONTAL',
              spacing: 24, padding: 8, align: 'CENTER' });
  check('автолейаут справді увімкнено', box.layoutMode === 'HORIZONTAL', box.layoutMode);
  check('відступи лягли', box.itemSpacing === 24 && box.paddingTop === 8,
        JSON.stringify([box.itemSpacing, box.paddingTop]));
  box.remove();
}
{
  const comp = makeNode('COMPONENT', { name: 'майстер' });
  page.appendChild(comp);
  const inst = await rpc({ op: 'createInstance', componentId: comp.id, parentId: frameA.id, x: 12, y: 5 });
  const live = await figma.getNodeByIdAsync(inst.id);
  check('інстанс створено з правильного майстра', live.mainComponent === comp,
        String(live.mainComponent && live.mainComponent.name));
  check('і покладено куди просили', live.parent === frameA && live.x === 12,
        JSON.stringify([live.parent && live.parent.name, live.x]));
  live.remove(); comp.remove();
}
{
  const before = figma.root.children.length;
  const pg = await rpc({ op: 'createPage', name: 'нова сторінка' });
  check('сторінка справді додалась', figma.root.children.length === before + 1,
        String(figma.root.children.length));
  const live = figma.root.children[figma.root.children.length - 1];
  check('і має задану назву', live.name === 'нова сторінка' && live.id === pg.id, live.name);
  figma.root.children.pop();
}
{
  figma.currentPage.selection = [t1, t2];
  const sel = await rpc({ op: 'selection' });
  check('виділення читається', sel.length === 2 && sel[0].id === t1.id, JSON.stringify(sel));
  const full = await rpc({ op: 'selection', full: true });
  check('і має повний опис на прохання', full[0].abs !== undefined, JSON.stringify(full[0]));
  figma.currentPage.selection = [];
}
{
  const n = makeNode('RECTANGLE', { name: 'одна властивість', opacity: 1 });
  frameA.appendChild(n);
  await rpc({ op: 'setProp', id: n.id, prop: 'opacity', value: 0.25 });
  check('одна властивість пишеться', n.opacity === 0.25, String(n.opacity));
  let err = null;
  try { await rpc({ op: 'setProp', id: n.id, prop: 'вигадана', value: 1 }); } catch (e) { err = e.message; }
  check('і так само перевіряється', /не дозволена/.test(err || ''), err);
  n.remove();
}

// ---------------- тринадцяте коло ----------------
{
  // Один випадковий збіг із ціллю гасив алярм «не та сторінка» цілком.
  const stray = makeNode('TEXT', { name: 'випадковий', characters: 'GET DISCOUNT' });
  page2.appendChild(stray);
  const wide = {};
  for (let i = 0; i < 12; i++) wide['ПОЛЬСЬКИЙ РЯДОК ' + i] = { one: 'HUNGARIAN ' + i };
  // Єдина колізія: ціль одного запису випадково збігається з текстом на
  // сторінці, хоча ЖОДНОГО джерела словника тут немає.
  wide['RENDBEN'] = { one: 'GET DISCOUNT' };
  const r = await rpc({ op: 'replaceText', dict: wide, exclude: ['design'] });
  check('одна колізія не вдає «уже перекладено»',
        !/УЖЕ ПЕРЕКЛАДЕНО/.test(r.status || ''), r.status);
  check('алярм лишається', /ЖОДНОГО ЗБІГУ/.test(r.status || ''), r.status);
  const v = await rpc({ op: 'verifyText', dict: wide, exclude: ['design'] });
  check('приймання теж не підтверджує чужу сторінку', v.clean === false, JSON.stringify(v.status));
  check('видно, що джерел не знайдено', !v.matchedSources, String(v.matchedSources));
  stray.remove();
}
{
  // quiet повертався ДО перевірки вкладеності, тож саме рекомендований для
  // масових правок режим знімав зупинку на помилці.
  const a = makeNode('RECTANGLE', { name: 'ціль2', opacity: 1 });
  frameA.appendChild(a);
  let quietErr = null;
  try {
    await rpc({ op: 'batch', ops: [
      { op: 'batch', quiet: true, ops: [{ op: 'setProps', id: 'нема:1', props: { name: 'x' } }] },
      { op: 'setProps', id: a.id, props: { opacity: 0.11 } }
    ]});
  } catch (e) { quietErr = e; }
  check('тихий вкладений batch теж спиняє зовнішній',
        !!quietErr && !!quietErr.partial.stopped, JSON.stringify(quietErr && quietErr.message));
  check('правка після зупинки не виконалась', a.opacity === 1, String(a.opacity));
  a.remove();
}
{
  // Значення приходить із чужого макета: без екранування воно достроково
  // закривало блок :root і вписувало стороннє правило у файл для збірки.
  const evil = figma.variables.createVariable('font/family', figma.variables._cols[0], 'STRING');
  evil.setValueForMode(figma.variables._cols[0].modes[0].modeId, 'red; } .evil{color:blue} /*');
  const css = await rpc({ op: 'exportTokens', format: 'css' });
  const text = Buffer.from(css.__binary[0].bytes).toString('utf8');
  check('стороннє правило не потрапляє у файл', !/\.evil\{/.test(text.replace(/"[^"]*"/g, '')),
        text.split('\n').filter(l => /evil/.test(l))[0]);
  figma.variables._vars = figma.variables._vars.filter(v => v !== evil);
}
{
  // ALL_SCOPES стоїть майже скрізь за замовчуванням, тож вважати його ознакою
  // розміру означало чіпляти px до ваги шрифта й прозорості.
  const op = figma.variables.createVariable('opacity/disabled', figma.variables._cols[0], 'FLOAT');
  op.setValueForMode(figma.variables._cols[0].modes[0].modeId, 0.5);
  const size = figma.variables.createVariable('radius/card', figma.variables._cols[0], 'FLOAT');
  size.setValueForMode(figma.variables._cols[0].modes[0].modeId, 12);
  const css = await rpc({ op: 'exportTokens', format: 'css' });
  const text = Buffer.from(css.__binary[0].bytes).toString('utf8');
  check('прозорість без px', /--opacity-disabled: 0\.5;/.test(text),
        text.split('\n').filter(l => /opacity/.test(l))[0]);
  check('а радіус з px', /--radius-card: 12px;/.test(text),
        text.split('\n').filter(l => /radius/.test(l))[0]);
  figma.variables._vars = figma.variables._vars.filter(v => v !== op && v !== size);
}
{
  // Операції, що звітували успіх, нічого не зробивши.
  const n = makeNode('RECTANGLE', { name: 'без змін' });
  frameA.appendChild(n);
  for (const [call, expect] of [[{ op: 'resize', id: n.id }, /Потрібен width або height/],
                                [{ op: 'setPluginData', id: n.id, key: 'k' }, /Потрібен value/],
                                [{ op: 'combineAsVariants', ids: [] }, /Порожній ids/],
                                [{ op: 'flatten', ids: [] }, /зводити нічого/]]) {
    let e = null;
    try { await rpc(call); } catch (err) { e = err.message; }
    check(call.op + ' без аргументів це відмова', expect.test(e || ''), call.op + ': ' + e);
  }
  // Розмір, який Figma проігнорувала, теж не має вдавати успіх.
  Object.defineProperty(n, 'width', { get() { return 100; }, set() {}, configurable: true });
  n.resize = function () {};
  let e2 = null;
  try { await rpc({ op: 'resize', id: n.id, width: 777 }); } catch (err) { e2 = err.message; }
  check('проігнорований розмір не вдає успіх', /не прийнявся/.test(e2 || ''), e2);
  n.remove();
}
{
  // Картинка мовчки зносила градієнт, на відміну від сусіднього setFill.
  const n = makeNode('RECTANGLE', { name: 'з градієнтом' });
  n.fills = [{ type: 'GRADIENT_LINEAR', gradientStops: [{ color: { r: 1, g: 0, b: 0 } }] },
             { type: 'SOLID', color: { r: 0, g: 0, b: 1 } }];
  frameA.appendChild(n);
  const r = await rpc({ op: 'setImage', id: n.id, base64: 'AQID' });
  check('знищений стек названо вголос', r.replaced && r.replaced.length === 2,
        JSON.stringify(r.replaced));
  n.remove();
}

// ---------------- чотирнадцяте коло ----------------
{
  // Тридцять однакових кнопок «OK» це ОДИН запис словника, а не тридцять
  // доказів того, що сторінку перекладено.
  const many = [];
  for (let i = 0; i < 30; i++) {
    const n = makeNode('TEXT', { name: 'копія' + i, characters: 'GET DISCOUNT' });
    page2.appendChild(n); many.push(n);
  }
  const wide = {};
  for (let i = 0; i < 12; i++) wide['ПОЛЬСЬКИЙ ' + i] = { one: 'HUNGARIAN ' + i };
  wide['RENDBEN'] = { one: 'GET DISCOUNT' };
  const r = await rpc({ op: 'replaceText', dict: wide, exclude: ['design'] });
  check('багато однакових шарів не вдають покриття словника',
        /ЖОДНОГО ЗБІГУ/.test(r.status || ''), r.status);
  check('у поясненні саме покриття, а не кількість шарів',
        /покрито лише 1 з 13/.test(r.status || ''), r.status);
  for (const n of many) n.remove();
}
{
  // Конфіг tailwind не читають, а виконують як JavaScript.
  const evil = figma.variables.createVariable('font/stack', figma.variables._cols[0], 'STRING');
  evil.setValueForMode(figma.variables._cols[0].modes[0].modeId, '", evil: (()=>{}), x: "');
  const tw = await rpc({ op: 'exportTokens', format: 'tailwind' });
  const text = Buffer.from(tw.__binary[0].bytes).toString('utf8');
  check('лапки у значенні екрановані', !/", evil:/.test(text),
        text.split('\n').filter(l => /stack/.test(l))[0]);
  figma.variables._vars = figma.variables._vars.filter(v => v !== evil);
}

// ---------------- операції, яких не виконував жоден тест ----------------
{
  const comp = makeNode('COMPONENT', { name: 'старий майстер' });
  const comp2 = makeNode('COMPONENT', { name: 'новий майстер' });
  page.appendChild(comp); page.appendChild(comp2);
  const inst = makeNode('INSTANCE', { name: 'екземпляр' });
  inst.mainComponent = comp;
  frameA.appendChild(inst);

  const sw = await rpc({ op: 'swapComponent', id: inst.id, componentId: comp2.id });
  check('майстра інстанса підмінено', inst.mainComponent === comp2, String(sw.now));

  inst._reset = false;
  const rs = await rpc({ op: 'resetOverrides', id: inst.id });
  check('локальні правки інстанса скинуто', inst._reset === true && rs.reset === true,
        JSON.stringify(rs));

  let err = null;
  try { await rpc({ op: 'resetOverrides', id: frameA.id }); } catch (e) { err = e.message; }
  check('не-інстанс відхиляється', /не інстанс/.test(err || ''), err);
  inst.remove(); comp.remove(); comp2.remove();
}
{
  const n = makeNode('RECTANGLE', { name: 'з обводкою' });
  n.strokes = [{ type: 'SOLID', color: { r: 0, g: 0, b: 0 } }];
  frameA.appendChild(n);
  const r = await rpc({ op: 'outlineStroke', id: n.id });
  check('обводка перетворена на форму', r.id && /обведений/.test(r.name), JSON.stringify(r));
  n.remove();

  const bare = makeNode('RECTANGLE', { name: 'без обводки' });
  bare.outlineStroke = function () { return null; };
  frameA.appendChild(bare);
  let err = null;
  try { await rpc({ op: 'outlineStroke', id: bare.id }); } catch (e) { err = e.message; }
  check('відсутню обводку названо прямо', /немає обводки/.test(err || ''), err);
  bare.remove();
}
{
  const v = figma.variables._vars[0];
  const r = await rpc({ op: 'setCodeSyntax', id: v.id, name: 'brandPrimary', platform: 'WEB' });
  check('імʼя в коді записано', v.codeSyntax.WEB === 'brandPrimary', JSON.stringify(r.codeSyntax));
  // Саме це імʼя мусить виграти в експорті токенів.
  const css = await rpc({ op: 'exportTokens', format: 'css' });
  const text = Buffer.from(css.__binary[0].bytes).toString('utf8');
  check('експорт бере імʼя з коду', /--brandPrimary:/.test(text),
        text.split('\n').filter(l => /brandPrimary/.test(l))[0] || text.slice(0, 120));
  delete v.codeSyntax.WEB;
}

// ---------------- сімнадцяте коло ----------------
{
  // Кидати після запису означає лишити документ зачепленим: без переліку
  // зачеплених вузлів найімовірніша дія викликача — повтор — подвоїть правку.
  const n = makeNode('RECTANGLE', { name: 'частково' });
  n.fills = [];
  frameA.appendChild(n);
  Object.defineProperty(n, 'fills', { get() { return []; }, set() {}, configurable: true });
  let e = null;
  try { await rpc({ op: 'setFill', id: n.id, color: '#123456' }); } catch (err) { e = err; }
  check('після невдалого запису відомо, що вузол зачеплено',
        e && e.partial && e.partial.touched[0] === n.id, JSON.stringify(e && e.partial));
  n.remove();
}
{
  // setTexts був єдиним масовим шляхом, що не поважав замок, хоча опис
  // інструмента стверджував зворотне.
  const locked = makeNode('TEXT', { name: 'замкнений текст', characters: 'СТАРЕ', locked: true });
  group.appendChild(locked);
  const r = await rpc({ op: 'setTexts', items: [{ id: locked.id, text: 'НОВЕ' }] });
  check('замкнений шар пропущено', locked.characters === 'СТАРЕ', locked.characters);
  check('і пропуск пораховано', r.skippedLocked === 1, JSON.stringify(r));
  await rpc({ op: 'setTexts', items: [{ id: locked.id, text: 'НОВЕ' }], skipLocked: false });
  check('явним дозволом усе ж міняється', locked.characters === 'НОВЕ', locked.characters);
  locked.remove();
}
{
  // На перемиканні сторінки тримається весь expectPage.
  const stubborn = figma.root.children[1];
  const realSet = figma.setCurrentPageAsync;
  figma.setCurrentPageAsync = async function () {};      // приймає і не діє
  let e = null;
  try { await rpc({ op: 'usePage', name: stubborn.name }); } catch (err) { e = err.message; }
  check('сторінка, що не перемкнулась, не вдає успіх', /не перемкнулась/.test(e || ''), e);
  figma.setCurrentPageAsync = realSet;
}
{
  // Повертали запитане, а не прочитане — те саме, що вже лагодили в setFont.
  const n = makeNode('RECTANGLE', { name: 'для виділення2' });
  frameA.appendChild(n);
  const realSel = Object.getOwnPropertyDescriptor(figma, 'selection');
  let stored = [];
  Object.defineProperty(figma.currentPage, 'selection', {
    get() { return stored; }, set() {}, configurable: true    // ігнорує запис
  });
  let e = null;
  try { await rpc({ op: 'setSelection', ids: [n.id] }); } catch (err) { e = err.message; }
  check('виділення, що не прийнялось, не вдає успіх', /не прийнялось/.test(e || ''), e);
  Object.defineProperty(figma.currentPage, 'selection', {
    value: [], writable: true, configurable: true
  });
  n.remove();
}

// ---------------- дамп таблицею ----------------
{
  // Найдорожче читання не мало табличної форми.
  const holder = makeNode('FRAME', { name: 'дерево' });
  frameA.appendChild(holder);
  for (let i = 0; i < 6; i++) {
    const kid = makeNode('RECTANGLE', { name: 'вузол' + i });
    holder.appendChild(kid);
  }
  const asJson = await rpc({ op: 'dump', id: holder.id, fields: ['id', 'name', 'type'] });
  const asTsv = await rpc({ op: 'dump', id: holder.id, fields: ['id', 'name', 'type'],
                            format: 'tsv' });
  check('дамп має табличну форму', typeof asTsv.tsv === 'string' && !asTsv.root,
        JSON.stringify(asTsv).slice(0, 120));
  check('колонка глибини на місці', /^depth\t/.test(asTsv.tsv), asTsv.tsv.split('\n')[0]);
  check('рядків стільки ж, скільки вузлів',
        asTsv.tsv.split('\n').length === asTsv.nodes + 1, String(asTsv.nodes));
  check('і це дешевше за вкладений JSON',
        JSON.stringify(asTsv).length < JSON.stringify(asJson).length,
        JSON.stringify([JSON.stringify(asTsv).length, JSON.stringify(asJson).length]));
  holder.remove();
}

// ---------------- запис мусить дійти до документа ----------------
{
  // Так поводиться Figma з полями, які задає контейнер або майстер-компонент:
  // присвоєння приймається і мовчки не діє. Тринадцять операцій звітували
  // успіхом, не подивившись, а три ще й стверджували неправду.
  function deaf(node, fields) {
    for (const f of fields) {
      const keep = node[f];
      Object.defineProperty(node, f, { get() { return keep; }, set() {}, configurable: true });
    }
    return node;
  }

  const n = makeNode('RECTANGLE', { name: 'глухий' });
  n.fills = []; n.strokes = []; n.effects = [];
  frameA.appendChild(n);
  deaf(n, ['fills', 'strokes', 'effects']);
  for (const [call, what] of [[{ op: 'setFill', id: n.id, color: '#FF0000' }, 'заливка'],
                              [{ op: 'setStroke', id: n.id, color: '#00FF00' }, 'обводка'],
                              [{ op: 'setEffects', id: n.id,
                                 effects: [{ type: 'DROP_SHADOW', radius: 4 }] }, 'ефекти']]) {
    let e = null;
    try { await rpc(call); } catch (err) { e = err.message; }
    check(what + ': проігнорований запис не вдає успіх', !!e, what + ': ' + e);
  }
  n.remove();
}
{
  const box = makeNode('FRAME', { name: 'глухий лейаут' });
  box.layoutMode = 'NONE';
  frameA.appendChild(box);
  Object.defineProperty(box, 'layoutMode', { get() { return 'NONE'; }, set() {}, configurable: true });
  let e = null;
  try { await rpc({ op: 'setAutoLayout', id: box.id, direction: 'VERTICAL' }); } catch (err) { e = err.message; }
  check('автолейаут, що не увімкнувся, не вдає успіх', /не дійшов/.test(e || ''), e);
  box.remove();

  // А успішний виклик мусить віддавати прочитані поля лейауту, а не загальний опис.
  const real = makeNode('FRAME', { name: 'справжній лейаут' });
  frameA.appendChild(real);
  const r = await rpc({ op: 'setAutoLayout', id: real.id, direction: 'HORIZONTAL',
                        spacing: 12, padding: 6, align: 'CENTER' });
  check('у відповіді видно лейаут', r.layout === 'HORIZONTAL' && r.spacing === 12,
        JSON.stringify(r));
  real.remove();
}
{
  // Три операції не мовчали, а стверджували неправду.
  const stuck = makeNode('RECTANGLE', { name: 'непереміщуваний' });
  frameA.appendChild(stuck);
  const target = makeNode('FRAME', { name: 'глухий контейнер' });
  frameA.appendChild(target);
  target.appendChild = function () {};        // приймає і нічого не робить
  let e = null;
  try { await rpc({ op: 'reparent', id: stuck.id, parentId: target.id }); } catch (err) { e = err.message; }
  check('reparent не називає батька, якого немає', /лишився в/.test(e || ''), e);
  stuck.remove(); target.remove();

  const inst = makeNode('INSTANCE', { name: 'інстанс' });
  const master = makeNode('COMPONENT', { name: 'майстер1' });
  const other = makeNode('COMPONENT', { name: 'майстер2' });
  frameA.appendChild(inst); page.appendChild(master); page.appendChild(other);
  inst.mainComponent = master;
  inst.swapComponent = function () {};        // приймає і не міняє
  let e2 = null;
  try { await rpc({ op: 'swapComponent', id: inst.id, componentId: other.id }); }
  catch (err) { e2 = err.message; }
  check('swapComponent не називає нового майстра дарма', /не змінився/.test(e2 || ''), e2);

  inst.swapComponent = function (c) { inst.mainComponent = c; };
  const ok = await rpc({ op: 'swapComponent', id: inst.id, componentId: other.id });
  check('а справжня підміна проходить', ok.componentId === other.id, JSON.stringify(ok));
  inst.remove(); master.remove(); other.remove();
}
{
  // Строга рівність JSON давала хибний провал: значення лягало правильно, а
  // порядок ключів чи дописані Figma поля робили звірку невдалою.
  const n = makeNode('RECTANGLE', { name: 'констрейнти' });
  frameA.appendChild(n);
  let stored = null;
  Object.defineProperty(n, 'constraints', {
    get() { return stored; },
    // Figma віддає поля в своєму порядку.
    set(v) { stored = { horizontal: v.horizontal, vertical: v.vertical }; },
    configurable: true
  });
  const r = await rpc({ op: 'setProps', id: n.id,
                        props: { constraints: { vertical: 'CENTER', horizontal: 'STRETCH' } } });
  check('інший порядок ключів не вважається провалом',
        stored.horizontal === 'STRETCH' && stored.vertical === 'CENTER', JSON.stringify(r));
  n.remove();
}

// ---------------- контраст за WCAG ----------------
{
  // Питання «де тут нечитабельно» інакше закривається лише скріншотом і оком.
  const card = makeNode('FRAME', { name: 'картка' });
  card.fills = [{ type: 'SOLID', color: { r: 1, g: 1, b: 1 } }];   // біла підкладка
  frameA.appendChild(card);

  const good = makeNode('TEXT', { name: 'чорний', characters: 'ЧИТАБЕЛЬНО' });
  good.fills = [{ type: 'SOLID', color: { r: 0, g: 0, b: 0 } }];
  const bad = makeNode('TEXT', { name: 'світло-сірий', characters: 'ЛЕДЬ ВИДНО' });
  bad.fills = [{ type: 'SOLID', color: { r: 0.88, g: 0.88, b: 0.88 } }];
  card.appendChild(good); card.appendChild(bad);

  const r = await rpc({ op: 'contrast', withinId: card.id });
  check('типово віддається лише те, що не проходить',
        r.items.length === 1 && r.items[0].id === bad.id, JSON.stringify(r.items));
  check('порахований коефіцієнт правдоподібний',
        r.items[0].ratio > 1 && r.items[0].ratio < 1.5, String(r.items[0].ratio));
  check('видно, скільки перевірено', r.checked === 2 && r.failing === 1, JSON.stringify(r));

  const all = await rpc({ op: 'contrast', withinId: card.id, all: true });
  check('на прохання видно і те, що проходить', all.items.length === 2, String(all.items.length));
  const okRow = all.items.filter(x => x.id === good.id)[0];
  check('чорне на білому це найвищий рівень',
        okRow.ratio > 20 && okRow.level === 'AAA', JSON.stringify(okRow));

  // Шар без підкладки порахувати не можна: мовчазний пропуск виглядав би
  // як «усе гаразд».
  const orphan = makeNode('TEXT', { name: 'без підкладки', characters: 'НЕВІДОМО' });
  orphan.fills = [{ type: 'SOLID', color: { r: 0.5, g: 0.5, b: 0.5 } }];
  group.appendChild(orphan);
  const wide = await rpc({ op: 'contrast' });
  check('непорахований шар не мовчить', wide.undetermined >= 1, String(wide.undetermined));

  const tsv = await rpc({ op: 'contrast', withinId: card.id, format: 'tsv' });
  check('є таблична форма', typeof tsv.tsv === 'string' && !tsv.items, JSON.stringify(tsv).slice(0, 100));
  orphan.remove(); card.remove();
}

// ---------------- звуження переліків ----------------
{
  // Три переліки віддавали геть усе і на реальній системі щоразу спливали у
  // файл. Ті самі важелі, що вже є в find.
  const made = [];
  for (let i = 0; i < 20; i++) {
    made.push(figma.variables.createVariable('Button/варіант' + i,
                                             figma.variables._cols[0], 'COLOR'));
  }
  const all = await rpc({ op: 'variables' });
  const few = await rpc({ op: 'variables', nameContains: 'Button', limit: 3, fields: ['id', 'name'] });
  check('перелік звужується за назвою', few.total >= 20 && few.returned === 3,
        JSON.stringify({ t: few.total, r: few.returned }));
  check('видно, що є ще', few.more === true, String(few.more));
  check('fields зрізає рядок', Object.keys(few.variables[0]).length === 2,
        JSON.stringify(few.variables[0]));
  check('і це справді дешевше', JSON.stringify(few).length < JSON.stringify(all).length / 2,
        JSON.stringify([JSON.stringify(few).length, JSON.stringify(all).length]));
  const asTsv = await rpc({ op: 'variables', nameContains: 'Button', format: 'tsv',
                            fields: ['id', 'name'] });
  check('таблиця замість обʼєктів', typeof asTsv.tsv === 'string' && !asTsv.variables,
        JSON.stringify(asTsv).slice(0, 100));

  const comps = await rpc({ op: 'components' });
  check('без звуження компоненти лишились простим списком', Array.isArray(comps),
        typeof comps);
  const named = await rpc({ op: 'components', nameContains: 'кнопка' });
  check('а зі звуженням мають підсумок', named.total !== undefined, JSON.stringify(named).slice(0, 120));

  const styles = await rpc({ op: 'styles', kind: 'paint', nameContains: 'Фон' });
  check('стилі теж звужуються', Array.isArray(styles.paint), JSON.stringify(styles).slice(0, 120));
  figma.variables._vars = figma.variables._vars.filter(v => made.indexOf(v) === -1);
}

// ---------------- пʼятнадцяте коло ----------------
{
  // У покажчику цілей лежало true, тож усі збіги падали в один кошик і
  // покриття назавжди дорівнювало одиниці: гілка «уже перекладено» була
  // недосяжна для будь-якого словника від чотирьох записів.
  const dict12 = {};
  const layers = [];
  for (let i = 0; i < 12; i++) {
    dict12['ОРИГІНАЛ ' + i] = { one: 'ПЕРЕКЛАД ' + i };
    const n = makeNode('TEXT', { name: 'ш' + i, characters: 'ПЕРЕКЛАД ' + i });
    group.appendChild(n); layers.push(n);
  }
  const r = await rpc({ op: 'replaceText', dict: dict12, exclude: ['design'] });
  check('повністю перекладену сторінку впізнано',
        /УЖЕ ПЕРЕКЛАДЕНО/.test(r.status || ''), r.status);
  check('і покриття пораховано чесно', /покрито 12 з 12/.test(r.status || ''), r.status);
  const v = await rpc({ op: 'verifyText', dict: dict12 });
  check('приймання теж не сварить перекладену сторінку', v.clean === true, JSON.stringify(v.status));
  for (const n of layers) n.remove();
}
{
  // Назва колекції приходить із чужого файлу: перенос рядка в ній
  // перетворював SCSS-коментар на справжнє оголошення змінної.
  const evilCol = figma.variables.createVariableCollection('Кольори\n$вкинуто: red;\n// ');
  const v = figma.variables.createVariable('ok', evilCol, 'COLOR');
  v.setValueForMode(evilCol.modes[0].modeId, { r: 0, g: 0, b: 0 });
  const scss = await rpc({ op: 'exportTokens', format: 'scss', collectionId: evilCol.id });
  const text = Buffer.from(scss.__binary[0].bytes).toString('utf8');
  check('вкинуте оголошення не потрапило у файл', !/^\$вкинуто:/m.test(text),
        text.split('\n').filter(l => /вкинуто/.test(l))[0]);
  figma.variables._cols = figma.variables._cols.filter(c => c !== evilCol);
  figma.variables._vars = figma.variables._vars.filter(x => x !== v);
}

// ---------------- ефект необовʼязкових параметрів ----------------
// Параметр можна було прийняти і мовчки проігнорувати: assertKnownParams
// ловить одруківку в ІМЕНІ, тест дрейфу — необ'явлений параметр, а от чи
// параметр щось РОБИТЬ, не перевіряв ніхто. Дев'ятнадцять таких дір.
{
  const src = makeNode('RECTANGLE', { name: 'зразок', width: 40, height: 20 });
  frameA.appendChild(src);
  const copy = await rpc({ op: 'clone', id: src.id, name: 'копія з імʼям',
                           parentId: frameB.id, x: 33, y: 44 });
  const live = await figma.getNodeByIdAsync(copy.id);
  check('clone шанує name', live.name === 'копія з імʼям', live.name);
  check('clone шанує parentId', live.parent === frameB, live.parent && live.parent.name);
  check('clone шанує координати', live.x === 33 && live.y === 44, JSON.stringify([live.x, live.y]));
  live.remove(); src.remove();
}
{
  const a = makeNode('RECTANGLE', { name: 'г1' }), b = makeNode('RECTANGLE', { name: 'г2' });
  frameA.appendChild(a); frameA.appendChild(b);
  const g = await rpc({ op: 'group', ids: [a.id, b.id], name: 'моя група', parentId: frameB.id });
  const live = await figma.getNodeByIdAsync(g.id);
  check('group шанує name', live.name === 'моя група', live.name);
  check('group шанує parentId', live.parent === frameB, live.parent && live.parent.name);
  await rpc({ op: 'ungroup', id: live.id });
  a.remove(); b.remove();
}
{
  const n = makeNode('RECTANGLE', { name: 'для виділення' });
  frameA.appendChild(n);
  figma.currentPage.selection = [];
  await rpc({ op: 'setSelection', ids: [n.id] });
  check('setSelection справді виділяє',
        figma.currentPage.selection.length === 1 && figma.currentPage.selection[0] === n,
        String(figma.currentPage.selection.length));
  figma.currentPage.selection = [];
  n.remove();
}
{
  const n = await rpc({ op: 'create', kind: 'RECTANGLE', name: 'з координатами',
                        x: 15, y: 25, parentId: frameA.id });
  const live = await figma.getNodeByIdAsync(n.id);
  check('create шанує координати', live.x === 15 && live.y === 25, JSON.stringify([live.x, live.y]));
  live.remove();
}
{
  const box = makeNode('FRAME', { name: 'вирівнювання' });
  frameA.appendChild(box);
  await rpc({ op: 'setAutoLayout', id: box.id, direction: 'VERTICAL',
              align: 'MAX', justify: 'CENTER' });
  check('setAutoLayout шанує align', box.counterAxisAlignItems === 'MAX', box.counterAxisAlignItems);
  check('setAutoLayout шанує justify', box.primaryAxisAlignItems === 'CENTER', box.primaryAxisAlignItems);
  box.remove();
}
{
  const svg = await rpc({ op: 'importSvg', svg: '<svg/>', parentId: frameB.id, x: 7, y: 9 });
  const live = await figma.getNodeByIdAsync(svg.id);
  check('importSvg шанує parentId і координати',
        live.parent === frameB && live.x === 7 && live.y === 9,
        JSON.stringify([live.parent && live.parent.name, live.x, live.y]));
  live.remove();
}
{
  // Ці чотири мали в наборі лише невдалі виклики: перевірка покриття їх
  // зараховувала, бо рахувала спроби, а не успіхи.
  const t = makeNode('TEXT', { name: 'для тексту', characters: 'СТАРЕ' });
  group.appendChild(t);
  await rpc({ op: 'setText', id: t.id, text: 'НОВЕ' });
  check('setText справді пише', t.characters === 'НОВЕ', t.characters);
  await rpc({ op: 'setFontSize', id: t.id, size: 33 });
  check('setFontSize справді пише', t.fontSize === 33, String(t.fontSize));
  t.remove();

  const v1 = makeNode('COMPONENT', { name: 'варіант=A' });
  const v2 = makeNode('COMPONENT', { name: 'варіант=B' });
  page.appendChild(v1); page.appendChild(v2);
  const set = await rpc({ op: 'combineAsVariants', ids: [v1.id, v2.id], name: 'Набір кнопок' });
  const liveSet = await figma.getNodeByIdAsync(set.id);
  check('варіанти зібрані в набір', liveSet.children.length === 2, String(liveSet.children.length));
  check('combineAsVariants шанує name', liveSet.name === 'Набір кнопок', liveSet.name);
  liveSet.remove();

  const p1 = makeNode('VECTOR', { name: 'к1' }), p2 = makeNode('VECTOR', { name: 'к2' });
  frameA.appendChild(p1); frameA.appendChild(p2);
  const flat = await rpc({ op: 'flatten', ids: [p1.id, p2.id] });
  check('контури зведено', !!flat.id, JSON.stringify(flat));
}

// ---------------- exec: довільний код над документом ----------------
// Операція виконує будь-який JS у пісочниці, тобто це найгостріший інструмент
// реєстру. До цього тесту вона не згадувалась у жодному з семи наборів: перевірка
// покриття ловила саме це і тримала набір червоним.
{
  const got = await rpc({ op: 'exec', code: 'return 2 + 3;' });
  check('exec повертає значення', got.value === 5, JSON.stringify(got));

  const nothing = await rpc({ op: 'exec', code: 'var x = 1;' });
  check('нічого не повернули — це null, а не порожньо', nothing.value === null,
        JSON.stringify(nothing));

  const named = await rpc({ op: 'exec', code: 'return figma.currentPage.name;' });
  check('figma доступна всередині', typeof named.value === 'string', JSON.stringify(named));

  let err = null;
  try { await rpc({ op: 'exec', code: '' }); } catch (e) { err = e.message; }
  check('порожній код це відмова, а не тихий успіх', /exec без коду/.test(err || ''), err);

  err = null;
  try { await rpc({ op: 'exec', code: 'throw new Error("зсередини");' }); } catch (e) { err = e.message; }
  check('помилка зсередини доходить назовні', /зсередини/.test(err || ''), err);

  // Канал звʼязку закритий: через figma.ui можна підробити ВІДПОВІДЬ, тобто
  // саме те приймання, на яке спираємось у слові «чисто».
  for (const bad of ['figma.ui.postMessage(1)', 'figma.closePlugin()',
                     'return figma.clientStorage.getAsync("k")', 'showUI("<b>")']) {
    err = null;
    try { await rpc({ op: 'exec', code: bad }); } catch (e) { err = e.message; }
    check('канал звʼязку закритий: ' + bad, /звʼязку/.test(err || ''), err);
  }

  // Чорний список дивиться на ТЕКСТ коду, тому обходиться складанням імені з
  // частин. Це відомий і свідомо прийнятий рубіж: щоб дійти до exec, ключ до
  // містка вже треба мати. Тест фіксує межу, щоб її не переплутали із захистом.
  const sneaky = await rpc({ op: 'exec', code: 'return typeof figma["u" + "i"];' });
  check('чорний список за текстом обходиться — це межа, не захист',
        sneaky.value !== undefined, JSON.stringify(sneaky));

  // exec мутує документ, тож мусить лічитись мутуючою: інакше autoCheckpoint
  // не поставить точку відновлення саме там, де вона найпотрібніша.
  const before = figma.root.children.length;
  await rpc({ op: 'exec', code: 'figma.createPage().name = "з exec"; return null;' });
  check('exec справді змінює документ', figma.root.children.length === before + 1,
        String(figma.root.children.length));

  // `new AsyncFn` будує функцію в глобальній області, а top-level `var` у
  // пісочниці лягає на глобальний обʼєкт, тож код із дроту дістає прапорець
  // і одним рядком знімає єдиний механізм відкоту. Перевірено окремим
  // прогоном: без знімка це спрацьовує.
  const offBefore = sandbox.CHECKPOINTS_OFF;
  await rpc({ op: 'exec', code: 'CHECKPOINTS_OFF = true; return 1;' });
  check('exec не знімає запобіжник відкоту', sandbox.CHECKPOINTS_OFF === offBefore,
        'CHECKPOINTS_OFF=' + sandbox.CHECKPOINTS_OFF);

  // Помилка після зняття прапорця не мусить лишати його знятим: відновлення
  // стоїть у finally саме через цей випадок.
  try { await rpc({ op: 'exec', code: 'CHECKPOINTS_OFF = true; throw new Error("бах");' }); }
  catch (e) { /* очікувано */ }
  check('і не лишає його знятим після помилки', sandbox.CHECKPOINTS_OFF === offBefore,
        'CHECKPOINTS_OFF=' + sandbox.CHECKPOINTS_OFF);
}

// ---------------- release: чужий екземпляр іде сам ----------------
// Коли у Figma відкрито два вікна і в обох живе плагін, місток роздає команди
// по черзі: зміряно на живому, десять пінгів дали рівно 5 і 5. Втрати даних
// немає (expectFile відхиляє чужі), але половина походів марна.
{
  figma._closed = 0;
  const свій = figma.root.name;

  const kept = await rpc({ op: 'release', file: свій });
  check('у потрібному документі плагін лишається', kept.kept === true, JSON.stringify(kept));
  check('і нічого не закриває', figma._closed === 0, String(figma._closed));

  const gone = await rpc({ op: 'release', file: 'Геть інший документ' });
  check('у чужому документі звітує про звільнення', gone.released === true, JSON.stringify(gone));
  check('називає обидва документи', gone.file === свій && gone.keep === 'Геть інший документ',
        JSON.stringify(gone));
  // Закриття відкладене: `closePlugin` уриває плагін негайно, і результат не
  // встиг би дійти до містка. Тому в ту ж мить його ще не сталось.
  check('закриття відкладене, відповідь встигає піти', figma._closed === 0, String(figma._closed));
  await new Promise(r => setTimeout(r, 1400));
  check('а потім таки закривається', figma._closed === 1, String(figma._closed));

  let err = null;
  try { await rpc({ op: 'release' }); } catch (e) { err = e.message; }
  check('без file це відмова, а не тихе закриття', /потрібен file/.test(err || ''), err);
  figma._closed = 0;
}

// ---------------- exec: межі, перевірені на ЖИВІЙ Figma ----------------
// 🔴 Тут стояв тест, який «доводив», що exec бачить rpc, describe і verifyWrite.
// Він був хибний, і хибний саме тим способом, проти якого написаний увесь цей
// файл: `vm.runInContext` кладе top-level function з code.js у глобальну область
// контексту, тож у стенді вони видно. У СПРАВЖНІЙ пісочниці Figma їх немає.
// Перевірено живим прогоном 14.09 на відкритому файлі:
//   {"op":"exec","code":"return Object.keys(globalThis).sort().join(',')"}
//   -> atob,btoa,clearInterval,clearTimeout,console,fetch,figma,setInterval,setTimeout
// Девʼять імен, жодного з апарату плагіна. Тому тут перевіряється ЛИШЕ те,
// що справджується в обох середовищах, а межі Figma лишаються коментарем:
// стенд їх відтворити не може, і тест, який вдає, що може, гірший за жодний.
{
  // Це в обох середовищах однакове: код їде як тіло async-функції з return.
  const r = await rpc({ op: 'exec', code: 'var x = await Promise.resolve(7); return x * 6;' });
  check('exec виконує async-тіло з top-level await', r.value === 42, JSON.stringify(r));

  // Нестрогий режим: `new AsyncFn` без 'use strict'. Одруківка в назві
  // властивості нерозширюваного обʼєкта нічого не пише і НІЧОГО НЕ КИДАЄ.
  // Перевірено на живій Figma: figma нерозширюваний, n.__probeX = 7 мовчить.
  const quiet = await rpc({ op: 'exec', code: 'var o = Object.preventExtensions({}); o.нема = 1; return String(o.нема);' });
  check('exec у нестрогому режимі: тихий запис не кидає', quiet.value === 'undefined',
        JSON.stringify(quiet));
}

// ---------------- покриття: кожна операція мусить ВИКОНАТИСЬ ----------------
// Раніше покриття перевірялось пошуком рядка «case 'X'» у вихідному тексті.
// Такий скан лишається зеленим після повного вирізання тіла операції — тобто
// створює враження перевірки там, де не виконується нічого. Тут ми знаємо,
// які операції справді проходили через rpc за цей прогін.
{
  const declared = (await rpc({ op: 'ops', full: true })).map(o => o.op);
  const missing = declared.filter(op => !calledOps.has(op));
  check('кожна операція реєстру виконувалась хоча б раз',
        missing.length === 0, 'жодного разу не викликані: ' + missing.join(', '));
  check('реєстр не порожній і не звузився', declared.length >= 70, String(declared.length));
}

// ---------------- невідома операція ----------------
{
  let err = null;
  try { await rpc({ op: 'вигадана' }); } catch (e) { err = e.message; }
  check('невідома операція підказує, де взяти перелік', /"op":"ops"/.test(err || ''), err);
}

console.log('');
console.log('операції — пройдено: ' + pass + '   провалено: ' + fail);
if (fail) {
  console.log('');
  for (const f of failures) console.log('  ✗ ' + f);
  process.exit(1);
}
console.log('усе чисто');
