// 读 PCB 文档：层数、器件位置/角度/正反面、PAD_NET、走线（把线段串成折线）、过孔、板框、禁铜区、铺铜、铜皮、泪滴。
//
// 坐标：PCB 文档里的坐标是 mil，Y 向上；本工程的板框矩形 ["R", x, y, w, h, 0, r] 以左上角为锚点（x 为最小 x，y 为最大 y），
// 覆盖 x ∈ [x, x+w]、y ∈ [y−h, y]，所以板子在 Y 为负的一侧。导入时统一平移到“原点在板框左下角”（WishBoard 的约定）。
// 背面器件（COMPONENT.layerId = 2）：焊盘按“先沿 x 镜像，再转 angle + 180°”落到板上，等于上下镜像后转 angle
//（用四个角度共 100 多个背面焊盘与客户端读回的位置核对）。
import { liveRecords } from './epru.js';
import { pathPoints, tracePath, boundsOf } from './footprint.js';
import { ImportError } from './project.js';
import { INNER_LAYERS, copperLayers } from '../geom/layers.js';

const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
const r3 = (v) => Math.round(v * 1000) / 1000;
const key3 = (p) => `${Math.round(p[0] * 1000)},${Math.round(p[1] * 1000)}`;

/** 把一组线段串成折线：同网络、同层、同线宽，首尾相接；在 ≥ 3 条线汇合的点和端点处断开（T 形接头）。输出确定。 */
export function chainSegments(segs) {
  // segs: [{ net, layer, width, a, b, id }]
  const groups = new Map();
  for (const s of segs) {
    const k = `${s.net}|${s.layer}|${s.width}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(s);
  }
  const out = [];
  for (const list of groups.values()) {
    const adj = new Map();
    const add = (k, i) => { if (!adj.has(k)) adj.set(k, []); adj.get(k).push(i); };
    list.forEach((s, i) => { add(key3(s.a), i); add(key3(s.b), i); });
    const used = new Array(list.length).fill(false);
    const walk = (start, fromKey) => {
      // 从 start 段出发，沿 fromKey 的另一端一直走到度 ≠ 2 的点
      const pts = [];
      const first = list[start];
      used[start] = true;
      const startKey = fromKey;
      const aKey = key3(first.a);
      const [p0, p1] = startKey === aKey ? [first.a, first.b] : [first.b, first.a];
      pts.push(p0, p1);
      let cur = key3(p1);
      for (;;) {
        const nb = adj.get(cur) || [];
        if (nb.length !== 2) break;
        const nextIdx = nb.find((i) => !used[i]);
        if (nextIdx === undefined) break;
        used[nextIdx] = true;
        const s = list[nextIdx];
        const [q0, q1] = key3(s.a) === cur ? [s.a, s.b] : [s.b, s.a];
        void q0;
        pts.push(q1);
        cur = key3(q1);
      }
      return pts;
    };
    // 先从度 ≠ 2 的端点开始（折线两头），再处理环
    for (let i = 0; i < list.length; i += 1) {
      if (used[i]) continue;
      const ka = key3(list[i].a); const kb = key3(list[i].b);
      const da = (adj.get(ka) || []).length; const db = (adj.get(kb) || []).length;
      if (da !== 2) out.push({ net: list[i].net, layer: list[i].layer, width: list[i].width, points: walk(i, ka), ids: [] });
      else if (db !== 2) out.push({ net: list[i].net, layer: list[i].layer, width: list[i].width, points: walk(i, kb), ids: [] });
    }
    for (let i = 0; i < list.length; i += 1) {
      if (used[i]) continue;
      out.push({ net: list[i].net, layer: list[i].layer, width: list[i].width, points: walk(i, key3(list[i].a)), ids: [] });
    }
  }
  return out;
}

/** 解析 POLY/REGION/POUR 的路径为 { kind, ... }。 */
export function parseOutlinePath(path) {
  if (Array.isArray(path) && path[0] === 'R') {
    const [, x, y, w, h, , r] = path;
    return { kind: 'rect', x: num(x), y: num(y) - num(h), w: num(w), h: num(h), r: num(r) };
  }
  if (Array.isArray(path) && Array.isArray(path[0]) && path[0][0] === 'R') return parseOutlinePath(path[0]);
  if (Array.isArray(path) && Array.isArray(path[0])) return parseOutlinePath(path[0]);
  if (Array.isArray(path) && path.includes('L')) {
    return { kind: 'poly', points: pathPoints(path), hasArc: path.some((t) => t === 'ARC' || t === 'CARC' || t === 'C') };
  }
  return { kind: 'unknown' };
}

/** 已启用的铜层。停用的内层也有 LAYER 记录，只看 use；层号从记录编号取，客户端导出的工程正文里没有层号。 */
function copperOf(doc) {
  const inner = liveRecords(doc, 'LAYER').filter((r) => r.body.use === true).map((r) => JSON.parse(r.id)[1]).filter((id) => id >= 15 && id <= 46).sort((a, b) => a - b);
  if (inner.length && inner.join() !== INNER_LAYERS.join()) throw new ImportError(`这块板是 ${inner.length + 2} 层，暂只支持 2 层和 4 层`, 'IMP-E06');
  return copperLayers({ layers: inner.length + 2 });
}

/** 走线以外的铜：填充块、圆弧线、铜层上的折线。只参与间距和连通检查，导出时原样留在底稿里。 */
function solidCopper(doc, copper, polys) {
  const out = [];
  const add = (r, net, shape) => { if (copper.includes(num(r.layerId, 1)) && shape.points.length > 1) out.push({ net: String(net || ''), layer: num(r.layerId, 1), ...shape }); };
  for (const { body: b } of liveRecords(doc, 'FILL')) add(b, b.netName, { points: tracePath(b.path) });
  for (const { body: b } of liveRecords(doc, 'ARC')) add(b, b.netName, { width: num(b.width), points: tracePath([num(b.startX), num(b.startY), 'ARC', num(b.angle), num(b.endX), num(b.endY)]) });
  for (const p of polys) if (p.polyType !== 'BOARD_OUTLINE') add({ layerId: p.layer }, p.net, { width: p.width, points: tracePath(p.path) });
  return out;
}

/**
 * @param {object} project openProject 的结果
 * @param {object} lib indexLibraries 的结果
 * @returns {object|null} 没有 PCB 文档时返回 null
 */
export function readPcb(project, lib) {
  const doc = project.docs.find((d) => d.docType === 'PCB');
  if (!doc) return null;
  const copper = copperOf(doc);
  const attrBy = new Map();
  for (const a of liveRecords(doc, 'ATTR')) { if (!attrBy.has(a.body.parentId)) attrBy.set(a.body.parentId, {}); attrBy.get(a.body.parentId)[a.body.key] = a.body.value; }
  const comps = [];
  for (const c of liveRecords(doc, 'COMPONENT')) {
    const at = attrBy.get(c.id) || {};
    const dev = lib.devices.get(at.Device);
    const devAttrs = dev ? (dev.meta.attributes || {}) : {};
    comps.push({
      id: c.id, locked: !!c.body.locked, designator: String(at.Designator || ''), uid: c.body.attrs && c.body.attrs['Unique ID'] ? String(c.body.attrs['Unique ID']) : null,
      x: num(c.body.x), y: num(c.body.y), angle: num(c.body.angle), side: num(c.body.layerId, 1) === 2 ? 'bottom' : 'top',
      footprintUuid: String(at.Footprint || devAttrs.Footprint || '') || null, deviceUuid: at.Device || null,
      value: c.body.attrs && c.body.attrs.Value ? String(c.body.attrs.Value) : null
    });
  }
  const compById = new Map(comps.map((c) => [c.id, c]));
  const records = [];
  for (const r of liveRecords(doc, 'PAD_NET')) {
    let id;
    try { id = JSON.parse(r.id); } catch { continue; }
    if (!Array.isArray(id) || id.length < 4) continue;
    records.push({ comp: String(id[1]), num: String(id[2]), padId: String(id[3]), net: String(r.body.padNet || '') });
  }
  // 换封装后旧 PAD_NET 可能仍有效。按当前封装的同号焊盘 ID 核对；
  // 有确切匹配才剔除旧项（包括新焊盘已断开的情况），不能依赖记录顺序。
  const active = new Map(), skipped = [];
  for (const c of comps) {
    const fp = lib.footprints.get(c.footprintUuid);
    if (fp) active.set(c.id, new Map(liveRecords(fp, 'PAD').map(p => [p.id, String(p.body.num)])));
  }
  const matches = p => active.get(p.comp)?.get(p.padId) === p.num;
  const key = p => JSON.stringify([p.comp, p.num]);
  const current = new Set(records.filter(matches).map(key));
  const padNets = records.filter(p => {
    if (matches(p) || !current.has(key(p))) return true;
    if (p.net) skipped.push({ 位号: compById.get(p.comp).designator, ...p });
    return false;
  });
  const netNames = liveRecords(doc, 'NET').map((r) => { try { return JSON.parse(r.id)[1]; } catch { return null; } }).filter((n) => n !== null);
  const segs = liveRecords(doc, 'LINE').map((r) => ({
    id: r.id, net: String(r.body.netName || ''), layer: num(r.body.layerId, 1), width: num(r.body.width), a: [num(r.body.startX), num(r.body.startY)], b: [num(r.body.endX), num(r.body.endY)]
  // 客户端打开工程时会丢掉长度接近 0 的线段，留着会误报间距
  })).filter((s) => Math.hypot(s.a[0] - s.b[0], s.a[1] - s.b[1]) > 0.1);
  const vias = liveRecords(doc, 'VIA').map((r) => ({
    id: r.id, net: String(r.body.netName || ''), at: [num(r.body.centerX), num(r.body.centerY)], drill: num(r.body.holeDiameter), diameter: num(r.body.viaDiameter), locked: !!r.body.locked, type: r.body.viaType || 'NORMAL'
  }));
  if (vias.some(v => v.type !== 'NORMAL')) throw new ImportError('暂只支持贯穿过孔', 'IMP-E06');
  const polys = liveRecords(doc, 'POLY').map((r) => ({ id: r.id, layer: num(r.body.layerId), polyType: r.body.polyType || 'NORMAL', width: num(r.body.width), net: String(r.body.netName || ''), path: r.body.path }));
  const outlines = polys.filter((p) => p.polyType === 'BOARD_OUTLINE'), outlineRec = outlines[0];
  const regions = liveRecords(doc, 'REGION').map((r) => ({ id: r.id, layer: num(r.body.layerId), prohibit: r.body.prohibitType || [], regionType: r.body.regionType || 'PROHIBIT', name: r.body.name || null, path: r.body.path }));
  const pours = liveRecords(doc, 'POUR').map((r) => ({ id: r.id, net: String(r.body.netName || ''), layer: num(r.body.layerId, 1), name: r.body.name || null, path: r.body.path, type: r.body.pourType ? r.body.pourType.pourType : null, keepIsland: !!r.body.keepIsland }));
  const teardrops = liveRecords(doc, 'TEARDROP').map((r) => {
    const pts = pathPoints(r.body.path);
    const b = boundsOf(pts);
    return { id: r.id, net: String(r.body.netName || ''), layer: num(r.body.layerId, 1), refs: Array.isArray(r.body.refs) ? r.body.refs.map(String) : [], center: b ? [r3((b.x1 + b.x2) / 2), r3((b.y1 + b.y2) / 2)] : null, bbox: b };
  });
  const strings = liveRecords(doc, 'STRING').map((r) => ({ id: r.id, text: String(r.body.text || ''), layer: num(r.body.layerId), at: [num(r.body.x), num(r.body.y)] }));
  const rules = {};
  for (const r of liveRecords(doc, 'RULE')) {
    try {
      const [, kind, name] = JSON.parse(r.id);
      rules[`${kind}/${name}`] = { state: r.body.ruleState, ctx: r.body.ruleContext };
    } catch { /* 规则记录的 id 不是数组就跳过 */ }
  }
  const pref = (doc.records.get('PREFERENCE\u0001PREFERENCE') || {}).body || null;
  const template = (doc.records.get('RULE_TEMPLATE\u0001RULE_TEMPLATE') || {}).body || null;
  return {
    doc, copper, fills: solidCopper(doc, copper, polys), outlines, comps, compById, padNets, skipped, netNames, segs, tracks: chainSegments(segs), vias, polys, outlineRec, regions, pours, teardrops, strings, rules, pref,
    template: template ? template.name : null, outline: outlineRec ? boardOutline(outlineRec.path) : null,
    counts: { ...doc.stats.byType }, tombstones: { ...doc.stats.tombByType }
  };
}

// 识别 L 路径和导出器的四段 90° 圆弧，不能把一般多边形裁成外接矩形。
function boardOutline(path) {
  const parsed=parseOutlinePath(path), traced=tracePath(path).map(p=>p.map(r3));
  // 整圆板框没有 "L"；有圆弧时检查用采样后的点，四段圆角仍按下面的端点识别。
  if (parsed.kind==='unknown') return traced.length>=3 ? {kind:'poly',points:traced,hasArc:true} : parsed;
  const o=parsed.kind==='poly' && parsed.hasArc ? {...parsed,points:traced,ends:parsed.points} : parsed;
  if (o.kind!=='poly' || !o.points.length || (Array.isArray(path[0]) && path.length>1)) return o;
  const pts=(o.ends ?? o.points).slice();
  if (key3(pts[0])===key3(pts.at(-1))) pts.pop();
  const xs=pts.map(p=>p[0]),ys=pts.map(p=>p[1]);
  const x=Math.min(...xs),y=Math.min(...ys),w=Math.max(...xs)-x,h=Math.max(...ys)-y;
  if (!o.hasArc && pts.length===4 && new Set(pts.map(key3)).size===4 &&
      pts.every(([a,b],i)=>a===pts[(i+1)%4][0] || b===pts[(i+1)%4][1]))
    return {kind:'rect',x,y,w,h,r:0};
  const r=xs[0]-x;
  const expected=[[r,0],[w-r,0],[w,r],[w,h-r],[w-r,h],[r,h],[0,h-r],[0,r]];
  const raw=Array.isArray(path[0])?path[0]:path;
  if (pts.length===8 && r>0 && r<=Math.min(w,h)/2 && raw.filter((v,i)=>v==='ARC' && raw[i+1]===90).length===4 &&
      expected.every(([a,b],i)=>key3([a+x,b+y])===key3(pts[i]))) return {kind:'rect',x,y,w,h,r};
  return o;
}
