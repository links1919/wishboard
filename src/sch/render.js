// 把原理图的一页画成 SVG。坐标就是工程文件原值（页面上方是负 y），不翻转。
// 器件变换和 src/import/schematic.js 一致：先转（-rotation），再按图纸竖轴镜像，再平移。
import { openProject } from '../import/project.js';
import { parseEpru, liveRecords } from '../import/epru.js';
import { indexLibraries } from '../import/schematic.js';
import { onLine, readSheet } from './sheet.js';

const FONT = 9;
const num = (v, d = 0) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? d : Number(v));
const clean = (v) => (v === null || v === undefined ? '' : String(v));
const r2 = (v) => Math.round(v * 100) / 100;
const esc = (s) => clean(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const color = (c, d) => (/^#[0-9a-f]{3,8}$/i.test(c || '') ? c : d);

/** 器件局部坐标的线性部分。 */
function linear(rot, mirror) {
  const t = (-num(rot) * Math.PI) / 180;
  const c = Math.round(Math.cos(t) * 1e9) / 1e9; const s = Math.round(Math.sin(t) * 1e9) / 1e9;
  return (x, y) => [(mirror ? -1 : 1) * (x * c - y * s), x * s + y * c];
}
function placer(body) {
  const m = linear(body.rotation, body.isMirror);
  const f = (x, y) => { const [a, b] = m(x, y); return [r2(num(body.x) + a), r2(num(body.y) + b)]; };
  f.m = m;
  return f;
}

export function boxOf(points) {
  const xs = points.map((p) => p[0]); const ys = points.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}
const union = (boxes) => (boxes.length ? boxOf(boxes.flatMap((b) => [[b[0], b[1]], [b[2], b[3]]])) : null);

/**
 * 一段文字。angle 是看起来逆时针的角度，align 是 LEFT_BOTTOM 这类。m 是所属器件的线性变换：
 * 器件转了、镜像了以后文字仍然保持正着读，对齐方向跟着换。
 */
function textItem(value, at, { angle = 0, align, size = FONT, fill = '#111', m, cls = '' } = {}) {
  let [h, v] = clean(align || 'LEFT_BOTTOM').split('_');
  if (v === undefined) v = 'BOTTOM';
  const a = (num(angle) * Math.PI) / 180;
  let u = [Math.cos(a), -Math.sin(a)];
  let up = [u[1], -u[0]];
  if (m) { u = m(...u); up = m(...up); }
  if (u[0] < -1e-6 || (Math.abs(u[0]) <= 1e-6 && u[1] > 0)) { u = [-u[0], -u[1]]; h = h === 'LEFT' ? 'RIGHT' : h === 'RIGHT' ? 'LEFT' : h; }
  if (up[0] * u[1] + up[1] * -u[0] < 0) v = v === 'TOP' ? 'BOTTOM' : v === 'BOTTOM' ? 'TOP' : v;
  const deg = r2((Math.atan2(u[1], u[0]) * 180) / Math.PI);
  const s = clean(value);
  const w = [...s].reduce((n, c) => n + (c.charCodeAt(0) > 255 ? 1 : 0.58), 0) * size;
  const x0 = h === 'RIGHT' ? -w : h === 'CENTER' ? -w / 2 : 0;
  const base = v === 'TOP' ? size * 0.8 : v === 'MIDDLE' ? size * 0.35 : -size * 0.18;
  const cos = u[0]; const sin = u[1];
  const box = boxOf([[x0, base - size * 0.75], [x0 + w, base - size * 0.75], [x0 + w, base + size * 0.15], [x0, base + size * 0.15]]
    .map(([x, y]) => [at[0] + x * cos - y * sin, at[1] + x * sin + y * cos]));
  const anchor = h === 'RIGHT' ? 'end' : h === 'CENTER' ? 'middle' : 'start';
  const svg = `<text transform="translate(${r2(at[0])} ${r2(at[1])})${deg ? ` rotate(${deg})` : ''}" y="${r2(base)}" font-size="${size}" text-anchor="${anchor}" fill="${fill}"${cls ? ` class="${cls}"` : ''}>${esc(s)}</text>`;
  return { svg, box, value: s };
}

const line = (pts, { stroke, width = 1, fill = 'none', closed = false }) =>
  `<${closed ? 'polygon' : 'polyline'} points="${pts.map((p) => `${p[0]},${p[1]}`).join(' ')}" fill="${fill}" stroke="${stroke}" stroke-width="${width}" stroke-linejoin="round" stroke-linecap="round"/>`;

/** 过三点的圆弧路径。 */
function arcPath(a, b, c) {
  const d = 2 * (a[0] * (b[1] - c[1]) + b[0] * (c[1] - a[1]) + c[0] * (a[1] - b[1]));
  if (Math.abs(d) < 1e-9) return `M${a} L${c}`;
  const sq = (p) => p[0] * p[0] + p[1] * p[1];
  const ox = (sq(a) * (b[1] - c[1]) + sq(b) * (c[1] - a[1]) + sq(c) * (a[1] - b[1])) / d;
  const oy = (sq(a) * (c[0] - b[0]) + sq(b) * (a[0] - c[0]) + sq(c) * (b[0] - a[0])) / d;
  const r = r2(Math.hypot(a[0] - ox, a[1] - oy));
  const turn = (p) => (Math.atan2(p[1] - oy, p[0] - ox) - Math.atan2(a[1] - oy, a[0] - ox) + 4 * Math.PI) % (2 * Math.PI);
  const cw = turn(b) < turn(c);
  const span = cw ? turn(c) : 2 * Math.PI - turn(c);
  return `M${a} A${r} ${r} 0 ${span > Math.PI ? 1 : 0} ${cw ? 1 : 0} ${c}`;
}

/** 符号里的图形（不含引脚和属性）放到图纸上。 */
function shapes(records, place) {
  const out = []; const pts = [];
  const stroke = (b) => color(b.strokeColor, '#8b1a1a');
  const fill = (b) => color(b.fillColor, 'none');
  for (const { type, body: b } of records) {
    let svg = null; let p = null;
    if (type === 'RECT') {
      const x1 = num(b.dotX1); const y1 = num(b.dotY1); const x2 = num(b.dotX2); const y2 = num(b.dotY2);
      const spin = linear(b.rotation, false);
      p = [[x1, y1], [x2, y1], [x2, y2], [x1, y2]].map(([x, y]) => { const [a, c] = spin(x - x1, y - y1); return place(x1 + a, y1 + c); });
      svg = line(p, { stroke: stroke(b), fill: fill(b), closed: true });
    } else if (type === 'POLY') {
      const raw = b.points || [];
      p = (typeof raw[0] === 'number' ? raw.reduce((l, v, i) => (i % 2 ? l : [...l, [v, raw[i + 1]]]), []) : raw.map((q) => [q.x, q.y])).map(([x, y]) => place(x, y));
      if (p.length) svg = line(p, { stroke: stroke(b), fill: fill(b), closed: !!b.closed });
    } else if (type === 'CIRCLE' || type === 'ELLIPSE') {
      const c = place(num(b.centerX), num(b.centerY));
      let rx = Math.abs(num(b.radius ?? b.radiusX)); let ry = Math.abs(num(b.radius ?? b.radiusY));
      if (Math.abs(place.m(1, 0)[1]) > 0.5) [rx, ry] = [ry, rx];
      p = [[c[0] - rx, c[1] - ry], [c[0] + rx, c[1] + ry]];
      svg = `<ellipse cx="${c[0]}" cy="${c[1]}" rx="${rx}" ry="${ry}" fill="${fill(b)}" stroke="${stroke(b)}"/>`;
    } else if (type === 'ARC') {
      p = [[b.startX, b.startY], [b.referX, b.referY], [b.endX, b.endY]].map(([x, y]) => place(num(x), num(y)));
      svg = `<path d="${arcPath(...p)}" fill="${fill(b)}" stroke="${stroke(b)}"/>`;
    } else if (type === 'BEZIER') {
      const c = b.controls || b.points || [];
      p = (typeof c[0] === 'number' ? c.reduce((l, v, i) => (i % 2 ? l : [...l, [v, c[i + 1]]]), []) : c.map((q) => [q.x, q.y])).map(([x, y]) => place(x, y));
      if (p.length > 1) svg = `<path d="M${p[0]} C${p.slice(1).join(' ')}" fill="none" stroke="${stroke(b)}"/>`;
    } else if (type === 'TEXT') {
      const t = textItem(b.value, place(num(b.x), num(b.y)), { angle: b.rotation, align: b.align, size: num(b.fontSize, FONT), fill: color(b.color, '#333'), m: place.m });
      out.push(t.svg); pts.push([t.box[0], t.box[1]], [t.box[2], t.box[3]]);
      continue;
    }
    if (svg) { out.push(svg); pts.push(...p); }
  }
  return { svg: out.join(''), pts };
}

function attrMap(doc) {
  const by = new Map();
  for (const a of liveRecords(doc, 'ATTR')) {
    if (!by.has(a.body.parentId)) by.set(a.body.parentId, new Map());
    by.get(a.body.parentId).set(a.body.key, a.body);
  }
  return by;
}

/** 图纸一页里所有要画的东西（带包围框），check 也用它查文字压字。pageId 取 readSheet 的 pageId，图页可以没有标题。 */
export function layout(docs, pageId) {
  const lib = indexLibraries(docs);
  const page = docs.find((d) => d.docType === 'SCH_PAGE' && d.uuid === pageId);
  if (!page) throw Error('工程里没有这个图页');
  const attrs = attrMap(page);
  const symCache = new Map();
  const symbolOf = (uuid) => {
    if (!symCache.has(uuid)) {
      const sym = lib.symbols.get(uuid);
      symCache.set(uuid, sym ? {
        sym, attrs: attrMap(sym.doc),
        records: sym.doc.order.map((k) => sym.doc.records.get(k)).filter((r) => r.body),
        partBox: new Map(liveRecords(sym.doc, 'PART').map((p) => [p.id, p.body.BBOX]))
      } : null);
    }
    return symCache.get(uuid);
  };
  const parts = []; const powers = []; const frames = []; const pinEnds = [];

  for (const c of liveRecords(page, 'COMPONENT')) {
    const at = attrs.get(c.id) || new Map();
    const val = (k) => at.get(k)?.value;
    const dev = lib.devices.get(val('Device'));
    const devAttrs = dev?.meta.attributes || {};
    const get = (k) => val(k) ?? devAttrs[k];
    const S = symbolOf(get('Symbol'));
    const symType = S?.sym.meta.docType;
    const ref = clean(val('Designator'));
    const place = placer(c.body);
    const partId = S && (S.sym.parts.has(c.body.partId) ? c.body.partId : [...S.sym.parts.keys()][0]);
    if (symType === 20) {
      // 图框只画外框：尺寸记在实例属性上（符号的 BBOX 只包住标题栏）
      const w = num(val('Width')); const h = num(val('Height'));
      if (w && h) frames.push({ box: [num(c.body.x), num(c.body.y) - h, num(c.body.x) + w, num(c.body.y)] });
      continue;
    }
    const mine = S ? S.records.filter((r) => !r.body.partId || r.body.partId === partId) : [];
    const body = shapes(mine.filter((r) => r.type !== 'PIN' && r.type !== 'ATTR'), place);
    const pinSvg = []; const texts = []; const pinPts = []; const pins = [];
    for (const r of mine) {
      if (r.type !== 'PIN') continue;
      const p = r.body;
      const a = (num(p.rotation) * Math.PI) / 180;
      const end = place(num(p.x), num(p.y));
      const inner = place(num(p.x) + Math.cos(a) * num(p.length), num(p.y) - Math.sin(a) * num(p.length));
      const own = S.attrs.get(r.id) || new Map();
      const pin = { num: clean(own.get('Pin Number')?.value), at: end };
      pins.push(pin);
      pinEnds.push(end);
      pinPts.push(end, inner);
      if (p.display === false) continue;
      pinSvg.push(line([end, inner], { stroke: '#8b1a1a' }));
      if (/INVERTED/.test(p.pinShape || '')) pinSvg.push(`<circle cx="${r2(inner[0] + (end[0] - inner[0]) * 0.2)}" cy="${r2(inner[1] + (end[1] - inner[1]) * 0.2)}" r="2" fill="#fff" stroke="#8b1a1a"/>`);
      for (const [key, fill] of [['Pin Number', '#8b1a1a'], ['Pin Name', '#0f4c5c']]) {
        const t = own.get(key);
        if (!t?.valueVisible || t.x === null || t.x === undefined || !clean(t.value)) continue;
        texts.push({ ...textItem(t.value, place(num(t.x), num(t.y)), { angle: t.rotation, align: t.align, size: num(t.fontSize, key === 'Pin Name' ? 8.5 : 8), fill, m: place.m }), pin: true });
      }
    }
    // 实例属性：有坐标且设为显示的才画
    const shown = (key) => (get(key) === undefined ? '' : clean(get(key)).replace(/=\{([^}]+)\}/g, (_, k) => clean(get(k))));
    for (const [key, a] of at) {
      if (!(a.keyVisible || a.valueVisible) || a.x === null || a.x === undefined) continue;
      const v = shown(key);
      const s = a.keyVisible ? (a.valueVisible ? `${key}:${v}` : key) : v;
      if (!s) continue;
      texts.push({ ...textItem(s, [num(a.x), num(a.y)], { angle: a.rotation, align: a.align, size: num(a.fontSize, FONT), fill: key === 'Designator' ? '#0b3d91' : '#111' }), key });
    }
    const global = clean(get('Global Net Name')) || (symType === 18 ? clean(get('Name')) : '');
    if (!ref && global) {
      // 电源、地符号的名字位置记在符号里，实例上通常没有坐标
      const own = at.get('Global Net Name');
      const t = S?.attrs.get('')?.get('Global Net Name');
      if ((own?.x === null || own?.x === undefined) && t?.valueVisible && t.x !== null) {
        texts.push({ ...textItem(global, place(num(t.x), num(t.y)), { angle: t.rotation, align: t.align, size: num(t.fontSize, FONT), m: place.m }), key: 'Global Net Name' });
      }
    }
    const all = [...body.pts, ...pinPts];
    if (!all.length) all.push([num(c.body.x), num(c.body.y)]);
    const item = { id: c.id, ref, at: [num(c.body.x), num(c.body.y)], body: body.pts.length ? boxOf(body.pts) : boxOf(all), box: boxOf(all), svg: body.svg + pinSvg.join(''), texts, pins };
    if (ref) parts.push(item); else if (global) powers.push({ ...item, net: global }); else parts.push(item);
  }

  const wireIds = new Set(liveRecords(page, 'WIRE').map((w) => w.id));
  const byWire = new Map([...wireIds].map((id) => [id, { id, net: '', lines: [], labels: [] }]));
  for (const { body: l } of liveRecords(page, 'LINE')) byWire.get(l.lineGroup)?.lines.push([num(l.startX), num(l.startY), num(l.endX), num(l.endY)]);
  for (const w of byWire.values()) {
    const a = attrs.get(w.id)?.get('NET');
    if (!a) continue;
    w.net = clean(a.value);
    if (w.net && (a.valueVisible || a.keyVisible) && a.x !== null && a.x !== undefined) {
      w.labels.push(textItem(w.net, [num(a.x), num(a.y)], { angle: a.rotation, align: a.align, size: num(a.fontSize, FONT), fill: '#0b3d91' }));
    }
  }
  const wires = [...byWire.values()].filter((w) => w.lines.length);

  const rects = liveRecords(page, 'RECT').map(({ body }) => shapes([{ type: 'RECT', body: { ...body, strokeColor: body.strokeColor || '#9a6a6a' } }], placer({})));
  const others = shapes(page.order.map((k) => page.records.get(k)).filter((r) => r.body && ['POLY', 'CIRCLE', 'ELLIPSE', 'ARC', 'BEZIER'].includes(r.type)), placer({}));
  const texts = liveRecords(page, 'TEXT').map(({ body: t }) => textItem(t.value, [num(t.x), num(t.y)], { angle: t.rotation, align: t.align, size: num(t.fontSize, FONT), fill: color(t.color, '#333') }));

  return { parts, powers, frames, wires, rects, others, texts, junctions: junctions(wires, pinEnds) };
}

/** 三个以上方向汇合的点画圆点（线段穿过某点算两个方向，引脚算一个）。 */
function junctions(wires, pinEnds) {
  const segs = wires.flatMap((w) => w.lines.map((l) => ({ l, w })));
  const points = new Map();
  for (const { l, w } of segs) for (const p of [[l[0], l[1]], [l[2], l[3]]]) points.set(p.join(), { p, net: w.net });
  const pinAt = new Set(pinEnds.map((p) => p.join()));
  const out = [];
  for (const [key, { p, net }] of points) {
    const dirs = new Set();
    for (const { l: [x1, y1, x2, y2] } of segs) {
      const cross = (x2 - x1) * (p[1] - y1) - (y2 - y1) * (p[0] - x1);
      if (Math.abs(cross) > 0.01 || p[0] < Math.min(x1, x2) - 0.01 || p[0] > Math.max(x1, x2) + 0.01 || p[1] < Math.min(y1, y2) - 0.01 || p[1] > Math.max(y1, y2) + 0.01) continue;
      for (const q of [[x1, y1], [x2, y2]]) if (Math.hypot(q[0] - p[0], q[1] - p[1]) > 0.01) dirs.add(Math.round(Math.atan2(q[1] - p[1], q[0] - p[0]) * 100));
    }
    if (dirs.size + (pinAt.has(key) ? 1 : 0) >= 3) out.push({ at: p, net });
  }
  return out;
}

const docsOf = (source) => (typeof source === 'object' && !Buffer.isBuffer(source) && source.stream ? parseEpru(source.stream).docs : openProject(source).docs);

const COLORS = { added: '#16a34a', changed: '#ea580c', removed: '#dc2626' };
const tint = (svg, c) => svg.replace(/stroke="(?!none)[^"]*"/g, `stroke="${c}"`).replace(/(<text[^>]*?) fill="[^"]*"/g, `$1 fill="${c}"`);
const halo = (b, c, dashed) => `<rect x="${b[0] - 4}" y="${b[1] - 4}" width="${b[2] - b[0] + 8}" height="${b[3] - b[1] + 8}" fill="${c}" fill-opacity="0.08" stroke="${c}" stroke-width="1.2"${dashed ? ' stroke-dasharray="5 3"' : ''}/>`;

const lineSvg = (l, stroke, extra = '') => `<line x1="${l[0]}" y1="${l[1]}" x2="${l[2]}" y2="${l[3]}" stroke="${stroke}" stroke-width="1.2" stroke-linecap="round"${extra}/>`;

/** 画过的导线、网名和电源符号，用来认出哪些是新画的。线段加了接点会断成几段，按经过的格点比。 */
function drawnIn(L) {
  const lines = L.wires.flatMap((w) => w.lines);
  const points = ([x1, y1, x2, y2]) => { const n = Math.max(1, Math.ceil(Math.hypot(x2 - x1, y2 - y1) / 5)); return Array.from({ length: n + 1 }, (_, i) => [x1 + (x2 - x1) * i / n, y1 + (y2 - y1) * i / n]); };
  const labels = new Set(L.wires.flatMap((w) => w.labels.map((t) => t.value + t.box)));
  const powers = new Set(L.powers.map((p) => p.net + p.at));
  return { line: (l) => points(l).every((p) => lines.some((o) => onLine(p, o))), label: (t) => labels.has(t.value + t.box), power: (p) => powers.has(p.net + p.at) };
}

/**
 * @param {Buffer|string} source .epro2
 * @param {{page?:string, mark?:{added?:string[],changed?:string[],removed?:string[]}, before?:Buffer|string}} opts
 *   mark 里是位号或网络名；removed 的东西从 before（改前工程）里取，用红色虚线叠上去。
 */
export function renderSheet(source, { page, mark = {}, before } = {}) {
  const sheet = readSheet(source, { page });
  const L = layout(docsOf(source), sheet.pageId);
  const netOf = new Map(sheet.wires.map((w) => [w.id, w.net]));
  for (const w of L.wires) w.net = netOf.get(w.id) || w.net;
  const marks = new Map();
  for (const kind of ['changed', 'added']) for (const name of mark[kind] || []) marks.set(name, COLORS[kind]);
  // 有改前的图时，线和电源符号按有没有画过来标。电源和地到处都是，多接一个引脚不把整个网络标成改动。
  let old = before === undefined ? null : readSheet(before);
  if (old?.pages.includes(sheet.page)) old = readSheet(before, { page: sheet.page });
  const B = old && layout(docsOf(before), old.pageId);
  const was = B && drawnIn(B);
  if (was) for (const p of L.powers) marks.delete(p.net);

  const under = []; const body = [];
  const part = (p, attr) => {
    const c = marks.get(p.ref);
    const inner = p.svg + p.texts.map((t) => t.svg).join('');
    if (c) under.push(halo(p.box, c));
    body.push(`<g ${attr}>${c ? tint(inner, c) : inner}</g>`);
  };
  for (const r of L.rects) body.push(r.svg);
  body.push(L.others.svg, ...L.texts.map((t) => t.svg));
  for (const w of L.wires) {
    const c = marks.get(w.net);
    const strong = (svg, k) => (k ? tint(svg, k).replace(/stroke-width="1.2"/g, 'stroke-width="2.4"') : svg);
    const inner = w.lines.map((l) => strong(lineSvg(l, '#1d4f91'), was && !was.line(l) ? COLORS.added : c)).join('')
      + w.labels.map((t) => strong(t.svg, was && !was.label(t) ? COLORS.added : c)).join('');
    body.push(`<g data-net="${esc(w.net)}" data-wire="${esc(w.id)}">${inner}</g>`);
  }
  for (const j of L.junctions) {
    const net = L.wires.find((w) => w.net === j.net)?.net ?? j.net;
    body.push(`<circle cx="${j.at[0]}" cy="${j.at[1]}" r="2.2" fill="${was && !was.line([...j.at, ...j.at]) ? COLORS.added : marks.get(net) || '#1d4f91'}"/>`);
  }
  for (const p of L.parts) part(p, `data-ref="${esc(p.ref)}"`);
  for (const p of L.powers) {
    const c = was && !was.power(p) ? COLORS.added : marks.get(p.net);
    const inner = p.svg + p.texts.map((t) => t.svg).join('');
    body.push(`<g data-net="${esc(p.net)}" data-power="${esc(p.id)}">${c ? tint(inner, c) : inner}</g>`);
  }
  for (const p of sheet.parts) {
    for (const pin of p.pins) {
      if (!pin.nc) continue;
      const [x, y] = pin.at;
      body.push(`<path d="M${x - 3} ${y - 3} L${x + 3} ${y + 3} M${x - 3} ${y + 3} L${x + 3} ${y - 3}" stroke="#444" stroke-width="1"/>`);
    }
  }

  const boxes = [...L.rects, L.others].filter((r) => r.pts.length).map((r) => boxOf(r.pts));
  const items = [...L.parts, ...L.powers];
  boxes.push(...items.map((p) => p.box), ...items.flatMap((p) => p.texts.map((t) => t.box)), ...L.texts.map((t) => t.box),
    ...L.wires.flatMap((w) => [...w.lines.map((l) => boxOf([[l[0], l[1]], [l[2], l[3]]])), ...w.labels.map((t) => t.box)]));

  // 删掉的东西：取改前那张图里的样子
  if (B) {
    const gone = new Set(mark.removed);
    const now = drawnIn(L);
    const oldNet = new Map(old.wires.map((w) => [w.id, w.net]));
    const red = COLORS.removed;
    for (const p of B.parts) {
      if (!gone.has(p.ref)) continue;
      body.push(`<g data-removed="${esc(p.ref)}" stroke-dasharray="4 2">${halo(p.box, red, true)}${tint(p.svg + p.texts.map((t) => t.svg).join(''), red)}</g>`);
      boxes.push(p.box);
    }
    for (const w of B.wires) {
      const lines = w.lines.filter((l) => !now.line(l));
      const labels = w.labels.filter((t) => !now.label(t));
      if (!lines.length && !labels.length) continue;
      body.push(`<g data-removed="${esc(oldNet.get(w.id) || w.net)}">${tint(lines.map((l) => lineSvg(l, red, ' stroke-dasharray="5 3"')).join('') + labels.map((t) => t.svg).join(''), red)}</g>`);
      boxes.push(...lines.map((l) => boxOf([[l[0], l[1]], [l[2], l[3]]])), ...labels.map((t) => t.box));
    }
    for (const p of B.powers) {
      if (now.power(p)) continue;
      body.push(`<g data-removed="${esc(p.net)}" stroke-dasharray="4 2">${tint(p.svg + p.texts.map((t) => t.svg).join(''), red)}</g>`);
      boxes.push(p.box);
    }
  }

  const content = (boxes.length ? union(boxes) : union(L.frames.map((f) => f.box))) || [0, -600, 800, 0];
  const M = 40;
  const x1 = Math.floor((content[0] - M) / 10) * 10; const y1 = Math.floor((content[1] - M) / 10) * 10;
  const x2 = Math.ceil((content[2] + M) / 10) * 10; const y2 = Math.ceil((content[3] + M) / 10) * 10;
  const w = x2 - x1; const h = y2 - y1;
  const scale = Math.max(1, Math.min(4, 2400 / Math.max(w, h)));
  const grid = [];
  const tick = (x, y, v, anchor = 'middle') => `<text x="${x}" y="${y}" font-size="8" fill="#888" text-anchor="${anchor}">${v}</text>`;
  for (let x = Math.ceil(x1 / 100) * 100; x <= x2; x += 100) {
    grid.push(`<line x1="${x}" y1="${y1}" x2="${x}" y2="${y2}" stroke="#e4e4e4" stroke-width="0.6"/>`);
    if (x > x1 + 15 && x < x2 - 15) grid.push(tick(x, y1 + 9, x), tick(x, y2 - 3, x));
  }
  for (let y = Math.ceil(y1 / 100) * 100; y <= y2; y += 100) {
    grid.push(`<line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="#e4e4e4" stroke-width="0.6"/>`);
    if (y > y1 + 12 && y < y2 - 12) grid.push(tick(x1 + 2, y - 2, y, 'start'), tick(x2 - 2, y - 2, y, 'end'));
  }
  const frame = L.frames.map((f) => `<rect x="${f.box[0]}" y="${f.box[1]}" width="${f.box[2] - f.box[0]}" height="${f.box[3] - f.box[1]}" fill="none" stroke="#999" stroke-width="1.5"/>`);
  const width = Math.round(w * scale); const height = Math.round(h * scale);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${x1} ${y1} ${w} ${h}" font-family="Arial, 'Microsoft YaHei', sans-serif">`
    + `<rect x="${x1}" y="${y1}" width="${w}" height="${h}" fill="#fff"/>${grid.join('')}${frame.join('')}${under.join('')}${body.join('\n')}</svg>`;
  return { svg, width, height };
}
