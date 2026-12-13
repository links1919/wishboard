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
  const G = S.grid; const nx = G.nx; const N = G.N; const step = G.step; const W = G.W; const H = G.H;
  const C = S.p.cost;
  const half = P.w / 2;
  const edgeNear = S.p.edgeNear; const edgePar = S.p.edgeParallel;
  const zone = S.p.connectorZone + half;
  const sens = P.sensitive ? 1 / C.sensitiveWeight : 1;
  const own = P.own || new Uint8Array(1);
  const ownConn = P.ownConn || (P.net && S.ownConnectors ? S.ownConnectors(P.net) : new Uint8Array(1));
  const fixDist = S.fixDist; const blockZone = S.blockZone;
  const prefLayer = P.prefLayer === 1 || P.prefLayer === 2 ? P.prefLayer : 0;
  const dir1 = S.layerConfig ? S.layerConfig(1).direction : 'any';
  const dir2 = S.layerConfig ? S.layerConfig(2).direction : 'any';
  const corridorMask = P.corridorMask || null;
  const softAvoidMask = P.softAvoidMask || null;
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
    const wrongLayer = prefLayer && L !== prefLayer ? C.wrongLayer : 0;
    const layDir = L === 1 ? dir1 : dir2;
    let wrongDir = 0;
    if (layDir === 'h' && (d === 2 || d === 6)) wrongDir = C.wrongDir;
    else if (layDir === 'v' && (d === 0 || d === 4)) wrongDir = C.wrongDir;
    const corridorOut = corridorMask && !corridorMask[c] ? C.corridorOut : 0;
    const avoidSoft = softAvoidMask && softAvoidMask[(L - 1) * N + c] ? C.avoidSoft : 0;
    return {
      bottom, edgeNear: edgeN, edgeParallel: edgeP, connectorFix: connFix, connectorBody: connBody,
      otherBlock: otherBlk, ownBlock: ownBlk,
      wrongLayer, wrongDir, corridorOut, avoidSoft
    };
  };
}

/** 连接器本体下方打孔的附加罚分（搜索与 --explain 共用）。 */
export function viaBodyPenalty(S, P, c) {
  return S.bodyZone[c] ? S.p.cost.connectorBody * 50 : 0;
}

/**
 * 代价系数（每 mil 走线）：1 + 规则罚分 + 规划软约束罚分。搜索和后处理（拉直、正交化比较代价）共用。
 */
export function costFactor(S, P) {
  const G = S.grid; const nx = G.nx; const N = G.N; const step = G.step; const W = G.W; const H = G.H;
  const C = S.p.cost;
  const half = P.w / 2;
  const edgeNear = S.p.edgeNear; const edgePar = S.p.edgeParallel;
  const zone = S.p.connectorZone + half;
  const sens = P.sensitive ? 1 / C.sensitiveWeight : 1;
  const own = P.own || new Uint8Array(1);
  const ownConn = P.ownConn || (P.net && S.ownConnectors ? S.ownConnectors(P.net) : new Uint8Array(1));
  const fixDist = S.fixDist; const blockZone = S.blockZone;
  const prefLayer = P.prefLayer === 1 || P.prefLayer === 2 ? P.prefLayer : 0;
  const dir1 = S.layerConfig ? S.layerConfig(1).direction : 'any';
  const dir2 = S.layerConfig ? S.layerConfig(2).direction : 'any';
  const corridorMask = P.corridorMask || null;
  const softAvoidMask = P.softAvoidMask || null;
  return (c, L, d) => {
    const x = (c % nx) * step; const y = ((c - (c % nx)) / nx) * step;
    let pen = L === 2 ? C.bottom : 0;
    if (Math.min(x, y, W - x, H - y) - half < edgeNear) pen += C.edgeNear;
    if (d === 0 || d === 4) { if (Math.min(y, H - y) - half < edgePar) pen += C.edgeParallel; } else if (d === 2 || d === 6) { if (Math.min(x, W - x) - half < edgePar) pen += C.edgeParallel; }
    if (fixDist[c] < zone) pen += C.connectorFix;
    if (hitsOtherConnectorBody(S, ownConn, c)) pen += C.connectorBody;
    const b = blockZone[c];
    if (b) pen += own[b] ? C.ownBlock : C.otherBlock;
    let planPen = 0;
    if (prefLayer && L !== prefLayer) planPen += C.wrongLayer;
    const layDir = L === 1 ? dir1 : dir2;
    if (layDir === 'h' && (d === 2 || d === 6)) planPen += C.wrongDir;
    else if (layDir === 'v' && (d === 0 || d === 4)) planPen += C.wrongDir;
    if (corridorMask && !corridorMask[c]) planPen += C.corridorOut;
    if (softAvoidMask && softAvoidMask[(L - 1) * N + c]) planPen += C.avoidSoft;
    return 1 + pen * sens + planPen;
  };
}

/** 搜索用的大数组：每个网格只分配一次，用代数（gen）区分每次搜索，免得反复清零。 */
function arrays(S, needRun = false, needVias = false) {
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
      runLen: null,
      viaCnt: null,
      gen: 0,
      heap: new Heap()
    };
  }
  if (needRun && !S._arr.runLen) S._arr.runLen = new Float32Array(n);
  if (needVias && !S._arr.viaCnt) S._arr.viaCnt = new Uint8Array(n);
  S._arr.gen += 1;
  S._arr.heap.n = 0;
  return S._arr;
}

/**
 * @param {import('./space.js').Space} S
 * @param {object} P 问题：
 *   net、code、ground、w（线宽）、layers（允许的层）、allowVia、viaCost、sensitive、own（Uint8Array：本网络所在的块）
 *   sources: [{L, c, mask, cost, stub}]，targets: Map<"L:c", {mask, cost, stub, island}>，boxes: 目标岛外接框（格子坐标）
 *   mode: 'strict' | 'negotiate' | 'soft' | 'diag'，limit：最多展开状态数
 * @returns {{ok, cost, nodes: Array<{L, c, d}>, source, target, expanded, aborted}}
 */
export function search(S, P) {
  const G = S.grid; const N = G.N; const nx = G.nx; const ny = G.ny; const step = G.step;
  const W = G.W; const H = G.H;
  const lay1Cfg = S.layerConfig ? S.layerConfig(1) : { role: 'signal', direction: 'any', maxRunMil: null };
  const lay2Cfg = S.layerConfig ? S.layerConfig(2) : { role: 'gnd-priority', direction: 'any', maxRunMil: null };
  const maxRun1 = Number(lay1Cfg.maxRunMil) > 0 ? Number(lay1Cfg.maxRunMil) : 0;
  const maxRun2 = Number(lay2Cfg.maxRunMil) > 0 ? Number(lay2Cfg.maxRunMil) : 0;
  const trackRun = !P.ground && (maxRun1 > 0 || maxRun2 > 0);
  const hasMaxVias = !P.ground && P.maxVias !== null && P.maxVias !== undefined;
  const A = arrays(S, trackRun, hasMaxVias);
  const { g: gs, par, stamp, closed, tStamp, tIdx, runLen, viaCnt, heap } = A;
  const gen = A.gen;
  const wEntry = S.width(P.w);
  const live = wEntry.live;
  const fixed = wEntry.fixed;
  const vLive = S.via.live; const vFixed = S.via.fixed;
  const code = P.code; const ground = !!P.ground;
  const mode = P.mode || 'strict';
  const strictMode = mode === 'strict';
  const negMode = mode === 'negotiate';
  const softMode = mode === 'soft';
  const diagMode = mode === 'diag';
  const C = S.p.cost;
  const layer1Ok = P.layers.includes(1);
  const layer2Ok = P.layers.includes(2);
  const limit = P.limit || (negMode && S.p.negLimit ? S.p.negLimit : S.p.maxExpansions);
  const hWeight = negMode ? (Number(P.hWeight || S.p.negHWeight) || 1.25) : 1.000001;
  const pass = (v) => v === FREE || v === code || (ground && v === HARD_GND);
  const hardFor = (v) => v === HARD || (v === HARD_GND && !ground);
  const cellOk = P.cellOk || null;
  const avoidTrack = P.avoid && P.avoid.track ? P.avoid.track : null;
  const avoidVia = P.avoid && P.avoid.via ? P.avoid.via : null;
  const hardAvoidTrack = !diagMode && P.hardAvoidTrack ? P.hardAvoidTrack : null;
  const hardAvoidVia = !diagMode && P.hardAvoidVia ? P.hardAvoidVia : null;
  const corridorMask = P.corridorMask || null;
  const softAvoidMask = P.softAvoidMask || null;
  const respectLive = negMode && !!P.respectLive;

  // PathFinder 协商场（仅 negotiate 模式使用）
  const neg = negMode ? S.neg : null;
  const presentTrack = neg ? S.ensurePresentWidth(P.w) : null;
  const presentVia = neg ? neg.presentVia : null;
  const histTrack = neg ? neg.histTrack : null;
  const histVia = neg ? neg.histVia : null;
  const pFac = neg ? neg.pFac : 0;
  // 按网络自身过孔代价等比例缩放拥挤步长，确保高电流电源网（viaHighCurrent）在持续冲突时也能正常协商换层/让位
  const congScale = negMode ? Math.max(1, (Number(P.viaCost) || 350) / 300) : 1;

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
  const viaDensity = (!ground && C.viaDensity > 0 && S.viaDensity) ? S.viaDensity : null;
  const penViaDensity = viaDensity ? C.viaDensity : 0;
  const prefLayer = P.prefLayer === 1 || P.prefLayer === 2 ? P.prefLayer : 0;
  const penWrongLayer = prefLayer ? C.wrongLayer : 0;
  const dir1 = lay1Cfg.direction || 'any';
  const dir2 = lay2Cfg.direction || 'any';
  const penWrongDir = C.wrongDir || 0;
  const penCorridorOut = corridorMask ? (C.corridorOut || 0) : 0;
  const penAvoidSoft = softAvoidMask ? (C.avoidSoft || 0) : 0;
  const penMaxRunOver = C.maxRunOver || 20;
  const maxViasLimit = hasMaxVias ? Number(P.maxVias) : Infinity;
  const usedViasInit = hasMaxVias ? (Number(P.usedVias) || 0) : 0;
  const penMaxViasOver = C.maxViasOver || 2500;
  const layerEntry1 = P.layerEntryCost ? (P.layerEntryCost[1] || 0) : 0;
  const layerEntry2 = P.layerEntryCost ? (P.layerEntryCost[2] || 0) : 0;
  const penBottom = C.bottom; const penEdgeNear = C.edgeNear; const penEdgePar = C.edgeParallel;
  const penConnFix = C.connectorFix; const penConnBody = C.connectorBody;
  const penOwnBlk = C.ownBlock; const penOtherBlk = C.otherBlock;
  const turnCost = C.turn; const diagStep = step * SQ2 * C.diagonal;
  const viaBodyCost = C.connectorBody * 50;

  // 目标表按整数 lc = (L - 1) * N + c 建索引，热循环中 O(1) 查数组、零字符串分配；
  // 同时记录哪些层存在目标端点，用于层感知可采纳启发（目标全在另一层时至少还要付 1 个 viaCost）
  const tList = [];
  let hasTargetL1 = false;
  let hasTargetL2 = false;
  for (const [k, t] of P.targets) {
    const colon = k.indexOf(':');
    const tL = Number(k.slice(0, colon));
    const tc = Number(k.slice(colon + 1));
    if (tL === 1) hasTargetL1 = true;
    else if (tL === 2) hasTargetL2 = true;
    const tlc = (tL - 1) * N + tc;
    tStamp[tlc] = gen;
    tIdx[tlc] = tList.length;
    tList.push(t);
  }
  const hLayer1 = hasTargetL1 ? 0 : (P.allowVia ? P.viaCost : 0);
  const hLayer2 = hasTargetL2 ? 0 : (P.allowVia ? P.viaCost : 0);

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
    if (trackRun) runLen[st] = 0;
    if (hasMaxVias) viaCnt[st] = usedViasInit;
    const si = s.c % nx;
    const hL = s.L === 1 ? hLayer1 : hLayer2;
    heap.push(s.cost + (hIJ(si, (s.c - si) / nx) + hL) * hWeight, st);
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
    const wrongLayL = (prefLayer && L !== prefLayer) ? penWrongLayer : 0;
    const layDir = L === 1 ? dir1 : dir2;
    const maxRunL = L === 1 ? maxRun1 : maxRun2;
    const curRun = trackRun ? runLen[s] : 0;
    const curVias = hasMaxVias ? viaCnt[s] : 0;
    for (let nd = 0; nd < 8; nd += 1) {
      if (!((allowed >> nd) & 1)) continue;
      const ni = i + DX[nd]; const nj = j + DY[nd];
      if (ni < 0 || nj < 0 || ni >= nx || nj >= ny) continue;
      if (cellOk && !cellOk(ni, nj)) continue;
      const nc = nj * nx + ni;
      const k = off + nc;
      if (hardAvoidTrack && hardAvoidTrack[k]) continue;
      if (!diagMode && avoidTrack && avoidTrack.has(k)) continue;
      let extra = 0;
      if (negMode) {
        if (!pass(fixed[k])) continue;
        if (respectLive && !pass(live[k])) continue;
      } else {
        const v = live[k];
        if (v !== FREE && v !== code && !(ground && v === HARD_GND)) {
          if (strictMode) continue;
          if (softMode) { if (!pass(fixed[k])) continue; extra = C.softCross; }
          else if (pass(fixed[k])) extra = C.softCross;
          else { if (hardFor(fixed[k])) continue; extra = C.diagCross; }
        }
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

      let planPen = wrongLayL;
      if (layDir === 'h' && (nd === 2 || nd === 6)) planPen += penWrongDir;
      else if (layDir === 'v' && (nd === 0 || nd === 4)) planPen += penWrongDir;
      if (corridorMask && !corridorMask[nc]) planPen += penCorridorOut;
      if (softAvoidMask && softAvoidMask[k]) planPen += penAvoidSoft;
      const rawStep = nd & 1 ? step * SQ2 : step;
      const nRun = trackRun ? curRun + rawStep : 0;
      if (maxRunL > 0 && nRun > maxRunL) planPen += penMaxRunOver;

      const stepBase = (nd & 1 ? diagStep : step) * (1 + pen * sens + planPen);
      let stepCost;
      if (negMode) {
        const occ = presentTrack ? presentTrack[k] : 0;
        const hist = histTrack ? histTrack[k] : 0;
        stepCost = (stepBase + hist * step * congScale) * (1 + pFac * occ * congScale);
      } else {
        stepCost = stepBase + extra * step;
      }
      const ng = gcur + stepCost + (d !== NONE && nd !== d ? turnCost : 0);
      if (stamp[ns] === gen && gs[ns] <= ng + 1e-9) continue;
      stamp[ns] = gen; gs[ns] = ng; par[ns] = s;
      if (trackRun) runLen[ns] = nRun;
      if (hasMaxVias) viaCnt[ns] = curVias;
      heap.push(ng + (hIJ(ni, nj) + (L === 1 ? hLayer1 : hLayer2)) * hWeight, ns);
    }
    // 换层：起点可以直接打孔；过孔落点不能马上再打一个；连接器本体下方打孔加重罚（WL-MECH-004）
    if (P.allowVia && !(d === NONE && ps >= 0)) {
      const L2 = 3 - L;
      if (L2 === 1 ? !layer1Ok : !layer2Ok) continue;
      const k2 = (L2 === 2 ? N : 0) + c;
      if ((hardAvoidVia && hardAvoidVia[c]) || (hardAvoidTrack && hardAvoidTrack[k2])) continue;
      if (!diagMode && ((avoidTrack && avoidTrack.has(k2)) || (avoidVia && avoidVia.has(c)))) continue;
      let extra = 0;
      if (negMode) {
        if (!pass(vFixed[c]) || !pass(fixed[k2])) continue;
        if (respectLive && (!pass(vLive[c]) || !pass(live[k2]))) continue;
      } else {
        const v2 = live[k2]; const vv = vLive[c];
        if ((v2 !== FREE && v2 !== code && !(ground && v2 === HARD_GND)) || (vv !== FREE && vv !== code && !(ground && vv === HARD_GND))) {
          if (strictMode) continue;
          if (!pass(vFixed[c])) continue;
          if (softMode) { if (!pass(fixed[k2])) continue; extra = C.softCross; }
          else if (pass(fixed[k2]) && pass(vFixed[c])) extra = C.softCross;
          else { if (hardFor(fixed[k2])) continue; extra = C.diagCross; }
        }
      }
      const ns = k2 * 9 + NONE;
      if (closed[ns] === gen) continue;
      const nv = hasMaxVias ? curVias + 1 : 0;
      const viaBase = P.viaCost
        + (bodyZone[c] ? viaBodyCost : 0)
        + (viaDensity ? viaDensity[c] * penViaDensity : 0)
        + (L2 === 2 ? layerEntry2 : layerEntry1)
        + (softAvoidMask && (softAvoidMask[c] || softAvoidMask[N + c]) ? penAvoidSoft * 30 : 0)
        + (hasMaxVias && nv > maxViasLimit ? penMaxViasOver : 0);
      let viaTotal;
      if (negMode) {
        const occV = (presentTrack ? presentTrack[k2] : 0) + (presentVia ? presentVia[c] : 0);
        const histV = (histTrack ? histTrack[k2] : 0) + (histVia ? histVia[c] : 0);
        viaTotal = (viaBase + histV * step * 6 * congScale) * (1 + pFac * occV * congScale);
      } else {
        viaTotal = viaBase + extra * step;
      }
      const ng = gcur + viaTotal;
      if (stamp[ns] === gen && gs[ns] <= ng + 1e-9) continue;
      stamp[ns] = gen; gs[ns] = ng; par[ns] = s;
      if (trackRun) runLen[ns] = 0;
      if (hasMaxVias) viaCnt[ns] = nv < 255 ? nv : 255;
      heap.push(ng + (hIJ(i, j) + (L2 === 1 ? hLayer1 : hLayer2)) * hWeight, ns);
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
