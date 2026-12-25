import { suggestEdit } from './edit-suggestion.js';
// 按线段修改：wish route edit（任务 04d1 第 5 节 + 审核意见第 1.1～1.3、1.7 节）。
// 原子事务：按顺序执行 edits.json 里的 rip / draw / route 操作；
// 任何一条不合法就整组不执行、不写输出文件，并详细报告撞到了什么（编号和网络）和差多少 mil。
// 约定：
//   - 同一份 edits.json 中所有 tN / tN.M / vK 编号一律指向原文件（routesHash 对应的那一份）；
//   - 删掉一条线的某一段后，其余段仍可用原编号继续删，再删整条会删掉剩余全部；
//   - rip 未删到任何目标、端点引用已删元素或异网元素，均判为不合法，整组不执行；
//   - 走线/线段编号作端点时取线上离对方最近的点（双方均用编号时取最近点对）；
//   - 没点名的走线和过孔逐字节不变；完成后同步更新 T 形接头泪滴声明。
import fs from 'node:fs';
import path from 'node:path';
import * as G from '../geom/index.js';
import { copperLayers, layerName } from '../geom/layers.js';
import { InputError } from '../lint/load.js';
import { validateWith } from '../schema/index.js';
import { buildContext } from '../lint/context.js';
import { inspectTeeJunctions } from '../lint/routing-beauty.js';
import { groundPadGroups, matchPadsToVias } from '../lint/routing.js';
import { linkVia } from '../lint/netgraph.js';
import { runDrcLite } from '../drc-lite/check.js';
import { declaredWidth, ipcWidthMil } from '../metrics/widths.js';
import { sensitiveNetsOf } from '../lint/signal.js';
import { measureRouting, compactRoutingMetrics, isThermalVia } from '../metrics/routing.js';
import { planeContacts } from '../metrics/planes.js';
import { compareRouting } from '../metrics/compare.js';
import { routesHash } from '../../tools/routes-hash.js';
import { Space } from './space.js';
import { search, NONE } from './astar.js';
import { buildPieces } from './post.js';
import { passable } from './grid.js';
import { resolveParams } from './params.js';
import { fanoutGround } from './fanout.js';
import { stitchGroundVias } from './stitch.js';
import {
  parseRegion, parsePadRef, parseElementRef, resolvePointRef,
  closestPointOnSegList, closestPairBetweenSegLists,
  trackId, viaId, cellOfPoint
} from './ref.js';
import { resolveProvenance, writeProvenance, trackFingerprint } from './provenance.js';
import { findHotspots } from './hotspots.js';

const clone = (v) => JSON.parse(JSON.stringify(v));
const r1 = (v) => G.round(v, 1);
const r3 = (v) => G.round(v, 3);
const EPS = 1e-6;
const TOL = 0.5;
const byName = (a, b) => String(a || '').localeCompare(String(b || ''), 'en', { numeric: true });
const TOOL_TEARDROP_NOTE = '泪滴由任务 04 在客户端生成';
const tdKey = (td) => `${td.net}|${Number(td.layer) || 1}|${r1(Number(td.at[0])).toFixed(1)},${r1(Number(td.at[1])).toFixed(1)}`;
const viaPosKey = (v) => `${v.net}|${r1(Number(v.at[0])).toFixed(1)},${r1(Number(v.at[1])).toFixed(1)}`;

/** 统计每个贴片 GND 焊盘当前是否满足 WL-RTE-007（100 mil 内有地过孔或接地通孔焊盘，且所属组匹配到自己的地过孔）。 */
function groundPadCoverage(design, geometry) {
  const ctx = buildContext({ design, geometry });
  const LIMIT = 100;
  const gPads = ctx.pads.filter((p) => p.net && ctx.isGround(p.net) && p.tht !== true &&
    (ctx.board.layers === 2 || ctx.pourOf(p.net).length));
  if (!gPads.length) return { covered: new Set(), uncovered: new Set(), ctx };
  const contacts = planeContacts(ctx);
  const onPlane = x => !contacts.has(x.net) || contacts.get(x.net)(...x.at);
  const gVias = ctx.vias.filter((v) => ctx.isGround(v.net) && onPlane(v));
  const thtG = ctx.pads.filter((p) => p.net && ctx.isGround(p.net) && p.tht === true && onPlane(p));
  const cands = gPads.map((p) => gVias.map((v, i) => ({ i, d: G.dist(p.at, v.at) })).filter((x) => x.d <= LIMIT && (ctx.board.layers === 2 || gVias[x.i].net === p.net)));
  const groups = groundPadGroups(ctx, gPads, LIMIT);
  const gIdx = groups.map((g) => [...new Set(g.flatMap((i) => cands[i].map((x) => x.i)))]);
  const { matched } = matchPadsToVias(gIdx);
  const covered = new Set();
  const uncovered = new Set();
  groups.forEach((g, k) => {
    const missing = new Set(g.filter((i) => !cands[i].length && !thtG.some((q) => q !== gPads[i] && (ctx.board.layers === 2 || q.net === gPads[i].net) && G.dist(q.at, gPads[i].at) <= LIMIT)));
    const groupMatched = !gIdx[k].length || matched.has(k);
    for (const i of g) {
      const id = `${gPads[i].ref}.${gPads[i].num}`;
      if (!missing.has(i) && groupMatched) covered.add(id);
      else uncovered.add(id);
    }
  });
  return { covered, uncovered, ctx };
}

/** 从 design.meta.wishboard.blockTracks（或 opts.blockTracks）把功能块内部走线映射到对应轨道下标。 */
export function resolveBlockTrackOwners(design, explicitList = null) {
  const tracks = (design && design.pcb && design.pcb.tracks) || [];
  const list = explicitList || (design && design.meta && design.meta.wishboard && design.meta.wishboard.blockTracks);
  const owners = new Array(tracks.length).fill(null);
  if (!Array.isArray(list) || !list.length) return owners;
  const pool = new Map();
  for (const item of list) {
    if (!item || !item.fp || !item.block) continue;
    if (!pool.has(item.fp)) pool.set(item.fp, []);
    pool.get(item.fp).push(item.block);
  }
  tracks.forEach((t, i) => {
    const fp = trackFingerprint(t);
    const bucket = pool.get(fp);
    if (bucket && bucket.length) owners[i] = bucket.shift();
  });
  return owners;
}

/** 检查是否在流水线工作目录里运行（04d1 暂不接流水线，避免第 7 步展开冲掉修改）。 */
export function isPipelineWorkDir(designPath) {
  if (!designPath) return false;
  const dir = path.dirname(path.resolve(designPath));
  return fs.existsSync(path.join(dir, 'state.json')) && fs.existsSync(path.join(dir, 'wish.txt'));
}

/** Liang–Barsky：计算线段 a→b 落在矩形 rect 内的参数区间 [t0, t1]，不相交返回 null。 */
function clipSegToRect(a, b, rect) {
  let t0 = 0;
  let t1 = 1;
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  for (const [p, q] of [[-dx, a[0] - rect.x1], [dx, rect.x2 - a[0]], [-dy, a[1] - rect.y1], [dy, rect.y2 - a[1]]]) {
    if (Math.abs(p) < 1e-12) {
      if (q < -1e-9) return null;
      continue;
    }
    const t = q / p;
    if (p < 0) {
      if (t > t1) return null;
      if (t > t0) t0 = t;
    } else {
      if (t < t0) return null;
      if (t < t1) t1 = t;
    }
  }
  return t0 <= t1 + 1e-9 ? [Math.max(0, t0), Math.min(1, t1)] : null;
}

const lerp = (a, b, t) => [r3(a[0] + (b[0] - a[0]) * t), r3(a[1] + (b[1] - a[1]) * t)];

/** 从单段 [a, b] 中减去落在 rect 内的部分，返回保留在 rect 之外的 0～2 段。 */
function subtractRectFromPiece(a, b, rect) {
  const iv = clipSegToRect(a, b, rect);
  if (!iv) return { changed: false, kept: [[a, b]] };
  const [t0, t1] = iv;
  const kept = [];
  if (t0 > 1e-6) {
    const p = lerp(a, b, t0);
    if (G.dist(a, p) > 1e-6) kept.push([a, p]);
  }
  if (t1 < 1 - 1e-6) {
    const q = lerp(a, b, t1);
    if (G.dist(q, b) > 1e-6) kept.push([q, b]);
  }
  return { changed: true, kept };
}

/** 获取一个走线槽位当前所有存活的几何线段列表 [[a, b], ...]。 */
function alivePiecesOfSlot(slot) {
  const out = [];
  for (const seg of slot.segments) {
    if (!seg.alive) continue;
    for (const pc of seg.pieces) out.push(pc);
  }
  return out;
}

/** 把走线槽位当前存活的片段串成 0～N 条折线；未动过的槽位原样返回 origTrack（逐字节不变）。 */
function materializeTrackSlot(slot) {
  if (!slot.touched) return [slot.origTrack];
  const pieces = alivePiecesOfSlot(slot);
  if (!pieces.length) return [];
  const polys = [];
  let cur = null;
  for (const [a, b] of pieces) {
    if (G.dist(a, b) <= 1e-6) continue;
    if (cur && G.dist(cur[cur.length - 1], a) <= 1e-4) cur.push(b);
    else {
      if (cur && cur.length >= 2) polys.push(cur);
      cur = [a, b];
    }
  }
  if (cur && cur.length >= 2) polys.push(cur);
  return polys.map((points) => ({ ...clone(slot.origTrack), points }));
}

/** 核对改线里写的层，返回数字；不是本板铜层就报出可选的层。 */
function checkedLayer(design, layer, where) {
  const copper = copperLayers(design), L = Number(layer);
  if (!copper.includes(L)) throw new InputError(`${where} layer 必须是 ${copper.map((x) => `${x}（${layerName(x)}）`).join('、')}之一，收到 ${layer ?? '空'}`);
  return L;
}

/** 找出网络中两个焊盘之间最短路径上的槽位段索引和过孔槽位。 */
function findBetweenElements(slots, ctx, net, padA, padB) {
  const nodes = new Map();
  const adj = new Map();
  const key = (L, p) => `${L}:${p[0].toFixed(2)},${p[1].toFixed(2)}`;
  const addNode = (k, L, p) => { if (!nodes.has(k)) { nodes.set(k, { k, L, p }); adj.set(k, []); } return k; };
  const addEdge = (a, b, w, meta) => { adj.get(a).push({ to: b, w, meta }); adj.get(b).push({ to: a, w, meta }); };

  const segs = [];
  for (const slot of slots.tracks) {
    if (slot.origTrack.net !== net) continue;
    slot.segments.forEach((seg, si) => {
      if (!seg.alive) return;
      for (const [a, b] of seg.pieces) {
        if (G.dist(a, b) > 1e-6) segs.push({ slot, si, a, b, layer: slot.origTrack.layer });
      }
    });
  }
  const activeVias = slots.vias.filter((s) => s.alive && s.item.net === net);

  for (const s of segs) {
    const cuts = [s.a, s.b];
    for (const o of segs) {
      if (o === s || o.layer !== s.layer) continue;
      for (const q of [o.a, o.b]) if (G.pointOnSegmentInterior(q, s.a, s.b, TOL)) cuts.push(q);
    }
    for (const v of activeVias) if (G.pointOnSegmentInterior(v.item.at, s.a, s.b, TOL)) cuts.push(v.item.at);
    const len = G.dist(s.a, s.b);
    const tOf = (q) => ((q[0] - s.a[0]) * (s.b[0] - s.a[0]) + (q[1] - s.a[1]) * (s.b[1] - s.a[1])) / (len * len);
    const sorted = cuts.map((q) => [tOf(q), q]).sort((x, y) => x[0] - y[0]);
    for (let i = 1; i < sorted.length; i += 1) {
      const p = sorted[i - 1][1]; const q = sorted[i][1];
      const d = G.dist(p, q);
      if (d <= 1e-6) continue;
      const k1 = addNode(key(s.layer, p), s.layer, p);
      const k2 = addNode(key(s.layer, q), s.layer, q);
      addEdge(k1, k2, d, { kind: 'seg', slot: s.slot, si: s.si });
    }
  }
  const nlist = [...nodes.values()];
  for (let i = 0; i < nlist.length; i += 1) {
    for (let j = i + 1; j < nlist.length; j += 1) {
      if (nlist[i].L === nlist[j].L && G.dist(nlist[i].p, nlist[j].p) <= TOL) addEdge(nlist[i].k, nlist[j].k, 0, { kind: 'join' });
    }
  }
  const copper = copperLayers(ctx.design);
  for (const v of activeVias) {
    linkVia({ nodes, key, addNode, addEdge }, copper, v.item.at, (v.item.diameter || 24) / 2 + TOL, 0.01, { kind: 'via', slot: v }, { kind: 'join' });
  }
  const allNodes = [...nodes.values()];
  for (const pd of ctx.pads.filter((p) => p.net === net)) {
    const inPad = allNodes.filter((n) => pd.layers.includes(n.L) && G.pointInRect(n.p, pd.rect, TOL));
    for (let i = 0; i < inPad.length; i += 1) {
      for (let j = i + 1; j < inPad.length; j += 1) addEdge(inPad[i].k, inPad[j].k, G.dist(inPad[i].p, inPad[j].p), { kind: 'join' });
    }
  }
  const padKeys = (pd) => allNodes.filter((n) => pd.layers.includes(n.L) && G.pointInRect(n.p, pd.rect, TOL)).map((n) => n.k);
  const srcKeys = padKeys(padA);
  const dstSet = new Set(padKeys(padB));
  if (!srcKeys.length || !dstSet.size) return null;

  const dist = new Map();
  const prev = new Map();
  const done = new Set();
  for (const k of srcKeys) dist.set(k, 0);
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

  const segHits = new Map();
  const viaHits = new Set();
  let cur = found;
  while (prev.has(cur)) {
    const { from, meta } = prev.get(cur);
    if (meta.kind === 'seg') {
      if (!segHits.has(meta.slot)) segHits.set(meta.slot, new Set());
      segHits.get(meta.slot).add(meta.si);
    } else if (meta.kind === 'via') {
      viaHits.add(meta.slot);
    }
    cur = from;
  }
  return { segHits, viaHits };
}

/** 把当前槽位组装成临时 design（供每一步的几何校验与 A* 寻路使用）。可选 filter 跳过指定槽位。 */
function materializeDesign(baseDesign, slots, { skipViaSlots = null, skipTrackSlots = null } = {}) {
  const d = clone(baseDesign);
  d.pcb = d.pcb || {};
  d.pcb.tracks = [];
  d.pcb.vias = [];
  const trackSources = [];
  const viaSources = [];
  const trackIdMap = [];
  const viaIdMap = [];
  const trackSlotMap = [];
  const viaSlotMap = [];
  for (const s of slots.tracks) {
    if (skipTrackSlots && skipTrackSlots.has(s)) continue;
    const list = materializeTrackSlot(s);
    for (const t of list) {
      d.pcb.tracks.push(t);
      trackSources.push(s.source);
      trackIdMap.push(s.id);
      trackSlotMap.push(s);
    }
  }
  for (const s of slots.vias) {
    if (!s.alive) continue;
    if (skipViaSlots && skipViaSlots.has(s)) continue;
    d.pcb.vias.push(s.item);
    viaSources.push(s.source);
    viaIdMap.push(s.id);
    viaSlotMap.push(s);
  }
  writeProvenance(d, trackSources, viaSources);
  return { design: d, trackSources, viaSources, trackIdMap, viaIdMap, trackSlotMap, viaSlotMap };
}

/**
 * 依据原文件槽位解析单个端点，并严格校验：
 *   1. tN / tN.M / vK 一律按原文件编号解析；
 *   2. 若引用的元素已被前面操作删掉 → 合法性错误；
 *   3. 若引用的元素不属于本条操作的网络 → 合法性错误。
 */
function resolveOrigEndpoint(spec, opNet, origDesign, ctxOrig, trackByOrigId, viaByOrigId) {
  if (typeof spec === 'string') {
    const s = spec.trim();
    if (/^v\d+$/.test(s)) {
      const el = parseElementRef(s, origDesign);
      const slot = viaByOrigId.get(el.id);
      if (!slot || !slot.alive) {
        return { ok: false, error: { kind: 'deleted_ref', obstacle: el.id, text: `端点引用了已被前面操作删掉的过孔 ${el.id}` } };
      }
      if (opNet && slot.item.net !== opNet) {
        return { ok: false, error: { kind: 'wrong_net_ref', obstacle: el.id, net: slot.item.net || null, text: `端点过孔 ${el.id} 属于网络 ${slot.item.net || '无网'}，不属于本条操作的网络 ${opNet}` } };
      }
      return { ok: true, ref: { kind: 'via', at: slot.item.at.slice(), via: slot.item, net: slot.item.net, layers: copperLayers(origDesign), label: el.id } };
    }
    if (/^t\d+(\.\d+)?$/.test(s)) {
      const el = parseElementRef(s, origDesign);
      const slot = trackByOrigId.get(trackId(el.ti));
      let segs = [];
      if (el.kind === 'segment') {
        const seg = slot && slot.segments[el.si];
        if (!seg || !seg.alive || !seg.pieces.length) {
          return { ok: false, error: { kind: 'deleted_ref', obstacle: el.id, text: `端点引用了已被前面操作删掉的线段 ${el.id}` } };
        }
        segs = seg.pieces;
      } else {
        segs = slot ? alivePiecesOfSlot(slot) : [];
        if (!segs.length) {
          return { ok: false, error: { kind: 'deleted_ref', obstacle: el.id, text: `端点引用了已被前面操作删掉的走线 ${el.id}` } };
        }
      }
      if (opNet && slot.origTrack.net !== opNet) {
        return { ok: false, error: { kind: 'wrong_net_ref', obstacle: el.id, net: slot.origTrack.net || null, text: `端点走线 ${el.id} 属于网络 ${slot.origTrack.net || '无网'}，不属于本条操作的网络 ${opNet}` } };
      }
      return {
        ok: true,
        ref: {
          kind: el.kind,
          isTrackRef: true,
          segments: segs,
          at: segs[0][0].slice(),
          net: slot.origTrack.net,
          layers: [slot.origTrack.layer],
          label: el.id
        }
      };
    }
  }
  const ref = resolvePointRef(spec, ctxOrig, origDesign);
  if (ref.kind === 'pad' && opNet && ref.net !== opNet) {
    return { ok: false, error: { kind: 'wrong_net_ref', obstacle: ref.label, net: ref.net || null, text: `端点焊盘 ${ref.label} 属于网络 ${ref.net || '无网'}，不属于本条操作的网络 ${opNet}` } };
  }
  return { ok: true, ref };
}

/**
 * 解析折线/路径端点列表中的走线编号引用（第 1.3 节）：
 *   - 走线/线段编号作端点时，取线上离相邻对方最近的点；
 *   - 相邻双方都用走线/线段编号时，取两条线之间距离最近的一对点。
 */
function finalizeEndpointSequence(refs) {
  const out = refs.map((r) => ({ ...r, at: r.at ? r.at.slice() : null }));
  const isTrack = (r) => Boolean(r && r.isTrackRef && Array.isArray(r.segments) && r.segments.length);
  for (let i = 0; i < out.length; i += 1) {
    if (!isTrack(out[i])) continue;
    const prev = i > 0 ? out[i - 1] : null;
    const next = i + 1 < out.length ? out[i + 1] : null;
    // 优先取固定坐标/焊盘/过孔的相邻点作为对方；若两侧均是走线引用，与相邻走线求最近点对
    const fixedNeighbor = (prev && !isTrack(prev)) ? prev : (next && !isTrack(next)) ? next : null;
    if (fixedNeighbor) {
      out[i].at = closestPointOnSegList(fixedNeighbor.at, out[i].segments);
    } else if (next && isTrack(next)) {
      const [pA, pB] = closestPairBetweenSegLists(out[i].segments, next.segments);
      out[i].at = pA;
      next.at = pB;
      next._paired = true;
    } else if (prev && isTrack(prev)) {
      if (!out[i]._paired) {
        const [pA, pB] = closestPairBetweenSegLists(prev.segments, out[i].segments);
        if (!prev._paired) prev.at = pA;
        out[i].at = pB;
      }
    }
  }
  return out;
}

/** 格式化单条几何违规（含撞到的编号、网络和差多少 mil）。 */
function describeViolation(v, S, trackIdMap, viaIdMap, requiredClearance) {
  const ob = v.obstacle || {};
  let id = ob.id || '未知障碍';
  if (ob.kind === 'track' && ob.track != null && trackIdMap[ob.track]) id = trackIdMap[ob.track];
  else if (ob.kind === 'via' && ob.via != null && viaIdMap[ob.via]) id = viaIdMap[ob.via];
  const net = ob.net || null;
  const dist = r1(v.distance);
  if (ob.kind === 'edge') {
    const req = r1(S.edgeClearance);
    const shortBy = r1(Math.max(0, req - v.distance));
    return { kind: 'edge', obstacle: '板边', net: null, distance_mil: dist, required_mil: req, shortBy_mil: shortBy, text: `离板边 ${dist} mil（需要 ≥ ${req} mil，差 ${shortBy} mil）` };
  }
  if (ob.kind === 'zone') {
    return { kind: 'zone', obstacle: ob.id, net: null, distance_mil: dist, required_mil: 0, shortBy_mil: r1(Math.max(0, -v.distance)), text: `穿过 ${ob.ref} 下方敏感禁走线区（WL-SIG-006，异网禁止进入）` };
  }
  if (ob.kind === 'keepout') {
    const shortBy = r1(Math.max(0, -v.distance));
    return { kind: 'keepout', obstacle: ob.id, net: null, distance_mil: dist, required_mil: 0, shortBy_mil: shortBy, text: `进入禁布区 ${ob.id}${ob.reason ? `（${ob.reason}）` : ''}（侵入 ${shortBy} mil）` };
  }
  const req = r1(requiredClearance);
  const shortBy = r1(Math.max(0, req - v.distance));
  const kind = v.distance <= 0 ? 'short' : 'clearance';
  return {
    kind,
    obstacle: id,
    net,
    distance_mil: dist,
    required_mil: req,
    shortBy_mil: shortBy,
    text: `${kind === 'short' ? '短路' : '间距不足'}：撞到 ${id}${net ? `（${net}）` : ''}，实测 ${dist} mil，需要 ≥ ${req} mil，差 ${shortBy} mil`
  };
}

/** 为 route 操作的端点生成 A* 候选项（支持焊盘、过孔、已有走线或自由坐标）。 */
function routeEndpointCands(S, info, ref, layers, role, arms) {
  const g = S.grid;
  const code = S.codeOf(info.net);
  const ground = S.isGround(info.net);
  const tab = S.width(info.w).live;
  const cands = [];
  const seen = new Set();
  const push = (t) => {
    const k = `${t.L}:${t.c}`;
    if (seen.has(k)) return;
    seen.add(k);
    cands.push(t);
  };

  if (ref.kind === 'pad' && ref.pad) {
    const padObs = S.fixedObs.find((o) => o.kind === 'pad' && o.ref === ref.pad.ref && o.num === ref.pad.num);
    if (padObs) {
      const terms = S.terminalsOf([padObs], { net: info.net, w: info.w, wn: info.wn, layers, role, neckAll: false, arms }, new Set());
      for (const t of terms) push(t);
      if (!terms.length && info.wn) {
        const neckTerms = S.terminalsOf([padObs], { net: info.net, w: info.w, wn: info.wn, layers, role, neckAll: true, arms }, new Set());
        for (const t of neckTerms) push(t);
      }
    }
  }
  if (!cands.length) {
    const effLayers = ref.layers ? layers.filter((l) => ref.layers.includes(l)) : layers;
    const snapR = Math.max(g.step * 2, 15);
    const { i1, i2, j1, j2 } = g.range(ref.at[0] - snapR, ref.at[1] - snapR, ref.at[0] + snapR, ref.at[1] + snapR);
    const local = [];
    for (const L of effLayers) {
      const off = g.off(L);
      for (let j = j1; j <= j2; j += 1) {
        for (let i = i1; i <= i2; i += 1) {
          const c = g.cell(i, j);
          if (!passable(tab[off + c], code, ground)) continue;
          const p = [i * g.step, j * g.step];
          const d = G.dist(p, ref.at);
          if (d <= snapR + 1e-6) {
            const stub = d > 1e-3 ? { L, T: p, P: ref.at.slice(), d: -1, len: d, width: info.w, pad: null, mask: 0xff } : null;
            local.push({ L, c, mask: 0xff, cost: d * 1.2, stub, at: p });
          }
        }
      }
    }
    local.sort((a, b) => a.cost - b.cost || a.L - b.L || a.c - b.c);
    for (const t of local.slice(0, 12)) push(t);
  }
  return cands;
}

/** 执行单条 route 操作（使用现有 A* + 走廊约束 + 过孔上限）。 */
function runRouteOp(S, op, origDesign, ctxOrig, trackByOrigId, viaByOrigId, curDesign, trackIdMap, viaIdMap) {
  const net = op.net;
  const dw = declaredWidth(curDesign, net);
  const reqW = Math.max(dw ? dw.width : Number(S.rules.trackWidth), S.rules.minTrack || 0);
  const w = op.width !== undefined ? Number(op.width) : reqW;
  if (w < reqW - EPS) {
    return { ok: false, errors: [{ kind: 'width', text: `网络 ${net} 指定线宽 ${w} mil 低于声明线宽 ${reqW} mil` }] };
  }
  const cur = S.ctx.currentOf(net);
  const mA = cur ? cur.mA : 0;
  const need = mA ? Math.ceil(ipcWidthMil(mA / 1000) - 1e-9) : 0;
  const wn = Math.max(S.neckWidth(net), need);
  const sens = new Set(sensitiveNetsOf(S.ctx).nets);
  const isSens = sens.has(net);
  const baseVia = mA >= 500 ? S.p.cost.viaHighCurrent : S.p.cost.via;
  const layers = Array.isArray(op.layers) && op.layers.length
    ? S.copper.filter((L) => op.layers.map(Number).includes(L))
    : (op.layer ? [Number(op.layer)] : S.layers);
  const info = {
    net, w, wn: wn < w ? wn : null, mA,
    sensitive: isSens,
    layers,
    viaCost: isSens ? baseVia / S.p.cost.sensitiveWeight : baseVia,
    own: S.ownBlocks(net),
    ownConn: S.ownConnectors(net)
  };

  // 所有编号均按原文件槽位解析，并校验未删、同网、走线取最近点
  const rawSpecs = [op.from, ...(op.via || []), op.to];
  const resolvedList = [];
  const refErrors = [];
  for (const spec of rawSpecs) {
    const r = resolveOrigEndpoint(spec, net, origDesign, ctxOrig, trackByOrigId, viaByOrigId);
    if (!r.ok) refErrors.push(r.error);
    else resolvedList.push(r.ref);
  }
  if (refErrors.length) return { ok: false, errors: refErrors };
  const waypoints = finalizeEndpointSequence(resolvedList);

  // 解析走廊区域（corridor 或 region）
  const corridorRects = [];
  const rawCorr = op.corridor !== undefined ? op.corridor : op.region;
  if (rawCorr !== undefined) {
    const isRectArr = Array.isArray(rawCorr) && rawCorr.length === 4 && rawCorr.every((x) => typeof x === 'number');
    const list = (Array.isArray(rawCorr) && !isRectArr) ? rawCorr : [rawCorr];
    for (const rSpec of list) corridorRects.push(parseRegion(rSpec, curDesign.board).rect);
  }
  const g = S.grid;
  const baseCellOk = corridorRects.length
    ? (ni, nj) => {
      const x = ni * g.step; const y = nj * g.step;
      return corridorRects.some((r) => x >= r.x1 - g.step && x <= r.x2 + g.step && y >= r.y1 - g.step && y <= r.y2 + g.step);
    }
    : null;

  const arms = S.arms(S.netCopper(net));
  const maxVias = op.maxVias !== undefined ? Number(op.maxVias) : null;

  const tryPlan = (planLayers, allowVia) => {
    const allTracks = [];
    const allVias = [];
    let curState = null;

    for (let k = 0; k < waypoints.length - 1; k += 1) {
      const aRef = waypoints[k];
      const bRef = waypoints[k + 1];
      const srcs = curState
        ? [{ L: curState.L, c: curState.c, mask: 0xff, cost: 0, stub: null, at: curState.at }]
        : routeEndpointCands(S, info, aRef, planLayers, 'source', arms);
      const dstCands = routeEndpointCands(S, info, bRef, planLayers, 'target', arms);
      if (!srcs.length || !dstCands.length) {
        return { ok: false, why: !srcs.length ? `起点 ${aRef.label} 周围没有合法的出线格点` : `终点 ${bRef.label} 周围没有合法的进线格点` };
      }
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

      const P = {
        net, code: S.codeOf(net), ground: S.isGround(net), w: info.w,
        layers: planLayers, allowVia,
        viaCost: info.viaCost, sensitive: info.sensitive, own: info.own, ownConn: info.ownConn,
        sources: srcs, targets, boxes: [box], mode: 'strict', diagMax: S.p.diagMax,
        cellOk: baseCellOk, limit: 400000
      };
      const res = search(S, P);
      if (!res.ok) return { ok: false, why: `第 ${k + 1} 段（${aRef.label} → ${bRef.label}）在给定约束下找不到合法路径` };
      const pieces = buildPieces(S, P, res);
      allTracks.push(...pieces.tracks);
      allVias.push(...pieces.vias);
      const lastNode = res.nodes[res.nodes.length - 1];
      curState = { L: lastNode.L, c: lastNode.c, at: g.xy(lastNode.c), d: lastNode.d === NONE ? -1 : lastNode.d };
    }
    return { ok: true, tracks: allTracks, vias: allVias };
  };

  let res = null;
  if (maxVias === 0) {
    let best = null;
    for (const L of layers) {
      const cand = tryPlan([L], false);
      if (cand.ok) {
        const len = cand.tracks.reduce((a, t) => a + G.polylineLength(t.points), 0);
        if (!best || len < best.len) best = { ...cand, len };
      }
    }
    res = best || { ok: false, why: `在 maxVias = 0（层 ${layers.join('/')}）限制下找不到合法路径` };
  } else {
    res = tryPlan(layers, layers.length > 1);
    if (res.ok && maxVias !== null && res.vias.length > maxVias) {
      res = { ok: false, why: `寻路用了 ${res.vias.length} 个过孔，超过 maxVias = ${maxVias}` };
    }
  }

  if (!res.ok) {
    return { ok: false, errors: [{ kind: 'route_failed', text: res.why }] };
  }

  // 真实几何复核（与 Space.check / checkVia 同一套）
  const viols = [];
  for (const t of res.tracks) {
    for (let i = 1; i < t.points.length; i += 1) {
      for (const v of S.check(net, t.layer, t.points[i - 1], t.points[i], t.width)) {
        viols.push(describeViolation(v, S, trackIdMap, viaIdMap, S.clearance));
      }
    }
  }
  for (const v of res.vias) {
    for (const x of S.checkVia(net, v.at)) {
      const req = x.obstacle && x.obstacle.kind === 'pad' && x.obstacle.net === net ? S.p.sameNetViaToPad : S.clearance;
      viols.push(describeViolation(x, S, trackIdMap, viaIdMap, req));
    }
  }
  if (viols.length) return { ok: false, errors: viols };

  return {
    ok: true,
    tracks: res.tracks.map((t) => ({ net, layer: t.layer, width: t.width, points: t.points.map((p) => [r3(p[0]), r3(p[1])]) })),
    vias: res.vias.map((v) => ({ net, at: [r3(v.at[0]), r3(v.at[1])], diameter: S.via.D, drill: S.via.drill }))
  };
}

/**
 * 改线后同步 T 形接头泪滴声明（审核意见第 1.7 节）：
 * - 新出现的 T 形接头按 wish route 同一套办法补上声明；
 * - 对应 T 形接头已不存在的：工具声明删掉，作者声明保留并在报告里提示。
 */
function syncTeardropsAfterEdit(outDesign, geometry) {
  const ctxAfter = buildContext({ design: outDesign, geometry });
  const teeInfo = inspectTeeJunctions(ctxAfter);
  const tol = (ctxAfter.layout && ctxAfter.layout.routeBeauty && ctxAfter.layout.routeBeauty.teardropTol)
    ? ctxAfter.layout.routeBeauty.teardropTol.v
    : 2;
  const existing = (outDesign.meta && outDesign.meta.layout && Array.isArray(outDesign.meta.layout.teardrops))
    ? clone(outDesign.meta.layout.teardrops)
    : [];
  const prevAutoKeys = new Set(
    (outDesign.meta && outDesign.meta.wishboard && outDesign.meta.wishboard.routing
      && outDesign.meta.wishboard.routing.auto && Array.isArray(outDesign.meta.wishboard.routing.auto.teardrops))
      ? outDesign.meta.wishboard.routing.auto.teardrops
      : []
  );
  const isToolTd = (td) => prevAutoKeys.has(tdKey(td)) || td.note === TOOL_TEARDROP_NOTE;
  const coversAnyTee = (td) => teeInfo.tees.some((t) => t.net === td.net
    && Number(t.layer) === Number(td.layer)
    && Array.isArray(td.at)
    && G.dist(t.at, td.at) <= tol + 1e-6);

  const kept = [];
  const removedTool = [];
  const staleAuthor = [];
  const nextAutoKeys = [];

  for (const td of existing) {
    const active = coversAnyTee(td);
    const tool = isToolTd(td);
    if (active) {
      kept.push(td);
      if (tool) nextAutoKeys.push(tdKey(td));
    } else if (tool) {
      removedTool.push({ net: td.net, layer: td.layer, at: td.at });
    } else {
      kept.push(td);
      staleAuthor.push({ net: td.net, layer: td.layer, at: td.at, note: td.note || null });
    }
  }

  const added = teeInfo.uncovered.map((t) => ({
    at: [r1(t.at[0]), r1(t.at[1])],
    net: t.net,
    layer: t.layer,
    trunkWidth: t.trunkWidth,
    branchWidth: t.branchWidth,
    note: TOOL_TEARDROP_NOTE
  }));
  for (const td of added) nextAutoKeys.push(tdKey(td));

  const all = [...kept, ...added].sort((a, b) => byName(a.net, b.net)
    || Number(a.layer) - Number(b.layer) || Number(a.at[0]) - Number(b.at[0]) || Number(a.at[1]) - Number(b.at[1]));

  outDesign.meta = outDesign.meta || {};
  if (all.length) {
    outDesign.meta.layout = outDesign.meta.layout || {};
    outDesign.meta.layout.teardrops = all;
  } else if (outDesign.meta.layout && Array.isArray(outDesign.meta.layout.teardrops)) {
    delete outDesign.meta.layout.teardrops;
  }
  outDesign.meta.wishboard = outDesign.meta.wishboard || {};
  outDesign.meta.wishboard.routing = outDesign.meta.wishboard.routing || {};
  outDesign.meta.wishboard.routing.auto = outDesign.meta.wishboard.routing.auto || { tracks: { from: 0, count: 0 }, vias: { from: 0, count: 0 } };
  outDesign.meta.wishboard.routing.auto.teardrops = [...new Set(nextAutoKeys)];

  return { added, removedTool, staleAuthor, total: all.length };
}

/**
 * 原子执行一组 route edit 操作。不修改输入 design。
 * @param {object} design
 * @param {object} geometry
 * @param {object} editsDoc 符合 schemas/route-edits.schema.json 的对象
 * @param {{ release?: string[], designPath?: string, params?: object, author?: boolean, skipMetrics?: boolean, previewSpace?: Space, checkAngles?: boolean }} [opts]
 */
export function editRoutes(design, geometry, editsDoc, opts = {}) {
  if (!geometry) throw new InputError('wish route edit 需要 --geometry <geometry.json>');
  if (opts.designPath && !opts.allowPipeline && isPipelineWorkDir(opts.designPath)) {
    throw new InputError('检测到流水线工作目录（含 state.json 与 wish.txt）：流水线中请改用 wish route review --work <工作目录>，不要直接运行 wish route edit');
  }
  const schemaErrs = validateWith('route-edits', editsDoc);
  if (schemaErrs.length) {
    throw new InputError(`edits.json 格式错误：${schemaErrs.slice(0, 5).map((e) => `${e.path || '根'}: ${e.msg}`).join('；')}`);
  }
  const actualHash = routesHash(design);
  if (editsDoc.routesHash !== actualHash) {
    throw new InputError(`布线指纹不匹配（防止删错线）：edits.json 写的是 ${editsDoc.routesHash}，当前 design.json 是 ${actualHash}`);
  }

  const releaseSet = new Set(opts.release || []);
  const p = resolveParams(opts.params);
  const provBefore = resolveProvenance(design);
  const blockOwners = resolveBlockTrackOwners(design, opts.blockTracks || null);
  const origTracks = (design.pcb && design.pcb.tracks) || [];
  const origVias = (design.pcb && design.pcb.vias) || [];
  // 单笔只读预览：只允许一个 draw。几何沿用当前快照，不克隆整板或分析地扇出覆盖率。
  const preview = opts.previewSpace;
  if (preview && (editsDoc.edits.length !== 1 || editsDoc.edits[0].op !== 'draw')) throw new InputError('只能预览单笔画线');
  const ctxOrig = preview?.ctx || buildContext({ design, geometry });
  const drawSource = opts.author ? 'author' : 'model';
  const metricsBefore = opts.skipMetrics ? null : opts.metricsBefore || measureRouting(design, geometry, { ctx: ctxOrig, includeCongestion: false });
  const coveredBefore = preview ? null : groundPadCoverage(design, geometry).covered;
  const hasGroundPour = (ctxOrig.layout.pours || []).some((pr) => ctxOrig.isGround(pr.net));
  const prevAutoStitchSet = new Set(
    (design.meta && design.meta.wishboard && design.meta.wishboard.routing
      && design.meta.wishboard.routing.auto && Array.isArray(design.meta.wishboard.routing.auto.stitchVias))
      ? design.meta.wishboard.routing.auto.stitchVias
      : []
  );

  // 按原文件编号建立稳定槽位表：
  //   - 每条原始走线 t1..tN 按段保存存活状态与片段，支持同一条线删多段、先删段再删整条；
  //   - 未点名的走线槽位保持 touched=false，最终逐字节原样输出 origTrack。
  const makeTrackSlot = (id, origIndex, trackObj, source, touched = false, blockId = null) => {
    const origCopy = clone(trackObj);
    const pts = origCopy.points || [];
    const segments = [];
    for (let si = 0; si < pts.length - 1; si += 1) {
      segments.push({ alive: true, pieces: [[pts[si], pts[si + 1]]] });
    }
    return { id, origIndex, origTrack: origCopy, source, touched, blockId, segments };
  };

  const slots = {
    tracks: origTracks.map((t, i) => makeTrackSlot(trackId(i), i, t, provBefore.tracks[i] || 'author', false, blockOwners[i])),
    vias: origVias.map((v, i) => ({
      id: viaId(i),
      origIndex: i,
      item: clone(v),
      source: provBefore.vias[i] || 'author',
      isThermal: isThermalVia(v, ctxOrig.pads),
      alive: true,
      touched: false
    }))
  };
  const trackByOrigId = new Map(slots.tracks.map((s) => [s.id, s]));
  const viaByOrigId = new Map(slots.vias.map((s) => [s.id, s]));

  const opLogs = [];
  const failures = [];
  const touchedManual = [];
  const affectedRects = [];

  // 工具生成的地过孔让位跟踪（任务 04e 第 2.4 节）
  const yieldedGndViaMap = new Map(); // id -> { slot, kind: 'stitch'|'fanout' }
  const yieldedGndTrackIds = new Set();

  const isYieldableGndVia = (vSlot) => Boolean(
    vSlot && vSlot.alive && vSlot.source === 'tool' && !vSlot.isThermal && ctxOrig.isGround(vSlot.item.net)
  );
  const isYieldableGndTrack = (tSlot) => Boolean(
    tSlot && tSlot.source === 'tool' && !tSlot.blockId && ctxOrig.isGround(tSlot.origTrack.net)
      && alivePiecesOfSlot(tSlot).length > 0
  );
  const classifyToolGndVia = (vSlot) => {
    if (prevAutoStitchSet.has(viaPosKey(vSlot.item))) return 'stitch';
    // 看是否有工具 GND 扇出引线接到这个过孔，或在 100 mil 内有贴片地焊盘
    const rad = (Number(vSlot.item.diameter) || 24) / 2 + 2;
    const hasStub = slots.tracks.some((ts) => ts.source === 'tool' && ctxOrig.isGround(ts.origTrack.net)
      && (ts.origTrack.points || []).some((pt) => G.dist(pt, vSlot.item.at) <= rad));
    if (hasStub) return 'fanout';
    return 'stitch';
  };

  const recordTrackBox = (t) => {
    if (t && Array.isArray(t.points) && t.points.length) affectedRects.push(G.expandRect(G.rectOfPoints(t.points), 40));
  };
  const recordViaBox = (v) => {
    if (v && Array.isArray(v.at)) affectedRects.push({ x1: v.at[0] - 40, y1: v.at[1] - 40, x2: v.at[0] + 40, y2: v.at[1] + 40 });
  };

  const yieldToolGndVia = (vSlot) => {
    if (!isYieldableGndVia(vSlot)) return;
    const kind = classifyToolGndVia(vSlot);
    vSlot.alive = false;
    vSlot.touched = true;
    recordViaBox(vSlot.item);
    if (!yieldedGndViaMap.has(vSlot.id)) yieldedGndViaMap.set(vSlot.id, { slot: vSlot, kind });
    // 同步让开仅挂在这个地过孔上的工具地扇出短引线，避免留下死头
    const rad = (Number(vSlot.item.diameter) || 24) / 2 + 2;
    for (const tSlot of slots.tracks) {
      if (!isYieldableGndTrack(tSlot)) continue;
      const pts = tSlot.origTrack.points || [];
      if (pts.some((pt) => G.dist(pt, vSlot.item.at) <= rad)) {
        for (const seg of tSlot.segments) { seg.alive = false; seg.pieces = []; }
        tSlot.touched = true;
        yieldedGndTrackIds.add(tSlot.id);
        recordTrackBox(tSlot.origTrack);
      }
    }
  };

  const yieldToolGndTrack = (tSlot) => {
    if (!isYieldableGndTrack(tSlot)) return;
    const pts = tSlot.origTrack.points || [];
    for (const seg of tSlot.segments) { seg.alive = false; seg.pieces = []; }
    tSlot.touched = true;
    yieldedGndTrackIds.add(tSlot.id);
    recordTrackBox(tSlot.origTrack);
    // 若该工具地引线端点接着某个工具地过孔，一并让开（改完后会重新扇出/补孔）
    for (const vSlot of slots.vias) {
      if (!isYieldableGndVia(vSlot)) continue;
      const rad = (Number(vSlot.item.diameter) || 24) / 2 + 2;
      if (pts.some((pt) => G.dist(pt, vSlot.item.at) <= rad)) yieldToolGndVia(vSlot);
    }
  };

  const checkCanRip = (slot, opIdx, netOf, idOf) => {
    if (slot.blockId) {
      failures.push({
        opIndex: opIdx,
        op: 'rip',
        reason: editsDoc.edits[opIdx].reason,
        errors: [{
          kind: 'protected_block',
          obstacle: idOf,
          block: slot.blockId,
          net: netOf || null,
          text: `禁止修改功能块 ${slot.blockId} 内部的模板走线 ${idOf}（${netOf || '无网'}）：功能块内部走线来自验证过的模板，不开放修改`
        }]
      });
      return false;
    }
    if (!opts.author && slot.source === 'author' && !releaseSet.has(netOf)) {
      failures.push({
        opIndex: opIdx,
        op: 'rip',
        reason: editsDoc.edits[opIdx].reason,
        errors: [{
          kind: 'protected_author',
          obstacle: idOf,
          net: netOf || null,
          text: `禁止删除作者手画的 ${idOf}（${netOf || '无网'}，source=author）；删作者线须同时在命令中加 --release ${netOf || '<网络>'}`
        }]
      });
      return false;
    }
    if (slot.source === 'author' || slot.source === 'model') {
      touchedManual.push({ id: idOf, net: netOf || null, source: slot.source, opIndex: opIdx });
    }
    return true;
  };

  for (let opIdx = 0; opIdx < editsDoc.edits.length; opIdx += 1) {
    const op = editsDoc.edits[opIdx];

    if (op.op === 'rip') {
      if (op.layer !== undefined) checkedLayer(design, op.layer, `第 ${opIdx + 1} 条 rip 操作的`);
      const removed = [];
      const opErrors = [];
      const prevFailCount = failures.length;
      const targets = op.targets ? op.targets : (op.target ? [op.target] : []);
      const hasBetween = Array.isArray(op.between);
      const hasRegion = op.region !== undefined;
      if (!targets.length && !hasBetween && !hasRegion) {
        throw new InputError(`第 ${opIdx + 1} 条 rip 操作缺少目标（需要 target/targets、net+between 或 net+region）`);
      }

      // 方式 1：按原文件编号删除（t12、t12.3、v7）
      for (const spec of targets) {
        const el = parseElementRef(spec, design);
        if (el.kind === 'via') {
          const slot = viaByOrigId.get(el.id);
          if (!slot || !slot.alive) {
            opErrors.push({ kind: 'already_deleted', obstacle: el.id, text: `过孔 ${el.id} 已被删过，无法重复删除` });
            continue;
          }
          if (!checkCanRip(slot, opIdx, slot.item.net, el.id)) continue;
          slot.alive = false;
          slot.touched = true;
          recordViaBox(slot.item);
          removed.push(el.id);
        } else if (el.kind === 'track') {
          const slot = trackByOrigId.get(el.id);
          const aliveSegs = slot ? slot.segments.filter((seg) => seg.alive) : [];
          if (!aliveSegs.length) {
            opErrors.push({ kind: 'already_deleted', obstacle: el.id, text: `走线 ${el.id} 已全部删过，无法重复删除` });
            continue;
          }
          if (!checkCanRip(slot, opIdx, slot.origTrack.net, el.id)) continue;
          for (const seg of slot.segments) { seg.alive = false; seg.pieces = []; }
          slot.touched = true;
          recordTrackBox(slot.origTrack);
          removed.push(el.id);
        } else if (el.kind === 'segment') {
          const slot = trackByOrigId.get(trackId(el.ti));
          const seg = slot && slot.segments[el.si];
          if (!seg || !seg.alive) {
            opErrors.push({ kind: 'already_deleted', obstacle: el.id, text: `线段 ${el.id} 已被删过，无法重复删除` });
            continue;
          }
          if (!checkCanRip(slot, opIdx, slot.origTrack.net, el.id)) continue;
          seg.alive = false;
          seg.pieces = [];
          slot.touched = true;
          recordTrackBox(slot.origTrack);
          removed.push(el.id);
        }
      }

      // 方式 2：某网络两焊盘之间
      if (hasBetween) {
        if (!op.net) throw new InputError(`第 ${opIdx + 1} 条 rip 操作使用 between 时必须指定 net`);
        const padA = parsePadRef(op.between[0], ctxOrig);
        const padB = parsePadRef(op.between[1], ctxOrig);
        const found = findBetweenElements(slots, ctxOrig, op.net, padA, padB);
        if (!found || (found.segHits.size === 0 && found.viaHits.size === 0)) {
          opErrors.push({ kind: 'not_found', text: `网络 ${op.net} 在 ${op.between[0]} 与 ${op.between[1]} 之间未找到可删的走线段或过孔` });
        } else {
          for (const [slot, segSet] of found.segHits) {
            const toRip = [...segSet].filter((si) => slot.segments[si] && slot.segments[si].alive);
            if (!toRip.length) continue;
            if (!checkCanRip(slot, opIdx, slot.origTrack.net, slot.id)) continue;
            for (const si of toRip) {
              slot.segments[si].alive = false;
              slot.segments[si].pieces = [];
              removed.push(`${slot.id}.${si + 1}`);
            }
            slot.touched = true;
            recordTrackBox(slot.origTrack);
          }
          for (const vSlot of found.viaHits) {
            if (!vSlot.alive) continue;
            if (!checkCanRip(vSlot, opIdx, vSlot.item.net, vSlot.id)) continue;
            vSlot.alive = false;
            vSlot.touched = true;
            recordViaBox(vSlot.item);
            removed.push(vSlot.id);
          }
        }
      }

      // 方式 3：某区域内某网络的线（只删落在区域里的部分）
      if (hasRegion) {
        if (!op.net) throw new InputError(`第 ${opIdx + 1} 条 rip 操作使用 region 时必须指定 net`);
        const reg = parseRegion(op.region, design.board);
        affectedRects.push(reg.rect);
        let regionHits = 0;
        for (const slot of slots.tracks) {
          if (slot.origTrack.net !== op.net) continue;
          if (op.layer && slot.origTrack.layer !== op.layer) continue;
          let slotChanged = false;
          const nextSegPieces = [];
          for (const seg of slot.segments) {
            if (!seg.alive) { nextSegPieces.push(null); continue; }
            const newPieces = [];
            let segChanged = false;
            for (const [a, b] of seg.pieces) {
              const sub = subtractRectFromPiece(a, b, reg.rect);
              if (sub.changed) segChanged = true;
              newPieces.push(...sub.kept);
            }
            if (segChanged) slotChanged = true;
            nextSegPieces.push({ alive: newPieces.length > 0, pieces: newPieces });
          }
          if (!slotChanged) continue;
          if (!checkCanRip(slot, opIdx, slot.origTrack.net, slot.id)) continue;
          slot.segments.forEach((seg, si) => {
            if (nextSegPieces[si] !== null) {
              seg.alive = nextSegPieces[si].alive;
              seg.pieces = nextSegPieces[si].pieces;
            }
          });
          slot.touched = true;
          regionHits += 1;
          removed.push(alivePiecesOfSlot(slot).length ? `${slot.id}(区域裁剪)` : slot.id);
        }
        for (const vSlot of slots.vias) {
          if (!vSlot.alive || vSlot.item.net !== op.net) continue;
          if (!G.pointInRect(vSlot.item.at, reg.rect, 0)) continue;
          if (!checkCanRip(vSlot, opIdx, vSlot.item.net, vSlot.id)) continue;
          vSlot.alive = false;
          vSlot.touched = true;
          regionHits += 1;
          removed.push(vSlot.id);
        }
        if (regionHits === 0 && failures.length === prevFailCount) {
          opErrors.push({ kind: 'nothing_ripped', text: `区域 ${reg.label} 内没有网络 ${op.net} 的走线或过孔，未删到任何内容` });
        }
      }

      if (removed.length === 0 && opErrors.length === 0 && failures.length === prevFailCount) {
        opErrors.push({ kind: 'nothing_ripped', text: 'rip 操作未删到任何走线或过孔' });
      }
      if (opErrors.length) {
        failures.push({ opIndex: opIdx, op: 'rip', reason: op.reason, net: op.net || null, errors: opErrors });
      }
      opLogs.push({ opIndex: opIdx, op: 'rip', reason: op.reason, removed });
      continue;
    }

    // draw 和 route 都需要基于当前状态构建 Space 进行几何检查
    let mat = preview ? { design, trackSlotMap: slots.tracks, viaSlotMap: slots.vias,
      trackIdMap: slots.tracks.map(s => s.id), viaIdMap: slots.vias.map(s => s.id) } : materializeDesign(design, slots);
    let S = preview || new Space(mat.design, geometry, p, { checkOnly: op.op === 'draw', allLayers: true });

    if (op.op === 'draw') {
      if (!op.net) throw new InputError(`第 ${opIdx + 1} 条 draw 操作缺少 net`);
      const hasPts = Array.isArray(op.points) && op.points.length >= 2;
      const hasVias = Array.isArray(op.vias) && op.vias.length > 0;
      if (!hasPts && !hasVias) throw new InputError(`第 ${opIdx + 1} 条 draw 操作至少需要 points 或 vias`);

      const dw = declaredWidth(mat.design, op.net);
      const reqW = Math.max(dw ? dw.width : Number(S.rules.trackWidth), S.rules.minTrack || 0);
      const w = op.width !== undefined ? Number(op.width) : reqW;
      const errors = [];

      let resolvedPts = [];
      let layer = op.layer !== undefined ? Number(op.layer) : 1;
      if (hasPts) {
        checkedLayer(design, op.layer, `第 ${opIdx + 1} 条 draw 操作绘制走线时`);
        const rawRefs = [];
        for (const ptSpec of op.points) {
          const r = resolveOrigEndpoint(ptSpec, op.net, design, ctxOrig, trackByOrigId, viaByOrigId);
          if (!r.ok) errors.push(r.error);
          else if (r.ref.layers && !r.ref.layers.includes(layer)) errors.push({ kind: 'wrong_layer_ref', text: `端点 ${r.ref.label} 不在${layerName(layer)}，跨层需要过孔` });
          else rawRefs.push(r.ref);
        }
        if (!errors.length) {
          const finalRefs = finalizeEndpointSequence(rawRefs);
          resolvedPts = finalRefs.map((ref) => ref.at.map(r3));
          // 线宽校验：不能比声明线宽窄（短焊盘引出收窄除外）
          if (w < reqW - EPS) {
            const totalLen = G.polylineLength(resolvedPts);
            const nearSmallPad = ctxOrig.pads.some((pd) => pd.net === op.net && pd.layers.includes(layer) && Math.min(pd.w, pd.h) < reqW
              && (G.pointInRect(resolvedPts[0], pd.rect, 1) || G.pointInRect(resolvedPts[resolvedPts.length - 1], pd.rect, 1)));
            if (w < S.rules.minTrack - EPS || !nearSmallPad || totalLen > p.neckLength + EPS) {
              errors.push({ kind: 'width', required_mil: reqW, actual_mil: w, shortBy_mil: r1(reqW - w), text: `网络 ${op.net} 线宽 ${w} mil 低于声明线宽 ${reqW} mil（差 ${r1(reqW - w)} mil）` });
            }
          }
        }
      }

      const resolvedVias = [];
      if (hasVias) {
        for (let vi = 0; vi < op.vias.length; vi += 1) {
          const vSpec = op.vias[vi];
          const r = resolveOrigEndpoint(vSpec.at, op.net, design, ctxOrig, trackByOrigId, viaByOrigId);
          if (!r.ok) { errors.push(r.error); continue; }
          const at = r.ref.at.map(r3);
          const diameter = vSpec.diameter !== undefined ? Number(vSpec.diameter) : S.via.D;
          const drill = vSpec.drill !== undefined ? Number(vSpec.drill) : S.via.drill;
          if (!(drill >= S.rules.minDrill - EPS && (diameter - drill) / 2 >= S.rules.minRing - EPS)) {
            errors.push({ kind: 'via_size', viaIndex: vi + 1, at, text: `过孔孔径不能小于 ${S.rules.minDrill} mil，环宽不能小于 ${S.rules.minRing} mil` });
          }
          resolvedVias.push({ net: op.net, at, diameter, drill });
        }
      }

      // 逐段及逐过孔几何校验；若只撞到工具生成的地过孔/地引线，则让位后复核（任务 04e 第 2.4 节）
      if (!errors.length) {
        const checkDrawGeom = (sp, m) => {
          const hardErrs = [];
          const hitVSlots = new Set();
          const hitTSlots = new Set();
          if (hasPts) {
            for (let i = 1; i < resolvedPts.length; i += 1) {
              const a = resolvedPts[i - 1]; const b = resolvedPts[i];
              if (G.dist(a, b) < 1e-6) continue;
              if (opts.checkAngles && Math.abs(a[0]-b[0]) > EPS && Math.abs(a[1]-b[1]) > EPS &&
                  Math.abs(Math.abs(a[0]-b[0]) - Math.abs(a[1]-b[1])) > EPS) {
                hardErrs.push({ kind: 'angle', segment: i, text: '相邻段不是 0/45/90°' });
              }
              for (const v of sp.check(op.net, layer, a, b, w)) {
                const ob = v.obstacle || {};
                if (ob.kind === 'via' && ob.via != null && isYieldableGndVia(m.viaSlotMap[ob.via])) {
                  hitVSlots.add(m.viaSlotMap[ob.via]);
                  continue;
                }
                if (ob.kind === 'track' && ob.track != null && isYieldableGndTrack(m.trackSlotMap[ob.track])) {
                  hitTSlots.add(m.trackSlotMap[ob.track]);
                  continue;
                }
                const desc = describeViolation(v, sp, m.trackIdMap, m.viaIdMap, sp.clearance);
                hardErrs.push({ segment: i, from: a, to: b, layer, ...desc });
              }
            }
          }
          for (let vi = 0; vi < resolvedVias.length; vi += 1) {
            const rv = resolvedVias[vi];
            const origD = sp.via.D;
            sp.via.D = rv.diameter;
            let vBad;
            try { vBad = sp.checkVia(op.net, rv.at); }
            finally { sp.via.D = origD; }
            // 普通同网铜允许重叠，但不能在已有孔上重复钻孔。
            if (opts.author) for (const other of sp.fixedObs) {
              if (other.kind !== 'via' || other.net !== op.net) continue;
              const gap = G.dist(other.shape.c, rv.at) - (other.drill + rv.drill) / 2;
              if (gap < 0) hardErrs.push({ kind: 'via_overlap', obstacle: m.viaIdMap[other.via],
                text: '与已有过孔 ' + m.viaIdMap[other.via] + ' 重叠 ' + r1(-gap) + ' mil' });
            }
            for (const x of vBad) {
              const ob = x.obstacle || {};
              if (ob.kind === 'via' && ob.via != null && isYieldableGndVia(m.viaSlotMap[ob.via])) {
                hitVSlots.add(m.viaSlotMap[ob.via]);
                continue;
              }
              if (ob.kind === 'track' && ob.track != null && isYieldableGndTrack(m.trackSlotMap[ob.track])) {
                hitTSlots.add(m.trackSlotMap[ob.track]);
                continue;
              }
              const req = ob.kind === 'pad' && ob.net === op.net ? sp.p.sameNetViaToPad : sp.clearance;
              const desc = describeViolation(x, sp, m.trackIdMap, m.viaIdMap, req);
              hardErrs.push({ viaIndex: vi + 1, at: rv.at, ...desc });
            }
          }
          return { hardErrs, hitVSlots, hitTSlots };
        };

        const chk1 = checkDrawGeom(S, mat);
        if (preview) return { ok: !chk1.hardErrs.length, error: chk1.hardErrs[0] };
        if (chk1.hardErrs.length) {
          errors.push(...chk1.hardErrs);
        } else if (chk1.hitVSlots.size || chk1.hitTSlots.size) {
          for (const vs of chk1.hitVSlots) yieldToolGndVia(vs);
          for (const ts of chk1.hitTSlots) yieldToolGndTrack(ts);
          mat = materializeDesign(design, slots);
          S = new Space(mat.design, geometry, p, { checkOnly: op.op === 'draw', allLayers: true });
          const chk2 = checkDrawGeom(S, mat);
          if (chk2.hardErrs.length) errors.push(...chk2.hardErrs);
        }
      }

      if (errors.length) {
        if (preview) return { ok: false, error: errors[0] };
        failures.push({ opIndex: opIdx, op: 'draw', reason: op.reason, net: op.net, errors });
      } else {
        const added = [];
        if (hasPts) {
          const newTrack = { net: op.net, layer, width: w, points: resolvedPts };
          const id = `new_t${slots.tracks.length + 1}`;
          slots.tracks.push(makeTrackSlot(id, -1, newTrack, drawSource, false));
          recordTrackBox(newTrack);
          added.push(`track(层${layer}, ${w}mil, ${r1(G.polylineLength(resolvedPts))}mil)`);
        }
        for (const v of resolvedVias) {
          const id = `new_v${slots.vias.length + 1}`;
          slots.vias.push({ id, origIndex: -1, item: v, source: drawSource, isThermal: false, alive: true, touched: true });
          recordViaBox(v);
          added.push(`via(${v.at[0]},${v.at[1]})`);
        }
        opLogs.push({ opIndex: opIdx, op: 'draw', reason: op.reason, net: op.net, source: drawSource, added });
      }
      continue;
    }

    if (op.op === 'route') {
      if (!op.net) throw new InputError(`第 ${opIdx + 1} 条 route 操作缺少 net`);
      if (op.from === undefined || op.to === undefined) throw new InputError(`第 ${opIdx + 1} 条 route 操作必须指定 from 和 to`);
      for (const L of op.layers || (op.layer !== undefined ? [op.layer] : [])) checkedLayer(design, L, `第 ${opIdx + 1} 条 route 操作的`);
      let rr = runRouteOp(S, op, design, ctxOrig, trackByOrigId, viaByOrigId, mat.design, mat.trackIdMap, mat.viaIdMap);
      // 若被工具生成的地过孔挡住（或被迫多打信号过孔），试在工具地过孔暂时让位的情况下重布，只真正让开撞到的那几个（任务 04e 第 2.4 节）
      const yieldableVias = new Set(slots.vias.filter(isYieldableGndVia));
      if ((!rr.ok || rr.vias.length > 0) && yieldableVias.size > 0) {
        const yieldableTracks = new Set(slots.tracks.filter(isYieldableGndTrack));
        const matNoGnd = materializeDesign(design, slots, { skipViaSlots: yieldableVias, skipTrackSlots: yieldableTracks });
        const SNoGnd = new Space(matNoGnd.design, geometry, p, { allLayers: true });
        const rr2 = runRouteOp(SNoGnd, op, design, ctxOrig, trackByOrigId, viaByOrigId, matNoGnd.design, matNoGnd.trackIdMap, matNoGnd.viaIdMap);
        if (rr2.ok && (!rr.ok || rr2.vias.length < rr.vias.length)) {
          // 找出在原空间 S 中真正与新路线冲突的工具地过孔/地引线
          const hitV = new Set();
          const hitT = new Set();
          let hasHard = false;
          for (const t of rr2.tracks) {
            for (let i = 1; i < t.points.length; i += 1) {
              for (const v of S.check(op.net, t.layer, t.points[i - 1], t.points[i], t.width)) {
                const ob = v.obstacle || {};
                if (ob.kind === 'via' && ob.via != null && isYieldableGndVia(mat.viaSlotMap[ob.via])) hitV.add(mat.viaSlotMap[ob.via]);
                else if (ob.kind === 'track' && ob.track != null && isYieldableGndTrack(mat.trackSlotMap[ob.track])) hitT.add(mat.trackSlotMap[ob.track]);
                else hasHard = true;
              }
            }
          }
          for (const v of rr2.vias) {
            for (const x of S.checkVia(op.net, v.at)) {
              const ob = x.obstacle || {};
              if (ob.kind === 'via' && ob.via != null && isYieldableGndVia(mat.viaSlotMap[ob.via])) hitV.add(mat.viaSlotMap[ob.via]);
              else if (ob.kind === 'track' && ob.track != null && isYieldableGndTrack(mat.trackSlotMap[ob.track])) hitT.add(mat.trackSlotMap[ob.track]);
              else hasHard = true;
            }
          }
          if (!hasHard) {
            for (const vs of hitV) yieldToolGndVia(vs);
            for (const ts of hitT) yieldToolGndTrack(ts);
            rr = rr2;
          }
        }
      }

      if (!rr.ok) {
        failures.push({ opIndex: opIdx, op: 'route', reason: op.reason, net: op.net, errors: rr.errors });
      } else {
        const added = [];
        for (const t of rr.tracks) {
          const id = `new_t${slots.tracks.length + 1}`;
          slots.tracks.push(makeTrackSlot(id, -1, t, 'tool', false));
          recordTrackBox(t);
          added.push(`track(层${t.layer}, ${t.width}mil, ${r1(G.polylineLength(t.points))}mil)`);
        }
        for (const v of rr.vias) {
          const id = `new_v${slots.vias.length + 1}`;
          slots.vias.push({ id, origIndex: -1, item: v, source: 'tool', isThermal: false, alive: true, touched: true });
          recordViaBox(v);
          added.push(`via(${v.at[0]},${v.at[1]})`);
        }
        opLogs.push({ opIndex: opIdx, op: 'route', reason: op.reason, net: op.net, source: 'tool', added });
      }
    }
  }

  // 要么全做，要么不做
  if (failures.length) {
    const suggestion = opts.skipMetrics ? null : suggestEdit(opts.editsPath, editsDoc, failures, next => editRoutes(design, geometry, next, {
      ...opts, editsPath: null, skipHotspots: true, metricsBefore, checkAngles: true
    }));
    return {
      ok: false,
      design: null,
      report: {
        schema: 'wishboard-route-edit-report/1',
        ok: false,
        routesHash: actualHash,
        routesHashBefore: actualHash,
        routesHashAfter: null,
        ops: opLogs,
        failures,
        ...(suggestion ? { suggestion } : {}),
        touchedManual,
        note: '存在不合法操作，整组未执行，未写输出文件'
      }
    };
  }

  // 全部合法：组装新 design（未点名元素逐字节不变）
  const finalMat = materializeDesign(design, slots);
  const outDesign = finalMat.design;
  const finalTrackSources = [...finalMat.trackSources];
  const finalViaSources = [...finalMat.viaSources];

  // 若有工具地过孔让位，改完后按原规则补回扇出过孔与地缝合过孔，并严格核对扇出过孔不丢失（任务 04e 第 2.4 节）
  const yieldedEntries = [...yieldedGndViaMap.values()];
  const yieldedCount = yieldedEntries.length;
  const yieldedFanout = yieldedEntries.filter((x) => x.kind === 'fanout').length;
  const yieldedStitch = yieldedEntries.filter((x) => x.kind === 'stitch').length;
  let restoredFanout = 0;
  let restoredStitch = 0;

  if (yieldedCount > 0 || yieldedGndTrackIds.size > 0) {
    const covMid = groundPadCoverage(outDesign, geometry);
    const missingMid = [...coveredBefore].filter((pid) => !covMid.covered.has(pid));
    if (missingMid.length > 0 || yieldedFanout > 0) {
      const SFan = new Space(outDesign, geometry, p);
      fanoutGround(SFan);
      for (const [net, cu] of SFan.auto) {
        for (const t of cu.tracks) {
          outDesign.pcb.tracks.push({ net, layer: t.layer, width: t.width, points: t.points.map((q) => [r3(q[0]), r3(q[1])]) });
          finalTrackSources.push('tool');
        }
        for (const v of cu.vias) {
          outDesign.pcb.vias.push({ net, at: [r3(v.at[0]), r3(v.at[1])], diameter: SFan.via.D, drill: SFan.via.drill });
          finalViaSources.push('tool');
          restoredFanout += 1;
        }
      }
    }

    const addedStitchKeys = [];
    if (hasGroundPour || yieldedStitch > 0) {
      const beforeStitch = outDesign.pcb.vias.length;
      stitchGroundVias(outDesign, geometry);
      const drcSt = runDrcLite(outDesign, geometry);
      const badSt = new Set();
      for (const e of drcSt.errors) {
        for (const lab of [e.a, e.b]) {
          const m = /^via (\d+)/.exec(lab || '');
          if (m && Number(m[1]) >= beforeStitch) badSt.add(Number(m[1]));
        }
      }
      if (badSt.size) outDesign.pcb.vias = outDesign.pcb.vias.filter((_, i) => !badSt.has(i));
      const addedStitch = outDesign.pcb.vias.slice(beforeStitch);
      restoredStitch = addedStitch.length;
      for (const v of addedStitch) {
        finalViaSources.push('tool');
        addedStitchKeys.push(viaPosKey(v));
      }
    }

    // 扇出过孔不能丢：挪开后，原来有自己地过孔的地焊盘必须重新有自己的地过孔，否则整组不执行
    const covAfter = groundPadCoverage(outDesign, geometry);
    const lostPads = [...coveredBefore].filter((pid) => !covAfter.covered.has(pid)).sort(byName);
    if (lostPads.length > 0) {
      const fanFail = [{
        opIndex: Math.max(0, editsDoc.edits.length - 1),
        op: 'ground_via_restore',
        reason: '地焊盘扇出过孔补回校验（WL-RTE-007）',
        errors: [{
          kind: 'fanout_lost',
          pads: lostPads,
          text: `工具地过孔让位后，以下地焊盘无法重新打回自己的地过孔，整组不执行：${lostPads.join('、')}`
        }]
      }];
      return {
        ok: false,
        design: null,
        report: {
          schema: 'wishboard-route-edit-report/1',
          ok: false,
          routesHash: actualHash,
          routesHashBefore: actualHash,
          routesHashAfter: null,
          ops: opLogs,
          failures: fanFail,
          touchedManual,
          groundVias: {
            yielded: yieldedCount,
            yieldedIds: [...yieldedGndViaMap.keys()],
            yieldedFanout,
            yieldedStitch,
            restored: restoredFanout + restoredStitch,
            restoredFanout,
            restoredStitch,
            lostFanoutPads: lostPads
          },
          note: '扇出过孔补不回来，整组未执行，未写输出文件'
        }
      };
    }

    writeProvenance(outDesign, finalTrackSources, finalViaSources);
    // 同步维护 auto.stitchVias 列表
    if (outDesign.meta && outDesign.meta.wishboard && outDesign.meta.wishboard.routing && outDesign.meta.wishboard.routing.auto) {
      const yieldedKeys = new Set(yieldedEntries.map((x) => viaPosKey(x.slot.item)));
      const keptStitch = [...prevAutoStitchSet].filter((k) => !yieldedKeys.has(k));
      outDesign.meta.wishboard.routing.auto.stitchVias = [...new Set([...keptStitch, ...addedStitchKeys])];
    }
  }

  const groundViasReport = {
    yielded: yieldedCount,
    yieldedIds: [...yieldedGndViaMap.keys()],
    yieldedFanout,
    yieldedStitch,
    restored: restoredFanout + restoredStitch,
    restoredFanout,
    restoredStitch
  };

  // 同步泪滴声明（第 1.7 节）
  const teardrops = syncTeardropsAfterEdit(outDesign, geometry);
  const hashAfter = routesHash(outDesign);
  if (opts.skipMetrics) {
    return { ok: true, design: outDesign, report: { ok: true, routesHash: hashAfter, routesHashBefore: actualHash,
      routesHashAfter: hashAfter, ops: opLogs, touchedManual, groundVias: groundViasReport, teardrops } };
  }
  const ctxAfter = buildContext({ design: outDesign, geometry });
  const metricsAfter = measureRouting(outDesign, geometry, { ctx: ctxAfter, includeCongestion: false });
  const comparison = compareRouting(metricsBefore, metricsAfter);
  const hotspotsAfter = opts.skipHotspots ? { hotspots: [], all: [], total: 0, shown: 0, byKind: {} } : findHotspots(outDesign, geometry, { ctx: ctxAfter, metrics: metricsAfter });
  const zoomRect = affectedRects.length ? G.unionRect(affectedRects) : null;

  return {
    ok: true,
    design: outDesign,
    zoomRect,
    hotspots: hotspotsAfter,
    metricsBefore,
    metricsAfter,
    report: {
      schema: 'wishboard-route-edit-report/1',
      ok: true,
      routesHash: hashAfter,
      routesHashBefore: actualHash,
      routesHashAfter: hashAfter,
      ops: opLogs,
      touchedManual,
      groundVias: groundViasReport,
      teardrops,
      unconnected: metricsAfter.connectivity.unconnected,
      deadEnds: metricsAfter.deadEnds.list.map((d) => ({
        id: trackId(d.ti),
        net: d.net,
        layer: d.layer,
        at: d.at,
        cell: cellOfPoint(d.at, outDesign.board)
      })),
      metricsBefore: compactRoutingMetrics(metricsBefore),
      metricsAfter: compactRoutingMetrics(metricsAfter),
      compare: comparison,
      hotspots: hotspotsAfter.hotspots
    }
  };
}

/** 格式化 route edit 报告（给模型和人看）。 */
export function formatEditReport(report, { wrote = null } = {}) {
  const lines = [];
  if (!report.ok) {
    lines.push(`wish route edit：失败（整组未执行，未写输出文件），原指纹 routesHash=${report.routesHashBefore}`);
    if (report.suggestion) lines.push(report.suggestion.text);
    for (const f of report.failures) {
      lines.push(`  ✗ 第 ${f.opIndex + 1} 条 [${f.op}]${f.net ? ` 网络 ${f.net}` : ''}（原因：${f.reason}）：`);
      for (const e of f.errors) {
        const loc = e.segment ? ` 第 ${e.segment} 段 (${e.from.join(',')})→(${e.to.join(',')}) 层${e.layer}` : e.viaIndex ? ` 过孔#${e.viaIndex} (${e.at.join(',')})` : '';
        lines.push(`      -${loc} ${e.text}`);
      }
    }
    return lines.join('\n');
  }
  lines.push(`wish route edit：成功，routesHash ${report.routesHashBefore} → ${report.routesHashAfter}${wrote ? `，已写入 ${wrote}` : ''}`);
  for (const o of report.ops) {
    const detail = o.op === 'rip' ? `删除 ${(o.removed || []).join('、') || '（无匹配）'}` : `新增 ${(o.added || []).join('、')}`;
    lines.push(`  ${o.opIndex + 1}. [${o.op}] ${detail} —— ${o.reason}`);
  }
  if (report.touchedManual.length) {
    lines.push(`  涉及手动走线：${report.touchedManual.map((m) => `${m.id}(${m.net},${m.source})`).join('、')}`);
  }
  if (report.groundVias && report.groundVias.yielded > 0) {
    const gv = report.groundVias;
    lines.push(`  地过孔让位与补回：让开 ${gv.yielded} 个（${gv.yieldedIds.join('、')}），补回 ${gv.restored} 个（扇出 ${gv.restoredFanout}，缝合 ${gv.restoredStitch}）`);
  }
  if (report.teardrops) {
    const td = report.teardrops;
    if (td.added.length || td.removedTool.length) {
      lines.push(`  泪滴声明更新：新增 ${td.added.length} 处、清理失效工具声明 ${td.removedTool.length} 处（现共 ${td.total} 处）`);
    }
    if (td.staleAuthor.length) {
      lines.push(`  提示：保留 ${td.staleAuthor.length} 处作者泪滴声明（对应 T 形接头已不存在：${td.staleAuthor.map((x) => `${x.net}@(${x.at.join(',')})`).join('、')}）`);
    }
  }
  if (report.unconnected.length) {
    lines.push(`  未连通网络：${report.unconnected.join('、')}（可运行 wish route 补齐，模型画的线会自动受保护）`);
  }
  if (report.deadEnds.length) {
    lines.push(`  留下的断头（未自动清理）：${report.deadEnds.map((d) => `${d.id}(${d.net},层${d.layer},${d.cell}@${d.at.join(',')})`).join('、')}`);
  }
  lines.push(`  对比原文件：${report.compare.verdict_cn}${report.compare.decidedByTier ? `（第 ${report.compare.decidedByTier} 级·${report.compare.decidedByName}）` : ''}`);
  return lines.join('\n');
}
