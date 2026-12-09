// 布完以后的优化（第 5.4 节）：
//   1. 合并共线的点；
//   2. 拉直：一段折线换成更短的水平、竖直或 45° 线段（一段，或一段斜线 + 一段直线），
//      要求 querySegment 按真实几何复核不违规、按规则代价不变差、拐角仍 ≤ 45°；
//   3. 去掉多余的过孔：换层后又马上换回来的，中间一段能放回原层就不换层；
//   4. 收窄引出段：进入小焊盘的那一段单独成一条走线，线宽用收窄宽度（位置记进 meta.wishboard.routing.necks）。
import * as G from '../geom/index.js';
import { dirOf } from './space.js';
import { costFactor } from './astar.js';

const r3 = (v) => Math.round(v * 1000) / 1000;
const pt = (p) => [r3(p[0]), r3(p[1])];
const same = (a, b) => Math.abs(a[0] - b[0]) < 1e-6 && Math.abs(a[1] - b[1]) < 1e-6;
const turnOk = (d1, d2) => d1 < 0 || d2 < 0 ? false : ((d2 - d1 + 8) % 8 === 0 || (d2 - d1 + 8) % 8 === 1 || (d2 - d1 + 8) % 8 === 7);
const segDir = (a, b) => dirOf(b[0] - a[0], b[1] - a[1]);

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

/** 按搜索用的代价场给折线算代价（逐格采样）+ 拐弯罚分。 */
export function polylineCost(S, factor, L, pts) {
  const g = S.grid;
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
      cost += (len / n) * factor(g.cell(ii, jj), L, d) * (d & 1 ? S.p.cost.diagonal : 1);
    }
    if (prev >= 0 && d !== prev) cost += S.p.cost.turn;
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
 * @param {{net, w, L, startMask, endMask, factor}} o
 */
export function straighten(S, pts0, o) {
  let pts = mergeCollinear(pts0);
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
          const cand = mergeCollinear([...pts.slice(0, i + 1), ...mid, ...pts.slice(j)]);
          if (cand.length >= pts.length && G.polylineLength(cand) >= G.polylineLength(pts) - 1e-6) continue;
          if (!polylineOk(cand, o.startMask, o.endMask)) continue;
          const c = polylineCost(S, o.factor, o.L, cand);
          if (c >= total - 1e-6) continue;
          if (!clear([pts[i], ...mid, pts[j]])) continue;
          pts = cand; total = c; changed = true;
          break outer;
        }
      }
    }
    if (!changed) break;
  }
  return pts;
}

/**
 * 把一次搜索的结果变成铜：同层的连续一段是一条走线，换层处是过孔，收窄引出段单独一条。
 * @returns {{tracks: object[], vias: object[], necks: object[], length: number, start: number[], end: number[]}}
 */
export function buildPieces(S, P, res) {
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
  // 拉直每一段（首段受起点方向约束，末段受终点方向约束）
  runs.forEach((r, k) => {
    r.pts = straighten(S, r.pts, { net: P.net, w: P.w, L: r.L, factor, startMask: k === 0 ? startMask : 0xff, endMask: k === runs.length - 1 ? endMask : 0xff });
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
      const pts = straighten(S, merged, { net: P.net, w: P.w, L: a.L, factor, startMask: sm, endMask: em });
      runs.splice(k - 1, 3, { L: a.L, pts, viaBefore: a.viaBefore });
      changed = true;
      break;
    }
    if (!changed) break;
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
  return { tracks, vias, necks, length: r3(length), start: first, end: last };
}

export { segDir };
