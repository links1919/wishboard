// 布完以后的优化：
//   1. 合并共线的点；
//   2. 拉直：一段折线换成更短的水平、竖直或 45° 线段（一段，或一段斜线 + 一段直线），
//      要求 querySegment 按真实几何复核不违规、按规则代价不变差、拐角仍 ≤ 45°；
//      传入 diagMax 时，不把折线拉直成超过 diagMax 的长斜线；
//   3. 去掉多余的过孔：换层后又马上换回来的，中间一段能放回原层就不换层；
//   4. 正交化（WL-RTE-014，作者经验 E9）：找出长度超过 diagMax 的斜线段，尝试换成横平竖直为主、倒角 ≤ diagMax 的形状
//      （L 形、Z 形、“短斜 + 直线 + 短斜”、以及窄斜向通道里的两段阶梯），每个候选都用 querySegment 按真实几何复核
//      （间距、板边、禁布区、不新增过孔、不与其他走线交叉、无 90° 拐角），选规则代价最低的；都不合格则保留原斜线并记为例外；
//   5. 收窄引出段：进入小焊盘的那一段单独成一条走线，线宽用收窄宽度（位置记进 meta.wishboard.routing.necks）。
import * as G from '../geom/index.js';
import { dirOf } from './space.js';
import { costFactor } from './astar.js';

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

/**
 * 拉直一条同层折线。
 * @param {{net, w, L, startMask, endMask, factor, diagMax?}} o
 */
export function straighten(S, pts0, o) {
  let pts = mergeCollinear(pts0);
  const diagMax = o.diagMax > 0 ? o.diagMax : 0;
  const clear = (seq) => {
    for (let i = 1; i < seq.length; i += 1) if (S.check(o.net, o.L, seq[i - 1], seq[i], o.w).length) return false;
    return true;
  };
  let total = polylineCost(S, o.factor, o.L, pts);
  for (let guard = 0; guard < 200; guard += 1) {
    let changed = false;
    outer: for (let i = 0; i < pts.length - 2; i += 1) {
      for (let j = pts.length - 1; j >= i + 2; j -= 1) {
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

        // 真实几何复核（间距、板边、禁布区、不与其他网络走线交叉）
        geomTried += 1;
        let hit = null;
        for (let k = 1; k < cand.length; k += 1) {
          const v = S.check(o.net, o.L, cand[k - 1], cand[k], o.w);
          if (v.length) { hit = v; break; }
        }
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

  // 拉直每一段（首段受起点方向约束，末段受终点方向约束；不拉直出超过 diagMax 的长斜线）
  runs.forEach((r, k) => {
    r.pts = straighten(S, r.pts, { net: P.net, w: P.w, L: r.L, factor, startMask: k === 0 ? startMask : 0xff, endMask: k === runs.length - 1 ? endMask : 0xff, diagMax });
  });
  // 去掉多余的过孔：L → L' → L，中间一段放回 L
  for (let guard = 0; guard < 20; guard += 1) {
    let changed = false;
    for (let k = 1; k + 1 < runs.length; k += 1) {
      const a = runs[k - 1]; const m = runs[k]; const b = runs[k + 1];
      if (a.L !== b.L || m.L === a.L) continue;
      const merged = mergeCollinear([...a.pts, ...m.pts.slice(1), ...b.pts.slice(1)]);
      const sm = k - 1 === 0 ? startMask : 0xff; const em = k + 1 === runs.length - 1 ? endMask : 0xff;
      if (!polylineOk(merged, sm, em)) continue;
      let ok = true;
      for (let i = 1; i < m.pts.length && ok; i += 1) if (S.check(P.net, a.L, m.pts[i - 1], m.pts[i], P.w).length) ok = false;
      if (!ok) continue;
      const pts = straighten(S, merged, { net: P.net, w: P.w, L: a.L, factor, startMask: sm, endMask: em, diagMax });
      runs.splice(k - 1, 3, { L: a.L, pts, viaBefore: a.viaBefore });
      changed = true;
      break;
    }
    if (!changed) break;
  }

  // 正交化（第 3.1 节）：仅在非诊断/非软搜索模式下记录例外，或对所有 strict 路径把 > diagMax 的斜线换成横平竖直为主
  const diagExceptions = [];
  if (diagMax > 0 && P.mode !== 'soft' && P.mode !== 'diag') {
    const sameNetByLayer = opts.sameNetByLayer || { 1: [], 2: [] };
    runs.forEach((r, k) => {
      const resO = orthogonalize(S, r.pts, {
        net: P.net, w: P.w, L: r.L, factor,
        startMask: k === 0 ? startMask : 0xff,
        endMask: k === runs.length - 1 ? endMask : 0xff,
        diagMax,
        sameNetSegs: sameNetByLayer[r.L] || []
      });
      r.pts = resO.points;
      diagExceptions.push(...resO.exceptions);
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
    tracks.unshift({ layer: s.L, width: s.width, points: [pt(s.T), pt(s.P)], kind: 'neck' });
    necks.push({ pad: s.pad, layer: s.L, from: pt(s.T), to: pt(s.P), width: s.width, length: r3(s.len) });
  }
  if (tgt.stub) {
    const s = tgt.stub;
    tracks.push({ layer: s.L, width: s.width, points: [pt(s.P), pt(s.T)], kind: 'neck' });
    necks.push({ pad: s.pad, layer: s.L, from: pt(s.P), to: pt(s.T), width: s.width, length: r3(s.len) });
  }
  const length = tracks.reduce((a, t) => a + G.polylineLength(t.points), 0);
  const first = tracks.length ? tracks[0].points[0] : pt(g.xy(res.nodes[0].c));
  const lastT = tracks[tracks.length - 1];
  const last = lastT ? lastT.points[lastT.points.length - 1] : pt(g.xy(res.nodes[res.nodes.length - 1].c));
  return { tracks, vias, necks, diagExceptions, length: r3(length), start: first, end: last };
}

export { segDir };
