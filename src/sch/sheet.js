// 读一页原理图：器件、引脚坐标、导线、标签、电源符号、网络。
// 连通规则只有一套，在 src/import/schematic.js；这里只补坐标、外框这些画图和改图要用的字段。
// 坐标用文件原值：格点 5，1 单位 = 10 mil，y 向下（页面上方是负数）。
import { openProject } from '../import/project.js';
import { readSchematic } from '../import/schematic.js';
import { liveRecords } from '../import/epru.js';
import { readZipEntries } from '../import/zip.js';
import fs from 'node:fs';

const metaOf = doc => doc.records.get('META\u0001META')?.body ?? {};
const same = (a, b) => Math.abs(a - b) < 0.01;
export const tidy = v => Math.round(v * 100) / 100 || 0;
export const samePoint = (a, b) => same(a[0], b[0]) && same(a[1], b[1]);

/** 点在线段上（含端点）。 */
export function onLine([x, y], [x1, y1, x2, y2]) {
  const dx = x2 - x1, dy = y2 - y1, len = dx * dx + dy * dy;
  const t = len ? Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / len)) : 0;
  return Math.hypot(x - x1 - t * dx, y - y1 - t * dy) < 0.01;
}

// 与 schematic.js 相同：先转，再左右镜像，最后平移。
export function turn([x, y], rot = 0, mirror = false) {
  const a = -rot * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
  const u = x * c - y * s;
  return [tidy(mirror ? -u : u), tidy(x * s + y * c)];
}

function bounds(points) {
  const xs = points.map(p => p[0]), ys = points.map(p => p[1]);
  return points.length ? [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] : null;
}

/** 符号图形的角点（不含文字），用来算外框。 */
export function symbolPoints(doc, partId) {
  const out = [];
  const mine = b => !partId || !b.partId || b.partId === partId;
  for (const type of ['RECT', 'POLY', 'CIRCLE', 'ELLIPSE', 'ARC', 'BEZIER', 'PIN', 'TABLE']) {
    for (const { body: b } of liveRecords(doc, type)) {
      if (!mine(b)) continue;
      if (type === 'RECT') out.push([b.dotX1, b.dotY1], [b.dotX2, b.dotY1], [b.dotX1, b.dotY2], [b.dotX2, b.dotY2]);
      else if (type === 'POLY') out.push(...(b.points ?? []).map(p => [p.x, p.y]));
      else if (type === 'CIRCLE' || type === 'ELLIPSE') {
        const rx = Math.abs(b.radius ?? b.radiusX ?? 0), ry = Math.abs(b.radius ?? b.radiusY ?? 0);
        for (const i of [-1, 1]) for (const j of [-1, 1]) out.push([b.centerX + i * rx, b.centerY + j * ry]);
      } else if (type === 'ARC') out.push([b.startX, b.startY], [b.referX, b.referY], [b.endX, b.endY]);
      else if (type === 'BEZIER') for (let i = 0; i < (b.controls ?? []).length; i += 2) out.push([b.controls[i], b.controls[i + 1]]);
      else if (type === 'PIN') {
        const [ux, uy] = inward(b.rotation);
        out.push([b.x, b.y], [b.x + ux * (b.length || 0), b.y + uy * (b.length || 0)]);
      } else {
        const sum = v => Array.isArray(v) ? v.reduce((n, x) => n + Number(x || 0), 0) : 0;
        out.push([b.startX, b.startY], [b.startX + sum(b.colSizes), b.startY + sum(b.rowSizes)]);
      }
    }
  }
  return out.filter(p => p.every(Number.isFinite));
}

// 引脚的 rotation 是逆时针角，从连线端指向器件本体；文件 y 向下。
const inward = r => { const a = (r || 0) * Math.PI / 180; return [tidy(Math.cos(a)), tidy(-Math.sin(a))]; };

// 接线算法不返回“导线属于哪个网络”，在副本里给每根导线、每个电源符号挂一个单脚探针来问，避免另写一套。
function probe(docs, lib, points) {
  const sym = 'wb-probe-sym', key = (t, id) => `${t}\u0001${id}`;
  const make = (docType, uuid, list) => {
    const records = new Map(list.map(([type, id, body]) => [key(type, id), { type, id, body }]));
    return { docType, uuid, records, order: [...records.keys()] };
  };
  const symbol = make('SYMBOL', sym, [['PART', 'p', {}], ['PIN', 'n', { partId: 'p', x: 0, y: 0 }],
    ['ATTR', 'a', { parentId: 'n', key: 'Pin Number', value: '1' }]]);
  const pages = docs.map(doc => {
    if (doc.docType !== 'SCH_PAGE') return doc;
    const records = new Map(doc.records), order = [...doc.order];
    const put = (type, id, body) => { records.set(key(type, id), { type, id, body }); order.push(key(type, id)); };
    for (const p of points.filter(p => p.doc === doc)) {
      put('COMPONENT', p.name, { partId: 'p', x: p.at[0], y: p.at[1], rotation: 0, isMirror: false });
      put('ATTR', p.name + 'd', { parentId: p.name, key: 'Designator', value: p.name });
      put('ATTR', p.name + 's', { parentId: p.name, key: 'Symbol', value: sym });
    }
    return { ...doc, records, order };
  });
  return [...pages, symbol];
}

const options = { labelAlias: 'none', powerAlias: 'none' };

/** 把 .epro2 拆成记录流文本和文档。 */
export function openSheet(source) {
  const bytes = Buffer.isBuffer(source) ? source : fs.readFileSync(source);
  const project = openProject(bytes);
  const stream = readZipEntries(bytes).find(e => e.name === project.epruName).data().toString('utf8');
  return { bytes, project, stream };
}

/**
 * @param {Buffer|string} source .epro2 的字节或路径
 * @param {{page?: string}} [opts] page 是图页标题或 uuid，省略取第一页
 */
export function readSheet(source, opts = {}) {
  const { project, stream } = openSheet(source);
  return sheetOf(project, stream, opts);
}

export function sheetOf(project, stream, { page } = {}) {
  const all = project.docs.filter(d => d.docType === 'SCH_PAGE')
    .map((doc, i) => ({ doc, title: metaOf(doc).title || `第${i + 1}页`, z: Number(metaOf(doc).zIndex) || 0 }))
    .sort((a, b) => a.z - b.z);
  if (!all.length) throw Error('工程里没有原理图页');
  const now = page ? all.find(p => p.title === page) ?? all.find(p => p.doc.uuid === page) : all[0];
  if (!now) throw Error(`没有图页“${page}”，可选：${all.map(p => p.title).join('、')}`);
  // 网络在同一份原理图的各页之间连通；同一工程的其他板子不能混进来。
  const own = metaOf(now.doc).schematic;
  const docs = project.docs.filter(d => d.docType !== 'SCH_PAGE' || metaOf(d).schematic === own);
  const sch = readSchematic({ docs }, options);
  const pageIndex = docs.filter(d => d.docType === 'SCH_PAGE').indexOf(now.doc);
  const { symbols, devices } = sch.lib;

  const netOfPin = new Map();
  for (const n of sch.nets) for (const p of n.pins) netOfPin.set(p, n.name);
  const attrs = new Map();
  for (const a of liveRecords(now.doc, 'ATTR')) {
    if (!attrs.has(a.body.parentId)) attrs.set(a.body.parentId, []);
    attrs.get(a.body.parentId).push(a);
  }
  const attr = (id, key) => attrs.get(id)?.find(a => a.body.key === key)?.body;
  const comps = new Map(liveRecords(now.doc, 'COMPONENT').map(c => [c.id, c.body]));
  const boxOf = (symbol, body) => {
    const at = [Number(body.x), Number(body.y)];
    const b = symbol && bounds(symbolPoints(symbol.doc, body.partId).map(p => turn(p, body.rotation, body.isMirror)));
    return b ? [b[0] + at[0], b[1] + at[1], b[2] + at[0], b[3] + at[1]].map(tidy) : [...at, ...at];
  };
  const pinsOf = (symbol, partId) => (symbol?.parts.get(partId) ?? [...symbol?.parts.values() ?? []][0])?.pins ?? [];

  const parts = sch.parts.filter(p => p.page === pageIndex).map(p => {
    const c = comps.get(p.id), symbol = symbols.get(p.symbolUuid), source = pinsOf(symbol, p.partId);
    return { id: p.id, ref: p.ref, name: p.name, value: p.value ?? '', device: p.deviceUuid, symbol: p.symbolUuid,
      footprint: p.footprintUuid, code: p.lcsc ?? '', uid: p.uid ?? '',
      at: [Number(c.x), Number(c.y)], rot: Number(c.rotation) || 0, mirror: !!c.isMirror, box: boxOf(symbol, c),
      pins: p.pins.map((pin, i) => {
        const raw = source[i], record = raw && symbol.doc.records.get(`PIN\u0001${raw.id}`).body;
        const own = attr(`${p.id}-${raw?.id}`, 'NO_CONNECT')?.value;
        const base = raw && liveRecords(symbol.doc, 'ATTR').find(a => a.body.parentId === raw.id && a.body.key === 'NO_CONNECT')?.body.value;
        const [dx, dy] = turn(inward(record?.rotation), c.rotation, c.isMirror);
        return { num: pin.number, name: pin.name, at: pin.at.map(tidy), out: [-dx || 0, -dy || 0],
          net: netOfPin.get(`${p.ref}.${pin.number}`) ?? null, nc: isNc(own ?? base), id: raw?.id };
      }) };
  });
  // 图框的大小写在参数里，不在符号图形里。
  const frameBox = (id, body, device) => {
    const [w, h] = ['Width', 'Height'].map(k => Number(attr(id, k)?.value ?? device?.meta.attributes?.[k]));
    return w > 0 && h > 0 ? [body.x, body.y - h, body.x + w, body.y] : null;
  };
  const placed = new Set(parts.map(p => p.id));
  const powers = [], shorts = [];
  let area = null;
  for (const [id, body] of comps) {
    if (placed.has(id)) continue;
    const device = devices.get(attr(id, 'Device')?.value);
    const symbol = symbols.get(attr(id, 'Symbol')?.value ?? device?.meta.attributes?.Symbol);
    if (symbol?.meta.docType === 20) { area = frameBox(id, body, device) ?? boxOf(symbol, body); continue; }
    const pins = pinsOf(symbol, body.partId);
    const names = [attr(id, 'Global Net Name')?.value ?? device?.meta.attributes?.['Global Net Name'], attr(id, 'Name')?.value ?? device?.meta.attributes?.Name];
    const net = names[0] || (symbol?.meta.docType === 18 && names[1]) || '';
    const at = pins[0] ? turn([pins[0].x, pins[0].y], body.rotation, body.isMirror).map((v, i) => tidy(v + Number([body.x, body.y][i]))) : [body.x, body.y];
    const item = { id, net, at, rot: Number(body.rotation) || 0, mirror: !!body.isMirror, box: boxOf(symbol, body),
      device: attr(id, 'Device')?.value ?? null, symbol: symbol?.doc.uuid ?? null, name: device?.meta.title ?? '' };
    if (net && pins.length) powers.push(item);
    else if (pins.length) shorts.push(item);
  }
  const wires = liveRecords(now.doc, 'WIRE').map(w => ({ id: w.id, net: null, lines: [],
    labels: (attrs.get(w.id) ?? []).filter(a => a.body.key === 'NET' && a.body.value)
      .map(({ id, body: b }) => ({ id, net: b.value, at: b.x == null ? null : [b.x, b.y], rot: b.rotation || 0, align: b.align, shown: !!b.valueVisible })) }));
  const byId = new Map(wires.map(w => [w.id, w]));
  for (const { body: b } of liveRecords(now.doc, 'LINE')) byId.get(b.lineGroup)?.lines.push([b.startX, b.startY, b.endX, b.endY].map(Number));

  // 导线和电源符号落在哪个网络上
  const points = [...wires.filter(w => w.lines.length).map((w, i) => ({ item: w, at: w.lines[0].slice(0, 2), name: `wbprobe${i}w` })),
    ...powers.map((p, i) => ({ item: p, at: p.at, name: `wbprobe${i}p` }))].map(p => ({ ...p, doc: now.doc }));
  if (points.length) {
    const owner = new Map();
    for (const n of readSchematic({ docs: probe(docs, sch.lib, points) }, options).nets) {
      const pin = n.pins.find(p => netOfPin.has(p));
      for (const p of n.pins) owner.set(p, pin ? netOfPin.get(pin) : n.aliases[0] ?? null);
    }
    for (const p of points) p.item.net = owner.get(p.name + '.1') ?? null;
  }
  return { page: now.title, pageId: now.doc.uuid, pages: all.map(p => p.title), stream, area, parts, powers, wires, shorts,
    texts: liveRecords(now.doc, 'TEXT').map(({ id, body: b }) => ({ id, text: b.value, at: [b.x, b.y], rot: b.rotation || 0, size: b.fontSize, color: b.color, align: b.align })),
    frames: liveRecords(now.doc, 'RECT').map(({ id, body: b }) => ({ id, box: bounds([[b.dotX1, b.dotY1], [b.dotX2, b.dotY2]]), color: b.strokeColor })),
    nets: Object.fromEntries(sch.nets.map(n => [n.name, n.pins])), warnings: sch.warnings };
}

const isNc = v => !!v && !/^(no|false|0)$/i.test(String(v));
