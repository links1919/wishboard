// 离线铜几何模型：把整板的铜（焊盘、走线、过孔）、板框和禁布区读成障碍物列表，并回答“某层某网络的一条线段离哪些障碍物太近”。
// wish drc-lite（间距预检）、wish expand 的连通性检查共用这一份；后续的离线布线器（任务 03c）也要用它判断“这里能不能走线”。
//
// 几何是近似的：
//   - 走线 = 线段 + 半线宽（圆头）；
//   - 焊盘 = 按器件旋转后的矩形；圆形焊盘（shape = ELLIPSE 且宽高相等）按精确的圆；长圆焊盘（shape = OVAL，或宽高不等的 ELLIPSE）按精确的长圆形（两个半圆加一个矩形），
//     宽高不等的椭圆取包住它的长圆，偏保守；
//   - 过孔 = 圆；
//   - 通孔焊盘（geometry 里有 hole 或 layer 12，或 meta.layout.throughHole 声明的）贯穿全部铜层，其余贴片焊盘只在顶层；
//   - 填充块、圆弧线（pcb.fills，导入时带来）= 多边形或一串线段，kind 为 'fill'；
//   - 板框 = 矩形（可带圆角，meta.layout.board.cornerRadius），铜到板边按“到四条边的最小距离”计算，圆角处按到圆弧的距离；
//     导入的非矩形板框按真实边界计算（见 geom/board.js 的 BoardShape）；
// 单位 mil，坐标 Y 轴向上，与 design.json 一致。
import * as G from '../geom/index.js';
import { PCB_RULE_DEFAULTS, isNC } from '../lint/context.js';
import { copperLayers } from '../geom/layers.js';

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const EPS = 1e-6;

/** 孔壁到孔壁的下限：工程规则里有就用工程的，没有用嘉立创的 0.3 mm。 */
// 嘉立创规则：走线离器件自带的定位孔、铣槽至少 0.3 mm；焊盘和过孔按普通间距。障碍物的 cut 记这个距离。
const CUT_CLEARANCE = 11.811;
export const holeClearance = (rules) => Number(rules.holeClearance ?? 11.811);
/** 禁布区 prohibit 里含其中任何一项才挡铜（走线、过孔）；只有 POUR（禁铺铜）或 COMPONENT 的不挡。 */
const COPPER_BAN = ['COPPER', 'TRACK', 'VIA', 'FILL', 'PLANE'];

// ---------------------------------------------------------------- 形状

/** 旋转矩形的四个角（逆时针）。 */
function rectPoly(cx, cy, w, h, deg) {
  const hw = w / 2; const hh = h / 2;
  return [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]].map(([x, y]) => {
    const r = G.rotate(x, y, deg);
    return [cx + r[0], cy + r[1]];
  });
}

/** 圆的外切正 16 边形（略大于圆）：只给“点在焊盘内、焊盘中心”这类只需要多边形的调用方用（圆形焊盘的 points），间距计算用精确的圆。 */
function circlePoly(cx, cy, r, n = 16) {
  const R = r / Math.cos(Math.PI / n);
  return Array.from({ length: n }, (_, k) => [cx + R * Math.cos((2 * Math.PI * k) / n), cy + R * Math.sin((2 * Math.PI * k) / n)]);
}

/**
 * 长圆（stadium）焊盘的形状：两个半圆加一个矩形 = 一条线段（a、b 是两个半圆的圆心）外扩半径 r。
 * points 是它的外接矩形（旋转后的四个角），给只需要多边形的调用方用（点在焊盘内、焊盘中心）。
 */
function ovalShape(cx, cy, w, h, deg) {
  const r = Math.min(w, h) / 2;
  const half = Math.abs(w - h) / 2;
  const [ex, ey] = w >= h ? [half, 0] : [0, half];
  const p = G.rotate(ex, ey, deg);
  const q = G.rotate(-ex, -ey, deg);
  return { type: 'oval', a: [cx + p[0], cy + p[1]], b: [cx + q[0], cy + q[1]], r, points: rectPoly(cx, cy, w, h, deg) };
}

export function pointInPoly(p, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]; const [xj, yj] = poly[j];
    if ((yi > p[1]) !== (yj > p[1]) && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function polyEdges(poly) {
  return poly.map((p, i) => [p, poly[(i + 1) % poly.length]]);
}

/** 线段到多边形的距离（相交或在内部为 0）。 */
function segPolyDist(a, b, poly) {
  if (pointInPoly(a, poly) || pointInPoly(b, poly)) return 0;
  let d = Infinity;
  for (const [p, q] of polyEdges(poly)) {
    if (G.segmentsIntersect(a, b, p, q)) return 0;
    d = Math.min(d, G.segSegDist(a, b, p, q));
  }
  return d;
}

function polyPolyDist(P, Q) {
  if (pointInPoly(P[0], Q) || pointInPoly(Q[0], P)) return 0;
  let d = Infinity;
  for (const [a, b] of polyEdges(P)) d = Math.min(d, segPolyDist(a, b, Q));
  return d;
}

/** 形状的“骨架”：多边形、线段或点；radius 是骨架外扩的半径（走线半宽、过孔半径）。 */
function skeleton(s) {
  if (s.type === 'poly') return { kind: 'poly', poly: s.points, r: 0 };
  if (s.type === 'seg') return { kind: 'seg', a: s.a, b: s.b, r: s.w / 2 };
  if (s.type === 'oval') return { kind: 'seg', a: s.a, b: s.b, r: s.r };
  if (s.type === 'circle') return { kind: 'seg', a: s.c, b: s.c, r: s.r };
  throw new Error(`未知形状 ${s.type}`);
}

/** 两个形状铜边之间的距离（重叠时 ≤ 0）。 */
export function shapeDistance(s1, s2) {
  const A = skeleton(s1); const B = skeleton(s2);
  let d;
  if (A.kind === 'poly' && B.kind === 'poly') d = polyPolyDist(A.poly, B.poly);
  else if (A.kind === 'poly') d = segPolyDist(B.a, B.b, A.poly);
  else if (B.kind === 'poly') d = segPolyDist(A.a, A.b, B.poly);
  else d = G.segSegDist(A.a, A.b, B.a, B.b);
  return d - A.r - B.r;
}

/** 形状的外接矩形。 */
export function shapeBBox(s) {
  if (s.type === 'poly') return G.rectOfPoints(s.points);
  if (s.type === 'seg') return G.expandRect(G.rectOfPoints([s.a, s.b]), s.w / 2);
  if (s.type === 'oval') return G.expandRect(G.rectOfPoints([s.a, s.b]), s.r);
  return { x1: s.c[0] - s.r, y1: s.c[1] - s.r, x2: s.c[0] + s.r, y2: s.c[1] + s.r };
}

const bboxOfShape = new WeakMap();
/**
 * 障碍物形状的外接矩形，按形状对象缓存。障碍物的形状建好以后不再修改（要改就新建一个对象），
 * 所以同一个对象只算一次；querySegment 每次要对大量障碍物比较外接矩形，不缓存会成为 S1/S2 的主要耗时。
 */
export function cachedBBox(shape) {
  let b = bboxOfShape.get(shape);
  if (!b) { b = shapeBBox(shape); bboxOfShape.set(shape, b); }
  return b;
}

/** 形状到板框的最小距离（铜边到板边；伸出板外为负数）。r 是圆角半径，默认直角。 */
export function edgeDistance(s, W, H, r = 0) {
  return G.shapeEdgeDistance(s, W, H, r);
}

// ---------------------------------------------------------------- 障碍物

/**
 * 读出整板的障碍物。
 * @param {object} design design.json
 * @param {object|null} geometry geometry.json（官方 --geometry 格式）
 * @returns {{obstacles: object[], board: {W, H}, rules: object, notes: string[]}}
 *   每个障碍物：{ id, kind: 'pad'|'track'|'via'|'fill'|'keepout'|'hole', net（不接为 null）, layers: 所在铜层（过孔、插件焊盘贯穿全部铜层）, shape, ref?, num?, track?, seg?, via? }
 */
export function buildObstacles(design, geometry) {
  const notes = [];
  const pcb = isObj(design.pcb) ? design.pcb : {};
  const rules = { ...PCB_RULE_DEFAULTS, ...(isObj(pcb.rules) ? pcb.rules : {}) };
  const place = isObj(pcb.place) ? pcb.place : {};
  const W = Number(design.board && design.board.width) || 0;
  const H = Number(design.board && design.board.height) || 0;
  const layout = (design.meta && design.meta.layout) || {};
  const tht = new Set(Array.isArray(layout.throughHole) ? layout.throughHole.map(String) : []);
  const fps = new Map(((geometry && geometry.footprints) || []).map((f) => [String(f.ref), f]));
  const copper = copperLayers(design);
  const obstacles = [];
  let missing = 0;
  for (const part of design.parts || []) {
    const pl = place[part.id];
    if (!Array.isArray(pl)) continue;
    const fp = fps.get(String(part.id));
    if (!fp) { missing += 1; continue; }
    const [px, py, rot] = [Number(pl[0]), Number(pl[1]), Number(pl[2]) || 0];
    for (const pd of fp.pads || []) {
      const num = String(pd.num);
      const cut = pd.plated === false && /^孔\d+$/.test(num);
      const at = G.placePoint([px, py, rot], pd.at || [0, 0]);
      const net = part.pins && Object.prototype.hasOwnProperty.call(part.pins, num) ? part.pins[num] : null;
      const hole = Number(pd.hole) > 0 ? Number(pd.hole) : (isObj(pd.hole) ? Number(pd.hole.width || pd.hole.diameter) || 0 : 0);
      // shape（可选字段）：ELLIPSE 且宽高相等 = 圆形焊盘（精确的圆；以前用外切 16 边形，比圆大约 2 %，会把 5.9 mil 的间隙当成不够）；OVAL 或宽高不等的 ELLIPSE = 长圆焊盘（精确的两个半圆加一个矩形；椭圆取包住它的长圆）；其余形状按外接矩形（偏保守）
      const shapeName = String(pd.shape || '').toUpperCase();
      const round = shapeName === 'ELLIPSE' && Number(pd.width) > 0 && Math.abs(Number(pd.width) - Number(pd.height)) < 0.01;
      const oval = !round && (shapeName === 'OVAL' || shapeName === 'ELLIPSE') && Number(pd.width) > 0 && Number(pd.height) > 0;
      const isTht = hole > 0 || Number(pd.layer) === 12 || tht.has(part.id) || tht.has(`${part.id}.${num}`);
      const layers = isTht ? copper.slice() : [Number(pd.layer) === 2 ? 2 : 1];
      obstacles.push({
        id: `pad ${part.id}.${num}`, kind: 'pad', ref: part.id, num, net: isNC(net) ? null : String(net), layers,
        shape: pd.points ? { type: 'poly', points: pd.points.map((q) => G.placePoint([px, py, rot], q)) } : oval ? ovalShape(at[0], at[1], Number(pd.width), Number(pd.height), rot)
          : round ? { type: 'circle', c: [at[0], at[1]], r: Number(pd.width) / 2, points: circlePoly(at[0], at[1], Number(pd.width) / 2) }
            : { type: 'poly', points: rectPoly(at[0], at[1], Number(pd.width) || 0, Number(pd.height) || 0, rot) },
        center: at, w: Number(pd.width) || 0, h: Number(pd.height) || 0, rot, hole: hole || null, ...(cut ? { cut: CUT_CLEARANCE } : {})
      });
    }
  }
  if (missing) notes.push(`geometry 中缺少 ${missing} 个已摆放器件的封装数据，它们的焊盘没有参与检查`);
  (Array.isArray(pcb.tracks) ? pcb.tracks : []).forEach((t, ti) => {
    const pts = (t.points || []).map((p) => [Number(p[0]), Number(p[1])]);
    for (let i = 1; i < pts.length; i += 1) {
      if (G.dist(pts[i - 1], pts[i]) < EPS) continue;
      obstacles.push({
        id: `track ${ti}.${i - 1}`, kind: 'track', track: ti, seg: i - 1, net: t.net ? String(t.net) : null,
        layers: [Number(t.layer) || 1], width: Number(t.width) || 0,
        shape: { type: 'seg', a: pts[i - 1], b: pts[i], w: Number(t.width) || 0 }
      });
    }
  });
  (Array.isArray(pcb.vias) ? pcb.vias : []).forEach((v, vi) => {
    const d = Number(v.diameter) || 24;
    obstacles.push({
      id: `via ${vi}`, kind: 'via', via: vi, net: v.net ? String(v.net) : null, layers: copper.slice(),
      shape: { type: 'circle', c: [Number(v.at[0]), Number(v.at[1])], r: d / 2 }, diameter: d, drill: Number(v.drill) || 12
    });
  });
  // shape.c 是铜上的一点，给需要“这块铜在哪”的调用方用。
  (pcb.fills || []).forEach((f, fi) => {
    const add = (id, shape) => obstacles.push({ id, kind: 'fill', net: f.net || null, layers: [f.layer], shape });
    if (!f.width) return add(`填充块 ${fi + 1}`, { type: 'poly', points: f.points, c: f.points[0] });
    for (let i = 1; i < f.points.length; i += 1) add(`圆弧 ${fi + 1}.${i}`, { type: 'seg', a: f.points[i - 1], b: f.points[i], w: f.width, c: f.points[i] });
  });
  (Array.isArray(layout.keepouts) ? layout.keepouts : []).forEach((k, ki) => {
    if (!isObj(k)) return;
    const layers = Array.isArray(k.layers) ? k.layers.map(Number) : copper.slice();
    const prohibit = Array.isArray(k.prohibit) ? k.prohibit.map((p) => String(p).toUpperCase()) : ['COPPER', 'TRACK', 'VIA', 'COMPONENT'];
    let shape = null;
    if (isObj(k.circle) && Array.isArray(k.circle.at)) shape = { type: 'circle', c: k.circle.at.map(Number), r: Number(k.circle.r) || 0 };
    else if (Array.isArray(k.polygon) && k.polygon.length >= 3) shape = { type: 'poly', points: k.polygon.map((p) => [Number(p[0]), Number(p[1])]) };
    else if (Array.isArray(k.rect) && k.rect.length === 4) {
      const [x1, y1, x2, y2] = k.rect.map(Number);
      shape = { type: 'poly', points: [[x1, y1], [x2, y1], [x2, y2], [x1, y2]] };
    }
    if (!shape) return;
    obstacles.push({
      id: `keepout ${k.id || ki}`, kind: 'keepout', net: null, layers, shape, keepGround: k.keepGround === true,
      prohibit, reason: k.reason || null, ref: k.ref || null
    });
  });
  return { obstacles, board: { W, H, r: G.cornerRadiusOf(design) }, rules, notes };
}

/** 两个障碍物有没有共同的层。 */
export const shareLayer = (a, b) => a.layers.some((l) => b.layers.includes(l));

/**
 * 查询：某层、某网络、某宽度的一条线段，与哪些障碍物的距离小于阈值。
 * 同网络的铜不算障碍；禁布区在 keepGround 时不挡地网络。
 * @param {object[]|ObstacleIndex} obstacles buildObstacles 的结果；或它的 ObstacleIndex（结果与数组完全相同，只是快）
 * @param {{layer: number, net: string|null, a: number[], b: number[], width: number}} q
 * @param {number} threshold 间距阈值（mil），通常取 pcb.rules.clearance
 * @param {{isGround?: (net) => boolean, board?: {W, H}, edgeClearance?: number, then?: Array<object[]|ObstacleIndex>}} [opt]
 *   给出 board 时同时检查到板边的距离；then 是接在 obstacles 后面的另外几组障碍物（先后顺序等同于把它们拼在后面），
 *   省掉每次查询都拼一个新数组
 * @returns {Array<{obstacle, distance}>} 按距离从小到大
 */
export function querySegment(obstacles, q, threshold, opt = {}) {
  const shape = { type: 'seg', a: q.a, b: q.b, w: q.width };
  const probe = { layers: [q.layer] };
  const box = G.expandRect(shapeBBox(shape), Math.max(threshold, CUT_CLEARANCE));
  const out = [];
  const scan = (list) => {
    for (const o of list) {
      if (!shareLayer(probe, o)) continue;
      if (o.kind !== 'keepout' && q.net && o.net === q.net) continue;
      // 晶振、非屏蔽电感下方的禁走线区（布线器自己加的，WL-SIG-006）：只有它自己焊盘上的网络可以进
      if (o.kind === 'zone' && q.net && o.allowNets.has(q.net)) continue;
      if (o.kind === 'keepout' && o.keepGround && opt.isGround && opt.isGround(q.net)) continue;
      // 只禁铺铜（POUR）或只禁放器件（COMPONENT）的禁布区不挡走线和过孔；和 drc-lite 的 check.js、布线器的格子（space.js）一致
      if (o.kind === 'keepout' && !o.prohibit.some((p) => COPPER_BAN.includes(p))) continue;
      const ob = cachedBBox(o.shape);
      if (ob.x2 < box.x1 || ob.x1 > box.x2 || ob.y2 < box.y1 || ob.y1 > box.y2) continue;
      const d = shapeDistance(shape, o.shape);
      if (d < (o.kind === 'keepout' || o.kind === 'zone' ? 0 : Math.max(threshold, o.cut || 0)) - 1e-9) out.push({ obstacle: o, distance: d });
    }
  };
  for (const src of [obstacles, ...(opt.then || [])]) scan(src instanceof ObstacleIndex ? src.query(box) : src);
  if (opt.board) {
    const d = edgeDistance(shape, opt.board.W, opt.board.H, opt.board.r || 0);
    const lim = opt.edgeClearance ?? PCB_RULE_DEFAULTS.edgeClearance;
    if (d < lim - 1e-9) out.push({ obstacle: { id: 'board-edge', kind: 'edge', net: null, layers: [1, 2] }, distance: d });
  }
  return out.sort((x, y) => x.distance - y.distance);
}

const CELL = 100; // mil：网格哈希的格子边长；常见线宽、焊盘、过孔都在一两格内
const BIG_CELLS = 64; // 外接矩形盖住的格子多于这个数的障碍物（整板的板框、大禁布区、很长的走线）不进哈希，每次都当候选
const cellKey = (ix, iy) => (ix + 32768) * 65536 + (iy + 32768);

/**
 * 障碍物的网格哈希索引：按外接矩形取候选，把 querySegment 从“扫描全部障碍物”降到“只看附近的”。
 * query 返回的候选**保持障碍物在原数组里的先后顺序**（querySegment 的结果按距离稳定排序，
 * 距离相同的违规项顺序取决于输入顺序，索引不能改变它，否则布线结果会变）。
 * 建好以后不要再往 list 里加东西；障碍物变了就重新建一个索引。
 */
export class ObstacleIndex {
  /** @param {object[]} list 障碍物，形状同 buildObstacles */
  constructor(list) {
    this.list = list;
    this.cells = new Map(); // 格子 → 障碍物序号（升序）
    this.big = [];
    this.stamp = new Int32Array(list.length);
    this.tick = 0;
    for (let i = 0; i < list.length; i += 1) {
      const b = cachedBBox(list[i].shape);
      const ix1 = Math.floor(b.x1 / CELL); const ix2 = Math.floor(b.x2 / CELL);
      const iy1 = Math.floor(b.y1 / CELL); const iy2 = Math.floor(b.y2 / CELL);
      if (!Number.isFinite(ix1 + ix2 + iy1 + iy2) || (ix2 - ix1 + 1) * (iy2 - iy1 + 1) > BIG_CELLS) { this.big.push(i); continue; }
      for (let ix = ix1; ix <= ix2; ix += 1) {
        for (let iy = iy1; iy <= iy2; iy += 1) {
          const k = cellKey(ix, iy);
          const arr = this.cells.get(k);
          if (arr) arr.push(i); else this.cells.set(k, [i]);
        }
      }
    }
  }

  /** 外接矩形可能和 box 相交的障碍物，按原顺序。 */
  query(box) {
    const ix1 = Math.floor(box.x1 / CELL); const ix2 = Math.floor(box.x2 / CELL);
    const iy1 = Math.floor(box.y1 / CELL); const iy2 = Math.floor(box.y2 / CELL);
    if (!Number.isFinite(ix1 + ix2 + iy1 + iy2) || (ix2 - ix1 + 1) * (iy2 - iy1 + 1) > BIG_CELLS * 16) return this.list;
    this.tick += 1;
    const tick = this.tick;
    const stamp = this.stamp;
    const idx = [];
    for (const i of this.big) { stamp[i] = tick; idx.push(i); }
    for (let ix = ix1; ix <= ix2; ix += 1) {
      for (let iy = iy1; iy <= iy2; iy += 1) {
        const arr = this.cells.get(cellKey(ix, iy));
        if (!arr) continue;
        for (const i of arr) if (stamp[i] !== tick) { stamp[i] = tick; idx.push(i); }
      }
    }
    idx.sort((a, b) => a - b);
    const out = new Array(idx.length);
    for (let k = 0; k < idx.length; k += 1) out[k] = this.list[idx[k]];
    return out;
  }
}

/** 两个障碍物之间的铜边距离。 */
export const obstacleDistance = (a, b) => shapeDistance(a.shape, b.shape);
