// 从 SCH_PAGE 读出器件和网表。
//
// 器件：COMPONENT 记录 + ATTR（Designator、Value、Unique ID、Device、Symbol …，实例属性覆盖 DEVICE 文档 META.attributes 的默认值）。
// 符号：SYMBOL 文档里的 PIN（x、y 是引脚的连线端点，单位 10 mil）+ 引脚属性 Pin Number、Pin Name。
// 网表：导线（WIRE + LINE，lineGroup 指向 WIRE）、导线上的网络标签（ATTR NET，parentId 指向 WIRE）、电源符号/网络标识
//       （没有位号、带 Global Net Name 的器件）。同一连通块上有多个名字时，名字互为别名，合成一个网络。
// 连通规则：
//   - 同一个 WIRE 的全部线段连通；
//   - 一条线段的端点落在另一条线段上（端点或中间）→ 两根导线连通；
//   - 引脚端点落在线段上（端点或中间）、或与另一个引脚端点重合 → 引脚接入该导线；
//   - 同名（标签或电源符号）的连通块合并（单页原理图里标签全局有效）。
// 原理图先顺时针旋转，再在图纸轴上镜像，最后平移（区别于 PCB 背面封装）。
import { liveRecords } from './epru.js';

const keyOf = (p) => `${Math.round(p[0] * 100) / 100},${Math.round(p[1] * 100) / 100}`;
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

function rotPoint(x, y, deg) {
  const d = ((Number(deg) || 0) % 360 + 360) % 360;
  if (d === 0) return [x, y];
  if (d === 90) return [-y, x];
  if (d === 180) return [-x, -y];
  if (d === 270) return [y, -x];
  const t = (d * Math.PI) / 180;
  return [x * Math.cos(t) - y * Math.sin(t), x * Math.sin(t) + y * Math.cos(t)];
}

/** 点 p 是否落在线段 a-b 上（含端点），容差 tol。 */
function onSegment(p, a, b, tol = 0.01) {
  const abx = b[0] - a[0]; const aby = b[1] - a[1];
  const len2 = abx * abx + aby * aby;
  if (len2 < 1e-12) return Math.hypot(p[0] - a[0], p[1] - a[1]) <= tol;
  let t = ((p[0] - a[0]) * abx + (p[1] - a[1]) * aby) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p[0] - (a[0] + t * abx), p[1] - (a[1] + t * aby)) <= tol;
}

class UnionFind {
  constructor() { this.p = new Map(); }
  find(x) {
    if (!this.p.has(x)) this.p.set(x, x);
    let r = x;
    while (this.p.get(r) !== r) r = this.p.get(r);
    let c = x;
    while (this.p.get(c) !== r) { const n = this.p.get(c); this.p.set(c, r); c = n; }
    return r;
  }
  union(a, b) { const ra = this.find(a); const rb = this.find(b); if (ra !== rb) this.p.set(ra, rb); }
}

/** 所有 DEVICE / SYMBOL 文档的索引。 */
export function indexLibraries(docs) {
  const devices = new Map();
  const symbols = new Map();
  const footprints = new Map();
  for (const d of docs) {
    if (d.docType === 'DEVICE') {
      const m = d.records.get('META\u0001META');
      devices.set(d.uuid, { doc: d, meta: m && m.body ? m.body : {} });
    } else if (d.docType === 'SYMBOL') {
      const parts = new Map();
      for (const p of liveRecords(d, 'PART')) parts.set(p.id, { id: p.id, pins: [] });
      const attrsBy = new Map();
      for (const a of liveRecords(d, 'ATTR')) { if (!attrsBy.has(a.body.parentId)) attrsBy.set(a.body.parentId, {}); attrsBy.get(a.body.parentId)[a.body.key] = a.body.value; }
      for (const p of liveRecords(d, 'PIN')) {
        const at = attrsBy.get(p.id) || {};
        const part = parts.get(p.body.partId) || (parts.set(p.body.partId, { id: p.body.partId, pins: [] }), parts.get(p.body.partId));
        part.pins.push({ id: p.id, x: Number(p.body.x), y: Number(p.body.y), number: at['Pin Number'] === undefined || at['Pin Number'] === null ? '' : String(at['Pin Number']), name: at['Pin Name'] ?? '' });
      }
      const m = d.records.get('META\u0001META');
      symbols.set(d.uuid, { doc: d, meta: m && m.body ? m.body : {}, parts });
    } else if (d.docType === 'FOOTPRINT') footprints.set(d.uuid, d);
  }
  return { devices, symbols, footprints };
}

/** 通用的电源轨名字：符号上写成这个名字，具体是多少伏要看符号本身（Power-5V）。 */
const GENERIC_RAIL = /^(VCC|VDD)$/i;

const clean = (v) => (v === undefined || v === null ? '' : String(v));

/**
 * 嘉立创给器件和导线的序号：同一页里同类对象按文件顺序数，ELE_PLACEHOLDER 说明该跳过几个。
 * 在客户端里画的图序号恰好等于编号（e228 是 228）；删过、改过或别处生成的图就不一定，所以要数。
 */
function clientSerials(page) {
  const count = {}, serial = new Map();
  for (const key of page.order) {
    const r = page.records.get(key);
    if (!r?.body) continue;
    if (r.type === 'ELE_PLACEHOLDER') count[r.body.dataType] = (count[r.body.dataType] || 0) + (Number(r.body.max) || 0);
    else serial.set(r.id, count[r.type] = (count[r.type] || 0) + 1);
  }
  return serial;
}

/**
 * 读原理图。
 * @returns {{parts: object[], nets: object[], warnings: string[], stats: object}}
 *   parts：{ ref, id（COMPONENT 记录 id）, position（page、x、y）, name（器件名）, deviceUuid, footprintUuid, value, lcsc, uid, symbolUuid, partId, attrs, pins: [{number, name, at}] }
 *   nets：{ name, aliases: [名字…], pins: ["ref.pin"…]（排序） }
 */
export function readSchematic(project, opts = {}) {
  const warnings = [];
  // 网表推断（默认都开，可以关掉；推断了什么写进返回值的 inference，导入报告里列出来）：
  //   labelAlias 'slash'：名字含 "/" 的标签（T2/P1.0）和只写其中一段的标签（P1.0）当同一个网络；
  //   powerAlias 'flag'：电源符号用的是“具体电压”的器件（Power-5V），实例上的名字却改成了通用的 VCC/VDD，这个 VCC 就是那个电压。
  const labelAlias = opts.labelAlias === 'none' ? 'none' : 'slash';
  const powerAlias = opts.powerAlias === 'none' ? 'none' : 'flag';
  const inference = { labelAlias: [], powerAlias: [] };
  const powerPairs = [];
  const lib = indexLibraries(project.docs);
  const pages = project.docs.filter((d) => d.docType === 'SCH_PAGE');
  if (!pages.length) return { parts: [], nets: [], warnings: ['工程里没有 SCH_PAGE 文档，没有原理图可读'], stats: { pages: 0 }, lib, inference };
  const parts = [];
  const uf = new UnionFind();
  const wireNames = new Map(); // 导线节点 → [名字…]
  const wires = []; // { node, page, id }
  const symNames = []; // 电源符号：{ node, name, kind }
  const powerNets = {}; // 电源符号名 → "up"（Power-*）或 "down"（Ground-*）
  const stats = { pages: pages.length, wires: 0, segments: 0, labels: 0, powerSymbols: 0, tJunctions: 0, pinOnWireInterior: 0, pinsTotal: 0, pinsConnected: 0 };
  const pageSegs = [];
  const pinPoints = []; // { node, at, ref, number }
  for (const [pi, page] of pages.entries()) {
    const attrsBy = new Map();
    for (const a of liveRecords(page, 'ATTR')) { if (!attrsBy.has(a.body.parentId)) attrsBy.set(a.body.parentId, {}); attrsBy.get(a.body.parentId)[a.body.key] = a.body.value; }
    // 导线
    const wireIds = new Set(liveRecords(page, 'WIRE').map((w) => w.id));
    const segs = [];
    for (const l of liveRecords(page, 'LINE')) {
      const g = l.body.lineGroup;
      if (!g || !wireIds.has(g)) continue;
      segs.push({ wire: `p${pi}:${g}`, a: [Number(l.body.startX), Number(l.body.startY)], b: [Number(l.body.endX), Number(l.body.endY)] });
    }
    stats.wires += wireIds.size; stats.segments += segs.length;
    for (const s of segs) uf.find(s.wire);
    const serial = clientSerials(page);
    for (const w of wireIds) { uf.find(`p${pi}:${w}`); wires.push({ node: `p${pi}:${w}`, page: pi, id: w, serial: serial.get(w) }); }
    for (const [pid, at] of attrsBy) {
      // 空 NET 是未命名导线；否则汇总时多个不同网络都会叫空串，建模时引脚会丢成 NC。
      if (clean(at.NET) && wireIds.has(pid)) {
        const node = `p${pi}:${pid}`;
        if (!wireNames.has(node)) wireNames.set(node, []);
        wireNames.get(node).push(clean(at.NET));
        stats.labels += 1;
      }
    }
    // 元件
    for (const c of liveRecords(page, 'COMPONENT')) {
      const at = attrsBy.get(c.id) || {};
      const dev = lib.devices.get(at.Device);
      const devAttrs = dev ? (dev.meta.attributes || {}) : {};
      const symUuid = at.Symbol || devAttrs.Symbol; const sym = lib.symbols.get(symUuid);
      const designator = clean(at.Designator);
      // SYMBOL.META.docType 区分网络标识、短接和普通无位号图形，不能见 Name 就合网。
      const symbolType = sym?.meta.docType;
      const flagName = symbolType === 18 ? clean(at.Name) || clean(devAttrs.Name) : '';
      const globalName = clean(at['Global Net Name'] ?? devAttrs['Global Net Name']) || flagName;
      const symPart = sym ? (sym.parts.get(c.body.partId) || [...sym.parts.values()][0]) : null;
      const place = (pin) => {
        const [rx, ry] = rotPoint(pin.x, pin.y, -(Number(c.body.rotation) || 0));
        return [Number(c.body.x) + (c.body.isMirror ? -rx : rx), Number(c.body.y) + ry];
      };
      if (designator) {
        const ref = designator;
        const part = {
          ref, id: c.id, serial: serial.get(c.id), page: pi, name: dev ? clean(dev.meta.title) : '', deviceUuid: at.Device || null,
          position: { page: pi, x: Number(c.body.x), y: Number(c.body.y) },
          footprintUuid: clean(at.Footprint || devAttrs.Footprint) || null,
          value: clean(at.Value ?? devAttrs.Value) || null,
          lcsc: clean(at['Supplier Part'] ?? devAttrs['Supplier Part']) || null,
          supplierFootprint: clean(at['Supplier Footprint'] ?? devAttrs['Supplier Footprint']) || null,
          uid: clean(at['Unique ID']) || null,
          symbolUuid: symUuid || null, partId: c.body.partId,
          devAttrs, attrs: at, pins: []
        };
        if (!symPart) warnings.push(`${ref}：找不到符号 ${symUuid}，没有引脚可接`);
        else for (const pin of symPart.pins) { part.pins.push({ number: pin.number, name: pin.name, at: place(pin) }); }
        for (const pin of part.pins) {
          stats.pinsTotal += 1;
          pinPoints.push({ node: `pin:${ref}:${pin.number}:${pin.at.join(',')}`, at: pin.at, ref, number: pin.number, name: pin.name, page: pi });
        }
        parts.push(part);
      } else if (symbolType === 22 && symPart?.pins.length === 2) {
        // 两个端点共用一个节点，参与接线但不产生物理引脚。
        for (const pin of symPart.pins) pinPoints.push({ node: `short:${pi}:${c.id}`, at: place(pin), page: pi, power: true });
      } else if (globalName) {
        stats.powerSymbols += 1;
        const title = dev ? clean(dev.meta.title) : '';
        const pkind = /^ground/i.test(title) || (flagName && /^(?:[ADP]?GND\d*|VSS)$/i.test(globalName)) ? 'down'
          : /^power/i.test(title) || flagName ? 'up' : null;
        if (pkind && !powerNets[globalName]) powerNets[globalName] = pkind;
        const devName = clean(devAttrs['Global Net Name']);
        if (powerAlias === 'flag' && devName && devName !== globalName && GENERIC_RAIL.test(globalName) && !GENERIC_RAIL.test(devName)) powerPairs.push({ flag: c.id, instance: globalName, device: devName });
        if (symPart) for (const pin of symPart.pins) {
          const at2 = place(pin);
          const node = `sym:${pi}:${c.id}:${pin.id}`;
          symNames.push({ node, name: globalName });
          pinPoints.push({ node, at: at2, ref: null, number: pin.number, name: globalName, page: pi, power: true });
        }
      }
    }
    pageSegs.push(segs);
  }
  // 导线内部连通
  for (const segs of pageSegs) {
    const byWire = new Map();
    for (const s of segs) { if (!byWire.has(s.wire)) byWire.set(s.wire, []); byWire.get(s.wire).push(s); }
    for (const [w, list] of byWire) for (const s of list) uf.union(w, s.wire);
    // 线段之间：一条的端点落在另一条上
    for (let i = 0; i < segs.length; i += 1) {
      for (let j = i + 1; j < segs.length; j += 1) {
        const s = segs[i]; const t = segs[j];
        if (s.wire === t.wire || uf.find(s.wire) === uf.find(t.wire)) continue;
        const hit = [s.a, s.b].some((p) => onSegment(p, t.a, t.b)) || [t.a, t.b].some((p) => onSegment(p, s.a, s.b));
        if (hit) {
          uf.union(s.wire, t.wire);
          const endTouch = [s.a, s.b].some((p) => [t.a, t.b].some((q) => Math.hypot(p[0] - q[0], p[1] - q[1]) < 0.01));
          if (!endTouch) stats.tJunctions += 1;
        }
      }
    }
  }
  // 引脚接入导线
  const pointOwners = new Map();
  for (const pp of pinPoints) {
    const k = `${pp.page}|${keyOf(pp.at)}`;
    if (!pointOwners.has(k)) pointOwners.set(k, []);
    pointOwners.get(k).push(pp.node);
    uf.find(pp.node);
    for (const s of pageSegs[pp.page]) {
      if (onSegment(pp.at, s.a, s.b)) {
        uf.union(pp.node, s.wire);
        if (!(Math.hypot(pp.at[0] - s.a[0], pp.at[1] - s.a[1]) < 0.01 || Math.hypot(pp.at[0] - s.b[0], pp.at[1] - s.b[1]) < 0.01)) stats.pinOnWireInterior += 1;
      }
    }
  }
  for (const nodes of pointOwners.values()) for (let i = 1; i < nodes.length; i += 1) uf.union(nodes[0], nodes[i]);
  // 名字
  const nameOf = new Map(); // 根 → Map(名字 → { count, power })
  const addName = (node, name, power) => {
    if (!name) return;
    const r = uf.find(node);
    if (!nameOf.has(r)) nameOf.set(r, new Map());
    const m = nameOf.get(r);
    const cur = m.get(name) || { count: 0, power: false };
    cur.count += 1; cur.power = cur.power || power;
    m.set(name, cur);
  };
  for (const [node, names] of wireNames) for (const n of names) addName(node, n, false);
  for (const s of symNames) addName(s.node, s.name, true);
  // 同名合并
  const byName = new Map();
  for (const [root, m] of nameOf) for (const n of m.keys()) { if (!byName.has(n)) byName.set(n, []); byName.get(n).push(root); }
  for (const roots of byName.values()) for (let i = 1; i < roots.length; i += 1) uf.union(roots[0], roots[i]);
  // 推断 1（默认开，--label-alias none 关掉）：名字里含 "/" 的标签（T2/P1.0）和只写其中一段的标签（P1.0）视为同一个网络。
  // 出处：对照作者的一块实物板得出的推断（原理图里它们是两根不相连的导线，PCB 里却是同一个网络），以后要在客户端里核实。
  if (labelAlias === 'slash') {
    const tok = new Map();
    for (const n of byName.keys()) for (const t of n.split('/')) { if (!t) continue; if (!tok.has(t)) tok.set(t, new Set()); tok.get(t).add(n); }
    for (const [token, names] of tok) {
      if (names.size < 2 || ![...names].some((n) => n.includes('/'))) continue;
      const roots = [...new Set([...names].map((n) => uf.find(byName.get(n)[0])))];
      if (roots.length < 2) continue;
      for (let i = 1; i < roots.length; i += 1) uf.union(roots[0], roots[i]);
      inference.labelAlias.push({ token, names: [...names].sort() });
    }
  }
  // 推断 2（默认开，--power-alias none 关掉）：用 Power-5V 这类具体电压的符号、把实例上的名字改成通用的 VCC/VDD，
  // 这个 VCC 就是那个电压（+5V）。反过来——Power-VCC 符号上写了具体名字（3.3V、VCC+5V）——名字就是网络名，不合并。
  // 出处：同上，对照作者的实物板（原理图里 MCU 的 VCC 脚旁是一个改名为 VCC 的 Power-5V 符号，PCB 里它在 +5V 上）。
  const genericNames = new Set();
  const pairNets = new Map();
  for (const p of powerPairs) {
    const k = `${p.instance}\u0001${p.device}`;
    if (!pairNets.has(k)) pairNets.set(k, { instance: p.instance, device: p.device, flags: [] });
    pairNets.get(k).flags.push(p.flag);
  }
  for (const p of pairNets.values()) {
    if (!byName.has(p.instance) || !byName.has(p.device)) continue;
    const ra = uf.find(byName.get(p.instance)[0]);
    const rb = uf.find(byName.get(p.device)[0]);
    if (ra === rb) continue;
    uf.union(ra, rb);
    genericNames.add(p.instance);
    inference.powerAlias.push({ flag: p.flags[0], flags: p.flags, instance: p.instance, device: p.device });
  }
  // 合并后重新汇总名字
  const groups = new Map(); // 根 → { names: Map, pins: [] }
  const grp = (r) => { if (!groups.has(r)) groups.set(r, { names: new Map(), pins: [] }); return groups.get(r); };
  for (const [node, names] of wireNames) for (const n of names) { const g = grp(uf.find(node)); const c = g.names.get(n) || { count: 0, power: false }; c.count += 1; g.names.set(n, c); }
  for (const s of symNames) { const g = grp(uf.find(s.node)); const c = g.names.get(s.name) || { count: 0, power: false }; c.count += 1; c.power = true; g.names.set(s.name, c); }
  for (const pp of pinPoints) {
    if (pp.power) continue;
    if (pp.number === '' ) continue;
    grp(uf.find(pp.node)).pins.push(`${pp.ref}.${pp.number}`);
  }
  const natural = (a, b) => a.localeCompare(b, 'en', { numeric: true });
  const nets = [];
  const unnamed = [];
  // 没起名的线，嘉立创叫它“$页号N序号”，几根连在一起时取最小的。交付的 PCB 用别的名字，客户端会判网表不一致。
  const clientNames = new Map();
  for (const w of wires.sort((a, b) => a.page - b.page || a.serial - b.serial)) {
    const root = uf.find(w.node);
    if (!clientNames.has(root)) clientNames.set(root, '$' + (w.page + 1) + 'N' + w.serial);
  }
  const autoNames = new Map(); // 我们起的名字 → 嘉立创起的名字
  for (const [root, g] of groups) {
    const pins = [...new Set(g.pins)].sort(natural);
    if (!pins.length) continue;
    stats.pinsConnected += pins.length;
    // 引脚少于 2 个、又没有名字的悬空线头不算网络（只有一个引脚接到一根没有名字的导线上）
    const names = [...g.names.entries()].sort((a, b) => (genericNames.has(a[0]) - genericNames.has(b[0])) || (b[1].power - a[1].power) || (b[1].count - a[1].count) || (b[0].length - a[0].length) || natural(a[0], b[0]));
    const aliases = names.map((n) => n[0]);
    if (!aliases.length) { unnamed.push({ pins, client: clientNames.get(root) }); continue; }
    nets.push({ name: aliases[0], aliases, pins });
  }
  // 没有名字的网络：以最小的引脚命名，N_<位号>_<引脚>
  const used = new Set(nets.map((n) => n.name));
  for (const u of unnamed.sort((a, b) => natural(a.pins[0], b.pins[0]))) {
    if (u.pins.length < 2) { stats.floatingPins = (stats.floatingPins || 0) + 1; continue; }
    let name = `N_${u.pins[0].replace('.', '_')}`;
    while (used.has(name)) name += '_';
    used.add(name);
    if (u.client) autoNames.set(name, u.client);
    nets.push({ name, aliases: [], pins: u.pins, auto: true });
  }
  nets.sort((a, b) => natural(a.name, b.name));
  // 没有任何网络的引脚数
  stats.pinsNoNet = stats.pinsTotal - stats.pinsConnected;
  return { parts, nets, autoNames, warnings, stats, lib, powerNets, inference };
}
