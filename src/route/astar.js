// A* 寻路（Hart、Nilsson、Raphael 1968；网格上的 Lee 1961 思路）：
//   - 状态 =（层，格子，进入这一格时的方向）。方向 8 个，另有 NONE（起点、过孔落点）；
//   - 一步最多转 45°：从方向 d 只能走 d-1、d、d+1，所以路径天然是 45° 倒角（WL-RTE-010），不会出现 90° 直角；
//   - 换层 = 在同一格打过孔（通孔，可以换到任一允许的层），代价高（params.cost.via；连接器本体下方另加重罚，避免违反 WL-MECH-004），落到另一层后方向重新任选；
//   - 多起点、多终点：起点是整棵已连好的树，终点是剩下所有岛，先到哪个岛就连哪个（自然形成 T 形连接）；
//   - 内层整层铺着本网络时（P.planeCost），在哪里打下一个孔就算接到了，和连到别的岛比代价；
//   - 启发函数：到最近目标岛外接框的八方向距离，代价系数 ≥ 1，所以可采纳；
//   - 三种模式：strict（只走能走的格子）、soft（允许穿过工具已布的走线，加重罚——拆线重布用）、
//     diag（还允许穿过固定障碍，只有板边和禁布区不能穿——失败诊断用；穿过工具走线按 softCross 计，穿过固定障碍按 diagCross 计）。
import { FREE, MULTI, HARD, HARD_GND } from './grid.js';
import { DX, DY } from './space.js';
import { dist } from '../geom/index.js';

export const NONE = 8;
const SQ2 = Math.SQRT2;
/** 接到内层整层铜的终点：不在某个格子上，任何能打孔的地方都行。 */
export const PLANE = Object.freeze({ mask: 0xff, cost: 0, stub: null, pad: null, island: -1, plane: true });
const DX8 = new Int8Array(DX);
const DY8 = new Int8Array(DY);
// 从方向 d（0..7）一步最多转 45° 允许的下一个方向，严格按升序排列以保持与 0..7 扫描完全一致的同分打破顺序
const NEXT_DIRS = [
  new Int8Array([0, 1, 7]),
  new Int8Array([0, 1, 2]),
  new Int8Array([1, 2, 3]),
  new Int8Array([2, 3, 4]),
  new Int8Array([3, 4, 5]),
  new Int8Array([4, 5, 6]),
  new Int8Array([5, 6, 7]),
  new Int8Array([0, 6, 7]),
  new Int8Array([0, 1, 2, 3, 4, 5, 6, 7])
];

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

/** 每 mil 的层罚分：外层优先，内层略贵。 */
const layerPenalty = (C, L) => (L === 2 ? C.bottom : L === 1 ? 0 : C.inner);
const layerDirections = (S) => new Map(S.grid.layers.map((L) => [L, S.layerConfig(L).direction]));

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
  const prefLayer = P.prefLayer || 0;
  const dirs = layerDirections(S);
  const corridorMask = P.corridorMask || null;
  const softAvoidMask = P.softAvoidMask || null;
  return (c, L, d) => {
    const x = (c % nx) * step; const y = ((c - (c % nx)) / nx) * step;
    const bottom = layerPenalty(C, L) * sens;
    const edgeN = Math.min(x, y, W - x, H - y) - half < edgeNear ? C.edgeNear * sens : 0;
    let edgeP = 0;
    if (d === 0 || d === 4) { if (Math.min(y, H - y) - half < edgePar) edgeP = C.edgeParallel * sens; } else if (d === 2 || d === 6) { if (Math.min(x, W - x) - half < edgePar) edgeP = C.edgeParallel * sens; }
    const connFix = fixDist[c] < zone ? C.connectorFix * sens : 0;
    const connBody = hitsOtherConnectorBody(S, ownConn, c) ? C.connectorBody * sens : 0;
    const b = blockZone[c];
    const otherBlk = b && !own[b] ? C.otherBlock * sens : 0;
    const ownBlk = b && own[b] ? C.ownBlock * sens : 0;
    const wrongLayer = prefLayer && L !== prefLayer ? C.wrongLayer : 0;
    const layDir = dirs.get(L);
    let wrongDir = 0;
    if (layDir === 'h' && (d === 2 || d === 6)) wrongDir = C.wrongDir;
    else if (layDir === 'v' && (d === 0 || d === 4)) wrongDir = C.wrongDir;
    const corridorOut = corridorMask && !corridorMask[c] ? C.corridorOut : 0;
    const avoidSoft = softAvoidMask && softAvoidMask[G.off(L) + c] ? C.avoidSoft : 0;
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
  const G = S.grid; const nx = G.nx; const step = G.step; const W = G.W; const H = G.H;
  const C = S.p.cost;
  const half = P.w / 2;
  const edgeNear = S.p.edgeNear; const edgePar = S.p.edgeParallel;
  const zone = S.p.connectorZone + half;
  const sens = P.sensitive ? 1 / C.sensitiveWeight : 1;
  const own = P.own || new Uint8Array(1);
  const ownConn = P.ownConn || (P.net && S.ownConnectors ? S.ownConnectors(P.net) : new Uint8Array(1));
  const fixDist = S.fixDist; const blockZone = S.blockZone;
  const prefLayer = P.prefLayer || 0;
  const dirs = layerDirections(S);
  const corridorMask = P.corridorMask || null;
  const softAvoidMask = P.softAvoidMask || null;
  return (c, L, d) => {
    const x = (c % nx) * step; const y = ((c - (c % nx)) / nx) * step;
    let pen = layerPenalty(C, L);
    if (Math.min(x, y, W - x, H - y) - half < edgeNear) pen += C.edgeNear;
    if (d === 0 || d === 4) { if (Math.min(y, H - y) - half < edgePar) pen += C.edgeParallel; } else if (d === 2 || d === 6) { if (Math.min(x, W - x) - half < edgePar) pen += C.edgeParallel; }
    if (fixDist[c] < zone) pen += C.connectorFix;
    if (hitsOtherConnectorBody(S, ownConn, c)) pen += C.connectorBody;
    const b = blockZone[c];
    if (b) pen += own[b] ? C.ownBlock : C.otherBlock;
    let planPen = 0;
    if (prefLayer && L !== prefLayer) planPen += C.wrongLayer;
    const layDir = dirs.get(L);
    if (layDir === 'h' && (d === 2 || d === 6)) planPen += C.wrongDir;
    else if (layDir === 'v' && (d === 0 || d === 4)) planPen += C.wrongDir;
    if (corridorMask && !corridorMask[c]) planPen += C.corridorOut;
    if (softAvoidMask && softAvoidMask[G.off(L) + c]) planPen += C.avoidSoft;
    return 1 + pen * sens + planPen;
  };
}

/** 搜索用的大数组：每个网格只分配一次，用代数（gen 步进 2：open = gen、closed = gen + 1）合并状态标记，减少内存占用和随机访存。 */
function arrays(S, needRun = false, needVias = false) {
  const n2 = S.grid.size;
  const n = n2 * 9;
  if (!S._arr || S._arr.n !== n) {
    S._arr = {
      n,
      g: new Float64Array(n),
      par: new Int32Array(n),
      tag: new Uint32Array(n),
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
  if (S._arr.gen >= 0xfffffffc) {
    S._arr.tag.fill(0);
    S._arr.tStamp.fill(0);
    S._arr.gen = 0;
  }
  S._arr.gen += 2;
  S._arr.heap.n = 0;
  return S._arr;
}

/** 在 searchOnce 上加孔间距：避开同网络已有的孔（P.vias），一条线上自己打的孔之间也要留够。参数和返回见 searchOnce。 */
export function search(S, P) {
  let ban = S.banHoles(P.vias || [], P.hardAvoidVia);
  let expanded = 0;
  for (let guard = 0; ; guard += 1) {
    const res = searchOnce(S, { ...P, hardAvoidVia: ban });
    expanded += res.expanded;
    const c = res.ok && guard < 8 ? crowdedHole(S, res.nodes) : -1;
    if (c < 0) return { ...res, expanded };
    const own = ban ? ban[c] : 0;
    ban = S.banHoles([{ shape: { c: S.grid.xy(c) } }], ban);
    ban[c] = own;
  }
}

/** 路径上后面的孔离它太近的那个孔；没有返回 -1。 */
function crowdedHole(S, nodes) {
  const cells = nodes.filter((n, k) => k && n.L !== nodes[k - 1].L).map((n) => n.c);
  const pitch = S.holePitch() - 0.01;
  return cells.find((c, i) => cells.slice(i + 1).some((q) => dist(S.grid.xy(c), S.grid.xy(q)) < pitch)) ?? -1;
}

/**
 * @param {import('./space.js').Space} S
 * @param {object} P 问题：
 *   net、code、ground、w（线宽）、layers（允许的层）、allowVia、viaCost、sensitive、own（Uint8Array：本网络所在的块）
 *   sources: [{L, c, mask, cost, stub}]，targets: Map<"L:c", {mask, cost, stub, island}>，boxes: 目标岛外接框（格子坐标）
 *   mode: 'strict' | 'negotiate' | 'soft' | 'diag'，limit：最多展开状态数
 * @returns {{ok, cost, nodes: Array<{L, c, d}>, source, target, expanded, aborted}}
 */
function searchOnce(S, P) {
  const G = S.grid; const N = G.N; const nx = G.nx; const ny = G.ny; const step = G.step;
  const W = G.W; const H = G.H;
  // 以下按层序 li（网格里第几层）取值
  const layerIds = G.layers;
  const nl = layerIds.length;
  const layCfg = layerIds.map((L) => S.layerConfig(L));
  const maxRun = layCfg.map((cfg) => (Number(cfg.maxRunMil) > 0 ? Number(cfg.maxRunMil) : 0));
  const trackRun = !P.ground && maxRun.some((v) => v > 0);
  const hasMaxVias = !P.ground && P.maxVias !== null && P.maxVias !== undefined;
  const A = arrays(S, trackRun, hasMaxVias);
  const { g: gs, par, tag, tStamp, tIdx, runLen, viaCnt, heap } = A;
  const openGen = A.gen;
  const closedGen = openGen + 1;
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
  const layerOk = layerIds.map((L) => P.layers.includes(L));
  const limit = P.limit || (negMode && S.p.negLimit ? S.p.negLimit : S.p.maxExpansions);
  const hWeight = negMode ? (Number(P.hWeight || S.p.negHWeight) || 1.25) : 1.000001;
  const cellOk = P.cellOk || null;
  const avoidTrack = !diagMode && P.avoid && P.avoid.track ? P.avoid.track : null;
  const avoidVia = !diagMode && P.avoid && P.avoid.via ? P.avoid.via : null;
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
  const histStepScale = step * congScale;
  const pFacScale = pFac * congScale;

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
  const connFlag = S.connFlag || null;
  const hasConnectors = !!(S.connectors && S.connectors.length > 0);
  const hasBlocks = !!(S.blocks && S.blocks.length > 0);
  // 预计算一维板边近边/平行板边标记，避免在热循环中反复做浮点距离比较（数值条件逐位一致）
  const edgeX = new Uint8Array(nx);
  for (let ei = 0; ei < nx; ei += 1) {
    const x = ei * step;
    const dxE = x < W - x ? x : W - x;
    let f = 0;
    if (dxE - half < edgeNear) f |= 1;
    if (dxE - half < edgePar) f |= 2;
    edgeX[ei] = f;
  }
  const edgeY = new Uint8Array(ny);
  for (let ej = 0; ej < ny; ej += 1) {
    const y = ej * step;
    const dyE = y < H - y ? y : H - y;
    let f = 0;
    if (dyE - half < edgeNear) f |= 1;
    if (dyE - half < edgePar) f |= 2;
    edgeY[ej] = f;
  }
  const viaDensity = (!ground && C.viaDensity > 0 && S.viaDensity) ? S.viaDensity : null;
  const penViaDensity = viaDensity ? C.viaDensity : 0;
  const penWrongLay = layerIds.map((L) => (P.prefLayer && L !== P.prefLayer ? C.wrongLayer : 0));
  const dirInt = layCfg.map((cfg) => (cfg.direction === 'h' ? 1 : cfg.direction === 'v' ? 2 : 0));
  const penWrongDir = C.wrongDir || 0;
  const penCorridorOut = corridorMask ? (C.corridorOut || 0) : 0;
  const penAvoidSoft = softAvoidMask ? (C.avoidSoft || 0) : 0;
  const viaInSoftAvoid = (c) => { for (let k = c; k < G.size; k += N) if (softAvoidMask[k]) return true; return false; };
  const penMaxRunOver = C.maxRunOver || 20;
  const maxViasLimit = hasMaxVias ? Number(P.maxVias) : Infinity;
  const usedViasInit = hasMaxVias ? (Number(P.usedVias) || 0) : 0;
  const penMaxViasOver = C.maxViasOver || 2500;
  const layerEntry = layerIds.map((L) => (P.layerEntryCost ? (P.layerEntryCost[L] || 0) : 0));
  const penLay = layerIds.map((L) => layerPenalty(C, L));
  const penEdgeNear = C.edgeNear; const penEdgePar = C.edgeParallel;
  const penConnFix = C.connectorFix; const penConnBody = C.connectorBody;
  const penOwnBlk = C.ownBlock; const penOtherBlk = C.otherBlock;
  const turnCost = C.turn; const diagStep = step * SQ2 * C.diagonal;
  const rawDiagStep = step * SQ2;
  const viaBodyCost = C.connectorBody * 50;
  const softCrossCost = C.softCross;
  const diagCrossCost = C.diagCross;

  // 目标表按整数 lc = 层序 × N + c 建索引，热循环中 O(1) 查数组、零字符串分配；
  // 同时记录哪些层存在目标端点，用于层感知可采纳启发（目标全在另一层时至少还要付 1 个 viaCost）
  const tList = [];
  const hasTarget = layerIds.map(() => false);
  for (const [k, t] of P.targets) {
    const colon = k.indexOf(':');
    const tL = Number(k.slice(0, colon));
    const tc = Number(k.slice(colon + 1));
    const tlc = G.off(tL) + tc;
    hasTarget[(tlc - tc) / N] = true;
    tStamp[tlc] = openGen;
    tIdx[tlc] = tList.length;
    tList.push(t);
  }
  const planeCost = P.planeCost > 0 ? P.planeCost : 0;
  const contact = planeCost && S.planeContacts.get(P.net);
  const hLayer = hasTarget.map((has) => (has || planeCost || !P.allowVia ? 0 : P.viaCost));

  // 内层整层铜处处可接，启发函数只能取 0（目标框 = 整板）
  const boxes = planeCost ? [{ i1: 0, i2: nx - 1, j1: 0, j2: ny - 1 }] : P.boxes;
  // 斜走一格的代价是 √2 × cost.diagonal 格长；超过 2 时斜走不如两步直走，按 2 算，启发函数仍然不高估
  const d2m1 = Math.min(SQ2 * C.diagonal, 2) - 1;
  const bLen = boxes.length;
  const b0 = bLen ? boxes[0] : null;
  const b0i1 = b0 ? b0.i1 : 0; const b0i2 = b0 ? b0.i2 : 0;
  const b0j1 = b0 ? b0.j1 : 0; const b0j2 = b0 ? b0.j2 : 0;
  let boxArr = null;
  const boxEnd = bLen * 4;
  if (bLen > 1) {
    boxArr = new Int32Array(boxEnd);
    for (let bi = 0; bi < bLen; bi += 1) {
      const b = boxes[bi];
      const o4 = bi * 4;
      boxArr[o4] = b.i1; boxArr[o4 + 1] = b.i2; boxArr[o4 + 2] = b.j1; boxArr[o4 + 3] = b.j2;
    }
  }

  const sources = P.sources;
  for (let k = 0; k < sources.length; k += 1) {
    const s = sources[k];
    const sOff = G.off(s.L);
    const st = (sOff + s.c) * 9 + NONE;
    if (tag[st] === openGen && gs[st] <= s.cost) continue;
    tag[st] = openGen; gs[st] = s.cost; par[st] = -1 - k;
    if (trackRun) runLen[st] = 0;
    if (hasMaxVias) viaCnt[st] = usedViasInit;
    const si = s.c % nx;
    const sj = (s.c - si) / nx;
    let hVal;
    if (bLen === 1) {
      const dx = si < b0i1 ? b0i1 - si : si > b0i2 ? si - b0i2 : 0;
      const dy = sj < b0j1 ? b0j1 - sj : sj > b0j2 ? sj - b0j2 : 0;
      hVal = ((dx > dy ? dx : dy) + d2m1 * (dx < dy ? dx : dy)) * step;
    } else {
      hVal = Infinity;
      for (let bi = 0; bi < boxEnd; bi += 4) {
        const i1 = boxArr[bi]; const i2 = boxArr[bi + 1]; const j1 = boxArr[bi + 2]; const j2 = boxArr[bi + 3];
        const dx = si < i1 ? i1 - si : si > i2 ? si - i2 : 0;
        const dy = sj < j1 ? j1 - sj : sj > j2 ? sj - j2 : 0;
        const o = ((dx > dy ? dx : dy) + d2m1 * (dx < dy ? dx : dy)) * step;
        if (o < hVal) hVal = o;
      }
    }
    heap.push(s.cost + (hVal + hLayer[sOff / N]) * hWeight, st);
  }

  let goalG = Infinity; let goalS = -1; let goalT = null;
  let expanded = 0; let aborted = false;

  while (heap.n) {
    if (heap.k[0] >= goalG - 1e-9) break;
    const s = heap.pop();
    if (tag[s] === closedGen) continue;
    tag[s] = closedGen;
    if (++expanded > limit) { aborted = true; if (S.counters) S.counters.limitHits += 1; break; }
    const gcur = gs[s];
    const d = s % 9;
    const lc = (s - d) / 9;
    const li = lc < N ? 0 : (lc / N) | 0;
    const off = li * N;
    const c = lc - off;
    if (tStamp[lc] === openGen) {
      const t = tList[tIdx[lc]];
      if (d === NONE || ((t.mask >> d) & 1)) {
        const total = gcur + t.cost;
        if (total < goalG - 1e-9) { goalG = total; goalS = s; goalT = t; }
      }
    }
    const ps = par[s];
    const srcMask = ps < 0 && sources[-1 - ps].mask !== undefined ? sources[-1 - ps].mask : 0xff;
    const dirs = NEXT_DIRS[d];
    const dirCount = dirs.length;
    const i = c % nx; const j = (c - i) / nx;
    const penL = penLay[li];
    const wrongLayL = penWrongLay[li];
    const layDirInt = dirInt[li];
    const maxRunL = maxRun[li];
    const curRun = trackRun ? runLen[s] : 0;
    const curVias = hasMaxVias ? viaCnt[s] : 0;
    const hLayerL = hLayer[li];
    for (let di = 0; di < dirCount; di += 1) {
      const nd = dirs[di];
      if (srcMask !== 0xff && !((srcMask >> nd) & 1)) continue;
      const ni = i + DX8[nd]; const nj = j + DY8[nd];
      if (ni < 0 || nj < 0 || ni >= nx || nj >= ny) continue;
      if (cellOk && !cellOk(ni, nj)) continue;
      const nc = nj * nx + ni;
      const k = off + nc;
      if (hardAvoidTrack && hardAvoidTrack[k]) continue;
      if (avoidTrack && avoidTrack.has(k)) continue;
      let extra = 0;
      if (negMode) {
        const fv = fixed[k];
        if (fv !== FREE && fv !== code && !(ground && fv === HARD_GND)) continue;
        if (respectLive) {
          const lv = live[k];
          if (lv !== FREE && lv !== code && !(ground && lv === HARD_GND)) continue;
        }
      } else {
        const v = live[k];
        if (v !== FREE && v !== code && !(ground && v === HARD_GND)) {
          if (strictMode) continue;
          const fv = fixed[k];
          const fpass = fv === FREE || fv === code || (ground && fv === HARD_GND);
          if (softMode) { if (!fpass) continue; extra = softCrossCost; }
          else if (fpass) extra = softCrossCost;
          else { if (fv === HARD || (fv === HARD_GND && !ground)) continue; extra = diagCrossCost; }
        }
      }
      const ns = k * 9 + nd;
      const ntg = tag[ns];
      if (ntg === closedGen) continue;
      const ex = edgeX[ni]; const ey = edgeY[nj];
      let pen = penL;
      if ((ex | ey) & 1) pen += penEdgeNear;
      if (nd === 0 || nd === 4) { if (ey & 2) pen += penEdgePar; }
      else if (nd === 2 || nd === 6) { if (ex & 2) pen += penEdgePar; }
      if (hasConnectors && (!connFlag || connFlag[nc])) {
        if (fixDist[nc] < zone) pen += penConnFix;
        const bz = bodyZone[nc];
        if (bz && (bodyMask[nc] ? (bodyMask[nc] & ownConnNotMask) !== 0 : !ownConn[bz])) pen += penConnBody;
      }
      if (hasBlocks) {
        const bk = blockZone[nc];
        if (bk) pen += own[bk] ? penOwnBlk : penOtherBlk;
      }

      let planPen = wrongLayL;
      if (layDirInt === 1 && (nd === 2 || nd === 6)) planPen += penWrongDir;
      else if (layDirInt === 2 && (nd === 0 || nd === 4)) planPen += penWrongDir;
      if (corridorMask && !corridorMask[nc]) planPen += penCorridorOut;
      if (softAvoidMask && softAvoidMask[k]) planPen += penAvoidSoft;
      let nRun = 0;
      if (trackRun) {
        nRun = curRun + (nd & 1 ? rawDiagStep : step);
        if (maxRunL > 0 && nRun > maxRunL) planPen += penMaxRunOver;
      }

      const stepBase = (nd & 1 ? diagStep : step) * (1 + pen * sens + planPen);
      let stepCost;
      if (negMode) {
        const occ = presentTrack ? presentTrack[k] : 0;
        const hist = histTrack ? histTrack[k] : 0;
        stepCost = (stepBase + hist * histStepScale) * (1 + pFacScale * occ);
      } else {
        stepCost = stepBase + extra * step;
      }
      const ng = gcur + stepCost + (d !== NONE && nd !== d ? turnCost : 0);
      if (ntg === openGen && gs[ns] <= ng + 1e-9) continue;
      tag[ns] = openGen; gs[ns] = ng; par[ns] = s;
      if (trackRun) runLen[ns] = nRun;
      if (hasMaxVias) viaCnt[ns] = curVias;
      let hVal;
      if (bLen === 1) {
        const dx = ni < b0i1 ? b0i1 - ni : ni > b0i2 ? ni - b0i2 : 0;
        const dy = nj < b0j1 ? b0j1 - nj : nj > b0j2 ? nj - b0j2 : 0;
        hVal = ((dx > dy ? dx : dy) + d2m1 * (dx < dy ? dx : dy)) * step;
      } else {
        hVal = Infinity;
        for (let bi = 0; bi < boxEnd; bi += 4) {
          const i1 = boxArr[bi]; const i2 = boxArr[bi + 1]; const j1 = boxArr[bi + 2]; const j2 = boxArr[bi + 3];
          const dx = ni < i1 ? i1 - ni : ni > i2 ? ni - i2 : 0;
          const dy = nj < j1 ? j1 - nj : nj > j2 ? nj - j2 : 0;
          const o = ((dx > dy ? dx : dy) + d2m1 * (dx < dy ? dx : dy)) * step;
          if (o < hVal) hVal = o;
        }
      }
      heap.push(ng + (hVal + hLayerL) * hWeight, ns);
    }
    // 换层：起点可以直接打孔；过孔落点不能马上再打一个；连接器本体下方打孔加重罚（WL-MECH-004）
    if (planeCost && !(d === NONE && ps >= 0) && !(hardAvoidVia && hardAvoidVia[c]) && !(avoidVia && avoidVia.has(c))) {
      const v = negMode ? vFixed[c] : vLive[c];
      const lv = negMode && respectLive ? vLive[c] : v;
      let extra = (v === FREE || v === code) && (lv === FREE || lv === code) ? 0 : -1;
      if (extra < 0 && !strictMode && !negMode && (vFixed[c] === FREE || vFixed[c] === code)) extra = softCrossCost * step;
      if (extra >= 0 && contact(i * step, j * step)) {
        let viaTotal = planeCost + extra + (hasConnectors && bodyZone[c] ? viaBodyCost : 0) + (viaDensity ? viaDensity[c] * penViaDensity : 0);
        if (negMode) viaTotal = (viaTotal + histVia[c] * histStepScale * 6) * (1 + pFacScale * presentVia[c]);
        if (gcur + viaTotal < goalG - 1e-9) { goalG = gcur + viaTotal; goalS = s; goalT = PLANE; }
      }
    }
    if (P.allowVia && !(d === NONE && ps >= 0)) for (let li2 = 0; li2 < nl; li2 += 1) {
      if (li2 === li || !layerOk[li2]) continue;
      const k2 = li2 * N + c;
      if ((hardAvoidVia && hardAvoidVia[c]) || (hardAvoidTrack && hardAvoidTrack[k2])) continue;
      if ((avoidTrack && avoidTrack.has(k2)) || (avoidVia && avoidVia.has(c))) continue;
      let extra = 0;
      if (negMode) {
        const vfv = vFixed[c]; const fv2 = fixed[k2];
        if ((vfv !== FREE && vfv !== code && !(ground && vfv === HARD_GND))
          || (fv2 !== FREE && fv2 !== code && !(ground && fv2 === HARD_GND))) continue;
        if (respectLive) {
          const vlv = vLive[c]; const lv2 = live[k2];
          if ((vlv !== FREE && vlv !== code && !(ground && vlv === HARD_GND))
            || (lv2 !== FREE && lv2 !== code && !(ground && lv2 === HARD_GND))) continue;
        }
      } else {
        const v2 = live[k2]; const vv = vLive[c];
        if ((v2 !== FREE && v2 !== code && !(ground && v2 === HARD_GND)) || (vv !== FREE && vv !== code && !(ground && vv === HARD_GND))) {
          if (strictMode) continue;
          const vfv = vFixed[c];
          if (vfv !== FREE && vfv !== code && !(ground && vfv === HARD_GND)) continue;
          const fv2 = fixed[k2];
          const f2pass = fv2 === FREE || fv2 === code || (ground && fv2 === HARD_GND);
          if (softMode) { if (!f2pass) continue; extra = softCrossCost; }
          else if (f2pass) extra = softCrossCost;
          else { if (fv2 === HARD || (fv2 === HARD_GND && !ground)) continue; extra = diagCrossCost; }
        }
      }
      const ns = k2 * 9 + NONE;
      const ntg = tag[ns];
      if (ntg === closedGen) continue;
      const nv = hasMaxVias ? curVias + 1 : 0;
      const viaBase = P.viaCost
        + (hasConnectors && bodyZone[c] ? viaBodyCost : 0)
        + (viaDensity ? viaDensity[c] * penViaDensity : 0)
        + layerEntry[li2]
        + (softAvoidMask && viaInSoftAvoid(c) ? penAvoidSoft * 30 : 0)
        + (hasMaxVias && nv > maxViasLimit ? penMaxViasOver : 0);
      let viaTotal;
      if (negMode) {
        const occV = (presentTrack ? presentTrack[k2] : 0) + (presentVia ? presentVia[c] : 0);
        const histV = (histTrack ? histTrack[k2] : 0) + (histVia ? histVia[c] : 0);
        viaTotal = (viaBase + histV * histStepScale * 6) * (1 + pFacScale * occV);
      } else {
        viaTotal = viaBase + extra * step;
      }
      const ng = gcur + viaTotal;
      if (ntg === openGen && gs[ns] <= ng + 1e-9) continue;
      tag[ns] = openGen; gs[ns] = ng; par[ns] = s;
      if (trackRun) runLen[ns] = 0;
      if (hasMaxVias) viaCnt[ns] = nv < 255 ? nv : 255;
      let hVal;
      if (bLen === 1) {
        const dx = i < b0i1 ? b0i1 - i : i > b0i2 ? i - b0i2 : 0;
        const dy = j < b0j1 ? b0j1 - j : j > b0j2 ? j - b0j2 : 0;
        hVal = ((dx > dy ? dx : dy) + d2m1 * (dx < dy ? dx : dy)) * step;
      } else {
        hVal = Infinity;
        for (let bi = 0; bi < boxEnd; bi += 4) {
          const i1 = boxArr[bi]; const i2 = boxArr[bi + 1]; const j1 = boxArr[bi + 2]; const j2 = boxArr[bi + 3];
          const dx = i < i1 ? i1 - i : i > i2 ? i - i2 : 0;
          const dy = j < j1 ? j1 - j : j > j2 ? j - j2 : 0;
          const o = ((dx > dy ? dx : dy) + d2m1 * (dx < dy ? dx : dy)) * step;
          if (o < hVal) hVal = o;
        }
      }
      heap.push(ng + (hVal + hLayer[li2]) * hWeight, ns);
    }
  }

  if (goalS < 0) return { ok: false, expanded, aborted };
  // 末尾补一个落在内层的点，后面拼铜时就会在这里打孔。
  const nodes = goalT === PLANE ? [{ L: 'plane', c: ((goalS - (goalS % 9)) / 9) % N, d: NONE }] : [];
  let cur = goalS;
  let src = null;
  for (let guard = 0; guard < 1e7; guard += 1) {
    const d = cur % 9; const lc = (cur - d) / 9; const c = lc % N;
    nodes.push({ L: layerIds[(lc - c) / N], c, d });
    const p = par[cur];
    if (p < 0) { src = sources[-1 - p]; break; }
    cur = p;
  }
  nodes.reverse();
  return { ok: true, cost: goalG, nodes, source: src, target: goalT, expanded, aborted };
}

export { MULTI };
