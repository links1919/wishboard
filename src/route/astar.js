// A* 寻路（Hart、Nilsson、Raphael 1968；网格上的 Lee 1961 思路）：
//   - 状态 =（层，格子，进入这一格时的方向）。方向 8 个，另有 NONE（起点、过孔落点）；
//   - 一步最多转 45°：从方向 d 只能走 d-1、d、d+1，所以路径天然是 45° 倒角（WL-RTE-010），不会出现 90° 直角；
//   - 换层 = 在同一格打过孔，代价高（params.cost.via；连接器本体下方另加重罚，避免违反 WL-MECH-004），落到另一层后方向重新任选；
//   - 多起点、多终点：起点是整棵已连好的树，终点是剩下所有岛，先到哪个岛就连哪个（自然形成 T 形连接）；
//   - 启发函数：到最近目标岛外接框的八方向距离，代价系数 ≥ 1，所以可采纳；
//   - 三种模式：strict（只走能走的格子）、soft（允许穿过工具已布的走线，加重罚——拆线重布用）、
//     diag（还允许穿过固定障碍，只有板边和禁布区不能穿——失败诊断用；穿过工具走线按 softCross 计，穿过固定障碍按 diagCross 计）。
import { FREE, MULTI, HARD, HARD_GND } from './grid.js';
import { DX, DY } from './space.js';

export const NONE = 8;
const SQ2 = Math.SQRT2;

class Heap {
  constructor() { this.k = new Float64Array(4096); this.v = new Int32Array(4096); this.n = 0; }
  push(key, val) {
    if (this.n === this.k.length) {
      const k = new Float64Array(this.n * 2); k.set(this.k); this.k = k;
      const v = new Int32Array(this.n * 2); v.set(this.v); this.v = v;
    }
    let i = this.n++;
    const K = this.k; const V = this.v;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (K[p] <= key) break;
      K[i] = K[p]; V[i] = V[p]; i = p;
    }
    K[i] = key; V[i] = val;
  }
  topKey() { return this.k[0]; }
  pop() {
    const K = this.k; const V = this.v;
    const top = V[0];
    const n = --this.n;
    if (n > 0) {
      const key = K[n]; const val = V[n];
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= n) break;
        if (c + 1 < n && K[c + 1] < K[c]) c += 1;
        if (K[c] >= key) break;
        K[i] = K[c]; V[i] = V[c]; i = c;
      }
      K[i] = key; V[i] = val;
    }
    return top;
  }
}

/** 判断格点 c 是否落在“不接当前网络的连接器本体”下方。 */
function hitsOtherConnectorBody(S, ownConn, c) {
  const bz = S.bodyZone[c];
  if (!bz) return false;
  if (S.bodyMask && S.bodyMask[c]) return (S.bodyMask[c] & ~(ownConn.mask || 0)) !== 0;
  return !ownConn[bz];
}

/**
 * 单格各项规则罚分明细（未乘步长、未乘 sensitive 系数）。搜索和 --explain 共用，保证口径完全一致。
 *   WL-RTE-005 底层加罚；WL-RTE-003 离板边 < 40 mil、平行于板边且 < 80 mil 加罚；
 *   WL-MECH-004 连接器固定脚 40 mil 内、连接器本体下方（只罚不接这个连接器的网络）加罚；穿过别的块外框加罚。
 */
export function cellPenalties(S, P) {
  const G = S.grid; const nx = G.nx; const step = G.step; const W = G.W; const H = G.H;
  const C = S.p.cost;
  const half = P.w / 2;
  const edgeNear = S.p.edgeNear; const edgePar = S.p.edgeParallel;
  const zone = S.p.connectorZone + half;
  const sens = P.sensitive ? 1 / C.sensitiveWeight : 1;
  const own = P.own || new Uint8Array(1);
  const ownConn = P.ownConn || (P.net && S.ownConnectors ? S.ownConnectors(P.net) : new Uint8Array(1));
  const fixDist = S.fixDist; const blockZone = S.blockZone;
  return (c, L, d) => {
    const x = (c % nx) * step; const y = ((c - (c % nx)) / nx) * step;
    const bottom = L === 2 ? C.bottom * sens : 0;
    const edgeN = Math.min(x, y, W - x, H - y) - half < edgeNear ? C.edgeNear * sens : 0;
    let edgeP = 0;
    if (d === 0 || d === 4) { if (Math.min(y, H - y) - half < edgePar) edgeP = C.edgeParallel * sens; } else if (d === 2 || d === 6) { if (Math.min(x, W - x) - half < edgePar) edgeP = C.edgeParallel * sens; }
    const connFix = fixDist[c] < zone ? C.connectorFix * sens : 0;
    const connBody = hitsOtherConnectorBody(S, ownConn, c) ? C.connectorBody * sens : 0;
    const b = blockZone[c];
    const otherBlk = b && !own[b] ? C.otherBlock * sens : 0;
    const ownBlk = b && own[b] ? C.ownBlock * sens : 0;
    return { bottom, edgeNear: edgeN, edgeParallel: edgeP, connectorFix: connFix, connectorBody: connBody, otherBlock: otherBlk, ownBlock: ownBlk };
  };
}

/** 连接器本体下方打孔的附加罚分（搜索与 --explain 共用）。 */
export function viaBodyPenalty(S, P, c) {
  return S.bodyZone[c] ? S.p.cost.connectorBody * 50 : 0;
}

/**
 * 代价系数（每 mil 走线）：1 + 规则罚分。搜索和后处理（拉直、正交化比较代价）共用。
 *   WL-RTE-005 底层加罚；WL-RTE-003 离板边 < 40 mil、平行于板边且 < 80 mil 加罚；
 *   WL-MECH-004 连接器固定脚 40 mil 内、连接器本体下方（只罚不接这个连接器的网络）加罚；穿过别的块外框加罚；敏感网络（WL-SIG-001）罚分打折。
 */
export function costFactor(S, P) {
  const G = S.grid; const nx = G.nx; const step = G.step; const W = G.W; const H = G.H;
  const C = S.p.cost;
  const half = P.w / 2;
  const edgeNear = S.p.edgeNear; const edgePar = S.p.edgeParallel;
  const zone = S.p.connectorZone + half;
  const sens = P.sensitive ? 1 / C.sensitiveWeight : 1;
  const own = P.own || new Uint8Array(1);
  const ownConn = P.ownConn || (P.net && S.ownConnectors ? S.ownConnectors(P.net) : new Uint8Array(1));
  const fixDist = S.fixDist; const blockZone = S.blockZone;
  return (c, L, d) => {
    const x = (c % nx) * step; const y = ((c - (c % nx)) / nx) * step;
    let pen = L === 2 ? C.bottom : 0;
    if (Math.min(x, y, W - x, H - y) - half < edgeNear) pen += C.edgeNear;
    if (d === 0 || d === 4) { if (Math.min(y, H - y) - half < edgePar) pen += C.edgeParallel; } else if (d === 2 || d === 6) { if (Math.min(x, W - x) - half < edgePar) pen += C.edgeParallel; }
    if (fixDist[c] < zone) pen += C.connectorFix;
    if (hitsOtherConnectorBody(S, ownConn, c)) pen += C.connectorBody;
    const b = blockZone[c];
    if (b) pen += own[b] ? C.ownBlock : C.otherBlock;
    return 1 + pen * sens;
  };
}

/** 搜索用的大数组：每个网格只分配一次，用代数（gen）区分每次搜索，免得反复清零。 */
function arrays(S) {
  const n = 2 * S.grid.N * 9;
  const n2 = 2 * S.grid.N;
  if (!S._arr || S._arr.n !== n) {
    S._arr = {
      n,
      g: new Float64Array(n),
      par: new Int32Array(n),
      stamp: new Uint32Array(n),
      closed: new Uint32Array(n),
      tStamp: new Uint32Array(n2),
      tIdx: new Int32Array(n2),
      gen: 0,
      heap: new Heap()
    };
  }
  S._arr.gen += 1;
  S._arr.heap.n = 0;
  return S._arr;
}

/**
 * @param {import('./space.js').Space} S
 * @param {object} P 问题：
 *   net、code、ground、w（线宽）、layers（允许的层）、allowVia、viaCost、sensitive、own（Uint8Array：本网络所在的块）
 *   sources: [{L, c, mask, cost, stub}]，targets: Map<"L:c", {mask, cost, stub, island}>，boxes: 目标岛外接框（格子坐标）
 *   mode: 'strict' | 'soft' | 'diag'，limit：最多展开状态数
 * @returns {{ok, cost, nodes: Array<{L, c, d}>, source, target, expanded, aborted}}
 */
export function search(S, P) {
  const G = S.grid; const N = G.N; const nx = G.nx; const ny = G.ny; const step = G.step;
  const W = G.W; const H = G.H;
  const A = arrays(S);
  const { g: gs, par, stamp, closed, tStamp, tIdx, heap } = A;
  const gen = A.gen;
  const wEntry = S.width(P.w);
  const live = wEntry.live;
  const fixed = wEntry.fixed;
  const vLive = S.via.live; const vFixed = S.via.fixed;
  const code = P.code; const ground = !!P.ground;
  const mode = P.mode || 'strict';
  const strictMode = mode === 'strict';
  const softMode = mode === 'soft';
  const C = S.p.cost;
  const layer1Ok = P.layers.includes(1);
  const layer2Ok = P.layers.includes(2);
  const limit = P.limit || S.p.maxExpansions;
  const pass = (v) => v === FREE || v === code || (ground && v === HARD_GND);
  const hardFor = (v) => v === HARD || (v === HARD_GND && !ground);
  const cellOk = P.cellOk || null;
  const avoidTrack = P.avoid && P.avoid.track ? P.avoid.track : null;
  const avoidVia = P.avoid && P.avoid.via ? P.avoid.via : null;

  // 把代价参数展开到局部变量，避免内层循环重复查对象、做字符串拼接和取模
  const half = P.w / 2;
  const edgeNear = S.p.edgeNear; const edgePar = S.p.edgeParallel;
  const zone = S.p.connectorZone + half;
  const sens = P.sensitive ? 1 / C.sensitiveWeight : 1;
  const own = P.own || new Uint8Array(1);
  const ownConn = P.ownConn || (P.net && S.ownConnectors ? S.ownConnectors(P.net) : new Uint8Array(1));
  const ownConnNotMask = ~(ownConn.mask || 0);
  const fixDist = S.fixDist; const blockZone = S.blockZone;
  const bodyZone = S.bodyZone; const bodyMask = S.bodyMask;
  const penBottom = C.bottom; const penEdgeNear = C.edgeNear; const penEdgePar = C.edgeParallel;
  const penConnFix = C.connectorFix; const penConnBody = C.connectorBody;
  const penOwnBlk = C.ownBlock; const penOtherBlk = C.otherBlock;
  const turnCost = C.turn; const diagStep = step * SQ2 * C.diagonal;
  const viaBodyCost = C.connectorBody * 50;

  // 目标表按整数 lc = (L - 1) * N + c 建索引，热循环中 O(1) 查数组、零字符串分配
  const tList = [];
  for (const [k, t] of P.targets) {
    const colon = k.indexOf(':');
    const tL = Number(k.slice(0, colon));
    const tc = Number(k.slice(colon + 1));
    const tlc = (tL - 1) * N + tc;
    tStamp[tlc] = gen;
    tIdx[tlc] = tList.length;
    tList.push(t);
  }

  const boxes = P.boxes;
  // 斜走一格的代价是 √2 × cost.diagonal 格长；超过 2 时斜走不如两步直走，按 2 算，启发函数仍然不高估
  const d2m1 = Math.min(SQ2 * C.diagonal, 2) - 1;
  const bLen = boxes.length;
  const b0 = bLen ? boxes[0] : null;
  const b0i1 = b0 ? b0.i1 : 0; const b0i2 = b0 ? b0.i2 : 0;
  const b0j1 = b0 ? b0.j1 : 0; const b0j2 = b0 ? b0.j2 : 0;
  const hIJ = bLen === 1
    ? (i, j) => {
      const dx = i < b0i1 ? b0i1 - i : i > b0i2 ? i - b0i2 : 0;
      const dy = j < b0j1 ? b0j1 - j : j > b0j2 ? j - b0j2 : 0;
      return ((dx > dy ? dx : dy) + d2m1 * (dx < dy ? dx : dy)) * step;
    }
    : (i, j) => {
      let best = Infinity;
      for (let bi = 0; bi < bLen; bi += 1) {
        const b = boxes[bi];
        const dx = i < b.i1 ? b.i1 - i : i > b.i2 ? i - b.i2 : 0;
        const dy = j < b.j1 ? b.j1 - j : j > b.j2 ? j - b.j2 : 0;
        const o = ((dx > dy ? dx : dy) + d2m1 * (dx < dy ? dx : dy)) * step;
        if (o < best) best = o;
      }
      return best;
    };

  const sources = P.sources;
  for (let k = 0; k < sources.length; k += 1) {
    const s = sources[k];
    const st = (((s.L - 1) * N) + s.c) * 9 + NONE;
    if (stamp[st] === gen && gs[st] <= s.cost) continue;
    stamp[st] = gen; gs[st] = s.cost; par[st] = -1 - k;
    const si = s.c % nx;
    heap.push(s.cost + hIJ(si, (s.c - si) / nx), st);
  }

  let goalG = Infinity; let goalS = -1; let goalT = null;
  let expanded = 0; let aborted = false;

  while (heap.n) {
    if (heap.k[0] >= goalG - 1e-9) break;
    const s = heap.pop();
    if (closed[s] === gen) continue;
    closed[s] = gen;
    if (++expanded > limit) { aborted = true; if (S.counters) S.counters.limitHits += 1; break; }
    const gcur = gs[s];
    const d = s % 9;
    const lc = (s - d) / 9;
    const L = lc >= N ? 2 : 1;
    const c = L === 2 ? lc - N : lc;
    if (tStamp[lc] === gen) {
      const t = tList[tIdx[lc]];
      if (d === NONE || ((t.mask >> d) & 1)) {
        const total = gcur + t.cost;
        if (total < goalG - 1e-9) { goalG = total; goalS = s; goalT = t; }
      }
    }
    let allowed = d === NONE ? 0xff : ((1 << d) | (1 << ((d + 1) & 7)) | (1 << ((d + 7) & 7)));
    const ps = par[s];
    if (ps < 0) { const m = sources[-1 - ps].mask; if (m !== undefined) allowed &= m; }
    const i = c % nx; const j = (c - i) / nx;
    const off = L === 2 ? N : 0;
    const penL = L === 2 ? penBottom : 0;
    for (let nd = 0; nd < 8; nd += 1) {
      if (!((allowed >> nd) & 1)) continue;
      const ni = i + DX[nd]; const nj = j + DY[nd];
      if (ni < 0 || nj < 0 || ni >= nx || nj >= ny) continue;
      if (cellOk && !cellOk(ni, nj)) continue;
      const nc = nj * nx + ni;
      const k = off + nc;
      let extra = 0;
      const v = live[k];
      if (v !== FREE && v !== code && !(ground && v === HARD_GND)) {
        if (strictMode) continue;
        if (softMode) { if (!pass(fixed[k]) || (avoidTrack && avoidTrack.has(k))) continue; extra = C.softCross; }
        else if (pass(fixed[k])) extra = C.softCross;
        else { if (hardFor(fixed[k])) continue; extra = C.diagCross; }
      }
      const ns = k * 9 + nd;
      if (closed[ns] === gen) continue;
      const x = ni * step; const y = nj * step;
      const dxE = x < W - x ? x : W - x;
      const dyE = y < H - y ? y : H - y;
      let pen = penL;
      if ((dxE < dyE ? dxE : dyE) - half < edgeNear) pen += penEdgeNear;
      if (nd === 0 || nd === 4) { if (dyE - half < edgePar) pen += penEdgePar; }
      else if (nd === 2 || nd === 6) { if (dxE - half < edgePar) pen += penEdgePar; }
      if (fixDist[nc] < zone) pen += penConnFix;
      const bz = bodyZone[nc];
      if (bz && (bodyMask[nc] ? (bodyMask[nc] & ownConnNotMask) !== 0 : !ownConn[bz])) pen += penConnBody;
      const bk = blockZone[nc];
      if (bk) pen += own[bk] ? penOwnBlk : penOtherBlk;
      const ng = gcur + (nd & 1 ? diagStep : step) * (1 + pen * sens) + (d !== NONE && nd !== d ? turnCost : 0) + extra * step;
      if (stamp[ns] === gen && gs[ns] <= ng + 1e-9) continue;
      stamp[ns] = gen; gs[ns] = ng; par[ns] = s;
      heap.push(ng + hIJ(ni, nj) * 1.000001, ns);
    }
    // 换层：起点可以直接打孔；过孔落点不能马上再打一个；连接器本体下方打孔加重罚（WL-MECH-004）
    if (P.allowVia && !(d === NONE && ps >= 0)) {
      const L2 = 3 - L;
      if (L2 === 1 ? !layer1Ok : !layer2Ok) continue;
      const k2 = (L2 === 2 ? N : 0) + c;
      let extra = 0;
      const v2 = live[k2]; const vv = vLive[c];
      if ((v2 !== FREE && v2 !== code && !(ground && v2 === HARD_GND)) || (vv !== FREE && vv !== code && !(ground && vv === HARD_GND))) {
        if (strictMode) continue;
        if (!pass(vFixed[c])) continue;
        if (softMode) { if (!pass(fixed[k2]) || (avoidTrack && avoidTrack.has(k2)) || (avoidVia && avoidVia.has(c))) continue; extra = C.softCross; }
        else if (pass(fixed[k2]) && pass(vFixed[c])) extra = C.softCross;
        else { if (hardFor(fixed[k2])) continue; extra = C.diagCross; }
      }
      const ns = k2 * 9 + NONE;
      if (closed[ns] === gen) continue;
      const ng = gcur + P.viaCost + (bodyZone[c] ? viaBodyCost : 0) + extra * step;
      if (stamp[ns] === gen && gs[ns] <= ng + 1e-9) continue;
      stamp[ns] = gen; gs[ns] = ng; par[ns] = s;
      heap.push(ng + hIJ(i, j) * 1.000001, ns);
    }
  }

  if (goalS < 0) return { ok: false, expanded, aborted };
  const nodes = [];
  let cur = goalS;
  let src = null;
  for (let guard = 0; guard < 1e7; guard += 1) {
    const d = cur % 9; const lc = (cur - d) / 9; const L = lc >= N ? 2 : 1;
    nodes.push({ L, c: lc - (L - 1) * N, d });
    const p = par[cur];
    if (p < 0) { src = sources[-1 - p]; break; }
    cur = p;
  }
  nodes.reverse();
  return { ok: true, cost: goalG, nodes, source: src, target: goalT, expanded, aborted };
}

export { MULTI };
