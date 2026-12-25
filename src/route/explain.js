// wish route --explain [--sketch]：解释单个网络的路由代价明细，并与人工草图路线并排对比。
// 代价口径直接复用 astar.js 的 cellPenalties / viaBodyPenalty 与 post.js 的步长采样方式，
// 保证解释明细之和与 A* 搜索及优化轮使用的代价完全一致。
import * as G from '../geom/index.js';
import { INNER_LAYERS, layerName } from '../geom/layers.js';
import { InputError } from '../lint/load.js';
import { linkVia } from '../lint/netgraph.js';
import { inspectTeeJunctions } from '../lint/routing-beauty.js';
import { cellPenalties, viaBodyPenalty, search, NONE } from './astar.js';
import { buildPieces, mergeCollinear, segDir } from './post.js';
import { passable } from './grid.js';

const r1 = (v) => Math.round(v * 10) / 10;
const r3 = (v) => Math.round(v * 1000) / 1000;
const pt = (p) => [r3(p[0]), r3(p[1])];
const ptText = (p) => `(${r1(p[0])}, ${r1(p[1])})`;
const SKETCH_CORRIDOR = 40; // mil：相邻拐点之间局部微调的走廊半宽
const SKETCH_SNAP_FREE = 10; // mil：空旷处拐点对网格的局部吸附半径
const SKETCH_PAD_MATCH = 25; // mil：起止拐点匹配同网络焊盘的最大距离

/**
 * 解析 --sketch "x1,y1;x2,y2;..."（每点可选 @1 或 @2 指定层）。
 * @param {string} raw
 * @returns {Array<{x: number, y: number, at: number[], layer: number|null}>}
 */
export function parseSketch(raw) {
  if (typeof raw !== 'string' || !raw.trim()) throw new InputError('--sketch 不能为空，格式为 "x1,y1;x2,y2;..."');
  const tokens = raw.split(';').map((s) => s.trim()).filter(Boolean);
  if (tokens.length < 2) throw new InputError(`--sketch 至少需要 2 个拐点（用分号分隔），收到 "${raw}"`);
  const out = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    let coord = tok;
    let layer = null;
    const atIdx = tok.indexOf('@');
    if (atIdx >= 0) {
      coord = tok.slice(0, atIdx).trim();
      const lNum = Number(tok.slice(atIdx + 1).trim());
      if (![1, 2, ...INNER_LAYERS].includes(lNum)) throw new InputError(`--sketch 第 ${i + 1} 个拐点 "${tok}" 的层号只能是 1 或 2（四层板还可以是 15、16）`);
      layer = lNum;
    }
    const parts = coord.split(',').map((s) => s.trim());
    if (parts.length !== 2) throw new InputError(`--sketch 第 ${i + 1} 个拐点 "${tok}" 格式错误，应为 "x,y"`);
    const x = Number(parts[0]);
    const y = Number(parts[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new InputError(`--sketch 第 ${i + 1} 个拐点 "${tok}" 坐标不是有效数字`);
    out.push({ x, y, at: [x, y], layer });
  }
  return out;
}

function zeroCosts() {
  return {
    base: 0,
    via: 0,
    viaBody: 0,
    bottom: 0,
    edgeNear: 0,
    edgeParallel: 0,
    edge: 0,
    connectorFix: 0,
    connectorBody: 0,
    connector: 0,
    otherBlock: 0,
    ownBlock: 0,
    plan: 0,
    turn: 0,
    diagonal: 0,
    neck: 0,
    tee: 0,
    total: 0
  };
}

function finalizeCosts(c) {
  c.edge = c.edgeNear + c.edgeParallel;
  c.connector = c.connectorFix + c.connectorBody + c.viaBody;
  c.total = c.base + c.via + c.viaBody + c.bottom + c.edgeNear + c.edgeParallel
    + c.connectorFix + c.connectorBody + c.otherBlock + c.ownBlock + c.plan + c.turn + c.diagonal + c.neck + c.tee;
  return c;
}

function roundCosts(c) {
  const out = {};
  for (const [k, v] of Object.entries(c)) out[k] = r1(v);
  return out;
}

function addCosts(dst, src) {
  for (const k of Object.keys(dst)) dst[k] += src[k] || 0;
}

function dirLabel(d, a, b) {
  if (d === 0 || d === 4) return '水平';
  if (d === 2 || d === 6) return '竖直';
  if (d >= 0) return '45°斜线';
  const ang = G.segmentAxisAngle(a, b);
  if (ang < 0.5) return '水平';
  if (ang > 89.5) return '竖直';
  return `${r1(ang)}°斜线`;
}

function countNetTees(S, net, tracks, vias) {
  const segs = [];
  tracks.forEach((t, ti) => {
    const pts = t.points || [];
    const layer = Number(t.layer) || 1;
    const width = Number(t.width) || 0;
    for (let i = 1; i < pts.length; i += 1) {
      if (G.dist(pts[i - 1], pts[i]) < 1e-6) continue;
      segs.push({ ti, si: i - 1, net, layer, width, a: pts[i - 1], b: pts[i] });
    }
  });
  const netVias = vias.map((v, i) => ({ index: i, net, at: v.at, diameter: Number(v.diameter) || S.via.D }));
  const netPads = S.ctx.pads.filter((p) => p.net === net);
  return inspectTeeJunctions({ segments: segs, vias: netVias, pads: netPads, layout: S.ctx.layout }).tees.length;
}

/**
 * 按与 A* / post.js 完全一致的规则，计算一组走线和过孔的逐段与总代价明细。
 * @param {import('./space.js').Space} S
 * @param {object} info netInfo（含 net、w、sensitive、viaCost、teeCost、own、ownConn）
 * @param {Array<{layer: number, width: number, points: number[][], kind?: string}>} tracks
 * @param {Array<{at: number[], kind?: string}>} vias
 * @param {{countAutoTeesOnly?: boolean}} [opts]
 */
export function evaluateTracks(S, info, tracks, vias = [], opts = {}) {
  const g = S.grid;
  const C = S.p.cost;
  const masks = S.planMasksFor ? S.planMasksFor(info.net, info.w) : {};
  const baseP = {
    net: info.net,
    w: info.w,
    ground: S.isGround ? S.isGround(info.net) : false,
    sensitive: info.sensitive,
    own: info.own,
    ownConn: info.ownConn,
    prefLayer: info.prefLayer || 0,
    corridorMask: masks.corridorMask || null,
    softAvoidMask: masks.softAvoidMask || null
  };
  const totals = zeroCosts();
  const segments = [];
  const trackRows = [];
  const viaRows = [];
  let topLen = 0;
  let bottomLen = 0;
  let innerLen = 0;
  let turnCount = 0;

  tracks.forEach((t, ti) => {
    const pts = t.points || [];
    const w = Number(t.width) || info.w;
    const penOf = cellPenalties(S, { ...baseP, w });
    const tCosts = zeroCosts();
    let tLen = 0;
    let tTurns = 0;
    let prev = -1;
    const isNeck = t.kind === 'neck';

    for (let i = 1; i < pts.length; i += 1) {
      const a = pts[i - 1];
      const b = pts[i];
      const len = G.dist(a, b);
      if (len < 1e-9) continue;
      tLen += len;
      if (t.layer === 2) bottomLen += len; else if (t.layer === 1) topLen += len; else innerLen += len;

      const sCosts = zeroCosts();
      const d = segDir(a, b);
      const isOrtho = d === 0 || d === 2 || d === 4 || d === 6
        || (d < 0 && (Math.abs(b[1] - a[1]) < 1e-6 || Math.abs(b[0] - a[0]) < 1e-6));
      const isDiag = !isOrtho;
      const effDir = d >= 0 ? d : (Math.abs(b[1] - a[1]) < 1e-6 ? 0 : Math.abs(b[0] - a[0]) < 1e-6 ? 2 : 1);

      if (isNeck) {
        sCosts.base = len;
        sCosts.neck = len * C.neck;
      } else {
        const diagMul = isDiag ? C.diagonal : 1;
        const stepLen = isDiag ? g.step * Math.SQRT2 : g.step;
        const n = Math.max(1, Math.round(len / stepLen));
        const dl = len / n;
        const eff = dl * diagMul;
        for (let k = 1; k <= n; k += 1) {
          const x = a[0] + ((b[0] - a[0]) * k) / n;
          const y = a[1] + ((b[1] - a[1]) * k) / n;
          const ii = Math.min(g.nx - 1, Math.max(0, Math.round(x / g.step)));
          const jj = Math.min(g.ny - 1, Math.max(0, Math.round(y / g.step)));
          const cell = g.cell(ii, jj);
          const pen = penOf(cell, t.layer, effDir);
          sCosts.base += dl;
          sCosts.diagonal += dl * (diagMul - 1);
          sCosts.bottom += eff * pen.bottom;
          sCosts.edgeNear += eff * pen.edgeNear;
          sCosts.edgeParallel += eff * pen.edgeParallel;
          sCosts.connectorFix += eff * pen.connectorFix;
          sCosts.connectorBody += eff * pen.connectorBody;
          sCosts.otherBlock += eff * pen.otherBlock;
          sCosts.ownBlock += eff * pen.ownBlock;
          sCosts.plan += eff * ((pen.wrongLayer || 0) + (pen.wrongDir || 0) + (pen.corridorOut || 0) + (pen.avoidSoft || 0));
        }
        if (prev >= 0 && effDir !== prev) {
          sCosts.turn += C.turn;
          tTurns += 1;
          turnCount += 1;
        }
        prev = effDir;
      }

      finalizeCosts(sCosts);
      addCosts(tCosts, sCosts);
      segments.push({
        track: ti,
        layer: t.layer,
        width: w,
        kind: t.kind || 'route',
        from: pt(a),
        to: pt(b),
        length_mil: r1(len),
        direction: dirLabel(d, a, b),
        costs: roundCosts(sCosts)
      });
    }

    if (!isNeck && tLen > 1e-6 && info.layerEntryCost && info.layerEntryCost[t.layer] > 0) {
      tCosts.bottom += info.layerEntryCost[t.layer];
    }
    finalizeCosts(tCosts);
    addCosts(totals, tCosts);
    trackRows.push({
      index: ti,
      layer: t.layer,
      width: w,
      kind: t.kind || 'route',
      points: pts.map(pt),
      length_mil: r1(tLen),
      segments: Math.max(0, pts.length - 1),
      turns: tTurns,
      costs: roundCosts(tCosts)
    });
  });

  for (const v of vias) {
    const ii = Math.min(g.nx - 1, Math.max(0, Math.round(v.at[0] / g.step)));
    const jj = Math.min(g.ny - 1, Math.max(0, Math.round(v.at[1] / g.step)));
    const cell = g.cell(ii, jj);
    const vCost = info.viaCost;
    const vBody = viaBodyPenalty(S, baseP, cell);
    totals.via += vCost;
    totals.viaBody += vBody;
    viaRows.push({ at: pt(v.at), via: r1(vCost), viaBody: r1(vBody), total: r1(vCost + vBody) });
  }

  let teeCount = 0;
  const teeCost = Number(info.teeCost) > 0 ? Number(info.teeCost) : 0;
  if (teeCost > 0) {
    if (opts.countAutoTeesOnly) {
      const fixedT = (S.design.pcb.tracks || []).filter((t) => t.net === info.net);
      const fixedV = (S.design.pcb.vias || []).filter((v) => v.net === info.net);
      const baseTees = fixedT.length ? countNetTees(S, info.net, fixedT, fixedV) : 0;
      const allTees = countNetTees(S, info.net, [...fixedT, ...tracks], [...fixedV, ...vias]);
      teeCount = Math.max(0, allTees - baseTees);
    } else {
      teeCount = countNetTees(S, info.net, tracks, vias);
    }
    totals.tee = teeCount * teeCost;
  }

  finalizeCosts(totals);
  return {
    length_mil: r1(topLen + innerLen + bottomLen),
    top_mil: r1(topLen),
    bottom_mil: r1(bottomLen),
    ...(S.copper.length > 2 ? { inner_mil: r1(innerLen) } : {}),
    vias: viaRows.length,
    turns: turnCount,
    tees: teeCount,
    tracks: trackRows,
    segments,
    viaList: viaRows,
    rawTotal: totals.total,
    costs: roundCosts(totals)
  };
}

/** 收集网络在当前布线空间中的全部走线和过孔（固定铜 + 工具铜）。 */
export function netRouteCopper(S, net) {
  const fixedTracks = (S.design.pcb.tracks || [])
    .filter((t) => t.net === net)
    .map((t) => ({ layer: Number(t.layer) || 1, width: Number(t.width) || 0, points: t.points.map(pt), kind: 'fixed' }));
  const fixedVias = (S.design.pcb.vias || [])
    .filter((v) => v.net === net)
    .map((v) => ({ at: pt(v.at), kind: 'fixed' }));
  const auto = S.auto.get(net) || { tracks: [], vias: [] };
  const autoTracks = auto.tracks.map((t) => ({ layer: t.layer, width: t.width, points: t.points.map(pt), kind: t.kind || 'route' }));
  const autoVias = auto.vias.map((v) => ({ at: pt(v.at), kind: v.kind || 'route' }));
  return { tracks: [...fixedTracks, ...autoTracks], vias: [...fixedVias, ...autoVias] };
}

/** 从实际走线铜图中提取起止点（或对应焊盘）之间的最短子路径，用于多端网络与两点草图的对等对比。 */
function extractActualSubpath(S, info, tracks, vias, startAt, endAt) {
  const TOL = 0.5;
  const nodes = new Map();
  const adj = new Map();
  const key = (L, p) => `${L}:${p[0].toFixed(3)},${p[1].toFixed(3)}`;
  const addNode = (k, L, p) => { if (!nodes.has(k)) { nodes.set(k, { k, L, p }); adj.set(k, []); } return k; };
  const addEdge = (a, b, w, meta) => {
    adj.get(a).push({ to: b, w, meta });
    adj.get(b).push({ to: a, w, meta });
  };

  const segs = [];
  tracks.forEach((t) => {
    for (let i = 1; i < t.points.length; i += 1) {
      const a = t.points[i - 1]; const b = t.points[i];
      if (G.dist(a, b) > 1e-6) segs.push({ a, b, layer: t.layer, width: t.width, kind: t.kind });
    }
  });
  for (const s of segs) {
    const cuts = [s.a, s.b];
    for (const o of segs) {
      if (o === s || o.layer !== s.layer) continue;
      for (const q of [o.a, o.b]) if (G.pointOnSegmentInterior(q, s.a, s.b, TOL)) cuts.push(q);
    }
    for (const v of vias) if (G.pointOnSegmentInterior(v.at, s.a, s.b, TOL)) cuts.push(v.at);
    const len = G.dist(s.a, s.b);
    const tOf = (q) => ((q[0] - s.a[0]) * (s.b[0] - s.a[0]) + (q[1] - s.a[1]) * (s.b[1] - s.a[1])) / (len * len);
    const sorted = cuts.map((q) => [tOf(q), q]).sort((x, y) => x[0] - y[0]);
    for (let i = 1; i < sorted.length; i += 1) {
      const p = sorted[i - 1][1]; const q = sorted[i][1];
      const d = G.dist(p, q);
      if (d <= 1e-6) continue;
      const k1 = addNode(key(s.layer, p), s.layer, p);
      const k2 = addNode(key(s.layer, q), s.layer, q);
      addEdge(k1, k2, d, { kind: 'seg', layer: s.layer, width: s.width, trackKind: s.kind, a: p, b: q });
    }
  }
  const nlist = [...nodes.values()];
  for (let i = 0; i < nlist.length; i += 1) {
    for (let j = i + 1; j < nlist.length; j += 1) {
      if (nlist[i].L === nlist[j].L && G.dist(nlist[i].p, nlist[j].p) <= TOL) addEdge(nlist[i].k, nlist[j].k, 0, { kind: 'join' });
    }
  }
  for (const v of vias) linkVia({ nodes, key, addNode, addEdge }, S.copper, v.at, TOL, 0.001, { kind: 'via', via: v }, { kind: 'join' });
  if (!nodes.size) return null;

  const netPads = S.ctx.pads.filter((p) => p.net === info.net);
  // 焊盘铜皮桥接：落在同一个同网络焊盘内的不同走线端点通过焊盘铜连通（焊盘到焊盘串珠）
  const allNodes = [...nodes.values()];
  for (const pd of netPads) {
    const inPad = allNodes.filter((n) => pd.layers.includes(n.L) && G.pointInRect(n.p, pd.rect, 0.01));
    for (let i = 0; i < inPad.length; i += 1) {
      for (let j = i + 1; j < inPad.length; j += 1) {
        addEdge(inPad[i].k, inPad[j].k, G.dist(inPad[i].p, inPad[j].p), { kind: 'join' });
      }
    }
  }
  const endpointNodes = (targetPt) => {
    let hitPad = null;
    let bestD = Infinity;
    for (const pd of netPads) {
      const d = G.pointRectDist(targetPt, pd.rect);
      if (d <= SKETCH_PAD_MATCH && d < bestD) { bestD = d; hitPad = pd; }
    }
    if (hitPad) {
      const inPad = [...nodes.values()].filter((n) => hitPad.layers.includes(n.L) && G.pointInRect(n.p, hitPad.rect, 0.5));
      if (inPad.length) return { pad: `${hitPad.ref}.${hitPad.num}`, keys: inPad.map((n) => n.k) };
    }
    const near = [...nodes.values()].sort((a, b) => G.dist(a.p, targetPt) - G.dist(b.p, targetPt));
    return { pad: hitPad ? `${hitPad.ref}.${hitPad.num}` : null, keys: near.length ? [near[0].k] : [] };
  };

  const src = endpointNodes(startAt);
  const dst = endpointNodes(endAt);
  if (!src.keys.length || !dst.keys.length) return null;
  const dstSet = new Set(dst.keys);

  const dist = new Map();
  const prev = new Map();
  const done = new Set();
  for (const k of src.keys) dist.set(k, 0);
  let found = null;
  for (;;) {
    let best = null;
    for (const [k, d] of dist) if (!done.has(k) && (best === null || d < dist.get(best))) best = k;
    if (best === null) break;
    done.add(best);
    if (dstSet.has(best)) { found = best; break; }
    for (const e of adj.get(best) || []) {
      const nd = dist.get(best) + e.w;
      if (!dist.has(e.to) || nd < dist.get(e.to) - 1e-9) {
        dist.set(e.to, nd);
        prev.set(e.to, { from: best, meta: e.meta });
      }
    }
  }
  if (!found) return null;

  const steps = [];
  let cur = found;
  while (prev.has(cur)) {
    const e = prev.get(cur);
    steps.push({ from: nodes.get(e.from), to: nodes.get(cur), meta: e.meta });
    cur = e.from;
  }
  steps.reverse();

  const subTracks = [];
  const subVias = [];
  let run = null;
  const flush = () => {
    if (run && run.points.length >= 2) {
      subTracks.push({ layer: run.layer, width: run.width, kind: run.kind, points: mergeCollinear(run.points) });
    }
    run = null;
  };
  for (const st of steps) {
    if (st.meta.kind === 'via') {
      flush();
      subVias.push(st.meta.via);
    } else if (st.meta.kind === 'seg') {
      const a = pt(st.from.p); const b = pt(st.to.p);
      if (run && run.layer === st.meta.layer && run.width === st.meta.width && run.kind === st.meta.trackKind
        && G.dist(run.points[run.points.length - 1], a) <= TOL) {
        run.points.push(b);
      } else {
        flush();
        run = { layer: st.meta.layer, width: st.meta.width, kind: st.meta.trackKind, points: [a, b] };
      }
    }
  }
  flush();
  const ev = evaluateTracks(S, info, subTracks, subVias);
  return { from: src.pad || ptText(startAt), to: dst.pad || ptText(endAt), ...ev };
}

/** 违规对象格式化（间距、板边、禁布区）。 */
function formatViolation(v) {
  const ob = v.obstacle || {};
  if (ob.kind === 'edge') return { kind: 'edge', obstacle: '板边', distance_mil: r1(v.distance), text: `离板边 ${r1(v.distance)} mil（违反板边间距）` };
  if (ob.kind === 'zone') return { kind: 'zone', obstacle: ob.id, distance_mil: r1(v.distance), text: `进入 ${ob.ref} 下方的禁走线区（晶振或非屏蔽电感，别的网络不许进，WL-SIG-006）` };
  if (ob.kind === 'keepout') return { kind: 'keepout', obstacle: ob.id || 'keepout', distance_mil: r1(v.distance), text: `进入禁布区 ${ob.id}${ob.reason ? `（${ob.reason}）` : ''}（距 ${r1(v.distance)} mil）` };
  return {
    kind: 'clearance',
    obstacle: ob.id || '障碍',
    net: ob.net || null,
    distance_mil: r1(v.distance),
    text: `与 ${ob.id}${ob.net ? `（${ob.net}）` : ''} 间距不足（${r1(v.distance)} mil）`
  };
}

/** 为草图拐点找局部可吸附的合法格点。若拐点直接落在板边/禁布区/他网障碍内，不做远距离跳移（确保能报出不合法）。 */
function waypointCandidates(S, info, wp, { isEndpoint, arms }) {
  const g = S.grid;
  const code = S.codeOf(info.net);
  const ground = S.isGround(info.net);
  const tab = S.width(info.w).live;
  const layers = wp.layer ? info.layers.filter((l) => l === wp.layer) : info.layers;
  const cands = [];
  const seen = new Set();
  const push = (t) => {
    const k = `${t.L}:${t.c}`;
    if (seen.has(k)) return;
    seen.add(k);
    cands.push(t);
  };

  // 起止点在同网络焊盘附近时，允许直接落到该焊盘的端点（支持收窄引出段）
  let matchedPad = null;
  if (isEndpoint) {
    let bestD = Infinity;
    for (const pd of S.ctx.pads) {
      if (pd.net !== info.net) continue;
      const d = G.pointRectDist(wp.at, pd.rect);
      if (d <= SKETCH_PAD_MATCH && d < bestD) { bestD = d; matchedPad = pd; }
    }
    if (matchedPad) {
      const padObs = S.fixedObs.find((o) => o.kind === 'pad' && o.ref === matchedPad.ref && o.num === matchedPad.num);
      if (padObs) {
        const terms = S.terminalsOf([padObs], { net: info.net, w: info.w, wn: info.wn, layers, role: 'source', neckAll: false, arms }, new Set());
        terms.sort((a, b) => G.dist(a.at, wp.at) - G.dist(b.at, wp.at));
        for (const t of terms) push({ ...t, cost: t.cost + G.dist(t.at, wp.at) * 0.5 });
      }
    }
  }

  // 检查拐点本身是否直接踩在板边、禁布区或他网障碍上
  const inBoard = wp.x >= 0 && wp.x <= g.W && wp.y >= 0 && wp.y <= g.H;
  const directLegalLayers = inBoard ? layers.filter((L) => S.check(info.net, L, wp.at, wp.at, info.w).length === 0) : [];
  const snapR = directLegalLayers.length > 0 ? SKETCH_SNAP_FREE : (matchedPad ? g.step : 0);

  if (snapR > 0) {
    const { i1, i2, j1, j2 } = g.range(wp.x - snapR, wp.y - snapR, wp.x + snapR, wp.y + snapR);
    const local = [];
    for (const L of (directLegalLayers.length ? directLegalLayers : layers)) {
      const off = g.off(L);
      for (let j = j1; j <= j2; j += 1) {
        for (let i = i1; i <= i2; i += 1) {
          const c = g.cell(i, j);
          if (!passable(tab[off + c], code, ground)) continue;
          const p = [i * g.step, j * g.step];
          const d = G.dist(p, wp.at);
          if (d <= snapR + 1e-6) local.push({ L, c, mask: 0xff, cost: d * 1.5, stub: null, at: p });
        }
      }
    }
    local.sort((a, b) => a.cost - b.cost || a.L - b.L || a.c - b.c);
    for (const t of local) push(t);
  }
  return { cands, matchedPad: matchedPad ? `${matchedPad.ref}.${matchedPad.num}` : null };
}

/**
 * 按草图拐点生成草图路线：相邻拐点间用走廊限定 A* 连接（允许局部微调），并逐段做真实几何合法性检查。
 * @param {import('./space.js').Space} S
 * @param {object} info netInfo
 * @param {Array<{x,y,at,layer}>} waypoints
 */
export function buildSketchRoute(S, info, waypoints) {
  const net = info.net;
  const savedAuto = S.auto.has(net) ? { tracks: [...S.auto.get(net).tracks], vias: [...S.auto.get(net).vias] } : null;
  if (savedAuto) S.uncommit(net);
  try {
    const g = S.grid;
    const arms = S.arms(S.netCopper(net));
    const wpMeta = waypoints.map((wp, idx) => waypointCandidates(S, info, wp, { isEndpoint: idx === 0 || idx === waypoints.length - 1, arms }));
    const allTracks = [];
    const allVias = [];
    const legRows = [];
    const violations = [];

    let curState = null; // { L, c, at, d }
    for (let k = 0; k < waypoints.length - 1; k += 1) {
      const aWp = waypoints[k];
      const bWp = waypoints[k + 1];
      const allowedLayers = (aWp.layer && bWp.layer && aWp.layer === bWp.layer) ? [aWp.layer] : info.layers;
      const srcs = curState
        ? [{ L: curState.L, c: curState.c, mask: curState.d >= 0 && curState.d < 8 ? ((1 << curState.d) | (1 << ((curState.d + 1) & 7)) | (1 << ((curState.d + 7) & 7))) : 0xff, cost: 0, stub: null, at: curState.at }]
        : wpMeta[k].cands;
      const dstCands = wpMeta[k + 1].cands;
      const targets = new Map();
      let box = null;
      for (const t of dstCands) {
        const key = `${t.L}:${t.c}`;
        if (!targets.has(key) || t.cost < targets.get(key).cost) {
          targets.set(key, { mask: t.mask, cost: t.cost, stub: t.stub, island: 0, L: t.L, c: t.c, at: t.at });
        }
        const [i, j] = g.ij(t.c);
        box = box ? { i1: Math.min(box.i1, i), i2: Math.max(box.i2, i), j1: Math.min(box.j1, j), j2: Math.max(box.j2, j) } : { i1: i, i2: i, j1: j, j2: j };
      }

      const legA = curState ? curState.at : aWp.at;
      const legB = bWp.at;
      const corridor = SKETCH_CORRIDOR + Math.max(0, G.dist(legA, aWp.at));
      const cellOk = (ni, nj) => G.pointSegDist([ni * g.step, nj * g.step], aWp.at, bWp.at) <= corridor;

      let res = null;
      if (srcs.length && targets.size && box) {
        const P = {
          net, code: S.codeOf(net), ground: S.isGround(net), w: info.w,
          layers: allowedLayers, allowVia: allowedLayers.length > 1,
          viaCost: info.viaCost, sensitive: info.sensitive, own: info.own, ownConn: info.ownConn,
          sources: srcs, targets, boxes: [box], mode: 'strict', diagMax: S.p.diagMax, cellOk, limit: 200000
        };
        res = search(S, P);
        // 若因上一段末方向掩码导致拐角衔接不上，放宽方向掩码重试一次
        if (!res.ok && curState && srcs[0].mask !== 0xff) {
          res = search(S, { ...P, sources: [{ ...srcs[0], mask: 0xff }] });
        }
        if (res.ok) {
          const pieces = buildPieces(S, P, res);
          // 对生成的该段做真实几何复核
          const legViol = [];
          for (const t of pieces.tracks) {
            for (let i = 1; i < t.points.length; i += 1) {
              for (const v of S.check(net, t.layer, t.points[i - 1], t.points[i], t.width)) {
                legViol.push({ leg: k + 1, layer: t.layer, from: pt(t.points[i - 1]), to: pt(t.points[i]), ...formatViolation(v) });
              }
            }
          }
          for (const v of pieces.vias) {
            for (const x of S.checkVia(net, v.at)) {
              legViol.push({ leg: k + 1, layer: 0, from: pt(v.at), to: pt(v.at), ...formatViolation(x) });
            }
          }
          allTracks.push(...pieces.tracks);
          allVias.push(...pieces.vias);
          violations.push(...legViol);
          const lastNode = res.nodes[res.nodes.length - 1];
          const lastAt = pt(g.xy(lastNode.c));
          curState = { L: lastNode.L, c: lastNode.c, at: lastAt, d: lastNode.d === NONE ? -1 : lastNode.d };
          legRows.push({ leg: k + 1, from: pt(aWp.at), to: pt(bWp.at), actualFrom: pt(pieces.start), actualTo: pt(pieces.end), legal: legViol.length === 0, length_mil: r1(pieces.length), vias: pieces.vias.length, violations: legViol });
          continue;
        }
      }

      // 该段无法在走廊内严格合法通过：保留直连用于代价估算，并用真实几何报告不合法的具体原因
      const L = aWp.layer || bWp.layer || allowedLayers[0] || 1;
      const fromP = pt(legA);
      const toP = pt(legB);
      const rawViol = S.check(net, L, fromP, toP, info.w).map((v) => ({ leg: k + 1, layer: L, from: fromP, to: toP, ...formatViolation(v) }));
      if (!rawViol.length) {
        // 可能是终点/通道太窄导致 A* 无法在不违规下拐入
        rawViol.push({ leg: k + 1, layer: L, from: fromP, to: toP, kind: 'blocked', obstacle: '走廊受阻', distance_mil: 0, text: `第 ${k + 1} 段 ${ptText(fromP)}→${ptText(toP)} 在局部走廊（±${SKETCH_CORRIDOR} mil）内找不到满足间距/板边/禁布约束的合法路径` });
      }
      violations.push(...rawViol);
      allTracks.push({ layer: L, width: info.w, points: [fromP, toP], kind: 'route' });
      const nextCand = dstCands[0] || null;
      curState = nextCand ? { L: nextCand.L, c: nextCand.c, at: pt(nextCand.at), d: -1 } : null;
      legRows.push({ leg: k + 1, from: pt(aWp.at), to: pt(bWp.at), actualFrom: fromP, actualTo: toP, legal: false, length_mil: r1(G.dist(fromP, toP)), vias: 0, violations: rawViol });
    }

    // 合并相邻且同层、同宽、同类型、首尾相接的折线，让转角计数与整段走线一致
    const mergedTracks = [];
    for (const t of allTracks) {
      const prev = mergedTracks[mergedTracks.length - 1];
      if (prev && prev.layer === t.layer && prev.width === t.width && prev.kind === t.kind
        && G.dist(prev.points[prev.points.length - 1], t.points[0]) < 1e-3) {
        prev.points = mergeCollinear([...prev.points, ...t.points.slice(1)]);
      } else {
        mergedTracks.push({ ...t, points: mergeCollinear(t.points) });
      }
    }

    const evalRes = evaluateTracks(S, info, mergedTracks, allVias);
    return {
      waypoints: waypoints.map((w) => ({ at: pt(w.at), layer: w.layer })),
      endpoints: { from: wpMeta[0].matchedPad || ptText(waypoints[0].at), to: wpMeta[wpMeta.length - 1].matchedPad || ptText(waypoints[waypoints.length - 1].at) },
      legal: violations.length === 0,
      violations,
      legs: legRows,
      ...evalRes
    };
  } finally {
    if (savedAuto) S.commit(net, savedAuto);
  }
}

/** 生成两个代价明细对象的逐项差值（sketch - baseline）。 */
function diffCosts(baseCosts, sketchCosts) {
  const keys = ['base', 'via', 'bottom', 'edge', 'edgeNear', 'edgeParallel', 'connector', 'connectorFix', 'connectorBody', 'viaBody', 'otherBlock', 'ownBlock', 'turn', 'diagonal', 'neck', 'tee', 'total'];
  const out = {};
  for (const k of keys) out[k] = r1((sketchCosts[k] || 0) - (baseCosts[k] || 0));
  return out;
}

/**
 * 解释一个网络的最终路由代价，以及可选的草图路线对比。
 * @param {import('./space.js').Space} S
 * @param {object} info netInfo
 * @param {{sketch?: Array<{x,y,at,layer}>|null}} [opts]
 */
export function explainNet(S, info, { sketch = null } = {}) {
  const { tracks, vias } = netRouteCopper(S, info.net);
  const actual = evaluateTracks(S, info, tracks, vias);
  const result = {
    net: info.net,
    width_mil: info.w,
    layers: info.layers,
    viaCost: info.viaCost,
    sensitive: info.sensitive,
    actual,
    actualSubpath: null,
    sketch: null,
    comparison: null
  };
  if (sketch && sketch.length >= 2) {
    const sk = buildSketchRoute(S, info, sketch);
    const sub = extractActualSubpath(S, info, tracks, vias, sketch[0].at, sketch[sketch.length - 1].at);
    const useSub = sub && sub.length_mil > 0 && Math.abs(sub.length_mil - actual.length_mil) > 1;
    result.sketch = sk;
    result.actualSubpath = useSub ? sub : null;
    const baseline = useSub ? sub : actual;
    result.comparison = {
      baselineScope: useSub ? 'subpath' : 'full',
      baselineLabel: useSub ? `实际路线（${sub.from} → ${sub.to} 子路径）` : '实际路线（全网）',
      length_diff_mil: r1(sk.length_mil - baseline.length_mil),
      vias_diff: sk.vias - baseline.vias,
      costs_diff: diffCosts(baseline.costs, sk.costs)
    };
  }
  return result;
}

/** 把 explainNet 的结果格式化为易读的中文报告。 */
export function formatExplain(exp) {
  const lines = [];
  const a = exp.actual;
  lines.push(`=== 路线代价解释：网络 ${exp.net}（线宽 ${exp.width_mil} mil，允许层 [${exp.layers.join(', ')}]，过孔代价 ${exp.viaCost}${exp.sensitive ? '，敏感网络' : ''}）===`);
  lines.push(`实际路线（全网）：总长 ${a.length_mil} mil（顶层 ${a.top_mil}${a.inner_mil !== undefined ? `、内层 ${a.inner_mil}` : ''}、底层 ${a.bottom_mil}），走线 ${a.tracks.length} 条（${a.segments.length} 段），换层过孔 ${a.vias} 个，转角 ${a.turns} 个，总代价 ${a.costs.total}`);
  lines.push('  每段明细：');
  a.segments.forEach((s, i) => {
    const pens = [];
    if (s.costs.bottom) pens.push(`底层 ${s.costs.bottom}`);
    if (s.costs.edge) pens.push(`板边 ${s.costs.edge}`);
    if (s.costs.connector) pens.push(`连接器 ${s.costs.connector}`);
    if (s.costs.otherBlock) pens.push(`别的块 ${s.costs.otherBlock}`);
    if (s.costs.ownBlock) pens.push(`本块 ${s.costs.ownBlock}`);
    if (s.costs.turn) pens.push(`转角 ${s.costs.turn}`);
    if (s.costs.diagonal) pens.push(`斜走 ${s.costs.diagonal}`);
    if (s.costs.neck) pens.push(`收窄 ${s.costs.neck}`);
    lines.push(`    #${i + 1} 层 ${s.layer}（${layerName(s.layer)}）${ptText(s.from)}→${ptText(s.to)} 长 ${s.length_mil} mil（${s.direction}，宽 ${s.width} mil）代价 ${s.costs.total}${pens.length ? `［${pens.join('，')}］` : ''}`);
  });
  if (a.viaList.length) {
    lines.push(`  过孔（${a.viaList.length} 个）：${a.viaList.map((v) => `${ptText(v.at)} 代价 ${v.via}${v.viaBody ? ` + 本体罚分 ${v.viaBody}` : ''}`).join('；')}`);
  }

  const fmtBreakdown = (label, r) => {
    const c = r.costs;
    lines.push(`  ${label}代价明细：`);
    lines.push(`    基础线长：${c.base}（总长 ${r.length_mil} mil，顶层 ${r.top_mil}${r.inner_mil !== undefined ? ` / 内层 ${r.inner_mil}` : ''} / 底层 ${r.bottom_mil}）`);
    lines.push(`    过孔代价：${c.via}（${r.vias} 个）`);
    lines.push(`    底层罚分：${c.bottom}`);
    lines.push(`    板边罚分：${c.edge}（近边 ${c.edgeNear} + 平行板边 ${c.edgeParallel}）`);
    lines.push(`    连接器罚分：${c.connector}（固定脚 ${c.connectorFix} + 本体下方 ${c.connectorBody}${c.viaBody ? ` + 本体打孔 ${c.viaBody}` : ''}）`);
    lines.push(`    别的块罚分：${c.otherBlock}（本块内 ${c.ownBlock}）`);
    lines.push(`    转角罚分：${c.turn}（${r.turns} 次）`);
    lines.push(`    斜走加价：${c.diagonal}`);
    if (c.neck) lines.push(`    收窄罚分：${c.neck}`);
    if (c.tee || r.tees) lines.push(`    T 形接头罚分：${c.tee}（${r.tees || 0} 处）`);
    lines.push(`    总代价：${c.total}`);
  };

  fmtBreakdown('实际路线（全网）', a);

  if (exp.sketch) {
    const sk = exp.sketch;
    const base = exp.actualSubpath || exp.actual;
    const baseTag = exp.actualSubpath ? `实际对应子路径（${exp.actualSubpath.from}→${exp.actualSubpath.to}）` : '实际路线';
    lines.push('');
    lines.push(`--- 草图路线（${sk.endpoints.from} → ${sk.endpoints.to}）---`);
    lines.push(`合法性：${sk.legal ? '合法（通过全部间距、板边和禁布区复核）' : `不合法（发现 ${sk.violations.length} 处违规）`}`);
    if (!sk.legal) {
      for (const v of sk.violations.slice(0, 12)) {
        lines.push(`  ✗ 第 ${v.leg} 段 层 ${v.layer || '过孔'} ${ptText(v.from)}→${ptText(v.to)}：${v.text}`);
      }
    }
    lines.push('  草图每段：');
    sk.segments.forEach((s, i) => {
      const pens = [];
      if (s.costs.bottom) pens.push(`底层 ${s.costs.bottom}`);
      if (s.costs.edge) pens.push(`板边 ${s.costs.edge}`);
      if (s.costs.connector) pens.push(`连接器 ${s.costs.connector}`);
      if (s.costs.otherBlock) pens.push(`别的块 ${s.costs.otherBlock}`);
      if (s.costs.turn) pens.push(`转角 ${s.costs.turn}`);
      if (s.costs.diagonal) pens.push(`斜走 ${s.costs.diagonal}`);
      lines.push(`    #${i + 1} 层 ${s.layer} ${ptText(s.from)}→${ptText(s.to)} 长 ${s.length_mil} mil（${s.direction}）代价 ${s.costs.total}${pens.length ? `［${pens.join('，')}］` : ''}`);
    });
    if (sk.viaList.length) {
      lines.push(`  草图过孔（${sk.viaList.length} 个）：${sk.viaList.map((v) => `${ptText(v.at)} 代价 ${v.total}`).join('；')}`);
    }

    lines.push('');
    lines.push(`--- 并排对比（${baseTag} vs 草图路线）---`);
    const rows = [
      ['长度 (mil)', base.length_mil, sk.length_mil, r1(sk.length_mil - base.length_mil)],
      ['过孔数', base.vias, sk.vias, sk.vias - base.vias],
      ['基础线长', base.costs.base, sk.costs.base, exp.comparison.costs_diff.base],
      ['过孔代价', base.costs.via, sk.costs.via, exp.comparison.costs_diff.via],
      ['底层罚分', base.costs.bottom, sk.costs.bottom, exp.comparison.costs_diff.bottom],
      ['板边罚分', base.costs.edge, sk.costs.edge, exp.comparison.costs_diff.edge],
      ['  近边 / 平行', `${base.costs.edgeNear}/${base.costs.edgeParallel}`, `${sk.costs.edgeNear}/${sk.costs.edgeParallel}`, '—'],
      ['连接器罚分', base.costs.connector, sk.costs.connector, exp.comparison.costs_diff.connector],
      ['  固定脚 / 本体', `${base.costs.connectorFix}/${base.costs.connectorBody}`, `${sk.costs.connectorFix}/${sk.costs.connectorBody}`, '—'],
      ['别的块罚分', base.costs.otherBlock, sk.costs.otherBlock, exp.comparison.costs_diff.otherBlock],
      ['本块罚分', base.costs.ownBlock, sk.costs.ownBlock, exp.comparison.costs_diff.ownBlock],
      ['转角罚分', base.costs.turn, sk.costs.turn, exp.comparison.costs_diff.turn],
      ['斜走加价', base.costs.diagonal, sk.costs.diagonal, exp.comparison.costs_diff.diagonal],
      ['T 形接头罚分', base.costs.tee || 0, sk.costs.tee || 0, exp.comparison.costs_diff.tee || 0],
      ['总代价', base.costs.total, sk.costs.total, exp.comparison.costs_diff.total]
    ];
    const fmtDiff = (d) => (typeof d === 'number' ? (d > 0 ? `+${d}` : String(d)) : d);
    lines.push(`  ${'项目'.padEnd(14)} | ${'实际'.padStart(10)} | ${'草图'.padStart(10)} | ${'差值(草图-实际)'.padStart(14)}`);
    lines.push(`  ${'-'.repeat(14)}-+-${'-'.repeat(10)}-+-${'-'.repeat(10)}-+-${'-'.repeat(14)}`);
    for (const [name, av, sv, dv] of rows) {
      lines.push(`  ${name.padEnd(14)} | ${String(av).padStart(10)} | ${String(sv).padStart(10)} | ${fmtDiff(dv).padStart(14)}`);
    }
  }
  return lines.join('\n');
}
