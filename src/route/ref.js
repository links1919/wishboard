// 位置与布线元素引用解析（任务 04d1 第 3 节，供 route edit、route hotspots、预览图与 04d2 共用）。
//   1. 区域：
//      - 格子：@C3 或 @C3:F4（列 A、B、C… 从左到右，行 1、2、3… 从下到上，默认 250 mil 一格；前面的 @ 不可省）
//      - 板边：edge:top / edge:bottom / edge:left / edge:right，可带宽度如 edge:top/150（默认 100 mil）
//      - 矩形：[x1, y1, x2, y2]（mil）
//   2. 焊盘：位号.焊盘号，例如 C1.2
//   3. 走线和过孔：走线 t12，其中第 3 段 t12.3，过孔 v7（1 起全板唯一编号，不带网络名）
import * as G from '../geom/index.js';
import { copperLayers } from '../geom/layers.js';
import { InputError } from '../lint/load.js';

export const DEFAULT_GRID_CELL = 250; // mil
export const DEFAULT_EDGE_BAND = 100; // mil

/** 0-based 列号 → Excel 风格列名（0→A, 25→Z, 26→AA）。 */
export function colToLetters(col) {
  let n = col + 1;
  let s = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

/** 列名（A..Z, AA..）→ 0-based 列号。非法返回 -1。 */
export function lettersToCol(letters) {
  if (!/^[A-Z]+$/.test(letters)) return -1;
  let n = 0;
  for (let i = 0; i < letters.length; i += 1) {
    n = n * 26 + (letters.charCodeAt(i) - 64);
  }
  return n - 1;
}

/** 板子粗网格的列数、行数。 */
export function boardGridDims(board, cellSize = DEFAULT_GRID_CELL) {
  const W = Number(board && board.width) || 0;
  const H = Number(board && board.height) || 0;
  return {
    W,
    H,
    cellSize,
    cols: Math.max(1, Math.ceil(W / cellSize)),
    rows: Math.max(1, Math.ceil(H / cellSize))
  };
}

/** 板坐标点 → 所属格子标签（如 @C3）。 */
export function cellOfPoint(pt, board, cellSize = DEFAULT_GRID_CELL) {
  const { cols, rows } = boardGridDims(board, cellSize);
  const c = Math.max(0, Math.min(cols - 1, Math.floor(pt[0] / cellSize)));
  const r = Math.max(0, Math.min(rows - 1, Math.floor(pt[1] / cellSize)));
  return `@${colToLetters(c)}${r + 1}`;
}

/** 矩形 → 覆盖的格子标签（如 @C3 或 @C3:D4）。 */
export function cellsOfRect(rect, board, cellSize = DEFAULT_GRID_CELL) {
  const { cols, rows } = boardGridDims(board, cellSize);
  const c1 = Math.max(0, Math.min(cols - 1, Math.floor(rect.x1 / cellSize)));
  const c2 = Math.max(0, Math.min(cols - 1, Math.floor(Math.max(rect.x1, rect.x2 - 1e-6) / cellSize)));
  const r1 = Math.max(0, Math.min(rows - 1, Math.floor(rect.y1 / cellSize)));
  const r2 = Math.max(0, Math.min(rows - 1, Math.floor(Math.max(rect.y1, rect.y2 - 1e-6) / cellSize)));
  const a = `${colToLetters(c1)}${r1 + 1}`;
  const b = `${colToLetters(c2)}${r2 + 1}`;
  return a === b ? `@${a}` : `@${a}:${b}`;
}

/** 走线、线段、过孔的 1-based 全板唯一编号。 */
export const trackId = (ti) => `t${ti + 1}`;
export const segId = (ti, si) => `t${ti + 1}.${si + 1}`;
export const viaId = (vi) => `v${vi + 1}`;

/**
 * 解析区域写法：@C3、@C3:F4、edge:top[/150]、[x1, y1, x2, y2]。
 * @param {string|number[]} spec
 * @param {{ width: number, height: number }} board
 * @param {{ cellSize?: number }} [opts]
 * @returns {{ kind: 'grid'|'edge'|'rect', raw: string|number[], rect: { x1: number, y1: number, x2: number, y2: number }, label: string }}
 */
export function parseRegion(spec, board, opts = {}) {
  const cellSize = Number(opts.cellSize) > 0 ? Number(opts.cellSize) : DEFAULT_GRID_CELL;
  const { W, H, cols, rows } = boardGridDims(board, cellSize);
  if (!(W > 0 && H > 0)) throw new InputError('缺少有效的板框尺寸，无法解析区域');

  // 矩形数组 [x1, y1, x2, y2]
  if (Array.isArray(spec)) {
    if (spec.length !== 4 || !spec.every((v) => typeof v === 'number' && Number.isFinite(v))) {
      throw new InputError(`矩形区域必须是 4 个有限数字 [x1, y1, x2, y2]，收到 ${JSON.stringify(spec)}`);
    }
    const x1 = Math.min(spec[0], spec[2]);
    const x2 = Math.max(spec[0], spec[2]);
    const y1 = Math.min(spec[1], spec[3]);
    const y2 = Math.max(spec[1], spec[3]);
    if (x2 - x1 <= 1e-6 || y2 - y1 <= 1e-6) throw new InputError(`矩形区域面积为 0：${JSON.stringify(spec)}`);
    return { kind: 'rect', raw: spec, rect: { x1, y1, x2, y2 }, label: `[${G.round(x1, 1)}, ${G.round(y1, 1)}, ${G.round(x2, 1)}, ${G.round(y2, 1)}]` };
  }

  if (typeof spec !== 'string' || !spec.trim()) {
    throw new InputError(`区域格式错误：收到 ${JSON.stringify(spec)}`);
  }
  const s = spec.trim();

  // 字符串形式的矩形 "[x1, y1, x2, y2]"
  if (s.startsWith('[') && s.endsWith(']')) {
    const nums = s.slice(1, -1).split(',').map((x) => Number(x.trim()));
    return parseRegion(nums, board, opts);
  }

  // 格子：@C3 或 @C3:F4（必须带 @，避免与器件位号 C3 混淆）
  if (s.startsWith('@')) {
    const body = s.slice(1).toUpperCase();
    const m = /^([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/.exec(body);
    if (!m) throw new InputError(`格子区域格式错误 "${spec}"，应为 @C3 或 @C3:F4`);
    const c1 = lettersToCol(m[1]);
    const r1 = Number(m[2]) - 1;
    const c2 = m[3] ? lettersToCol(m[3]) : c1;
    const r2 = m[4] ? Number(m[4]) - 1 : r1;
    if (c1 < 0 || c2 < 0 || r1 < 0 || r2 < 0 || c1 >= cols || c2 >= cols || r1 >= rows || r2 >= rows) {
      throw new InputError(`格子区域 "${spec}" 超出板子范围（有效列 A～${colToLetters(cols - 1)}，行 1～${rows}）`);
    }
    const loC = Math.min(c1, c2); const hiC = Math.max(c1, c2);
    const loR = Math.min(r1, r2); const hiR = Math.max(r1, r2);
    const rect = {
      x1: loC * cellSize,
      y1: loR * cellSize,
      x2: Math.min(W, (hiC + 1) * cellSize),
      y2: Math.min(H, (hiR + 1) * cellSize)
    };
    return { kind: 'grid', raw: spec, rect, label: s.toUpperCase() };
  }

  // 板边：edge:top[/150]
  if (s.toLowerCase().startsWith('edge:')) {
    const m = /^edge:(top|bottom|left|right)(?:\/([0-9]+(?:\.[0-9]+)?))?$/i.exec(s);
    if (!m) throw new InputError(`板边区域格式错误 "${spec}"，应为 edge:top|bottom|left|right[/宽度mil]`);
    const side = m[1].toLowerCase();
    const band = m[2] !== undefined ? Number(m[2]) : DEFAULT_EDGE_BAND;
    if (!(band > 0)) throw new InputError(`板边区域宽度必须大于 0："${spec}"`);
    let rect;
    if (side === 'top') rect = { x1: 0, y1: Math.max(0, H - band), x2: W, y2: H };
    else if (side === 'bottom') rect = { x1: 0, y1: 0, x2: W, y2: Math.min(H, band) };
    else if (side === 'left') rect = { x1: 0, y1: 0, x2: Math.min(W, band), y2: H };
    else rect = { x1: Math.max(0, W - band), y1: 0, x2: W, y2: H };
    return { kind: 'edge', raw: spec, side, band, rect, label: s.toLowerCase() };
  }

  // 如果看起来像 C3 但没写 @，给出明确提示
  if (/^[A-Za-z]+\d+(?::[A-Za-z]+\d+)?$/.test(s)) {
    throw new InputError(`区域 "${spec}" 缺少前缀 @（格子请写 @${s.toUpperCase()}，以免与器件位号 ${s} 混淆）`);
  }
  throw new InputError(`无法识别的区域写法 "${spec}"（支持 @C3、@C3:F4、edge:top/150、[x1,y1,x2,y2]）`);
}

/**
 * 解析焊盘引用（位号.焊盘号，如 C1.2）。
 * @param {string} spec
 * @param {object} ctx buildContext({ design, geometry })
 */
export function parsePadRef(spec, ctx) {
  if (typeof spec !== 'string' || !spec.trim()) throw new InputError(`焊盘引用不能为空`);
  const s = spec.trim();
  if (s.startsWith('@')) throw new InputError(`"${spec}" 是格子区域写法，不是焊盘（焊盘写 位号.焊盘号，如 C1.2）`);
  const dot = s.indexOf('.');
  if (dot <= 0 || dot === s.length - 1) throw new InputError(`焊盘引用格式错误 "${spec}"，应为 位号.焊盘号（例如 C1.2）`);
  const ref = s.slice(0, dot);
  const num = s.slice(dot + 1);
  const pad = (ctx.pads || []).find((p) => p.ref === ref && String(p.num) === num);
  if (!pad) {
    const partPads = (ctx.pads || []).filter((p) => p.ref === ref).map((p) => p.num);
    if (partPads.length) throw new InputError(`器件 ${ref} 没有焊盘 ${num}（已有焊盘：${partPads.join('、')}）`);
    throw new InputError(`设计中不存在焊盘 "${spec}"`);
  }
  return pad;
}

/**
 * 解析走线、线段、过孔编号：t12、t12.3、v7（1-based）。
 * @param {string} spec
 * @param {object} design
 */
export function parseElementRef(spec, design) {
  if (typeof spec !== 'string' || !spec.trim()) throw new InputError('元素编号不能为空');
  const s = spec.trim();
  const tracks = (design.pcb && design.pcb.tracks) || [];
  const vias = (design.pcb && design.pcb.vias) || [];

  const mt = /^t(\d+)(?:\.(\d+))?$/.exec(s);
  if (mt) {
    const ti = Number(mt[1]) - 1;
    if (ti < 0 || ti >= tracks.length) {
      throw new InputError(`走线编号 "${spec}" 不存在（当前共有 ${tracks.length} 条走线，有效范围 t1～t${tracks.length}）`);
    }
    const track = tracks[ti];
    if (mt[2] !== undefined) {
      const segCount = Math.max(0, (track.points || []).length - 1);
      const si = Number(mt[2]) - 1;
      if (si < 0 || si >= segCount) {
        throw new InputError(`线段编号 "${spec}" 不存在（${trackId(ti)} 共有 ${segCount} 段，有效范围 ${trackId(ti)}.1～${trackId(ti)}.${segCount}）`);
      }
      return { kind: 'segment', id: segId(ti, si), ti, si, track, a: track.points[si], b: track.points[si + 1] };
    }
    return { kind: 'track', id: trackId(ti), ti, track };
  }

  const mv = /^v(\d+)$/.exec(s);
  if (mv) {
    const vi = Number(mv[1]) - 1;
    if (vi < 0 || vi >= vias.length) {
      throw new InputError(`过孔编号 "${spec}" 不存在（当前共有 ${vias.length} 个过孔，有效范围 v1～v${vias.length}）`);
    }
    return { kind: 'via', id: viaId(vi), vi, via: vias[vi] };
  }

  throw new InputError(`无法识别的元素编号 "${spec}"（走线用 t12，线段用 t12.3，过孔用 v7）`);
}

/** 点 p 在线段 a→b 上的最近点。 */
export function closestPointOnSegment(p, a, b) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  if (len2 < 1e-12) return [a[0], a[1]];
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2));
  return [a[0] + dx * t, a[1] + dy * t];
}

/** 两条线段 a→b 与 c→d 之间距离最近的一对点 [pOnAB, pOnCD]。 */
export function closestPairOnSegments(a, b, c, d) {
  // 若相交，求精确交点
  if (G.segmentsIntersect(a, b, c, d)) {
    const r = [b[0] - a[0], b[1] - a[1]];
    const s = [d[0] - c[0], d[1] - c[1]];
    const denom = r[0] * s[1] - r[1] * s[0];
    if (Math.abs(denom) > 1e-12) {
      const qp = [c[0] - a[0], c[1] - a[1]];
      const t = Math.max(0, Math.min(1, (qp[0] * s[1] - qp[1] * s[0]) / denom));
      const p = [a[0] + r[0] * t, a[1] + r[1] * t];
      return [p, p.slice()];
    }
  }
  const cands = [
    [a, closestPointOnSegment(a, c, d)],
    [b, closestPointOnSegment(b, c, d)],
    [closestPointOnSegment(c, a, b), c],
    [closestPointOnSegment(d, a, b), d]
  ];
  let best = cands[0];
  let bestD = G.dist(best[0], best[1]);
  for (let i = 1; i < cands.length; i += 1) {
    const dist = G.dist(cands[i][0], cands[i][1]);
    if (dist < bestD) { bestD = dist; best = cands[i]; }
  }
  return [best[0].slice(), best[1].slice()];
}

/** 一组线段上离点 p 最近的点。 */
export function closestPointOnSegList(p, segs) {
  let best = segs[0][0].slice();
  let bestD = Infinity;
  for (const [a, b] of segs) {
    const q = closestPointOnSegment(p, a, b);
    const d = G.dist(p, q);
    if (d < bestD) { bestD = d; best = q; }
  }
  return best;
}

/** 两组线段之间距离最近的一对点 [pOnA, pOnB]。 */
export function closestPairBetweenSegLists(segsA, segsB) {
  let best = [segsA[0][0].slice(), segsB[0][0].slice()];
  let bestD = Infinity;
  for (const [a, b] of segsA) {
    for (const [c, d] of segsB) {
      const pair = closestPairOnSegments(a, b, c, d);
      const dist = G.dist(pair[0], pair[1]);
      if (dist < bestD) { bestD = dist; best = pair; }
    }
  }
  return best;
}

/**
 * 解析端点写法（供 draw 和 route 使用）：
 *   - 坐标数组 [x, y]
 *   - 焊盘字符串 "C1.2"
 *   - 过孔编号 "v7"
 *   - 走线/线段编号 "t12"、"t12.3"（返回 segments，供调用方按对方位置取最近点；若给定 targetPt 直接求最近点）
 */
export function resolvePointRef(spec, ctx, design, { targetPt = null } = {}) {
  if (Array.isArray(spec)) {
    if (spec.length !== 2 || !spec.every((v) => typeof v === 'number' && Number.isFinite(v))) {
      throw new InputError(`坐标必须是 [x, y] 两个有限数字，收到 ${JSON.stringify(spec)}`);
    }
    return { kind: 'point', at: [spec[0], spec[1]], label: `(${G.round(spec[0], 1)}, ${G.round(spec[1], 1)})` };
  }
  if (typeof spec === 'string') {
    const s = spec.trim();
    if (/^v\d+$/.test(s)) {
      const el = parseElementRef(s, design);
      return { kind: 'via', at: el.via.at.slice(), via: el.via, vi: el.vi, net: el.via.net, layers: copperLayers(design), label: el.id };
    }
    if (/^t\d+(\.\d+)?$/.test(s)) {
      const el = parseElementRef(s, design);
      const segs = el.kind === 'segment'
        ? [[el.a, el.b]]
        : el.track.points.slice(1).map((p, i) => [el.track.points[i], p]);
      const at = targetPt ? closestPointOnSegList(targetPt, segs) : segs[0][0].slice();
      return { kind: el.kind, at, segments: segs, track: el.track, ti: el.ti, si: el.si, net: el.track.net, layers: [el.track.layer], label: el.id };
    }
    const pad = parsePadRef(s, ctx);
    return { kind: 'pad', at: pad.at.slice(), pad, net: pad.net, layers: pad.layers, label: `${pad.ref}.${pad.num}` };
  }
  if (spec && typeof spec === 'object') {
    if (Array.isArray(spec.at)) return resolvePointRef(spec.at, ctx, design, { targetPt });
    if (typeof spec.pad === 'string') return resolvePointRef(spec.pad, ctx, design, { targetPt });
    if (typeof spec.via === 'string') return resolvePointRef(spec.via, ctx, design, { targetPt });
  }
  throw new InputError(`无法识别的端点写法：${JSON.stringify(spec)}`);
}
