import { inspectPowerPins, describePin } from '../lint/power-pins.js';
// wish route 的总流程（任务 04d2 升级）：
//   1. 解析可选 route-plan.json（layers / nets / chains / avoid / locks），锁定网络与手动走线逐字节不动；
//   2. 可选 --only <网络列表或区域> 局部重布（区域模式先只剪开区域内走线在边界接回，接不上再扩到整网；挡路的工具走线通过局部协商让位）；
//   3. 主布线引擎：PathFinder 思路的协商式布线（McMurchie & Ebeling, 1995），到轮数上限仍有冲突时退回顺序拆线重布；
//   4. 协商收敛后执行后处理（拉直、正交化、少弯拉直）、优化轮（optimize.js）与布完后消除过孔（via-elim.js，双重 compare 门控）；
//   5. 真实几何复核（querySegment + verifyChainTopology + drc-lite）、GND 扇出（fanout.js）、见缝补地过孔（stitch.js）、T 形接头泪滴声明与规划达成报告。
import crypto from 'node:crypto';
import * as G from '../geom/index.js';
import { shapeDistance, shareLayer } from '../drc-lite/geometry.js';
import { runDrcLite, connectivity } from '../drc-lite/check.js';
import { declaredWidth, ipcWidthMil } from '../metrics/widths.js';
import { sensitiveNetsOf } from '../lint/signal.js';
import { buildContext } from '../lint/context.js';
import { inspectTeeJunctions } from '../lint/routing-beauty.js';
import { InputError } from '../lint/load.js';
import { Space, passable } from './space.js';
import { search } from './astar.js';
import { buildPieces, polishCopper, segsByLayer } from './post.js';
import { resolveParams, ROUTER_VERSION } from './params.js';
import { layerName } from '../geom/layers.js';
import { groundLayer } from '../metrics/planes.js';
import { reinforcePlaneVias, planeSplits, looseGround } from './plane.js';
import { fanoutGround } from './fanout.js';
import { diagnose } from './diagnose.js';
import { explainNet, parseSketch } from './explain.js';
import { optimizeRoutes } from './optimize.js';
import { eliminateVias } from './via-elim.js';
import { stitchVias } from '../floorplan/expand.js';
import { resolveProvenance, buildProvenance, isManualSource, routesHash } from './provenance.js';
import { trackId, viaId, parseRegion } from './ref.js';
import { measureRouting, compactRoutingMetrics } from '../metrics/routing.js';
import { COMPARE_DEFAULTS, compareRouting } from '../metrics/compare.js';
import { findHotspots } from './hotspots.js';
import { checkRoutePlan, verifyChainTopology, evaluatePlanCompliance, clipSegmentOutsideRect, segmentRectClipParam } from './plan.js';

const clone = (v) => JSON.parse(JSON.stringify(v));
const r1 = (v) => Math.round(v * 10) / 10;
const r3 = (v) => Math.round(v * 1000) / 1000;
const padLabel = (o) => `${o.ref}.${o.num}`;
const byName = (a, b) => a.localeCompare(b, 'en', { numeric: true });

/** 按 "a.b.c" 设置字段（中间的对象不存在就建；数字键可以写数组下标，例如 pcb.place.R2.1）。 */
export function setPath(obj, dotted, value) {
  const keys = dotted.split('.');
  let o = obj;
  for (const k of keys.slice(0, -1)) {
    if (!o[k] || typeof o[k] !== 'object') o[k] = {};
    o = o[k];
  }
  o[keys[keys.length - 1]] = value;
  return obj;
}

/**
 * 把同一网络的铜分成岛（只保留含焊盘的岛，和内层整层铜所在的岛），按焊盘数从多到少、再按第一个焊盘名排序。
 * @param {object[]} copper drc-lite 障碍物格式
 */
export function islandsOf(copper, includeStubs = false) {
  const parent = copper.map((_, i) => i);
  const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  for (let i = 0; i < copper.length; i += 1) {
    for (let j = i + 1; j < copper.length; j += 1) {
      if (!shareLayer(copper[i], copper[j])) continue;
      const plane = copper[i].kind === 'plane' ? copper[i] : copper[j].kind === 'plane' ? copper[j] : null;
      if (plane?.contact) {
        const o = plane === copper[i] ? copper[j] : copper[i];
        const at = o.center || o.shape.c;
        if (at ? !plane.contact(...at) : !plane.contact(...o.shape.a) && !plane.contact(...o.shape.b)) continue;
      }
      if (shapeDistance(copper[i].shape, copper[j].shape) <= 0.01) { const a = find(i); const b = find(j); if (a !== b) parent[a] = b; }
    }
  }
  const groups = new Map();
  copper.forEach((o, i) => { const r = find(i); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(o); });
  const list = [...groups.values()].filter((g) => includeStubs || g.some((o) => o.kind === 'pad' || o.kind === 'plane'));
  const key = (g) => g.filter((o) => o.kind === 'pad').map(padLabel).sort(byName);
  list.sort((a, b) => key(b).length - key(a).length || byName(key(a)[0] || '', key(b)[0] || ''));
  return list;
}

const hasPlane = (island) => island.some((o) => o.kind === 'plane');

/** 岛的说明：焊盘，以及落在这个岛上的“实例.端口”锚点。 */
export function islandText(S, island) {
  const pads = island.filter((o) => o.kind === 'pad').map(padLabel).sort(byName);
  if (hasPlane(island) && !pads.length) return { pads, ports: [], text: '内层整层铜' };
  const anchors = (S.design.meta && S.design.meta.wishboard && S.design.meta.wishboard.anchors) || {};
  const ports = Object.entries(anchors).filter(([, at]) => island.some((o) => o.kind !== 'pad' && o.kind !== 'plane' && G.pointSegDist(at, o.shape.a || o.shape.c, o.shape.b || o.shape.c) <= (o.shape.w || 2 * (o.shape.r || 0)) / 2 + 0.5)).map(([k]) => k).sort();
  return { pads, ports, text: `${ports.length ? `${ports.join('、')}（` : ''}${pads.slice(0, 6).join('、')}${pads.length > 6 ? ` 等 ${pads.length} 个焊盘` : ''}${ports.length ? '）' : ''}` };
}

function buildLayerEntryCost(S, net, prefLayer) {
  const out = Object.fromEntries(S.layers.map((L) => [L, 0]));
  if (S.isGround(net)) return out;
  const entry = Number(S.p.cost.gndLayerEntry) || 0;
  for (const L of S.layers) {
    const cfg = S.layerConfig(L);
    if (cfg.role === 'gnd-priority' && prefLayer !== L) out[L] = entry;
  }
  return out;
}

function netInfo(S, net, o) {
  const dw = declaredWidth(S.design, net);
  const inherited = !dw && S.repair?.widths.get(net);
  const w = Math.max(dw?.width || inherited || Number(S.rules.trackWidth), S.rules.minTrack || 0);
  const cur = S.ctx.currentOf(net);
  const mA = cur ? cur.mA : 0;
  const need = mA ? Math.ceil(ipcWidthMil(mA / 1000) - 1e-9) : 0;
  const wn = Math.max(S.neckWidth(net), need);
  const planRule = o.plan && o.plan.netRules ? o.plan.netRules.get(net) : null;
  const planChains = o.plan && o.plan.chainsByNet ? (o.plan.chainsByNet.get(net) || []) : [];

  const prefLayer = planRule && S.layers.includes(planRule.layer) ? planRule.layer : 0;
  const asked = planRule && planRule.strict && prefLayer ? [prefLayer] : o.layers && Array.isArray(o.layers[net]) ? o.layers[net].map(Number) : S.layers;
  const lay = S.layers.filter((L) => asked.includes(L));
  if (!lay.length && S.copper.length > 2) throw new InputError(`网络 ${net} 指定的层 ${asked.join('、')} 都没有开放走线`);
  const baseVia = mA >= 500 ? S.p.cost.viaHighCurrent : S.p.cost.via;
  const isSens = o.sensitive.has(net);
  const isPower = o.power.has(net);
  const baseTee = S.isGround(net) ? 0 : (isPower ? S.p.cost.teePower : S.p.cost.tee);
  const teeCost = isSens ? baseTee / S.p.cost.sensitiveWeight : baseTee;
  const waypoints = planRule ? planRule.waypoints : [];
  return {
    net, w, wn: !inherited && wn < w ? wn : null, mA, power: isPower, sensitive: isSens,
    layers: lay.length ? lay : S.layers,
    planeCost: S.planes.has(net) && !S.isGround(net) ? S.p.cost.plane : 0,
    prefLayer,
    strictLayer: Boolean(planRule && planRule.strict && prefLayer),
    layerEntryCost: buildLayerEntryCost(S, net, prefLayer),
    maxVias: planRule && planRule.maxVias !== null ? planRule.maxVias : null,
    waypoints,
    hasWaypoints: waypoints.length > 0,
    order: planRule && planRule.order !== null ? planRule.order : null,
    chains: planChains,
    hasChains: planChains.length > 0,
    segRule: null,
    viaCost: isSens ? baseVia / S.p.cost.sensitiveWeight : baseVia,
    teeCost,
    own: S.ownBlocks(net),
    ownConn: S.ownConnectors(net)
  };
}

/** 网络 net 的焊盘中心的半周长（估计长度）。 */
function hpwl(S, net) {
  const pts = S.ctx.pads.filter((p) => p.net === net).map((p) => p.at);
  if (!pts.length) return 0;
  const r = G.rectOfPoints(pts);
  return (r.x2 - r.x1) + (r.y2 - r.y1);
}

/** 构造在网格上靠近经过点 wp 的合法目标格点集合（就近取合法格点，避开禁布区与硬避让区）。 */
function snapWaypointTargets(S, info, wp, mode, avoid, masks) {
  const g = S.grid;
  const code = S.codeOf(info.net);
  const ground = S.isGround(info.net);
  const wEntry = S.width(info.w);
  const tab = mode === 'negotiate' ? wEntry.fixed : wEntry.live;
  const respectLive = mode === 'negotiate' && !!info.respectLive;
  const liveTab = wEntry.live;
  const hardAvoid = masks.hardAvoidTrack || null;
  const avoidTrack = avoid && avoid.track ? avoid.track : null;
  const ci = Math.round(wp[0] / g.step);
  const cj = Math.round(wp[1] / g.step);
  const targets = new Map();
  let box = null;
  const maxR = Math.max(4, Math.ceil(35 / g.step));

  for (let rad = 0; rad <= maxR; rad += 1) {
    const foundBefore = targets.size;
    for (let dj = -rad; dj <= rad; dj += 1) {
      for (let di = -rad; di <= rad; di += 1) {
        if (Math.max(Math.abs(di), Math.abs(dj)) !== rad) continue;
        const ii = ci + di;
        const jj = cj + dj;
        if (!g.inBounds(ii, jj)) continue;
        const c = g.cell(ii, jj);
        const pt = [ii * g.step, jj * g.step];
        const dWp = G.dist(pt, wp);
        for (const L of info.layers) {
          const k = g.off(L) + c;
          if (!passable(tab[k], code, ground)) continue;
          if (respectLive && !passable(liveTab[k], code, ground)) continue;
          if (hardAvoid && hardAvoid[k]) continue;
          if (avoidTrack && avoidTrack.has(k)) continue;
          const layerBias = info.prefLayer && L !== info.prefLayer ? 15 : 0;
          targets.set(`${L}:${c}`, { mask: 0xff, cost: dWp + layerBias, stub: null, pad: null, island: 0, at: pt });
          box = box
            ? { i1: Math.min(box.i1, ii), i2: Math.max(box.i2, ii), j1: Math.min(box.j1, jj), j2: Math.max(box.j2, jj) }
            : { i1: ii, i2: ii, j1: jj, j2: jj };
        }
      }
    }
    // 找到最近合法环后再多放宽 1 环（增加进出方向余地），随即停止
    if (foundBefore > 0) break;
  }
  return { targets, boxes: box ? [box] : [] };
}

/** 构造链段避让集：禁止当前链段在起止焊盘外接触本网络已布的其他铜或其他焊盘。 */
function buildChainForbidAvoid(S, net, pending, allowPadIds, w, baseAvoid = null) {
  const g = S.grid;
  const wKey = Math.round(w * 1000) / 1000;
  S.width(wKey);
  const track = new Set(baseAvoid && baseAvoid.track ? baseAvoid.track : []);
  const via = new Set(baseAvoid && baseAvoid.via ? baseAvoid.via : []);

  const allowRects = S.ctx.pads
    .filter((p) => p.net === net && allowPadIds.has(`${p.ref}.${p.num}`))
    .map((p) => G.expandRect(p.rect, w / 2 + 1));
  const inAllowed = (c) => {
    const pt = g.xy(c);
    return allowRects.some((r) => G.pointInRect(pt, r, 0));
  };

  // 已布的工具铜（pending）
  const pendObs = S.copperObs(net, pending);
  // 同网络的其他焊盘（不能借道其他焊盘造成旁路）
  const otherPadObs = S.fixedObs.filter((o) => o.kind === 'pad' && o.net === net && !allowPadIds.has(`${o.ref}.${o.num}`));
  const forbidObs = [...pendObs, ...otherPadObs];
  const R = S.clearance + w / 2;
  const Rv = S.clearance + S.via.D / 2;
  for (const o of forbidObs) {
    for (const L of o.layers) {
      if (!g.has(L)) continue;
      const off = g.off(L);
      g.forEachNear(o.shape, R + 0.5, (c) => {
        if (!inAllowed(c)) track.add(off + c);
      });
    }
    g.forEachNear(o.shape, Rv + 0.5, (c) => {
      if (!inAllowed(c)) via.add(c);
    });
  }
  return { track, via };
}

/** 合并两段搜索结果（经过点分段接力用）。 */
function mergeLegResults(S, P, legs, pinPoints, sameNetByLayer) {
  const tracks = [];
  const vias = [];
  const necks = [];
  const diagExceptions = [];
  let length = 0;
  for (let li = 0; li < legs.length; li += 1) {
    const pieces = buildPieces(S, P, legs[li], { sameNetByLayer, pinPoints });
    tracks.push(...pieces.tracks);
    vias.push(...pieces.vias);
    necks.push(...pieces.necks);
    diagExceptions.push(...(pieces.diagExceptions || []));
    length += pieces.length;
  }
  const first = tracks.length ? tracks[0].points[0] : S.grid.xy(legs[0].nodes[0].c);
  const lastT = tracks[tracks.length - 1];
  const last = lastT ? lastT.points[lastT.points.length - 1] : S.grid.xy(legs.at(-1).nodes.at(-1).c);
  return { tracks, vias, necks, diagExceptions, length: r3(length), start: first, end: last };
}

/** 连接指定的源岛与目标岛集合（支持 negotiate / strict / soft、经过点、规划软硬约束、maxVias）。 */
function connectExplicit(S, info, copper, sourceGroup, targetGroups, mode, neckAll, opts = {}) {
  const net = info.net;
  const useFixed = mode === 'negotiate';
  const avoid = opts.avoid || null;
  const padOnly = Boolean(opts.padOnly);
  const waypoints = Array.isArray(opts.waypoints) ? opts.waypoints : [];
  const usedVias = Number(opts.usedVias) || 0;
  const masks = S.planMasksFor(net, info.w, info.segRule || null);
  const arms = S.arms(copper);
  const base = {
    net, w: info.w, wn: info.wn, layers: info.layers, arms, neckAll, teeCost: info.teeCost,
    useFixed, padOnly, allowBusy: info.allowBusy,
    hardAvoidTrack: masks.hardAvoidTrack || null,
    avoidTrack: avoid && avoid.track ? avoid.track : null,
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
  const planeCost = targetGroups.some(hasPlane) ? info.planeCost : 0;
  if (!sources.length || (!targets.size && !planeCost)) return { ok: false, reason: !sources.length ? 'no-source' : 'no-target', expanded: 0, wpIssues: [] };

  const baseP = {
    net, code: S.codeOf(net), ground: S.isGround(net), w: info.w, layers: info.layers,
    allowVia: info.layers.length > 1,
    viaCost: info.viaCost, planeCost, sensitive: info.sensitive, own: info.own, ownConn: info.ownConn,
    prefLayer: info.prefLayer || 0, layerEntryCost: info.layerEntryCost || null,
    maxVias: info.maxVias !== undefined ? info.maxVias : null,
    usedVias,
    corridorMask: masks.corridorMask || null,
    softAvoidMask: masks.softAvoidMask || null,
    hardAvoidTrack: masks.hardAvoidTrack || null,
    hardAvoidVia: masks.hardAvoidVia || null,
    vias: copper.filter((o) => o.kind === 'via'),
    respectLive: Boolean(info.respectLive),
    ...(info.limit ? { limit: info.limit } : {}),
    mode, diagMax: S.p.diagMax, avoid
  };
  const sameNetByLayer = segsByLayer(copper);

  // 无经过点：直接单次 A*
  if (!waypoints.length) {
    const P = { ...baseP, sources, targets, boxes };
    const res = search(S, P);
    if (!res.ok) return { ok: false, reason: res.aborted ? 'limit' : 'blocked', expanded: res.expanded, wpIssues: [] };
    const pieces = buildPieces(S, P, res, { sameNetByLayer });
    return { ok: true, pieces, island: res.target.island, cost: res.cost, expanded: res.expanded, wpIssues: [], pinPoints: [] };
  }

  // 有经过点：按顺序分段接力寻路；若某个经过点落禁布区/不可达，记入 wpIssues 并跳过继续连接目标
  const legs = [];
  const wpIssues = [];
  const pinPoints = [];
  let curSources = sources;
  let totalExpanded = 0;
  let totalCost = 0;
  let viasSoFar = usedVias;

  for (const wp of waypoints) {
    const snapped = snapWaypointTargets(S, info, wp, mode, avoid, masks);
    if (!snapped.targets.size) {
      wpIssues.push(`经过点 (${r1(wp[0])}, ${r1(wp[1])}) 落在禁布区、硬避让区或障碍内，无合法格点`);
      continue;
    }
    const legP = { ...baseP, planeCost: 0, usedVias: viasSoFar, sources: curSources, targets: snapped.targets, boxes: snapped.boxes };
    const legRes = search(S, legP);
    totalExpanded += legRes.expanded;
    if (!legRes.ok) {
      wpIssues.push(`经过点 (${r1(wp[0])}, ${r1(wp[1])}) 在当前约束下无法到达`);
      continue;
    }
    legs.push(legRes);
    totalCost += legRes.cost;
    const endNode = legRes.nodes[legRes.nodes.length - 1];
    const endPt = S.grid.xy(endNode.c);
    pinPoints.push(endPt);
    for (let k = 1; k < legRes.nodes.length; k += 1) if (legRes.nodes[k].L !== legRes.nodes[k - 1].L) viasSoFar += 1;
    // 下段从到达格点出发，方向限制在到达方向 ±45° 内，避免产生 90° 拐角
    const d = endNode.d;
    const nextMask = d >= 0 && d < 8 ? ((1 << d) | (1 << ((d + 1) & 7)) | (1 << ((d + 7) & 7))) : 0xff;
    curSources = [{ L: endNode.L, c: endNode.c, mask: nextMask, cost: 0, stub: null, at: endPt }];
  }

  // 最后一段：从最后一个经过点（或原起点）连到目标岛
  const finalP = { ...baseP, usedVias: viasSoFar, sources: curSources, targets, boxes };
  const finalRes = search(S, finalP);
  totalExpanded += finalRes.expanded;
  if (!finalRes.ok) {
    // 若通过经过点后无法到达终点，尝试跳过经过点直连兜底（若非硬层冲突）并报告未经过
    if (legs.length > 0) {
      const fbP = { ...baseP, sources, targets, boxes };
      const fbRes = search(S, fbP);
      totalExpanded += fbRes.expanded;
      if (fbRes.ok) {
        const pieces = buildPieces(S, fbP, fbRes, { sameNetByLayer });
        wpIssues.push('经过规划经过点后无法连到终点，已改为直连');
        return { ok: true, pieces, island: fbRes.target.island, cost: fbRes.cost, expanded: totalExpanded, wpIssues, pinPoints: [] };
      }
    }
    return { ok: false, reason: finalRes.aborted ? 'limit' : 'blocked', expanded: totalExpanded, wpIssues };
  }
  legs.push(finalRes);
  totalCost += finalRes.cost;
  const pieces = mergeLegResults(S, baseP, legs, pinPoints, sameNetByLayer);
  return { ok: true, pieces, island: finalRes.target.island, cost: totalCost, expanded: totalExpanded, wpIssues, pinPoints };
}

/** 从树出发连一个岛（常规网络，支持经过点）。 */
function connect(S, info, pending, mode, neckAll, avoid = null, opts = {}) {
  const net = info.net;
  const copper = S.netCopper(net, S.copperObs(net, pending));
  const groups = islandsOf(copper, info.region);
  if (groups.length < 2) return { done: true };
  // 已经接到内层整层铜的岛不再往外连，由还没接上的岛去找它或就近打孔。
  let tree = groups.find((g) => !hasPlane(g));
  let rest = groups.filter((g) => g !== tree);
  const wps = Array.isArray(opts.waypoints) ? opts.waypoints : [];
  // 有经过点时，优先把离第一个经过点最近的岛作起点，离最后一个经过点最近的岛作首选目标，避免折返
  if (wps.length > 0 && groups.length >= 2) {
    const islDist = (isl, p) => Math.min(...isl.filter((o) => o.kind === 'pad').map((o) => G.dist(o.center || o.shape.points[0], p)));
    let bestSrc = 0; let bestSD = Infinity;
    groups.forEach((g, idx) => { const d = islDist(g, wps[0]); if (d < bestSD - 1e-6) { bestSD = d; bestSrc = idx; } });
    tree = groups[bestSrc];
    rest = groups.filter((_, idx) => idx !== bestSrc);
    if (rest.length > 1) {
      let bestTgt = 0; let bestTD = Infinity;
      rest.forEach((g, idx) => { const d = islDist(g, wps[wps.length - 1]); if (d < bestTD - 1e-6) { bestTD = d; bestTgt = idx; } });
      rest = [rest[bestTgt]];
    }
  }
  const r = connectExplicit(S, info, copper, tree, rest, mode, neckAll, { avoid, waypoints: wps, usedVias: pending.vias.length });
  return { ...r, tree, rest };
}

/** 布一个网络（全有或全无；支持 chains 连接顺序与 waypoints 经过点）。 */
function routeNet(S, info, mode, avoid = null, routeMeta = null) {
  const pending = { tracks: [], vias: [] };
  const necks = [];
  const conns = [];
  const diagExceptions = [];
  const pinPoints = [];
  let expanded = 0;

  // 若网络声明了连接顺序（chains），先按链逐段做“焊盘到焊盘”连接，再连接其余非链焊盘
  if (info.chains && info.chains.length > 0) {
    const net = info.net;
    const allFixed = S.fixedObs.filter((o) => o.net === net && o.kind === 'pad');
    const padObsById = new Map(allFixed.map((o) => [`${o.ref}.${o.num}`, o]));
    const routedSegKeys = new Set();

    for (const ch of info.chains) {
      const segIssues = [];
      let segCostMil = 0;
      for (const seg of ch.segments) {
        const edgeKey = seg.fromId < seg.toId ? `${seg.fromId}|${seg.toId}` : `${seg.toId}|${seg.fromId}`;
        if (routedSegKeys.has(edgeKey)) continue;
        const fromObs = padObsById.get(seg.fromId);
        const toObs = padObsById.get(seg.toId);
        if (!fromObs || !toObs) continue;

        const segPref = S.layers.includes(seg.layer) ? seg.layer : info.prefLayer;
        const segLayers = seg.strict && S.layers.includes(seg.layer) ? [seg.layer] : info.layers;
        const segInfo = {
          ...info,
          w: seg.width,
          wn: seg.width > info.w ? (info.wn || info.w) : info.wn,
          layers: segLayers,
          prefLayer: segPref,
          layerEntryCost: buildLayerEntryCost(S, net, segPref),
          maxVias: seg.maxVias !== null ? seg.maxVias : info.maxVias,
          segRule: seg
        };
        const forbid = buildChainForbidAvoid(S, net, pending, new Set([seg.fromId, seg.toId]), segInfo.w, avoid);
        const copper = S.netCopper(net, S.copperObs(net, pending));
        let r = connectExplicit(S, segInfo, copper, [fromObs], [[toObs]], mode, false, {
          avoid: forbid, padOnly: true, waypoints: seg.waypoints, usedVias: pending.vias.length
        });
        if (!r.ok && (segInfo.wn || mode === 'strict')) {
          expanded += r.expanded || 0;
          r = connectExplicit(S, segInfo, copper, [fromObs], [[toObs]], mode, true, {
            avoid: forbid, padOnly: true, waypoints: seg.waypoints, usedVias: pending.vias.length
          });
        }
        expanded += r.expanded || 0;
        if (r.wpIssues && r.wpIssues.length) segIssues.push(...r.wpIssues.map((x) => `段 ${seg.fromId}→${seg.toId}：${x}`));
        if (!r.ok) {
          const isStrict = Boolean(ch.strict || seg.strict);
          if (isStrict) {
            segIssues.push(`段 ${seg.fromId}→${seg.toId} 在硬约束下无法按链直连（strict: true，留空）`);
            if (routeMeta) {
              routeMeta.chainResults[ch.id] = { segmentIssues: segIssues, cost_mil: segCostMil };
            }
            return { ok: false, pending, necks, conns, diagExceptions, reason: 'chain-strict', expanded, pinPoints };
          }
          segIssues.push(`段 ${seg.fromId}→${seg.toId} 无法按链直连，改为工具自由连接`);
          continue;
        }
        routedSegKeys.add(edgeKey);
        pending.tracks.push(...r.pieces.tracks);
        pending.vias.push(...r.pieces.vias);
        necks.push(...r.pieces.necks.map((n) => ({ net, ...n })));
        diagExceptions.push(...(r.pieces.diagExceptions || []));
        if (r.pinPoints && r.pinPoints.length) pinPoints.push(...r.pinPoints);
        const man = G.manhattan(r.pieces.start, r.pieces.end);
        conns.push({ from: r.pieces.start, to: r.pieces.end, length: r.pieces.length, vias: r.pieces.vias.length, manhattan: r1(man), ratio: man > 1e-9 ? r3(r.pieces.length / man) : null });
      }
      if (routeMeta) {
        routeMeta.chainResults[ch.id] = { segmentIssues: segIssues, cost_mil: r1(segCostMil) };
      }
    }
  }

  // 连接其余未连上的岛（或非链网络的全部岛）；有网络级 waypoints 时在第一段使用
  let usedNetWaypoints = false;
  for (let guard = 0; guard < 500; guard += 1) {
    const wps = (!usedNetWaypoints && info.waypoints && info.waypoints.length) ? info.waypoints : [];
    let r = connect(S, info, pending, mode, false, avoid, { waypoints: wps });
    if (r.done) return { ok: true, pending, necks, conns, diagExceptions, already: conns.length === 0, expanded, pinPoints };
    if (!r.ok && (info.wn || mode === 'strict')) {
      expanded += r.expanded || 0;
      r = connect(S, info, pending, mode, true, avoid, { waypoints: wps });
    }
    // 只有常规引出和收窄都接不上，才放开已接线的窄焊盘。
    if (!r.ok && info.wn && [...r.tree, ...r.rest.flat()].some((x) => x.kind === 'pad' && Math.min(x.w, x.h) < info.w)) {
      expanded += r.expanded || 0;
      r = connect(S, { ...info, allowBusy: true }, pending, mode, true, avoid, { waypoints: wps });
    }
    // 全宽的线走不到能打孔的地方，就整段用收窄宽度就近接内层。
    if (!r.ok && info.planeCost && info.wn) {
      expanded += r.expanded || 0;
      r = connect(S, { ...info, w: info.wn, wn: null }, pending, mode, false, avoid);
    }
    expanded += r.expanded || 0;
    if (wps.length) {
      usedNetWaypoints = true;
      if (routeMeta && r.wpIssues && r.wpIssues.length) {
        routeMeta.waypointIssues[info.net] = r.wpIssues;
      }
    }
    if (!r.ok) return { ok: false, pending, necks, conns, diagExceptions, reason: r.reason, expanded, pinPoints };
    pending.tracks.push(...r.pieces.tracks);
    pending.vias.push(...r.pieces.vias);
    necks.push(...r.pieces.necks.map((n) => ({ net: info.net, ...n })));
    diagExceptions.push(...(r.pieces.diagExceptions || []));
    if (r.pinPoints && r.pinPoints.length) pinPoints.push(...r.pinPoints);
    const man = G.manhattan(r.pieces.start, r.pieces.end);
    conns.push({ from: r.pieces.start, to: r.pieces.end, length: r.pieces.length, vias: r.pieces.vias.length, manhattan: r1(man), ratio: man > 1e-9 ? r3(r.pieces.length / man) : null });
  }
  return { ok: false, pending, necks, conns, diagExceptions, reason: 'loop', expanded, pinPoints };
}

/** 软搜索的走线压到了哪些网络的工具铜（拆线重布的候选）。 */
function blockersOf(S, net, pending, allowedSet = null) {
  const hit = new Set();
  for (const t of pending.tracks) {
    for (let i = 1; i < t.points.length; i += 1) {
      for (const v of S.check(net, t.layer, t.points[i - 1], t.points[i], t.width)) {
        if (v.obstacle.auto && v.obstacle.net !== net && (!allowedSet || allowedSet.has(v.obstacle.net))) hit.add(v.obstacle.net);
      }
    }
  }
  for (const v of pending.vias) {
    for (const x of S.checkVia(net, v.at)) {
      if (x.obstacle.auto && x.obstacle.net !== net && (!allowedSet || allowedSet.has(x.obstacle.net))) hit.add(x.obstacle.net);
    }
  }
  return [...hit].sort(byName);
}

/** 复核一个网络的工具铜：返回违规说明（空数组表示通过）。 */
function verifyNet(S, net) {
  const cu = S.auto.get(net);
  if (!cu) return [];
  const bad = [];
  for (const t of cu.tracks) {
    for (let i = 1; i < t.points.length; i += 1) {
      for (const v of S.check(net, t.layer, t.points[i - 1], t.points[i], t.width)) {
        bad.push(`层 ${t.layer} (${t.points[i - 1].join(', ')})→(${t.points[i].join(', ')}) 宽 ${t.width}：离 ${v.obstacle.id}${v.obstacle.net ? `（${v.obstacle.net}）` : ''} ${r1(v.distance)} mil`);
      }
    }
  }
  for (const v of cu.vias) for (const x of S.checkVia(net, v.at)) bad.push(`过孔 (${v.at.join(', ')})：离 ${x.obstacle.id}${x.obstacle.net ? `（${x.obstacle.net}）` : ''} ${r1(x.distance)} mil`);
  const close = S.closeHoles(S.netCopper(net));
  if (close) bad.push(`过孔 (${close[0].shape.c.join(', ')})：离同网络的孔 (${close[1].shape.c.join(', ')}) 太近`);
  return bad;
}

/** 旁边打不下扇出过孔、铺铜也没流到的接地焊盘，沿各层走到能打孔的地方接内层整层地，近处有接好的地孔就共用。soft 时允许压到别的走线，由调用者拆开重布。 */
function reachGround(S, info, pads, mode, keep = []) {
  const copper = S.netCopper(info.net);
  const inner = S.planes.get(info.net), islands = islandsOf(copper);
  const own = islands.filter((isl) => isl.some((o) => o.kind === 'pad' && pads.some((q) => q.ref === o.ref && q.num === o.num && G.dist(q.at, o.center) < 0.01)));
  const grounded = islands.filter((isl) => !own.includes(isl) && isl.some((o) => o.layers.some((L) => inner.includes(L))));
  const tries = [[info, false], [{ ...info, allowBusy: true }, true], ...(info.wn ? [[{ ...info, w: info.wn, wn: null }, true]] : [])];
  for (const [inf, neckAll] of tries) {
    const sets = keep.map((n) => S.avoidSetsFor(n, inf.w)).filter(Boolean);
    const avoid = sets.length ? { track: new Set(sets.flatMap((x) => [...x.track])), via: new Set(sets.flatMap((x) => [...x.via])) } : null;
    const r = connectExplicit(S, inf, copper, own.flat(), [...grounded, S.planeObs(info.net)], mode, neckAll, { avoid });
    if (r.ok) return { tracks: r.pieces.tracks.map((t) => ({ ...t, kind: 'fanout' })), vias: r.pieces.vias.map((v) => ({ ...v, kind: 'fanout' })) };
  }
  return null;
}

/** 检查协商池中哪些网络之间存在真实几何冲突，并返回每网冲突计数及需累加历史代价的冲突几何体。 */
function findNegotiationConflicts(S, activeNets) {
  const activeSet = new Set(activeNets);
  const conflictCounts = new Map();
  const pairSeen = new Set();
  const clashShapes = [];
  const bumpPair = (a, b) => {
    const key = a < b ? `${a}|${b}` : `${b}|${a}`;
    if (pairSeen.has(key)) return;
    pairSeen.add(key);
    conflictCounts.set(a, (conflictCounts.get(a) || 0) + 1);
    if (b && activeSet.has(b)) conflictCounts.set(b, (conflictCounts.get(b) || 0) + 1);
  };
  for (const net of activeNets) {
    const cu = S.auto.get(net);
    if (!cu) continue;
    for (const t of cu.tracks) {
      for (let i = 1; i < t.points.length; i += 1) {
        const a = t.points[i - 1]; const b = t.points[i];
        if (G.dist(a, b) < 1e-6) continue;
        const viols = S.check(net, t.layer, a, b, t.width);
        if (!viols.length) continue;
        const shape = { type: 'seg', a, b, w: t.width };
        for (const v of viols) {
          const other = v.obstacle && v.obstacle.auto ? v.obstacle.net : null;
          if (other && other !== net) {
            bumpPair(net, other);
            clashShapes.push({ shape, layers: [t.layer], radius: S.clearance + t.width / 2 });
            if (v.obstacle.shape) clashShapes.push({ shape: v.obstacle.shape, layers: v.obstacle.layers || [t.layer], radius: S.clearance + (v.obstacle.width || t.width) / 2 });
          } else {
            conflictCounts.set(net, (conflictCounts.get(net) || 0) + 1);
            clashShapes.push({ shape, layers: [t.layer], radius: S.clearance + t.width / 2 });
          }
        }
      }
    }
    for (const v of cu.vias) {
      const viols = S.checkVia(net, v.at);
      if (!viols.length) continue;
      const shape = { type: 'circle', c: v.at, r: S.via.D / 2 };
      for (const x of viols) {
        const other = x.obstacle && x.obstacle.auto ? x.obstacle.net : null;
        if (other && other !== net) {
          bumpPair(net, other);
          clashShapes.push({ shape, layers: S.copper, radius: S.clearance + S.via.D / 2 });
          if (x.obstacle.shape) clashShapes.push({ shape: x.obstacle.shape, layers: x.obstacle.layers || S.copper, radius: S.clearance + S.via.D / 2 });
        } else {
          conflictCounts.set(net, (conflictCounts.get(net) || 0) + 1);
          clashShapes.push({ shape, layers: S.copper, radius: S.clearance + S.via.D / 2 });
        }
      }
    }
  }
  return { conflictCounts, clashShapes };
}

/** 快速检查单个网络当前是否仍与其他铜存在冲突。 */
function netStillConflicting(S, net) {
  return verifyNet(S, net).length > 0;
}

/** 输出设计里的 90° 及更小拐角（只数至少一条臂是工具走线的拐点；拐点在同网络焊盘里的豁免）。 */
function sharpCorners(design, pads, autoFrom) {
  const tracks = design.pcb.tracks || [];
  const S0 = new Map();
  tracks.forEach((t, ti) => {
    for (let i = 1; i < t.points.length; i += 1) {
      const a = t.points[i - 1]; const b = t.points[i];
      if (G.dist(a, b) < 1e-9) continue;
      for (const [p, q] of [[a, b], [b, a]]) {
        const k = `${t.net}|${t.layer}|${p[0].toFixed(3)},${p[1].toFixed(3)}`;
        if (!S0.has(k)) S0.set(k, []);
        S0.get(k).push({ p, q, net: t.net, layer: t.layer, auto: ti >= autoFrom });
      }
    }
  });
  let n = 0;
  for (const arms of S0.values()) {
    if (arms.length !== 2 || !arms.some((a) => a.auto)) continue;
    const ang = G.cornerAngle(arms[0].q, arms[0].p, arms[1].q);
    if (ang === null || ang > 91) continue;
    const [net, layer] = [arms[0].net, arms[0].layer];
    if (pads.some((p) => p.net === net && p.layers.includes(layer) && G.pointInRect(arms[0].p, p.rect, 0.01))) continue;
    n += 1;
  }
  return n;
}

function standaloneTry(design, geometry, opts) {
  return (edit) => {
    if (!edit) return null;
    if (edit.file === 'design.json') {
      const d2 = setPath(clone(design), edit.path, edit.value);
      const r2 = routeDesign(d2, geometry, { ...opts, diagnose: false, optimize: false, eliminateVias: false, tryOption: null });
      return r2.ok ? { ok: true } : { ok: false, why: `仍有 ${r2.report.failures.map((f) => f.net).join('、')} 布不通` };
    }
    if (edit.file === 'options' && edit.path.startsWith('layers.')) {
      const layers = { ...(opts.layers || {}), [edit.path.slice(7)]: edit.value };
      const r2 = routeDesign(design, geometry, { ...opts, layers, diagnose: false, optimize: false, eliminateVias: false, tryOption: null });
      return r2.ok ? { ok: true } : { ok: false, why: `仍有 ${r2.report.failures.map((f) => f.net).join('、')} 布不通` };
    }
    return null;
  };
}

/** 按区域剪开某网络的工具走线与过孔：返回留在区域外的铜（用于边界重连）。 */
function clipNetCopperOutsideRect(cu, rect) {
  const keptTracks = [];
  for (const t of cu.tracks) {
    if (!netCopperTouchesRect({ tracks: [t], vias: [] }, rect)) { keptTracks.push(t); continue; }
    let run;
    for (let i = 1; i < t.points.length; i++) {
      for (const [a, b] of clipSegmentOutsideRect(t.points[i - 1], t.points[i], rect)) {
        if (G.dist(a, b) < 1e-6) continue;
        if (!run || G.dist(run.at(-1), a) > 1e-6) {
          run = [a.map(r3)];
          keptTracks.push({ ...t, points: run });
        }
        run.push(b.map(r3));
      }
    }
  }
  const keptVias = cu.vias.filter((v) => !G.pointInRect(v.at, rect, 0));
  return { tracks: keptTracks, vias: keptVias };
}

function netCopperTouchesRect(cu, rect) {
  for (const v of cu.vias) if (G.pointInRect(v.at, rect, 0)) return true;
  for (const t of cu.tracks) {
    const pts = t.points || [];
    for (let i = 1; i < pts.length; i += 1) {
      if (segmentRectClipParam(pts[i - 1], pts[i], rect)) return true;
    }
  }
  return false;
}

function copperSignature(tracks, vias) {
  return JSON.stringify({ tracks, vias });
}

// 仅在一次内部试算的协商阶段使用；不放开后处理、优化或局部重布的端点限制。
const probeHistory = Symbol('probeHistory');

/**
 * 给设计布线。不修改输入。
 */
export function routeDesign(design, geometry, opts = {}) {
  const t0 = Date.now();
  if (!geometry) throw new InputError('wish route 需要 geometry.json（焊盘几何）');
  const p = resolveParams(opts.params);
  if (!(p.grid > 0) || p.grid > 50) throw new InputError(`--grid 要在 0～50 mil 之间，收到 ${p.grid}`);

  const origDesign = clone(design);
  const d = clone(design);
  d.pcb = d.pcb || {};
  d.pcb.tracks = Array.isArray(d.pcb.tracks) ? d.pcb.tracks : [];
  d.pcb.vias = Array.isArray(d.pcb.vias) ? d.pcb.vias : [];
  const W = Number(d.board && d.board.width) || 0; const H = Number(d.board && d.board.height) || 0;
  if (!(W > 0 && H > 0)) throw new InputError('design.json 没有板框尺寸（board.width、board.height）');
  if (!opts.allowLargeBoard && (W > 3937.1 || H > 3937.1)) throw new InputError(`wish route 只处理 100 × 100 mm 以内的板子，这块是 ${r1(G.mil2mm(W))} × ${r1(G.mil2mm(H))} mm`);
  const fourLayers = Number(d.board.layers) === 4;
  if (!fourLayers && Number(d.board.layers || 2) !== 2) throw new InputError(`wish route 只处理两层板和四层板，这块是 ${d.board.layers} 层`);

  const notes = [];
  const initCtx = buildContext({ design: d, geometry });
  const trunks = new Set(d.meta?.wishboard?.trunks || []);
  // 细脚供电需要预留出口。提高换层代价，让干线和相邻信号优先复用通孔或同层绕行。
  if (trunks.size && opts.params?.cost?.via == null && initCtx.pads.some(pad =>
    trunks.has(pad.net) && initCtx.powerUp.has(pad.net) && pad.layers.length === 1 &&
    Math.min(pad.w, pad.h) < declaredWidth(d, pad.net)?.width)) {
    p.cost.via *= 2;
  }

  // ---------------------------------------------------------------- 解析规划文件 route-plan.json
  let compiledPlan = null;
  let planCheckRes = null;
  if (opts.plan) {
    if (opts.plan.entries && opts.plan.netRules && opts.plan.locks) {
      compiledPlan = opts.plan;
    } else {
      planCheckRes = checkRoutePlan(opts.plan, d, geometry, { ctx: initCtx });
      if (!planCheckRes.validInput) {
        const msg = planCheckRes.errors.map((e) => e.message).join('；');
        throw new InputError(`route-plan.json 校验失败：${msg}`);
      }
      compiledPlan = planCheckRes.compiled;
      for (const c of planCheckRes.conflicts) notes.push(`规划冲突提示：${c.message}`);
      for (const w of planCheckRes.warnings) notes.push(`规划提示：${w.message}`);
    }
  }
  const lockSet = compiledPlan ? compiledPlan.locks : new Set();

  // 解析 --only 参数（局部重布：网络列表或区域）
  let onlySpec = null;
  if (opts.only !== undefined && opts.only !== null && String(opts.only).trim() !== '') {
    if (opts.stripTracks) throw new InputError('--only（局部重布）不能与 --strip-tracks 同时使用');
    const rawOnly = opts.only;
    const isArrRect = Array.isArray(rawOnly) && rawOnly.length === 4 && rawOnly.every((x) => typeof x === 'number');
    const rawStr = typeof rawOnly === 'string' ? rawOnly.trim() : '';
    const looksRegion = isArrRect || rawStr.startsWith('@') || rawStr.toLowerCase().startsWith('edge:') || (rawStr.startsWith('[') && rawStr.endsWith(']'));
    if (looksRegion) {
      const reg = parseRegion(rawOnly, { width: W, height: H });
      onlySpec = { mode: 'region', raw: rawOnly, label: reg.label, rect: reg.rect, nets: null };
    } else {
      const list = Array.isArray(rawOnly) ? rawOnly.map((s) => String(s).trim()).filter(Boolean) : rawStr.split(',').map((s) => s.trim()).filter(Boolean);
      if (!list.length) throw new InputError('--only 需要指定网络列表（逗号分隔）或区域（如 @C3:F4）');
      onlySpec = { mode: 'nets', raw: rawOnly, label: list.join(','), rect: null, nets: list };
    }
  }

  // 记录锁定网络在布线前的铜签名，用于最后复核逐字节未变
  if ([...lockSet].some(n => initCtx.isGround(n))) opts = {...opts,fanout:false,stitch:false};
  const lockedBeforeSig = new Map();
  for (const lkNet of lockSet) {
    lockedBeforeSig.set(lkNet, copperSignature(
      d.pcb.tracks.filter((t) => t.net === lkNet),
      d.pcb.vias.filter((v) => v.net === lkNet)
    ));
  }

  if (onlySpec?.mode === 'region') opts = { ...opts, fanout: false, stitch: false };

  // 逐条核对来源指纹（任务 04d1 第 4 节）：
  //   - 手动走线（model / author）是固定障碍，除非 --release 或 --strip-tracks 放开；
  //   - 规划 locks 里的网络（含 tool 来源）也保持逐字节不动，作为固定障碍；
  //   - --only 局部重布模式：未选中的 tool 网络暂存进 movableToolByNet（默认冻结，仅被挤动时才重布）。
  const prov = resolveProvenance(d);
  for (const w of prov.warnings) notes.push(w);
  const prev = d.meta && d.meta.wishboard && d.meta.wishboard.routing && d.meta.wishboard.routing.auto;
  const tdKey = (td) => `${td.net}|${Number(td.layer) || 1}|${r1(Number(td.at[0])).toFixed(1)},${r1(Number(td.at[1])).toFixed(1)}`;
  const releaseSet = new Set(Array.isArray(opts.release) ? opts.release.filter(Boolean) : []);
  const releasedManual = [];
  let keptTrackSources = [];
  let keptViaSources = [];
  // 局部重布模式暂存每个非锁定、非地网络的原 tool 铜（保持原对象以便未挤动网络逐字节回写）
  const movableToolOrig = new Map(); // net -> { tracks: origObj[], vias: origObj[] }
  const origManualTracks = [];
  const origManualVias = [];
  // 交互补线只做快速比较；保存版本和普通 --only 仍计算完整指标。
  const metricOptions = { includeCongestion: false, checkSimplify: opts.repair ? false : undefined };
  let beforeLocalMetrics = null;
  if (onlySpec) {
    beforeLocalMetrics = measureRouting(origDesign, geometry, { ctx: initCtx, ...metricOptions });
  }

  const prevStitchSet = new Set(
    prev && Array.isArray(prev.stitchVias) ? prev.stitchVias : []
  );
  const viaPosKey = (v) => `${v.net}|${r1(Number(v.at[0])).toFixed(1)},${r1(Number(v.at[1])).toFixed(1)}`;

  if (!opts.stripTracks) {
    const keptT = [];
    const keptTSrc = [];
    let removedToolT = 0;
    d.pcb.tracks.forEach((t, ti) => {
      const src = prov.tracks[ti] || 'author';
      if (isManualSource(src)) {
        if (releaseSet.has(t.net) && !lockSet.has(t.net)) {
          releasedManual.push({ kind: 'track', id: trackId(ti), net: t.net || null, source: src });
          return;
        }
        origManualTracks.push(t);
        keptT.push(t);
        keptTSrc.push(src);
        return;
      }
      // tool 来源
      if (lockSet.has(t.net) || opts.keepToolTracks) {
        keptT.push(t);
        keptTSrc.push(src);
        return;
      }
      if (onlySpec) {
        if (initCtx.isGround(t.net)) {
          // 若开启 GND 扇出（默认开启），局部重布前去掉上次工具打的 GND 扇出引线以免占住重布通道，重布完再重打；手动 GND 走线已在前面保留
          if (opts.fanout !== false) { removedToolT += 1; return; }
          keptT.push(t);
          keptTSrc.push(src);
          return;
        }
        if (!movableToolOrig.has(t.net)) movableToolOrig.set(t.net, { tracks: [], vias: [] });
        movableToolOrig.get(t.net).tracks.push(t);
        return;
      }
      removedToolT += 1;
    });
    const keptV = [];
    const keptVSrc = [];
    let removedToolV = 0;
    d.pcb.vias.forEach((v, vi) => {
      const src = prov.vias[vi] || 'author';
      if (isManualSource(src)) {
        if (releaseSet.has(v.net) && !lockSet.has(v.net)) {
          releasedManual.push({ kind: 'via', id: viaId(vi), net: v.net || null, source: src });
          return;
        }
        origManualVias.push(v);
        keptV.push(v);
        keptVSrc.push(src);
        return;
      }
      // tool 来源
      if (lockSet.has(v.net) || opts.keepToolTracks) {
        keptV.push(v);
        keptVSrc.push(src);
        return;
      }
      if (onlySpec) {
        if (initCtx.isGround(v.net)) {
          // 局部重布前去掉上次工具打的 GND 缝合/扇出过孔以免挡住新通道，重布完后再补；手动地过孔已在前面保留
          const isOldStitch = prevStitchSet.has(viaPosKey(v)) || v.purpose === 'stitch' || v.kind === 'stitch';
          if ((opts.stitch && isOldStitch) || (opts.fanout !== false && !isOldStitch)) { removedToolV += 1; return; }
          keptV.push(v);
          keptVSrc.push(src);
          return;
        }
        if (!movableToolOrig.has(v.net)) movableToolOrig.set(v.net, { tracks: [], vias: [] });
        movableToolOrig.get(v.net).vias.push(v);
        return;
      }
      removedToolV += 1;
    });
    d.pcb.tracks = keptT;
    d.pcb.vias = keptV;
    keptTrackSources = keptTSrc;
    keptViaSources = keptVSrc;
    if ((removedToolT > 0 || removedToolV > 0 || onlySpec) && prev && Array.isArray(prev.teardrops) && prev.teardrops.length && d.meta && d.meta.layout && Array.isArray(d.meta.layout.teardrops)) {
      const drop = new Set(prev.teardrops);
      d.meta.layout.teardrops = d.meta.layout.teardrops.filter((td) => lockSet.has(td.net) || !drop.has(tdKey(td)));
    }
    if (removedToolT > 0 || removedToolV > 0) {
      notes.push(`去掉上次工具生成的 ${removedToolT} 条走线、${removedToolV} 个过孔后重布`);
    }
    if (releasedManual.length) {
      notes.push(`--release 放开了 ${releasedManual.length} 条手动走线/过孔：${releasedManual.map((m) => `${m.id}(${m.net},${m.source})`).join('、')}`);
    }
  } else {
    const pads = initCtx.pads;
    const inPad = (v) => {
      const r = (Number(v.diameter) || p.via.diameter) / 2;
      return Array.isArray(v.at) && pads.some((q) => q.net && q.net === v.net && G.pointInRect(v.at, q.rect, -r));
    };
    const keepT = [];
    const keepTSrc = [];
    let keptLockedT = 0;
    d.pcb.tracks.forEach((t, ti) => {
      const src = prov.tracks[ti] || 'author';
      if (lockSet.has(t.net)) {
        keepT.push(t);
        keepTSrc.push(src);
        keptLockedT += 1;
        return;
      }
      if (isManualSource(src)) releasedManual.push({ kind: 'track', id: trackId(ti), net: t.net || null, source: src });
    });
    const keepV = [];
    const keepVSrc = [];
    let keptThermal = 0;
    let keptLockedV = 0;
    d.pcb.vias.forEach((v, vi) => {
      const src = prov.vias[vi] || 'author';
      if (lockSet.has(v.net)) {
        keepV.push(v);
        keepVSrc.push(src);
        keptLockedV += 1;
        return;
      }
      if (inPad(v)) { keepV.push(v); keepVSrc.push(src); keptThermal += 1; }
      else if (isManualSource(src)) releasedManual.push({ kind: 'via', id: viaId(vi), net: v.net || null, source: src });
    });
    notes.push(`--strip-tracks：删掉 ${d.pcb.tracks.length - keepT.length} 条走线、${d.pcb.vias.length - keepV.length} 个过孔，只保留器件位置`
      + (keptThermal ? `；保留 ${keptThermal} 个完全落在同网络焊盘里的过孔（导热过孔属于封装和散热设计，不算走线）` : '')
      + (keptLockedT || keptLockedV ? `；保留锁定网络（locks）的 ${keptLockedT} 条走线、${keptLockedV} 个过孔` : ''));
    d.pcb.tracks = keepT; d.pcb.vias = keepV;
    keptTrackSources = keepTSrc;
    keptViaSources = keepVSrc;
  }

  const fromScratch = !onlySpec && !d.pcb.tracks.length && !d.pcb.vias.length;
  // 旧走线已移除时，它的泪滴声明也失效，按新接头重新生成。
  if ((opts.stripTracks || fromScratch) && Array.isArray(d.meta?.layout?.teardrops)) d.meta.layout.teardrops = d.meta.layout.teardrops.filter(t => lockSet.has(t.net));
  if (d.meta && d.meta.wishboard) delete d.meta.wishboard.routing;
  if (d.pcb.tracks.length || d.pcb.vias.length) {
    d.meta = d.meta || {};
    d.meta.wishboard = d.meta.wishboard || {};
    d.meta.wishboard.routing = { provenance: buildProvenance(d.pcb.tracks, d.pcb.vias, keptTrackSources, keptViaSources) };
  }
  if (!(opts.params && opts.params.diagMax !== undefined)) {
    const lay = d.meta && d.meta.layout;
    const dm = lay && (Number(lay.diagMax) > 0 ? Number(lay.diagMax) : (Number(lay.diagMax_mil) > 0 ? Number(lay.diagMax_mil) : null));
    if (dm) p.diagMax = dm;
  }
  const inputHash = crypto.createHash('sha256').update(JSON.stringify({
    d, geometry, p,
    nets: opts.nets || null, layers: opts.layers || null,
    plan: compiledPlan ? compiledPlan.raw : null,
    only: onlySpec ? onlySpec.label : null,
    fanout: opts.fanout !== false, stitch: !!opts.stitch,
    optimize: opts.optimize !== false, eliminateVias: opts.eliminateVias !== false
  })).digest('hex').slice(0, 16);

  const S = new Space(d, geometry, p, { plan: compiledPlan, repair: opts.repair });
  const ctx = S.ctx;
  const baseTracks = d.pcb.tracks.length; const baseVias = d.pcb.vias.length;
  const pourNets = new Set(ctx.layout.pours.map((x) => x.net));
  const padNets = [...new Set(ctx.pads.map((x) => x.net).filter(Boolean))].sort(byName);
  // 四层板常有单独的模拟地，没给它铺铜就按普通网络拉线。双层板维持原样：地都靠铺铜。
  const poured = (n) => pourNets.has(n) || (S.isGround(n) && !fourLayers);
  let nets = padNets.filter((n) => (!poured(n) || (S.planes.has(n) && !S.isGround(n))) && ctx.pads.filter((x) => x.net === n).length >= 2);
  const skipped = padNets.filter((n) => !nets.includes(n)).map((n) => ({ net: n, why: S.isGround(n) && poured(n) ? `地网络：不走线，靠${S.planes.has(n) ? '内层整层地和' : ''}两面地铜（meta.layout.pours）连通，布线器只打扇出过孔` : pourNets.has(n) ? '声明了铺铜（meta.layout.pours）' : '只有一个焊盘' }));
  if (opts.nets && opts.nets.length) {
    const unknown = opts.nets.filter((n) => !padNets.includes(n));
    if (unknown.length) throw new InputError(`--nets 里的网络在设计中不存在：${unknown.join('、')}；有：${padNets.join('、')}`);
    const notRoutable = opts.nets.filter((n) => !nets.includes(n));
    if (notRoutable.length) notes.push(`这些网络不走线：${notRoutable.join('、')}（地网络或声明了铺铜）`);
    nets = nets.filter((n) => opts.nets.includes(n));
  }
  if (onlySpec && onlySpec.mode === 'nets') {
    const unknown = onlySpec.nets.filter((n) => !padNets.includes(n));
    if (unknown.length) throw new InputError(`--only 里的网络在设计中不存在：${unknown.join('、')}；有：${padNets.join('、')}`);
  }
  const explainNetName = opts.explain ? String(opts.explain).trim() : null;
  if (opts.sketch && !explainNetName) throw new InputError('--sketch 需要配合 --explain <网络名> 使用');
  if (explainNetName && !padNets.includes(explainNetName)) {
    throw new InputError(`--explain 指定的网络在设计中不存在：${explainNetName}；有：${padNets.join('、')}`);
  }
  const parsedSketch = opts.sketch
    ? (Array.isArray(opts.sketch) ? opts.sketch : parseSketch(opts.sketch))
    : null;

  const trackW = Number(S.rules.trackWidth);
  const power = new Set([
    ...ctx.powerUp,
    ...ctx.layout.powerPaths.map((x) => x.net),
    ...nets.filter((n) => { const dw = declaredWidth(S.design, n); return dw && dw.width > trackW; })
  ].filter((n) => !S.isGround(n)));
  const sens = new Set(sensitiveNetsOf(ctx).nets);
  const info = new Map(nets.map((n) => [n, netInfo(S, n, { layers: opts.layers, power, sensitive: sens, plan: compiledPlan })]));

  // 显式 plan.order 优先，其次干线优先。各组按电源、敏感网、其余网络排序。
  const orderedAll = [...nets].sort((a, b) => {
    const ia = info.get(a); const ib = info.get(b);
    const oa = ia.order !== null ? ia.order : Infinity;
    const ob = ib.order !== null ? ib.order : Infinity;
    if (oa !== ob) return oa - ob;
    if (trunks.has(a)!==trunks.has(b)) return trunks.has(a) ? -1 : 1;
    if (ia.power !== ib.power) return ia.power ? -1 : 1;
    if (ia.power && ib.power && ia.w !== ib.w) return ib.w - ia.w;
    if (!ia.power && ia.sensitive !== ib.sensitive) return ia.sensitive ? -1 : 1;
    if (!ia.power && !ia.sensitive) {
      const da = hpwl(S, a); const db = hpwl(S, b);
      if (Math.abs(da - db) > 1e-6) return da - db;
    }
    return byName(a, b);
  });

  // 锁定网络直接标 already，不重布
  const ordered = orderedAll.filter((n) => !lockSet.has(n));
  if (!onlySpec && trunks.size) S.reserveNecks(ordered.filter(n => trunks.has(n)).map(n => info.get(n)));
  const rank = new Map(ordered.map((n, i) => [n, i]));

  const results = new Map();
  for (const lk of orderedAll.filter((n) => lockSet.has(n))) {
    results.set(lk, { status: 'already', conns: [], necks: [], diagExceptions: [], locked: true });
  }
  const routeMeta = {
    failedNets: [],
    waypointIssues: {},
    chainResults: {},
    lockBroken: [],
    lockedUnconnected: [],
    planBlocking: new Map()
  };
  const netPinPoints = new Map(); // net -> reached waypoint coordinates
  const ripups = [];
  const ripCount = new Map();
  const reverted = new Set();
  let rounds = 0;
  let expanded = 0;

  const place = (net, r) => {
    if (r.pending.tracks.length || r.pending.vias.length) S.commit(net, r.pending);
    if (r.pinPoints && r.pinPoints.length) netPinPoints.set(net, r.pinPoints);
    results.set(net, { status: r.already ? 'already' : 'routed', conns: r.conns, necks: r.necks, diagExceptions: r.diagExceptions || [] });
  };
  const tryStrict = (net) => {
    S.uncommit(net);
    const r = routeNet(S, info.get(net), 'strict', null, routeMeta);
    expanded += r.expanded;
    if (r.ok) place(net, r);
    return r;
  };
  const snapshot = () => ({ auto: new Map([...S.auto].map(([n, cu]) => [n, { tracks: [...cu.tracks], vias: [...cu.vias] }])), results: new Map(results) });
  const restore = (snap) => {
    S.auto = snap.auto; S.invalidateObs(); S._paintCache.clear(); S.rebuildLive();
    results.clear(); for (const [k, v] of snap.results) results.set(k, v);
  };

  const makeRipHelper = (allowedRipSet = null) => {
    const ripWithBlockers = (net, blockers, depth = 0, priority = [net]) => {
      const prio = [...new Set(priority)].filter((x) => x === net || (results.has(x) && results.get(x).status === 'routed' && (!allowedRipSet || allowedRipSet.has(x))));
      const prioSet = new Set(prio);
      const sorted = [...new Set(blockers)]
        .filter((b) => b !== net && results.has(b) && results.get(b).status === 'routed' && (!allowedRipSet || allowedRipSet.has(b)))
        .sort((a, b) => (rank.get(a) ?? 1e9) - (rank.get(b) ?? 1e9));
      if (!sorted.length || rounds >= p.maxRipup) return false;
      const order = [...prio, ...sorted.filter((b) => !prioSet.has(b))];
      const sig = order.join(',');
      if (reverted.has(sig)) return false;
      reverted.add(sig);
      rounds += 1;
      const snap = snapshot();
      for (const b of sorted) { S.uncommit(b); results.delete(b); }
      for (let oi = 0; oi < order.length; oi += 1) {
        const n = order[oi];
        const r = tryStrict(n);
        if (!r.ok) {
          let extra = [];
          if (depth < 2 && oi > 0 && rounds < p.maxRipup) {
            const track = new Set();
            const via = new Set();
            for (let k = 0; k < oi; k += 1) {
              const av = S.avoidSetsFor(order[k], info.get(n).w);
              if (!av) continue;
              for (const c of av.track) track.add(c);
              for (const c of av.via) via.add(c);
            }
            const softN = routeNet(S, info.get(n), 'soft', { track, via }, null);
            expanded += softN.expanded;
            if (softN.ok) {
              extra = blockersOf(S, n, softN.pending, allowedRipSet).filter((b) => b !== net && !sorted.includes(b) && results.has(b) && results.get(b).status === 'routed');
            }
          }
          restore(snap);
          ripups.push({ round: rounds, net, ripped: sorted, ok: false, why: n === net ? `拆掉以后 ${net} 仍布不通` : `${n} 重布不通，已撤销` });
          if (extra.length && ripWithBlockers(net, [...sorted, ...extra], depth + 1, [...prio, n])) return true;
          return false;
        }
      }
      for (const b of sorted) ripCount.set(b, (ripCount.get(b) || 0) + 1);
      ripups.push({ round: rounds, net, ripped: sorted, ok: true });
      return true;
    };
    const ripTransaction = (net, avoid = null) => {
      const soft = routeNet(S, info.get(net), 'soft', avoid, null);
      expanded += soft.expanded;
      if (!soft.ok) return false;
      const blockers = blockersOf(S, net, soft.pending, allowedRipSet);
      return ripWithBlockers(net, blockers, 0);
    };
    return { ripTransaction };
  };

  /**
   * PathFinder 协商式布线核心（支持全板协商与局部子集协商）：
   *   - Round 1：pFac = 0, hist = 0，各网独立找最佳路径（允许暂时互相重叠）；
   *   - Round 2..maxNeg：检测真实几何冲突，对冲突区域累加历史代价、按几何级数提高 pFac，只拆重有冲突的网络；
   *   - 收敛或到达上限后，对无冲突网络执行后处理（拉直/正交/少弯），对剩余冲突网退回顺序拆线重布。
   */
  const runNegotiation = (activeList, { respectLive = false, priorityNets = null, maxRounds = p.maxNegotiate, hWeightOverride = null } = {}) => {
    const savedNegHW = S.p.negHWeight;
    if (hWeightOverride !== null) S.p.negHWeight = hWeightOverride;
    try {
    const activeSet = new Set(activeList);
    const prioSet = priorityNets ? new Set(priorityNets) : null;
    S.initNegotiation(0, p.historyInc);
    // 预建所有可能用到的线宽占用表
    for (const n of activeList) {
      const inf = info.get(n);
      S.ensurePresentWidth(inf.w);
      if (inf.wn) S.ensurePresentWidth(inf.wn);
      for (const ch of inf.chains || []) {
        for (const seg of ch.segments) S.ensurePresentWidth(seg.width);
      }
    }

    const conflictsByRound = [];
    const negFailed = new Set();
    const fixedBlockedNets = new Set(); // 第 1 轮（仅固定障碍且非展开触顶）就布不通的网络，协商和拆线都无法解决

    // Round 1：所有活跃网络各自走最佳路径（pFac = 0，使用完整 maxExpansions 避免长绕行被截断）
    for (let li = 0; li < activeList.length; li += 1) {
      const net = activeList[li];
      const inf = { ...info.get(net), ...(respectLive ? { respectLive: true } : {}), limit: S.p.maxExpansions };
      const r = routeNet(S, opts[probeHistory] ? { ...inf, allowBusy: true } : inf, 'negotiate', null, routeMeta);
      expanded += r.expanded;
      if (r.ok) {
        if (r.pending.tracks.length || r.pending.vias.length) S.negCommit(net, r.pending);
        if (r.pinPoints && r.pinPoints.length) netPinPoints.set(net, r.pinPoints);
        results.set(net, { status: r.already ? 'already' : 'routed', conns: r.conns, necks: r.necks, diagExceptions: r.diagExceptions || [] });
      } else {
        negFailed.add(net);
        if (r.reason !== 'limit') fixedBlockedNets.add(net);
        results.set(net, { status: 'failed', reason: r.reason, conns: [], necks: [] });
      }
      if (opts.onProgress) opts.onProgress({ pass: 0, net, done: li + 1, total: activeList.length, ok: r.ok, ripRounds: 0, expanded });
    }

    let negRounds = 1;
    let converged = false;
    let lastConflictCounts = new Map();
    let bestConflictCnt = Infinity;
    let staleRounds = 0;

    for (let round = 2; round <= maxRounds; round += 1) {
      const { conflictCounts, clashShapes } = findNegotiationConflicts(S, activeList);
      conflictsByRound.push(conflictCounts.size);
      lastConflictCounts = conflictCounts;
      if (conflictCounts.size === 0) {
        converged = true;
        break;
      }
      if (conflictCounts.size < bestConflictCnt) {
        bestConflictCnt = conflictCounts.size;
        staleRounds = 0;
      } else {
        staleRounds += 1;
      }
      // pFac 已触顶且连续 3 轮冲突网数未下降（或第 7 轮后连续 4 轮停滞）：提前停止协商交由兜底拆线重布
      if ((S.neg.pFac >= p.presentMax - 1e-6 && staleRounds >= 3) || (round >= 7 && staleRounds >= 4)) {
        break;
      }
      negRounds = round;
      S.neg.pFac = round === 2 ? p.presentInit : Math.min(p.presentMax, S.neg.pFac * p.presentGrowth);
      for (const cs of clashShapes) {
        S.negBumpShapeHistory(cs.shape, cs.layers, cs.radius, p.historyInc);
      }
      // 拆重排序：无显式高优先级/低优先级网先让路；同级按冲突数降序（横穿多根信号的单个干扰源先让位！），平局按线宽升序→网络名
      const confList = [...conflictCounts.keys()].sort((a, b) => {
        const pa = prioSet ? (prioSet.has(a) ? 0 : 1) : 0;
        const pb = prioSet ? (prioSet.has(b) ? 0 : 1) : 0;
        if (pa !== pb) return pb - pa; // 非优先网先让位
        const ia = info.get(a); const ib = info.get(b);
        const oa = ia.order !== null ? ia.order : 1e9;
        const ob = ib.order !== null ? ib.order : 1e9;
        if (oa !== ob) return ob - oa; // 大 order（低优先）先让位，让小 order（高优先）保住通道
        const ca = conflictCounts.get(a) || 0;
        const cb = conflictCounts.get(b) || 0;
        if (ca !== cb) return cb - ca;
        if (ia.w !== ib.w) return ia.w - ib.w;
        return byName(a, b);
      });

      for (const net of confList) {
        if (!netStillConflicting(S, net)) continue;
        S.negUncommit(net);
        const inf = respectLive ? { ...info.get(net), respectLive: true } : info.get(net);
        const r = routeNet(S, opts[probeHistory] ? { ...inf, allowBusy: true } : inf, 'negotiate', null, routeMeta);
        expanded += r.expanded;
        if (r.ok) {
          if (r.pending.tracks.length || r.pending.vias.length) S.negCommit(net, r.pending);
          if (r.pinPoints && r.pinPoints.length) netPinPoints.set(net, r.pinPoints);
          results.set(net, { status: r.already ? 'already' : 'routed', conns: r.conns, necks: r.necks, diagExceptions: r.diagExceptions || [] });
          negFailed.delete(net);
        } else {
          negFailed.add(net);
          results.set(net, { status: 'failed', reason: r.reason, conns: [], necks: [] });
        }
      }
    }

    if (!converged) {
      const finalCheck = findNegotiationConflicts(S, activeList);
      conflictsByRound.push(finalCheck.conflictCounts.size);
      lastConflictCounts = finalCheck.conflictCounts;
      converged = finalCheck.conflictCounts.size === 0;
    }

    let historyPeak = 0;
    if (S.neg) {
      const ht = S.neg.histTrack;
      for (let i = 0; i < ht.length; i += 1) if (ht[i] > historyPeak) historyPeak = ht[i];
    }
    S.endNegotiation();

    // 若到达轮数上限仍有未解决的冲突网，把仍有冲突或失败的网络卸下，退回现有顺序拆线重布
    const fallbackNets = [...new Set([...lastConflictCounts.keys(), ...negFailed])].filter((n) => activeSet.has(n)).sort((a, b) => (rank.get(a) ?? 1e9) - (rank.get(b) ?? 1e9));
    for (const fn of fallbackNets) {
      S.auto.delete(fn);
      S._paintCache.delete(fn);
      results.delete(fn);
    }
    S.invalidateObs();
    S.rebuildLive();

    // 对协商已无冲突的网络执行完整后处理（拉直、正交化、少弯拉直）
    for (const net of activeList) {
      if (fallbackNets.includes(net)) continue;
      const cu = S.auto.get(net);
      if (!cu || !cu.tracks.length) continue;
      const saved = { tracks: [...cu.tracks], vias: [...cu.vias] };
      const polished = polishCopper(S, info.get(net), cu, { pinPoints: netPinPoints.get(net) || null });
      S.uncommit(net);
      S.commit(net, { tracks: polished.tracks, vias: polished.vias });
      const bad = verifyNet(S, net);
      const connOk = islandsOf(S.netCopper(net)).length <= 1;
      const inf = info.get(net);
      let chainsOk = true;
      if (inf && inf.hasChains) {
        const fixedT = ((d.pcb && d.pcb.tracks) || []).filter((t) => t.net === net);
        const fixedV = ((d.pcb && d.pcb.vias) || []).filter((v) => v.net === net);
        const candDesign = {
          pcb: {
            tracks: [...fixedT, ...polished.tracks.map((t) => ({ ...t, net }))],
            vias: [...fixedV, ...polished.vias.map((v) => ({ ...v, net }))]
          }
        };
        chainsOk = inf.chains.every((ch) => verifyChainTopology(candDesign, S.ctx, ch).ok);
      }
      if (bad.length || !connOk || !chainsOk) {
        S.uncommit(net);
        S.commit(net, saved);
      } else if (results.has(net)) {
        const curR = results.get(net);
        curR.diagExceptions = polished.diagExceptions;
      }
    }

    // 退回顺序拆线重布处理剩余网络（第 1 轮仅固定障碍就布不通的网络跳过拆线重布）
    const fellBack = fallbackNets.length > 0;
    if (fellBack) {
      const { ripTransaction } = makeRipHelper(activeSet);
      const retryable = fallbackNets.filter((n) => !fixedBlockedNets.has(n));
      for (const fn of fixedBlockedNets) {
        if (!results.has(fn)) results.set(fn, { status: 'failed', reason: 'blocked', conns: [], necks: [] });
      }
      for (let pass = 0; pass < 2; pass += 1) {
        const list = pass === 0 ? retryable : retryable.filter((n) => results.get(n) && results.get(n).status === 'failed');
        for (const net of list) {
          const r = tryStrict(net);
          if (r.ok) continue;
          if (rounds < p.maxRipup && ripTransaction(net)) continue;
          results.set(net, { status: 'failed', reason: r.reason, conns: [], necks: [] });
        }
      }
    }

    return {
      enabled: true,
      rounds: negRounds,
      maxRounds,
      converged: converged && negFailed.size === 0,
      fellBack,
      fallbackNets,
      historyPeak: r1(historyPeak),
      conflictsByRound
    };
    } finally {
      S.p.negHWeight = savedNegHW;
    }
  };

  // ---------------------------------------------------------------- 主执行分支：局部重布（--only） vs 全量布线
  const explicitMaxNeg = opts.params && opts.params.maxNegotiate !== undefined;
  const explicitMaxRip = opts.params && opts.params.maxRipup !== undefined;
  const effectiveMaxNeg = explicitMaxNeg
    ? p.maxNegotiate
    : (explicitMaxRip ? (p.maxRipup <= 0 ? 0 : Math.min(p.maxNegotiate, p.maxRipup * 3)) : p.maxNegotiate);
  let negotiation = { enabled: false, rounds: 0, maxRounds: effectiveMaxNeg, converged: true, fellBack: false, fallbackNets: [], historyPeak: 0, conflictsByRound: [] };
  let localReroute = null;
  let activeForOptAndElim = ordered;
  const untouchedToolNets = new Set(); // --only 模式下逐字节保留原对象的未动工具网络
  const groundPour = ctx.layout.pours.some((x) => S.isGround(x.net));
  const runViaElim = opts.eliminateVias !== undefined ? opts.eliminateVias !== false : opts.optimize !== false;

  // 组装辅助（用于局部重布 compare、消除过孔评估与最终输出）
  const assemble = (untouchedSet = untouchedToolNets) => {
    const out = clone(d);
    const autoT = []; const autoV = [];
    const order = [...ordered, ...[...S.auto.keys()].filter((n) => !ordered.includes(n)).sort(byName)];
    for (const net of order) {
      if (untouchedSet.has(net) && movableToolOrig.has(net)) {
        const origCu = movableToolOrig.get(net);
        for (const t of origCu.tracks) autoT.push({ ...clone(t), kind: 'route' });
        for (const v of origCu.vias) autoV.push({ ...clone(v), kind: 'route' });
        continue;
      }
      const cu = S.auto.get(net);
      if (!cu) continue;
      for (const t of cu.tracks) autoT.push(t.net ? { ...t, kind: 'route' } : { net, layer: t.layer, width: t.width, points: t.points.map((q) => [r3(q[0]), r3(q[1])]), kind: t.kind });
      for (const v of cu.vias) autoV.push(v.net ? { ...v, kind: 'route' } : { net, at: [r3(v.at[0]), r3(v.at[1])], diameter: S.via.D, drill: S.via.drill, kind: v.kind });
    }
    out.pcb.tracks.push(...autoT.map(({ kind, ...t }) => t));
    out.pcb.vias.push(...autoV.map(({ kind, ...v }) => v));
    return { out, autoT, autoV };
  };

  const extractWorseItems = (cmp) => {
    if (!cmp || cmp.verdict !== 'worse') return [];
    const deciding = (cmp.tiers || []).find((t) => t.tier === cmp.decidedByTier);
    const items = deciding ? (deciding.items || []) : (cmp.tiers || []).flatMap((t) => t.items || []);
    return items.filter((it) => it.status === 'worse').map((it) => ({
      key: it.key, label: it.label, a: it.a, b: it.b, delta: it.delta
    }));
  };

  let optimization = { rounds: [], totalImprovements: 0, viasSaved: 0, costSaved: 0, expanded: 0 };
  let viaElimination = { passes: 0, attempted: 0, accepted: [], rejected: [], viasSaved: 0, expanded: 0 };
  let ranLocalPost = false;

  if (onlySpec) {
    // 1. 确定要局部重布的目标网络
    let targetNets;
    let tooBroadWarning = null;
    if (onlySpec.mode === 'nets') {
      targetNets = onlySpec.nets.filter((n) => {
        if (lockSet.has(n)) { notes.push(`网络 ${n} 已在 locks 中锁定，--only 跳过`); return false; }
        return ordered.includes(n);
      });
    } else {
      targetNets = ordered.filter((n) => {
        const cu = movableToolOrig.get(n);
        return cu && netCopperTouchesRect(cu, onlySpec.rect);
      });
      if (orderedAll.length > 0 && targetNets.length / orderedAll.length > 0.4) {
        const pct = Math.round((targetNets.length / orderedAll.length) * 100);
        tooBroadWarning = `按区域重布选中 ${targetNets.length}/${orderedAll.length} 个网络（${pct}% > 40%）：范围太大，比整板重布还慢，建议缩小范围或整板重布`;
        notes.push(tooBroadWarning);
      }
    }
    const targetSet = new Set(targetNets);
    const expandedToWholeNet = [];

    // 先把所有非目标的可动工具网络载入 S.auto（冻结状态）
    const frozenNets = new Set();
    for (const [mNet, mCu] of movableToolOrig.entries()) {
      if (targetSet.has(mNet)) continue;
      if (!ordered.includes(mNet)) {
        untouchedToolNets.add(mNet);
        S.auto.set(mNet, mCu);
        continue;
      }
      frozenNets.add(mNet);
      S.auto.set(mNet, { tracks: mCu.tracks.map((t) => ({ layer: t.layer, width: t.width, points: t.points.map((q) => q.slice()), kind: 'route' })), vias: mCu.vias.map((v) => ({ at: v.at.slice(), kind: 'route' })) });
      results.set(mNet, { status: 'routed', conns: [], necks: [], diagExceptions: [] });
    }
    S.invalidateObs();
    S.rebuildLive();

    const needsPushProbe = (net, r) => {
      if (!r || !r.ok) return true;
      if (!compiledPlan) return false;
      const pr = compiledPlan.netRules.get(net);
      if (!pr) return false;
      if (pr.corridorRects.length && r.pending && r.pending.tracks.length) {
        const totalL = r.pending.tracks.reduce((a, t) => a + G.polylineLength(t.points), 0);
        if (totalL > 50) {
          let inC = 0;
          for (const t of r.pending.tracks) {
            for (let i = 1; i < t.points.length; i += 1) {
              for (const cr of pr.corridorRects) {
                const hit = segmentRectClipParam(t.points[i - 1], t.points[i], cr);
                if (hit) inC += G.dist(t.points[i - 1], t.points[i]) * (hit[1] - hit[0]);
              }
            }
          }
          if (inC / totalL < 0.4) return true;
        }
      }
      if (pr.maxVias !== null && r.pending && r.pending.vias.length > pr.maxVias) return true;
      return false;
    };

    const runLocalOptAndElim = (activeList) => {
      const okNow = ordered.every((n) => results.get(n) && results.get(n).status !== 'failed');
      // 协商第 2 轮起使用加权启发（negHWeight=1.4），带链网络不进 optimizeRoutes；此处对带链活跃网用精确 A*（hWeight=1）复算一次，仅过孔更少或同过孔更短且保持链拓扑时采纳
      if (okNow) {
        for (const net of activeList) {
          const inf = info.get(net);
          if (!inf || !inf.hasChains) continue;
          const oldCu = S.auto.get(net);
          if (!oldCu || !oldCu.vias.length) continue;
          const oldLen = oldCu.tracks.reduce((a, t) => a + G.polylineLength(t.points), 0);
          const oldRes = results.get(net);
          S.uncommit(net);
          const r = routeNet(S, { ...inf, limit: 400_000 }, 'strict', null, null);
          expanded += r.expanded || 0;
          let keepNew = false;
          if (r.ok && r.pending) {
            const newLen = r.pending.tracks.reduce((a, t) => a + G.polylineLength(t.points), 0);
            const better = r.pending.vias.length < oldCu.vias.length
              || (r.pending.vias.length === oldCu.vias.length && newLen < oldLen - 5);
            if (better) {
              S.commit(net, r.pending);
              const bad = verifyNet(S, net);
              const connOk = islandsOf(S.netCopper(net)).length <= 1;
              const fixedT = ((d.pcb && d.pcb.tracks) || []).filter((t) => t.net === net);
              const fixedV = ((d.pcb && d.pcb.vias) || []).filter((v) => v.net === net);
              const candDesign = { pcb: { tracks: [...fixedT, ...r.pending.tracks.map((t) => ({ ...t, net }))], vias: [...fixedV, ...r.pending.vias.map((v) => ({ ...v, net }))] } };
              const chainsOk = inf.chains.every((ch) => verifyChainTopology(candDesign, S.ctx, ch).ok);
              if (!bad.length && connOk && chainsOk) {
                keepNew = true;
                results.set(net, { status: 'routed', conns: r.conns, necks: r.necks, diagExceptions: r.diagExceptions || [] });
              } else {
                S.uncommit(net);
              }
            }
          }
          if (!keepNew) {
            S.commit(net, oldCu);
            if (oldRes) results.set(net, oldRes);
          }
        }
      }
      const opt = (opts.optimize !== false && okNow && p.maxOptRounds > 0 && activeList.length > 0)
        ? optimizeRoutes(S, { ordered: activeList, info, results, islandsOf, maxRounds: Math.min(p.maxOptRounds, 2), fastLocal: true })
        : { rounds: [], totalImprovements: 0, viasSaved: 0, costSaved: 0, expanded: 0 };
      expanded += opt.expanded || 0;
      const elim = (runViaElim && okNow && p.maxViaElimPasses > 0 && activeList.length > 0 && opts.diagnose !== false)
        ? eliminateVias(S, {
          ordered: activeList, info, results, islandsOf,
          assembleDesign: () => assemble(frozenNets),
          geometry,
          routeNetFn: (sp, inf, m) => routeNet(sp, { ...inf, limit: 250_000 }, m, null, null),
          verifyNetFn: verifyNet,
          compiledPlan,
          allowedNets: activeList,
          maxPasses: Math.min(p.maxViaElimPasses, 2)
        })
        : { passes: 0, attempted: 0, accepted: [], rejected: [], viasSaved: 0, expanded: 0 };
      expanded += elim.expanded || 0;
      // 局部重布后若某活跃网络过孔数比重布前增加，尝试按原过孔上限（maxVias = origVias）做一次精确单网重布，避免因局部逆向罚分多打过孔而切碎顶层地平面
      if (okNow) {
        for (const net of activeList) {
          const origCu = movableToolOrig.get(net);
          const curCu = S.auto.get(net);
          if (!origCu || !curCu) continue;
          const origVias = origCu.vias.length;
          if (curCu.vias.length <= origVias) continue;
          const inf = info.get(net);
          if (!inf || inf.hasChains || inf.hasWaypoints) continue;
          const curRes = results.get(net);
          S.uncommit(net);
          const capVias = inf.maxVias !== null ? Math.min(inf.maxVias, origVias) : origVias;
          const r = routeNet(S, { ...inf, maxVias: capVias, limit: 400_000 }, 'strict', null, null);
          expanded += r.expanded || 0;
          let keepCap = false;
          if (r.ok && r.pending && r.pending.vias.length < curCu.vias.length) {
            S.commit(net, r.pending);
            const bad = verifyNet(S, net);
            const connOk = islandsOf(S.netCopper(net)).length <= 1;
            if (!bad.length && connOk) {
              keepCap = true;
              results.set(net, { status: 'routed', conns: r.conns, necks: r.necks, diagExceptions: r.diagExceptions || [] });
            } else {
              S.uncommit(net);
            }
          }
          if (!keepCap) {
            S.commit(net, curCu);
            if (curRes) results.set(net, curRes);
          }
        }
      }
      return { opt, elim };
    };

    const localNegHW = Math.min(p.negHWeight, 1.2);

    const evalLocalCandidate = (curFrozen) => {
      const savedGnd = [];
      for (const [k, v] of S.auto) {
        if (S.isGround(k)) savedGnd.push([k, { tracks: [...v.tracks], vias: [...v.vias] }]);
      }
      if (onlySpec.mode !== 'region' && opts.fanout !== false) fanoutGround(S);
      const b = assemble(curFrozen);
      for (const k of [...S.auto.keys()]) {
        if (S.isGround(k)) { S.auto.delete(k); S._paintCache.delete(k); }
      }
      for (const [k, v] of savedGnd) S.auto.set(k, v);
      if (opts.fanout !== false) { S.invalidateObs(); S.rebuildLive(); }
      if (onlySpec.mode !== 'region' && opts.stitch && groundPour) {
        const beforeV = b.out.pcb.vias.length;
        stitchVias(b.out, geometry);
        const drcC = runDrcLite(b.out, geometry);
        const badV = new Set();
        for (const e of drcC.errors) for (const lab of [e.a, e.b]) { const m = /^via (\d+)/.exec(lab || ''); if (m && Number(m[1]) >= beforeV) badV.add(Number(m[1])); }
        if (badV.size) b.out.pcb.vias = b.out.pcb.vias.filter((_, i) => !badV.has(i));
      }
      const metrics = measureRouting(b.out, geometry, metricOptions);
      const cmp = beforeLocalMetrics ? compareRouting(beforeLocalMetrics, metrics) : null;
      return { metrics, cmp };
    };

    const probeFrozenBlockers = (seedNets, { includeRegionNeighbors = false, maxExtra = 8, maxHops = 2 } = {}) => {
      const counts = new Map();
      const found = new Set();
      let frontier = [...seedNets];
      const savedSoft = S.p.cost.softCross;
      S.p.cost.softCross = Math.min(savedSoft, 80);
      try {
        for (let hop = 0; hop < maxHops && frontier.length > 0; hop += 1) {
          const nextFrontier = [];
          for (const net of frontier) {
            const probe = routeNet(S, { ...info.get(net), limit: 150_000 }, 'soft', null, null);
            expanded += probe.expanded;
            if (!probe.ok) continue;
            const blks = blockersOf(S, net, probe.pending, frozenNets);
            for (const b of blks) {
              if (!activeSet.has(b) && frozenNets.has(b)) {
                counts.set(b, (counts.get(b) || 0) + 1);
                if (!found.has(b)) {
                  found.add(b);
                  nextFrontier.push(b);
                }
              }
            }
          }
          frontier = nextFrontier.slice(0, maxExtra);
        }
      } finally {
        S.p.cost.softCross = savedSoft;
      }
      const picked = [...found]
        .sort((a, b) => ((counts.get(b) || 0) - (counts.get(a) || 0)) || byName(a, b))
        .slice(0, maxExtra);
      if (includeRegionNeighbors && onlySpec.mode === 'region' && picked.length < 4) {
        const expRect = G.expandRect(onlySpec.rect, 80);
        const near = [];
        for (const fNet of frozenNets) {
          if (picked.includes(fNet) || activeSet.has(fNet)) continue;
          const cu = movableToolOrig.get(fNet);
          if (cu && netCopperTouchesRect(cu, expRect)) near.push(fNet);
        }
        near.sort(byName);
        for (const fNet of near.slice(0, Math.max(0, 6 - picked.length))) picked.push(fNet);
      }
      return picked.sort(byName);
    };

    const activeSet = new Set(targetNets);

    const ripped = new Set(targetNets.filter((net) => movableToolOrig.has(net)));
    // 先一次性装入所有区外残段，避免先布的网络侵占后布网络的铜。
    if (onlySpec.mode === 'region') {
      const rect = onlySpec.rect;
      const outside = { size: 1, has: (k) => !G.pointInRect(S.grid.xy(k % S.grid.N), rect, 0.01) };
      for (const net of targetNets) S.commit(net, clipNetCopperOutsideRect(movableToolOrig.get(net), rect));
      // 边界接点不可挪动，无明确规划时先恢复短通道，再绕行较长的干线。
      const lengths = new Map(targetNets.map(net => [net, movableToolOrig.get(net).tracks.reduce((sum,t) =>
        sum + G.polylineLength(t.points), 0)]));
      const reconnect = compiledPlan ? targetNets : [...targetNets].sort((a,b) => lengths.get(a) - lengths.get(b));
      for (const net of reconnect) {
        const rule = info.get(net);
        const r = routeNet(S, { ...rule, region: true }, 'strict', { track: outside, via: outside }, routeMeta);
        expanded += r.expanded;
        if (r.ok && r.pending.tracks.every(t => t.points.every(q => G.pointInRect(q, rect, 0.01))) &&
            r.pending.vias.every(v => G.pointInRect(v.at, rect, 0.01))) {
          S.commit(net, r.pending);
          if (!verifyNet(S, net).length && islandsOf(S.netCopper(net), true).length <= 1) {
            results.set(net, { status: 'routed', conns: r.conns, necks: r.necks, diagExceptions: r.diagExceptions });
            activeSet.delete(net);
            continue;
          }
        }
        S.uncommit(net);
        expandedToWholeNet.push(net);
      }
    }
    const whole = [...activeSet];
    if (whole.length === 1) {
      const net = whole[0];
      const r = tryStrict(net);
      if (!r.ok || needsPushProbe(net, r)) {
        S.uncommit(net);
        results.delete(net);
        const extra = probeFrozenBlockers([net]);
        for (const b of extra) { ripped.add(b); activeSet.add(b); frozenNets.delete(b); }
        const localActiveList = [...activeSet].sort((a, b) => (rank.get(a) ?? 1e9) - (rank.get(b) ?? 1e9));
        for (const n of localActiveList) { S.auto.delete(n); S._paintCache.delete(n); }
        S.invalidateObs();
        S.rebuildLive();
        negotiation = runNegotiation(localActiveList, {
          respectLive: S.auto.size > 0,
          priorityNets: whole,
          maxRounds: Math.max(1, p.maxNegotiate)
        });
      }
    } else if (whole.length > 1) {
      const localActiveList = [...activeSet].sort((a, b) => (rank.get(a) ?? 1e9) - (rank.get(b) ?? 1e9));
      for (const n of localActiveList) { S.auto.delete(n); S._paintCache.delete(n); }
      S.invalidateObs();
      S.rebuildLive();
      negotiation = runNegotiation(localActiveList, {
        respectLive: S.auto.size > 0,
        priorityNets: whole,
        maxRounds: Math.max(1, p.maxNegotiate)
      });
      // 若有目标网因冻结网阻挡而布不通或规划未满足，探测挡路冻结网一起拉入协商
      const needPush = whole.filter((n) => {
        const r = results.get(n);
        if (!r || r.status === 'failed') return true;
        const cu = S.auto.get(n);
        return cu ? needsPushProbe(n, { ok: true, pending: cu }) : false;
      });
      if (needPush.length > 0 && frozenNets.size > 0) {
        const snapBeforePush = snapshot();
        for (const n of localActiveList) { S.auto.delete(n); S._paintCache.delete(n); }
        S.invalidateObs();
        S.rebuildLive();
        const extra = probeFrozenBlockers(needPush);
        if (extra.length > 0) {
          for (const b of extra) { ripped.add(b); activeSet.add(b); frozenNets.delete(b); }
          const nextActiveList = [...activeSet].sort((a, b) => (rank.get(a) ?? 1e9) - (rank.get(b) ?? 1e9));
          for (const n of nextActiveList) { S.auto.delete(n); S._paintCache.delete(n); }
          S.invalidateObs();
          S.rebuildLive();
          negotiation = runNegotiation(nextActiveList, {
            respectLive: S.auto.size > 0,
            priorityNets: whole,
            maxRounds: Math.max(1, p.maxNegotiate)
          });
        } else {
          restore(snapBeforePush);
        }
      }
    }

    // 3. 第一版局部优化与消孔，再与重布前 compare；若“更差”，把挡路冻结网放进协商再试一版，两版取较优
    const activeList1 = [...activeSet].sort((a, b) => (rank.get(a) ?? 1e9) - (rank.get(b) ?? 1e9));
    const post1 = runLocalOptAndElim(activeList1);
    optimization = post1.opt;
    viaElimination = post1.elim;
    ranLocalPost = true;

    const allOk1 = ordered.every((n) => results.get(n) && results.get(n).status !== 'failed');
    // 无规划的纯区内优化：原走法也是可行候选，不为重接边界白白增加换层。
    if (onlySpec.mode === 'region' && !compiledPlan && !whole.length && allOk1 && targetNets.length &&
        evalLocalCandidate(frozenNets).cmp?.verdict === 'worse') {
      for (const net of targetNets) {
        S.uncommit(net);
        S.commit(net, movableToolOrig.get(net));
        untouchedToolNets.add(net);
        results.set(net, { status: 'already', conns: [], necks: [], diagExceptions: [] });
      }
      notes.push('区内接回的候选比原走法更差，保留原铜。');
    }
    if (whole.length > 0 && allOk1 && beforeLocalMetrics && opts.diagnose !== false) {
      const ev1 = evalLocalCandidate(frozenNets);
      if (ev1.cmp && ev1.cmp.verdict === 'worse') {
        const makeSnap = () => ({
          state: snapshot(),
          negotiation,
          optimization,
          viaElimination,
          frozen: new Set(frozenNets),
          active: new Set(activeSet)
        });
        const applySnap = (sn) => {
          restore(sn.state);
          negotiation = sn.negotiation;
          optimization = sn.optimization;
          viaElimination = sn.viaElimination;
          frozenNets.clear(); for (const x of sn.frozen) frozenNets.add(x);
          activeSet.clear(); for (const x of sn.active) activeSet.add(x);
        };
        let bestSnap = makeSnap();
        let bestEv = ev1;

        // Pass 2A：若 Pass 1 使用了较宽启发权重（negHWeight > 1.2），先在不扰动冻结网的前提下收紧启发重跑协商
        if (localNegHW < p.negHWeight - 1e-6 && activeList1.length > 1) {
          for (const n of activeList1) { S.auto.delete(n); S._paintCache.delete(n); }
          S.invalidateObs();
          S.rebuildLive();
          negotiation = runNegotiation(activeList1, {
            respectLive: S.auto.size > 0,
            priorityNets: whole,
            maxRounds: Math.max(1, p.maxNegotiate),
            hWeightOverride: localNegHW
          });
          const post2a = runLocalOptAndElim(activeList1);
          optimization = post2a.opt;
          viaElimination = post2a.elim;
          const allOk2a = ordered.every((n) => results.get(n) && results.get(n).status !== 'failed');
          const ev2a = allOk2a ? evalLocalCandidate(frozenNets) : null;
          const cmpBest2a = ev2a ? compareRouting(bestEv.metrics, ev2a.metrics) : null;
          if (ev2a && ((ev2a.cmp && ev2a.cmp.verdict !== 'worse') || (cmpBest2a && cmpBest2a.verdict === 'better'))) {
            bestSnap = makeSnap();
            bestEv = ev2a;
          } else {
            applySnap(bestSnap);
          }
        }

        // Pass 2B：若仍然“更差”且存在冻结网，把挡路或区域周边的冻结网拉进协商再试一版，取较优
        if (bestEv.cmp && bestEv.cmp.verdict === 'worse' && frozenNets.size > 0) {
          applySnap(bestSnap);
          const curActive = [...activeSet].sort((a, b) => (rank.get(a) ?? 1e9) - (rank.get(b) ?? 1e9));
          for (const n of curActive) { S.auto.delete(n); S._paintCache.delete(n); }
          S.invalidateObs();
          S.rebuildLive();
          const extraBlockers = probeFrozenBlockers(whole, { includeRegionNeighbors: true, maxExtra: 6, maxHops: 1 });
          if (extraBlockers.length > 0) {
            for (const b of extraBlockers) { ripped.add(b); activeSet.add(b); frozenNets.delete(b); }
            const activeList2 = [...activeSet].sort((a, b) => (rank.get(a) ?? 1e9) - (rank.get(b) ?? 1e9));
            for (const n of activeList2) { S.auto.delete(n); S._paintCache.delete(n); }
            S.invalidateObs();
            S.rebuildLive();
            negotiation = runNegotiation(activeList2, {
              respectLive: S.auto.size > 0,
              priorityNets: whole,
              maxRounds: Math.max(1, p.maxNegotiate),
              hWeightOverride: localNegHW
            });
            const post2b = runLocalOptAndElim(activeList2);
            optimization = post2b.opt;
            viaElimination = post2b.elim;
            const allOk2b = ordered.every((n) => results.get(n) && results.get(n).status !== 'failed');
            const ev2b = allOk2b ? evalLocalCandidate(frozenNets) : null;
            const cmpBest2b = ev2b ? compareRouting(bestEv.metrics, ev2b.metrics) : null;
            if (ev2b && ((ev2b.cmp && ev2b.cmp.verdict !== 'worse') || (cmpBest2b && cmpBest2b.verdict === 'better'))) {
              bestSnap = makeSnap();
              bestEv = ev2b;
            } else {
              applySnap(bestSnap);
            }
          } else {
            applySnap(bestSnap);
          }
        }
      }
    }

    // 4. 统计真正被挤动的网络，并把未动网络标记为逐字节保留
    const pushedNets = [];
    for (const net of ordered) {
      if (frozenNets.has(net)) {
        untouchedToolNets.add(net);
        continue;
      }
      if (!targetSet.has(net)) {
        const origCu = movableToolOrig.get(net);
        const curCu = S.auto.get(net);
        const origSig = origCu ? copperSignature(origCu.tracks.map((t) => ({ layer: t.layer, width: t.width, points: t.points })), origCu.vias.map((v) => ({ at: v.at }))) : '';
        const curSig = curCu ? copperSignature(curCu.tracks.map((t) => ({ layer: t.layer, width: t.width, points: t.points })), curCu.vias.map((v) => ({ at: v.at }))) : '';
        if (origSig !== curSig) pushedNets.push(net);
        else untouchedToolNets.add(net);
      }
    }
    pushedNets.sort(byName);
    activeForOptAndElim = [...new Set([...targetNets, ...pushedNets])];
    localReroute = {
      rippedNets: [...ripped].sort(byName),
      mode: onlySpec.mode,
      spec: onlySpec.label,
      targetNets: [...targetNets].sort(byName),
      pushedNets,
      expandedToWholeNet: [...expandedToWholeNet].sort(byName),
      ...(tooBroadWarning ? { tooBroadWarning } : {}),
      compare: null // 最终组装完成后填入
    };
  } else if (effectiveMaxNeg > 0 && ordered.length > 0) {
    // 全量 PathFinder 协商式布线
    negotiation = runNegotiation(ordered, { respectLive: false, maxRounds: effectiveMaxNeg });
  } else {
    // 退回顺序布线 + 拆线重布（maxNegotiate === 0）
    const { ripTransaction } = makeRipHelper(null);
    for (let pass = 0; pass < 2; pass += 1) {
      const list = pass === 0 ? ordered : ordered.filter((n) => results.get(n) && results.get(n).status === 'failed');
      for (const [li, net] of list.entries()) {
        const r = tryStrict(net);
        const done = () => { if (opts.onProgress) opts.onProgress({ pass, net, done: li + 1, total: list.length, ok: results.get(net) ? results.get(net).status !== 'failed' : r.ok, ripRounds: rounds, expanded }); };
        if (r.ok) { done(); continue; }
        if (rounds < p.maxRipup && ripTransaction(net)) { done(); continue; }
        results.set(net, { status: 'failed', reason: r.reason, conns: [], necks: [] });
        done();
      }
    }
  }

  // ---------------------------------------------------------------- 布完再优化（优化轮，在 GND 扇出和缝合过孔之前）
  const allRoutedOk = ordered.every((n) => results.get(n) && results.get(n).status !== 'failed');
  if (!ranLocalPost) {
    optimization = (opts.optimize !== false && allRoutedOk && p.maxOptRounds > 0 && activeForOptAndElim.length > 0)
      ? optimizeRoutes(S, { ordered: activeForOptAndElim, info, results, islandsOf, maxRounds: p.maxOptRounds })
      : { rounds: [], totalImprovements: 0, viasSaved: 0, costSaved: 0, expanded: 0 };
    expanded += optimization.expanded;

    // ---------------------------------------------------------------- 布完后消除过孔（任务 04d2 第 3.4 节）
    viaElimination = (runViaElim && allRoutedOk && p.maxViaElimPasses > 0 && activeForOptAndElim.length > 0 && opts.diagnose !== false)
      ? eliminateVias(S, {
        ordered: activeForOptAndElim,
        info,
        results,
        islandsOf,
        assembleDesign: assemble,
        geometry,
        routeNetFn: (sp, inf, m) => routeNet(sp, inf, m, null, null),
        verifyNetFn: verifyNet,
        compiledPlan,
        allowedNets: activeForOptAndElim,
        maxPasses: p.maxViaElimPasses
      })
      : { passes: 0, attempted: 0, accepted: [], rejected: [], viasSaved: 0, expanded: 0 };
    expanded += viaElimination.expanded || 0;
  }

  // 大电流电源在进出口多打几个接内层的孔（必须在复核前，走线和孔一起查）。
  if (!onlySpec && S.planes.size) for (const net of ordered) if (results.get(net)?.status === 'routed') reinforcePlaneVias(S, info.get(net), islandsOf);

  // ---------------------------------------------------------------- 复核
  const rejected = [];
  let segs = 0; let viasChecked = 0;
  for (const net of ordered) {
    const cu = S.auto.get(net);
    if (!cu) continue;
    segs += cu.tracks.reduce((a, t) => a + t.points.length - 1, 0);
    viasChecked += cu.vias.length;
    const bad = verifyNet(S, net);
    if (bad.length) {
      S.uncommit(net);
      results.set(net, { status: 'failed', reason: 'verify', conns: [], necks: [], verify: bad.slice(0, 8) });
      rejected.push({ net, reasons: bad.slice(0, 8) });
    }
  }
  for (const net of ordered) {
    if (!results.get(net) || results.get(net).status !== 'routed') continue;
    if (islandsOf(S.netCopper(net)).length > 1) {
      S.uncommit(net);
      results.set(net, { status: 'failed', reason: 'verify', conns: [], necks: [], verify: ['连通性复核：布完仍不连通'] });
      rejected.push({ net, reasons: ['连通性复核：布完仍不连通'] });
    }
  }

  // ---------------------------------------------------------------- --explain（在 GND 扇出前分析信号布线代价）
  const explain = explainNetName
    ? explainNet(S, info.get(explainNetName) || netInfo(S, explainNetName, { layers: opts.layers, power, sensitive: sens, plan: compiledPlan }), { sketch: parsedSketch })
    : null;

  // ---------------------------------------------------------------- GND 扇出
  const fan = opts.fanout === false ? { added: [], failed: [], skipped: true } : fanoutGround(S);

  // ---------------------------------------------------------------- 组装、再跑一遍 drc-lite
  let built = assemble();
  if (fourLayers && !onlySpec && opts.fanout !== false) for (const net of [...S.planes.keys()].filter((n) => S.isGround(n))) {
    if (!looseGround(built.out, geometry, ctx, net).length) continue;
    // 补地过孔能救活的不动，只处理补完仍悬空的。
    const stitched = clone(built.out);
    if (opts.stitch) stitchVias(stitched, geometry);
    const own = { ...netInfo(S, net, { sensitive: sens, power, plan: null }), planeCost: S.p.cost.plane };
    for (const pads of looseGround(stitched, geometry, ctx, net)) {
      const keep = []; // 拆开后重布不了的网络，换条路时不再拆它
      let ok = false;
      while (!ok && keep.length < 5) {
        const cu = reachGround(S, own, pads, 'strict') || reachGround(S, own, pads, 'soft', keep);
        const blockers = cu ? blockersOf(S, net, cu) : [];
        if (!cu || !blockers.every((b) => results.get(b)?.status === 'routed')) break;
        const snap = snapshot();
        for (const b of blockers) S.uncommit(b);
        S.commit(net, cu);
        if (verifyNet(S, net).length) { restore(snap); break; }
        rounds = 0;
        const { ripTransaction } = makeRipHelper();
        const stuck = blockers.find((b) => !tryStrict(b).ok && !ripTransaction(b, S.avoidSetsFor(net, info.get(b).w)));
        if (stuck) { restore(snap); keep.push(stuck); } else ok = true;
      }
      if (ok) for (const n of ordered) if (results.get(n)?.status === 'routed') reinforcePlaneVias(S, info.get(n), islandsOf);
      if (!ok) notes.push(`${net} 的 ${pads.map(padLabel).join('、')} 旁边挤满了走线，没接到内层整层地，请挪开旁边的走线或器件`);
    }
    built = assemble();
  }
  let drc = runDrcLite(built.out, geometry);
  const autoErr = (e) => {
    const nets2 = [];
    for (const lab of [e.a, e.b]) {
      const m = /^(track|via) (\d+)/.exec(lab || '');
      if (!m) continue;
      const idx = Number(m[2]);
      const isAuto = m[1] === 'track' ? idx >= baseTracks : idx >= baseVias;
      if (isAuto) nets2.push(m[1] === 'track' ? built.out.pcb.tracks[idx].net : built.out.pcb.vias[idx].net);
    }
    return nets2.filter(n => !untouchedToolNets.has(n));
  };
  for (let guard = 0; guard < 20; guard += 1) {
    const hit = [...new Set(drc.errors.flatMap(autoErr))].sort(byName);
    if (!hit.length) break;
    for (const net of hit) {
      S.uncommit(net);
      untouchedToolNets.delete(net);
      if (results.has(net)) results.set(net, { status: 'failed', reason: 'verify', conns: [], necks: [], verify: ['drc-lite 复核不通过'] });
      rejected.push({ net, reasons: drc.errors.filter((e) => autoErr(e).includes(net)).slice(0, 5).map((e) => e.text) });
    }
    built = assemble();
    drc = runDrcLite(built.out, geometry);
  }

  // ---------------------------------------------------------------- 见缝补地过孔（声明了地铺铜且开启 --stitch 时）
  let stitch = { added: 0, byCategory: {}, crystalGaps: [], ungroundableIslands: [], skipped: opts.stitch ? (groundPour ? null : '没有声明地铺铜（meta.layout.pours）') : '没有打开' };
  const addedStitchKeys = [];
  if (opts.stitch && !groundPour) notes.push('没有声明地铺铜（meta.layout.pours），不补 GND 缝合过孔');
  if (opts.stitch && groundPour) {
    const before = built.out.pcb.vias.length;
    const detail = {};
    stitchVias(built.out, geometry, { detailOut: detail });
    // 补完再复核一次；万一有缝合过孔出错，去掉它（缝合过孔不影响连通）
    const bad = new Set();
    drc = runDrcLite(built.out, geometry);
    for (const e of drc.errors) for (const lab of [e.a, e.b]) { const m = /^via (\d+)/.exec(lab || ''); if (m && Number(m[1]) >= before) bad.add(Number(m[1])); }
    if (bad.size) {
      built.out.pcb.vias = built.out.pcb.vias.filter((_, i) => !bad.has(i));
      drc = runDrcLite(built.out, geometry);
    }
    const added = built.out.pcb.vias.slice(before);
    for (const v of added) {
      built.autoV.push({ ...v, kind: 'stitch' });
      addedStitchKeys.push(viaPosKey(v));
    }
    stitch = {
      added: added.length,
      dropped: bad.size,
      byCategory: detail.byCategory || {},
      crystalGaps: detail.crystalGaps || [],
      crystalRing: detail.crystalRing || null,
      ungroundableIslands: detail.ungroundableIslands || [],
      skipped: null
    };
  }
  const conn = connectivity(built.out, geometry);

  // ---------------------------------------------------------------- 规划硬约束失败探测（任务 04d2 审核意见 2.3）
  const recordPlanBlocking = (itemId, net) => {
    if (!itemId) return;
    if (!routeMeta.planBlocking.has(itemId)) routeMeta.planBlocking.set(itemId, new Set());
    routeMeta.planBlocking.get(itemId).add(net);
  };

  const copperHitsRects = (cu, rects, layerFilter = 'any') => {
    if (!cu) return false;
    for (const t of cu.tracks || []) {
      if (layerFilter !== 'any' && t.layer !== layerFilter) continue;
      const pts = t.points || [];
      for (let i = 1; i < pts.length; i += 1) {
        if (rects.some((r) => G.copperSegHitsRect(pts[i - 1], pts[i], t.width || 10, r))) return true;
      }
    }
    for (const v of cu.vias || []) {
      if (rects.some((r) => G.pointInRect(v.at, r, S.via.D / 2))) return true;
    }
    return false;
  };

  const copperHitsFixedNet = (cu, targetNet, clearance) => {
    if (!cu) return false;
    const otherT = (d.pcb.tracks || []).filter((t) => t.net === targetNet && t.points && t.points.length >= 2);
    const otherV = (d.pcb.vias || []).filter((v) => v.net === targetNet && Array.isArray(v.at));
    if (!otherT.length && !otherV.length) return false;
    for (const t of cu.tracks || []) {
      const pts = t.points || [];
      const hw = (Number(t.width) || 10) / 2;
      for (let i = 1; i < pts.length; i += 1) {
        const a = pts[i - 1]; const b = pts[i];
        for (const ot of otherT) {
          if (ot.layer !== t.layer) continue;
          const ohw = (Number(ot.width) || 10) / 2;
          for (let j = 1; j < ot.points.length; j += 1) {
            if (G.segSegDist(a, b, ot.points[j - 1], ot.points[j]) < hw + ohw + clearance - 1e-4) return true;
          }
        }
        for (const ov of otherV) {
          const or = (Number(ov.diameter) || S.via.D) / 2;
          if (G.pointSegDist(ov.at, a, b) < hw + or + clearance - 1e-4) return true;
        }
      }
    }
    for (const v of cu.vias || []) {
      const vr = S.via.D / 2;
      for (const ot of otherT) {
        const ohw = (Number(ot.width) || 10) / 2;
        for (let j = 1; j < ot.points.length; j += 1) {
          if (G.pointSegDist(v.at, ot.points[j - 1], ot.points[j]) < vr + ohw + clearance - 1e-4) return true;
        }
      }
      for (const ov of otherV) {
        const or = (Number(ov.diameter) || S.via.D) / 2;
        if (G.dist(v.at, ov.at) < vr + or + clearance - 1e-4) return true;
      }
    }
    return false;
  };

  const probePlanHard = compiledPlan ? (net) => {
    const inf = info.get(net);
    if (!inf || lockSet.has(net)) return null;
    const causes = [];
    const seenIds = new Set();
    const pushCause = (c) => { if (!seenIds.has(c.id)) { seenIds.add(c.id); causes.push(c); } };

    const tryProbe = (sp, testInf) => {
      let r = routeNet(sp, testInf, 'strict', null, null);
      if (!r.ok) r = routeNet(sp, testInf, 'soft', null, null);
      return r;
    };

    // 1. 检查 avoid hard
    const hardAvoids = compiledPlan.avoid.filter((a) => a.mode === 'hard' && (!a.nets || a.nets.has(net)));
    if (hardAvoids.length) {
      let rNoAvoid = null;
      S._skipHardAvoidNet = net;
      try { rNoAvoid = tryProbe(S, inf); } finally { S._skipHardAvoidNet = null; }
      if (rNoAvoid && rNoAvoid.ok) {
        let hitAvoids = hardAvoids.filter((a) => copperHitsRects(rNoAvoid.pending, a.rects, a.layer));
        if (!hitAvoids.length && hardAvoids.length > 1) {
          hitAvoids = hardAvoids.filter((a) => {
            let rOne = null;
            S._skipHardAvoidId = a.id;
            try { rOne = tryProbe(S, inf); } finally { S._skipHardAvoidId = null; }
            return !!(rOne && rOne.ok);
          });
        }
        if (!hitAvoids.length) hitAvoids = hardAvoids;
        for (const a of hitAvoids) {
          pushCause({
            id: a.id,
            section: 'avoid',
            target: a.target,
            reason: a.reason,
            text: `被规划硬避让区 ${a.id}（${a.target}）拦断：去掉该硬约束后网络 ${net} 可正常布通`,
            relaxText: `放宽这一条：在 route-plan.json 中移除 ${a.id}（${a.target}）或将 mode 改为 "soft"`
          });
        }
      }
    }

    // 2a. 检查 nets[].strict 硬层限制
    const netRule = compiledPlan.netRules.get(net);
    if (!causes.length && netRule && netRule.strict && netRule.layer) {
      const rNoStrict = tryProbe(S, { ...inf, layers: S.layers, prefLayer: 0 });
      if (rNoStrict && rNoStrict.ok) {
        const strictId = netRule.strictFrom || (netRule.entries[0] && netRule.entries[0].id) || 'nets[0]';
        pushCause({
          id: strictId,
          section: 'nets',
          target: net,
          reason: (netRule.entries.find((e) => e.id === strictId) || netRule.entries[0] || {}).reason || '',
          text: `被规划硬层限制 ${strictId}（strict: true，仅限层 ${netRule.layer}）挡住：${fourLayers ? '放开其他层' : '放开到双层'}后网络 ${net} 可正常布通`,
          relaxText: `放宽这一条：将 route-plan.json 中 ${strictId} 的 strict 改为 false（允许换层）`
        });
      }
    }

    // 2b. 检查 chains[].strict 硬连接顺序
    if (!causes.length && inf.hasChains && inf.chains.some((ch) => ch.strict)) {
      const rNoChain = tryProbe(S, { ...inf, chains: [], hasChains: false });
      if (rNoChain && rNoChain.ok) {
        for (const ch of inf.chains.filter((c) => c.strict)) {
          pushCause({
            id: ch.id,
            section: 'chains',
            target: ch.target,
            reason: ch.reason,
            text: `被规划硬连接顺序 ${ch.id}（strict: true）拦住：放宽为非严格后网络 ${net} 可正常布通`,
            relaxText: `放宽这一条：将 route-plan.json 中 ${ch.id} 的 strict 改为 false`
          });
        }
      }
    }

    // 3. 检查 locks 锁定网络挡路
    const buildNoLockSpace = () => {
      const dNL = clone(d);
      dNL.pcb.tracks = dNL.pcb.tracks.filter((t) => !lockSet.has(t.net));
      dNL.pcb.vias = dNL.pcb.vias.filter((v) => !lockSet.has(v.net));
      const sNL = new Space(dNL, geometry, p, { plan: compiledPlan });
      for (const [aNet, aCu] of S.auto.entries()) {
        if (aNet === net || lockSet.has(aNet)) continue;
        sNL.commit(aNet, { tracks: aCu.tracks.map((t) => ({ ...t, points: t.points.map((q) => q.slice()) })), vias: aCu.vias.map((v) => ({ ...v, at: v.at.slice() })) });
      }
      return sNL;
    };

    if (!causes.length && lockSet.size > 0) {
      const sNL = buildNoLockSpace();
      const infNL = { ...inf, own: sNL.ownBlocks(net), ownConn: sNL.ownConnectors(net) };
      const rNoLock = tryProbe(sNL, infNL);
      if (rNoLock && rNoLock.ok) {
        const hitLocks = [...lockSet].filter((lkNet) => copperHitsFixedNet(rNoLock.pending, lkNet, S.clearance));
        const matchedEntries = compiledPlan.lockEntries.filter((lk) => lk.nets.some((n) => hitLocks.includes(n)));
        const entriesToReport = matchedEntries.length ? matchedEntries : compiledPlan.lockEntries;
        for (const lk of entriesToReport) {
          const blockingNames = lk.nets.filter((n) => hitLocks.includes(n));
          const label = blockingNames.length ? blockingNames.join('、') : lk.target;
          pushCause({
            id: lk.id,
            section: 'locks',
            target: lk.target,
            reason: lk.reason,
            text: `被规划锁定网络 ${lk.id}（${label}）占住通道且不可挤动：解除该锁定后网络 ${net} 可正常布通`,
            relaxText: `放宽这一条：从 route-plan.json 的 ${lk.id} 移除对 ${label} 的锁定`
          });
        }
      }
    }

    // 4. 组合硬约束兜底（例如 strict 单层 + locks 或 strict + avoid hard 同时挡住）
    if (!causes.length && ((hardAvoids.length ? 1 : 0) + (netRule && netRule.strict ? 1 : 0) + (lockSet.size > 0 ? 1 : 0)) >= 2) {
      const sAll = lockSet.size > 0 ? buildNoLockSpace() : S;
      const infAll = { ...inf, layers: S.layers, prefLayer: 0, own: sAll.ownBlocks(net), ownConn: sAll.ownConnectors(net) };
      let rAll = null;
      sAll._skipHardAvoidNet = net;
      try { rAll = tryProbe(sAll, infAll); } finally { sAll._skipHardAvoidNet = null; }
      if (rAll && rAll.ok) {
        for (const a of hardAvoids) {
          if (copperHitsRects(rAll.pending, a.rects, a.layer)) {
            pushCause({
              id: a.id, section: 'avoid', target: a.target, reason: a.reason,
              text: `被规划硬避让区 ${a.id}（${a.target}）与其他硬约束共同拦断：放宽后网络 ${net} 可布通`,
              relaxText: `放宽这一条：在 route-plan.json 中移除 ${a.id} 或将 mode 改为 "soft"`
            });
          }
        }
        if (netRule && netRule.strict && netRule.layer) {
          if ((rAll.pending.tracks || []).some((t) => t.layer !== netRule.layer)) {
            const strictId = netRule.strictFrom || (netRule.entries[0] && netRule.entries[0].id) || 'nets[0]';
            pushCause({
              id: strictId, section: 'nets', target: net, reason: '',
              text: `被规划硬层限制 ${strictId}（仅限层 ${netRule.layer}）与其他硬约束共同挡住：放开后网络 ${net} 可布通`,
              relaxText: `放宽这一条：将 route-plan.json 中 ${strictId} 的 strict 改为 false`
            });
          }
        }
        if (lockSet.size > 0) {
          const hitLocks = [...lockSet].filter((lkNet) => copperHitsFixedNet(rAll.pending, lkNet, S.clearance));
          for (const lk of compiledPlan.lockEntries.filter((e) => e.nets.some((n) => hitLocks.includes(n)))) {
            const names = lk.nets.filter((n) => hitLocks.includes(n)).join('、');
            pushCause({
              id: lk.id, section: 'locks', target: lk.target, reason: lk.reason,
              text: `被规划锁定网络 ${lk.id}（${names}）与其他硬约束共同挡住：解除锁定后网络 ${net} 可布通`,
              relaxText: `放宽这一条：从 route-plan.json 的 ${lk.id} 解除对 ${names} 的锁定`
            });
          }
        }
      }
    }

    return causes.length ? { causes } : null;
  } : null;

  // ---------------------------------------------------------------- 失败诊断与总连通性把关（2.1 & 2.3）
  const failures = [];
  const failedNetSet = new Set();
  for (const net of ordered) {
    const r = results.get(net);
    if (!r || r.status !== 'failed') continue;
    failedNetSet.add(net);
    routeMeta.failedNets.push(net);
    if (opts.diagnose === false) {
      const ph = probePlanHard ? probePlanHard(net) : null;
      if (ph && ph.causes) for (const c of ph.causes) recordPlanBlocking(c.id, net);
      failures.push({ net, reason: ph ? 'plan-hard' : r.reason, ...(ph ? { planCauses: ph.causes } : {}), islands: [], blockages: [], options: [], tried: [] });
      continue;
    }
    const diagRes = diagnose(S, info.get(net), {
      reason: r.reason, verify: r.verify, floorplan: opts.floorplan || null, spec: opts.spec || null, context: opts.context || 'standalone',
      infoOf: (n) => info.get(n) || null, tryOption: opts.tryOption !== undefined ? opts.tryOption : standaloneTry(design, geometry, opts),
      probePlanHard
    });
    if (diagRes.planCauses) {
      for (const c of diagRes.planCauses) recordPlanBlocking(c.id, net);
    }
    failures.push(diagRes);
    if (opts.explainFailures) failures.at(-1).explain = explainNet(S, info.get(net));
  }

  // 2.1：检查锁定网络与所有应当布线的非地网络是否出现在 connectivity.unconnected 中
  const unconnSet = new Set(conn.unconnected || []);
  const shouldConnectNets = [...new Set([
    ...orderedAll,
    ...[...lockSet].filter((n) => !S.isGround(n) && !pourNets.has(n) && ctx.pads.filter((x) => x.net === n).length >= 2)
  ])];
  for (const net of shouldConnectNets) {
    if (!unconnSet.has(net) || (fourLayers && pourNets.has(net) && !lockSet.has(net))) continue;
    if (lockSet.has(net)) {
      if (!routeMeta.lockedUnconnected.includes(net)) routeMeta.lockedUnconnected.push(net);
      if (!routeMeta.failedNets.includes(net)) routeMeta.failedNets.push(net);
      results.set(net, { status: 'failed', reason: 'locked_unconnected', conns: [], necks: [], diagExceptions: [], locked: true });
      if (!failedNetSet.has(net)) {
        failedNetSet.add(net);
        const lkEntry = compiledPlan ? compiledPlan.lockEntries.find((e) => e.nets.includes(net)) : null;
        const lkId = lkEntry ? lkEntry.id : 'locks';
        const islTexts = islandsOf(S.netCopper(net)).map((g) => islandText(S, g).text);
        failures.push({
          net,
          reason: 'locked_unconnected',
          planCauses: [{ id: lkId, section: 'locks', target: lkEntry ? lkEntry.target : net, text: `锁定的网络 ${net} 本身没有连通` }],
          islands: islTexts,
          blockages: [{ at: null, planItem: lkId, section: 'locks', text: `锁定的网络 ${net} 本身没有连通（${lkId} 禁止工具重布该网络）` }],
          options: [
            { id: 'A', kind: 'plan-relax', planItem: lkId, text: `放宽这一条：从 route-plan.json 的 ${lkId} 移除 ${net}，允许工具布线`, edit: { file: 'route-plan.json', path: lkId, action: 'relax' }, tested: false },
            { id: 'B', kind: 'ask-user', text: `把错误原文发给用户：锁定的网络 ${net} 本身没有连通`, edit: null }
          ],
          tried: []
        });
      }
    } else if (!failedNetSet.has(net)) {
      // 总把关：任何应当布线的非地网络仍未连通，都不能返回 ok: true
      failedNetSet.add(net);
      if (!routeMeta.failedNets.includes(net)) routeMeta.failedNets.push(net);
      results.set(net, { status: 'failed', reason: 'unconnected', conns: [], necks: [], diagExceptions: [] });
      const islTexts = islandsOf(S.netCopper(net)).map((g) => islandText(S, g).text);
      failures.push({
        net,
        reason: 'unconnected',
        islands: islTexts,
        blockages: [{ at: null, text: `最终连通性检查发现网络 ${net} 仍未连通` }],
        options: [{ id: 'A', kind: 'ask-user', text: `把错误原文发给用户：网络 ${net} 复核后仍未连通`, edit: null }],
        tried: []
      });
    }
  }

  // ---------------------------------------------------------------- T 形接头泪滴声明（03g 第 3.4 节）
  const out = built.out;
  out.meta = out.meta || {};
  const finalCtx = buildContext({ design: out, geometry });
  // 声明了整层铜不等于连着：密排的避让圈、切进内层的走线都可能把它割断，按真实避让再查一遍。
  const splits = fourLayers ? planeSplits(out, geometry, finalCtx, conn) : [];
  for (const x of splits) {
    const lost = x.islands.slice(1).map((g) => g.join('、')).join(' / ');
    const text = `${x.net} 在${x.layers.map(layerName).join('、')}的铺铜没有连到 ${lost}`;
    if (failedNetSet.has(x.net) || (opts.nets && !nets.includes(x.net))) { notes.push(text); continue; }
    failedNetSet.add(x.net);
    routeMeta.failedNets.push(x.net);
    results.set(x.net, { status: 'failed', reason: 'plane_split', conns: [], necks: [], diagExceptions: [] });
    failures.push({ net: x.net, reason: 'plane_split', islands: x.islands.map((g) => g.join('、')), blockages: [{ at: null, text }],
      options: [{ id: 'A', kind: 'ask-user', text: `把 ${lost} 用走线接到同网络的铜，或挪开挤在一起的过孔，让内层铜留出通道`, edit: null }], tried: [] });
  }
  const teeInfo = inspectTeeJunctions(finalCtx);
  const existingTeardrops = (out.meta.layout && Array.isArray(out.meta.layout.teardrops)) ? clone(out.meta.layout.teardrops) : [];
  const autoTeardrops = teeInfo.uncovered.filter(t => !lockSet.has(t.net)).map((t) => ({
    at: [r1(t.at[0]), r1(t.at[1])],
    net: t.net,
    layer: t.layer,
    trunkWidth: t.trunkWidth,
    branchWidth: t.branchWidth,
    note: '泪滴由任务 04 在客户端生成'
  }));
  const allTeardrops = [...existingTeardrops, ...autoTeardrops].sort((a, b) => byName(a.net, b.net)
    || Number(a.layer) - Number(b.layer) || Number(a.at[0]) - Number(b.at[0]) || Number(a.at[1]) - Number(b.at[1]));
  if (allTeardrops.length) {
    out.meta.layout = out.meta.layout || {};
    out.meta.layout.teardrops = allTeardrops;
  } else if (out.meta.layout && Array.isArray(out.meta.layout.teardrops) && !out.meta.layout.teardrops.length) {
    delete out.meta.layout.teardrops;
  }

  // 复核锁定网络逐字节未变
  for (const [lkNet, beforeSig] of lockedBeforeSig.entries()) {
    const afterSig = copperSignature(
      out.pcb.tracks.filter((t) => t.net === lkNet),
      out.pcb.vias.filter((v) => v.net === lkNet)
    );
    if (afterSig !== beforeSig) routeMeta.lockBroken.push(lkNet);
  }

  // ---------------------------------------------------------------- 规划达成评估（任务 04d2 第 2.2 / 4 节）
  const planCompliance = compiledPlan
    ? evaluatePlanCompliance(out, geometry, compiledPlan, routeMeta, { ctx: finalCtx })
    : null;

  // ---------------------------------------------------------------- 统计与记录（含每层线长、地过孔按用途计数）
  // 靠铺铜连接的地网不在走线队列里，断开时也要写进失败统计和复查数据。
  const reported = [...orderedAll];
  for (const { net } of splits) if (failedNetSet.has(net) && !info.has(net)) {
    reported.push(net);
    info.set(net, netInfo(S, net, { power, sensitive: sens }));
  }
  const netRows = reported.map((net) => {
    const r = results.get(net) || { status: 'failed', conns: [], necks: [] };
    const netTracks = out.pcb.tracks.filter((t) => t.net === net);
    const netVias = out.pcb.vias.filter((v) => v.net === net && v.role !== 'thermal');
    const topLen = netTracks.filter((t) => t.layer === 1).reduce((a, t) => a + G.polylineLength(t.points), 0);
    const botLen = netTracks.filter((t) => t.layer === 2).reduce((a, t) => a + G.polylineLength(t.points), 0);
    const innerLen = netTracks.filter((t) => t.layer > 2).reduce((a, t) => a + G.polylineLength(t.points), 0);
    const len = topLen + botLen + innerLen;
    const ratios = (r.conns || []).map((c) => c.ratio).filter((x) => x !== null);
    const pSt = planCompliance && planCompliance.byNet[net] ? planCompliance.byNet[net] : null;
    return {
      net, status: r.status, width: info.get(net).w, layers: info.get(net).layers,
      connections: (r.conns || []).length,
      length_mil: r1(len),
      top_mil: r1(topLen),
      bottom_mil: r1(botLen),
      ...(fourLayers ? { inner_mil: r1(innerLen) } : {}),
      ...(info.get(net).planeCost ? { plane: S.planes.get(net) } : {}),
      vias: netVias.length,
      ratio_max: ratios.length ? Math.max(...ratios) : null,
      ripped: ripCount.get(net) || 0,
      ...(pSt ? { plan_ok: pSt.satisfied === pSt.total, plan_notes: pSt.notes } : {}),
      ...(r.locked ? { locked: true } : {}),
      ...(r.reason ? { reason: r.reason } : {})
    };
  });
  const detours = [];
  for (const net of ordered) {
    const r = results.get(net);
    if (!r) continue;
    for (const c of r.conns || []) {
      if (c.ratio !== null && c.manhattan >= 150 && c.ratio > p.detourRatio + 1e-9) {
        detours.push({ net, from: c.from, to: c.to, length: c.length, manhattan: c.manhattan, ratio: c.ratio, warn: c.ratio > p.detourWarn + 1e-9 });
      }
    }
  }
  const necks = ordered.flatMap((n) => (results.get(n) && results.get(n).necks) || []);
  const diagExceptions = [...ordered.flatMap((n) => (results.get(n) && results.get(n).diagExceptions) || []), ...(fan.diagExceptions || [])];
  const autoFrom = baseTracks;
  const routedTracks = built.autoT.filter((t) => t.kind !== 'fanout');
  const gndViasByPurpose = {
    fanout: built.autoV.filter((v) => v.kind === 'fanout').length,
    ...(stitch.byCategory || {})
  };
  const stats = {
    nets_total: netRows.length,
    nets_routed: netRows.filter((x) => x.status === 'routed').length,
    nets_already: netRows.filter((x) => x.status === 'already').length,
    nets_failed: netRows.filter((x) => x.status === 'failed').length,
    tracks: built.autoT.length, vias: built.autoV.length,
    route_vias: built.autoV.filter((v) => v.kind !== 'fanout' && v.kind !== 'stitch').length,
    fanout_vias: built.autoV.filter((v) => v.kind === 'fanout').length,
    stitch_vias: built.autoV.filter((v) => v.kind === 'stitch').length,
    gnd_vias_by_purpose: gndViasByPurpose,
    length_mil: r1(routedTracks.reduce((a, t) => a + G.polylineLength(t.points), 0)),
    corners_90: sharpCorners(out, S.ctx.pads, autoFrom),
    tees: teeInfo.tees.length,
    teardrops: allTeardrops.length,
    drc_errors: drc.errors.length,
    expansion_limit_hits: S.counters.limitHits,
    unconnected: conn.unconnected
  };
  const finalTrackSources = [...keptTrackSources, ...built.autoT.map(() => 'tool')];
  const finalViaSources = [...keptViaSources, ...built.autoV.map(() => 'tool')];
  const meta = {
    tool: 'wish route', version: ROUTER_VERSION, grid: p.grid, maxRipup: p.maxRipup, maxNegotiate: p.maxNegotiate, inputHash,
    order: orderedAll, ripups, negotiation, nets: netRows, failed: netRows.filter((x) => x.status === 'failed').map((x) => x.net),
    necks, fanout: { added: fan.added.length, failed: fan.failed.map((x) => x.pads.join('+')) }, stitch: stitch.added,
    teardrops: allTeardrops.length,
    auto: {
      tracks: { from: baseTracks, count: built.autoT.length },
      vias: { from: baseVias, count: built.autoV.length },
      teardrops: autoTeardrops.map(tdKey),
      stitchVias: addedStitchKeys
    },
    provenance: buildProvenance(out.pcb.tracks, out.pcb.vias, finalTrackSources, finalViaSources),
    note: '耗时不写在这里（同样的输入要得到逐字节相同的输出），见 --report 或 reports/route.json'
  };
  out.meta = out.meta || {};
  out.meta.wishboard = out.meta.wishboard || {};
  out.meta.wishboard.routing = meta;
  if (out.pcb.tracks.length) out.pcb.mode = 'routed';

  let qualityMetrics = null;
  let hotspots = null;
  let fullM = null;
  if (opts.diagnose !== false && opts.metrics !== false) {
    fullM = measureRouting(out, geometry, { ctx: finalCtx, drc, conn, includePlanes: opts.includePlanes !== false, ...metricOptions });
    qualityMetrics = compactRoutingMetrics(fullM);
    if (opts.hotspots !== false) {
      hotspots = findHotspots(out, geometry, { ctx: finalCtx, metrics: fullM }).hotspots;
    }
  }
  if (localReroute && beforeLocalMetrics) {
    const afterLocalM = fullM || measureRouting(out, geometry, { ctx: finalCtx, drc, conn, ...metricOptions });
    const cmp = compareRouting(beforeLocalMetrics, afterLocalM);
    const worseItems = extractWorseItems(cmp);
    localReroute.compare = {
      verdict: cmp.verdict,
      verdict_cn: cmp.verdict_cn,
      decidedByTier: cmp.decidedByTier,
      decidedByName: cmp.decidedByName,
      overBudget: cmp.overBudget,
      cost: cmp.tiers.find(t => t.tier === 4).items.map(({ label, a, b }) => ({ label, a, b })),
      ...(worseItems.length ? { worseItems } : {})
    };
  }

  const shouldConnectUnconn = (conn.unconnected || []).filter((n) => shouldConnectNets.includes(n));
  // 既有板边间距仍单列在 DRC，铜冲突和工艺违规不能当作布通。
  const finalOk = failures.length === 0 && shouldConnectUnconn.length === 0 && (!fourLayers || !drc.errors.some(e => e.code !== 'DL-05'));

  const outRoutesHash = routesHash(out);
  const elapsed = Date.now() - t0;
  const report = {
    schema: 'wishboard-route-report/1', version: ROUTER_VERSION, grid: p.grid, diagMax: p.diagMax, inputHash, routesHash: outRoutesHash, elapsed_ms: elapsed, expanded,
    ok: finalOk, notes, skipped, order: orderedAll, stats, nets: netRows, ripups, negotiation,
    releasedManual,
    optimization: { rounds: optimization.rounds, totalImprovements: optimization.totalImprovements, viasSaved: optimization.viasSaved, costSaved: optimization.costSaved },
    viaElimination: { passes: viaElimination.passes, attempted: viaElimination.attempted, viasSaved: viaElimination.viasSaved, accepted: viaElimination.accepted, rejectedCount: viaElimination.rejected.length },
    ...(localReroute ? { localReroute } : {}),
    ...(planCompliance ? { plan: planCompliance } : {}),
    detours, necks, diagExceptions, teardrops: allTeardrops,
    fanout: fan, stitch, verify: { segments: segs, vias: viasChecked, rejected }, drc: { errors: drc.errors.length, byCode: drc.byCode, list: drc.errors.slice(0, 20).map((e) => e.text) },
    connectivity: { unconnected: conn.unconnected }, failures,
    ...(qualityMetrics ? { metrics: qualityMetrics } : {}),
    ...(hotspots ? { hotspots } : {}),
    ...(explain ? { explain } : {})
  };
  report.powerPins = fullM?.powerPins ?? inspectPowerPins(finalCtx);
  for (const pin of report.powerPins.list) {
    const chain = compiledPlan?.chainsByNet.get(pin.net)?.find(ch =>
      ch.segments.filter(seg => seg.fromId === pin.pad || seg.toId === pin.pad).length >= 2);
    notes.push(`WL-RTE-019 ${chain ? `规划 ${chain.id} 指定经过` : '窄焊盘退让或原有铜'}：${describePin(pin)}`);
  }
  if (localReroute) {
    // 以最终输出为准（包括复核、地扇出及释放手动画线），不能只统计协商阶段。
    const copper = (pcb, n) => copperSignature((pcb.tracks || []).filter(t => t.net === n), (pcb.vias || []).filter(v => v.net === n));
    const all = [origDesign.pcb, out.pcb].flatMap(pcb => [...(pcb.tracks || []), ...(pcb.vias || [])].map(t => t.net).filter(Boolean));
    const changed = [...new Set(all)].filter(n => copper(origDesign.pcb, n) !== copper(out.pcb, n)).sort(byName);
    localReroute.changedNets = changed;
    localReroute.pushedNets = changed.filter(n => !localReroute.targetNets.includes(n));
    localReroute.rippedNets = [...new Set([...localReroute.rippedNets, ...releasedManual.map(t => t.net).filter(Boolean),
      ...changed.filter(n => copper(origDesign.pcb, n) !== copperSignature([], []))])].sort(byName);
    const lost = conn.unconnected.filter(n => !beforeLocalMetrics.connectivity.unconnected.includes(n));
    if (lost.length) {
      const blockers = [...rejected.flatMap(x => x.reasons), ...failures.flatMap(f => [
        `${f.net}: ${f.reason}`, ...(f.planCauses || []).map(x => x.message || JSON.stringify(x)),
        ...(f.blockages || []).slice(0, 3).map(x => x.text || JSON.stringify(x))])];
      if (compiledPlan && !opts.hardRetry) {
        const hard = hardPlan(compiledPlan.raw);
        if (JSON.stringify(hard) !== JSON.stringify(compiledPlan.raw)) {
          // 仅剩空数组时与完全不传规划等价（包括区域接回顺序）。
          const keep = ['avoid', 'locks', 'nets', 'chains'].some(k => hard[k]?.length);
          const retry = routeDesign(origDesign, geometry, { ...opts, plan: keep ? hard : null, hardRetry: true });
          const lr = retry.report.localReroute;
          lr.softRetry = { lost, blockers, rippedNets: localReroute.rippedNets, expandedToWholeNet: localReroute.expandedToWholeNet };
          lr.expandedToWholeNet = [...new Set([...lr.expandedToWholeNet, ...localReroute.expandedToWholeNet])].sort(byName);
          lr.rippedNets = [...new Set([...lr.rippedNets, ...localReroute.rippedNets])].sort(byName);
          retry.report.plan = evaluatePlanCompliance(retry.design, geometry, compiledPlan);
          retry.report.notes.push(`首次断开 ${lost.join('、')}，已去掉软条件重试；原规划未做到：${retry.report.plan.unmet.map(x => x.id + ' ' + x.detail).join('；') || '无'}`);
          retry.report.elapsed_ms = Date.now() - t0;
          return retry;
        }
      }
      Object.assign(localReroute, { rolledBack: true, disconnected: lost, blockers, attemptedPushed: localReroute.pushedNets,
        pushedNets: [], changedNets: [], attemptedCompare: localReroute.compare, compare: null });
      notes.push(`局部重布已整体退回。尝试断开：${lost.join('、')}；阻挡：${blockers.join('；') || '未找到可达路径'}。以下诊断为退回前尝试。`);
      report.ok = false;
      report.routesHash = routesHash(origDesign);
      report.metrics = compactRoutingMetrics(beforeLocalMetrics);
      report.connectivity = { unconnected: beforeLocalMetrics.connectivity.unconnected };
      report.powerPins = beforeLocalMetrics.powerPins;
      return { ok: false, design: origDesign, autoTracks: [], autoVias: [], autoTeardrops: [], report };
    }
  }
  // 只按清理后是否从零布线和本轮底层地判断；多方案仅默认方案补试一次。
  // 临时冲突路径允许从窄脚探路，但成品必须无重复收窄、无穿脚且电气严格改善。
  const bottom = fullM?.planes.find(p => p.layer === groundLayer(d, ctx));
  if (fromScratch && !compiledPlan && !opts.variantIndex && !opts[probeHistory] && negotiation.enabled && finalOk &&
      report.powerPins.checked && bottom?.maxShare != null && bottom.maxShare < 1 - COMPARE_DEFAULTS.planeMaxShareTol) {
    const alt = routeDesign(origDesign, geometry, { ...opts, [probeHistory]: true });
    const pads = alt.report.necks.map(n => n.pad);
    const cmp = compareRouting(fullM, alt.report.metrics);
    if (alt.ok && !alt.report.powerPins.count && new Set(pads).size === pads.length &&
        cmp.decidedByTier === 2 && cmp.verdict === 'better') {
      alt.report.notes.push('底层地平面被分割，改用另一轮协商的结果；已复核无重复收窄、无穿脚，电气改善。');
      alt.report.elapsed_ms = Date.now() - t0;
      return alt;
    }
    report.notes.push('底层地平面被分割，补试一次协商后未满足采用条件，保留本轮结果。');
    report.elapsed_ms = Date.now() - t0;
  }
  return { ok: finalOk, design: out, autoTracks: built.autoT, autoVias: built.autoV, autoTeardrops, meta, report, space: S };
}

// 回退只放弃偏好，不解除锁定、硬避让、显式链拓扑或硬层约束。
function hardPlan(raw) {
  const hard = clone(raw);
  delete hard.layers;
  if (hard.avoid) hard.avoid = hard.avoid.filter(a => a.mode === 'hard');
  if (hard.nets) hard.nets = hard.nets.filter(n => n.strict).map(n => {
    for (const k of ['order', 'waypoints', 'corridor', 'maxVias']) delete n[k];
    return n;
  });
  for (const ch of hard.chains || []) {
    for (const seg of [ch, ...(ch.segments || [])]) {
      if (!(seg.strict ?? ch.strict)) delete seg.layer;
      delete seg.waypoints;
      delete seg.maxVias;
      delete seg.corridor;
    }
  }
  return hard;
}
