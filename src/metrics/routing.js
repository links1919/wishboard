// 集中式布线质量指标模块（任务 04d1 第 2 节）。
// wish route 报告、B 系列基准、04c exam place score、route compare、route hotspots 统一调用本模块，避免各算各的。
import { inspectPowerPins } from '../lint/power-pins.js';
import * as G from '../geom/index.js';
import { buildContext } from '../lint/context.js';
import { runDrcLite, connectivity } from '../drc-lite/check.js';
import { buildObstacles } from '../drc-lite/geometry.js';
import { foreignCopper, sensitiveZones } from '../lint/zones.js';
import { inspectDiagonals, inspectShortJumpers, inspectRouteBends, inspectTeeJunctions, inspectDeadEnds } from '../lint/routing.js';
import { groundPlanes, planeContacts, pouredPlanes } from './planes.js';
import { copperLayers } from '../geom/layers.js';
import { congestionMap, DEFAULT_CONGESTION_CELL } from './congestion.js';

const r1 = (v) => G.round(v, 1);
const r2 = (v) => G.round(v, 2);
const r3 = (v) => G.round(v, 3);

/** 判断过孔是否完全落在同网络焊盘铜内（导热过孔）。 */
export function isThermalVia(v, pads) {
  const rad = (Number(v.diameter) || 24) / 2;
  return Array.isArray(v.at) && pads.some((q) => q.net && q.net === v.net && G.pointInRect(v.at, q.rect, -rad));
}

/** 计算走线绕远（口径与 WL-RTE-004 一致：端点曼哈顿距离 ≥ 150 mil，长度 / 曼哈顿距离 > 1.3）。 */
export function inspectDetours(ctx, { minManhattan = 150, maxRatio = 1.3 } = {}) {
  const items = [];
  let worstRatio = 0;
  for (const t of ctx.tracks || []) {
    if (!t.points || t.points.length < 2) continue;
    const a = t.points[0];
    const b = t.points[t.points.length - 1];
    const man = G.manhattan(a, b);
    if (man < minManhattan) continue;
    const len = G.polylineLength(t.points);
    const ratio = len / man;
    if (ratio > worstRatio) worstRatio = ratio;
    if (ratio > maxRatio + 1e-9) {
      items.push({
        ti: t.index,
        net: t.net || null,
        layer: t.layer,
        from: a.map(r1),
        to: b.map(r1),
        length_mil: r1(len),
        manhattan_mil: r1(man),
        ratio: r3(ratio)
      });
    }
  }
  items.sort((a, b) => b.ratio - a.ratio || b.length_mil - a.length_mil || a.ti - b.ti);
  return { count: items.length, maxRatio: r3(worstRatio), items };
}

/** 晶振与非屏蔽电感下方的异网铜（WL-SIG-006 口径）。 */
export function inspectSensitiveZones(ctx) {
  const zones = sensitiveZones(ctx);
  const trackIdx = new Set();
  const crystalTrackIdx = new Set();
  const viaIdx = new Set();
  const items = [];
  for (const z of zones) {
    if (!z.rect) continue;
    const fc = foreignCopper(ctx, z);
    if (!fc.tracks.length && !fc.vias.length) continue;
    for (const t of fc.tracks) {
      trackIdx.add(t.index);
      if (z.part.kind === 'crystal') crystalTrackIdx.add(t.index);
    }
    for (const v of fc.vias) viaIdx.add(v.index);
    items.push({
      part: z.part.id,
      kind: z.part.kind,
      rect: z.rect,
      tracks: fc.tracks.map((t) => ({ ti: t.index, net: t.net, layer: t.layer })),
      vias: fc.vias.map((v) => ({ vi: v.index, net: v.net, at: v.at }))
    });
  }
  return {
    count: trackIdx.size + viaIdx.size,
    trackCount: trackIdx.size,
    viaCount: viaIdx.size,
    crystalTrackCount: crystalTrackIdx.size,
    items
  };
}

/**
 * 计算一份设计的完整布线质量指标。
 * @param {object} design design.json
 * @param {object|null} geometry geometry.json
 * @param {{
 *   ctx?: object,
 *   drc?: object,
 *   conn?: object,
 *   obsData?: object,
 *   diagMax?: number,
 *   congestionCell?: number,
 *   includeCongestion?: boolean,
 *   includePlanes?: boolean
 * }} [opts]
 */
export function measureRouting(design, geometry, opts = {}) {
  const ctx = opts.ctx || buildContext({ design, geometry });
  const drc = opts.drc || runDrcLite(design, geometry);
  const conn = opts.conn || connectivity(design, geometry);
  const obsData = opts.obsData || (opts.includePlanes !== false ? buildObstacles(design, geometry) : null);

  const inner = copperLayers(design).length > 2;
  const need = conn.nets.filter((n) => (!ctx.isGround(n.net) || (inner && !n.viaPour)) && n.pads > 1);
  const routedCount = need.filter((n) => n.connected).length;

  const planes = pouredPlanes(design, ctx);
  const contacts = planeContacts(ctx, planes, obsData?.obstacles);
  let planeVias = 0;
  let nonGndVias = 0;
  let gndVias = 0;
  let thermalVias = 0;
  for (const v of ctx.vias) {
    const thermal = isThermalVia(v, ctx.pads);
    if (thermal) thermalVias += 1;
    if (ctx.isGround(v.net)) gndVias += 1;
    else if (thermal) continue;
    else if (planes.has(v.net) && contacts.get(v.net)(...v.at)) planeVias += 1; // 接内层整层铜的孔不是换层，另计
    else nonGndVias += 1;
  }

  let nonGndLength = 0;
  let totalLength = 0;
  let bottomNonGndLength = 0;
  let innerNonGndLength = 0;
  for (const t of ctx.tracks) {
    const len = G.polylineLength(t.points);
    totalLength += len;
    if (!ctx.isGround(t.net)) {
      nonGndLength += len;
      if (t.layer === 2) bottomNonGndLength += len;
      else if (t.layer !== 1) innerNonGndLength += len;
    }
  }

  const jumpInfo = inspectShortJumpers(ctx);
  const planeLayers = opts.includePlanes === false ? [] : groundPlanes(ctx, { obsData });
  const sensitive = inspectSensitiveZones(ctx);
  const detours = inspectDetours(ctx);
  const bendInfo = inspectRouteBends(ctx, { checkSimplify: opts.checkSimplify });
  const diagMax = opts.diagMax || ctx.layout.diagMax || 50;
  const diaInfo = inspectDiagonals(ctx.tracks, ctx.pads, { diagMax });
  const deadInfo = inspectDeadEnds(ctx);
  const teeInfo = inspectTeeJunctions(ctx);
  const congestion = opts.includeCongestion === false
    ? null
    : congestionMap(ctx, { cellSize: opts.congestionCell || DEFAULT_CONGESTION_CELL });

  return {
    connectivity: {
      routed: routedCount,
      total: need.length,
      ratio: `${routedCount}/${need.length}`,
      unconnected: conn.unconnected,
      unconnectedCount: conn.unconnected.length,
      nets: conn.nets
    },
    drc: {
      errors: drc.errors.length,
      warnings: drc.warnings.length,
      byCode: drc.byCode,
      list: drc.errors
    },
    vias: {
      total: ctx.vias.length,
      nonGnd: nonGndVias,
      gnd: gndVias,
      thermal: thermalVias,
      ...(inner ? { plane: planeVias } : {})
    },
    shortJumpers: {
      count: jumpInfo.suspicious.length,
      jumpMax: jumpInfo.jumpMax,
      list: jumpInfo.suspicious
    },
    planes: planeLayers,
    powerPins: inspectPowerPins(ctx, obsData),
    sensitiveZones: sensitive,
    length: {
      nonGnd_mil: r2(nonGndLength),
      total_mil: r2(totalLength),
      bottomNonGnd_mil: r2(bottomNonGndLength),
      ...(inner ? { innerNonGnd_mil: r2(innerNonGndLength) } : {})
    },
    detours,
    bends: {
      total: bendInfo.totalBends,
      smallSteps: bendInfo.smallSteps.length,
      zigzags: bendInfo.zigzags.length,
      simplifiable: bendInfo.simplifiable.length,
      detail: bendInfo
    },
    diagonals: {
      count: diaInfo.diagCount,
      max_mil: r2(diaInfo.maxDiag),
      excess_mil: r2(diaInfo.tooLong.reduce((sum, d) => sum + d.len - diagMax, 0)),
      overDiagMax: diaInfo.tooLong.length,
      non45: diaInfo.non45.length,
      diagMax,
      tooLong: diaInfo.tooLong
    },
    deadEnds: {
      count: deadInfo.deadEnds.length,
      list: deadInfo.deadEnds
    },
    tees: {
      total: teeInfo.tees.length,
      covered: teeInfo.covered.length,
      uncovered: teeInfo.uncovered.length,
      list: teeInfo.tees
    },
    congestion
  };
}

/** 导出适合写入 JSON 报告的紧凑摘要（去掉大数组详情）。 */
export function compactRoutingMetrics(m) {
  return {
    connectivity: {
      routed: m.connectivity.routed,
      total: m.connectivity.total,
      ratio: m.connectivity.ratio,
      unconnected: m.connectivity.unconnected
    },
    drc: {
      errors: m.drc.errors,
      warnings: m.drc.warnings,
      byCode: m.drc.byCode
    },
    vias: m.vias,
    powerPins: m.powerPins,
    shortJumpers: {
      count: m.shortJumpers.count,
      jumpMax: m.shortJumpers.jumpMax
    },
    planes: m.planes.map(({ totalCells, ...p }) => p),
    sensitiveZones: {
      count: m.sensitiveZones.count,
      trackCount: m.sensitiveZones.trackCount,
      viaCount: m.sensitiveZones.viaCount
    },
    length: m.length,
    detours: {
      count: m.detours.count,
      maxRatio: m.detours.maxRatio
    },
    bends: {
      total: m.bends.total,
      smallSteps: m.bends.smallSteps,
      zigzags: m.bends.zigzags,
      simplifiable: m.bends.simplifiable
    },
    diagonals: {
      count: m.diagonals.count,
      max_mil: m.diagonals.max_mil,
      excess_mil: m.diagonals.excess_mil,
      overDiagMax: m.diagonals.overDiagMax,
      non45: m.diagonals.non45,
      diagMax: m.diagonals.diagMax
    },
    deadEnds: { count: m.deadEnds.count },
    tees: { total: m.tees.total, covered: m.tees.covered, uncovered: m.tees.uncovered },
    congestion: m.congestion ? {
      cellSize: m.congestion.cellSize,
      cols: m.congestion.cols,
      rows: m.congestion.rows,
      capacityPerLayer: m.congestion.capacityPerLayer,
      capacityTotal: m.congestion.capacityTotal,
      maxRatio: m.congestion.maxRatio,
      maxLayerRatio: m.congestion.maxLayerRatio,
      hotCells: m.congestion.hotCells
    } : null
  };
}
