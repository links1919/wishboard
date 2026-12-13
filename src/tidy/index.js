// wish tidy：无源件自动整理（整板模式 & 功能块模板模式）。
// 流程：功能块内聚类 → 统一朝向与极性 → 对齐到芯片引脚或中位数 → 等间距（≥ 最大本体 + 20 mil，5 mil 网格）
//       → 丝印位号同侧 → 删除受影响走线并用 wish route 重布 → 接受条件复核（不满足则回滚该组并说明原因）。
// 完全确定性：同样输入两次运行得到逐字节相同的输出（不写时间戳）。
import fs from 'node:fs';
import path from 'node:path';
import * as G from '../geom/index.js';
import { buildContext } from '../lint/context.js';
import { runLint, summarize } from '../lint/index.js';
import { loadRules, DEFAULT_RULES, InputError } from '../lint/load.js';
import { blockPassives, isTwoPinPassive, passiveCenter } from '../lint/partition.js';
import { runDrcLite, connectivity } from '../drc-lite/check.js';
import { routeDesign } from '../route/router.js';
import { resolveProvenance, writeProvenance, isManualSource } from '../route/provenance.js';
import { declaredWidth, powerTrunkWidth } from '../metrics/widths.js';
import { loadLibrary, validateBlock } from '../blocks/load.js';
import { checkBlock, filterLint } from '../blocks/check.js';
import { MOUNTING_BLOCK, stitchVias } from '../floorplan/expand.js';
import { formatJson } from '../util/json.js';
import {
  r1, r2, targetPolarityDirs, extractConstraints, clusterBlockPassives,
  planGroupCandidates, blockOrientCandidates, planGroupSilk, evaluateBlockTidy
} from './plan.js';

export const NEW_RULE_IDS = new Set(['WL-PART-005', 'WL-PART-006', 'WL-PART-007']);
const STATUS_RANK = { pass: 2, na: 1, unknown: 0, fail: -1 };
const clone = (v) => JSON.parse(JSON.stringify(v));

function lintMetrics(lintResults) {
  const all = summarize(lintResults);
  const oldRes = lintResults.filter((r) => !NEW_RULE_IDS.has(r.id));
  const old = summarize(oldRes);
  const newStatus = {};
  for (const id of NEW_RULE_IDS) {
    const r = lintResults.find((x) => x.id === id);
    newStatus[id] = r ? r.status : 'na';
  }
  const mustBad = lintResults.filter((r) => r.severity === 'must' && (r.status === 'fail' || r.status === 'unknown')).map((r) => `${r.id}(${r.status})`);
  return {
    all: { pass: all.passRate.pass, of: all.passRate.of, ratio: all.passRate.ratio },
    withoutNew: { pass: old.passRate.pass, of: old.passRate.of, ratio: old.passRate.ratio },
    newRules: newStatus,
    mustBad,
    byId: Object.fromEntries(lintResults.map((r) => [r.id, r.status]))
  };
}

/** 统计换层过孔数（不含 GND 扇出、缝合和导热过孔，只数非地网络的过孔）。 */
export function countRoutingVias(design, geometry) {
  const ctx = buildContext({ design, geometry });
  let n = 0;
  for (const v of (design.pcb && design.pcb.vias) || []) {
    if (!v || !v.net) continue;
    if (ctx.isGround(v.net)) continue;
    n += 1;
  }
  return n;
}

/** 评估一份设计的完整离线指标（drc-lite、连通性、lint、换层过孔数）。 */
function evalState(design, geometry, rulesDoc, { blockFilter = null } = {}) {
  const drc = runDrcLite(design, geometry);
  const conn = connectivity(design, geometry);
  const rawLint = runLint({ design, geometry, rulesDoc });
  const results = blockFilter ? filterLint(rawLint.results, blockFilter).results : rawLint.results;
  const routingVias = countRoutingVias(design, geometry);
  return { drc, conn, routingVias, lint: { results, metrics: lintMetrics(results) } };
}

/**
 * 接受条件核对（任务说明第 3 节第 8 条 + 审核意见第 2 节第 2 条）：
 *   1. drc-lite 0 错误；
 *   2. 全部连通（若输入本就没有地铺铜声明导致地未连通，至少不新增断网且非地全连通）；
 *   3. 换层过孔数（不含 GND 扇出与缝合过孔）不能多于整理前；
 *   4. 不含 3 条新规则的 lint 通过率不低于整理前，且不新增 must 级失败或无法判断；
 *   5. 3 条新规则（WL-PART-005～007）各自不比整理前差。
 */
export function checkAcceptance(before, after, { routed = true, strictConn = true } = {}) {
  const reasons = [];
  if (after.drc.errors.length > 0) {
    reasons.push(`drc-lite ${after.drc.errors.length} 个错误（${after.drc.errors.slice(0, 2).map((e) => e.text).join('；')}）`);
  }
  if (routed) {
    if (strictConn) {
      if (after.conn.unconnected.length > 0) reasons.push(`存在未连通网络：${after.conn.unconnected.join('、')}`);
    } else {
      const prevSet = new Set(before.conn.unconnected);
      const newlyBroken = after.conn.unconnected.filter((n) => !prevSet.has(n));
      if (newlyBroken.length > 0) reasons.push(`新增未连通网络：${newlyBroken.join('、')}`);
    }
    if (before.routingVias != null && after.routingVias != null && after.routingVias > before.routingVias) {
      reasons.push(`换层过孔数增加（${before.routingVias} → ${after.routingVias}）`);
    }
  }
  const bm = before.lint.metrics;
  const am = after.lint.metrics;
  const newMust = am.mustBad.filter((x) => !bm.mustBad.includes(x));
  if (newMust.length) reasons.push(`新增 must 级问题：${newMust.join('、')}`);
  if (bm.withoutNew.ratio !== null && am.withoutNew.ratio !== null && am.withoutNew.ratio < bm.withoutNew.ratio - 1e-9) {
    const regressed = Object.keys(bm.byId)
      .filter((id) => !NEW_RULE_IDS.has(id) && STATUS_RANK[am.byId[id]] < STATUS_RANK[bm.byId[id]])
      .map((id) => `${id}(${bm.byId[id]}→${am.byId[id]})`);
    reasons.push(`不含新规则的 lint 通过率下降（${bm.withoutNew.pass}/${bm.withoutNew.of} → ${am.withoutNew.pass}/${am.withoutNew.of}${regressed.length ? `，退化：${regressed.join('、')}` : ''}）`);
  }
  for (const id of NEW_RULE_IDS) {
    const b = bm.newRules[id];
    const a = am.newRules[id];
    if (STATUS_RANK[a] < STATUS_RANK[b]) reasons.push(`新规则 ${id} 退化（${b} → ${a}）`);
  }
  return { ok: reasons.length === 0, reasons };
}

/** 应用一组器件的新坐标和丝印位号计划，不修改输入。 */
function applyGroupPlacement(design, geometry, placementMap, silkPlan) {
  const next = clone(design);
  next.pcb = next.pcb || {};
  next.pcb.place = { ...(next.pcb.place || {}) };
  const deltas = new Map();
  for (const [id, pl] of placementMap.entries()) {
    const old = next.pcb.place[id] || [0, 0, 0];
    deltas.set(id, [pl[0] - old[0], pl[1] - old[1]]);
    next.pcb.place[id] = [r1(pl[0]), r1(pl[1]), G.normAngle(pl[2])];
  }
  // 同步调整 meta.layout.silk
  if (silkPlan && silkPlan.entries.length) {
    next.meta = next.meta || {};
    next.meta.layout = next.meta.layout || {};
    const existing = Array.isArray(next.meta.layout.silk) ? clone(next.meta.layout.silk) : [];
    const movedRefs = new Set(silkPlan.entries.map((e) => e.ref));
    const kept = [];
    for (const s of existing) {
      if (s && s.kind === 'designator' && movedRefs.has(s.ref || s.near)) continue;
      if (s && s.near && deltas.has(s.near) && Array.isArray(s.at) && s.at.length === 2) {
        const [dx, dy] = deltas.get(s.near);
        kept.push({ ...s, at: [r1(s.at[0] + dx), r1(s.at[1] + dy)] });
      } else {
        kept.push(s);
      }
    }
    next.meta.layout.silk = [...kept, ...silkPlan.entries];
  }
  return next;
}

/** 判断过孔是否完全落在同网络焊盘铜内（导热过孔，属于散热设计，一律保留）。 */
function isThermalVia(v, pads) {
  const r = (Number(v.diameter) || 24) / 2;
  return Array.isArray(v.at) && pads.some((q) => q.net && q.net === v.net && G.pointInRect(v.at, q.rect, -r));
}

/** 整板模式：删掉受影响网络中工具生成的走线（及因器件挪动断开或碰撞的走线/非导热过孔），交给 wish route 重布。 */
function rerouteWholeBoard(oldDesign, newDesign, geometry, movedIds, { route = true, protectManual = true } = {}) {
  if (!route) return { ok: true, design: newDesign, routed: false, report: null };
  const hadTracks = Array.isArray(oldDesign.pcb && oldDesign.pcb.tracks) && oldDesign.pcb.tracks.length > 0;
  if (!hadTracks) return { ok: true, design: newDesign, routed: false, report: null };

  const d = clone(newDesign);
  const oldCtx = buildContext({ design: oldDesign, geometry });
  const newCtx = buildContext({ design: d, geometry });
  const clr = Number(newCtx.pcbRules.clearance) || 10;
  const movedSet = new Set(movedIds);
  const oldMovedPads = oldCtx.pads.filter((p) => movedSet.has(p.ref));
  const newMovedPads = newCtx.pads.filter((p) => movedSet.has(p.ref));
  const affectedNets = new Set(oldMovedPads.map((p) => p.net).filter(Boolean));
  const routingMeta = d.meta && d.meta.wishboard && d.meta.wishboard.routing;
  const prov = resolveProvenance(d);
  const hasProv = !prov.legacy;
  const hasLegacyAuto = prov.legacy && !!(routingMeta && routingMeta.auto && (routingMeta.auto.tracks || routingMeta.auto.vias));
  // 当输入设计带有 provenance / routing 记录（protectManual=true）时，严格保护手动走线（model/author），绝不删除；
  // 原始未标注走线来源的基线板（如 T1）沿用原有整板整理行为。
  const isProtectedTrack = (ti) => protectManual && ((hasProv && isManualSource(prov.tracks[ti])) || hasLegacyAuto);
  const isProtectedVia = (vi) => protectManual && ((hasProv && isManualSource(prov.vias[vi])) || hasLegacyAuto);
  const inAutoTracks = (ti) => hasProv && prov.tracks[ti] === 'tool';
  const inAutoVias = (vi) => hasProv && prov.vias[vi] === 'tool';
  const hasAuto = hasProv || hasLegacyAuto;
  const hasGroundPour = newCtx.layout.pours.some((x) => newCtx.isGround(x.net));

  const trackTouchesOldPad = (t) => t.points.length >= 2 && [t.points[0], t.points[t.points.length - 1]].some((e) =>
    oldMovedPads.some((p) => p.net === t.net && p.layers.includes(t.layer) && G.pointInRect(e, p.rect, 0.5))
  );
  const trackCollidesNewPad = (t) => {
    for (let i = 1; i < t.points.length; i += 1) {
      const a = t.points[i - 1]; const b = t.points[i];
      for (const p of newMovedPads) {
        if (!p.layers.includes(t.layer)) continue;
        const dist = G.segRectDist(a, b, p.rect) - (Number(t.width) || 0) / 2;
        if (p.net !== t.net && dist < clr - 1e-6) return true;
        if (p.net === t.net && dist < -1e-6) {
          // 走线穿过同网络新焊盘但可能宽于焊盘或产生直角
          if ((Number(t.width) || 0) > Math.min(p.w, p.h) + 1e-6) return true;
        }
      }
    }
    return false;
  };

  // 先标记受影响和碰撞的走线，同时收集它们涉及的网络（确保同一网络内已断开的旧线也清干净）
  const dropTracks = new Set();
  const extraNets = new Set();
  (d.pcb.tracks || []).forEach((t, ti) => {
    if (isProtectedTrack(ti)) return;
    const isAff = t.net && affectedNets.has(t.net);
    const isGnd = t.net && newCtx.isGround(t.net);
    if (trackCollidesNewPad(t)) {
      dropTracks.add(ti);
      if (t.net && !isGnd) extraNets.add(t.net);
      return;
    }
    if (isAff) {
      if (hasAuto) {
        if (inAutoTracks(ti) || (!protectManual && trackTouchesOldPad(t))) dropTracks.add(ti);
      } else if (!isGnd || hasGroundPour || trackTouchesOldPad(t)) {
        dropTracks.add(ti);
      }
    }
  });
  // 若非受影响网络因碰撞被删了其中一条走线，且是工具生成走线或无 auto 元数据，则清掉该网工具走线便于完整重布
  if (extraNets.size) {
    (d.pcb.tracks || []).forEach((t, ti) => {
      if (isProtectedTrack(ti)) return;
      if (!t.net || !extraNets.has(t.net)) return;
      if (!hasAuto || inAutoTracks(ti)) dropTracks.add(ti);
    });
  }

  // 删除受影响网络或与新焊盘冲突的非导热过孔
  const viaCollidesNewPad = (v) => {
    const vr = (Number(v.diameter) || 24) / 2;
    const sameGap = newCtx.layout.sameNetViaToPad;
    for (const p of newMovedPads) {
      const gap = G.pointRectDist(v.at, p.rect) - vr;
      if (p.net && p.net === v.net) {
        if (gap < sameGap - 1e-6) return true;
      } else if (gap < clr - 1e-6) return true;
    }
    return false;
  };
  const prevStitchSet = new Set(
    routingMeta && routingMeta.auto && Array.isArray(routingMeta.auto.stitchVias) ? routingMeta.auto.stitchVias : []
  );
  const viaPosKey = (v) => `${v.net}|${(Math.round(Number(v.at[0]) * 10) / 10).toFixed(1)},${(Math.round(Number(v.at[1]) * 10) / 10).toFixed(1)}`;
  const dropVias = new Set();
  (d.pcb.vias || []).forEach((v, vi) => {
    if (isThermalVia(v, newCtx.pads)) return;
    if (isProtectedVia(vi)) return;
    if (viaCollidesNewPad(v)) { dropVias.add(vi); return; }
    const isAff = v.net && (affectedNets.has(v.net) || extraNets.has(v.net));
    const isGnd = v.net && newCtx.isGround(v.net);
    if (isAff && !isGnd) {
      if (!hasAuto || inAutoVias(vi)) dropVias.add(vi);
    } else if (isGnd && hasAuto && inAutoVias(vi)) {
      // 工具打的旧 GND 扇出/缝合过孔：紧邻旧焊盘的扇出孔或旧见缝补地孔在重布前清掉，布完由 wish route 按新布局重补
      if (oldMovedPads.some((p) => newCtx.isGround(p.net) && G.dist(v.at, p.at) <= 105)
        || (hasGroundPour && prevStitchSet.has(viaPosKey(v)))) {
        dropVias.add(vi);
      }
    }
  });

  const keptTrackSrc = [];
  d.pcb.tracks = (d.pcb.tracks || []).filter((_, i) => {
    if (dropTracks.has(i)) return false;
    keptTrackSrc.push(hasProv ? prov.tracks[i] : 'author');
    return true;
  });
  const keptViaSrc = [];
  d.pcb.vias = (d.pcb.vias || []).filter((_, i) => {
    if (dropVias.has(i)) return false;
    keptViaSrc.push(hasProv ? prov.vias[i] : 'author');
    return true;
  });
  if (d.meta && d.meta.wishboard) delete d.meta.wishboard.routing;
  if (protectManual && (hasProv || hasLegacyAuto)) {
    // 保留剩余走线的 provenance，使后续 routeDesign 继续保护手动走线（不会把 tool 线锁死，也不会放开 author/model）
    writeProvenance(d, keptTrackSrc, keptViaSrc);
  }

  const wb = d.meta && d.meta.wishboard;
  const baseOpts = {
    stripTracks: false,
    keepToolTracks: true,
    fanout: true,
    stitch: hasGroundPour,
    diagnose: false,
    floorplan: wb && wb.floorplan && wb.floorplan.blocks ? wb.floorplan : null,
    context: 'standalone'
  };
  // 对原本没有换层过孔的受影响非地网络，优先尝试顶层单层布通（既避免无谓换层，也减小搜索空间）；不通再退回双层交给接受条件判定
  const oldSigViaNets = new Set(
    (oldDesign.pcb && oldDesign.pcb.vias ? oldDesign.pcb.vias : [])
      .filter((v) => v && v.net && !oldCtx.isGround(v.net))
      .map((v) => v.net)
  );
  const l1Layers = {};
  for (const net of new Set([...affectedNets, ...extraNets])) {
    if (!newCtx.isGround(net) && !oldSigViaNets.has(net)) l1Layers[net] = [1];
  }
  if (Object.keys(l1Layers).length) {
    const r1 = routeDesign(clone(d), geometry, { ...baseOpts, layers: l1Layers, params: { maxRipup: 2 } });
    if (r1.ok) return { ok: true, design: r1.design, routed: true, report: r1.report };
  }
  const r = routeDesign(d, geometry, baseOpts);
  return { ok: r.ok, design: r.design, routed: true, report: r.report };
}

/** 筛选目标功能块（支持按块标题、实例 id 或块模板 id 过滤）。 */
function selectTargetBlocks(ctx, blockFilter) {
  let blocks = blockPassives(ctx);
  if (!blocks.length) {
    const members = ctx.partList.filter((p) => p.bbox && p.place);
    const passives = members.filter(isTwoPinPassive);
    if (passives.length) {
      blocks = [{ index: 0, title: '整板', parts: members.map((p) => p.id), members, passives, nonPassives: members.filter((p) => !isTwoPinPassive(p)), rect: G.unionRect(members.map((p) => p.bbox)) }];
    }
  }
  if (!blockFilter) return blocks;
  const q = String(blockFilter).trim();
  const instances = (ctx.meta && ctx.meta.wishboard && ctx.meta.wishboard.instances) || {};
  const titleByInst = new Map();
  const titleByTpl = new Map();
  for (const [id, info] of Object.entries(instances)) {
    if (info && info.title) {
      titleByInst.set(id, info.title);
      if (info.block) {
        if (!titleByTpl.has(info.block)) titleByTpl.set(info.block, new Set());
        titleByTpl.get(info.block).add(info.title);
      }
    }
  }
  const matched = blocks.filter((b) => {
    if (b.title === q || b.title.toLowerCase().includes(q.toLowerCase())) return true;
    if (titleByInst.get(q) === b.title) return true;
    if (titleByTpl.has(q) && titleByTpl.get(q).has(b.title)) return true;
    return false;
  });
  if (!matched.length) {
    const names = [...new Set([...blocks.map((b) => b.title), ...Object.keys(instances)])];
    throw new InputError(`--block "${q}" 未匹配任何功能块；可选：${names.join('、') || '（无）'}`);
  }
  return matched;
}

/**
 * 整板整理核心逻辑（也被功能块模板模式复用，通过自定义 routeFn 与 blockBounds）。
 */
export function tidyDesign(design, geometry, opts = {}) {
  if (!geometry) throw new InputError('wish tidy 需要 geometry.json（焊盘与外框几何）');
  const rulesDoc = opts.rulesDoc || loadRules(DEFAULT_RULES);
  const blockFilterOpt = opts.block || null;
  const blockBounds = opts.blockBounds || null;
  const blockAnchors = opts.blockAnchors || [];
  const blockLintFilter = opts.blockLintFilter || null;
  const routeEnabled = opts.route !== false;
  const routeFn = opts.routeFn || null;
  const strictConn = opts.strictConn !== undefined ? opts.strictConn : null;

  const pickFailReason = (reasons) => {
    const viaReason = reasons.find((r) => r.includes('换层过孔数增加'));
    return viaReason || reasons[0] || '所有候选均未通过接受条件，已保留原摆放';
  };

  let current = clone(design);
  const protectManual = !!(design.meta && design.meta.wishboard && design.meta.wishboard.routing);
  const protectedTracksOf = (d) => {
    if (!protectManual) return [];
    const pr = resolveProvenance(d);
    return (d.pcb && d.pcb.tracks ? d.pcb.tracks : []).filter((_, i) => isManualSource(pr.tracks[i]));
  };
  const initialEval = evalState(current, geometry, rulesDoc, { blockFilter: blockLintFilter });
  const initialCtx = buildContext({ design: current, geometry });
  const targetBlocks = selectTargetBlocks(initialCtx, blockFilterOpt);
  const polDirs = targetPolarityDirs(initialCtx);
  const pa = initialCtx.layout.passiveAlign;
  const minGap = pa.minBodyGap.v;

  const groupReports = [];
  const pendingRetries = [];
  let acceptedCount = 0;
  let rejectedCount = 0;
  let unchangedCount = 0;

  for (const targetBlock of targetBlocks) {
    if (!targetBlock.passives.length) continue;
    const curCtx0 = buildContext({ design: current, geometry });
    const liveBlock0 = blockPassives(curCtx0).find((b) => b.title === targetBlock.title) || targetBlock;
    const clusters = clusterBlockPassives(liveBlock0, curCtx0);
    const orientList = blockOrientCandidates(liveBlock0);
    // 先选块内最优统一朝向：优先让尽可能多的子组有可行且几何不交叉的解，平局再比总分（优先保持现有主方向）
    let chosenOrient = orientList[0];
    if (orientList.length > 1) {
      const cons0 = extractConstraints(curCtx0, { blockBounds });
      const evalOrient = (ori) => {
        let feasible = 0;
        let crossingFree = 0;
        let total = 0;
        for (const g of clusters) {
          const p = planGroupCandidates(g, liveBlock0, curCtx0, cons0, { blockOrient: ori, polDirs, minGap, blockAnchors });
          if (p.candidates.length) {
            feasible += 1;
            const c = p.candidates[0];
            if (c.ev.crossings === 0) crossingFree += 1;
            // 扣除尚未轮到整理的同块其余子组产生的 mixed/flipped 干扰分
            total += c.score + (c.ev.mixed + c.ev.flipped) * 40000;
          }
        }
        return { feasible, crossingFree, total };
      };
      const e0 = evalOrient(orientList[0]);
      const e1 = evalOrient(orientList[1]);
      const np = liveBlock0.passives.filter((p) => ['resistor', 'capacitor', 'inductor', 'ferrite'].includes(p.kind));
      const h = np.filter((p) => Math.round(G.normAngle(p.place[2])) % 180 === 0).length;
      const isMixed = h > 0 && h < np.length;
      if (e1.feasible > e0.feasible
        || (e1.feasible === e0.feasible && isMixed && (e1.crossingFree > e0.crossingFree || (e1.crossingFree === e0.crossingFree && e1.total > e0.total)))) {
        chosenOrient = orientList[1];
      }
    }

    const tryCluster = (cluster, blockTitle, blockOrient) => {
      const ids = cluster.map((p) => p.id);
      const focusIds = new Set(ids);
      const curCtx = buildContext({ design: current, geometry });
      const liveBlock = blockPassives(curCtx).find((b) => b.title === blockTitle)
        || { ...targetBlock, passives: ids.map((id) => curCtx.parts.get(id)).filter(Boolean), nonPassives: targetBlock.nonPassives };
      const liveGroup = ids.map((id) => curCtx.parts.get(id)).filter(Boolean);
      const constraints = extractConstraints(curCtx, { blockBounds });
      const beforeEvalDesign = opts.evalTransform ? opts.evalTransform(current, geometry) : current;
      const beforeEval = evalState(beforeEvalDesign, geometry, rulesDoc, { blockFilter: blockLintFilter });
      const beforeBlockScore = evaluateBlockTidy(
        liveBlock,
        new Map(curCtx.partList.filter((p) => p.place && p.bbox).map((p) => [p.id, { part: p, place: p.place, bbox: p.bbox, padEnv: p.padEnv, center: passiveCenter(p), pads: p.pads }])),
        curCtx,
        { blockAnchors, focusIds }
      );

      // 检查本组当前摆放是否已满足全部整齐条件（成排严格对齐、间距 ≥ minGap、朝向与极性一致、几何无交叉、无近板边/过密/离网问题）
      const groupAlreadyAligned = (() => {
        if (liveGroup.length <= 1) return true;
        const cs = liveGroup.map(passiveCenter);
        const sameX = Math.max(...cs.map((c) => c[0])) - Math.min(...cs.map((c) => c[0])) <= pa.alignTol.v + 1e-6;
        const sameY = Math.max(...cs.map((c) => c[1])) - Math.min(...cs.map((c) => c[1])) <= pa.alignTol.v + 1e-6;
        if (!sameX && !sameY) return false;
        const k = sameY ? 0 : 1;
        const sorted = [...liveGroup].sort((a, b) => passiveCenter(a)[k] - passiveCenter(b)[k]);
        const pitches = [];
        for (let i = 1; i < sorted.length; i += 1) {
          pitches.push(passiveCenter(sorted[i])[k] - passiveCenter(sorted[i - 1])[k]);
          if (G.rectGap(sorted[i - 1].bbox, sorted[i].bbox) < minGap - 1e-6) return false;
        }
        return pitches.length < 2 || Math.max(...pitches) - Math.min(...pitches) <= pa.pitchTol.v + 1e-6;
      })();
      const groupAlreadyClean = groupAlreadyAligned
        && beforeBlockScore.nearMiss === 0
        && beforeBlockScore.line6Fail === 0
        && beforeBlockScore.pairGapUnder20 === 0
        && beforeBlockScore.stragglers === 0
        && beforeBlockScore.fillOk
        && beforeBlockScore.flipped === 0
        && beforeBlockScore.mixed === 0
        && beforeBlockScore.polConflict === 0
        && beforeBlockScore.dfm4Viol === 0
        && beforeBlockScore.crossings === 0
        && !liveGroup.some((p) => Math.min(...Object.values(G.edgeDistances(p.bbox, curCtx.board.width, curCtx.board.height, curCtx.board.cornerRadius || 0))) < 40 - 1e-6);

      const planned = planGroupCandidates(liveGroup, liveBlock, curCtx, constraints, { blockOrient, polDirs, minGap, blockAnchors, protectedTracks: protectedTracksOf(current) });
      if (!planned.candidates.length) {
        return {
          status: 'rejected',
          entry: {
            block: blockTitle,
            parts: ids,
            preferredAxis: planned.preferredAxis,
            status: 'rejected',
            moved: [],
            reason: '无满足硬性约束（去耦距离/支撑距离/外框/禁布区/不碰撞）的候选摆放'
          },
          retry: { cluster, blockTitle, blockOrient }
        };
      }

      // 若原摆放已完全干净、不交叉、且未改善任何引脚对齐数，直接保持原位并统一位号侧（避免无谓重布）
      const bestCand = planned.candidates[0];
      const noPolarityChange = !liveGroup.some((p) => p.polarity && G.normAngle(p.place[2]) !== G.normAngle(bestCand.map.get(p.id)[2]));
      const noNewPinAlign = bestCand.ev.pinAligned <= beforeBlockScore.pinAligned;
      if (groupAlreadyClean && noPolarityChange && noNewPinAlign) {
        const silkPlan = planGroupSilk(ids, planned.preferredAxis, curCtx, { blockBounds });
        const origMap = new Map(liveGroup.map((p) => [p.id, p.place]));
        const withSilk = applyGroupPlacement(current, geometry, origMap, silkPlan);
        current = withSilk;
        return {
          status: 'unchanged',
          entry: {
            block: blockTitle,
            parts: ids,
            preferredAxis: planned.preferredAxis,
            axis: liveGroup.length === 1 ? 'single' : planned.preferredAxis,
            orientation: blockOrient,
            silkSide: silkPlan.side,
            status: 'unchanged',
            moved: [],
            reason: '原摆放已满足对齐、等间距、朝向与不交叉要求，仅统一位号侧'
          }
        };
      }

      // 优先把通过几何不交叉预检的候选交给 wish route 复核（最多 6 个），第一个通过布线和全部接受条件的即采纳
      let accepted = null;
      const failReasons = [];
      const tryList = planned.candidates.slice(0, 6);
      for (const cand of tryList) {
        const moved = [];
        for (const [id, pl] of cand.map.entries()) {
          const old = current.pcb.place[id];
          if (!old || Math.abs(old[0] - pl[0]) > 0.05 || Math.abs(old[1] - pl[1]) > 0.05 || G.normAngle(old[2]) !== G.normAngle(pl[2])) {
            moved.push({ id, from: old, to: pl });
          }
        }
        if (!moved.length) {
          const silkPlan = planGroupSilk(ids, cand.axis, curCtx, { blockBounds });
          const withSilk = applyGroupPlacement(current, geometry, cand.map, silkPlan);
          accepted = { cand, design: withSilk, moved, silkPlan, unchanged: true };
          break;
        }
        const improvedSomething = cand.ev.nearMiss < beforeBlockScore.nearMiss
          || cand.ev.line6Fail < beforeBlockScore.line6Fail
          || cand.ev.line6Pass > beforeBlockScore.line6Pass
          || cand.ev.pairGapUnder20 < beforeBlockScore.pairGapUnder20
          || cand.ev.stragglers < beforeBlockScore.stragglers
          || (cand.ev.fillOk && !beforeBlockScore.fillOk)
          || cand.ev.fill > beforeBlockScore.fill + 0.015
          || cand.ev.flipped < beforeBlockScore.flipped
          || cand.ev.mixed < beforeBlockScore.mixed
          || cand.ev.crossings < beforeBlockScore.crossings
          || cand.ev.pinAligned > beforeBlockScore.pinAligned
          || (cand.valMetrics.edgeViol === 0 && ids.some((id) => Math.min(...Object.values(G.edgeDistances(curCtx.parts.get(id).bbox, curCtx.board.width, curCtx.board.height, curCtx.board.cornerRadius || 0))) < 40 - 1e-6))
          || ids.some((id) => {
            const p = curCtx.parts.get(id);
            return p.polarity && G.normAngle(p.place[2]) !== G.normAngle(cand.map.get(id)[2]);
          });
        if (!improvedSomething) {
          failReasons.push(`候选 ${cand.axis} 相对原摆放无明确对齐/间距/朝向/紧凑改善`);
          continue;
        }

        const placedOnly = applyGroupPlacement(current, geometry, cand.map, null);
        const placedCtx = buildContext({ design: placedOnly, geometry });
        const silkPlan = planGroupSilk(ids, cand.axis, placedCtx, { blockBounds });
        const withSilk = applyGroupPlacement(current, geometry, cand.map, silkPlan);

        const routedRes = routeFn
          ? routeFn(current, withSilk, geometry, ids)
          : rerouteWholeBoard(current, withSilk, geometry, ids, { route: routeEnabled, protectManual });
        if (!routedRes.ok) {
          const failedNets = routedRes.report && routedRes.report.meta ? routedRes.report.meta.failed : (routedRes.report && routedRes.report.failures ? routedRes.report.failures.map((f) => f.net) : []);
          failReasons.push(`候选 ${cand.axis} 重布未通${failedNets.length ? `（${failedNets.join('、')}）` : ''}`);
          continue;
        }

        const evalDesign = opts.evalTransform ? opts.evalTransform(routedRes.design, geometry) : routedRes.design;
        const afterEval = evalState(evalDesign, geometry, rulesDoc, { blockFilter: blockLintFilter });
        const hasGroundPour = placedCtx.layout.pours.some((x) => placedCtx.isGround(x.net));
        const strict = strictConn !== null ? strictConn : (hasGroundPour || beforeEval.conn.unconnected.length === 0);
        const acc = checkAcceptance(beforeEval, afterEval, { routed: routedRes.routed, strictConn: strict });
        if (!acc.ok) {
          failReasons.push(`候选 ${cand.axis} 未通过接受条件：${acc.reasons.join('；')}`);
          continue;
        }
        accepted = { cand, design: routedRes.design, moved, silkPlan, unchanged: false };
        break;
      }

      if (accepted) {
        current = accepted.design;
        if (accepted.unchanged) {
          return {
            status: 'unchanged',
            entry: {
              block: blockTitle,
              parts: ids,
              preferredAxis: planned.preferredAxis,
              axis: accepted.cand.axis,
              orientation: accepted.cand.orient,
              silkSide: accepted.silkPlan.side,
              status: 'unchanged',
              moved: [],
              reason: '原摆放已满足对齐与间距要求，仅统一位号侧'
            }
          };
        }
        return {
          status: 'accepted',
          entry: {
            block: blockTitle,
            parts: ids,
            preferredAxis: planned.preferredAxis,
            axis: accepted.cand.axis,
            pitch: accepted.cand.pitch,
            orientation: accepted.cand.orient,
            silkSide: accepted.silkPlan.side,
            status: 'accepted',
            moved: accepted.moved
          }
        };
      }
      if (!accepted && groupAlreadyClean && noPolarityChange) {
        // 原摆放已满足全部对齐、间距、朝向与不交叉要求；可选的引脚微调未通过接受条件时，保持原摆放只统一位号侧
        const silkPlan = planGroupSilk(ids, planned.preferredAxis, curCtx, { blockBounds });
        const origMap = new Map(liveGroup.map((p) => [p.id, p.place]));
        current = applyGroupPlacement(current, geometry, origMap, silkPlan);
        return {
          status: 'unchanged',
          entry: {
            block: blockTitle,
            parts: ids,
            preferredAxis: planned.preferredAxis,
            axis: liveGroup.length === 1 ? 'single' : planned.preferredAxis,
            orientation: blockOrient,
            silkSide: silkPlan.side,
            status: 'unchanged',
            moved: [],
            reason: '原摆放已满足对齐、等间距、朝向与不交叉要求，仅统一位号侧'
          }
        };
      }
      return {
        status: 'rejected',
        entry: {
          block: blockTitle,
          parts: ids,
          preferredAxis: planned.preferredAxis,
          status: 'rejected',
          moved: [],
          reason: pickFailReason(failReasons)
        },
        retry: { cluster, blockTitle, blockOrient }
      };
    };

    for (const cluster of clusters) {
      const r = tryCluster(cluster, targetBlock.title, chosenOrient);
      const idx = groupReports.length;
      groupReports.push(r.entry);
      if (r.status === 'accepted') acceptedCount += 1;
      else if (r.status === 'unchanged') unchangedCount += 1;
      else {
        rejectedCount += 1;
        pendingRetries.push({ idx, ...r.retry });
      }
    }
  }

  // 若首轮有其他组被采纳（例如其他块的离网件已对齐或腾出空间），对首轮放弃的组再确定性重试一轮
  if (acceptedCount > 0 && pendingRetries.length > 0) {
    for (const item of pendingRetries) {
      const curCtx = buildContext({ design: current, geometry });
      const liveBlock = blockPassives(curCtx).find((b) => b.title === item.blockTitle);
      if (!liveBlock) continue;
      const liveGroup = item.cluster.map((p) => curCtx.parts.get(p.id)).filter(Boolean);
      if (!liveGroup.length) continue;
      const constraints = extractConstraints(curCtx, { blockBounds });
      const beforeEvalDesign = opts.evalTransform ? opts.evalTransform(current, geometry) : current;
      const beforeEval = evalState(beforeEvalDesign, geometry, rulesDoc, { blockFilter: blockLintFilter });
      const beforeBlockScore = evaluateBlockTidy(
        liveBlock,
        new Map(curCtx.partList.filter((p) => p.place && p.bbox).map((p) => [p.id, { part: p, place: p.place, bbox: p.bbox, padEnv: p.padEnv, center: passiveCenter(p), pads: p.pads }])),
        curCtx,
        { blockAnchors, focusIds: new Set(liveGroup.map((p) => p.id)) }
      );
      const planned = planGroupCandidates(liveGroup, liveBlock, curCtx, constraints, { blockOrient: item.blockOrient, polDirs, minGap, blockAnchors, protectedTracks: protectedTracksOf(current) });
      if (!planned.candidates.length) continue;
      const ids = liveGroup.map((p) => p.id);
      let accepted = null;
      const failReasons = [];
      for (const cand of planned.candidates.slice(0, 6)) {
        const moved = [];
        for (const [id, pl] of cand.map.entries()) {
          const old = current.pcb.place[id];
          if (!old || Math.abs(old[0] - pl[0]) > 0.05 || Math.abs(old[1] - pl[1]) > 0.05 || G.normAngle(old[2]) !== G.normAngle(pl[2])) {
            moved.push({ id, from: old, to: pl });
          }
        }
        if (!moved.length) continue;
        const improvedSomething = cand.ev.nearMiss < beforeBlockScore.nearMiss
          || cand.ev.line6Fail < beforeBlockScore.line6Fail
          || cand.ev.line6Pass > beforeBlockScore.line6Pass
          || cand.ev.pairGapUnder20 < beforeBlockScore.pairGapUnder20
          || cand.ev.stragglers < beforeBlockScore.stragglers
          || (cand.ev.fillOk && !beforeBlockScore.fillOk)
          || cand.ev.fill > beforeBlockScore.fill + 0.015
          || cand.ev.flipped < beforeBlockScore.flipped
          || cand.ev.mixed < beforeBlockScore.mixed
          || cand.ev.crossings < beforeBlockScore.crossings
          || cand.ev.pinAligned > beforeBlockScore.pinAligned
          || (cand.valMetrics.edgeViol === 0 && ids.some((id) => Math.min(...Object.values(G.edgeDistances(curCtx.parts.get(id).bbox, curCtx.board.width, curCtx.board.height, curCtx.board.cornerRadius || 0))) < 40 - 1e-6))
          || ids.some((id) => {
            const p = curCtx.parts.get(id);
            return p.polarity && G.normAngle(p.place[2]) !== G.normAngle(cand.map.get(id)[2]);
          });
        if (!improvedSomething) continue;
        const placedOnly = applyGroupPlacement(current, geometry, cand.map, null);
        const placedCtx = buildContext({ design: placedOnly, geometry });
        const silkPlan = planGroupSilk(ids, cand.axis, placedCtx, { blockBounds });
        const withSilk = applyGroupPlacement(current, geometry, cand.map, silkPlan);
        const routedRes = routeFn
          ? routeFn(current, withSilk, geometry, ids)
          : rerouteWholeBoard(current, withSilk, geometry, ids, { route: routeEnabled, protectManual });
        if (!routedRes.ok) {
          const failedNets = routedRes.report && routedRes.report.meta ? routedRes.report.meta.failed : [];
          failReasons.push(`候选 ${cand.axis} 重布未通${failedNets.length ? `（${failedNets.join('、')}）` : ''}`);
          continue;
        }
        const evalDesign = opts.evalTransform ? opts.evalTransform(routedRes.design, geometry) : routedRes.design;
        const afterEval = evalState(evalDesign, geometry, rulesDoc, { blockFilter: blockLintFilter });
        const hasGroundPour = placedCtx.layout.pours.some((x) => placedCtx.isGround(x.net));
        const strict = strictConn !== null ? strictConn : (hasGroundPour || beforeEval.conn.unconnected.length === 0);
        const acc = checkAcceptance(beforeEval, afterEval, { routed: routedRes.routed, strictConn: strict });
        if (!acc.ok) { failReasons.push(`候选 ${cand.axis} 未通过接受条件：${acc.reasons.join('；')}`); continue; }
        accepted = { cand, design: routedRes.design, moved, silkPlan };
        break;
      }
      if (accepted) {
        current = accepted.design;
        rejectedCount -= 1;
        acceptedCount += 1;
        groupReports[item.idx] = {
          block: item.blockTitle,
          parts: ids,
          preferredAxis: planned.preferredAxis,
          axis: accepted.cand.axis,
          pitch: accepted.cand.pitch,
          orientation: accepted.cand.orient,
          silkSide: accepted.silkPlan.side,
          status: 'accepted',
          moved: accepted.moved
        };
      } else if (failReasons.length) {
        groupReports[item.idx].reason = pickFailReason(failReasons);
      }
    }
  }

  const finalEvalDesign = opts.evalTransform ? opts.evalTransform(current, geometry) : current;
  const finalEval = evalState(finalEvalDesign, geometry, rulesDoc, { blockFilter: blockLintFilter });
  const report = {
    schema: 'wishboard-tidy-report/1',
    mode: blockBounds ? 'block-template' : 'design',
    ok: finalEval.drc.errors.length === 0,
    summary: {
      groupsTotal: groupReports.length,
      accepted: acceptedCount,
      unchanged: unchangedCount,
      rejected: rejectedCount
    },
    before: {
      drcErrors: initialEval.drc.errors.length,
      unconnected: initialEval.conn.unconnected,
      routingVias: initialEval.routingVias,
      lint: initialEval.lint.metrics
    },
    after: {
      drcErrors: finalEval.drc.errors.length,
      unconnected: finalEval.conn.unconnected,
      routingVias: finalEval.routingVias,
      lint: finalEval.lint.metrics
    },
    groups: groupReports
  };
  return { ok: report.ok, design: current, report };
}

/**
 * 在功能块检查板上删掉块内走线，分两阶段调用 wish route 重布：
 *   阶段 A：先只布块内器件之间的全部网络（不加虚拟锚点），确保 powerPaths 主干（如 C1→U1.4、U1.5→C2.1、J2.2→Q1.7）直连不绕远；
 *   阶段 B：再加入端口锚点的临时虚拟焊盘，从已连通的块内网络分支到准确的 pcb.anchors 坐标并打 GND 扇出过孔。
 * 块外框外侧加临时禁布带，确保所有块内走线与过孔落在块外框内。
 */
export function routeBlockOnCheckBoard(checkDesign, checkGeometry, { block, ox, oy }) {
  const bb = block.pcb.bbox;
  const bx1 = bb[0] + ox; const by1 = bb[1] + oy;
  const bx2 = bb[2] + ox; const by2 = bb[3] + oy;
  const d = clone(checkDesign);
  const g = clone(checkGeometry);

  // 1. 若块内 powerPaths 的主干网络因为要进窄焊盘把 nets[].width 声明得低于干线宽度（例如 li-ion-protect 的 BAT_N 声明 15 mil），
  //    布线阶段临时提升到干线宽度（wish route 进窄焊盘时会自动局部收窄），以同时满足 WL-RTE-002 与 WL-RTE-009
  const origNets = clone(d.nets || {});
  const trunkOverrides = new Map();
  for (const pp of (d.meta && d.meta.layout && d.meta.layout.powerPaths) || []) {
    const cur = Number(pp.current_mA) || 0;
    const req = powerTrunkWidth(cur / 1000);
    const dw = declaredWidth(d, pp.net);
    if (dw && dw.width < req) {
      trunkOverrides.set(pp.net, dw.width);
      d.nets = { ...(d.nets || {}), [pp.net]: { width: req } };
    }
  }

  // 2. 在块外框外侧（留 5 mil 缓冲，避免挡住靠近块边的端口锚点如 IN [5, 135]、VCC [40, 510]）加 4 条临时禁布带
  const W = d.board.width; const H = d.board.height;
  const origKeepoutsLen = (d.meta && d.meta.layout && Array.isArray(d.meta.layout.keepouts)) ? d.meta.layout.keepouts.length : 0;
  d.meta = d.meta || {};
  d.meta.layout = d.meta.layout || {};
  d.meta.layout.keepouts = [...(d.meta.layout.keepouts || [])];
  const PAD = 5;
  const addFence = (x1, y1, x2, y2) => {
    if (x2 - x1 > 1 && y2 - y1 > 1) {
      d.meta.layout.keepouts.push({ id: '__BLOCK_FENCE', kind: 'generic', rect: [x1, y1, x2, y2], layers: 'all', prohibit: ['TRACK', 'VIA'] });
    }
  };
  addFence(0, 0, Math.max(0, bx1 - PAD), H);
  addFence(Math.min(W, bx2 + PAD), 0, W, H);
  addFence(Math.max(0, bx1 - PAD), 0, Math.min(W, bx2 + PAD), Math.max(0, by1 - PAD));
  addFence(Math.max(0, bx1 - PAD), Math.min(H, by2 + PAD), Math.min(W, bx2 + PAD), H);

  // 3. 计算原块内已有换层过孔的非地网络（对其余原本 0 换层的网络优先尝试顶层单层布通，避免电源先占路迫使短信号换层，如 tp4056 的 D1_A）
  const localToCheck = new Map();
  for (const [pname, def] of Object.entries(block.ports || {})) {
    const chk = def.net === 'GND' || def.role === 'gnd' ? 'GND' : pname;
    localToCheck.set(def.net, chk);
  }
  const toCheckNet = (net) => {
    if (!net) return net;
    if (localToCheck.has(net)) return localToCheck.get(net);
    return `BLK_${net}`;
  };
  const baseCtx = buildContext({ design: d, geometry: g });
  const origSigViaNets = new Set(
    (block.pcb.vias || [])
      .map((v) => toCheckNet(v.net))
      .filter((n) => n && !baseCtx.isGround(n))
  );
  const l1Layers = {};
  for (const pd of baseCtx.pads) {
    if (pd.net && !baseCtx.isGround(pd.net) && !origSigViaNets.has(pd.net)) l1Layers[pd.net] = [1];
  }
  for (const pname of Object.keys(block.pcb.anchors || {})) {
    const def = block.ports[pname];
    const net = (def && (def.net === 'GND' || def.role === 'gnd')) ? 'GND' : pname;
    if (net && !baseCtx.isGround(net) && !origSigViaNets.has(net)) l1Layers[net] = [1];
  }

  const runStages = (layersOpt, { signalFirst = false } = {}) => {
    const d0 = clone(d);
    const g0 = clone(g);
    // 阶段 A：不带虚拟锚点，先布通全部块内网络（暂不打扇出，避免挡住阶段 B 到锚点的通道）
    let stageA;
    if (signalFirst && layersOpt) {
      // 短信号网先在顶层直连，再让电源干线从外侧绕过（避免电源先占路迫使短信号换层，如 tp4056 的 VIN 与 D1_A/CHRG/STDBY）
      const padNetCounts = new Map();
      for (const pd of baseCtx.pads) {
        if (pd.net) padNetCounts.set(pd.net, (padNetCounts.get(pd.net) || 0) + 1);
      }
      const sigNets = Object.keys(layersOpt).filter((n) => !baseCtx.powerUp.has(n) && (padNetCounts.get(n) || 0) >= 2);
      if (sigNets.length && sigNets.length < Object.keys(layersOpt).length) {
        const s1 = routeDesign(d0, g0, { stripTracks: true, fanout: false, stitch: false, diagnose: false, context: 'standalone', nets: sigNets, layers: layersOpt });
        if (!s1.ok) return { ok: false, design: s1.design, routed: true, report: s1.report };
        const d1 = clone(s1.design);
        if (d1.meta && d1.meta.wishboard) delete d1.meta.wishboard.routing;
        stageA = routeDesign(d1, g0, { stripTracks: false, fanout: false, stitch: false, diagnose: false, context: 'standalone', layers: layersOpt });
      }
    }
    if (!stageA) {
      stageA = routeDesign(d0, g0, {
        stripTracks: true,
        fanout: false,
        stitch: false,
        diagnose: false,
        context: 'standalone',
        ...(layersOpt ? { layers: layersOpt } : {})
      });
    }
    if (!stageA.ok) return { ok: false, design: stageA.design, routed: true, report: stageA.report };

    // 阶段 B：把端口锚点转为临时虚拟焊盘，在阶段 A 走线的基础上连出端口分支并打 GND 扇出过孔。
    // 为保证与整板 routes.json 在锚点处精确接通（0 mil 误差，满足 WL-RTE-001/002/PWR-003 拓扑图）且不形成 90° 拐角（WL-RTE-010），
    // 优先沿原块在锚点处的进线方向预留一小段顶层引线，路由完成后确保精确落到 [bx, by]。
    const dB = clone(stageA.design);
    if (dB.meta && dB.meta.wishboard) delete dB.meta.wishboard.routing;
    const gB = clone(g0);
    const anchors = block.pcb.anchors || {};
    const anchorIds = [];
    const anchorMeta = [];
    const anchorInwardDir = (ax, ay) => {
      // 优先沿原 block.pcb.tracks 在该锚点处的切线方向（保持与已有板模板 routes.json 同向对接）
      for (const t of block.pcb.tracks || []) {
        const pts = t.points || [];
        if (pts.length < 2) continue;
        if (G.dist(pts[0], [ax, ay]) <= 1) {
          const dx = pts[1][0] - pts[0][0]; const dy = pts[1][1] - pts[0][1];
          const l = Math.hypot(dx, dy);
          if (l > 1e-6) return [Math.round(dx / l), Math.round(dy / l)];
        }
        const last = pts[pts.length - 1];
        if (G.dist(last, [ax, ay]) <= 1) {
          const prev = pts[pts.length - 2];
          const dx = prev[0] - last[0]; const dy = prev[1] - last[1];
          const l = Math.hypot(dx, dy);
          if (l > 1e-6) return [Math.round(dx / l), Math.round(dy / l)];
        }
      }
      const dL = ax - bb[0]; const dR = bb[2] - ax; const dB0 = ay - bb[1]; const dT = bb[3] - ay;
      const m = Math.min(dL, dR, dB0, dT);
      if (m === dL) return [1, 0];
      if (m === dR) return [-1, 0];
      if (m === dB0) return [0, 1];
      return [0, -1];
    };
    for (const [pname, [ax, ay]] of Object.entries(anchors)) {
      const id = `__ANCHOR_${pname}`;
      anchorIds.push(id);
      const portDef = block.ports[pname];
      const net = (portDef && (portDef.net === 'GND' || portDef.role === 'gnd')) ? 'GND' : pname;
      const dw = declaredWidth(dB, net);
      const width = dw ? dw.width : 10;
      const padSz = Math.max(10, width);
      const bx = r2(ax + ox); const by = r2(ay + oy);
      const [nx, ny] = anchorInwardDir(ax, ay);
      // 若沿入线方向 15 mil 处未碰到已有焊盘/器件外框/其他网络走线，把虚拟焊盘放在内缩点，外侧留精确直引线到 [bx, by]
      const STUB = 15;
      const sx = r2(bx + nx * STUB); const sy = r2(by + ny * STUB);
      const stageACtx = buildContext({ design: dB, geometry: g0 });
      const stubClear = (nx !== 0 || ny !== 0)
        && sx >= bx1 + 2 && sx <= bx2 - 2 && sy >= by1 + 2 && sy <= by2 - 2
        && !stageACtx.pads.some((p) => G.segRectDist([bx, by], [sx, sy], p.rect) < width / 2 + 12)
        && !stageACtx.partList.some((p) => p.bbox && G.pointInRect([sx, sy], p.bbox, width / 2 + 6))
        && !(dB.pcb.tracks || []).some((t) => t.net !== net && t.layer === 1 && t.points.some((_, i) => i > 0 && G.segSegDist([bx, by], [sx, sy], t.points[i - 1], t.points[i]) < (width + (t.width || 10)) / 2 + 10));
      const padAt = stubClear ? [sx, sy] : [bx, by];
      const stubTrack = stubClear ? { net, layer: 1, width, points: [[bx, by], [sx, sy]] } : null;
      anchorMeta.push({ id, net, width, bx, by, nx, ny, padAt, stubClear, stubTrack });
      if (stubTrack) dB.pcb.tracks.push(stubTrack);
      dB.parts.push({ id, ic: 'ANCHOR', pins: { 1: net } });
      dB.pcb.place[id] = [padAt[0], padAt[1], 0];
      gB.footprints.push({
        ref: id,
        bbox: { x1: -padSz / 2, y1: -padSz / 2, x2: padSz / 2, y2: padSz / 2 },
        pads: [{ num: '1', net, at: [0, 0], width: padSz, height: padSz, layer: 1 }]
      });
    }
    const stageB = routeDesign(dB, gB, {
      stripTracks: false,
      fanout: true,
      stitch: false,
      diagnose: false,
      context: 'standalone',
      ...(layersOpt ? { layers: layersOpt } : {})
    });
    const out = clone(stageB.design);
    // 补齐虚拟焊盘边到其中心点（padAt）的精确收口，并对垂直接入引线的拐点做 5 mil 45° 倒角，
    // 确保 pathGraph 拓扑 0 mil 连通（WL-RTE-001/002/PWR-003）且不产生 90° 直角（WL-RTE-010）
    const isStub = (t, am) => am.stubClear && t.points.length === 2
      && G.dist(t.points[0], [am.bx, am.by]) <= 0.5 && G.dist(t.points[1], am.padAt) <= 0.5;
    for (const am of anchorMeta) {
      const half = Math.max(10, am.width) / 2 + 0.5;
      let best = null;
      for (const t of out.pcb.tracks || []) {
        if (t.net !== am.net || t.layer !== 1 || isStub(t, am)) continue;
        for (const endIdx of [0, t.points.length - 1]) {
          const d1 = G.dist(t.points[endIdx], am.padAt);
          if (d1 <= half && (!best || d1 < best.d0)) best = { t, endIdx, d0: d1 };
        }
      }
      if (!best) continue;
      const pts = best.t.points;
      const ep = pts[best.endIdx];
      const prev = best.endIdx === 0 ? pts[1] : pts[pts.length - 2];
      if (best.d0 > 0.5) {
        const ang = prev ? G.cornerAngle(prev, ep, am.padAt) : 180;
        const dx = am.padAt[0] - ep[0]; const dy = am.padAt[1] - ep[1];
        if (ang !== null && ang >= 179 && prev) {
          pts[best.endIdx] = [...am.padAt];
        } else {
          if (ang !== null && ang <= 95 && prev && (Math.abs(dx) <= 0.5 || Math.abs(dy) <= 0.5)) {
            const pull = Math.min(Math.hypot(dx, dy), G.dist(prev, ep) * 0.6);
            const ux = (prev[0] - ep[0]) / G.dist(prev, ep);
            const uy = (prev[1] - ep[1]) / G.dist(prev, ep);
            pts[best.endIdx] = [r2(ep[0] + ux * pull), r2(ep[1] + uy * pull)];
          }
          if (best.endIdx === 0) pts.unshift([...am.padAt]);
          else pts.push([...am.padAt]);
        }
      }
      const pAfter = best.endIdx === 0 ? pts[1] : pts[pts.length - 2];
      if (am.stubClear) {
        const stub = (out.pcb.tracks || []).find((t) => t.net === am.net && t.layer === 1 && isStub(t, am));
        if (stub && pAfter) {
          const ang = G.cornerAngle([am.bx, am.by], am.padAt, pAfter);
          if (ang !== null && ang <= 95) {
            const segLen = G.dist(am.padAt, pAfter);
            const ch = Math.min(5, segLen * 0.5);
            if (ch >= 2) {
              const ux = (pAfter[0] - am.padAt[0]) / segLen;
              const uy = (pAfter[1] - am.padAt[1]) / segLen;
              const stubEnd = [r2(am.padAt[0] - am.nx * ch), r2(am.padAt[1] - am.ny * ch)];
              const trkEnd = [r2(am.padAt[0] + ux * ch), r2(am.padAt[1] + uy * ch)];
              stub.points[1] = stubEnd;
              pts[best.endIdx] = trkEnd;
              if (best.endIdx === 0) pts.unshift([...stubEnd]);
              else pts.push([...stubEnd]);
            }
          }
        }
      } else if (pAfter && (am.nx !== 0 || am.ny !== 0)) {
        const extPt = [am.bx - am.nx * 10, am.by - am.ny * 10];
        const ang = G.cornerAngle(extPt, am.padAt, pAfter);
        if (ang !== null && ang <= 95) {
          const segLen = G.dist(am.padAt, pAfter);
          const ch = Math.min(2.5, segLen * 0.25);
          if (ch >= 1.5 && segLen >= ch * 3 + 1) {
            const ux = (pAfter[0] - am.padAt[0]) / segLen;
            const uy = (pAfter[1] - am.padAt[1]) / segLen;
            const p1 = [r2(am.padAt[0] + (am.nx + ux) * ch), r2(am.padAt[1] + (am.ny + uy) * ch)];
            const p2 = [r2(p1[0] + ux * ch), r2(p1[1] + uy * ch)];
            const p3 = [r2(am.padAt[0] + ux * (ch * 3)), r2(am.padAt[1] + uy * (ch * 3))];
            if (best.endIdx === 0) pts.splice(0, 1, [...am.padAt], p1, p2, p3);
            else pts.splice(pts.length - 1, 1, p3, p2, p1, [...am.padAt]);
          }
        }
      }
    }
    // 若有干线线宽临时提升，保证收窄段不低于原声明线宽（同时不宽于所在焊盘），并恢复原 nets 声明
    if (trunkOverrides.size) {
      out.nets = origNets;
      const tmpCtx = buildContext({ design: out, geometry: checkGeometry });
      for (const t of out.pcb.tracks || []) {
        const floor = trunkOverrides.get(t.net);
        if (floor && t.width < floor) {
          const endPads = [t.points[0], t.points[t.points.length - 1]].flatMap((e) =>
            tmpCtx.pads.filter((p) => p.net === t.net && p.layers.includes(t.layer) && G.pointInRect(e, p.rect, 0.5))
          );
          const maxAllowed = endPads.length ? Math.min(...endPads.map((p) => Math.min(p.w, p.h))) : floor;
          if (floor <= maxAllowed + 1e-6) t.width = floor;
        }
      }
    }
    // 清理临时虚拟锚点与禁布围栏
    const aSet = new Set(anchorIds);
    out.parts = out.parts.filter((p) => !aSet.has(p.id));
    for (const id of anchorIds) delete out.pcb.place[id];
    out.meta.layout.keepouts = (out.meta.layout.keepouts || []).slice(0, origKeepoutsLen);
    if (out.meta && out.meta.wishboard) delete out.meta.wishboard.routing;
    return { ok: stageB.ok, design: out, routed: true, report: stageB.report };
  };

  if (Object.keys(l1Layers).length) {
    const r1 = runStages(l1Layers, { signalFirst: false });
    if (r1.ok && runDrcLite(r1.design, checkGeometry).errors.length === 0) return r1;
    const r2 = runStages(l1Layers, { signalFirst: true });
    if (r2.ok && runDrcLite(r2.design, checkGeometry).errors.length === 0) return r2;
  }
  return runStages(null);
}

/** 把检查板上的设计变换回 block.json 的相对坐标与块内网络名。 */
export function extractBlockPcbFromCheckBoard(checkDesign, { block, ox, oy }) {
  const portToLocal = new Map();
  for (const [pname, def] of Object.entries(block.ports)) {
    const chk = def.net === 'GND' || def.role === 'gnd' ? 'GND' : pname;
    portToLocal.set(chk, def.net);
  }
  const toLocalNet = (net) => {
    if (!net) return net;
    if (portToLocal.has(net)) return portToLocal.get(net);
    if (net.startsWith('BLK_')) return net.slice(4);
    return net;
  };
  const place = {};
  for (const p of block.parts) {
    const pl = checkDesign.pcb.place[p.id];
    if (pl) place[p.id] = [r1(pl[0] - ox), r1(pl[1] - oy), G.normAngle(pl[2] || 0)];
  }
  const tracks = (checkDesign.pcb.tracks || []).map((t) => ({
    net: toLocalNet(t.net),
    layer: t.layer,
    width: t.width,
    points: t.points.map(([x, y]) => [r2(x - ox), r2(y - oy)])
  }));
  const vias = (checkDesign.pcb.vias || []).map((v) => ({
    net: toLocalNet(v.net),
    at: [r2(v.at[0] - ox), r2(v.at[1] - oy)],
    diameter: v.diameter || 24,
    drill: v.drill || 12
  }));
  const rawSilk = (checkDesign.meta && checkDesign.meta.layout && checkDesign.meta.layout.silk) || [];
  const silk = rawSilk
    .filter((s) => s && s.kind !== 'board')
    .map((s) => {
      const m = { ...s };
      if (Array.isArray(m.at) && m.at.length === 2) m.at = [r1(m.at[0] - ox), r1(m.at[1] - oy)];
      return m;
    });
  return { place, tracks, vias, silk };
}

/**
 * 功能块模板整理（wish tidy --block-template <block-id> [--write]）。
 */
export function tidyBlockTemplate(blockId, { write = false, library = loadLibrary(), rulesDoc = loadRules(DEFAULT_RULES), official = false } = {}) {
  const entry = library.blocks.get(blockId);
  if (!entry) throw new InputError(`没有功能块 ${blockId}；可用：${[...library.blocks.keys()].join('、')}`);
  const block = clone(entry.block);
  if (blockId === MOUNTING_BLOCK) {
    const chk = checkBlock({ library, id: blockId, official: false });
    const m = lintMetrics(chk.lint.results);
    return {
      ok: true,
      blockId,
      file: entry.file,
      wrote: false,
      block,
      report: {
        schema: 'wishboard-tidy-report/1',
        mode: 'block-template',
        blockId,
        ok: true,
        summary: { groupsTotal: 0, accepted: 0, unchanged: 0, rejected: 0 },
        before: { drcErrors: chk.drc.errors.length, unconnected: chk.connectivity.unconnected, lint: m },
        after: { drcErrors: chk.drc.errors.length, unconnected: chk.connectivity.unconnected, lint: m },
        groups: [],
        note: '安装孔块没有无源件，不需要整理'
      }
    };
  }

  const beforeChk = checkBlock({ library, id: blockId, official: false });
  const fp = beforeChk.floorplan.blocks.blk;
  const ox = fp.x; const oy = fp.y;
  const bb = block.pcb.bbox;
  const blockBounds = [bb[0] + ox, bb[1] + oy, bb[2] + ox, bb[3] + oy];
  const blockAnchors = Object.entries(block.pcb.anchors || {}).map(([pname, [ax, ay]]) => {
    const def = block.ports[pname];
    const net = (def && (def.net === 'GND' || def.role === 'gnd')) ? 'GND' : pname;
    return { name: pname, net, at: [r2(ax + ox), r2(ay + oy)] };
  }).filter((a) => a.net !== 'GND');

  const withCheckBoardStitch = (des, geom) => {
    const copy = clone(des);
    stitchVias(copy, geom);
    return copy;
  };
  const tidied = tidyDesign(beforeChk.design, beforeChk.geometry, {
    rulesDoc,
    blockBounds,
    blockAnchors,
    blockLintFilter: { mounting: false },
    strictConn: true,
    routeFn: (_oldD, newD, geom) => routeBlockOnCheckBoard(newD, geom, { block, ox, oy }),
    evalTransform: withCheckBoardStitch
  });

  const anyMoved = tidied.report.summary.accepted > 0;
  const updatedBlock = clone(block);
  if (anyMoved) {
    const extracted = extractBlockPcbFromCheckBoard(tidied.design, { block, ox, oy });
    updatedBlock.pcb.place = extracted.place;
    updatedBlock.pcb.tracks = extracted.tracks;
    updatedBlock.pcb.vias = extracted.vias;
    if (extracted.silk.length) updatedBlock.pcb.silk = extracted.silk;
  } else {
    // 即使位置未变，如果有统一位号侧丝印也同步（不替换原走线）
    const extracted = extractBlockPcbFromCheckBoard(tidied.design, { block, ox, oy });
    if (extracted.silk.length) updatedBlock.pcb.silk = extracted.silk;
  }

  // 用临时内存库跑完整 checkBlock 验证更新后的 block.json
  const errs = validateBlock(updatedBlock, blockId);
  const tempLib = { ...library, blocks: new Map(library.blocks) };
  tempLib.blocks.set(blockId, { block: updatedBlock, file: entry.file });
  const afterChk = errs.length ? null : checkBlock({ library: tempLib, id: blockId, official });

  const canAccept = !errs.length && afterChk && afterChk.ok;
  let wrote = false;
  if (write && canAccept) {
    fs.writeFileSync(entry.file, formatJson(updatedBlock), 'utf8');
    wrote = true;
  }

  const report = {
    ...tidied.report,
    blockId,
    file: path.relative(process.cwd(), entry.file),
    wrote,
    blockCheck: afterChk ? {
      ok: afterChk.ok,
      why: afterChk.why,
      drcErrors: afterChk.drc.errors.length,
      unconnected: afterChk.connectivity.unconnected,
      lint: lintMetrics(afterChk.lint.results),
      intent: afterChk.intent ? afterChk.intent.status : 'skip'
    } : { ok: false, why: errs },
    ok: canAccept
  };
  return { ok: canAccept, blockId, file: entry.file, wrote, block: updatedBlock, design: tidied.design, geometry: beforeChk.geometry, report };
}

/** 终端可读报告。 */
export function formatTidy(rep, { wrote = null } = {}) {
  const L = [];
  const head = rep.mode === 'block-template' ? `wish tidy --block-template ${rep.blockId}` : 'wish tidy';
  L.push(`${head}：${rep.ok ? '完成' : '存在未通过项'}（整理组 ${rep.summary.groupsTotal}：采纳 ${rep.summary.accepted}、未改动 ${rep.summary.unchanged}、放弃 ${rep.summary.rejected}）`);
  const fmtL = (m) => `总 ${m.all.pass}/${m.all.of}（不含新规则 ${m.withoutNew.pass}/${m.withoutNew.of}），新规则 005=${m.newRules['WL-PART-005']} / 006=${m.newRules['WL-PART-006']} / 007=${m.newRules['WL-PART-007']}`;
  const fmtV = (x) => (x.routingVias != null ? `，换层过孔 ${x.routingVias}` : '');
  L.push(`  整理前：drc-lite ${rep.before.drcErrors} 错误，未连通 ${rep.before.unconnected.length}${fmtV(rep.before)}，lint ${fmtL(rep.before.lint)}`);
  L.push(`  整理后：drc-lite ${rep.after.drcErrors} 错误，未连通 ${rep.after.unconnected.length}${fmtV(rep.after)}，lint ${fmtL(rep.after.lint)}`);
  for (const g of rep.groups) {
    const tag = g.status === 'accepted' ? '✓ 采纳' : g.status === 'unchanged' ? '· 未变' : '✗ 放弃';
    const extra = g.status === 'accepted'
      ? `${g.axis}，朝向 ${g.orientation}°${g.pitch ? `，间距 ${g.pitch} mil` : ''}，位号侧 ${g.silkSide}，移动 ${g.moved.length} 颗`
      : g.reason;
    L.push(`  ${tag} [${g.block}] ${g.parts.join('、')}：${extra}`);
  }
  if (rep.note) L.push(`  说明：${rep.note}`);
  if (wrote) L.push(`  已写入：${wrote}`);
  return L.join('\n');
}
