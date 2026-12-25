// 读工程内嵌的 FOOTPRINT 文档：焊盘（形状、尺寸、旋转、层、孔径）和器件外框。
// 用户的封装以工程里的为准，不按立创编号去官方库重新解析。
//
// 坐标：封装文档里全部是 mil（CANVAS 写 mm 只是显示用），Y 向上，逆时针为正，与 PCB 文档一致。
// 器件的 x、y 对准封装的画布原点 CANVAS.originX/Y（多数封装是 0，在板内改过原点的不是），所以局部坐标都要减去它；
//   已用客户端读回的焊盘核对过两个方向。
// 焊盘尺寸：defaultPad.width 沿 X、height 沿 Y（封装坐标系，0° 时）；padAngle 才是焊盘自身的旋转。
//   relativeAngle 不参与尺寸计算——用标准答案验证过：LQFP-44 下边的 1 号焊盘 relativeAngle=90、宽 16.5 高 65.7（沿 Y 伸出），
//   右边的 12 号焊盘 relativeAngle=0、宽 65.7 高 16.5（沿 X 伸出），两者都是“宽沿 X、高沿 Y”；官方 --geometry 对基线 Type-C 焊盘
//   给出的宽高也与 defaultPad 一致（relativeAngle=90）。
// WishBoard 的 geometry 只有矩形（外接矩形），圆形/椭圆/长圆焊盘按外接矩形处理，shape 字段保留原形状。
import { liveRecords } from './epru.js';

const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
const r3 = (v) => Math.round(v * 1000) / 1000;

/** 把 POLY/FILL 的路径（嵌套数组或平面数组，"L"、"R"、"CIRCLE"、"ARC"）读成点列表，只用于求外框。 */
export function pathPoints(path) {
  const pts = [];
  const walk = (p) => {
    if (!Array.isArray(p)) return;
    if (p.length && Array.isArray(p[0])) { for (const q of p) walk(q); return; }
    if (p[0] === 'R') {
      const [, x, y, w, h] = p;
      pts.push([x, y], [x + w, y - h]);
      return;
    }
    if (p[0] === 'CIRCLE') {
      const [, cx, cy, r] = p;
      pts.push([cx - r, cy - r], [cx + r, cy + r]);
      return;
    }
    // 平面写法 [x0, y0, "L", x1, y1, x2, y2, "ARC", 角度, x3, y3, "L", ...]：数字两两成点；"ARC"/"CARC" 后面先跟一个角度（不是坐标），再是终点。
    // 圆弧只取两个端点（弧上凸出的部分不计，外框略偏小）。
    let i = 0;
    while (i < p.length) {
      const t = p[i];
      if (typeof t === 'string') { i += (t === 'ARC' || t === 'CARC') ? 2 : 1; continue; }
      if (typeof p[i + 1] === 'number') { pts.push([t, p[i + 1]]); i += 2; } else i += 1;
    }
  };
  walk(path);
  return pts;
}

/** 一圈路径 → 沿线的点，圆弧、贝塞尔按不超过 0.25 mil 的弦高采样；用于板框和填充块这类要算准边界的形状。 */
export function tracePath(path) {
  let p = path;
  while (Array.isArray(p) && Array.isArray(p[0])) p = p[0];
  if (!Array.isArray(p)) return [];
  const pts = [], at = () => pts.at(-1);
  // 从当前点画圆弧到 [x, y]，deg 为逆时针转角
  const arc = (deg, x, y) => {
    const [x0, y0] = at(), a = deg * Math.PI / 180, chord = Math.hypot(x - x0, y - y0);
    if (a && chord > 1e-6) {
      const r = chord / 2 / Math.sin(Math.abs(a) / 2), k = 1 / 2 / Math.tan(a / 2);
      const cx = (x0 + x) / 2 - (y - y0) * k, cy = (y0 + y) / 2 + (x - x0) * k, from = Math.atan2(y0 - cy, x0 - cx);
      const n = Math.max(1, Math.ceil(Math.abs(a) / (2 * Math.acos(Math.max(0, 1 - 0.25 / r)))));
      for (let i = 1; i < n; i += 1) pts.push([cx + r * Math.cos(from + a * i / n), cy + r * Math.sin(from + a * i / n)]);
    }
    pts.push([x, y]);
  };
  if (p[0] === 'CIRCLE') {
    const [, cx, cy, r] = p;
    pts.push([cx + r, cy]); arc(180, cx - r, cy); arc(180, cx + r, cy);
    return pts;
  }
  if (p[0] === 'R') {
    const [, x, y, w, h, , r = 0] = p;
    if (!r) return [[x, y - h], [x + w, y - h], [x + w, y], [x, y]];
    pts.push([x + r, y - h], [x + w - r, y - h]); arc(90, x + w, y - h + r);
    pts.push([x + w, y - r]); arc(90, x + w - r, y);
    pts.push([x + r, y]); arc(90, x, y - r);
    pts.push([x, y - h + r]); arc(90, x + r, y - h);
    return pts;
  }
  let mode = 'L';
  for (let i = 0; i < p.length;) {
    if (typeof p[i] === 'string') { mode = p[i]; i += 1; }
    else if (mode === 'ARC' || mode === 'CARC') { arc(p[i], p[i + 1], p[i + 2]); i += 3; }
    else if (mode === 'C') {
      const [a, b] = at(), [c, d, e, f, g, h] = p.slice(i, i + 6);
      for (let t = 1; t <= 16; t += 1) {
        const v = t / 16, u = 1 - v, mix = (q0, q1, q2, q3) => u ** 3 * q0 + 3 * u * u * v * q1 + 3 * u * v * v * q2 + v ** 3 * q3;
        pts.push([mix(a, c, e, g), mix(b, d, f, h)]);
      }
      i += 6;
    } else { pts.push([p[i], p[i + 1]]); i += 2; }
  }
  return pts;
}

export function boundsOf(points) {
  if (!points.length) return null;
  let x1 = Infinity; let y1 = Infinity; let x2 = -Infinity; let y2 = -Infinity;
  for (const [x, y] of points) { if (x < x1) x1 = x; if (y < y1) y1 = y; if (x > x2) x2 = x; if (y > y2) y2 = y; }
  return { x1, y1, x2, y2 };
}

/**
 * @param {object} doc FOOTPRINT 文档
 * @returns {{uuid: string, title: string, pads: object[], bbox: object, outline: object|null, layersUsed: object, warnings: string[]}}
 *   pad：{ id（PAD 记录 id）, num, at: [x, y]（封装坐标）, w, h（外接矩形宽高，已按 padAngle 换算）, shape, angle, layer（1 顶、2 底、12 多层）, hole: {type, w, h}|null, plated }
 */
export function readFootprint(doc) {
  const warnings = [];
  const meta = (doc.records.get('META\u0001META') || {}).body || {};
  const canvas = liveRecords(doc, 'CANVAS')[0]?.body, ox = num(canvas?.originX), oy = num(canvas?.originY);
  const pads = [];
  for (const r of liveRecords(doc, 'PAD')) {
    const b = r.body;
    const dp = b.defaultPad || {};
    let w = num(dp.width); let h = num(dp.height);
    const ang = num(b.padAngle);
    const a = ((ang % 360) + 360) % 360;
    const quarter = a % 90 === 0;
    if (quarter) { if (a === 90 || a === 270) { const t = w; w = h; h = t; } } else {
      const t = (a * Math.PI) / 180;
      const W = Math.abs(w * Math.cos(t)) + Math.abs(h * Math.sin(t));
      const H = Math.abs(w * Math.sin(t)) + Math.abs(h * Math.cos(t));
      w = W; h = H;
    }
    // 多边形焊盘没有宽高，路径是封装坐标（已含旋转）：是矩形就按矩形，其余留轮廓。
    let at = [num(b.centerX) - ox, num(b.centerY) - oy], shape = dp.padType || 'RECT', points = null;
    if (shape === 'POLYGON') {
      const pts = tracePath(dp.path).map(([x, y]) => [x - ox, y - oy]), e = boundsOf(pts);
      if (e) {
        w = e.x2 - e.x1; h = e.y2 - e.y1;
        const area = Math.abs(pts.reduce((s, [x, y], i) => { const [p, q] = pts[(i + 1) % pts.length]; return s + x * q - p * y; }, 0)) / 2;
        if (area > 0.98 * w * h) { at = [(e.x1 + e.x2) / 2, (e.y1 + e.y2) / 2]; shape = 'RECT'; } else points = pts.map((q) => q.map(r3));
      }
    }
    let hole = null;
    if (b.hole && (num(b.hole.width) > 0 || num(b.hole.height) > 0)) hole = { type: b.hole.holeType || 'ROUND', w: num(b.hole.width), h: num(b.hole.height) };
    const specials = Array.isArray(b.specialPad) ? b.specialPad.length : 0;
    if (specials) warnings.push(`焊盘 ${b.num} 有 ${specials} 个特殊形状（specialPad），按默认形状的外接矩形处理`);
    pads.push({
      id: r.id, num: String(b.num), at: at.map(r3),
      w: r3(w), h: r3(h), shape, ...(points ? { points } : {}), angle: ang, layer: num(b.layerId, 1), hole, plated: b.plated !== false
    });
  }
  // 多层上的填充块是器件自带的开孔（USB 座的定位柱孔、铣槽），不镀铜、没有网络，按外接矩形当障碍。
  const cuts = [];
  for (const r of liveRecords(doc, 'FILL')) {
    if (num(r.body.layerId) !== 12 || !Array.isArray(r.body.path)) continue;
    for (const path of Array.isArray(r.body.path[0]) ? r.body.path : [r.body.path]) {
      const e = boundsOf(tracePath(path));
      if (!e) continue;
      const w = r3(e.x2 - e.x1), h = r3(e.y2 - e.y1), round = Math.abs(w - h) < 1; // 圆孔也有画成折线的
      cuts.push({ num: `孔${cuts.length + 1}`, at: [r3((e.x1 + e.x2) / 2 - ox), r3((e.y1 + e.y2) / 2 - oy)], w: round ? Math.max(w, h) : w, h: round ? Math.max(w, h) : h,
        shape: round ? 'ELLIPSE' : 'OVAL', layer: 12, hole: round ? { type: 'ROUND', w: Math.max(w, h), h: Math.max(w, h) } : { type: 'SLOT', w, h }, plated: false });
    }
  }
  // 器件外框：优先“元件外形/占位”层 48 与丝印外框 3 中的 POLY/FILL；都没有就只用焊盘
  const polyPts = { 48: [], 3: [], 1: [], 12: [] };
  const layersUsed = {};
  for (const t of ['POLY', 'FILL']) {
    for (const r of liveRecords(doc, t)) {
      const L = num(r.body.layerId);
      layersUsed[L] = (layersUsed[L] || 0) + 1;
      if (polyPts[L]) polyPts[L].push(...pathPoints(r.body.path).map(([x, y]) => [x - ox, y - oy]));
    }
  }
  const padPts = [];
  for (const p of pads) padPts.push([p.at[0] - p.w / 2, p.at[1] - p.h / 2], [p.at[0] + p.w / 2, p.at[1] + p.h / 2]);
  let src = '仅焊盘';
  let b = boundsOf(polyPts[48]);
  if (b) src = '层 48（元件外形）'; else { b = boundsOf(polyPts[3]); if (b) src = '层 3（顶层丝印）'; }
  const pb = boundsOf(padPts);
  const all = boundsOf([...padPts, ...(b ? [[b.x1, b.y1], [b.x2, b.y2]] : [])]);
  return { uuid: doc.uuid, title: String(meta.title || ''), pads, cuts, bbox: all, bodyBBox: b, padBBox: pb, bboxSource: src, layersUsed, warnings };
}
