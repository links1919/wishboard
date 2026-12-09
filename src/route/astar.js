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

/**
 * 代价系数（每 mil 走线）：1 + 规则罚分。搜索和后处理（拉直、正交化比较代价）共用。
 *   WL-RTE-005 底层加罚；WL-RTE-003 离板边 < 40 mil、平行于板边且 < 80 mil 加罚；
 *   WL-MECH-004 连接器固定脚 40 mil 内、连接器本体下方加罚；穿过别的块外框加罚；敏感网络（WL-SIG-001）罚分打折。
 */
export function costFactor(S, P) {
  const G = S.grid; const nx = G.nx; const step = G.step; const W = G.W; const H = G.H;
  const C = S.p.cost;
  const half = P.w / 2;
  const edgeNear = S.p.edgeNear; const edgePar = S.p.edgeParallel;
  const zone = S.p.connectorZone + half;
  const sens = P.sensitive ? 1 / C.sensitiveWeight : 1;
  const own = P.own || new Uint8Array(1);
  const fixDist = S.fixDist; const bodyZone = S.bodyZone; const blockZone = S.blockZone;
  return (c, L, d) => {
    const x = (c % nx) * step; const y = ((c - (c % nx)) / nx) * step;
    let pen = L === 2 ? C.bottom : 0;
    if (Math.min(x, y, W - x, H - y) - half < edgeNear) pen += C.edgeNear;
    if (d === 0 || d === 4) { if (Math.min(y, H - y) - half < edgePar) pen += C.edgeParallel; } else if (d === 2 || d === 6) { if (Math.min(x, W - x) - half < edgePar) pen += C.edgeParallel; }
    if (fixDist[c] < zone) pen += C.connectorFix;
    if (bodyZone[c]) pen += C.connectorBody;
    const b = blockZone[c];
    if (b) pen += own[b] ? C.ownBlock : C.otherBlock;
    return 1 + pen * sens;
  };
}

/** 搜索用的大数组：每个网格只分配一次，用代数（gen）区分每次搜索，免得反复清零。 */
function arrays(S) {
  const n = 2 * S.grid.N * 9;
  if (!S._arr || S._arr.n !== n) {
    S._arr = { n, g: new Float64Array(n), par: new Int32Array(n), stamp: new Uint32Array(n), closed: new Uint32Array(n), gen: 0 };
  }
  S._arr.gen += 1;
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
  const A = arrays(S);
  const { g: gs, par, stamp, closed } = A;
  const gen = A.gen;
  const live = S.width(P.w).live;
  const fixed = S.width(P.w).fixed;
  const vLive = S.via.live; const vFixed = S.via.fixed;
  const code = P.code; const ground = !!P.ground;
  const mode = P.mode || 'strict';
  const C = S.p.cost;
  const layerOk = [false, P.layers.includes(1), P.layers.includes(2)];
  const limit = P.limit || S.p.maxExpansions;
  const pass = (v) => v === FREE || v === code || (ground && v === HARD_GND);
  const hardFor = (v) => v === HARD || (v === HARD_GND && !ground);
  const factor = costFactor(S, P);

  const boxes = P.boxes;
  // 斜走一格的代价是 √2 × cost.diagonal 格长；超过 2 时斜走不如两步直走，按 2 算，启发函数仍然不高估
  const D2 = Math.min(SQ2 * C.diagonal, 2);
  const h = (c) => {
    const i = c % nx; const j = (c - i) / nx;
    let best = Infinity;
    for (const b of boxes) {
      const dx = i < b.i1 ? b.i1 - i : i > b.i2 ? i - b.i2 : 0;
      const dy = j < b.j1 ? b.j1 - j : j > b.j2 ? j - b.j2 : 0;
      const o = (Math.max(dx, dy) + (D2 - 1) * Math.min(dx, dy)) * step;
      if (o < best) best = o;
    }
    return best;
  };

  const heap = new Heap();
  const startOf = new Map();
  P.sources.forEach((s, k) => {
    const st = (((s.L - 1) * N) + s.c) * 9 + NONE;
    if (stamp[st] === gen && gs[st] <= s.cost) return;
    stamp[st] = gen; gs[st] = s.cost; par[st] = -1 - k;
    startOf.set(st, s.mask);
    heap.push(s.cost + h(s.c), st);
  });

  let goalG = Infinity; let goalS = -1; let goalT = null;
  let expanded = 0; let aborted = false;
  const relax = (ns, ng, from, nc) => {
    if (closed[ns] === gen) return;
    if (stamp[ns] === gen && gs[ns] <= ng + 1e-9) return;
    stamp[ns] = gen; gs[ns] = ng; par[ns] = from;
    heap.push(ng + h(nc) * 1.000001, ns);
  };

  while (heap.n) {
    if (heap.topKey() >= goalG - 1e-9) break;
    const s = heap.pop();
    if (closed[s] === gen) continue;
    closed[s] = gen;
    if (++expanded > limit) { aborted = true; break; }
    const gcur = gs[s];
    const d = s % 9;
    const lc = (s - d) / 9;
    const L = lc >= N ? 2 : 1;
    const c = lc - (L - 1) * N;
    const t = P.targets.get(`${L}:${c}`);
    if (t && (d === NONE || ((t.mask >> d) & 1))) {
      const total = gcur + t.cost;
      if (total < goalG - 1e-9) { goalG = total; goalS = s; goalT = t; }
    }
    let allowed = d === NONE ? 0xff : ((1 << d) | (1 << ((d + 1) & 7)) | (1 << ((d + 7) & 7)));
    if (par[s] < 0) { const m = startOf.get(s); if (m !== undefined) allowed &= m; }
    const i = c % nx; const j = (c - i) / nx;
    const off = (L - 1) * N;
    for (let nd = 0; nd < 8; nd += 1) {
      if (!((allowed >> nd) & 1)) continue;
      const ni = i + DX[nd]; const nj = j + DY[nd];
      if (ni < 0 || nj < 0 || ni >= nx || nj >= ny) continue;
      const nc = nj * nx + ni;
      const k = off + nc;
      let extra = 0;
      const v = live[k];
      if (!pass(v)) {
        if (mode === 'strict') continue;
        if (mode === 'soft') { if (!pass(fixed[k])) continue; extra = C.softCross; } else if (pass(fixed[k])) extra = C.softCross; else { if (hardFor(fixed[k])) continue; extra = C.diagCross; }
      }
      const len = nd & 1 ? step * SQ2 * C.diagonal : step;
      const cost = len * factor(nc, L, nd) + (d !== NONE && nd !== d ? C.turn : 0) + extra * step;
      relax(k * 9 + nd, gcur + cost, s, nc);
    }
    // 换层：起点可以直接打孔；过孔落点不能马上再打一个；连接器本体下方打孔加重罚（WL-MECH-004）
    if (P.allowVia && !(d === NONE && par[s] >= 0)) {
      const L2 = 3 - L;
      if (!layerOk[L2]) continue;
      const k2 = (L2 - 1) * N + c;
      let extra = 0;
      const v2 = live[k2]; const vv = vLive[c];
      if (!pass(v2) || !pass(vv)) {
        if (mode === 'strict') continue;
        if (!pass(vFixed[c])) continue;
        if (mode === 'soft') { if (!pass(fixed[k2])) continue; extra = C.softCross; } else if (pass(fixed[k2]) && pass(vFixed[c])) extra = C.softCross; else { if (hardFor(fixed[k2])) continue; extra = C.diagCross; }
      }
      const viaBody = S.bodyZone[c] ? C.connectorBody * 50 : 0;
      relax(k2 * 9 + NONE, gcur + P.viaCost + viaBody + extra * step, s, c);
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
    if (p < 0) { src = P.sources[-1 - p]; break; }
    cur = p;
  }
  nodes.reverse();
  return { ok: true, cost: goalG, nodes, source: src, target: goalT, expanded, aborted };
}

export { MULTI };
