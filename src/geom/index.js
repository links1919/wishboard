// 平面几何工具。单位 mil，Y 轴向上，角度逆时针为正（与官方 design.json 一致）。
//
// 旋转约定的出处（官方 easyeda-eprj3 Skill v2.2.11，只读参考，未复制代码）：
// - scripts/lib/geom.js 第 16–26 行 rotate()：绕原点逆时针旋转，90° → (−y, x)，180° → (−x, −y)，270° → (y, −x)。
// - scripts/lib/parts.js 第 236–242 行 placedPads()：焊盘板坐标 = 器件坐标 + rotate(焊盘封装坐标, 器件角度)。
// - scripts/lib/authored-layout.js 第 297–300 行：--geometry 输出的 pads[].at 是旋转前的封装坐标，bbox 是封装坐标系的外框。
// - scripts/lib/drc.js 第 108–118 行：器件外框 = 封装 BBOX 四角逐个旋转平移后取外接矩形（D013、D014 用同一近似）。
// - scripts/lib/drc.js 第 125–130 行：旋转后焊盘的外接矩形宽高 = (w|cosθ| + h|sinθ|, w|sinθ| + h|cosθ|)。
// 用基线交叉验证过：C1 的 VBUS 焊盘 → (560, 679.37)，J2 外框 → X 1268.58–1591.42、Y 715.20–1087.25。

import { rectCornerDistance } from './board.js';
export { cornerRadiusOf, pointEdgeDist, pointInBoard, shapeEdgeDistance, rectCornerDistance, boardOutlinePoints } from './board.js';

export const EPS = 1e-6;

const rad = (deg) => (deg * Math.PI) / 180;

/** 把角度归一到 [0, 360)。 */
export function normAngle(deg) {
  return ((Number(deg) % 360) + 360) % 360;
}

/** 背面器件：嘉立创记录的角度 ↔ pcb.place 的角度（焊盘先沿 x 镜像再旋转），两个方向算法相同。四个角度都用客户端读回的焊盘核对过。 */
export const flipAngle = (deg) => normAngle((deg || 0) + 180);

/** 绕原点逆时针旋转 deg 度；90 的整数倍时给出精确值。 */
export function rotate(x, y, deg) {
  const d = normAngle(deg || 0);
  if (d === 0) return [x, y];
  if (d === 90) return [-y, x];
  if (d === 180) return [-x, -y];
  if (d === 270) return [y, -x];
  const c = Math.cos(rad(d));
  const s = Math.sin(rad(d));
  return [x * c - y * s, x * s + y * c];
}

/** 封装坐标 → 板坐标。place = [x, y, angle]。 */
export function placePoint(place, local) {
  const [px, py, angle] = place;
  const [rx, ry] = rotate(local[0], local[1], angle || 0);
  return [px + rx, py + ry];
}

export function rect(x1, y1, x2, y2) {
  return { x1: Math.min(x1, x2), y1: Math.min(y1, y2), x2: Math.max(x1, x2), y2: Math.max(y1, y2) };
}

export function rectFromBBox(b) {
  if (!b) return null;
  if (Array.isArray(b)) return rect(b[0], b[1], b[2], b[3]);
  return rect(b.x1, b.y1, b.x2, b.y2);
}

export function rectOfPoints(points) {
  if (!points.length) return null;
  let x1 = Infinity; let y1 = Infinity; let x2 = -Infinity; let y2 = -Infinity;
  for (const [x, y] of points) {
    if (x < x1) x1 = x;
    if (y < y1) y1 = y;
    if (x > x2) x2 = x;
    if (y > y2) y2 = y;
  }
  return { x1, y1, x2, y2 };
}

export function rectCorners(r) {
  return [[r.x1, r.y1], [r.x2, r.y1], [r.x2, r.y2], [r.x1, r.y2]];
}

/** 封装坐标系中的矩形放到板上后的外接矩形（四角旋转平移后取外接矩形）。 */
export function placeRect(place, localRect) {
  return rectOfPoints(rectCorners(localRect).map((p) => placePoint(place, p)));
}

/** 旋转后焊盘的外接矩形。 */
export function padRect(cx, cy, w, h, deg) {
  const d = normAngle(deg || 0);
  const t = rad(d);
  // 90° 的整数倍时用精确值，避免 cos(90°) 的浮点误差让焊盘边缘偏移 1e-15
  const quarter = d % 90 === 0;
  const c = quarter ? (d % 180 === 0 ? 1 : 0) : Math.abs(Math.cos(t));
  const s = quarter ? (d % 180 === 0 ? 0 : 1) : Math.abs(Math.sin(t));
  const W = w * c + h * s;
  const H = w * s + h * c;
  return { x1: cx - W / 2, y1: cy - H / 2, x2: cx + W / 2, y2: cy + H / 2 };
}

export function rectWidth(r) { return r.x2 - r.x1; }
export function rectHeight(r) { return r.y2 - r.y1; }
export function rectCenter(r) { return [(r.x1 + r.x2) / 2, (r.y1 + r.y2) / 2]; }
export function rectArea(r) { return Math.max(0, r.x2 - r.x1) * Math.max(0, r.y2 - r.y1); }

export function expandRect(r, d) {
  return { x1: r.x1 - d, y1: r.y1 - d, x2: r.x2 + d, y2: r.y2 + d };
}

export function unionRect(rects) {
  const list = rects.filter(Boolean);
  if (!list.length) return null;
  return {
    x1: Math.min(...list.map((r) => r.x1)),
    y1: Math.min(...list.map((r) => r.y1)),
    x2: Math.max(...list.map((r) => r.x2)),
    y2: Math.max(...list.map((r) => r.y2))
  };
}

/** 两矩形的交集；不相交时返回 null（只接触一条边也算 null）。 */
export function intersectRect(a, b) {
  const r = { x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1), x2: Math.min(a.x2, b.x2), y2: Math.min(a.y2, b.y2) };
  if (r.x2 - r.x1 <= EPS || r.y2 - r.y1 <= EPS) return null;
  return r;
}

/** 两矩形是否有面积重叠。 */
export function rectsOverlap(a, b) {
  return intersectRect(a, b) !== null;
}

/** 两矩形之间的最短距离；有重叠或接触时为 0。 */
export function rectGap(a, b) {
  const dx = Math.max(0, a.x1 - b.x2, b.x1 - a.x2);
  const dy = Math.max(0, a.y1 - b.y2, b.y1 - a.y2);
  return Math.hypot(dx, dy);
}

export function pointInRect(p, r, tol = 0) {
  return p[0] >= r.x1 - tol && p[0] <= r.x2 + tol && p[1] >= r.y1 - tol && p[1] <= r.y2 + tol;
}

export function rectInRect(inner, outer, tol = 0) {
  return inner.x1 >= outer.x1 - tol && inner.y1 >= outer.y1 - tol && inner.x2 <= outer.x2 + tol && inner.y2 <= outer.y2 + tol;
}

/** 点到矩形的距离；点在矩形内时为 0。 */
export function pointRectDist(p, r) {
  const dx = Math.max(r.x1 - p[0], 0, p[0] - r.x2);
  const dy = Math.max(r.y1 - p[1], 0, p[1] - r.y2);
  return Math.hypot(dx, dy);
}

export function dist(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}

export function manhattan(a, b) {
  return Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]);
}

/** 点到线段的最短距离。 */
export function pointSegDist(p, a, b) {
  const vx = b[0] - a[0];
  const vy = b[1] - a[1];
  const len2 = vx * vx + vy * vy;
  if (len2 < EPS) return dist(p, a);
  let t = ((p[0] - a[0]) * vx + (p[1] - a[1]) * vy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p[0] - (a[0] + t * vx), p[1] - (a[1] + t * vy));
}

/** 点是否落在线段内部（不含两端点），容差 tol。 */
export function pointOnSegmentInterior(p, a, b, tol = 0.01) {
  if (dist(p, a) <= tol || dist(p, b) <= tol) return false;
  return pointSegDist(p, a, b) <= tol;
}

function orient(a, b, c) {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

function onSeg(a, b, p) {
  return Math.min(a[0], b[0]) - EPS <= p[0] && p[0] <= Math.max(a[0], b[0]) + EPS
    && Math.min(a[1], b[1]) - EPS <= p[1] && p[1] <= Math.max(a[1], b[1]) + EPS;
}

/** 两线段是否相交（含端点接触）。 */
export function segmentsIntersect(a, b, c, d) {
  const o1 = orient(a, b, c);
  const o2 = orient(a, b, d);
  const o3 = orient(c, d, a);
  const o4 = orient(c, d, b);
  if (((o1 > EPS && o2 < -EPS) || (o1 < -EPS && o2 > EPS)) && ((o3 > EPS && o4 < -EPS) || (o3 < -EPS && o4 > EPS))) return true;
  if (Math.abs(o1) <= EPS && onSeg(a, b, c)) return true;
  if (Math.abs(o2) <= EPS && onSeg(a, b, d)) return true;
  if (Math.abs(o3) <= EPS && onSeg(c, d, a)) return true;
  if (Math.abs(o4) <= EPS && onSeg(c, d, b)) return true;
  return false;
}

/** 两线段是否在内部交叉（只在端点接触不算）。用于判断折线自交。 */
export function segmentsCrossProper(a, b, c, d) {
  const o1 = orient(a, b, c);
  const o2 = orient(a, b, d);
  const o3 = orient(c, d, a);
  const o4 = orient(c, d, b);
  return ((o1 > EPS && o2 < -EPS) || (o1 < -EPS && o2 > EPS)) && ((o3 > EPS && o4 < -EPS) || (o3 < -EPS && o4 > EPS));
}

/** 两线段之间的最短距离。 */
export function segSegDist(a, b, c, d) {
  if (segmentsIntersect(a, b, c, d)) return 0;
  return Math.min(pointSegDist(a, c, d), pointSegDist(b, c, d), pointSegDist(c, a, b), pointSegDist(d, a, b));
}

/** 线段被矩形裁剪后的长度（Liang–Barsky）。 */
export function segmentLengthInRect(a, b, r) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  let t0 = 0;
  let t1 = 1;
  const clip = (p, q) => {
    if (Math.abs(p) < EPS) return q >= 0;
    const t = q / p;
    if (p < 0) { if (t > t1) return false; if (t > t0) t0 = t; } else { if (t < t0) return false; if (t < t1) t1 = t; }
    return true;
  };
  if (!clip(-dx, a[0] - r.x1) || !clip(dx, r.x2 - a[0]) || !clip(-dy, a[1] - r.y1) || !clip(dy, r.y2 - a[1])) return 0;
  if (t1 <= t0) return 0;
  return (t1 - t0) * Math.hypot(dx, dy);
}

/** 线段到矩形的最短距离；相交时为 0。 */
export function segRectDist(a, b, r) {
  if (pointInRect(a, r) || pointInRect(b, r)) return 0;
  const corners = rectCorners(r);
  for (let i = 0; i < 4; i += 1) {
    if (segmentsIntersect(a, b, corners[i], corners[(i + 1) % 4])) return 0;
  }
  let best = Math.min(pointRectDist(a, r), pointRectDist(b, r));
  for (const c of corners) best = Math.min(best, pointSegDist(c, a, b));
  return best;
}

/** 有宽度的走线段（铜）与矩形是否有面积接触。 */
export function copperSegHitsRect(a, b, width, r) {
  return segRectDist(a, b, r) < width / 2 - EPS;
}

export function polylineLength(points) {
  let s = 0;
  for (let i = 1; i < points.length; i += 1) s += dist(points[i - 1], points[i]);
  return s;
}

/** 两个向量之间的夹角，0–180°。 */
export function vectorAngle(u, v) {
  const lu = Math.hypot(u[0], u[1]);
  const lv = Math.hypot(v[0], v[1]);
  if (lu < EPS || lv < EPS) return null;
  const c = Math.max(-1, Math.min(1, (u[0] * v[0] + u[1] * v[1]) / (lu * lv)));
  return (Math.acos(c) * 180) / Math.PI;
}

/**
 * 拐点处两条线段的夹角（内角）：180° 表示直线，135° 是 45° 倒角，90° 是直角，小于 90° 是锐角。
 * prev → vertex → next。
 */
export function cornerAngle(prev, vertex, next) {
  return vectorAngle([prev[0] - vertex[0], prev[1] - vertex[1]], [next[0] - vertex[0], next[1] - vertex[1]]);
}

/** 线段与 X 轴的夹角，0–90°（0 表示水平，90 表示竖直）。 */
export function segmentAxisAngle(a, b) {
  const ang = Math.abs((Math.atan2(b[1] - a[1], b[0] - a[0]) * 180) / Math.PI) % 180;
  return ang > 90 ? 180 - ang : ang;
}

/** 两条线段的方向夹角，0–90°（0 表示平行）。 */
export function segmentsAngle(a, b, c, d) {
  const ang = vectorAngle([b[0] - a[0], b[1] - a[1]], [d[0] - c[0], d[1] - c[1]]);
  if (ang === null) return null;
  return ang > 90 ? 180 - ang : ang;
}

/** 圆（圆心 c，半径 r）与矩形是否有面积接触。 */
export function circleHitsRect(c, r, rc) {
  return pointRectDist(c, rc) < r - EPS;
}

/**
 * 矩形到板框四条边的距离（板框为 0..W × 0..H）。伸出板外时为负数。
 * 圆角板框（cr > 0）时，矩形的角落在圆角区内会多出一个 corner 项（到圆弧的距离），其余情况与直角板框完全相同。
 */
export function edgeDistances(r, W, H, cr = 0) {
  if (typeof cr === 'object') {
    const d = cr.sides(r, W, H), c = rectCornerDistance(r, W, H, cr);
    // 伸出某条边的接口已按那条边记负数，只有斜边、圆弧更近时才另记
    if (Math.min(d.left, d.right, d.bottom, d.top) >= 0 && c < Math.min(d.left, d.right, d.bottom, d.top)) d.corner = c;
    return d;
  }
  const d = { left: r.x1, right: W - r.x2, bottom: r.y1, top: H - r.y2 };
  if (cr > 0) {
    const c = rectCornerDistance(r, W, H, cr);
    if (Number.isFinite(c)) d.corner = c;
  }
  return d;
}

/** 方向字符串与单位向量。 */
export const DIRS = { '+X': [1, 0], '-X': [-1, 0], '+Y': [0, 1], '-Y': [0, -1] };
export const EDGE_NORMAL = { left: '-X', right: '+X', bottom: '-Y', top: '+Y' };
export const NORMAL_EDGE = { '-X': 'left', '+X': 'right', '-Y': 'bottom', '+Y': 'top' };

/** 把方向向量归到四个轴向之一。 */
export function axisDir(v) {
  if (Math.abs(v[0]) >= Math.abs(v[1])) return v[0] >= 0 ? '+X' : '-X';
  return v[1] >= 0 ? '+Y' : '-Y';
}

/** 封装坐标中的方向旋转到板坐标。 */
export function rotateDir(dir, deg) {
  const v = DIRS[dir];
  if (!v) return null;
  const [x, y] = rotate(v[0], v[1], deg || 0);
  return axisDir([Math.round(x * 1e6) / 1e6, Math.round(y * 1e6) / 1e6]);
}

export const round = (v, n = 3) => {
  const k = 10 ** n;
  return Math.round(v * k) / k;
};

/** mil ↔ mm */
export const MIL_PER_MM = 1 / 0.0254;
export const mm2mil = (mm) => mm / 0.0254;
export const mil2mm = (mil) => mil * 0.0254;
