// 清理死头（任务 03g 审核意见 F1）。
//
// 功能块模板用一小段固定走线把端口引到块边上的锚点。布线器优先接焊盘，常常不走锚点，这段引线就成了一头悬空的“死头”（像一根天线）。
// 本模块在布线之后、生成最终 design.json 的地方，把块内固定走线上的死头剪掉；block.json 本身不动，模板仍保留锚点引线。
//   死头的口径与 lint WL-RTE-018 相同（src/lint/deadend.js）：走线的端点不在同网络焊盘铜皮内、不在同网络过孔环内，
//   也不落在同层同网络的另一条走线上（容差为半个线宽）。
//   处理：从悬空的端点沿走线往回剪，剪到最近一个仍与同网络铜相连的点（焊盘边界、过孔环、另一条走线、被接着的顶点）；
//   整条都悬空，或者剪完只剩一小段完全落在同一个焊盘（过孔）里，就整条删掉。
//   剪完复查连通性：任何网络的连通组数变多，就撤销这个网络的清理（不会因为清理断线）。
//   反复做到没有新的死头为止（剪掉一条引线后，只靠它连着的另一条也会变成死头）。
// expand() 的 trim 选项调用它；流水线第 7 步、板模板展开（src/boards）、基准和预览图都经过 expand，所以只在这一处实现。
import * as G from '../geom/index.js';
import { buildContext } from '../lint/context.js';
import { inspectDeadEnds, attachedAt } from '../lint/deadend.js';
import { connectivity } from '../drc-lite/check.js';

const r1 = (v) => Math.round(v * 10) / 10;
const r3 = (v) => Math.round(v * 1000) / 1000;
const EPS = 1e-9;
const cross = (u, v) => u[0] * v[1] - u[1] * v[0];
const dot = (u, v) => u[0] * v[0] + u[1] * v[1];

/** 线段 a→b 上与线段 c→d 接触的参数 t（0～1）。平行重合时给出重叠段的两端。 */
function segSegParams(a, b, c, d) {
  const r = [b[0] - a[0], b[1] - a[1]];
  const s = [d[0] - c[0], d[1] - c[1]];
  const qp = [c[0] - a[0], c[1] - a[1]];
  const rr = dot(r, r);
  if (rr < EPS) return [];
  const denom = cross(r, s);
  if (Math.abs(denom) < 1e-9) {
    if (Math.abs(cross(qp, r)) / Math.sqrt(rr) > 1e-6) return [];
    const t0 = dot(qp, r) / rr;
    const t1 = dot([d[0] - a[0], d[1] - a[1]], r) / rr;
    const lo = Math.max(0, Math.min(t0, t1));
    const hi = Math.min(1, Math.max(t0, t1));
    return lo <= hi + 1e-9 ? [lo, hi] : [];
  }
  const t = cross(qp, s) / denom;
  const u = cross(qp, r) / denom;
  const e = 1e-9;
  return t >= -e && t <= 1 + e && u >= -e && u <= 1 + e ? [Math.min(1, Math.max(0, t))] : [];
}

/** 线段 a→b 与矩形（闭区间）相交的参数区间两端（Liang–Barsky）。 */
function segRectParams(a, b, rect) {
  let t0 = 0;
  let t1 = 1;
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  for (const [p, q] of [[-dx, a[0] - rect.x1], [dx, rect.x2 - a[0]], [-dy, a[1] - rect.y1], [dy, rect.y2 - a[1]]]) {
    if (Math.abs(p) < EPS) { if (q < 0) return []; continue; }
    const t = q / p;
    if (p < 0) { if (t > t1) return []; if (t > t0) t0 = t; } else { if (t < t0) return []; if (t < t1) t1 = t; }
  }
  return t0 <= t1 + 1e-9 ? [t0, t1] : [];
}

/** 线段 a→b 与圆的交点参数。 */
function segCircleParams(a, b, c, R) {
  const d = [b[0] - a[0], b[1] - a[1]];
  const f = [a[0] - c[0], a[1] - c[1]];
  const A = dot(d, d);
  if (A < EPS) return [];
  const B = 2 * dot(f, d);
  const C = dot(f, f) - R * R;
  const disc = B * B - 4 * A * C;
  if (disc < 0) return [];
  const sq = Math.sqrt(disc);
  return [(-B - sq) / (2 * A), (-B + sq) / (2 * A)].filter((t) => t >= -1e-9 && t <= 1 + 1e-9).map((t) => Math.min(1, Math.max(0, t)));
}

/** 折线上弧长 s 处的点。 */
function pointAt(points, cum, s) {
  for (let i = 1; i < points.length; i += 1) {
    if (s <= cum[i] + 1e-9) {
      const l = cum[i] - cum[i - 1];
      const t = l < EPS ? 0 : Math.min(1, Math.max(0, (s - cum[i - 1]) / l));
      return [points[i - 1][0] + (points[i][0] - points[i - 1][0]) * t, points[i - 1][1] + (points[i][1] - points[i - 1][1]) * t];
    }
  }
  return points[points.length - 1].slice();
}

/**
 * 一条走线与同网络、同层其他铜的全部接触点，按沿线弧长排序（mil）。
 * 接触点 = 走线中心线与焊盘铜皮、过孔环、其他走线中心线的交点或重叠段两端，加上被接着的顶点（与 lint 的容差一致）。
 */
export function contactsAlong(ctx, track) {
  const pts = track.points;
  const cum = [0];
  for (let i = 1; i < pts.length; i += 1) cum.push(cum[i - 1] + G.dist(pts[i - 1], pts[i]));
  const out = [];
  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1]; const b = pts[i];
    const len = cum[i] - cum[i - 1];
    if (len < EPS) continue;
    const add = (ts) => { for (const t of ts) out.push(cum[i - 1] + t * len); };
    for (const q of ctx.pads) if (q.net === track.net && q.layers.includes(track.layer)) add(segRectParams(a, b, q.rect));
    for (const v of ctx.vias) if (v.net === track.net) add(segCircleParams(a, b, v.at, (v.diameter || 24) / 2));
    for (const s of ctx.segments) if (s.net === track.net && s.layer === track.layer && s.ti !== track.index) add(segSegParams(a, b, s.a, s.b));
  }
  pts.forEach((p, i) => { if (attachedAt(ctx, track, p)) out.push(cum[i]); });
  out.sort((x, y) => x - y);
  return { contacts: out, cum, length: cum[cum.length - 1] };
}

/** 走线的所有点是否都落在同一个同网络焊盘（或过孔）里：这样的残段没有任何电气作用。 */
function insideOneCopper(ctx, track, points) {
  const pads = ctx.pads.filter((q) => q.net === track.net && q.layers.includes(track.layer));
  if (pads.some((q) => points.every((p) => G.pointInRect(p, q.rect, 0.01)))) return true;
  return ctx.vias.some((v) => v.net === track.net && points.every((p) => G.dist(p, v.at) <= (v.diameter || 24) / 2 + 0.01));
}

/** 剪掉一条走线上的死头。返回 { points: 新折线 | null（整条删除）, removed: 剪掉的长度, cuts: [...] }。 */
function trimOne(ctx, track, deadFirst, deadLast) {
  const { contacts, cum, length } = contactsAlong(ctx, track);
  let s0 = 0;
  let s1 = length;
  if (deadFirst) s0 = contacts.find((s) => s > 1e-6) ?? Infinity;
  if (deadLast) s1 = [...contacts].reverse().find((s) => s < length - 1e-6) ?? -Infinity;
  const whole = (why) => ({ points: null, removed: length, whole: true, why, cuts: [] });
  if (!(s0 < s1 - 1e-6)) return whole(Number.isFinite(s0) && Number.isFinite(s1) ? '剪完不剩线段' : '整条悬空，没有任何接触点');
  const mid = track.points.filter((_, i) => cum[i] > s0 + 1e-6 && cum[i] < s1 - 1e-6);
  const start = s0 > 1e-6 ? pointAt(track.points, cum, s0).map(r3) : track.points[0];
  const end = s1 < length - 1e-6 ? pointAt(track.points, cum, s1).map(r3) : track.points[track.points.length - 1];
  const points = [start, ...mid, end];
  if (insideOneCopper(ctx, track, points)) return whole('剪完只剩一小段完全落在同一个焊盘（过孔）里，没有电气作用');
  return {
    points,
    removed: r1(s0 + (length - s1)),
    whole: false,
    cuts: [
      ...(deadFirst ? [{ end: 'first', from: track.points[0], to: start }] : []),
      ...(deadLast ? [{ end: 'last', from: track.points[track.points.length - 1], to: end }] : [])
    ]
  };
}

/**
 * 清理块内固定走线上的死头。直接修改 design.pcb.tracks。
 * @param {object} design 展开后的 design.json（块内走线、块间走线都已在 pcb.tracks 里）
 * @param {object} geometry geometry.json
 * @param {object} o
 * @param {number} o.blockTrackCount pcb.tracks 前面这么多条是块内固定走线（只清理这些；块间走线是布线器或模型写的，不动）
 * @param {string[]} [o.origins] 每条块内走线来自哪个块实例（写进记录）
 * @returns {{trimmed: Array, removedOrig: number[], skipped: Array, passes: number}}
 *   trimmed：每个剪掉的死头一条 { net, layer, block, end, at（原端点）, to（剪到哪里，整条删除时为 null）, removed_mil, whole, width, pass, why? }；
 *     pass 是第几轮：第 1 轮剪的是锚点引线本身，之后的轮次是“只靠被剪掉的那段连着”的另一段引线（连带清理）
 *   removedOrig：整条删除的走线在清理前的下标（调用方据此修正 meta.wishboard.routing.auto.tracks.from）
 */
export function trimDeadEnds(design, geometry, { blockTrackCount, origins = [] } = {}) {
  let tracks = (design.pcb.tracks || []).map((t, orig) => ({ t, orig, block: orig < blockTrackCount }));
  const total = tracks.length;
  const trimmed = [];
  const skipped = [];
  const withTracks = (list) => ({ ...design, pcb: { ...design.pcb, tracks: list.map((x) => x.t) } });
  const groupsBefore = new Map(connectivity(withTracks(tracks), geometry).nets.map((n) => [n.net, n.groups]));
  const frozen = new Set(); // 撤销过清理的网络，不再清理
  let passes = 0;

  for (; passes < 6; passes += 1) {
    const ctx = buildContext({ design: withTracks(tracks), geometry });
    const dead = inspectDeadEnds(ctx).deadEnds.filter((d) => tracks[d.ti].block && !frozen.has(d.net));
    if (!dead.length) break;
    const byTrack = new Map();
    for (const d of dead) {
      if (!byTrack.has(d.ti)) byTrack.set(d.ti, { first: false, last: false });
      byTrack.get(d.ti)[d.end] = true;
    }
    const start = tracks; // 本轮开始时的状态（不改动，撤销时用）
    const next = tracks.map((x) => ({ ...x }));
    const removed = new Set();
    const passTrimmed = [];
    for (const [ti, ends] of [...byTrack.entries()].sort((a, b) => a[0] - b[0])) {
      const ct = ctx.tracks[ti];
      const res = trimOne(ctx, ct, ends.first, ends.last);
      const base = { net: ct.net, layer: ct.layer, width: ct.width, block: origins[start[ti].orig] || null, pass: passes + 1 };
      if (res.whole) {
        removed.add(ti);
        for (const [end, p] of [['first', ct.points[0]], ['last', ct.points[ct.points.length - 1]]]) {
          if (ends[end]) passTrimmed.push({ ...base, end, at: [r1(p[0]), r1(p[1])], to: null, removed_mil: r1(res.removed), whole: true, why: res.why });
        }
      } else {
        next[ti] = { ...next[ti], t: { ...next[ti].t, points: res.points } };
        for (const c of res.cuts) passTrimmed.push({ ...base, end: c.end, at: [r1(c.from[0]), r1(c.from[1])], to: [r1(c.to[0]), r1(c.to[1])], removed_mil: r1(G.dist(c.from, c.to)), whole: false });
      }
    }
    const applied = next.filter((_, i) => !removed.has(i));
    // 连通性复核：某个网络的连通组数比清理前多，就撤销它在本轮的清理
    const after = connectivity(withTracks(applied), geometry);
    const worse = new Set(after.nets.filter((n) => n.groups > (groupsBefore.get(n.net) ?? n.groups)).map((n) => n.net));
    if (worse.size) {
      for (const net of worse) {
        frozen.add(net);
        skipped.push({ net, why: '清理后连通组数变多，已撤销这个网络的清理' });
      }
      tracks = start.flatMap((x, i) => (worse.has(x.t.net) ? [x] : removed.has(i) ? [] : [next[i]]));
      trimmed.push(...passTrimmed.filter((e) => !worse.has(e.net)));
      continue;
    }
    tracks = applied;
    trimmed.push(...passTrimmed);
  }

  design.pcb.tracks = tracks.map((x) => x.t);
  const surviving = new Set(tracks.map((x) => x.orig));
  const removedOrig = [];
  for (let i = 0; i < total; i += 1) if (!surviving.has(i)) removedOrig.push(i);
  return { trimmed, removedOrig, skipped, passes };
}
