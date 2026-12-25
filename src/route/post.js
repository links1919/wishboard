// 布完以后的优化：
//   1. 合并共线的点；
//   2. 拉直：一段折线换成更短的水平、竖直或 45° 线段（一段，或一段斜线 + 一段直线），
//      要求 querySegment 按真实几何复核不违规、按规则代价不变差、拐角仍 ≤ 45°；
//      传入 diagMax 时，不把折线拉直成超过 diagMax 的长斜线；
//   3. 去掉多余的过孔：换层后又马上换回来的，中间一段能放回原层就不换层；
//   4. 正交化（WL-RTE-014，作者经验 E9）：找出长度超过 diagMax 的斜线段，尝试换成横平竖直为主、倒角 ≤ diagMax 的形状
//      （L 形、Z 形、“短斜 + 直线 + 短斜”、以及窄斜向通道里的两段阶梯），每个候选都用 querySegment 按真实几何复核
//      （间距、板边、禁布区、不新增过孔、不与其他走线交叉、无 90° 拐角），选规则代价最低的；都不合格则保留原斜线并记为例外；
//   5. 少弯拉直（03g，WL-RTE-016 / 作者经验 E12）：对连续 2～6 段尝试换成弯最少的合法形状（直线、1 弯、倒角 L、倒角 Z），
//      用 querySegment 按真实几何复核，不新增过孔、不新增 T 形接头、不新增超长斜线和高优先级罚分，按弯数优先再看长度选择；
//   6. 收窄引出段：进入小焊盘的那一段单独成一条走线，线宽用收窄宽度（位置记进 meta.wishboard.routing.necks）。
import * as G from '../geom/index.js';
import { dirOf, insidePad } from './space.js';
import { costFactor, cellPenalties } from './astar.js';
import { logicalBends, simpleShapeCandidates } from '../lint/routing-beauty.js';

const r1 = (v) => Math.round(v * 10) / 10;
const r3 = (v) => Math.round(v * 1000) / 1000;
const pt = (p) => [r3(p[0]), r3(p[1])];
const same = (a, b) => Math.abs(a[0] - b[0]) < 1e-6 && Math.abs(a[1] - b[1]) < 1e-6;
const turnOk = (d1, d2) => d1 < 0 || d2 < 0 ? false : ((d2 - d1 + 8) % 8 === 0 || (d2 - d1 + 8) % 8 === 1 || (d2 - d1 + 8) % 8 === 7);
const segDir = (a, b) => dirOf(b[0] - a[0], b[1] - a[1]);
const isDiagSeg = (a, b) => { const d = segDir(a, b); return d < 0 || (d & 1) === 1; };
const isLongDiag = (a, b, diagMax) => diagMax > 0 && isDiagSeg(a, b) && G.dist(a, b) > diagMax + 1e-6;

/** 去掉重复点和共线的中间点。 */
export function mergeCollinear(points) {
  const pts = [];
  for (const p of points) if (!pts.length || !same(pts[pts.length - 1], p)) pts.push(p);
  if (pts.length < 3) return pts;
  const out = [pts[0]];
  for (let i = 1; i < pts.length - 1; i += 1) {
    const d1 = segDir(out[out.length - 1], pts[i]);
    const d2 = segDir(pts[i], pts[i + 1]);
    if (d1 >= 0 && d1 === d2) continue;
    out.push(pts[i]);
  }
  out.push(pts[pts.length - 1]);
  return out;
}

/** 一条折线的拐角是否都 ≤ 45°，首段方向在 startMask 里，末段方向在 endMask 里。 */
export function polylineOk(pts, startMask = 0xff, endMask = 0xff) {
  if (pts.length < 2) return true;
  const dirs = [];
  for (let i = 1; i < pts.length; i += 1) {
    const d = segDir(pts[i - 1], pts[i]);
    if (d < 0) return false;
    dirs.push(d);
  }
  if (!((startMask >> dirs[0]) & 1)) return false;
  if (!((endMask >> dirs[dirs.length - 1]) & 1)) return false;
  for (let i = 1; i < dirs.length; i += 1) if (!turnOk(dirs[i - 1], dirs[i])) return false;
  return true;
}

/** 折线是否自交（任意两条不相邻线段相交或接触）。 */
function selfIntersects(pts) {
  for (let i = 1; i < pts.length; i += 1) {
    for (let j = i + 2; j < pts.length; j += 1) {
      if (G.segmentsIntersect(pts[i - 1], pts[i], pts[j - 1], pts[j])) return true;
    }
  }
  return false;
}

/** 按搜索用的代价场给折线算代价（逐格采样）+ 拐弯罚分。 */
export function polylineCost(S, factor, L, pts) {
  const g = S.grid;
  const C = S.p.cost;
  let cost = 0;
  let prev = -1;
  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1]; const b = pts[i];
    const d = segDir(a, b);
    const len = G.dist(a, b);
    const n = Math.max(1, Math.round(len / (d & 1 ? g.step * Math.SQRT2 : g.step)));
    for (let k = 1; k <= n; k += 1) {
      const x = a[0] + ((b[0] - a[0]) * k) / n; const y = a[1] + ((b[1] - a[1]) * k) / n;
      const ii = Math.min(g.nx - 1, Math.max(0, Math.round(x / g.step)));
      const jj = Math.min(g.ny - 1, Math.max(0, Math.round(y / g.step)));
      cost += (len / n) * factor(g.cell(ii, jj), L, d) * (d & 1 ? C.diagonal : 1);
    }
    if (prev >= 0 && d !== prev) cost += C.turn;
    prev = d;
  }
  return cost;
}

/** a、b 之间的水平 / 竖直 / 45° 连法：一段，或两段（先斜后直、先直后斜）。 */
function octiLinks(a, b) {
  const dx = b[0] - a[0]; const dy = b[1] - a[1];
  if (dirOf(dx, dy) >= 0) return [[]];
  const s = Math.min(Math.abs(dx), Math.abs(dy));
  const diag = [Math.sign(dx) * s, Math.sign(dy) * s];
  return [[pt([a[0] + diag[0], a[1] + diag[1]])], [pt([b[0] - diag[0], b[1] - diag[1]])]];
}

/** 线段 [a, b] 在层 L 上是否落入禁止集合 avoidTrack（如链段禁止接触同网其他焊盘/已有铜）。 */
function hitsAvoidTrack(S, avoidTrack, L, a, b) {
  if (!avoidTrack || !avoidTrack.size) return false;
  const g = S.grid;
  const off = g.off(L);
  const len = G.dist(a, b);
  const steps = Math.max(1, Math.ceil(len / (g.step * 0.5)));
  for (let k = 0; k <= steps; k += 1) {
    const t = k / steps;
    const x = a[0] + (b[0] - a[0]) * t;
    const y = a[1] + (b[1] - a[1]) * t;
    const i = Math.min(g.nx - 1, Math.max(0, Math.round(x / g.step)));
    const j = Math.min(g.ny - 1, Math.max(0, Math.round(y / g.step)));
    if (avoidTrack.has(off + g.cell(i, j))) return true;
  }
  return false;
}

/**
 * 拉直一条同层折线。
 * @param {{net, w, L, startMask, endMask, factor, diagMax?}} o
 */
export function straighten(S, pts0, o) {
  let pts = mergeCollinear(pts0);
  const diagMax = o.diagMax > 0 ? o.diagMax : 0;
  const checkFn = o.checkFn || (o.checkFixed ? (a, b) => S.checkFixed(o.net, o.L, a, b, o.w) : (a, b) => S.check(o.net, o.L, a, b, o.w));
  const avoidTrack = o.avoidTrack || null;
  const pins = Array.isArray(o.pinPoints) && o.pinPoints.length ? o.pinPoints : null;
  const spansPin = (i, j) => {
    if (!pins) return false;
    for (let k = i + 1; k < j; k += 1) {
      if (pins.some((p) => G.dist(pts[k], p) <= 10)) return true;
    }
    return false;
  };
  const clear = (seq) => {
    for (let i = 1; i < seq.length; i += 1) {
      if (hitsAvoidTrack(S, avoidTrack, o.L, seq[i - 1], seq[i])) return false;
      if (checkFn(seq[i - 1], seq[i]).length) return false;
    }
    return true;
  };
  let total = polylineCost(S, o.factor, o.L, pts);
  for (let guard = 0; guard < 200; guard += 1) {
    let changed = false;
    outer: for (let i = 0; i < pts.length - 2; i += 1) {
      for (let j = pts.length - 1; j >= i + 2; j -= 1) {
        if (spansPin(i, j)) continue;
        for (const mid of octiLinks(pts[i], pts[j])) {
          const link = [pts[i], ...mid, pts[j]];
          if (diagMax > 0 && link.slice(1).some((q, k) => isLongDiag(link[k], q, diagMax))) continue;
          const cand = mergeCollinear([...pts.slice(0, i + 1), ...mid, ...pts.slice(j)]);
          if (diagMax > 0 && cand.slice(1).some((q, k) => isLongDiag(cand[k], q, diagMax)) && countLongDiags(cand, diagMax) > countLongDiags(pts, diagMax)) continue;
          if (cand.length >= pts.length && G.polylineLength(cand) >= G.polylineLength(pts) - 1e-6) continue;
          if (!polylineOk(cand, o.startMask, o.endMask)) continue;
          const c = polylineCost(S, o.factor, o.L, cand);
          if (c >= total - 1e-6) continue;
          if (!clear(link)) continue;
          pts = cand; total = c; changed = true;
          break outer;
        }
      }
    }
    if (!changed) break;
  }
  return pts;
}

function countLongDiags(pts, diagMax) {
  let n = 0;
  for (let i = 1; i < pts.length; i += 1) if (isLongDiag(pts[i - 1], pts[i], diagMax)) n += 1;
  return n;
}

function snap(v, step) {
  return r3(Math.round(v / step) * step);
}

/** 区间 [lo, hi] 内均匀分布的网格对齐分点（含端点和中点，确定、去重、升序）。 */
function splitPoints(lo, hi, step) {
  if (hi < lo - 1e-6) return [];
  if (hi - lo < 1e-6) return [r3(lo)];
  const vals = [r3(lo), r3(hi)];
  const mid = snap((lo + hi) / 2, step);
  if (mid >= lo - 1e-6 && mid <= hi + 1e-6) vals.push(Math.min(hi, Math.max(lo, mid)));
  const divs = 8;
  for (let k = 1; k < divs; k += 1) {
    const u = snap(lo + ((hi - lo) * k) / divs, step);
    if (u >= lo - 1e-6 && u <= hi + 1e-6) vals.push(r3(Math.min(hi, Math.max(lo, u))));
  }
  vals.sort((a, b) => a - b);
  const out = [];
  for (const v of vals) if (!out.length || Math.abs(v - out[out.length - 1]) > 1e-6) out.push(v);
  return out;
}

/**
 * 为起止点 A、B 生成“横平竖直为主、所有 45° 倒角 ≤ diagMax”的候选子路径：
 *   - L 形（先横后竖、先竖后横，拐角处一段 45° 倒角）；
 *   - Z 形（横—竖—横、竖—横—竖，两处拐角各有 45° 倒角，含一侧直段收为 0 的变体）；
 *   - “短斜 + 直线 + 短斜”（两端各一段 ≤ diagMax 的 45° 斜线，中间是水平或竖直长线）；
 *   - 两段阶梯（窄斜向通道中单 L / 单 Z 受阻时，紧贴原斜线的 3 倒角正交阶梯）。
 */
function orthoCandidates(A, B, diagMax, step) {
  const dx = B[0] - A[0]; const dy = B[1] - A[1];
  const ax = Math.abs(dx); const ay = Math.abs(dy);
  if (ax < 1e-6 || ay < 1e-6) return [[A, B]];
  const sx = Math.sign(dx); const sy = Math.sign(dy);
  const maxLeg = Math.floor(((diagMax - 1e-3) / Math.SQRT2) * 1000) / 1000;
  if (maxLeg <= 0.1) return [];

  const legs = [];
  const maxGridLeg = Math.floor((maxLeg + 1e-6) / step) * step;
  for (let c = step; c <= maxGridLeg + 1e-6; c += step) legs.push(r3(c));
  if (!legs.length) {
    for (const c of [r3(maxLeg), r3(maxLeg / 2)]) if (c > 0.25) legs.push(c);
  }
  const minDim = Math.min(ax, ay);
  if (minDim > 0.1 && minDim <= maxLeg + 1e-6 && !legs.some((c) => Math.abs(c - minDim) < 1e-6)) legs.push(r3(minDim));
  legs.sort((a, b) => a - b);

  const out = [];

  // 1. L 形：先横后竖（L-HV）、先竖后横（L-VH）
  for (const c of legs) {
    if (c > minDim + 1e-6) continue;
    out.push([A, pt([B[0] - sx * c, A[1]]), pt([B[0], A[1] + sy * c]), B]);
    out.push([A, pt([A[0], B[1] - sy * c]), pt([A[0] + sx * c, B[1]]), B]);
  }

  // 2. Z 形：横—竖—横（Z-HVH）、竖—横—竖（Z-VHV）
  for (const c of legs) {
    if (2 * c < ay - 1e-6 && 2 * c <= ax + 1e-6) {
      for (const u of splitPoints(c, ax - c, step)) {
        out.push([
          A,
          pt([A[0] + sx * (u - c), A[1]]),
          pt([A[0] + sx * u, A[1] + sy * c]),
          pt([A[0] + sx * u, B[1] - sy * c]),
          pt([A[0] + sx * (u + c), B[1]]),
          B
        ]);
      }
    }
    if (2 * c < ax - 1e-6 && 2 * c <= ay + 1e-6) {
      for (const v of splitPoints(c, ay - c, step)) {
        out.push([
          A,
          pt([A[0], A[1] + sy * (v - c)]),
          pt([A[0] + sx * c, A[1] + sy * v]),
          pt([B[0] - sx * c, A[1] + sy * v]),
          pt([B[0], A[1] + sy * (v + c)]),
          B
        ]);
      }
    }
  }

  // 3. “短斜 + 直线 + 短斜”：两端各一段 ≤ diagMax 的 45° 斜线，中间是水平或竖直直线
  if (ay < ax - 1e-6 && ay <= 2 * maxLeg + 1e-6) {
    const c1List = [r3(ay / 2), snap(ay / 2, step), ...legs];
    for (const c1 of c1List) {
      const c2 = r3(ay - c1);
      if (c1 > 1e-6 && c1 <= maxLeg + 1e-6 && c2 > 1e-6 && c2 <= maxLeg + 1e-6) {
        out.push([A, pt([A[0] + sx * c1, A[1] + sy * c1]), pt([B[0] - sx * c2, B[1] - sy * c2]), B]);
      }
    }
  }
  if (ax < ay - 1e-6 && ax <= 2 * maxLeg + 1e-6) {
    const c1List = [r3(ax / 2), snap(ax / 2, step), ...legs];
    for (const c1 of c1List) {
      const c2 = r3(ax - c1);
      if (c1 > 1e-6 && c1 <= maxLeg + 1e-6 && c2 > 1e-6 && c2 <= maxLeg + 1e-6) {
        out.push([A, pt([A[0] + sx * c1, A[1] + sy * c1]), pt([B[0] - sx * c2, B[1] - sy * c2]), B]);
      }
    }
  }

  // 4. 两段正交阶梯（3 处倒角）：当单 L / 单 Z 被斜向走廊两侧的障碍挡住时，紧贴原斜线通过
  const stairLegs = legs.filter((c) => 3 * c < minDim - 1e-6).slice(0, 4);
  for (const c of stairLegs) {
    const xm = snap(ax / 2, step);
    const ym = snap(ay / 2, step);
    if (xm >= c - 1e-6 && ax - xm >= 2 * c - 1e-6 && ym >= 2 * c - 1e-6 && ay - ym >= c - 1e-6) {
      out.push([
        A,
        pt([A[0] + sx * (xm - c), A[1]]),
        pt([A[0] + sx * xm, A[1] + sy * c]),
        pt([A[0] + sx * xm, A[1] + sy * (ym - c)]),
        pt([A[0] + sx * (xm + c), A[1] + sy * ym]),
        pt([B[0] - sx * c, A[1] + sy * ym]),
        pt([B[0], A[1] + sy * (ym + c)]),
        B
      ]);
    }
    if (ym >= c - 1e-6 && ay - ym >= 2 * c - 1e-6 && xm >= 2 * c - 1e-6 && ax - xm >= c - 1e-6) {
      out.push([
        A,
        pt([A[0], A[1] + sy * (ym - c)]),
        pt([A[0] + sx * c, A[1] + sy * ym]),
        pt([A[0] + sx * (xm - c), A[1] + sy * ym]),
        pt([A[0] + sx * xm, A[1] + sy * (ym + c)]),
        pt([A[0] + sx * xm, B[1] - sy * c]),
        pt([A[0] + sx * (xm + c), B[1]]),
        B
      ]);
    }
  }

  return out;
}

/**
 * 正交化（第 3.1 节）：把长度超过 diagMax 的斜线段换成“横平竖直为主、倒角 ≤ diagMax”的形状。
 * 每个候选按真实几何用 querySegment（S.check）复核，不新增过孔、不与其他走线交叉、不产生 90° 拐角，选规则代价最低的。
 * 都不合格则保留原斜线，并记录到 exceptions 中（带原因）。
 * @param {import('./space.js').Space} S
 * @param {number[][]} pts0
 * @param {{net, w, L, factor, startMask?, endMask?, diagMax?, sameNetSegs?}} o
 * @returns {{points: number[][], exceptions: object[]}}
 */
export function orthogonalize(S, pts0, o) {
  let pts = mergeCollinear(pts0);
  const diagMax = o.diagMax !== undefined ? o.diagMax : S.p.diagMax;
  if (!(diagMax > 0)) return { points: pts, exceptions: [] };
  const startMask = o.startMask !== undefined ? o.startMask : 0xff;
  const endMask = o.endMask !== undefined ? o.endMask : 0xff;
  const sameNetSegs = o.sameNetSegs || [];
  const step = S.grid.step;
  const exceptions = [];
  const skipped = new Set();
  const segKey = (a, b) => `${a[0]},${a[1]}->${b[0]},${b[1]}`;

  for (let guard = 0; guard < 100; guard += 1) {
    let idx = -1;
    for (let i = 0; i < pts.length - 1; i += 1) {
      if (isLongDiag(pts[i], pts[i + 1], diagMax) && !skipped.has(segKey(pts[i], pts[i + 1]))) { idx = i; break; }
    }
    if (idx < 0) break;

    const origA = pts[idx]; const origB = pts[idx + 1];
    const origLen = G.dist(origA, origB);
    const origLongCount = countLongDiags(pts, diagMax);

    // 尝试替换单段 [idx, idx+1]，以及包含相邻直段的窗口 [idx-1, idx+1]、[idx, idx+2]、[idx-1, idx+2]
    const spans = [[idx, idx + 1]];
    if (idx >= 1) spans.push([idx - 1, idx + 1]);
    if (idx + 2 < pts.length) spans.push([idx, idx + 2]);
    if (idx >= 1 && idx + 2 < pts.length) spans.push([idx - 1, idx + 2]);

    const seen = new Set();
    let best = null;
    let tried = 0;
    let geomTried = 0;
    const blockers = new Map(); // obstacle label → min distance

    for (const [i0, j0] of spans) {
      const subs = orthoCandidates(pts[i0], pts[j0], diagMax, step);
      for (const sub of subs) {
        const cand = mergeCollinear([...pts.slice(0, i0), ...sub, ...pts.slice(j0 + 1)]);
        const key = cand.map((p) => `${p[0]},${p[1]}`).join(';');
        if (seen.has(key)) continue;
        seen.add(key);
        tried += 1;

        // 替换后长斜段数量必须严格减少，且子路径本身不能引入 > diagMax 的斜段
        if (countLongDiags(cand, diagMax) >= origLongCount) continue;
        const cleanSub = mergeCollinear(sub);
        if (countLongDiags(cleanSub, diagMax) > 0) continue;
        // 不能产生 90° / 锐角，且满足起止方向掩码
        if (!polylineOk(cand, startMask, endMask)) continue;
        // 不能自交
        if (selfIntersects(cand)) continue;
        // 不能与同层同网络已有走线内部交叉（不同网络的交叉由下面的 S.check 拦截）
        if (sameNetSegs.length && cleanSub.slice(1).some((q, k) => sameNetSegs.some(([sa, sb]) => G.segmentsCrossProper(cleanSub[k], q, sa, sb)))) continue;

        // 真实几何复核（间距、板边、禁布区、不与其他网络走线交叉、不碰链段禁止区）
        geomTried += 1;
        let hit = null;
        let hitAvoid = false;
        for (let k = 1; k < cand.length; k += 1) {
          if (hitsAvoidTrack(S, o.avoidTrack, o.L, cand[k - 1], cand[k])) { hitAvoid = true; break; }
          const v = S.check(o.net, o.L, cand[k - 1], cand[k], o.w);
          if (v.length) { hit = v; break; }
        }
        if (hitAvoid) continue;
        if (hit) {
          for (const h of hit) {
            const label = `${h.obstacle.id}${h.obstacle.net ? `（${h.obstacle.net}）` : ''}`;
            const prev = blockers.get(label);
            if (prev === undefined || h.distance < prev) blockers.set(label, h.distance);
          }
          continue;
        }

        const cost = polylineCost(S, o.factor, o.L, cand);
        const len = G.polylineLength(cand);
        const better = !best
          || cost < best.cost - 1e-6
          || (Math.abs(cost - best.cost) <= 1e-6 && (len < best.len - 1e-6
            || (Math.abs(len - best.len) <= 1e-6 && (cand.length < best.cand.length || (cand.length === best.cand.length && key < best.key)))));
        if (better) best = { cand, cost, len, key };
      }
    }

    if (best) {
      pts = best.cand;
    } else {
      skipped.add(segKey(origA, origB));
      const top = [...blockers.entries()].sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0])).slice(0, 3)
        .map(([lab, d]) => `${lab}（距 ${r1(d)} mil）`);
      const reason = geomTried > 0
        ? `通道太窄：${geomTried} 个正交候选均未通过间距/板边/禁布复核${top.length ? `（受阻于 ${top.join('、')}）` : ''}`
        : `端点方向受限：${tried} 个正交候选均无法在无 90° 拐角下衔接`;
      exceptions.push({ net: o.net, layer: o.L, from: origA, to: origB, length: r1(origLen), diagMax, tried, reason });
    }
  }

  return { points: pts, exceptions };
}

/** 计算一条折线在板边、连接器固定脚/本体、别的块等高优先级区内的罚分总和（用于保证少弯拉直不引入高优先级退化）。 */
function zonePenaltyOf(S, penOf, L, pts) {
  const g = S.grid;
  let penSum = 0;
  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1]; const b = pts[i];
    const d = segDir(a, b);
    const len = G.dist(a, b);
    if (len < 1e-9) continue;
    // WL-RTE-003 的 80 mil 平行板边限制仅适用于长度 ≥ 300 mil 的走线段；短段只计 edgeNear（40 mil）
    const countPar = len >= 300 - 1e-6;
    const n = Math.max(1, Math.round(len / (d & 1 ? g.step * Math.SQRT2 : g.step)));
    const dl = len / n;
    for (let k = 1; k <= n; k += 1) {
      const x = a[0] + ((b[0] - a[0]) * k) / n;
      const y = a[1] + ((b[1] - a[1]) * k) / n;
      const ii = Math.min(g.nx - 1, Math.max(0, Math.round(x / g.step)));
      const jj = Math.min(g.ny - 1, Math.max(0, Math.round(y / g.step)));
      const p = penOf(g.cell(ii, jj), L, d >= 0 ? d : 0);
      penSum += dl * (p.edgeNear + (countPar ? p.edgeParallel : 0) + p.connectorFix + p.connectorBody + p.otherBlock);
    }
  }
  return penSum;
}

/**
 * 少弯拉直后处理（03g 第 3.3 节）：
 * 对连续 2～6 段尝试换成弯最少的形状（直线、1 弯 45°+正交、倒角 L 形、倒角 Z 形），
 * 并尝试在焊盘内缩范围内微调起止端点以直线进入焊盘：
 *   - 用 querySegment（S.check）按真实几何复核合法；
 *   - 不新增过孔、不新增 T 形接头、不与同层同网络走线交叉；
 *   - 保留正交化约束（不新增 > diagMax 的斜段）、不新增高优先级区罚分；
 *   - 比较时先看逻辑弯数量，再看顶点数，再看长度，再看规则代价。
 * @param {import('./space.js').Space} S
 * @param {number[][]} pts0
 * @param {{net, w, L, factor, penOf?, startMask?, endMask?, diagMax?, sameNetSegs?, startPad?, endPad?}} o
 */
export function simplifyBends(S, pts0, o) {
  let pts = mergeCollinear(pts0);
  if (pts.length < 3) return pts;
  const diagMax = o.diagMax !== undefined ? o.diagMax : S.p.diagMax;
  const startMask = o.startMask !== undefined ? o.startMask : 0xff;
  const endMask = o.endMask !== undefined ? o.endMask : 0xff;
  const sameNetSegs = o.sameNetSegs || [];
  const penOf = o.penOf || null;
  const step = S.grid.step;
  const netPads = S.ctx.pads.filter((p) => p.net === o.net && p.layers.includes(o.L));
  const netVias = S.ctx.vias.filter((v) => v.net === o.net);
  const inPad = (p) => netPads.some((pd) => G.pointInRect(p, pd.rect, 0.01));
  const onVia = (p) => netVias.some((v) => G.dist(p, v.at) <= (v.diameter || S.via.D) / 2 + 0.01);

  // 检查新子段是否与同层同网络已有走线交叉或新增 T 形接头
  const hitsSameNet = (sub) => {
    if (!sameNetSegs.length) return false;
    for (let k = 1; k < sub.length; k += 1) {
      const a = sub[k - 1]; const b = sub[k];
      for (const [sa, sb] of sameNetSegs) {
        if (G.segmentsCrossProper(a, b, sa, sb)) return true;
        if (G.pointOnSegmentInterior(sa, a, b, 0.5) && !inPad(sa) && !onVia(sa)) return true;
        if (G.pointOnSegmentInterior(sb, a, b, 0.5) && !inPad(sb) && !onVia(sb)) return true;
        if (k < sub.length - 1 && G.pointSegDist(b, sa, sb) <= 0.5 && !inPad(b) && !onVia(b)) return true;
      }
    }
    return false;
  };

  const checkCandidate = (cand, subToCheck, origLong, localLo, localHi, origLocalPen) => {
    if (cand.length < 2) return false;
    if (diagMax > 0 && countLongDiags(cand, diagMax) > origLong) return false;
    if (!polylineOk(cand, startMask, endMask)) return false;
    if (selfIntersects(cand)) return false;
    if (hitsSameNet(subToCheck)) return false;
    if (penOf) {
      const localCand = mergeCollinear([...pts.slice(localLo, iCur), ...subToCheck, ...pts.slice(jCur + 1, localHi + 1)]);
      if (zonePenaltyOf(S, penOf, o.L, localCand) > origLocalPen + 1e-6) return false;
    }
    for (let k = 1; k < subToCheck.length; k += 1) {
      if (hitsAvoidTrack(S, o.avoidTrack, o.L, subToCheck[k - 1], subToCheck[k])) return false;
      if (S.check(o.net, o.L, subToCheck[k - 1], subToCheck[k], o.w).length) return false;
    }
    return true;
  };

  const quickScore = (cand) => ({
    cand,
    bends: logicalBends(cand).length,
    verts: cand.length,
    len: G.polylineLength(cand),
    cost: null,
    key: cand.map((p) => `${p[0]},${p[1]}`).join(';')
  });

  const costOf = (s) => {
    if (s.cost === null) s.cost = polylineCost(S, o.factor, o.L, s.cand);
    return s.cost;
  };

  const isStrictlyWorseThanBest = (a, b) => {
    if (!b) return false;
    if (a.bends !== b.bends) return a.bends > b.bends;
    if (a.verts !== b.verts) return a.verts > b.verts;
    if (a.len > b.len + 1e-6) return true;
    return false;
  };

  const isBetter = (a, b) => a.bends < b.bends
    || (a.bends === b.bends && (a.verts < b.verts
      || (a.verts === b.verts && (a.len < b.len - 1e-6
        || (Math.abs(a.len - b.len) <= 1e-6 && (costOf(a) < costOf(b) - 1e-6
          || (Math.abs(costOf(a) - costOf(b)) <= 1e-6 && a.key < b.key)))))));

  // 焊盘内缩微调：若起止端点落在允许全宽进入的同网络焊盘内，尝试把端点平移到与下一段对齐的焊盘内缩点上以消掉末尾小拐弯
  const padAlignCandidates = (curPts, isStart, padObs) => {
    if (!padObs || curPts.length < 3) return [];
    const narrow = Math.min(padObs.w, padObs.h);
    if (o.w > narrow + 1e-9) return [];
    const inset = Math.max(0.5, o.w / 2);
    const out = [];
    const anchor = isStart ? curPts[2] : curPts[curPts.length - 3];
    const endP = isStart ? curPts[0] : curPts[curPts.length - 1];
    // 尝试把端点沿 X 或 Y 对齐到 anchor（仅需在焊盘内缩范围内）
    for (const q of [pt([endP[0], anchor[1]]), pt([anchor[0], endP[1]])]) {
      if (!insidePad(q, padObs.shape, inset)) continue;
      if (same(q, endP)) continue;
      const cand = isStart
        ? mergeCollinear([q, ...curPts.slice(2)])
        : mergeCollinear([...curPts.slice(0, -2), q]);
      out.push({ cand, sub: isStart ? [q, anchor] : [anchor, q], i: isStart ? 0 : curPts.length - 3, j: isStart ? 2 : curPts.length - 1 });
    }
    return out;
  };

  let iCur = 0;
  let jCur = 0;
  for (let guard = 0; guard < 100; guard += 1) {
    const cur = quickScore(pts);
    if (cur.bends === 0) break;
    const origLong = diagMax > 0 ? countLongDiags(pts, diagMax) : 0;
    const seen = new Set([cur.key]);
    let best = null;

    // A. 起止焊盘内缩直进微调
    for (const { cand, sub, i, j } of [
      ...padAlignCandidates(pts, true, o.startPad),
      ...padAlignCandidates(pts, false, o.endPad)
    ]) {
      const s = quickScore(cand);
      if (seen.has(s.key)) continue;
      seen.add(s.key);
      if (s.bends >= cur.bends) continue;
      if (isStrictlyWorseThanBest(s, best)) continue;
      iCur = i; jCur = j;
      const lo = Math.max(0, i - 1); const hi = Math.min(pts.length - 1, j + 1);
      const origLocalPen = penOf ? zonePenaltyOf(S, penOf, o.L, pts.slice(lo, hi + 1)) : 0;
      if (!checkCandidate(cand, sub, origLong, lo, hi, origLocalPen)) continue;
      if (!best || isBetter(s, best)) best = s;
    }

    // B. 连续 2～6 段窗口替换（直线、1 弯 45°+正交、倒角 L、倒角 Z）
    const m = pts.length - 1;
    for (let i = 0; i < m - 1; i += 1) {
      const maxJ = Math.min(m, i + 6);
      for (let j = i + 2; j <= maxJ; j += 1) {
        const winBends = logicalBends(pts.slice(i, j + 1)).length;
        const maxBends = Math.min(2, Math.max(1, winBends));
        const subs = simpleShapeCandidates(pts[i], pts[j], diagMax, maxBends, step);
        const lo = Math.max(0, i - 1); const hi = Math.min(pts.length - 1, j + 1);
        let origLocalPen = null;
        iCur = i; jCur = j;
        for (const rawSub of subs) {
          const sub = mergeCollinear(rawSub);
          const cand = mergeCollinear([...pts.slice(0, i), ...sub, ...pts.slice(j + 1)]);
          const s = quickScore(cand);
          if (seen.has(s.key)) continue;
          seen.add(s.key);
          // 必须严格减少弯数，或弯数相同但顶点数更少且不更长，或弯数和顶点数相同但长度显著更短
          const improved = s.bends < cur.bends
            || (s.bends === cur.bends && s.verts < cur.verts && s.len <= cur.len + 1e-6)
            || (s.bends === cur.bends && s.verts <= cur.verts && s.len < cur.len - 0.5 && costOf(s) <= costOf(cur) + 1e-6);
          if (!improved) continue;
          if (isStrictlyWorseThanBest(s, best)) continue;
          if (penOf && origLocalPen === null) origLocalPen = zonePenaltyOf(S, penOf, o.L, pts.slice(lo, hi + 1));
          if (!checkCandidate(cand, sub, origLong, lo, hi, origLocalPen || 0)) continue;
          if (!best || isBetter(s, best)) best = s;
        }
      }
    }

    if (!best) break;
    pts = best.cand;
  }

  // 若仍有避障造成的不可避免小错位且挤在端角附近形成锯齿（zigzagWindow 内 ≥ zigzagTurns 个弯），
  // 尝试把该 45° 错位沿同向长直段滑动到空旷中段，保持弯数与线长不变的同时消除锯齿
  const rb = S.ctx.layout && S.ctx.layout.routeBeauty;
  const zzWin = rb ? rb.zigzagWindow.v : 150;
  const zzTurns = rb ? rb.zigzagTurns.v : 3;
  const countZigzags = (poly) => {
    const bs = logicalBends(poly);
    let cnt = 0;
    let idx = 0;
    while (idx + zzTurns - 1 < bs.length) {
      let end = idx;
      while (end + 1 < bs.length && bs[end + 1].s - bs[idx].s <= zzWin + 1e-6) end += 1;
      if (end - idx + 1 >= zzTurns) { cnt += 1; idx = end + 1; } else { idx += 1; }
    }
    return cnt;
  };
  let curZz = countZigzags(pts);
  if (curZz > 0 && pts.length >= 4) {
    const origLong = diagMax > 0 ? countLongDiags(pts, diagMax) : 0;
    for (let guard = 0; guard < 10 && curZz > 0; guard += 1) {
      let bestSlide = null;
      const m = pts.length - 1;
      for (let i = 0; i + 2 < m; i += 1) {
        const a = pts[i]; const b = pts[i + 1]; const c = pts[i + 2]; const d = pts[i + 3];
        const d1 = segDir(a, b); const d2 = segDir(b, c); const d3 = segDir(c, d);
        if (d1 < 0 || d1 !== d3 || (d1 & 1) !== 0 || d2 < 0 || (d2 & 1) !== 1) continue;
        const isH = d1 === 0 || d1 === 4;
        const axisDir = isH ? Math.sign(b[0] - a[0]) : Math.sign(b[1] - a[1]);
        const jogSpan = isH ? Math.abs(c[0] - b[0]) : Math.abs(c[1] - b[1]);
        const totalSpan = isH ? Math.abs(d[0] - a[0]) : Math.abs(d[1] - a[1]);
        const avail = totalSpan - jogSpan;
        if (avail <= step * 2) continue;
        const lo = Math.max(0, i - 1); const hi = Math.min(pts.length - 1, i + 4);
        const origLocalPen = penOf ? zonePenaltyOf(S, penOf, o.L, pts.slice(lo, hi + 1)) : 0;
        iCur = i; jCur = i + 3;
        for (const frac of [0.5, 0.33, 0.67, 0.25, 0.75]) {
          const off = Math.round((avail * frac) / step) * step;
          if (off <= 1e-6 || off >= avail - 1e-6) continue;
          const nb = isH ? pt([a[0] + axisDir * off, a[1]]) : pt([a[0], a[1] + axisDir * off]);
          const nc = isH ? pt([nb[0] + (c[0] - b[0]), d[1]]) : pt([d[0], nb[1] + (c[1] - b[1])]);
          const sub = [a, nb, nc, d];
          const cand = mergeCollinear([...pts.slice(0, i), ...sub, ...pts.slice(i + 4)]);
          const zz = countZigzags(cand);
          if (zz >= curZz) continue;
          if (!checkCandidate(cand, sub, origLong, lo, hi, origLocalPen)) continue;
          if (!bestSlide || zz < bestSlide.zz) bestSlide = { cand, zz };
        }
      }
      if (!bestSlide) break;
      pts = bestSlide.cand;
      curZz = bestSlide.zz;
    }
  }
  return pts;
}

/** 同网络已有走线按层分开，后处理用它避开同层交叉。 */
export function segsByLayer(copper) {
  const out = {};
  for (const o of copper) if (o.kind === 'track') (out[o.layers[0]] ||= []).push([o.shape.a, o.shape.b]);
  return out;
}

/**
 * 把一次搜索的结果变成铜：同层的连续一段是一条走线，换层处是过孔，收窄引出段单独一条。
 * @returns {{tracks: object[], vias: object[], necks: object[], diagExceptions: object[], length: number, start: number[], end: number[]}}
 */
export function buildPieces(S, P, res, opts = {}) {
  const g = S.grid;
  const runs = [];
  let cur = null;
  for (const n of res.nodes) {
    const p = pt(g.xy(n.c));
    if (!cur) { cur = { L: n.L, pts: [p] }; continue; }
    if (n.L !== cur.L) { runs.push(cur); cur = { L: n.L, pts: [p], viaBefore: true }; continue; }
    cur.pts.push(p);
  }
  runs.push(cur);
  const src = res.source; const tgt = res.target;
  const startMask = src.stub ? src.stub.mask : src.mask;
  const endMask = tgt.stub ? tgt.stub.mask : tgt.mask;
  const factor = costFactor(S, P);
  const diagMax = P.mode === 'diag' ? 0 : (P.diagMax !== undefined ? P.diagMax : S.p.diagMax);

  const negMode = P.mode === 'negotiate';
  const checkSeg = negMode
    ? (P.respectLive ? (L, a, b) => S.checkFixedAndFrozen(P.net, L, a, b, P.w) : (L, a, b) => S.checkFixed(P.net, L, a, b, P.w))
    : (L, a, b) => S.check(P.net, L, a, b, P.w);
  const avoidTrack = P.avoid && P.avoid.track && P.avoid.track.size ? P.avoid.track : null;
  const pinPoints = opts.pinPoints || null;

  // 拉直每一段（首段受起点方向约束，末段受终点方向约束；不拉直出超过 diagMax 的长斜线）
  runs.forEach((r, k) => {
    r.pts = straighten(S, r.pts, {
      net: P.net, w: P.w, L: r.L, factor,
      startMask: k === 0 ? startMask : 0xff,
      endMask: k === runs.length - 1 ? endMask : 0xff,
      diagMax, checkFn: (a, b) => checkSeg(r.L, a, b), pinPoints, avoidTrack
    });
  });
  // 去掉多余的过孔：L → L' → L，中间一段放回 L（协商模式仅在无重叠检查时不强删，避免引入新冲突）
  if (!negMode) {
    for (let guard = 0; guard < 20; guard += 1) {
      let changed = false;
      for (let k = 1; k + 1 < runs.length; k += 1) {
        const a = runs[k - 1]; const m = runs[k]; const b = runs[k + 1];
        if (a.L !== b.L || m.L === a.L) continue;
        const merged = mergeCollinear([...a.pts, ...m.pts.slice(1), ...b.pts.slice(1)]);
        const sm = k - 1 === 0 ? startMask : 0xff; const em = k + 1 === runs.length - 1 ? endMask : 0xff;
        if (!polylineOk(merged, sm, em)) continue;
        let ok = true;
        for (let i = 1; i < m.pts.length && ok; i += 1) {
          if (hitsAvoidTrack(S, avoidTrack, a.L, m.pts[i - 1], m.pts[i]) || checkSeg(a.L, m.pts[i - 1], m.pts[i]).length) ok = false;
        }
        if (!ok) continue;
        const pts = straighten(S, merged, { net: P.net, w: P.w, L: a.L, factor, startMask: sm, endMask: em, diagMax, pinPoints, avoidTrack });
        runs.splice(k - 1, 3, { L: a.L, pts, viaBefore: a.viaBefore });
        changed = true;
        break;
      }
      if (!changed) break;
    }
  }

  // 正交化（第 3.1 节）与少弯拉直（03g 第 3.3 节）：仅在 strict 模式下执行（协商模式收敛后再统一执行）
  const diagExceptions = [];
  if (P.mode !== 'soft' && P.mode !== 'diag' && !negMode) {
    const sameNetByLayer = opts.sameNetByLayer || {};
    const penOf = cellPenalties(S, P);
    const findPadObs = (label) => {
      if (!label) return null;
      const dot = label.indexOf('.');
      if (dot < 0) return null;
      const ref = label.slice(0, dot); const num = label.slice(dot + 1);
      return S.fixedObs.find((x) => x.kind === 'pad' && x.ref === ref && x.num === num) || null;
    };
    const startPad = !src.stub ? findPadObs(src.pad) : null;
    const endPad = !tgt.stub ? findPadObs(tgt.pad) : null;

    runs.forEach((r, k) => {
      const sm = k === 0 ? startMask : 0xff;
      const em = k === runs.length - 1 ? endMask : 0xff;
      if (diagMax > 0) {
        const resO = orthogonalize(S, r.pts, {
          net: P.net, w: P.w, L: r.L, factor,
          startMask: sm, endMask: em, diagMax,
          sameNetSegs: sameNetByLayer[r.L] || [],
          avoidTrack
        });
        r.pts = resO.points;
        diagExceptions.push(...resO.exceptions);
      }
      if (!pinPoints || !pinPoints.length) {
        r.pts = simplifyBends(S, r.pts, {
          net: P.net, w: P.w, L: r.L, factor, penOf,
          startMask: sm, endMask: em, diagMax,
          sameNetSegs: sameNetByLayer[r.L] || [],
          startPad: k === 0 ? startPad : null,
          endPad: k === runs.length - 1 ? endPad : null,
          avoidTrack
        });
      }
    });
  }

  const tracks = [];
  const vias = [];
  const necks = [];
  runs.forEach((r, k) => {
    if (k > 0) vias.push({ at: r.pts[0] });
    if (r.pts.length >= 2) tracks.push({ layer: r.L, width: P.w, points: r.pts, kind: 'route' });
  });
  if (src.stub) {
    const s = src.stub;
    if (s.via) vias.unshift({at:s.P});
    tracks.unshift({ layer: s.L, width: s.width, points: [pt(s.T), pt(s.P)], kind: 'neck' });
    necks.push({ pad: s.pad, layer: s.L, from: pt(s.T), to: pt(s.P), width: s.width, length: r3(s.len) });
  }
  if (tgt.stub) {
    const s = tgt.stub;
    if (s.via) vias.push({at:s.P});
    tracks.push({ layer: s.L, width: s.width, points: [pt(s.P), pt(s.T)], kind: 'neck' });
    necks.push({ pad: s.pad, layer: s.L, from: pt(s.P), to: pt(s.T), width: s.width, length: r3(s.len) });
  }
  const length = tracks.reduce((a, t) => a + G.polylineLength(t.points), 0);
  const first = tracks.length ? tracks[0].points[0] : pt(g.xy(res.nodes[0].c));
  const lastT = tracks[tracks.length - 1];
  const last = lastT ? lastT.points[lastT.points.length - 1] : pt(g.xy(res.nodes[res.nodes.length - 1].c));
  return { tracks, vias, necks, diagExceptions, length: r3(length), start: first, end: last };
}

/**
 * 协商收敛后的整网后处理：对已无冲突的走线逐条执行拉直、正交化（WL-RTE-014）与少弯拉直（WL-RTE-016）。
 * 所有候选都用 S.check 严格复核，不会引入新的间距/板边/禁布/避让违规。
 */
export function polishCopper(S, info, cu, opts = {}) {
  const diagMax = opts.diagMax !== undefined ? opts.diagMax : S.p.diagMax;
  const pinPoints = opts.pinPoints && opts.pinPoints.length ? opts.pinPoints : null;
  const masks = S.planMasksFor ? S.planMasksFor(info.net, info.w) : {};
  const P = {
    net: info.net, w: info.w, ground: S.isGround(info.net), sensitive: info.sensitive,
    own: info.own, ownConn: info.ownConn, prefLayer: info.prefLayer || 0,
    corridorMask: masks.corridorMask || null, softAvoidMask: masks.softAvoidMask || null
  };
  const factor = costFactor(S, P);
  const penOf = cellPenalties(S, P);
  const fixedNetObs = S.fixedObs.filter((o) => o.net === info.net);
  const netPads = S.ctx.pads.filter((p) => p.net === info.net);
  const findPadAt = (L, p) => {
    const pd = netPads.find((q) => q.layers.includes(L) && G.pointInRect(p, q.rect, 0.01));
    if (!pd) return null;
    return fixedNetObs.find((o) => o.kind === 'pad' && o.ref === pd.ref && o.num === pd.num) || null;
  };

  const tracks = cu.tracks.map((t) => ({ ...t, points: t.points.map((p) => p.slice()) }));
  const diagExceptions = [];
  const vias = cu.vias.map((v) => ({ ...v, at: v.at.slice() }));

  for (let ti = 0; ti < tracks.length; ti += 1) {
    const t = tracks[ti];
    if (t.kind === 'neck' || !t.points || t.points.length < 2) continue;
    const L = t.layer;
    const w = t.width || info.w;
    const otherSegs = [];
    const otherObs = [];
    for (const o of fixedNetObs) {
      if (o.kind === 'track' && o.layers.includes(L)) {
        otherSegs.push([o.shape.a, o.shape.b]);
        otherObs.push(o);
      }
    }
    for (let j = 0; j < tracks.length; j += 1) {
      if (j === ti || tracks[j].layer !== L) continue;
      const pts2 = tracks[j].points;
      for (let k = 1; k < pts2.length; k += 1) {
        otherSegs.push([pts2[k - 1], pts2[k]]);
        otherObs.push({ kind: 'track', layers: [L], shape: { a: pts2[k - 1], b: pts2[k] } });
      }
    }
    const arms = S.arms(otherObs);
    const padsOnL = netPads.filter((p) => p.layers.includes(L));
    const sm = S.maskAt(arms, padsOnL, L, t.points[0], 'source');
    const em = S.maskAt(arms, padsOnL, L, t.points[t.points.length - 1], 'target');
    const tP = w === info.w ? P : { ...P, w };
    const tFactor = w === info.w ? factor : costFactor(S, tP);
    const tPenOf = w === info.w ? penOf : cellPenalties(S, tP);

    let pts = straighten(S, t.points, { net: info.net, w, L, factor: tFactor, startMask: sm, endMask: em, diagMax, pinPoints });
    if (diagMax > 0) {
      const resO = orthogonalize(S, pts, { net: info.net, w, L, factor: tFactor, startMask: sm, endMask: em, diagMax, sameNetSegs: otherSegs });
      pts = resO.points;
      diagExceptions.push(...resO.exceptions);
    }
    if (!pinPoints) {
      pts = simplifyBends(S, pts, {
        net: info.net, w, L, factor: tFactor, penOf: tPenOf,
        startMask: sm, endMask: em, diagMax, sameNetSegs: otherSegs,
        startPad: findPadAt(L, pts[0]),
        endPad: findPadAt(L, pts[pts.length - 1])
      });
    }
    t.points = pts;
  }

  return { tracks, vias, diagExceptions };
}

export { segDir };
