// 布完再优化（优化轮，思路来自通用布线器的 rip-up-and-reoptimize / 多拓扑重试）：
//   在全部网络布通之后、打 GND 扇出过孔和缝合过孔之前运行：
//   1. 按“过孔数从多到少 → 绕路比从大到小 → 网络名”确定排序；
//   2. 逐网拆掉工具走线（其余网络、模型走线、块模板走线不动），尝试多种拓扑：
//      - 以每个初始岛为起点各做一次贪心连接（岛数 > 6 时确定性取 6 个代表岛）；
//      - 先按曼哈顿距离求最小生成树（MST），再按树的边逐条布线；
//      - 串珠（03g）：按焊盘位置顺序（主轴排序、最近邻开放链）逐个焊盘到焊盘连接，减少走线中段 T 形接头；
//      每次连接同样经过拉直、去多余过孔、正交化（03d）、少弯拉直（03g）和真实几何逐段复核；
//   3. 取代价最低且严格降低整板总代价的结果，否则恢复原走线；
//   4. 最多循环 maxOptRounds（默认 3）轮，某一轮无改进立即停止。
import * as G from '../geom/index.js';
import { search } from './astar.js';
import { buildPieces } from './post.js';
import { evaluateTracks } from './explain.js';

const r1 = (v) => Math.round(v * 10) / 10;
const r3 = (v) => Math.round(v * 1000) / 1000;
const byName = (a, b) => a.localeCompare(b, 'en', { numeric: true });
const padLabel = (o) => `${o.ref}.${o.num}`;

/** 岛的第一个焊盘标签（确定性代表点）。 */
function islandRep(isl) {
  return isl.filter((o) => o.kind === 'pad').map(padLabel).sort(byName)[0] || '';
}

/** 岛内全部焊盘中心坐标。 */
function islandCenters(isl) {
  return isl.filter((o) => o.kind === 'pad').map((o) => {
    if (o.center) return o.center;
    const pts = o.shape.points;
    return [pts.reduce((a, q) => a + q[0], 0) / pts.length, pts.reduce((a, q) => a + q[1], 0) / pts.length];
  });
}

function islandCentroid(isl) {
  const cs = islandCenters(isl);
  if (!cs.length) return [0, 0];
  return [cs.reduce((a, p) => a + p[0], 0) / cs.length, cs.reduce((a, p) => a + p[1], 0) / cs.length];
}

/** 两个岛之间的最小曼哈顿距离（按焊盘中心计）。 */
function islandManhattan(a, b) {
  const ca = islandCenters(a);
  const cb = islandCenters(b);
  let best = Infinity;
  for (const p of ca) for (const q of cb) {
    const d = G.manhattan(p, q);
    if (d < best) best = d;
  }
  return Number.isFinite(best) ? best : 0;
}

/** 初始岛按曼哈顿距离求最小生成树（Prim 算法，平局按最小下标确定性打破）。 */
export function manhattanMST(islands) {
  const n = islands.length;
  if (n < 2) return { edges: [], totalDist: 0 };
  const inTree = new Uint8Array(n);
  inTree[0] = 1;
  const edges = [];
  let totalDist = 0;
  for (let step = 0; step < n - 1; step += 1) {
    let bestU = -1; let bestV = -1; let bestD = Infinity;
    for (let u = 0; u < n; u += 1) {
      if (!inTree[u]) continue;
      for (let v = 0; v < n; v += 1) {
        if (inTree[v]) continue;
        const d = islandManhattan(islands[u], islands[v]);
        const better = d < bestD - 1e-9
          || (Math.abs(d - bestD) <= 1e-9 && (u < bestU || (u === bestU && v < bestV)));
        if (better) { bestD = d; bestU = u; bestV = v; }
      }
    }
    if (bestV < 0) break;
    inTree[bestV] = 1;
    edges.push({ u: bestU, v: bestV, dist: bestD });
    totalDist += bestD;
  }
  edges.sort((a, b) => (Math.abs(a.dist - b.dist) > 1e-9 ? a.dist - b.dist : 0) || a.u - b.u || a.v - b.v);
  return { edges, totalDist };
}

/** 岛数 > 6 时，确定性挑出 6 个代表起点岛（首岛 + 四向极值岛 + 最接近质心的岛，不足则按序补齐）。 */
export function selectStartIslands(islands, maxStarts = 6) {
  const n = islands.length;
  if (n <= maxStarts) return islands.map((_, i) => i);
  const pts = islands.map(islandCentroid);
  const cx = pts.reduce((a, p) => a + p[0], 0) / n;
  const cy = pts.reduce((a, p) => a + p[1], 0) / n;
  const pickBy = (scoreFn) => {
    let best = 0; let bestV = scoreFn(0);
    for (let i = 1; i < n; i += 1) {
      const v = scoreFn(i);
      if (v < bestV - 1e-9) { bestV = v; best = i; }
    }
    return best;
  };
  const chosen = [];
  const add = (i) => { if (!chosen.includes(i) && chosen.length < maxStarts) chosen.push(i); };
  add(0);
  add(pickBy((i) => pts[i][0])); // 最左
  add(pickBy((i) => -pts[i][0])); // 最右
  add(pickBy((i) => pts[i][1])); // 最下
  add(pickBy((i) => -pts[i][1])); // 最上
  add(pickBy((i) => G.dist(pts[i], [cx, cy]))); // 最居中
  for (let i = 0; i < n && chosen.length < maxStarts; i += 1) add(i);
  return chosen;
}

/** 检查单网的候选工具铜是否通过真实几何复核（间距、板边、禁布、连通、无 90° 拐角）。 */
function verifyCandidate(S, islandsOf, net, pending) {
  for (const t of pending.tracks) {
    for (let i = 1; i < t.points.length; i += 1) {
      if (S.check(net, t.layer, t.points[i - 1], t.points[i], t.width).length) return false;
    }
  }
  for (const v of pending.vias) {
    if (S.checkVia(net, v.at).length) return false;
  }
  const copper = S.netCopper(net, S.copperObs(net, pending));
  if (islandsOf(copper).length > 1) return false;
  // 确认没有引入 90° 或更小的拐角（拐点落在同网络焊盘内豁免）
  const joints = new Map();
  const addTrack = (t, isAuto) => {
    for (let i = 1; i < t.points.length; i += 1) {
      const a = t.points[i - 1]; const b = t.points[i];
      if (G.dist(a, b) < 1e-9) continue;
      for (const [p, q] of [[a, b], [b, a]]) {
        const k = `${t.layer}|${p[0].toFixed(3)},${p[1].toFixed(3)}`;
        if (!joints.has(k)) joints.set(k, []);
        joints.get(k).push({ p, q, layer: t.layer, auto: isAuto });
      }
    }
  };
  for (const t of (S.design.pcb.tracks || [])) if (t.net === net) addTrack(t, false);
  for (const t of pending.tracks) addTrack(t, true);
  const netPads = S.ctx.pads.filter((p) => p.net === net);
  for (const arms of joints.values()) {
    if (arms.length !== 2 || !arms.some((a) => a.auto)) continue;
    const ang = G.cornerAngle(arms[0].q, arms[0].p, arms[1].q);
    if (ang === null || ang > 91) continue;
    if (netPads.some((p) => p.layers.includes(arms[0].layer) && G.pointInRect(arms[0].p, p.rect, 0.01))) continue;
    return false;
  }
  return true;
}

/** 连接指定的源岛组到目标岛组列表（复用 A* + 后处理正交化）。 */
function connectGroups(S, info, copper, sourceGroup, targetGroups, neckAll, mode = 'strict', limitOverride = null) {
  const net = info.net;
  const arms = S.arms(copper);
  const masks = S.planMasksFor ? S.planMasksFor(net, info.w) : {};
  const base = {
    net, w: info.w, wn: info.wn, layers: info.layers, arms, neckAll, teeCost: info.teeCost,
    hardAvoidTrack: masks.hardAvoidTrack || null,
    layerEntryCost: info.layerEntryCost || null
  };
  const sources = S.terminals(sourceGroup, { ...base, role: 'source' });
  const targets = new Map();
  const boxes = [];
  targetGroups.forEach((isl, k) => {
    let box = null;
    for (const t of S.terminals(isl, { ...base, role: 'target' })) {
      const key = `${t.L}:${t.c}`;
      if (!targets.has(key) || t.cost < targets.get(key).cost - 1e-9) {
        targets.set(key, { mask: t.mask, cost: t.cost, stub: t.stub, pad: t.pad, island: k });
      }
      const [i, j] = S.grid.ij(t.c);
      box = box ? { i1: Math.min(box.i1, i), i2: Math.max(box.i2, i), j1: Math.min(box.j1, j), j2: Math.max(box.j2, j) } : { i1: i, i2: i, j1: j, j2: j };
    }
    if (box) boxes.push(box);
  });
  if (!sources.length || !targets.size) return { ok: false, expanded: 0 };
  const P = {
    net, code: S.codeOf(net), ground: S.isGround(net), w: info.w, layers: info.layers, allowVia: info.layers.length > 1,
    viaCost: info.viaCost, sensitive: info.sensitive, own: info.own, ownConn: info.ownConn,
    prefLayer: info.prefLayer || 0, layerEntryCost: info.layerEntryCost || null,
    maxVias: info.maxVias !== undefined ? info.maxVias : null,
    corridorMask: masks.corridorMask || null,
    softAvoidMask: masks.softAvoidMask || null,
    hardAvoidTrack: masks.hardAvoidTrack || null,
    hardAvoidVia: masks.hardAvoidVia || null,
    ...(limitOverride ? { limit: limitOverride } : {}),
    sources, targets, boxes, mode, diagMax: S.p.diagMax
  };
  const res = search(S, P);
  if (!res.ok) return { ok: false, expanded: res.expanded };
  const sameNetByLayer = { 1: [], 2: [] };
  for (const o of copper) if (o.kind === 'track' && sameNetByLayer[o.layers[0]]) sameNetByLayer[o.layers[0]].push([o.shape.a, o.shape.b]);
  const pieces = buildPieces(S, P, res, { sameNetByLayer });
  return { ok: true, pieces, expanded: res.expanded };
}

/** 策略 1：以指定的代表焊盘所在岛为起点，贪心逐步连接最近岛。 */
function routeGreedyFrom(S, islandsOf, info, seedPad, mode = 'strict', limitOverride = null) {
  const pending = { tracks: [], vias: [] };
  const necks = [];
  const conns = [];
  const diagExceptions = [];
  let expanded = 0;
  const hasPad = (g, lab) => g.some((o) => o.kind === 'pad' && padLabel(o) === lab);

  for (let guard = 0; guard < 500; guard += 1) {
    const copper = S.netCopper(info.net, S.copperObs(info.net, pending));
    const groups = islandsOf(copper);
    if (groups.length < 2) return { ok: true, pending, necks, conns, diagExceptions, expanded };
    const idx = groups.findIndex((g) => hasPad(g, seedPad));
    const tree = idx >= 0 ? groups[idx] : groups[0];
    const rest = groups.filter((g) => g !== tree);
    let r = connectGroups(S, info, copper, tree, rest, false, mode, limitOverride);
    if (!r.ok && info.wn) {
      expanded += r.expanded || 0;
      r = connectGroups(S, info, copper, tree, rest, true, mode, limitOverride);
    }
    expanded += r.expanded || 0;
    if (!r.ok) return { ok: false, expanded };
    pending.tracks.push(...r.pieces.tracks);
    pending.vias.push(...r.pieces.vias);
    necks.push(...r.pieces.necks.map((n) => ({ net: info.net, ...n })));
    diagExceptions.push(...(r.pieces.diagExceptions || []));
    const man = G.manhattan(r.pieces.start, r.pieces.end);
    conns.push({ from: r.pieces.start, to: r.pieces.end, length: r.pieces.length, vias: r.pieces.vias.length, manhattan: r1(man), ratio: man > 1e-9 ? r3(r.pieces.length / man) : null });
  }
  return { ok: false, expanded };
}

/** 策略 2：先按曼哈顿距离求最小生成树，再按树的边逐条布线（每条边连接两端所在连通分量）。 */
function routeByMST(S, islandsOf, info, initIslands, limitOverride = null) {
  const pending = { tracks: [], vias: [] };
  const necks = [];
  const conns = [];
  const diagExceptions = [];
  let expanded = 0;
  const reps = initIslands.map(islandRep);
  const { edges } = manhattanMST(initIslands);
  const hasPad = (g, lab) => g.some((o) => o.kind === 'pad' && padLabel(o) === lab);

  for (const edge of edges) {
    const copper = S.netCopper(info.net, S.copperObs(info.net, pending));
    const groups = islandsOf(copper);
    if (groups.length < 2) break;
    const gU = groups.find((g) => hasPad(g, reps[edge.u]));
    const gV = groups.find((g) => hasPad(g, reps[edge.v]));
    if (!gU || !gV || gU === gV) continue;
    let r = connectGroups(S, info, copper, gU, [gV], false, 'strict', limitOverride);
    if (!r.ok && info.wn) {
      expanded += r.expanded || 0;
      r = connectGroups(S, info, copper, gU, [gV], true, 'strict', limitOverride);
    }
    expanded += r.expanded || 0;
    if (!r.ok) return { ok: false, expanded };
    pending.tracks.push(...r.pieces.tracks);
    pending.vias.push(...r.pieces.vias);
    necks.push(...r.pieces.necks.map((n) => ({ net: info.net, ...n })));
    diagExceptions.push(...(r.pieces.diagExceptions || []));
    const man = G.manhattan(r.pieces.start, r.pieces.end);
    conns.push({ from: r.pieces.start, to: r.pieces.end, length: r.pieces.length, vias: r.pieces.vias.length, manhattan: r1(man), ratio: man > 1e-9 ? r3(r.pieces.length / man) : null });
  }
  // 兜底：若还有未连上的岛，补完
  for (let guard = 0; guard < 100; guard += 1) {
    const copper = S.netCopper(info.net, S.copperObs(info.net, pending));
    const groups = islandsOf(copper);
    if (groups.length < 2) return { ok: true, pending, necks, conns, diagExceptions, expanded };
    let r = connectGroups(S, info, copper, groups[0], groups.slice(1), false);
    if (!r.ok && info.wn) {
      expanded += r.expanded || 0;
      r = connectGroups(S, info, copper, groups[0], groups.slice(1), true);
    }
    expanded += r.expanded || 0;
    if (!r.ok) return { ok: false, expanded };
    pending.tracks.push(...r.pieces.tracks);
    pending.vias.push(...r.pieces.vias);
    necks.push(...r.pieces.necks.map((n) => ({ net: info.net, ...n })));
    diagExceptions.push(...(r.pieces.diagExceptions || []));
    const man = G.manhattan(r.pieces.start, r.pieces.end);
    conns.push({ from: r.pieces.start, to: r.pieces.end, length: r.pieces.length, vias: r.pieces.vias.length, manhattan: r1(man), ratio: man > 1e-9 ? r3(r.pieces.length / man) : null });
  }
  return { ok: false, expanded };
}

/**
 * 生成“串珠”候选拓扑的岛访问顺序（确定性、去重）：
 *   1. 主轴顺序（按 X 跨度与 Y 跨度较大的一轴排序；近方形时两轴都试）；
 *   2. 最近邻开放链（从最远端出发，每步跳到尚未访问的最近岛，不从走线中段分叉）。
 */
export function daisyChainOrders(islands) {
  const n = islands.length;
  if (n < 3) return [];
  const pts = islands.map(islandCentroid);
  const reps = islands.map(islandRep);
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  const spanX = Math.max(...xs) - Math.min(...xs);
  const spanY = Math.max(...ys) - Math.min(...ys);
  const out = [];
  const seen = new Set();
  const add = (label, order) => {
    const fwd = order.join(',');
    const rev = [...order].reverse().join(',');
    if (seen.has(fwd) || seen.has(rev)) return;
    seen.add(fwd);
    out.push({ label, order });
  };

  const orderX = [...Array(n).keys()].sort((a, b) => (Math.abs(pts[a][0] - pts[b][0]) > 1e-6 ? pts[a][0] - pts[b][0] : pts[a][1] - pts[b][1]) || byName(reps[a], reps[b]));
  const orderY = [...Array(n).keys()].sort((a, b) => (Math.abs(pts[a][1] - pts[b][1]) > 1e-6 ? pts[a][1] - pts[b][1] : pts[a][0] - pts[b][0]) || byName(reps[a], reps[b]));
  const mainOrder = spanX >= spanY ? orderX : orderY;
  add(spanX >= spanY ? 'daisy:x' : 'daisy:y', mainOrder);

  // 最近邻开放链：从主轴首尾两个极端岛出发，每步跳到尚未访问的最近岛（最多 3 条去重后的串珠顺序）
  const nnFrom = (start) => {
    const used = new Uint8Array(n);
    const seq = [start];
    used[start] = 1;
    for (let step = 1; step < n; step += 1) {
      const cur = seq[seq.length - 1];
      let best = -1; let bestD = Infinity;
      for (let v = 0; v < n; v += 1) {
        if (used[v]) continue;
        const d = islandManhattan(islands[cur], islands[v]);
        if (d < bestD - 1e-9 || (Math.abs(d - bestD) <= 1e-9 && v < best)) { bestD = d; best = v; }
      }
      if (best < 0) break;
      used[best] = 1;
      seq.push(best);
    }
    return seq;
  };
  const seeds = [...new Set([mainOrder[0], mainOrder[n - 1]])];
  for (const s of seeds) add(`daisy:nn:${reps[s]}`, nnFrom(s));
  return out;
}

/** 策略 3（03g）：串珠拓扑，按给定的岛顺序逐个焊盘到焊盘相连，不从前面走线的中段分叉。 */
export function routeByDaisyChain(S, islandsOf, info, initIslands, order) {
  const pending = { tracks: [], vias: [] };
  const necks = [];
  const conns = [];
  const diagExceptions = [];
  let expanded = 0;
  const reps = initIslands.map(islandRep);
  const hasPad = (g, lab) => g.some((o) => o.kind === 'pad' && padLabel(o) === lab);

  for (let k = 0; k + 1 < order.length; k += 1) {
    const copper = S.netCopper(info.net, S.copperObs(info.net, pending));
    const groups = islandsOf(copper);
    if (groups.length < 2) break;
    const uIdx = order[k]; const vIdx = order[k + 1];
    const gU = groups.find((g) => hasPad(g, reps[uIdx]));
    const gV = groups.find((g) => hasPad(g, reps[vIdx]));
    if (!gU || !gV || gU === gV) continue;

    // 优先严格从初始岛 u 的焊盘/固定铜连到初始岛 v（真正焊盘到焊盘串珠，避免从前段走线中段分叉）；
    // 仅当 gU/gV 含前段工具铜时才做兜底回退，避免对完全相同的岛重复跑失败搜索
    const strictDistinct = gU.length !== initIslands[uIdx].length || gV.length !== initIslands[vIdx].length;
    let r = connectGroups(S, info, copper, initIslands[uIdx], [initIslands[vIdx]], false);
    if (!r.ok && info.wn) {
      expanded += r.expanded || 0;
      r = connectGroups(S, info, copper, initIslands[uIdx], [initIslands[vIdx]], true);
    }
    if (!r.ok && strictDistinct) {
      expanded += r.expanded || 0;
      r = connectGroups(S, info, copper, gU, [gV], false);
      if (!r.ok && info.wn) {
        expanded += r.expanded || 0;
        r = connectGroups(S, info, copper, gU, [gV], true);
      }
    }
    expanded += r.expanded || 0;
    if (!r.ok) return { ok: false, expanded };
    pending.tracks.push(...r.pieces.tracks);
    pending.vias.push(...r.pieces.vias);
    necks.push(...r.pieces.necks.map((n) => ({ net: info.net, ...n })));
    diagExceptions.push(...(r.pieces.diagExceptions || []));
    const man = G.manhattan(r.pieces.start, r.pieces.end);
    conns.push({ from: r.pieces.start, to: r.pieces.end, length: r.pieces.length, vias: r.pieces.vias.length, manhattan: r1(man), ratio: man > 1e-9 ? r3(r.pieces.length / man) : null });
  }
  for (let guard = 0; guard < 100; guard += 1) {
    const copper = S.netCopper(info.net, S.copperObs(info.net, pending));
    const groups = islandsOf(copper);
    if (groups.length < 2) return { ok: true, pending, necks, conns, diagExceptions, expanded };
    let r = connectGroups(S, info, copper, groups[0], groups.slice(1), false);
    if (!r.ok && info.wn) {
      expanded += r.expanded || 0;
      r = connectGroups(S, info, copper, groups[0], groups.slice(1), true);
    }
    expanded += r.expanded || 0;
    if (!r.ok) return { ok: false, expanded };
    pending.tracks.push(...r.pieces.tracks);
    pending.vias.push(...r.pieces.vias);
    necks.push(...r.pieces.necks.map((n) => ({ net: info.net, ...n })));
    diagExceptions.push(...(r.pieces.diagExceptions || []));
    const man = G.manhattan(r.pieces.start, r.pieces.end);
    conns.push({ from: r.pieces.start, to: r.pieces.end, length: r.pieces.length, vias: r.pieces.vias.length, manhattan: r1(man), ratio: man > 1e-9 ? r3(r.pieces.length / man) : null });
  }
  return { ok: false, expanded };
}

/** 计算单个网络的工具走线代价与指标。 */
function autoNetMetrics(S, info) {
  const cu = S.auto.get(info.net) || { tracks: [], vias: [] };
  const ev = evaluateTracks(S, info, cu.tracks, cu.vias, { countAutoTeesOnly: true });
  return { cost: ev.rawTotal, vias: cu.vias.length, length: ev.length_mil };
}

/** 计算网络当前绕路比（工具走线总长 ÷ 初始岛曼哈顿 MST 长度；双端网即走线长度 ÷ 曼哈顿距离）。 */
function netDetourRatio(S, islandsOf, net, mstLenMap) {
  const cu = S.auto.get(net) || { tracks: [], vias: [] };
  const len = cu.tracks.reduce((a, t) => a + G.polylineLength(t.points), 0);
  const base = mstLenMap.get(net) || 0;
  return base > 1e-6 ? len / base : 1;
}

/** 统计一组走线里超过 detourRatio（WL-RTE-004，端点曼哈顿距离 ≥ 150 mil）的条数。 */
function detourCountOf(tracks, ratioLim = 1.3) {
  let n = 0;
  for (const t of tracks || []) {
    const pts = t.points || [];
    if (pts.length < 2) continue;
    const man = G.manhattan(pts[0], pts[pts.length - 1]);
    if (man < 150 - 1e-9) continue;
    if (G.polylineLength(pts) / man > ratioLim + 1e-9) n += 1;
  }
  return n;
}

/** 为当前已拆线的单个网络尝试多起点贪心 + 曼哈顿 MST + 串珠拓扑，返回合法候选中代价最低者。 */
function routeBestSingle(S, islandsOf, inf, initIslands, { fastLocal = false } = {}) {
  let expanded = 0;
  const maxStarts = fastLocal ? (initIslands.length > 6 ? 2 : 3) : 6;
  const limitOverride = fastLocal ? 300_000 : null;
  const startIndices = selectStartIslands(initIslands, maxStarts);
  const candidates = [];
  const ratioLim = S.p.detourRatio || 1.3;
  const pushCand = (topology, r) => {
    const ev = evaluateTracks(S, inf, r.pending.tracks, r.pending.vias, { countAutoTeesOnly: true });
    candidates.push({
      topology,
      r,
      cost: ev.rawTotal,
      detours: detourCountOf(r.pending.tracks, ratioLim),
      vias: r.pending.vias.length,
      length: ev.length_mil
    });
  };

  for (const si of startIndices) {
    const rep = islandRep(initIslands[si]);
    const r = routeGreedyFrom(S, islandsOf, inf, rep, 'strict', limitOverride);
    expanded += r.expanded || 0;
    if (r.ok && verifyCandidate(S, islandsOf, inf.net, r.pending)) pushCand(`start:${rep}`, r);
  }

  if (initIslands.length >= 3) {
    const rMst = routeByMST(S, islandsOf, inf, initIslands, limitOverride);
    expanded += rMst.expanded || 0;
    if (rMst.ok && verifyCandidate(S, islandsOf, inf.net, rMst.pending)) pushCand('mst', rMst);

    if (!fastLocal || initIslands.length <= 6) {
      for (const { label, order } of daisyChainOrders(initIslands)) {
        const rDaisy = routeByDaisyChain(S, islandsOf, inf, initIslands, order);
        expanded += rDaisy.expanded || 0;
        if (rDaisy.ok && verifyCandidate(S, islandsOf, inf.net, rDaisy.pending)) pushCand(label, rDaisy);
      }
    }
  }

  // 同过孔数下，避免只为省少量代价就选出违反 WL-RTE-004（> 1.3×）的 U 形单线拓扑
  const rankCost = (c) => c.cost + c.detours * 150;
  let best = null;
  for (const c of candidates) {
    const rc = rankCost(c);
    const rb = best ? rankCost(best) : Infinity;
    const better = !best
      || rc < rb - 1e-6
      || (Math.abs(rc - rb) <= 1e-6 && (c.vias < best.vias
        || (c.vias === best.vias && (c.cost < best.cost - 1e-6
          || (Math.abs(c.cost - best.cost) <= 1e-6 && (c.length < best.length - 1e-6
            || (Math.abs(c.length - best.length) <= 1e-6 && c.topology < best.topology)))))));
    if (better) best = c;
  }
  return { best, expanded };
}

/**
 * 找出挡住该网络同层走通的已布工具网络（按名确定排序）：
 * 1. 先把当前底层（层 2）跳线段投影到顶层（层 1），直接查清跳线跨过了哪些已布工具网络（零搜索开销，直指真正交叉）；
 * 2. 若底层跳线正上方没有工具网络（例如绕行后跨过固定焊盘），再退回仅顶层 soft 搜索探测挡路网络。
 */
function findLayer1Blockers(S, islandsOf, inf, curAuto, initIslands, routedSet, { limitOverride = null } = {}) {
  const hit = new Set();
  for (const t of (curAuto.tracks || [])) {
    if (t.layer !== 2) continue;
    for (let i = 1; i < t.points.length; i += 1) {
      for (const v of S.check(inf.net, 1, t.points[i - 1], t.points[i], inf.w)) {
        if (v.obstacle.auto && v.obstacle.net && v.obstacle.net !== inf.net && routedSet.has(v.obstacle.net)) {
          hit.add(v.obstacle.net);
        }
      }
    }
  }
  if (hit.size) return { blockers: [...hit].sort(byName), expanded: 0 };

  const l1Info = { ...inf, layers: [1] };
  const r = routeGreedyFrom(S, islandsOf, l1Info, islandRep(initIslands[0]), 'soft', limitOverride);
  if (!r.ok) return { blockers: [], expanded: r.expanded || 0 };
  for (const t of r.pending.tracks) {
    for (let i = 1; i < t.points.length; i += 1) {
      for (const v of S.check(inf.net, t.layer, t.points[i - 1], t.points[i], t.width)) {
        if (v.obstacle.auto && v.obstacle.net && v.obstacle.net !== inf.net && routedSet.has(v.obstacle.net)) {
          hit.add(v.obstacle.net);
        }
      }
    }
  }
  return { blockers: [...hit].sort(byName), expanded: r.expanded || 0 };
}

/**
 * 布完后的优化轮：最多 maxRounds 轮（默认 3），无改进即停。
 * @param {import('./space.js').Space} S
 * @param {object} ctx { ordered, info, results, islandsOf, maxRounds }
 */
export function optimizeRoutes(S, { ordered, info, results, islandsOf, maxRounds = 3, fastLocal = false }) {
  // 带连接顺序（chains）或经过点（waypoints）的网络保持既定连接顺序/路径，不交给多拓扑替换，防止破坏链拓扑或偏离经过点
  const routedNets = ordered.filter((n) => {
    const r = results.get(n);
    const inf = info.get(n);
    return r && r.status === 'routed' && !(inf && (inf.hasChains || inf.hasWaypoints));
  });
  if (!routedNets.length || maxRounds <= 0) {
    return { rounds: [], totalImprovements: 0, viasSaved: 0, costSaved: 0, expanded: 0 };
  }
  const routedSet = new Set(routedNets);

  // 预计算每个可优化网络的固定初始岛（不含工具铜）的曼哈顿 MST 总长，用于确定性排序
  const mstLenMap = new Map();
  const initIslandCount = new Map();
  for (const net of routedNets) {
    const fixedCopper = S.fixedObs.filter((o) => o.net === net && ['pad', 'track', 'via'].includes(o.kind));
    const isls = islandsOf(fixedCopper);
    initIslandCount.set(net, isls.length);
    mstLenMap.set(net, manhattanMST(isls).totalDist);
  }

  const netCost = new Map();
  let boardCost = 0;
  for (const net of routedNets) {
    const m = autoNetMetrics(S, info.get(net));
    netCost.set(net, m);
    boardCost += m.cost;
  }

  const rounds = [];
  let totalImprovements = 0;
  let viasSaved = 0;
  let costSaved = 0;
  let expanded = 0;
  let boardVersion = 0;
  const lastTriedVersion = new Map();

  for (let round = 1; round <= maxRounds; round += 1) {
    // 按：过孔数多优先 → 绕路比大优先 → 网络名确定排序
    const queue = routedNets
      .map((net) => ({
        net,
        vias: netCost.get(net).vias,
        ratio: netDetourRatio(S, islandsOf, net, mstLenMap)
      }))
      .sort((a, b) => (b.vias - a.vias)
        || (Math.abs(b.ratio - a.ratio) > 1e-9 ? b.ratio - a.ratio : 0)
        || byName(a.net, b.net));

    const roundBefore = boardCost;
    const improvements = [];

    for (const item of queue) {
      const net = item.net;
      // 自上次尝试本网以来整板没有任何走线变化，重新尝试结果必定完全相同
      if (lastTriedVersion.get(net) === boardVersion) continue;
      const inf = info.get(net);
      const oldMeta = netCost.get(net);
      const oldResult = results.get(net);
      const savedAuto = S.uncommit(net);
      if (!savedAuto) continue;

      const initIslands = islandsOf(S.netCopper(net));
      if (initIslands.length < 2) {
        S.commit(net, savedAuto);
        lastTriedVersion.set(net, boardVersion);
        continue;
      }

      const single = routeBestSingle(S, islandsOf, inf, initIslands, { fastLocal });
      expanded += single.expanded;
      const best = single.best;

      const candBoardCost = best ? (boardCost - oldMeta.cost + best.cost) : boardCost;
      if (best && candBoardCost < boardCost - 1e-6) {
        S.commit(net, best.r.pending);
        results.set(net, {
          status: 'routed',
          conns: best.r.conns,
          necks: best.r.necks,
          diagExceptions: best.r.diagExceptions || []
        });
        const beforeBoard = boardCost;
        boardCost = candBoardCost;
        netCost.set(net, { cost: best.cost, vias: best.vias, length: best.length });
        const delta = best.cost - oldMeta.cost;
        totalImprovements += 1;
        viasSaved += oldMeta.vias - best.vias;
        costSaved += oldMeta.cost - best.cost;
        boardVersion += 1;
        lastTriedVersion.set(net, boardVersion);
        improvements.push({
          net,
          topology: best.topology,
          costBefore: r1(oldMeta.cost),
          costAfter: r1(best.cost),
          costDelta: r1(delta),
          boardCostBefore: r1(beforeBoard),
          boardCostAfter: r1(boardCost),
          viasBefore: oldMeta.vias,
          viasAfter: best.vias,
          lengthBefore: r1(oldMeta.length),
          lengthAfter: r1(best.length)
        });
      } else {
        // 没有让整板总代价下降：恢复原来的工具走线
        S.commit(net, savedAuto);
        results.set(net, oldResult);
        lastTriedVersion.set(net, boardVersion);
      }

      // 耦合让路优化：若该网仍有换层过孔，检查是否是被 1～2 条先布网络挡住了顶层通道；
      // 拆掉它与挡路网络、让本网先在顶层走通再重布挡路网络，只有整板总代价严格下降时才采纳。
      const curMeta = netCost.get(net);
      if (curMeta.vias > 0 && inf.layers.includes(1) && inf.layers.length > 1 && (!fastLocal || initIslands.length <= 4)) {
        const curAuto = S.uncommit(net);
        const curIsl = islandsOf(S.netCopper(net));
        const fb = findLayer1Blockers(S, islandsOf, inf, curAuto, curIsl, routedSet, { limitOverride: fastLocal ? 150_000 : null });
        expanded += fb.expanded;
        const blockers = fb.blockers;
        if (blockers.length >= 1 && blockers.length <= 2) {
          const group = [net, ...blockers];
          const savedMap = new Map([[net, { auto: curAuto, res: results.get(net), meta: curMeta }]]);
          let canUncommitAll = true;
          for (const b of blockers) {
            const bAuto = S.uncommit(b);
            if (!bAuto) { canUncommitAll = false; break; }
            savedMap.set(b, { auto: bAuto, res: results.get(b), meta: netCost.get(b) });
          }
          let swapped = false;
          const committedInTry = [];
          if (canUncommitAll) {
            // 先让 net 在顶层走通，再依次按多拓扑重布每个挡路网络
            const l1Try = routeBestSingle(S, islandsOf, { ...inf, layers: [1] }, curIsl, { fastLocal });
            expanded += l1Try.expanded;
            if (l1Try.best) {
              const newMap = new Map();
              S.commit(net, l1Try.best.r.pending);
              committedInTry.push(net);
              // 用原 inf 的口径重新评估（layers=[1] 与原 inf 在顶层无过孔时口径一致）
              const netEv = evaluateTracks(S, inf, l1Try.best.r.pending.tracks, l1Try.best.r.pending.vias, { countAutoTeesOnly: true });
              newMap.set(net, { best: l1Try.best, cost: netEv.rawTotal, vias: l1Try.best.vias, length: netEv.length_mil });
              let allOk = true;
              for (const b of blockers) {
                const bInf = info.get(b);
                const bIsl = islandsOf(S.netCopper(b));
                const bTry = bIsl.length >= 2 ? routeBestSingle(S, islandsOf, bInf, bIsl, { fastLocal }) : { best: null, expanded: 0 };
                expanded += bTry.expanded;
                if (!bTry.best) { allOk = false; break; }
                S.commit(b, bTry.best.r.pending);
                committedInTry.push(b);
                newMap.set(b, { best: bTry.best, cost: bTry.best.cost, vias: bTry.best.vias, length: bTry.best.length });
              }
              if (allOk) {
                let oldSum = 0; let newSum = 0;
                let oldVias = 0; let newVias = 0;
                let oldLen = 0; let newLen = 0;
                let viaBonus = 0;
                for (const n of group) {
                  oldSum += savedMap.get(n).meta.cost;
                  oldVias += savedMap.get(n).meta.vias;
                  oldLen += savedMap.get(n).meta.length;
                  newSum += newMap.get(n).cost;
                  newVias += newMap.get(n).vias;
                  newLen += newMap.get(n).length;
                  // 敏感网络在单网搜索时 viaCost 按 sensitiveWeight 打折，但跨网让路省下的物理过孔应按整板标准过孔价值计（前提是该敏感网自身未明显变长）
                  const nInf = info.get(n);
                  if (nInf && nInf.sensitive && savedMap.get(n).meta.vias > newMap.get(n).vias && newMap.get(n).length <= savedMap.get(n).meta.length + 150) {
                    const fullVia = nInf.mA >= 500 ? S.p.cost.viaHighCurrent : S.p.cost.via;
                    viaBonus += (savedMap.get(n).meta.vias - newMap.get(n).vias) * Math.max(0, fullVia - nInf.viaCost);
                  }
                }
                const candBoard = boardCost - oldSum + newSum;
                if (newSum < oldSum + viaBonus - 1e-6) {
                  swapped = true;
                  const beforeBoard = boardCost;
                  boardCost = candBoard;
                  boardVersion += 1;
                  for (const n of group) {
                    const nm = newMap.get(n);
                    results.set(n, {
                      status: 'routed',
                      conns: nm.best.r.conns,
                      necks: nm.best.r.necks,
                      diagExceptions: nm.best.r.diagExceptions || []
                    });
                    netCost.set(n, { cost: nm.cost, vias: nm.vias, length: nm.length });
                    lastTriedVersion.set(n, boardVersion);
                  }
                  totalImprovements += 1;
                  viasSaved += oldVias - newVias;
                  costSaved += oldSum - newSum;
                  improvements.push({
                    net,
                    swappedWith: blockers,
                    topology: `swap:${blockers.join('+')}`,
                    costBefore: r1(oldSum),
                    costAfter: r1(newSum),
                    costDelta: r1(newSum - oldSum),
                    boardCostBefore: r1(beforeBoard),
                    boardCostAfter: r1(boardCost),
                    viasBefore: oldVias,
                    viasAfter: newVias,
                    lengthBefore: r1(oldLen),
                    lengthAfter: r1(newLen)
                  });
                }
              }
            }
          }
          if (!swapped) {
            for (const n of committedInTry) S.uncommit(n);
            for (const [n, sv] of savedMap) {
              S.commit(n, sv.auto);
              results.set(n, sv.res);
              netCost.set(n, sv.meta);
            }
            lastTriedVersion.set(net, boardVersion);
          }
        } else {
          S.commit(net, curAuto);
        }
      }
    }

    rounds.push({
      round,
      beforeCost: r1(roundBefore),
      afterCost: r1(boardCost),
      improvedCount: improvements.length,
      improvements
    });
    if (!improvements.length) break;
  }

  return {
    rounds,
    totalImprovements,
    viasSaved,
    costSaved: r1(costSaved),
    expanded
  };
}
