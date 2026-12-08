// 离线铜几何模型：把整板的铜（焊盘、走线、过孔）、板框和禁布区读成障碍物列表，并回答“某层某网络的一条线段离哪些障碍物太近”。
// wish drc-lite（间距预检）、wish expand 的连通性检查共用这一份；后续的离线布线器（任务 03c）也要用它判断“这里能不能走线”。
//
// 几何是近似的：
//   - 走线 = 线段 + 半线宽（圆头）；
//   - 焊盘 = 按器件旋转后的矩形（不区分圆形、椭圆形焊盘，偏保守）；
//   - 过孔 = 圆；
//   - 通孔焊盘（geometry 里有 hole 或 layer 12，或 meta.layout.throughHole 声明的）算在两层，其余贴片焊盘只在顶层；
//   - 板框 = 矩形，铜到板边按“到四条边的最小距离”计算。
// 单位 mil，坐标 Y 轴向上，与 design.json 一致。
import * as G from '../geom/index.js';
import { PCB_RULE_DEFAULTS, isNC } from '../lint/context.js';

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const EPS = 1e-6;

// ---------------------------------------------------------------- 形状

/** 旋转矩形的四个角（逆时针）。 */
function rectPoly(cx, cy, w, h, deg) {
  const hw = w / 2; const hh = h / 2;
  return [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]].map(([x, y]) => {
    const r = G.rotate(x, y, deg);
    return [cx + r[0], cy + r[1]];
  });
}

function pointInPoly(p, poly) {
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
  return { x1: s.c[0] - s.r, y1: s.c[1] - s.r, x2: s.c[0] + s.r, y2: s.c[1] + s.r };
}

/** 形状到板框四条边的最小距离（铜边到板边；伸出板外为负数）。 */
export function edgeDistance(s, W, H) {
  const b = shapeBBox(s);
  return Math.min(b.x1, b.y1, W - b.x2, H - b.y2);
}

// ---------------------------------------------------------------- 障碍物

/**
 * 读出整板的障碍物。
 * @param {object} design design.json
 * @param {object|null} geometry geometry.json（官方 --geometry 格式）
 * @returns {{obstacles: object[], board: {W, H}, rules: object, notes: string[]}}
 *   每个障碍物：{ id, kind: 'pad'|'track'|'via'|'keepout'|'hole', net（不接为 null）, layers: [1]|[2]|[1,2], shape, ref?, num?, track?, seg?, via? }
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
      const at = G.placePoint([px, py, rot], pd.at || [0, 0]);
      const net = part.pins && Object.prototype.hasOwnProperty.call(part.pins, num) ? part.pins[num] : null;
      const hole = Number(pd.hole) > 0 ? Number(pd.hole) : (isObj(pd.hole) ? Number(pd.hole.width || pd.hole.diameter) || 0 : 0);
      const isTht = hole > 0 || Number(pd.layer) === 12 || tht.has(part.id) || tht.has(`${part.id}.${num}`);
      const layers = isTht ? [1, 2] : [Number(pd.layer) === 2 ? 2 : 1];
      obstacles.push({
        id: `pad ${part.id}.${num}`, kind: 'pad', ref: part.id, num, net: isNC(net) ? null : String(net), layers,
        shape: { type: 'poly', points: rectPoly(at[0], at[1], Number(pd.width) || 0, Number(pd.height) || 0, rot) },
        center: at, w: Number(pd.width) || 0, h: Number(pd.height) || 0, rot, hole: hole || null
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
      id: `via ${vi}`, kind: 'via', via: vi, net: v.net ? String(v.net) : null, layers: [1, 2],
      shape: { type: 'circle', c: [Number(v.at[0]), Number(v.at[1])], r: d / 2 }, diameter: d, drill: Number(v.drill) || 12
    });
  });
  (Array.isArray(layout.keepouts) ? layout.keepouts : []).forEach((k, ki) => {
    if (!isObj(k)) return;
    const layers = Array.isArray(k.layers) ? k.layers.map(Number) : [1, 2];
    const prohibit = Array.isArray(k.prohibit) ? k.prohibit.map((p) => String(p).toUpperCase()) : ['COPPER', 'TRACK', 'VIA', 'COMPONENT'];
    let shape = null;
    if (isObj(k.circle) && Array.isArray(k.circle.at)) shape = { type: 'circle', c: k.circle.at.map(Number), r: Number(k.circle.r) || 0 };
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
  return { obstacles, board: { W, H }, rules, notes };
}

/** 两个障碍物有没有共同的层。 */
export const shareLayer = (a, b) => a.layers.some((l) => b.layers.includes(l));

/**
 * 查询：某层、某网络、某宽度的一条线段，与哪些障碍物的距离小于阈值。
 * 同网络的铜不算障碍；禁布区在 keepGround 时不挡地网络。
 * @param {object[]} obstacles buildObstacles 的结果
 * @param {{layer: number, net: string|null, a: number[], b: number[], width: number}} q
 * @param {number} threshold 间距阈值（mil），通常取 pcb.rules.clearance
 * @param {{isGround?: (net) => boolean, board?: {W, H}, edgeClearance?: number}} [opt] 给出 board 时同时检查到板边的距离
 * @returns {Array<{obstacle, distance}>} 按距离从小到大
 */
export function querySegment(obstacles, q, threshold, opt = {}) {
  const shape = { type: 'seg', a: q.a, b: q.b, w: q.width };
  const probe = { layers: [q.layer] };
  const box = G.expandRect(shapeBBox(shape), threshold);
  const out = [];
  for (const o of obstacles) {
    if (!shareLayer(probe, o)) continue;
    if (o.kind !== 'keepout' && q.net && o.net === q.net) continue;
    if (o.kind === 'keepout' && o.keepGround && opt.isGround && opt.isGround(q.net)) continue;
    const ob = shapeBBox(o.shape);
    if (ob.x2 < box.x1 || ob.x1 > box.x2 || ob.y2 < box.y1 || ob.y1 > box.y2) continue;
    const d = shapeDistance(shape, o.shape);
    if (d < (o.kind === 'keepout' ? 0 : threshold) - 1e-9) out.push({ obstacle: o, distance: d });
  }
  if (opt.board) {
    const d = edgeDistance(shape, opt.board.W, opt.board.H);
    const lim = opt.edgeClearance ?? PCB_RULE_DEFAULTS.edgeClearance;
    if (d < lim - 1e-9) out.push({ obstacle: { id: 'board-edge', kind: 'edge', net: null, layers: [1, 2] }, distance: d });
  }
  return out.sort((x, y) => x.distance - y.distance);
}

/** 两个障碍物之间的铜边距离。 */
export const obstacleDistance = (a, b) => shapeDistance(a.shape, b.shape);
