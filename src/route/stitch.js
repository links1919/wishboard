// 见缝插针补 GND 缝合过孔（任务 04d2 第 3.6 节）：
//   在信号线全部布完、消除过孔之后运行：
//   1. 候选位置在细网格（默认 25 mil，小死铜岛兜底 10 mil）上按真实几何复核：
//      - 两层都有能铺地铜的区域（避开禁铺区与非地铜间距）；
//      - 满足 drc-lite 间距、板边、禁止过孔区、不压焊盘、距同网络焊盘 ≥ sameNetViaToPad、避开安装孔；
//      - 孔间最小中心距 ≥ MIN_VIA_SPACING（40 mil，即 24 mil 盘径 + 16 mil 净距；最小电气下限为 D + clearance = 30 mil，
//        来源：WishBoard 通用过孔 24/12 mil + pcb.rules.clearance 6 mil，40 mil 避免过孔扎堆打穿地铜；小死铜岛必要时可放宽至 D + clearance + 2 = 32 mil）。
//   2. 严格按优先级补孔，每个过孔记录所属用途，已满足之处不重复打：
//      (1) dead_copper：连接孤立/未接地的死铜岛（先底层后顶层，按面积从大到小）；
//      (2) crystal_guard：晶振与负载电容外围一圈地过孔（按 WL-SIG-002 口径，落在禁铺区之外，跳过的缺口写入报告）；
//      (3) return_via：信号换层过孔 100 mil 内无地过孔时补回流地过孔；
//      (4) gnd_pad：100 mil 内无地过孔的贴片地焊盘（WL-RTE-007 口径）；
//      (5) grid_fill：其余按 stitchingPitch（默认 200 mil）格内无地过孔处补匀（先试格心，再在细网格见缝插针）。
import * as G from '../geom/index.js';
import { buildContext } from '../lint/context.js';
import { buildObstacles, ObstacleIndex, querySegment, shapeBBox } from '../drc-lite/geometry.js';
import { pointShapeDist } from './grid.js';
import { DEFAULTS, viaSize } from './params.js';
import { groundGroups } from './ground.js';
import { copperLayers, routingLayers } from '../geom/layers.js';

const r1 = (v) => Math.round(v * 10) / 10;
const POUR_PROHIBIT = ['POUR', 'COPPER', 'PLANE', 'FILL'];
const VIA_PROHIBIT = ['VIA', 'COPPER', 'ALL'];

/** 构建与 src/metrics/planes.js 完全同口径的 10 mil 地铜可铺与分岛网格。 */
function buildPourGrid(layer, obsData, isGround, step = 10) {
  const { W, H, r } = obsData.board;
  const { obstacles, rules } = obsData;
  const cols = Math.ceil(W / step);
  const rows = Math.ceil(H / step);
  const stride = cols + 2;
  const pos = (i) => (i - 0.5) * step;

  const cells = new Uint8Array(stride * (rows + 2)).fill(1); // 1 = 不可铺, 0 = 可铺无地接点, 2 = 可铺且有地接点
  for (let y = 1; y <= rows; y += 1) {
    for (let x = 1; x <= cols; x += 1) {
      if (G.pointEdgeDist(pos(x), pos(y), W, H, r) >= rules.edgeClearance) cells[y * stride + x] = 0;
    }
  }
  for (const o of obstacles) {
    if (!o.layers.includes(layer)) continue;
    const ground = isGround(o.net);
    const ko = o.kind === 'keepout';
    if (ground && o.kind === 'track') continue;
    if (ko && (o.keepGround || !o.prohibit.some((p) => POUR_PROHIBIT.includes(p)))) continue;
    const margin = ground || ko ? 0 : rules.clearance;
    const b = G.expandRect(shapeBBox(o.shape), margin);
    for (let y = Math.max(1, Math.ceil(b.y1 / step + 0.5)); y <= rows && pos(y) <= b.y2; y += 1) {
      for (let x = Math.max(1, Math.ceil(b.x1 / step + 0.5)); x <= cols && pos(x) <= b.x2; x += 1) {
        const idx = y * stride + x;
        if (cells[idx] !== 1 && pointShapeDist([pos(x), pos(y)], o.shape) <= margin) cells[idx] = ground ? 2 : 1;
      }
    }
  }

  const pourable = new Uint8Array(cells.length);
  for (let i = 0; i < cells.length; i += 1) if (cells[i] !== 1) pourable[i] = 1;

  const islandId = new Int32Array(cells.length);
  const islands = [];
  const visited = new Uint8Array(cells.length);
  for (let i = 0; i < cells.length; i += 1) {
    if (cells[i] === 1 || visited[i]) continue;
    const queue = [i];
    let live = cells[i] === 2;
    visited[i] = 1;
    let sx = 0; let sy = 0;
    let x1 = Infinity; let y1 = Infinity; let x2 = -Infinity; let y2 = -Infinity;
    for (let qi = 0; qi < queue.length; qi += 1) {
      const k = queue[qi];
      const cx = k % stride;
      const cy = (k - cx) / stride;
      const px = pos(cx); const py = pos(cy);
      sx += px; sy += py;
      if (px < x1) x1 = px; if (px > x2) x2 = px;
      if (py < y1) y1 = py; if (py > y2) y2 = py;
      for (const j of [k - 1, k + 1, k - stride, k + stride]) {
        if (cells[j] === 1 || visited[j]) continue;
        live ||= cells[j] === 2;
        visited[j] = 1;
        queue.push(j);
      }
    }
    if (queue.length < 4) continue;
    const id = islands.length + 1;
    for (const k of queue) islandId[k] = id;
    islands.push({
      id,
      layer,
      cells: queue,
      size: queue.length,
      area_mil2: queue.length * step * step,
      live,
      isMain: false,
      centroid: [r1(sx / queue.length), r1(sy / queue.length)],
      bbox: { x1: x1 - step / 2, y1: y1 - step / 2, x2: x2 + step / 2, y2: y2 + step / 2 }
    });
  }
  if (islands.length) {
    let maxSize = 0; let mainIsl = null;
    for (const isl of islands) {
      if (isl.size > maxSize) { maxSize = isl.size; mainIsl = isl; }
    }
    if (mainIsl) mainIsl.isMain = true;
  }

  const cellAt = (x, y) => {
    const cx = Math.floor(x / step) + 1;
    const cy = Math.floor(y / step) + 1;
    if (cx < 1 || cx > cols || cy < 1 || cy > rows) return -1;
    return cy * stride + cx;
  };

  return { layer, step, cols, rows, stride, pos, pourable, islandId, islands, cellAt };
}

/** 识别某点无法打地过孔的主要阻挡原因（用于缺口/死铜无法接地报告）。 */
function diagnoseViaBlocker(x, y, { D, clearance, edgeClearance, board, obsData, gndNet, isGround, pourKeepouts, viaKeepouts, holes, gndVias, minSpacing, pour1, pour2 }) {
  const pt = [x, y];
  if (G.pointEdgeDist(x, y, board.W, board.H, board.r || 0) < edgeClearance + D / 2 - 1e-6) return '太靠近板边';
  for (const h of holes) if (G.dist(pt, h.at) < h.r + D / 2 + 1e-6) return '安装孔禁布区';
  for (const ko of viaKeepouts) if (pointShapeDist(pt, ko.shape) < D / 2 + 1e-6) return `禁过孔区（${ko.label || ko.id}）`;
  for (const ko of pourKeepouts) if (pointShapeDist(pt, ko.shape) < D / 2 + 1e-6) return `禁铺铜区（${ko.label || ko.id}）`;
  // 检查最近阻挡铜（走线/焊盘/过孔）
  let best = null; let bestD = Infinity;
  for (const o of obsData.obstacles) {
    if (o.kind === 'keepout') continue;
    const d = pointShapeDist(pt, o.shape);
    const req = o.kind === 'pad' ? D / 2 + (isGround(o.net) ? DEFAULTS.sameNetViaToPad : clearance) : D / 2 + clearance;
    if (o.kind !== 'pad' && isGround(o.net)) continue;
    if (d < req + 1e-6 && d < bestD) { bestD = d; best = o; }
  }
  if (best) {
    const kindCn = best.kind === 'pad' ? '焊盘' : best.kind === 'via' ? '过孔' : '走线';
    return `被${best.net ? `网络 ${best.net} ` : ''}${kindCn}（${best.id}）占住`;
  }
  const c1 = pour1.cellAt(x, y); const c2 = pour2.cellAt(x, y);
  if (c1 < 0 || !pour1.pourable[c1]) return '顶层无可用地铜空间';
  if (c2 < 0 || !pour2.pourable[c2]) return '底层无可用地铜空间';
  if (gndVias.some((v) => G.dist(pt, v) < minSpacing - 1e-6)) return '附近已有地过孔';
  return '空间不足（不足以容纳 24 mil 过孔及间距）';
}

/**
 * 见缝插针补 GND 缝合过孔。直接把新过孔追加到 design.pcb.vias（只追加不删原有过孔）。
 * @param {object} design design.json
 * @param {object} geometry geometry.json
 * @param {{ fineGrid?: number, viaDiameter?: number, viaDrill?: number, minViaSpacing?: number, deadViaSpacing?: number, returnRadius?: number, detailOut?: object }} [opts]
 * @returns {{ added: number, addedVias: object[], byCategory: object, crystalRing: object[], crystalGaps: object[], ungroundableIslands: object[], minViaSpacing: number, minViaSpacingSource: string }}
 */
export function stitchGroundVias(design, geometry, opts = {}) {
  const ctx = buildContext({ design, geometry });
  const groundEntry = Object.entries(design.powers || {}).find(([, d]) => d === 'down');
  const pourGround = (ctx.layout.pours || []).find((p) => ctx.isGround(p.net));
  const four = copperLayers(design).length > 2;
  const gndNet = four ? pourGround?.net : groundEntry ? groundEntry[0] : (pourGround ? pourGround.net : null);
  const emptyRes = {
    added: 0, addedVias: [],
    byCategory: { dead_copper: 0, crystal_guard: 0, return_via: 0, gnd_pad: 0, grid_fill: 0 },
    crystalRing: [], crystalGaps: [], ungroundableIslands: [],
    minViaSpacing: 40,
    minViaSpacingSource: 'D(24) + 2*clearance(12) 上取整至 40 mil（最低电气下限 D + clearance = 30 mil）'
  };
  if (!gndNet || !geometry || opts.lockedNets?.has(gndNet)) {
    if (opts.detailOut) Object.assign(opts.detailOut, emptyRes);
    return emptyRes;
  }

  const obsData = buildObstacles(design, geometry);
  const obsIdx = new ObstacleIndex(obsData.obstacles);
  const { board, rules } = obsData;
  const W = board.W; const H = board.H; const r = board.r || 0;
  const clearance = Number(rules.clearance);
  const edgeClearance = Number(rules.edgeClearance);
  const spec = { diameter: Number(opts.viaDiameter) || DEFAULTS.via.diameter, drill: Number(opts.viaDrill) || DEFAULTS.via.drill };
  const { diameter: D, drill } = four ? viaSize(spec, rules) : spec;
  const pours = ctx.pourOf(gndNet);
  const sameNetViaToPad = Number(opts.sameNetViaToPad ?? DEFAULTS.sameNetViaToPad);
  const fineStep = Number(opts.fineGrid) || 25;
  const returnRadius = Number(opts.returnRadius) || 100;
  const padRadius = DEFAULTS.fanoutRadius || 100;
  // 过孔最小中心距：常规 40 mil（24 mil 盘径 + 16 mil 净距，避免打穿地平面）；死铜小岛最低 D + clearance + 2（严格大于 drc-lite 下限 D + clearance）
  const minViaSpacing = Number(opts.minViaSpacing) || Math.max(40, D + 2 * clearance);
  const deadViaSpacing = Number(opts.deadViaSpacing) || Math.max(32, D + clearance + 2);
  const minViaSpacingSource = `常规 ≥ ${minViaSpacing} mil（盘径 ${D} + 2×间距 ${2 * clearance}，防止过孔扎堆打碎地铜）；孤立死铜岛兜底 ≥ ${deadViaSpacing} mil（高于 drc-lite 最小间距 D + clearance = ${D + clearance} mil）`;

  const sameGround = four ? n => n === gndNet : ctx.isGround;
  const pour1 = buildPourGrid(1, obsData, sameGround, 10);
  const pour2 = buildPourGrid(2, obsData, sameGround, 10);

  const holes = ((design.meta && design.meta.wishboard && design.meta.wishboard.floorplan && design.meta.wishboard.floorplan.holes) || []);
  const pourKeepouts = obsData.obstacles.filter((o) => o.kind === 'keepout' && !o.keepGround && o.prohibit.some((p) => POUR_PROHIBIT.includes(p)));
  const viaKeepouts = obsData.obstacles.filter((o) => o.kind === 'keepout' && o.prohibit.some((p) => VIA_PROHIBIT.includes(p)));
  const padObs = obsData.obstacles.filter((o) => o.kind === 'pad');
  // 晶振和未屏蔽电感本体下方不打地过孔（晶振外围地过孔放在外围环上）
  const crystalBoxes = ctx.partList.filter((p) => p.kind === 'crystal' && p.bbox).map((p) => p.bbox);

  // 已有 GND 过孔位置表（包含本轮新加的）
  const gndVias = (design.pcb.vias || [])
    .filter((v) => sameGround(v.net) && Array.isArray(v.at))
    .map((v) => [Number(v.at[0]), Number(v.at[1])]);

  const byCategory = { dead_copper: 0, crystal_guard: 0, return_via: 0, gnd_pad: 0, grid_fill: 0 };
  const addedVias = [];
  const crystalRing = [];
  const crystalGaps = [];
  const ungroundableIslands = [];

  /** 按真实几何检查 (x, y) 是否能放一个 GND 缝合过孔（两层均有可铺地铜 + 间距/板边/禁布/焊盘/孔距全部合规）。 */
  const canPlace = (x, y, spacing = minViaSpacing, diameter = D) => {
    const D = diameter;
    const rx = r1(x); const ry = r1(y);
    if (rx <= edgeClearance + D / 2 - 1e-6 || rx >= W - edgeClearance - D / 2 + 1e-6) return false;
    if (ry <= edgeClearance + D / 2 - 1e-6 || ry >= H - edgeClearance - D / 2 + 1e-6) return false;
    if (G.pointEdgeDist(rx, ry, W, H, r) < edgeClearance + D / 2 - 1e-6) return false;

    // 1. 两层都必须有可铺地铜（否则过孔只接单层或悬空，毫无意义）
    const c1 = pour1.cellAt(rx, ry);
    const c2 = pour2.cellAt(rx, ry);
    if (c1 < 0 || c2 < 0 || !pour1.pourable[c1] || !pour2.pourable[c2]) return false;

    const pt = [rx, ry];
    if (four && new Set(pours.filter(p => G.pointInRect(pt, p.rect) &&
      (!p.polygon || pointShapeDist(pt, { type: 'poly', points: p.polygon }) === 0)).flatMap(p => p.layers)).size < 2) return false;
    // 2. 与已有 GND 过孔保持足够间距
    const sp2 = (spacing - 1e-6) * (spacing - 1e-6);
    for (let i = 0; i < gndVias.length; i += 1) {
      const dx = gndVias[i][0] - rx;
      const dy = gndVias[i][1] - ry;
      if (dx * dx + dy * dy < sp2) return false;
    }

    // 3. 避开安装孔、晶振本体、禁铺区（保证在禁铺区外面接在地铜上）、禁过孔区
    for (const h of holes) if (G.dist(pt, h.at) < h.r + D / 2 + 1e-6) return false;
    for (const xb of crystalBoxes) if (G.pointInRect(pt, G.expandRect(xb, D / 2), 0)) return false;
    for (const ko of pourKeepouts) if (pointShapeDist(pt, ko.shape) < D / 2 + 1e-6) return false;
    for (const ko of viaKeepouts) if (pointShapeDist(pt, ko.shape) < D / 2 + 1e-6) return false;

    // 4. 不压任何焊盘，且距同网络焊盘边缘 ≥ sameNetViaToPad（WL-RTE-007）
    for (const pd of padObs) {
      const gap = pointShapeDist(pt, pd.shape) - D / 2;
      if (gap < -1e-6) return false;
      if (ctx.isGround(pd.net) && gap < sameNetViaToPad - 1e-6) return false;
    }

    // 5. drc-lite 真实几何复核（每层对所有非地走线、焊盘、过孔、禁布区间距 ≥ clearance）
    for (const L of copperLayers(design)) {
      if (querySegment(obsIdx, { layer: L, net: gndNet, a: pt, b: pt, width: D }, clearance, { board, edgeClearance, isGround: ctx.isGround }).length) {
        return false;
      }
    }
    return true;
  };

  const placeVia = (x, y, category, diameter = D) => {
    const rx = r1(x); const ry = r1(y);
    const viaObj = { net: gndNet, at: [rx, ry], diameter, drill };
    design.pcb.vias.push(viaObj);
    gndVias.push([rx, ry]);
    byCategory[category] = (byCategory[category] || 0) + 1;
    addedVias.push({ at: [rx, ry], category });
    // 更新两层被接通的孤立岛状态
    const id1 = pour1.islandId[pour1.cellAt(rx, ry)];
    const id2 = pour2.islandId[pour2.cellAt(rx, ry)];
    const isl1 = id1 > 0 ? pour1.islands[id1 - 1] : null;
    const isl2 = id2 > 0 ? pour2.islands[id2 - 1] : null;
    if (isl1) isl1.live = true;
    if (isl2) isl2.live = true;
    return viaObj;
  };

  const hasGndViaWithin = (pt, radius) => {
    const r2 = (radius + 1e-6) * (radius + 1e-6);
    for (let i = 0; i < gndVias.length; i += 1) {
      const dx = gndVias[i][0] - pt[0];
      const dy = gndVias[i][1] - pt[1];
      if (dx * dx + dy * dy <= r2) return true;
    }
    return false;
  };

  /** 在矩形区域内按细网格收集距目标点 center 最近的合法候补点。 */
  const findBestInRect = (rect, center, step, spacing, extraFilter = null, diameter = D) => {
    const x1 = Math.max(edgeClearance + D / 2, Math.floor(rect.x1 / step) * step);
    const y1 = Math.max(edgeClearance + D / 2, Math.floor(rect.y1 / step) * step);
    const x2 = Math.min(W - edgeClearance - D / 2, Math.ceil(rect.x2 / step) * step);
    const y2 = Math.min(H - edgeClearance - D / 2, Math.ceil(rect.y2 / step) * step);
    const cands = [];
    for (let y = y1; y <= y2 + 1e-6; y += step) {
      for (let x = x1; x <= x2 + 1e-6; x += step) {
        if (x < rect.x1 - 1e-6 || x > rect.x2 + 1e-6 || y < rect.y1 - 1e-6 || y > rect.y2 + 1e-6) continue;
        if (extraFilter && !extraFilter(x, y)) continue;
        const d = G.dist([x, y], center);
        cands.push({ x, y, d });
      }
    }
    cands.sort((a, b) => a.d - b.d || a.x - b.x || a.y - b.y);
    for (const c of cands) {
      if (canPlace(c.x, c.y, spacing, diameter)) return [c.x, c.y];
    }
    return null;
  };

  // ================================================================ 优先级 1：连接死铜与孤立岛（先底层后顶层）
  for (const [pCur, pOther] of [[pour2, pour1], [pour1, pour2]]) {
    // 找出所有死铜岛，以及与主地平面分离且岛内还没有任何 GND 过孔的孤立岛（保证幂等）
    const targets = pCur.islands
      .filter((isl) => {
        if (!isl.live) return true;
        if (isl.isMain) return false;
        const hasViaInIsl = gndVias.some((v) => {
          const ci = pCur.cellAt(v[0], v[1]);
          return ci >= 0 && pCur.islandId[ci] === isl.id;
        });
        return !hasViaInIsl;
      })
      .sort((a, b) => b.size - a.size || a.centroid[0] - b.centroid[0] || a.centroid[1] - b.centroid[1]);

    for (const isl of targets) {
      const wasDead = !isl.live;
      // 收集本岛候选点：先按 25 mil 网格采样，找不到再逐一检查本岛 10 mil 格心
      const tryIslandPoints = (pts) => {
        // 优先落在对层主岛上，其次离本岛质心近
        const scored = [];
        for (const [x, y] of pts) {
          const oi = pOther.cellAt(x, y);
          const oId = oi >= 0 ? pOther.islandId[oi] : 0;
          const onOtherMain = oId > 0 && pOther.islands[oId - 1].isMain ? 0 : 1;
          const onOtherLive = oId > 0 && pOther.islands[oId - 1].live ? 0 : 1;
          scored.push({ x, y, onOtherMain, onOtherLive, d: G.dist([x, y], isl.centroid) });
        }
        scored.sort((a, b) => a.onOtherMain - b.onOtherMain || a.onOtherLive - b.onOtherLive || a.d - b.d || a.x - b.x || a.y - b.y);
        for (const s of scored) {
          if (canPlace(s.x, s.y, deadViaSpacing)) return [s.x, s.y];
        }
        return null;
      };

      const finePts = [];
      const fx1 = Math.floor(isl.bbox.x1 / fineStep) * fineStep;
      const fy1 = Math.floor(isl.bbox.y1 / fineStep) * fineStep;
      for (let y = fy1; y <= isl.bbox.y2 + 1e-6; y += fineStep) {
        for (let x = fx1; x <= isl.bbox.x2 + 1e-6; x += fineStep) {
          const ci = pCur.cellAt(x, y);
          if (ci >= 0 && pCur.islandId[ci] === isl.id) finePts.push([x, y]);
        }
      }
      let hit = tryIslandPoints(finePts);
      if (!hit) {
        const cellPts = isl.cells.map((k) => {
          const cx = k % pCur.stride;
          const cy = (k - cx) / pCur.stride;
          return [pCur.pos(cx), pCur.pos(cy)];
        });
        hit = tryIslandPoints(cellPts);
      }
      if (hit) {
        placeVia(hit[0], hit[1], 'dead_copper');
      } else if (wasDead) {
        const reason = diagnoseViaBlocker(isl.centroid[0], isl.centroid[1], {
          D, clearance, edgeClearance, board, obsData, gndNet, isGround: ctx.isGround,
          pourKeepouts, viaKeepouts, holes, gndVias, minSpacing: deadViaSpacing, pour1, pour2
        });
        ungroundableIslands.push({
          layer: isl.layer,
          area_mil2: isl.area_mil2,
          center: isl.centroid,
          reason
        });
      }
    }
  }

  // ================================================================ 优先级 2：晶振与负载电容外围一圈地过孔（WL-SIG-002 口径）
  const crystals = ctx.partList.filter((p) => p.kind === 'crystal' && p.bbox);
  for (const xPart of crystals) {
    const sigNets = xPart.pads.map((p) => p.net).filter((n) => n && !ctx.isGround(n));
    const loadCaps = ctx.partList.filter((p) => p.kind === 'capacitor' && p.bbox && p.pads.some((pd) => sigNets.includes(pd.net)));
    const group = G.unionRect([xPart.bbox, ...loadCaps.map((c) => c.bbox)]);
    const ringZone = G.expandRect(group, 100);
    const per = 2 * (G.rectWidth(group) + G.rectHeight(group)) + 8 * 50;
    const need = Math.max(2, Math.ceil(per / 200));

    const countInRing = () => gndVias.filter((v) => G.pointInRect(v, ringZone) && !G.pointInRect(v, group)).length;
    const beforeCount = countInRing();
    const partGaps = [];

    // 沿外扩 45 mil 的包络周长均匀布槽（位于 group 之外、ringZone 之内，避开晶振禁铺区）
    const trackRect = G.expandRect(group, 45);
    const edges = [
      [[trackRect.x1, trackRect.y1], [trackRect.x2, trackRect.y1]],
      [[trackRect.x2, trackRect.y1], [trackRect.x2, trackRect.y2]],
      [[trackRect.x2, trackRect.y2], [trackRect.x1, trackRect.y2]],
      [[trackRect.x1, trackRect.y2], [trackRect.x1, trackRect.y1]]
    ];
    const totalPer = edges.reduce((a, [p, q]) => a + G.dist(p, q), 0);
    const slotCount = Math.max(need, Math.ceil(totalPer / 160));
    const slots = [];
    for (let si = 0; si < slotCount; si += 1) {
      let targetS = (si + 0.5) * (totalPer / slotCount);
      for (const [a, b] of edges) {
        const len = G.dist(a, b);
        if (targetS <= len + 1e-6 && len > 1e-6) {
          const f = Math.max(0, Math.min(1, targetS / len));
          slots.push([a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]);
          break;
        }
        targetS -= len;
      }
    }

    const inRingOnly = (px, py) => G.pointInRect([px, py], ringZone, -1e-6) && !G.pointInRect([px, py], group, 1e-6);
    if (beforeCount < need) {
      for (const slot of slots) {
        if (countInRing() >= need) break;
        if (hasGndViaWithin(slot, 65)) continue;
        const win = { x1: Math.max(ringZone.x1, slot[0] - 55), y1: Math.max(ringZone.y1, slot[1] - 55), x2: Math.min(ringZone.x2, slot[0] + 55), y2: Math.min(ringZone.y2, slot[1] + 55) };
        let hit = findBestInRect(win, slot, fineStep, minViaSpacing, inRingOnly);
        if (!hit) hit = findBestInRect(win, slot, 10, minViaSpacing, inRingOnly);
        if (hit) {
          placeVia(hit[0], hit[1], 'crystal_guard');
        } else {
          const blocker = diagnoseViaBlocker(slot[0], slot[1], {
            D, clearance, edgeClearance, board, obsData, gndNet, isGround: ctx.isGround,
            pourKeepouts, viaKeepouts, holes, gndVias, minSpacing: minViaSpacing, pour1, pour2
          });
          const gap = { part: xPart.id, at: [r1(slot[0]), r1(slot[1])], blocker };
          partGaps.push(gap);
          crystalGaps.push(gap);
        }
      }
    }

    // 若整圈仍未达 need，在整个 ringZone \ group 内继续见缝补齐至 need
    let guard = 0;
    while (countInRing() < need && guard < need * 2) {
      guard += 1;
      const center = G.rectCenter(group);
      // 找 ringZone \ group 里离已有 GND 过孔最远的合法点，使分布尽量均匀
      let best = null;
      let bestMinDist = -1;
      for (const stepTry of [fineStep, 10]) {
        const x1 = Math.max(edgeClearance + D / 2, Math.floor(ringZone.x1 / stepTry) * stepTry);
        const y1 = Math.max(edgeClearance + D / 2, Math.floor(ringZone.y1 / stepTry) * stepTry);
        for (let y = y1; y <= ringZone.y2 + 1e-6; y += stepTry) {
          for (let x = x1; x <= ringZone.x2 + 1e-6; x += stepTry) {
            if (!inRingOnly(x, y)) continue;
            if (!canPlace(x, y, minViaSpacing)) continue;
            let md = Infinity;
            for (const gv of gndVias) {
              const d = G.dist([x, y], gv);
              if (d < md) md = d;
            }
            const score = md - 0.001 * G.dist([x, y], center);
            if (score > bestMinDist + 1e-6) { bestMinDist = score; best = [x, y]; }
          }
        }
        if (best) break;
      }
      if (!best) break;
      placeVia(best[0], best[1], 'crystal_guard');
    }

    const afterCount = countInRing();
    crystalRing.push({
      part: xPart.id,
      need,
      before: beforeCount,
      after: afterCount,
      met: afterCount >= need,
      gaps: partGaps
    });
  }

  // ================================================================ 优先级 3：信号换层过孔回流地过孔（100 mil 内无地过孔时补 1 个）
  const sigVias = (design.pcb.vias || [])
    .filter((v) => v.net && !ctx.isGround(v.net) && v.role !== 'thermal' && Array.isArray(v.at))
    .sort((a, b) => a.at[0] - b.at[0] || a.at[1] - b.at[1]);
  for (const sv of sigVias) {
    if (hasGndViaWithin(sv.at, returnRadius)) continue;
    const win = { x1: sv.at[0] - returnRadius, y1: sv.at[1] - returnRadius, x2: sv.at[0] + returnRadius, y2: sv.at[1] + returnRadius };
    const hit = findBestInRect(win, sv.at, fineStep, minViaSpacing, (x, y) => G.dist([x, y], sv.at) <= returnRadius + 1e-6);
    if (hit) placeVia(hit[0], hit[1], 'return_via');
  }

  // ================================================================ 优先级 4：100 mil 内没有地过孔的地焊盘（WL-RTE-007 口径）
  const gndPads = (ctx.pads || [])
    .filter((p) => sameGround(p.net) && p.layers.length === 1)
    .sort((a, b) => a.at[0] - b.at[0] || a.at[1] - b.at[1]);
  for (const gp of gndPads) {
    // 终审时，隔着异网铜的近孔不能给小岛接地。按直通铜带找同侧孔位，
    // 常规孔放不下才按板规最小环宽试孔，保留原钻径、间距及焊盘避让。
    if (opts.finish && gp.net === gndNet) {
      const clear = b => !querySegment(obsIdx,{layer:gp.layers[0],net:gndNet,a:gp.at,b,width:6},
        clearance,{board,edgeClearance,isGround:ctx.isGround}).length;
      if (gndVias.some(v => G.dist(v,gp.at) <= padRadius && clear(v))) continue;
      const [cx,cy] = gp.at.map(Math.round);
      const spots = [];
      for (let y=cy-50;y<=cy+50;y++) for (let x=cx-50;x<=cx+50;x++) {
        const dist = G.dist([x,y],gp.at);
        if (dist <= 50) spots.push({x,y,dist});
      }
      spots.sort((a,b) => a.dist-b.dist);
      for (const diameter of new Set([D,Math.min(D,drill+2*rules.minRing)])) {
        const hit = spots.find(({x,y}) => canPlace(x,y,deadViaSpacing,diameter) && clear([x,y]));
        if (hit) { placeVia(hit.x,hit.y,'gnd_pad',diameter); break; }
      }
    }
    if (hasGndViaWithin(gp.at, padRadius)) continue;
    const win = { x1: gp.at[0] - padRadius, y1: gp.at[1] - padRadius, x2: gp.at[0] + padRadius, y2: gp.at[1] + padRadius };
    const hit = findBestInRect(win, gp.at, fineStep, minViaSpacing, (x, y) => G.dist([x, y], gp.at) <= padRadius + 1e-6);
    if (hit) placeVia(hit[0], hit[1], 'gnd_pad');
  }

  // ================================================================ 优先级 5：其余地方按 stitchingPitch 补匀（先格心，再 25 mil 见缝插针）
  const P = ctx.layout.stitchingPitch;
  const x0 = (W - Math.floor((W + 1e-6) / P) * P) / 2;
  const y0 = (H - Math.floor((H + 1e-6) / P) * P) / 2;
  const gridMinSpacing = Math.max(minViaSpacing, Math.min(100, P * 0.5));
  for (let x = x0; x + P <= W + 1e-6; x += P) {
    for (let y = y0; y + P <= H + 1e-6; y += P) {
      const cell = { x1: x, y1: y, x2: x + P, y2: y + P };
      // 该格内已有 GND 过孔则满足要求，不再重复打（保证幂等）
      if (gndVias.some((v) => G.pointInRect(v, cell, 1e-6))) continue;
      const cx = x + P / 2;
      const cy = y + P / 2;
      if (canPlace(cx, cy, gridMinSpacing)) {
        placeVia(cx, cy, 'grid_fill');
        continue;
      }
      const hit = findBestInRect(cell, [cx, cy], fineStep, gridMinSpacing);
      if (hit) placeVia(hit[0], hit[1], 'grid_fill');
    }
  }

  if (opts.pourRules && pourGround?.net === gndNet) {
    const {groups,layers} = groundGroups(design,geometry,four ? pours : pourGround,opts.pourRules);
    const main = groups[0], usable = routingLayers(design);
    for (const island of groups.slice(1)) {
      // 只有孔位两面分别落在目标岛和主地上，才算能补通。
      let bridged = false;
      search: for (const diameter of new Set([D,Math.min(D,drill+2*rules.minRing)])) for (const {at:[x,y]} of island.items) {
        const hit = findBestInRect({x1:x-150,y1:y-150,x2:x+150,y2:y+150},[x,y],1,deadViaSpacing,(u,v)=>{
          const ids = layers.map(at=>at([u,v]));
          return ids.includes(main.id) && ids.includes(island.id);
        },diameter);
        if (hit) { placeVia(...hit,'dead_copper',diameter); bridged = true; break search; }
      }
      if (bridged) continue;
      const pairs = island.items.flatMap(a=>main.items.filter(b=>b.kind==='via')
        .map(b=>({a,b,d:G.dist(a.at,b.at)}))).filter(p=>p.d<=150).sort((a,b)=>a.d-b.d);
      link: for (const {a,b} of pairs) for (const layer of a.layers) {
        if (!usable.includes(layer)) continue;
        const [x,y] = a.at, [u,v] = b.at;
        const d = Math.min(Math.abs(x-u),Math.abs(y-v));
        const dx = Math.sign(u-x)*d, dy = Math.sign(v-y)*d;
        for (const mid of [[x+dx,y+dy],[u-dx,v-dy]]) {
          const points = G.dist(a.at,mid)<0.01 || G.dist(mid,b.at)<0.01 ? [a.at,b.at] : [a.at,mid,b.at];
          const width = Math.max(rules.trackWidth || 10, rules.minTrack || 0);
          if (points.slice(1).some((end,i)=>querySegment(obsIdx,{layer,net:gndNet,a:points[i],b:end,width},
            clearance,{board,edgeClearance,isGround:ctx.isGround}).length)) continue;
          design.pcb.tracks.push({net:gndNet,layer,width,points});
          break link;
        }
      }
    }
  }

  const res = {
    added: addedVias.length,
    addedVias,
    byCategory,
    crystalRing,
    crystalGaps,
    ungroundableIslands,
    minViaSpacing,
    minViaSpacingSource
  };
  if (opts.detailOut) Object.assign(opts.detailOut, res);
  return res;
}
