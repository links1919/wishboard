import { describePin } from '../lint/power-pins.js';
// 最差位置清单：wish route hotspots（任务 04d1 第 6 节）。
// 按四级优先级（1 能不能用 → 2 电气 → 3 整齐 → 4 代价）列出板上最该改的位置，
// 同一处的多个问题合并成一条；只指出问题与数字，不替模型决定怎么改。
import * as G from '../geom/index.js';
import { layerName } from '../geom/layers.js';
import { buildContext } from '../lint/context.js';
import { buildObstacles, shapeBBox } from '../drc-lite/geometry.js';
import { pointShapeDist } from './grid.js';
import { measureRouting } from '../metrics/routing.js';
import { groundPlanes, planeRegion } from '../metrics/planes.js';
import { trackId, viaId, cellOfPoint } from './ref.js';
import { resolveProvenance, routesHash } from './provenance.js';
import { editRoutes } from './edit.js';

const BOTTOM_GROUND_MIN_SHARE = 0.99; // 与 WL-RTE-005 同口径：底层最大块 ≥ 99% 且无死铜即完整（WishBoard 默认值，待校准）
const TOP_PLANE_CUT_MIN_DELTA_LIVE_SHARE = 0.005; // 顶层死铜热点门槛：去掉该走线后接地铜占比提高 ≥ 0.5 个百分点才报（WishBoard 默认值，待校准）

const r1 = (v) => G.round(v, 1);
const r3 = (v) => G.round(v, 3);
const TIER_NAME = { 1: '能不能用', 2: '电气', 3: '整齐', 4: '代价' };

export const HOTSPOT_KINDS = {
  drc: { tier: 1, label: 'DRC 错误' },
  unconnected: { tier: 1, label: '未布通网络' },
  sensitive_zone: { tier: 2, label: '晶振/电感下方异网铜' },
  plane_cut: { tier: 2, label: '切断地平面' },
  power_pin: { tier: 2, label: '电源干线穿脚' },
  short_jumper: { tier: 3, label: '短跳线换层' },
  detour: { tier: 4, label: '走线绕远' },
  diagonal_exception: { tier: 3, label: '超限斜线段' },
  dead_end: { tier: 2, label: '死头' },
  simplifiable_bend: { tier: 4, label: '可简化的弯' }
};
const KIND_ORDER = Object.keys(HOTSPOT_KINDS);

function polylineMidpoint(pts) {
  if (!pts || !pts.length) return [0, 0];
  if (pts.length === 1) return pts[0].slice();
  const half = G.polylineLength(pts) / 2;
  let acc = 0;
  for (let i = 1; i < pts.length; i += 1) {
    const d = G.dist(pts[i - 1], pts[i]);
    if (acc + d >= half && d > 1e-9) {
      const f = (half - acc) / d;
      return [pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * f, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * f];
    }
    acc += d;
  }
  return pts[Math.floor(pts.length / 2)].slice();
}

function trackMidpoint(t) {
  return polylineMidpoint(t && t.points);
}

function trackBBox(t) {
  const pts = t.points || [];
  if (!pts.length) return { x1: 0, y1: 0, x2: 0, y2: 0 };
  return G.expandRect(G.rectOfPoints(pts), (Number(t.width) || 10) / 2);
}

function fmtPt(p) {
  return `(${r1(p[0])}, ${r1(p[1])})`;
}

function fmtPoly(pts) {
  if (!Array.isArray(pts) || !pts.length) return '';
  return pts.map(fmtPt).join('→');
}

/** 按网络、层和折线位置，找出承载这段弯/小台阶/锯齿的原走线索引列表（按重合长度降序）。 */
function matchBendTrackIndices(ctx, net, layer, pts) {
  if (!net || !layer || !Array.isArray(pts) || !pts.length) return [];
  const candidates = ctx.tracks.filter((t) => t.net === net && t.layer === layer && t.points && t.points.length >= 2);
  if (!candidates.length) return [];
  const scores = new Map();
  const tol = 1.0;

  if (pts.length >= 2) {
    for (let k = 1; k < pts.length; k += 1) {
      const a = pts[k - 1];
      const b = pts[k];
      const len = G.dist(a, b);
      if (len < 1e-6) continue;
      const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      for (const t of candidates) {
        let hit = false;
        for (let i = 1; i < t.points.length; i += 1) {
          const ta = t.points[i - 1];
          const tb = t.points[i];
          const tMid = [(ta[0] + tb[0]) / 2, (ta[1] + tb[1]) / 2];
          if (G.pointSegDist(mid, ta, tb) <= tol
            || (G.pointSegDist(a, ta, tb) <= tol && G.pointSegDist(b, ta, tb) <= tol)
            || G.pointSegDist(tMid, a, b) <= tol) {
            hit = true;
            break;
          }
        }
        if (hit) scores.set(t.index, (scores.get(t.index) || 0) + len);
      }
    }
  }

  if (scores.size === 0) {
    // 兜底：取距离折线中点最近且 ≤ 10 mil 的同网同层走线
    const mid = polylineMidpoint(pts);
    let bestTi = null;
    let bestDist = 10;
    for (const t of candidates) {
      for (let i = 1; i < t.points.length; i += 1) {
        const d = G.pointSegDist(mid, t.points[i - 1], t.points[i]);
        if (d < bestDist - 1e-6) {
          bestDist = d;
          bestTi = t.index;
        }
      }
    }
    if (bestTi !== null) return [bestTi];
    return [];
  }

  return [...scores.entries()]
    .sort((x, y) => y[1] - x[1] || x[0] - y[0])
    .map(([ti]) => ti);
}

/**
 * 找出破坏地平面的候选非地走线（任务 04e 第 2.2 节，与 2.1 节同口径）：
 *   - 顶层（层 1）：只报真正造成死铜的走线（去掉后死铜数或死铜面积下降）；顶层无死铜时不报。
 *   - 底层（层 2，主地平面）：只报使底层地平面不再完整（最大占比 < 99% 或有死铜）的走线；底层完整时不报。
 */
function findPlaneCuttingTracks(ctx, obsData, basePlanes) {
  const cuts = [];
  const step = 10;
  const { W, H, r } = obsData.board;
  const { obstacles, rules } = obsData;
  const cols = Math.ceil(W / step);
  const rows = Math.ceil(H / step);
  const stride = cols + 2;
  const pos = (i) => (i - 0.5) * step;

  for (const base of basePlanes) {
    const { layer, net } = base;
    const region = planeRegion(ctx, layer, net);
    if (base.maxShare == null) continue;
    // 四层板的主平面在内层，底层和顶层一样只看死铜。
    const outer = layer === 1 || (layer === 2 && basePlanes.some((p) => p.layer > 2));
    const own = net ? (n) => n === net : ctx.isGround;
    if (outer) {
      // 顶层无死铜则不报
      if ((base.deadCount || 0) === 0 && (base.deadArea_mil2 || 0) === 0) continue;
    } else {
      // 底层地平面完整（最大占比 ≥ 99% 且无死铜，与 WL-RTE-005 同口径）则不报
      if (base.maxShare >= BOTTOM_GROUND_MIN_SHARE - 1e-9 && (base.deadCount || 0) === 0) continue;
    }

    // 标记每个格子的岛号（0 = 不可铺，1..K = 岛号）以及每个岛是否接地（live）
    const cells = new Uint8Array(stride * (rows + 2)).fill(1);
    for (let y = 1; y <= rows; y += 1) {
      for (let x = 1; x <= cols; x += 1) {
        if ((!region || region(pos(x), pos(y))) && G.pointEdgeDist(pos(x), pos(y), W, H, r) >= rules.edgeClearance) cells[y * stride + x] = 0;
      }
    }
    for (const o of obstacles) {
      if (!o.layers.includes(layer)) continue;
      const ground = own(o.net);
      const ko = o.kind === 'keepout';
      if (ground && o.kind === 'track') continue;
      if (ko && ((o.keepGround && (!net || ctx.isGround(net))) || !o.prohibit.some((p) => ['POUR', 'COPPER', 'PLANE', 'FILL'].includes(p)))) continue;
      const margin = ground || ko ? 0 : rules.clearance;
      const b = G.expandRect(shapeBBox(o.shape), margin);
      for (let y = Math.max(1, Math.ceil(b.y1 / step + 0.5)); y <= rows && pos(y) <= b.y2; y += 1) {
        for (let x = Math.max(1, Math.ceil(b.x1 / step + 0.5)); x <= cols && pos(x) <= b.x2; x += 1) {
          const idx = y * stride + x;
          if (cells[idx] !== 1 && pointShapeDist([pos(x), pos(y)], o.shape) <= margin) cells[idx] = ground ? 2 : 1;
        }
      }
    }
    const islandId = new Int32Array(cells.length);
    const islandLive = [true]; // 1-indexed
    let nextId = 0;
    for (let i = 0; i < cells.length; i += 1) {
      if (cells[i] === 1) continue;
      const queue = [i];
      let live = cells[i] === 2;
      cells[i] = 1;
      for (const k of queue) {
        for (const j of [k - 1, k + 1, k - stride, k + stride]) {
          if (cells[j] === 1) continue;
          live ||= cells[j] === 2;
          cells[j] = 1;
          queue.push(j);
        }
      }
      if (queue.length < 4) continue;
      nextId += 1;
      islandLive.push(live);
      for (const k of queue) islandId[k] = nextId;
    }
    if (nextId < 1) continue;
    const onlyDeadCheck = outer || base.maxShare >= BOTTOM_GROUND_MIN_SHARE - 1e-9;

    // 筛选候选走线：
    //   - 仅查死铜时（顶层，或底层最大占比已达标但有死铜）：只测邻域触及至少 1 块死铜岛的非地走线
    //   - 底层最大占比 < 99% 时：测邻域触及 ≥ 2 个不同地铜岛或触及死铜岛的非地走线
    const candidates = [];
    for (const t of ctx.tracks) {
      if (t.layer !== layer || own(t.net)) continue;
      const margin = rules.clearance + (Number(t.width) || 10) / 2 + step * 1.5;
      const b = G.expandRect(trackBBox(t), margin);
      const touched = new Set();
      let touchesDead = false;
      for (let y = Math.max(1, Math.ceil(b.y1 / step + 0.5)); y <= rows && pos(y) <= b.y2; y += 1) {
        for (let x = Math.max(1, Math.ceil(b.x1 / step + 0.5)); x <= cols && pos(x) <= b.x2; x += 1) {
          const id = islandId[y * stride + x];
          if (id > 0) {
            touched.add(id);
            if (!islandLive[id]) touchesDead = true;
          }
          if (onlyDeadCheck ? touchesDead : (touchesDead || touched.size >= 2)) break;
        }
        if (onlyDeadCheck ? touchesDead : (touchesDead || touched.size >= 2)) break;
      }
      if (onlyDeadCheck ? touchesDead : (touchesDead || touched.size >= 2)) candidates.push(t);
    }

    for (const t of candidates) {
      const after = groundPlanes(ctx, { obsData, layers: [layer], excludeTrackIndices: new Set([t.index]) })[0];
      if (!after || after.maxShare == null) continue;
      const deltaDead = (base.deadCount || 0) - (after.deadCount || 0);
      const deltaDeadArea = (base.deadArea_mil2 || 0) - (after.deadArea_mil2 || 0);
      const baseLiveShare = base.liveShare != null ? base.liveShare : (base.pourableArea_mil2 > 0 ? G.round((base.pourableArea_mil2 - (base.deadArea_mil2 || 0)) / base.pourableArea_mil2, 5) : 1);
      const afterLiveShare = after.liveShare != null ? after.liveShare : (after.pourableArea_mil2 > 0 ? G.round((after.pourableArea_mil2 - (after.deadArea_mil2 || 0)) / after.pourableArea_mil2, 5) : 1);
      const deltaLiveShare = G.round(afterLiveShare - baseLiveShare, 5);
      const deltaShare = G.round(after.maxShare - base.maxShare, 5);
      const deltaIslands = base.islands - after.islands;

      if (outer) {
        // 顶层仅报“去掉后能让接地铜占比提高 ≥ 0.5 个百分点”的走线（任务 04e 审核意见第 1 节）
        if (deltaLiveShare >= TOP_PLANE_CUT_MIN_DELTA_LIVE_SHARE - 1e-9) {
          cuts.push({
            ti: t.index,
            track: t,
            layer,
            outer,
            deltaDead,
            deltaDeadArea,
            baseDeadCount: base.deadCount,
            afterDeadCount: after.deadCount,
            baseDeadArea: base.deadArea_mil2,
            afterDeadArea: after.deadArea_mil2,
            deltaLiveShare,
            baseLiveSharePct: r1(baseLiveShare * 100),
            afterLiveSharePct: r1(afterLiveShare * 100),
            deltaShare,
            deltaSharePct: r1(deltaShare * 100),
            baseSharePct: r1(base.maxShare * 100),
            afterSharePct: r1(after.maxShare * 100),
            deltaIslands
          });
        }
      } else {
        const hit = base.maxShare < BOTTOM_GROUND_MIN_SHARE - 1e-9
          ? (deltaShare > 0.005 || (deltaShare >= -1e-6 && (deltaIslands > 0 || deltaDead > 0 || deltaDeadArea > 0)))
          : (deltaDead > 0 || deltaDeadArea > 0);
        if (hit) {
          cuts.push({
            ti: t.index,
            track: t,
            layer,
            outer,
            deltaDead,
            deltaDeadArea,
            baseDeadCount: base.deadCount,
            afterDeadCount: after.deadCount,
            baseDeadArea: base.deadArea_mil2,
            afterDeadArea: after.deadArea_mil2,
            deltaLiveShare,
            baseLiveSharePct: r1(baseLiveShare * 100),
            afterLiveSharePct: r1(afterLiveShare * 100),
            deltaShare,
            deltaSharePct: r1(deltaShare * 100),
            baseSharePct: r1(base.maxShare * 100),
            afterSharePct: r1(after.maxShare * 100),
            deltaIslands
          });
        }
      }
    }
  }
  return cuts;
}

const roundPt = (p) => [r3(p[0]), r3(p[1])];

function mergeCollinearPoly(pts) {
  const clean = [];
  for (const p of pts || []) {
    if (!clean.length || G.dist(clean[clean.length - 1], p) > 1e-4) clean.push([p[0], p[1]]);
  }
  if (clean.length <= 2) return clean;
  const out = [clean[0]];
  for (let i = 1; i < clean.length - 1; i += 1) {
    const ang = G.cornerAngle(out[out.length - 1], clean[i], clean[i + 1]);
    if (ang !== null && ang > 179.5) continue;
    out.push(clean[i]);
  }
  out.push(clean[clean.length - 1]);
  return out;
}

function pointToPolyDist(pt, poly) {
  let best = Infinity;
  for (let i = 1; i < poly.length; i += 1) {
    const d = G.pointSegDist(pt, poly[i - 1], poly[i]);
    if (d < best) best = d;
  }
  return best;
}

/** 把点 pt 投影到折线 poly 上（距离 ≤ tol），返回 { segIdx, t, s, pt } 或 null。 */
function projectPointOnPoly(pt, poly, tol = 1.0) {
  let acc = 0;
  let best = null;
  for (let i = 1; i < poly.length; i += 1) {
    const a = poly[i - 1];
    const b = poly[i];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const l2 = dx * dx + dy * dy;
    const len = Math.sqrt(l2);
    if (len < 1e-9) continue;
    const t = Math.max(0, Math.min(1, ((pt[0] - a[0]) * dx + (pt[1] - a[1]) * dy) / l2));
    const proj = [a[0] + dx * t, a[1] + dy * t];
    const d = G.dist(pt, proj);
    if (d <= tol && (!best || d < best.d - 1e-6)) {
      best = { segIdx: i - 1, t, s: acc + t * len, pt: proj, d };
    }
    acc += len;
  }
  return best;
}

function slicePolyBetween(poly, loc1, loc2) {
  const pts = [loc1.pt];
  for (let i = loc1.segIdx + 1; i <= loc2.segIdx; i += 1) pts.push(poly[i]);
  pts.push(loc2.pt);
  return mergeCollinearPoly(pts);
}

/** 为可简化弯构造可执行的候选 edits 数组列表（按精准度排序）。 */
function buildSimplifiableCandidates(design, b, matchedTis, netName, layerNum, elemLabel) {
  const origPts = Array.isArray(b.origPoints) ? b.origPoints : null;
  const suggPts = Array.isArray(b.suggestedPoints) ? b.suggestedPoints : null;
  if (!origPts || origPts.length < 2 || !suggPts || suggPts.length < 2) return [];

  const candidates = [];
  const seenKey = new Set();
  const pushCand = (edits) => {
    const k = JSON.stringify(edits);
    if (!seenKey.has(k)) { seenKey.add(k); candidates.push(edits); }
  };

  // 1. 精确段级匹配（可覆盖单条或相邻多条走线上的精确段集合）
  const matchedSegsByTi = new Map();
  let matchedLen = 0;
  const matchedSegObjs = [];
  for (const ti of matchedTis) {
    const t = (design.pcb && design.pcb.tracks || [])[ti];
    if (!t || t.net !== netName || t.layer !== layerNum || !t.points || t.points.length < 2) continue;
    const segIndices = [];
    for (let si = 0; si < t.points.length - 1; si += 1) {
      const a = t.points[si];
      const bPt = t.points[si + 1];
      const len = G.dist(a, bPt);
      if (len < 1e-4) continue;
      const mid = [(a[0] + bPt[0]) / 2, (a[1] + bPt[1]) / 2];
      if (pointToPolyDist(a, origPts) <= 1.0 && pointToPolyDist(bPt, origPts) <= 1.0 && pointToPolyDist(mid, origPts) <= 1.0) {
        segIndices.push(si);
        matchedLen += len;
        matchedSegObjs.push([a, bPt]);
      }
    }
    if (segIndices.length) matchedSegsByTi.set(ti, { t, segIndices });
  }
  const origLen = G.polylineLength(origPts);
  const segCoversPt = (p) => matchedSegObjs.some(([a, bPt]) => G.pointSegDist(p, a, bPt) <= 1.0);
  const segHasEnd = (p) => matchedSegObjs.some(([a, bPt]) => G.dist(p, a) <= 1.0 || G.dist(p, bPt) <= 1.0);
  if (matchedSegsByTi.size > 0
    && Math.abs(matchedLen - origLen) <= Math.max(2.0, origLen * 0.02)
    && segHasEnd(origPts[0]) && segHasEnd(origPts[origPts.length - 1])
    && origPts.every(segCoversPt)) {
    const targets = [];
    let drawW = Number(b.width) || 0;
    for (const [ti, { t, segIndices }] of matchedSegsByTi.entries()) {
      const totalSegs = t.points.length - 1;
      if (!drawW) drawW = Number(t.width) || 10;
      if (segIndices.length === totalSegs) targets.push(trackId(ti));
      else for (const si of segIndices) targets.push(`${trackId(ti)}.${si + 1}`);
    }
    if (targets.length) {
      pushCand([
        { op: 'rip', targets, reason: `拆掉 ${elemLabel} 的可简化弯` },
        { op: 'draw', net: netName, layer: layerNum, width: drawW || 10, points: suggPts.map(roundPt), reason: `按简化走法重画 ${netName}` }
      ]);
    }
  }

  // 2. 单条走线整体拼接替换（处理窗口端点落在某段中间或共线合并的情形）
  for (const ti of matchedTis) {
    const t = (design.pcb && design.pcb.tracks || [])[ti];
    if (!t || t.net !== netName || t.layer !== layerNum || !t.points || t.points.length < 2) continue;
    const locA = projectPointOnPoly(origPts[0], t.points, 1.0);
    const locB = projectPointOnPoly(origPts[origPts.length - 1], t.points, 1.0);
    if (!locA || !locB || Math.abs(locA.s - locB.s) < 1e-3) continue;
    const forward = locA.s <= locB.s;
    const lo = forward ? locA : locB;
    const hi = forward ? locB : locA;
    const subPoly = slicePolyBetween(t.points, lo, hi);
    if (!origPts.every((p) => pointToPolyDist(p, subPoly) <= 1.5)) continue;
    const prefix = t.points.slice(0, lo.segIdx + 1);
    const suffix = t.points.slice(hi.segIdx + 1);
    const mid = forward ? suggPts : [...suggPts].reverse();
    const spliced = mergeCollinearPoly([...prefix, ...mid, ...suffix]).map(roundPt);
    if (spliced.length < 2) continue;
    pushCand([
      { op: 'rip', targets: [trackId(ti)], reason: `拆掉 ${trackId(ti)} 以简化弯道` },
      { op: 'draw', net: netName, layer: layerNum, width: Number(t.width) || Number(b.width) || 10, points: spliced, reason: `按简化走法重画 ${trackId(ti)}` }
    ]);
  }

  return candidates;
}

/** 汇总 editRoutes / 质量检查不通过的精炼原因（给“简化后会碰到什么”用）。 */
function summarizeEditRejection(editRes, metricsBefore, netName) {
  if (!editRes.ok) {
    const msgs = [];
    for (const f of editRes.report.failures || []) {
      for (const e of f.errors || []) {
        if (e.text && !msgs.includes(e.text)) msgs.push(e.text);
      }
    }
    return msgs.length ? msgs.slice(0, 2).join('；') : '无法合法执行';
  }
  const after = editRes.metricsAfter;
  if (after.drc.errors > metricsBefore.drc.errors) {
    const first = (after.drc.list || []).map((e) => e.text).filter(Boolean).slice(0, 2);
    return `新增 DRC 错误（${first.join('；') || `${metricsBefore.drc.errors} → ${after.drc.errors}`}）`;
  }
  const beforeUnconn = new Set(metricsBefore.connectivity.unconnected || []);
  const afterUnconn = after.connectivity.unconnected || [];
  if (afterUnconn.length > beforeUnconn.size || (!beforeUnconn.has(netName) && afterUnconn.includes(netName))) {
    const newly = afterUnconn.filter((n) => !beforeUnconn.has(n));
    return `导致网络断开（${(newly.length ? newly : afterUnconn).join('、')}）`;
  }
  if (after.sensitiveZones.count > metricsBefore.sensitiveZones.count) {
    const parts = (after.sensitiveZones.items || []).map((z) => z.part).filter(Boolean);
    return `穿过晶振/电感下方禁走线区${parts.length ? `（${parts.join('、')}）` : ''}`;
  }
  const cmp = editRes.report.compare;
  if (cmp && cmp.verdict === 'worse') {
    const badItems = [];
    for (const tier of cmp.tiers || []) {
      for (const it of tier.items || []) {
        if (it.status === 'worse') badItems.push(`${it.label}（${it.a} → ${it.b}）`);
      }
    }
    return `导致布线质量变差（${badItems.slice(0, 3).join('、') || cmp.decidedByName}）`;
  }
  return '校验未通过';
}

/** 任务 04e 第 2.3 节：在内存里用 editRoutes 真正跑一遍可简化弯建议，验证合法、连通、compare 不变差。 */
function verifySimplifiableSuggestion(design, geometry, metrics, rHash, b, elems, matchedTis, netName, layerNum, elemLabel) {
  const cands = buildSimplifiableCandidates(design, b, matchedTis, netName, layerNum, elemLabel);
  if (!cands.length) {
    return { ok: false, reason: '无法把建议片段精确对应到整条走线（可能跨多段或与原线顶点不重合）' };
  }
  const needsRelease = elems.some((e) => e.source === 'author');
  const release = needsRelease && netName ? [netName] : [];
  const beforeUnconn = new Set(metrics.connectivity.unconnected || []);
  let lastReason = '无法合法执行';

  for (const edits of cands) {
    let er;
    try {
      er = editRoutes(
        design,
        geometry,
        { version: 1, routesHash: rHash, edits },
        { release, allowPipeline: true, skipHotspots: true, metricsBefore: metrics }
      );
    } catch (err) {
      lastReason = err && err.message ? err.message : String(err);
      continue;
    }
    if (er.ok) {
      const after = er.metricsAfter;
      const drcOk = after.drc.errors <= metrics.drc.errors;
      const afterUnconn = after.connectivity.unconnected || [];
      const connOk = afterUnconn.length <= beforeUnconn.size && (beforeUnconn.has(netName) || !afterUnconn.includes(netName));
      const sensOk = after.sensitiveZones.count <= metrics.sensitiveZones.count;
      const cmpOk = er.report.compare && er.report.compare.verdict !== 'worse';
      if (drcOk && connOk && sensOk && cmpOk) {
        return { ok: true, edits, compare: er.report.compare, needsRelease };
      }
    }
    lastReason = summarizeEditRejection(er, metrics, netName);
  }
  return { ok: false, reason: lastReason };
}

/** 解析 drc-lite 报错里的元素标签（如 "track 12"、"via 3"）。 */
function parseDrcElement(label, design, prov) {
  if (!label) return null;
  const mt = /^track (\d+)/.exec(label);
  if (mt) {
    const ti = Number(mt[1]);
    const t = design.pcb && design.pcb.tracks && design.pcb.tracks[ti];
    if (t) return { id: trackId(ti), kind: 'track', index: ti, net: t.net || null, layer: t.layer, source: prov.tracks[ti] || 'author' };
  }
  const mv = /^via (\d+)/.exec(label);
  if (mv) {
    const vi = Number(mv[1]);
    const v = design.pcb && design.pcb.vias && design.pcb.vias[vi];
    if (v) return { id: viaId(vi), kind: 'via', index: vi, net: v.net || null, layer: 0, source: prov.vias[vi] || 'author' };
  }
  return null;
}

/**
 * 扫描整板布线，返回按优先级排序的最差位置清单。
 * @param {object} design design.json
 * @param {object|null} geometry geometry.json
 * @param {{ top?: number, metrics?: object, ctx?: object, obsData?: object, checkPlaneCuts?: boolean, verifyBends?: boolean }} [opts]
 */
export function findHotspots(design, geometry, opts = {}) {
  const kind = opts.kind ? String(opts.kind).trim() : null;
  const top = opts.top !== undefined && opts.top !== null ? Number(opts.top) : null;
  const perKind = opts.perKind !== undefined ? Number(opts.perKind) : 3;
  const ctx = opts.ctx || buildContext({ design, geometry });
  const obsData = opts.obsData || buildObstacles(design, geometry);
  const hasFullMetrics = opts.metrics
    && Array.isArray(opts.metrics.shortJumpers && opts.metrics.shortJumpers.list)
    && Array.isArray(opts.metrics.bends && opts.metrics.bends.list)
    && Array.isArray(opts.metrics.diagonals && opts.metrics.diagonals.list);
  const metrics = hasFullMetrics ? opts.metrics : measureRouting(design, geometry, { ctx, obsData, includeCongestion: false });
  const prov = resolveProvenance(design);
  const rHash = routesHash(design);
  const board = ctx.board;

  const trackElem = (ti) => {
    const t = (design.pcb && design.pcb.tracks || [])[ti];
    return t ? { id: trackId(ti), kind: 'track', index: ti, net: t.net || null, layer: t.layer, source: prov.tracks[ti] || 'author' } : null;
  };
  const viaElem = (vi) => {
    const v = (design.pcb && design.pcb.vias || [])[vi];
    return v ? { id: viaId(vi), kind: 'via', index: vi, net: v.net || null, layer: 0, source: prov.vias[vi] || 'author' } : null;
  };

  // 原始条目列表，后续按主元素或近邻合并
  const raw = [];
  const pushItem = ({ mergeKey, tier, score, kind, title, metric, value, detail, extra, elements, at, rect, net, layer }) => {
    const cleanElems = (elements || []).filter(Boolean);
    const problem = { kind, title, metric, value, detail, ...(extra || {}) };
    raw.push({
      mergeKey,
      tier: tier ?? HOTSPOT_KINDS[kind].tier,
      score,
      problem,
      elements: cleanElems,
      at: at ? [r1(at[0]), r1(at[1])] : [0, 0],
      rect: rect || (at ? { x1: at[0] - 30, y1: at[1] - 30, x2: at[0] + 30, y2: at[1] + 30 } : { x1: 0, y1: 0, x2: 100, y2: 100 }),
      net: net ?? (cleanElems[0] ? cleanElems[0].net : null),
      layer: layer ?? (cleanElems[0] ? cleanElems[0].layer : null)
    });
  };

  // ---------------- Tier 1: DRC 错误、未布通网络 ----------------
  for (const e of metrics.drc.list || []) {
    const elems = [parseDrcElement(e.a, design, prov), parseDrcElement(e.b, design, prov)].filter(Boolean);
    const at = Array.isArray(e.at) ? e.at : (elems[0] && elems[0].kind === 'via' ? design.pcb.vias[elems[0].index].at : elems[0] ? trackMidpoint(design.pcb.tracks[elems[0].index]) : [0, 0]);
    const deficit = e.required != null && e.distance != null ? Math.max(0, e.required - e.distance) : 10;
    pushItem({
      mergeKey: elems.length ? `elem:${elems[0].id}` : `drc:${e.code}:${r1(at[0])},${r1(at[1])}`,
      score: 10000 + deficit * 100,
      kind: 'drc',
      title: `DRC 错误（${e.code}）`,
      metric: e.distance != null ? `${r1(e.distance)} mil` : e.code,
      value: r1(deficit),
      detail: e.text,
      elements: elems,
      at,
      net: elems[0]?.net || null,
      layer: e.layer || elems[0]?.layer || null
    });
  }

  for (const netName of metrics.connectivity.unconnected || []) {
    const info = (metrics.connectivity.nets || []).find((n) => n.net === netName);
    const pads = ctx.pads.filter((p) => p.net === netName);
    const pts = pads.map((p) => p.at);
    const rect = pts.length ? G.expandRect(G.rectOfPoints(pts), 40) : { x1: 0, y1: 0, x2: 100, y2: 100 };
    const at = pts.length ? [(rect.x1 + rect.x2) / 2, (rect.y1 + rect.y2) / 2] : [0, 0];
    const groups = info ? info.groups : 2;
    pushItem({
      mergeKey: `open:${netName}`,
      score: 9000 + groups * 100,
      kind: 'unconnected',
      title: '未布通网络',
      metric: `分成 ${groups} 组`,
      value: groups,
      detail: `网络 ${netName} 尚未连通（分成 ${groups} 组${info && info.islands ? `：${info.islands.map((g) => g.join('、')).join(' / ')}` : ''}）`,
      elements: [],
      at,
      rect,
      net: netName,
      layer: null
    });
  }

  for (const x of metrics.powerPins?.list || []) pushItem({
    mergeKey: `power:${x.net}:${x.pad}`, score: 9000, kind: 'power_pin', title: '电源干线穿脚',
    metric: x.pad, value: 1, detail: describePin(x), at: x.at, net: x.net
  });
  // ---------------- Tier 2: 晶振/电感下方异网铜、切断地平面的线 ----------------
  for (const z of metrics.sensitiveZones.items || []) {
    for (const tr of z.tracks) {
      const el = trackElem(tr.ti);
      const t = design.pcb.tracks[tr.ti];
      pushItem({
        mergeKey: `elem:${el.id}`,
        score: 5000 + G.polylineLength(t.points),
        kind: 'sensitive_zone',
        title: `${z.kind === 'crystal' ? '晶振' : '电感'} ${z.part} 下方异网走线`,
        metric: `${r1(G.polylineLength(t.points))} mil`,
        value: r1(G.polylineLength(t.points)),
        detail: `${el.id}（${tr.net}，层 ${tr.layer}）穿过 ${z.part} 下方禁走线区（WL-SIG-006）`,
        elements: [el],
        at: trackMidpoint(t),
        rect: z.rect,
        net: tr.net,
        layer: tr.layer
      });
    }
    for (const vi of z.vias) {
      const el = viaElem(vi.vi);
      pushItem({
        mergeKey: `elem:${el.id}`,
        score: 5000,
        kind: 'sensitive_zone',
        title: `${z.kind === 'crystal' ? '晶振' : '电感'} ${z.part} 下方异网过孔`,
        metric: '1 个过孔',
        value: 1,
        detail: `${el.id}（${vi.net}）落在 ${z.part} 下方禁走线区（WL-SIG-006）`,
        elements: [el],
        at: vi.at,
        rect: z.rect,
        net: vi.net,
        layer: 0
      });
    }
  }

  if (opts.checkPlaneCuts !== false) {
    const planeCuts = findPlaneCuttingTracks(ctx, obsData, metrics.planes);
    for (const c of planeCuts) {
      const el = trackElem(c.ti);
      const t = design.pcb.tracks[c.ti];
      const on = layerName(c.layer);
      if (c.outer) {
        const deadPart = c.deltaDead > 0
          ? `死铜 -${c.deltaDead} 块（-${Math.round(c.deltaDeadArea)} mil²）`
          : `死铜面积 -${Math.round(c.deltaDeadArea)} mil²`;
        const dLivePct = r1(c.deltaLiveShare * 100);
        // 顶层死铜归入第 3 级并排在最后（分数严格低于第 3 级其他问题，任务 04e 审核意见第 1 节）
        pushItem({
          mergeKey: `elem:${el.id}`,
          tier: 3,
          score: 10 + c.deltaLiveShare * 50,
          kind: 'plane_cut',
          title: `${on}走线造成大片死铜`,
          metric: `去掉后接地铜占比 +${dLivePct}%（${c.baseLiveSharePct}% → ${c.afterLiveSharePct}%，${deadPart}）`,
          value: dLivePct,
          detail: `${el.id}（${t.net}，${on}）造成${on}死铜：去掉后接地铜占比提高 ${dLivePct} 个百分点（${c.baseLiveSharePct}% → ${c.afterLiveSharePct}%，${deadPart}）`,
          elements: [el],
          at: trackMidpoint(t),
          rect: trackBBox(t),
          net: t.net,
          layer: c.layer
        });
      } else {
        pushItem({
          mergeKey: `elem:${el.id}`,
          score: 1000 + c.deltaShare * 100000 + c.deltaDead * 200 + c.deltaIslands * 20,
          kind: 'plane_cut',
          title: c.layer === 2 ? '切断底层地平面' : `切断${on}整层铜`,
          metric: c.deltaShare > 0.0005
            ? `去掉后${on}最大占比 +${c.deltaSharePct}%（${c.baseSharePct}% → ${c.afterSharePct}%）`
            : `去掉后${on}死铜 -${c.deltaDead} 块（-${Math.round(c.deltaDeadArea)} mil²）`,
          value: c.deltaShare > 0.0005 ? c.deltaSharePct : c.deltaDead,
          detail: `${el.id}（${t.net}，${on}）破坏${on}${c.layer === 2 ? '地平面' : '整层铜'}完整：去掉后最大一块占比从 ${c.baseSharePct}% 升至 ${c.afterSharePct}%（+${c.deltaSharePct}%${c.deltaIslands > 0 ? `，岛数 -${c.deltaIslands}` : ''}${c.deltaDead > 0 ? `，死铜 -${c.deltaDead}` : ''}）`,
          elements: [el],
          at: trackMidpoint(t),
          rect: trackBBox(t),
          net: t.net,
          layer: c.layer
        });
      }
    }
  }

  // ---------------- 整齐：短跳线、超限斜线段；代价：绕远、可简化弯；电气：死头 ----------------
  for (const j of metrics.shortJumpers.list || []) {
    const e1 = viaElem(j.v1.index);
    const e2 = viaElem(j.v2.index);
    // 找出连接这两个过孔的另一层走线
    const elems = [e1, e2].filter(Boolean);
    const mid = [(j.v1.at[0] + j.v2.at[0]) / 2, (j.v1.at[1] + j.v2.at[1]) / 2];
    const rect = G.expandRect(G.rectOfPoints([j.v1.at, j.v2.at]), 30);
    // 尝试找到在 j.layer 上连接 v1/v2 的走线编号
    const jumperTrackIds = [];
    for (const t of ctx.tracks) {
      if (t.net !== j.net || t.layer !== j.layer) continue;
      if (t.points.some((p) => G.dist(p, j.v1.at) <= 15 || G.dist(p, j.v2.at) <= 15)) {
        const te = trackElem(t.index);
        if (te) { elems.push(te); jumperTrackIds.push(te.id); }
      }
    }
    const len = r1(j.length);
    // 越短的跳线（或按长度）排在 Tier 3 前列：用 500 + (jumpMax - len) 让短跳线整体靠前，越短越突出
    pushItem({
      mergeKey: e1 ? `jumper:${e1.id}:${e2 ? e2.id : ''}` : `jumper:${j.net}:${r1(mid[0])},${r1(mid[1])}`,
      score: 500 + Math.max(0, (metrics.shortJumpers.jumpMax || 200) - len),
      kind: 'short_jumper',
      title: '短跳线换层',
      metric: `${len} mil（≤ ${metrics.shortJumpers.jumpMax} mil）`,
      value: len,
      detail: `${j.net} 在第 ${j.layer} 层短跳线 ${len} mil（过孔 ${e1 ? e1.id : '?'} ↔ ${e2 ? e2.id : '?'}${jumperTrackIds.length ? `，走线 ${jumperTrackIds.join('、')}` : ''}）`,
      elements: elems,
      at: mid,
      rect,
      net: j.net,
      layer: j.layer
    });
  }

  for (const d of metrics.detours.items || []) {
    const el = trackElem(d.ti);
    const t = design.pcb.tracks[d.ti];
    pushItem({
      mergeKey: `elem:${el.id}`,
      score: 300 + (d.ratio - 1.3) * 100,
      kind: 'detour',
      title: '走线绕远',
      metric: `绕远比 ${d.ratio}（${d.length_mil} / ${d.manhattan_mil} mil）`,
      value: d.ratio,
      detail: `${el.id}（${d.net}，层 ${d.layer}）长 ${d.length_mil} mil，端点曼哈顿距离 ${d.manhattan_mil} mil，绕远比 ${d.ratio}`,
      elements: [el],
      at: trackMidpoint(t),
      rect: trackBBox(t),
      net: d.net,
      layer: d.layer
    });
  }

  for (const diag of metrics.diagonals.tooLong || []) {
    const ti = diag.ti ?? (diag.track ? diag.track.index : null);
    const el = ti != null ? trackElem(ti) : null;
    const t = ti != null ? design.pcb.tracks[ti] : null;
    const at = diag.a && diag.b ? [(diag.a[0] + diag.b[0]) / 2, (diag.a[1] + diag.b[1]) / 2] : (t ? trackMidpoint(t) : [0, 0]);
    const len = r1(diag.len ?? diag.length ?? 0);
    pushItem({
      mergeKey: el ? `elem:${el.id}` : `diag:${r1(at[0])},${r1(at[1])}`,
      score: 200 + len,
      kind: 'diagonal_exception',
      title: '超限斜线段',
      metric: `${len} mil（> ${metrics.diagonals.diagMax} mil）`,
      value: len,
      detail: `${el ? el.id : '走线'}（${diag.net || el?.net || ''}，层 ${diag.layer || el?.layer || 1}）斜段长 ${len} mil，超过上限 ${metrics.diagonals.diagMax} mil`,
      elements: el ? [el] : [],
      at,
      rect: t ? trackBBox(t) : null,
      net: diag.net || el?.net || null,
      layer: diag.layer || el?.layer || null
    });
  }

  const bendDetail = metrics.bends.detail;
  if (bendDetail) {
    const bendItems = [
      ...(bendDetail.smallSteps || []).map((x) => ({ ...x, bKind: '小台阶', bType: 'smallStep' })),
      ...(bendDetail.zigzags || []).map((x) => ({ ...x, bKind: '锯齿', bType: 'zigzag' })),
      ...(bendDetail.simplifiable || []).map((x) => ({ ...x, bKind: '可简化弯', bType: 'simplifiable' }))
    ];
    for (const b of bendItems) {
      const pts = Array.isArray(b.origPoints) && b.origPoints.length
        ? b.origPoints
        : (Array.isArray(b.points) && b.points.length ? b.points : null);
      const matchedTis = b.ti != null
        ? [b.ti]
        : (Array.isArray(b.tis) && b.tis.length ? b.tis : matchBendTrackIndices(ctx, b.net, b.layer, pts));
      const elems = matchedTis.map(trackElem).filter(Boolean);
      const el = elems[0] || null;
      const t = el ? design.pcb.tracks[el.index] : null;
      const at = b.at
        || (pts ? polylineMidpoint(pts) : null)
        || (b.from && b.to ? [(b.from[0] + b.to[0]) / 2, (b.from[1] + b.to[1]) / 2] : null)
        || (t ? trackMidpoint(t) : [0, 0]);
      const rect = pts
        ? G.expandRect(G.rectOfPoints(pts), (Number(b.width || t?.width) || 10) / 2)
        : (t ? trackBBox(t) : null);
      const saved = b.saved ?? b.savedBends ?? b.bends
        ?? (b.bendsBefore != null && b.bendsAfter != null ? b.bendsBefore - b.bendsAfter : null);
      const elemLabel = elems.length ? elems.map((e) => e.id).join('、') : '走线';
      const netName = b.net || el?.net || '';
      const layerNum = b.layer || el?.layer || 1;

      let metric;
      let detail;
      let extra;
      if (b.bType === 'simplifiable') {
        const savedCnt = saved || 1;
        metric = `可简化弯（${b.bendsBefore ?? '?'}→${b.bendsAfter ?? '?'} 弯，可省 ${savedCnt} 弯）`;
        const origStr = fmtPoly(b.origPoints);
        const origPtsClean = Array.isArray(b.origPoints) ? b.origPoints.map((p) => [r1(p[0]), r1(p[1])]) : undefined;
        const doVerify = opts.verifyBends !== false && Array.isArray(b.suggestedPoints) && b.suggestedPoints.length >= 2;
        if (doVerify) {
          const verified = verifySimplifiableSuggestion(design, geometry, metrics, rHash, b, elems, matchedTis, netName, layerNum, elemLabel);
          if (verified.ok) {
            const suggStr = fmtPoly(b.suggestedPoints);
            detail = `${elemLabel}（${netName}，层 ${layerNum}）存在可简化弯（${b.bendsBefore ?? '?'}→${b.bendsAfter ?? '?'} 弯，可省 ${savedCnt} 弯）`
              + (origStr ? `；原走法 ${origStr}` : '')
              + (suggStr ? ` → 建议 ${suggStr}` : '')
              + '（已用 edit 校验通过，可直接照抄 edits）';
            extra = {
              origPoints: origPtsClean,
              suggestedPoints: b.suggestedPoints.map((p) => [r1(p[0]), r1(p[1])]),
              suggestedEdits: verified.edits,
              verified: true,
              ...(verified.needsRelease ? { needsRelease: netName } : {})
            };
          } else {
            detail = `${elemLabel}（${netName}，层 ${layerNum}）存在可简化弯（${b.bendsBefore ?? '?'}→${b.bendsAfter ?? '?'} 弯，可省 ${savedCnt} 弯）`
              + (origStr ? `；原走法 ${origStr}` : '')
              + `；未给建议走法：简化后会${verified.reason}`;
            extra = {
              origPoints: origPtsClean,
              verified: false,
              rejectReason: verified.reason
            };
          }
        } else {
          const suggStr = fmtPoly(b.suggestedPoints);
          detail = `${elemLabel}（${netName}，层 ${layerNum}）存在可简化弯（${b.bendsBefore ?? '?'}→${b.bendsAfter ?? '?'} 弯，可省 ${savedCnt} 弯）`
            + (origStr ? `；原走法 ${origStr}` : '')
            + (suggStr ? ` → 建议 ${suggStr}` : '');
          extra = {
            origPoints: origPtsClean,
            suggestedPoints: Array.isArray(b.suggestedPoints) ? b.suggestedPoints.map((p) => [r1(p[0]), r1(p[1])]) : undefined
          };
        }
      } else if (b.bType === 'smallStep') {
        metric = `小台阶（错开 ${r1(b.offset || 0)} mil）`;
        detail = `${elemLabel}（${netName}，层 ${layerNum}）存在小台阶（错开 ${r1(b.offset || 0)} mil`
          + (b.bridgeLen != null ? `，过渡段 ${r1(b.bridgeLen)} mil` : '')
          + (pts ? `，位置 ${fmtPoly(pts)}` : '') + '）';
      } else {
        metric = `锯齿（${r1(b.span || 0)} mil 内转向 ${b.turns || 0} 次）`;
        detail = `${elemLabel}（${netName}，层 ${layerNum}）存在锯齿（${r1(b.span || 0)} mil 内转向 ${b.turns || 0} 次`
          + (b.from && b.to ? `，${fmtPt(b.from)}～${fmtPt(b.to)}` : '') + '）';
      }

      pushItem({
        mergeKey: el ? `elem:${el.id}` : `bend:${b.net}:${r1(at[0])},${r1(at[1])}`,
        score: 100 + (saved || b.turns || 1) * 20,
        kind: 'simplifiable_bend',
        title: `可简化的弯（${b.bKind}）`,
        metric,
        value: saved || b.turns || 1,
        detail,
        extra,
        elements: elems,
        at,
        rect,
        net: b.net || el?.net || null,
        layer: b.layer || el?.layer || null
      });
    }
  }

  for (const de of metrics.deadEnds.list || []) {
    const el = trackElem(de.ti);
    pushItem({
      mergeKey: el ? `elem:${el.id}` : `deadend:${de.net}:${r1(de.at[0])},${r1(de.at[1])}`,
      score: 150,
      kind: 'dead_end',
      title: '死头（悬空端点）',
      metric: `(${r1(de.at[0])}, ${r1(de.at[1])})`,
      value: 1,
      detail: `${el ? el.id : '走线'}（${de.net}，层 ${de.layer}）端点 (${r1(de.at[0])}, ${r1(de.at[1])}) 悬空未接铜`,
      elements: el ? [el] : [],
      at: de.at,
      rect: { x1: de.at[0] - 25, y1: de.at[1] - 25, x2: de.at[0] + 25, y2: de.at[1] + 25 },
      net: de.net,
      layer: de.layer
    });
  }

  // ---------------- 合并同一处的多个问题 ----------------
  const mergedMap = new Map();
  for (const item of raw) {
    const key = item.mergeKey;
    if (!mergedMap.has(key)) {
      mergedMap.set(key, {
        tier: item.tier,
        score: item.score,
        problems: [item.problem],
        elemMap: new Map(item.elements.map((e) => [e.id, e])),
        at: item.at,
        rect: item.rect,
        net: item.net,
        layer: item.layer
      });
    } else {
      const m = mergedMap.get(key);
      if (item.tier < m.tier || (item.tier === m.tier && item.score > m.score)) {
        m.tier = item.tier;
        m.score = item.score;
        m.at = item.at;
        m.problems.unshift(item.problem);
      } else {
        m.problems.push(item.problem);
      }
      for (const e of item.elements) if (!m.elemMap.has(e.id)) m.elemMap.set(e.id, e);
      m.rect = G.unionRect([m.rect, item.rect]);
    }
  }

  const all = [...mergedMap.values()].map((m) => {
    const elements = [...m.elemMap.values()];
    const hasAuthor = elements.some((e) => e.source === 'author');
    const primarySource = elements.length
      ? (hasAuthor ? 'author' : elements.some((e) => e.source === 'model') ? 'model' : 'tool')
      : null;
    return {
      tier: m.tier,
      tierName: TIER_NAME[m.tier],
      kind: m.problems[0].kind,
      score: r3(m.score),
      net: m.net,
      layer: m.layer,
      source: primarySource,
      authorWarning: hasAuthor ? '作者画的，修改前要征得同意' : null,
      cell: cellOfPoint(m.at, board),
      at: m.at,
      rect: { x1: r1(m.rect.x1), y1: r1(m.rect.y1), x2: r1(m.rect.x2), y2: r1(m.rect.y2) },
      elements,
      problems: m.problems
    };
  });

  // 按优先级（tier 升序）、同级按分数降序，再用确定性字段打破平局
  all.sort((a, b) => a.tier - b.tier
    || b.score - a.score
    || String(a.net || '').localeCompare(String(b.net || ''), 'en', { numeric: true })
    || a.at[0] - b.at[0]
    || a.at[1] - b.at[1]);

  all.forEach((h, idx) => { h.rank = idx + 1; });

  // 分类统计：每一类都按实际处数统计（包括合并进更高优先级条目的），并记录合并在第几名里
  const byKind = {};
  const byKindDetail = {};
  for (const k of KIND_ORDER) {
    let totalCnt = 0;
    let primaryCnt = 0;
    let mergedCnt = 0;
    const mergedRanks = [];
    for (const h of all) {
      const hits = h.problems.filter((p) => p.kind === k).length;
      if (!hits) continue;
      totalCnt += hits;
      if (h.kind === k) {
        primaryCnt += hits;
      } else {
        mergedCnt += hits;
        mergedRanks.push(h.rank);
      }
    }
    if (totalCnt > 0) {
      byKind[k] = totalCnt;
      byKindDetail[k] = { total: totalCnt, primary: primaryCnt, merged: mergedCnt, mergedRanks };
    }
  }

  let list;
  const isGrouped = !kind && opts.grouped !== false;
  if (kind) {
    const filtered = all.filter((h) => h.kind === kind || h.problems.some((p) => p.kind === kind));
    const lim = top !== null ? top : 10;
    list = lim > 0 ? filtered.slice(0, lim) : filtered;
  } else if (opts.grouped === false) {
    const lim = top !== null ? top : 10;
    list = lim > 0 ? all.slice(0, lim) : all;
  } else {
    // 分类显示：第 1 级（DRC、未布通）全部排最前；第 2～4 级每类按优先级取最差的 perKind（默认 3）处，
    // 其中顶层 plane_cut 归入第 3 级且排在最后；
    // 若某一现存类别全部被合并到更高优先级条目且尚未出现在默认清单里，补拉最差的条目，避免默认显示漏掉整类。
    const grouped = [];
    const seen = new Set();
    for (const h of all) {
      if (h.tier === 1) {
        grouped.push(h);
        seen.add(h.rank);
      }
    }
    const groupedSlots = KIND_ORDER.filter(kind => HOTSPOT_KINDS[kind].tier > 1)
      .map(kind => ({ kind, tier: HOTSPOT_KINDS[kind].tier }));
    groupedSlots.push({ kind: 'plane_cut', tier: 3 }); // 顶层死铜单列
    for (const slot of groupedSlots) {
      let taken = 0;
      for (const h of all) {
        if (seen.has(h.rank) || h.kind !== slot.kind || h.tier !== slot.tier) continue;
        grouped.push(h);
        seen.add(h.rank);
        taken += 1;
        if (taken >= perKind) break;
      }
    }
    for (const k of KIND_ORDER) {
      if (!byKind[k]) continue;
      const alreadyShown = grouped.some((h) => h.kind === k || h.problems.some((p) => p.kind === k));
      if (alreadyShown) continue;
      let taken = 0;
      for (const h of all) {
        if (seen.has(h.rank)) continue;
        if (!h.problems.some((p) => p.kind === k)) continue;
        grouped.push(h);
        seen.add(h.rank);
        taken += 1;
        if (taken >= perKind) break;
      }
    }
    // 保持 tier 非降序、同级按类别序与全局 rank 排序（顶层 plane_cut 排在第 3 级末尾）
    const kindIdx = (k) => KIND_ORDER.indexOf(k);
    const sortKindIdx = (h) => (h.tier === 3 && h.kind === 'plane_cut' ? KIND_ORDER.length : kindIdx(h.kind));
    grouped.sort((a, b) => a.tier - b.tier || (a.tier === 1 ? a.rank - b.rank : sortKindIdx(a) - sortKindIdx(b) || a.rank - b.rank));
    list = top !== null && top > 0 ? grouped.slice(0, top) : grouped;
  }

  return {
    routesHash: rHash,
    total: all.length,
    shown: list.length,
    kind,
    grouped: isGrouped,
    byKind,
    byKindDetail,
    hotspots: list,
    all
  };
}

/** 格式化最差位置清单（给模型和人看）。 */
export function formatHotspots(res) {
  const hashTag = res.routesHash ? `routesHash ${res.routesHash}` : '';
  if (!res.total) return `最差位置清单${hashTag ? `（${hashTag}）` : ''}：未发现需要优先修改的问题。`;
  const kindEntries = Object.entries(res.byKind || {});
  const detailMap = res.byKindDetail || {};
  const fmtRanks = (ranks) => ranks.map((r) => `#${r}`).join('、');
  const summary = kindEntries.map(([k, n]) => {
    const label = `${HOTSPOT_KINDS[k]?.label || k}(${k}) ${n}`;
    const d = detailMap[k];
    if (d && d.mergedRanks && d.mergedRanks.length) {
      if (!d.primary) return `${label}（合并在 ${fmtRanks(d.mergedRanks)}）`;
      return `${label}（含 ${d.merged} 处合并在 ${fmtRanks(d.mergedRanks)}）`;
    }
    return label;
  }).join('、');
  const filterNote = res.kind ? `，筛选类别 ${HOTSPOT_KINDS[res.kind]?.label || res.kind}(${res.kind})` : '，按类显示';
  const lines = [
    `最差位置清单（${hashTag ? `${hashTag}，` : ''}共 ${res.total} 处，显示 ${res.shown} 处${filterNote}）：`,
    `分类统计：${summary || '无'}`
  ];
  if (!res.hotspots.length) {
    lines.push('  （该筛选条件下无匹配项）');
    return lines.join('\n');
  }
  const printedGroups = new Set();
  let curGroup = null;
  for (const h of res.hotspots) {
    if (!res.kind) {
      const grpKey = h.tier === 1 ? 'tier1' : h.kind;
      if (grpKey !== curGroup) {
        curGroup = grpKey;
        printedGroups.add(h.kind);
        const d = detailMap[h.kind];
        const mergedNote = d && d.mergedRanks && d.mergedRanks.length
          ? `，另有 ${d.merged} 处合并在 ${fmtRanks(d.mergedRanks)}`
          : '';
        const grpTitle = h.tier === 1
          ? `【第1级·能不能用】`
          : `【第${h.tier}级·${HOTSPOT_KINDS[h.kind]?.label || h.kind}(${h.kind})，共 ${res.byKind[h.kind] || 0} 处${mergedNote}，显示最差】`;
        lines.push(grpTitle);
      } else {
        printedGroups.add(h.kind);
      }
    }
    const elemStr = h.elements.length
      ? h.elements.map((e) => `${e.id}(${e.net || '无网'},层${e.layer || '双'},${e.source})`).join('、')
      : (h.net ? `网络 ${h.net}` : '—');
    const probStr = h.problems.map((p) => `${p.title}：${p.metric}`).join('；');
    lines.push(`  #${h.rank} [第${h.tier}级·${h.tierName}] ${h.cell} (${h.at[0]}, ${h.at[1]}) | ${probStr}`);
    lines.push(`      元素：${elemStr}${h.authorWarning ? ` ⚠ ${h.authorWarning}` : ''}`);
    for (const p of h.problems) {
      lines.push(`      详情：${p.detail}`);
      if (Array.isArray(p.suggestedEdits) && p.suggestedEdits.length) {
        const relNote = p.needsRelease ? `（作者线，须加 --release ${p.needsRelease}）` : '';
        lines.push(`      可照抄 edits${relNote}：${JSON.stringify(p.suggestedEdits)}`);
      }
    }
  }
  // 默认按类显示时，若某现存类别的所有处数均合并在其他主类别条目中，补一行索引说明以免漏类
  if (!res.kind && res.grouped !== false) {
    for (const k of KIND_ORDER) {
      if (!res.byKind || !res.byKind[k] || printedGroups.has(k)) continue;
      const meta = HOTSPOT_KINDS[k];
      const d = detailMap[k];
      const ranksStr = d && d.mergedRanks && d.mergedRanks.length ? fmtRanks(d.mergedRanks) : '';
      lines.push(`【第${meta.tier}级·${meta.label}(${k})，共 ${res.byKind[k]} 处${ranksStr ? `，已合并在 ${ranksStr} 中` : ''}】`);
    }
  }
  return lines.join('\n');
}
