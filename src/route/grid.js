// 布线网格：把板子按 step（默认 5 mil）划成格子，每个可走的铜层一份。
// 每种线宽一张“能不能走”的表（Int16Array，下标 = 层序 × 格子数 + 格子）。对外一律用嘉立创层号（1、15、16、2），
// 层号和层序只在 Grid 的 off()、has()、layers 里换算：
//   0（FREE）     谁都能走；
//   n ≥ 1         只有网络 n 能走（离网络 n 的铜太近，对网络 n 自己不算障碍）；
//   MULTI（-1）   离两个以上网络的铜（或不接网络的焊盘）太近，谁都不能走；诊断搜索里可以“穿过”；
//   HARD（-2）    板边、禁布区：谁都不能走，诊断搜索也不行；
//   HARD_GND（-3）只允许地网络（声明了 keepGround 的禁布区，例如接地安装孔）。
// “太近”= 格子中心到别的网络铜边的距离 < clearance + 线宽/2 + margin。margin 保证相邻两个格子中心之间的
// 斜向线段也满足间距（凸障碍物沿线段的距离是凸函数，最坏情况在中点，见 docs/route.md 第 3 节）。
// 输出前仍要用 querySegment 按真实几何逐段复核（src/route/verify.js）。
import * as G from '../geom/index.js';
import { shapeBBox } from '../drc-lite/geometry.js';

export const FREE = 0;
export const MULTI = -1;
export const HARD = -2;
export const HARD_GND = -3;

/** 点在多边形内（射线法）。 */
export function pointInPoly(p, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]; const [xj, yj] = poly[j];
    if ((yi > p[1]) !== (yj > p[1]) && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** 点到形状铜边的距离（在铜内为 0；圆和线段可为负）。形状与 drc-lite 的 buildObstacles 相同。 */
export function pointShapeDist(p, s) {
  if (s.type === 'circle') return G.dist(p, s.c) - s.r;
  if (s.type === 'seg') return G.pointSegDist(p, s.a, s.b) - s.w / 2;
  if (s.type === 'oval') return G.pointSegDist(p, s.a, s.b) - s.r;
  if (pointInPoly(p, s.points)) return 0;
  let d = Infinity;
  const pts = s.points;
  for (let i = 0; i < pts.length; i += 1) d = Math.min(d, G.pointSegDist(p, pts[i], pts[(i + 1) % pts.length]));
  return d;
}

/** 斜向一步（长 step·√2）的两端都离障碍 ≥ R 时，线段中间最多近多少：R − √(R² − (step·√2/2)²)。 */
export function diagMargin(R, step) {
  const half = (step * Math.SQRT2) / 2;
  if (R <= half) return half;
  return R - Math.sqrt(R * R - half * half);
}

// 圆形铜的斜跨弦高按膨胀后的总半径计算，固定障碍与协商走线共用。
export function rasterMargin(shape,R,step) {
  return diagMargin(Math.max(R+(shape.type==='circle' ? shape.r : 0),1),step)+0.01;
}

export class Grid {
  /** @param {{W: number, H: number, step: number, layers?: number[]}} o layers 是网格里有的铜层，从上到下 */
  constructor({ W, H, step, layers = [1, 2] }) {
    this.W = W; this.H = H; this.step = step; this.layers = layers;
    this.nx = Math.floor(W / step + 1e-9) + 1;
    this.ny = Math.floor(H / step + 1e-9) + 1;
    this.N = this.nx * this.ny;
    this.size = layers.length * this.N;
    this._off = new Map(layers.map((L, i) => [L, i * this.N]));
  }

  has(L) { return this._off.has(L); }
  /** 某层在表里的起点。 */
  off(L) { return this._off.get(L); }

  xy(c) { return [(c % this.nx) * this.step, Math.floor(c / this.nx) * this.step]; }
  ij(c) { return [c % this.nx, Math.floor(c / this.nx)]; }
  cell(i, j) { return j * this.nx + i; }
  inBounds(i, j) { return i >= 0 && j >= 0 && i < this.nx && j < this.ny; }

  /** 恰好落在格点上（容差 tol）的点对应的格子；不在格点上返回 -1。 */
  cellAt(p, tol = 1e-6) {
    const i = Math.round(p[0] / this.step); const j = Math.round(p[1] / this.step);
    if (!this.inBounds(i, j)) return -1;
    if (Math.abs(i * this.step - p[0]) > tol || Math.abs(j * this.step - p[1]) > tol) return -1;
    return this.cell(i, j);
  }

  /** 格子下标范围：中心落在 [x1, x2] × [y1, y2] 内。 */
  range(x1, y1, x2, y2) {
    const s = this.step;
    return {
      i1: Math.max(0, Math.ceil(x1 / s - 1e-9)), i2: Math.min(this.nx - 1, Math.floor(x2 / s + 1e-9)),
      j1: Math.max(0, Math.ceil(y1 / s - 1e-9)), j2: Math.min(this.ny - 1, Math.floor(y2 / s + 1e-9))
    };
  }

  /**
   * 对形状外扩 R 以内的格子调用 fn(cell, 距离)。
   * @param {object} shape drc-lite 的形状（poly、seg、circle）
   */
  forEachNear(shape, R, fn) {
    const b = shapeBBox(shape);
    const { i1, i2, j1, j2 } = this.range(b.x1 - R, b.y1 - R, b.x2 + R, b.y2 + R);
    const s = this.step;
    const p = [0, 0];
    for (let j = j1; j <= j2; j += 1) {
      p[1] = j * s;
      for (let i = i1; i <= i2; i += 1) {
        p[0] = i * s;
        const d = pointShapeDist(p, shape);
        if (d < R - 1e-9) fn(j * this.nx + i, d);
      }
    }
  }
}

/**
 * 往表里记一个障碍：HARD 优先；同一网络不变；不同网络变成 MULTI。
 * gnd 是地网络的编号：地网络的铜落在 keepGround 禁布区里时仍只允许地网络（HARD_GND）。
 */
export function mark(map, k, code, gnd = 0) {
  const cur = map[k];
  if (cur === HARD || cur === code) return;
  if (code === HARD) { map[k] = HARD; return; }
  if (cur === FREE) { map[k] = code; return; }
  if (cur === HARD_GND) { map[k] = code === gnd ? HARD_GND : MULTI; return; }
  if (code === HARD_GND) { map[k] = cur === gnd ? HARD_GND : MULTI; return; }
  map[k] = MULTI;
}

/** 网络 n（n ≥ 1）能不能走这个格子。 */
export function passable(v, n, ground) {
  return v === FREE || v === n || (ground && v === HARD_GND);
}

/**
 * 把一个障碍物画进一张线宽表（各层依次排列，Int16Array 长 g.size）。网格里没有的层跳过。
 * @param {Grid} g
 * @param {Int16Array} map
 * @param {object} o 障碍物：{ kind, layers, net 的编号 code, shape, keepGround }
 * @param {number} R 格子中心到铜边的最小距离
 */
export function rasterize(g, map, o, code, R, gnd = 0) {
  const m = rasterMargin(o.shape,R,g.step);
  for (const L of o.layers) {
    if (!g.has(L)) continue;
    const off = g.off(L);
    g.forEachNear(o.shape, R + m, (c) => mark(map, off + c, code, gnd));
  }
}

// 晶振、非屏蔽电感下方的禁走线区：别的网络谁都不能进，区里的格子只给“离得最近的、自己的焊盘”所在的网络走
// （格子里只能存一个网络编号，所以按到各焊盘的距离把区分给各个网络；owners 为空就是谁都不能进）。
function zoneCode(g, c, owners) {
  if (!owners.length) return HARD;
  const [x, y] = g.xy(c);
  let best = Infinity; let code = HARD;
  for (const o of owners) {
    const d = (o.at[0] - x) ** 2 + (o.at[1] - y) ** 2;
    if (d < best) { best = d; code = o.code; }
  }
  return code;
}

/** 线宽表：把禁走线区画进它影响的层。R 是格子中心到区的最小距离（线半宽）。 */
export function rasterizeZone(g, map, shape, owners, R, gnd = 0, layers = g.layers) {
  const m = diagMargin(Math.max(R, 1), g.step) + 0.01;
  g.forEachNear(shape, R + m, (c) => {
    const code = zoneCode(g, c, owners);
    for (const L of layers) if (g.has(L)) mark(map, g.off(L) + c, code, gnd);
  });
}

/** 过孔表（一层）：过孔半径 R 内不得进入别的网络的禁走线区。 */
export function rasterizeZoneVia(g, map, shape, owners, R, gnd = 0) {
  g.forEachNear(shape, R + 0.01, (c) => mark(map, c, zoneCode(g, c, owners), gnd));
}

/** 板边：格子中心到四条板边的最小距离 < lim 的格子记为 HARD（每一层）。 */
export function markEdges(g, map, lim, r = 0) {
  for (let j = 0; j < g.ny; j += 1) {
    const y = j * g.step;
    for (let i = 0; i < g.nx; i += 1) {
      const x = i * g.step;
      if (G.pointEdgeDist(x, y, g.W, g.H, r) < lim - 1e-9) {
        for (let k = j * g.nx + i; k < g.size; k += g.N) map[k] = HARD;
      }
    }
  }
}
