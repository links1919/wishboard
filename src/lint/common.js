// 规则实现共用的小工具。
import * as G from '../geom/index.js';

export const PASS = 'pass';
export const FAIL = 'fail';
export const UNKNOWN = 'unknown';
export const NA = 'na';
export const MANUAL = 'manual';

export const f1 = (v) => (Number.isFinite(v) ? Number(v).toFixed(1) : String(v));
export const f2 = (v) => (Number.isFinite(v) ? Number(v).toFixed(2) : String(v));
export const pt = (p) => `(${f1(p[0])}, ${f1(p[1])})`;
export const rectText = (r) => `X ${f1(r.x1)}–${f1(r.x2)}、Y ${f1(r.y1)}–${f1(r.y2)}`;

export function result(status, evidence = [], fix = null, extra = {}) {
  return { status, evidence: (Array.isArray(evidence) ? evidence : [evidence]).filter(Boolean), fix: fix || null, ...extra };
}

export const pass = (ev, extra) => result(PASS, ev, null, extra);
export const fail = (ev, fix, extra) => result(FAIL, ev, fix, extra);
export const unknown = (ev, fix, extra) => result(UNKNOWN, ev, fix, extra);
export const na = (ev, extra) => result(NA, ev, null, extra);

export const NO_GEOMETRY = '缺少 --geometry 输出，无法获得焊盘位置和器件外框';

export function needGeometry(ctx) {
  return ctx.hasGeometry ? null : unknown([NO_GEOMETRY], '用官方 build.js --design design.json --dir <project> --geometry 导出几何数据后重新运行');
}

/** 多个子项的结论合成整条规则的结论：有不通过就不通过；否则有无法判断就无法判断；否则通过。 */
export function combine(statuses) {
  if (statuses.includes(FAIL)) return FAIL;
  if (statuses.includes(UNKNOWN)) return UNKNOWN;
  if (statuses.includes(PASS)) return PASS;
  return NA;
}

// 摆放摘要只取失败子项；完整 lint 保留原有顺序和全部证据。
export function itemEvidence(ctx, items) {
  const failed = ctx.placementOnly ? items.filter(([status]) => status === FAIL) : [];
  return (failed.length ? failed : items).map(([, text]) => text);
}

/** 列表太长时只显示前 n 项。 */
export function listText(items, n = 8, sep = '；') {
  if (items.length <= n) return items.join(sep);
  return `${items.slice(0, n).join(sep)}${sep}……共 ${items.length} 项`;
}

/** 走线编号：pcb.tracks 的下标，与人工评审中的 #N 一致。 */
export const trackName = (t) => `#${t.index}（${t.net}，层 ${t.layer}，${f1(t.width)} mil）`;

/** 板上器件（有坐标、有几何数据）。 */
export const placedParts = (ctx) => ctx.partList.filter((p) => p.place && p.bbox);

/** 器件在哪一面：焊盘全在底层 = 'bottom'，全在顶层 = 'top'，通孔或两面都有 = 'both'（没有焊盘按 'top'）。 */
export function partSide(p) {
  const pads = p.pads || [];
  if (!pads.length) return 'top';
  if (pads.every((q) => q.layers.length === 1 && q.layers[0] === 2)) return 'bottom';
  if (pads.every((q) => q.layers.length === 1 && q.layers[0] === 1)) return 'top';
  return 'both';
}

/** 两个器件是否一个只在顶面、一个只在底面（不会在同一面上互相挡贴片和返修）。 */
export const oppositeSides = (a, b) => {
  const sa = partSide(a); const sb = partSide(b);
  return (sa === 'top' && sb === 'bottom') || (sa === 'bottom' && sb === 'top');
};

/** 器件外框到四条板边的最小距离与对应的边。 */
export function nearestEdge(ctx, r) {
  const d = G.edgeDistances(r, ctx.board.width, ctx.board.height, ctx.board.cornerRadius || 0);
  let best = null;
  for (const [edge, v] of Object.entries(d)) if (best === null || v < best[1]) best = [edge, v];
  return { edge: best[0], dist: best[1], all: d };
}

export const EDGE_CN = { left: '左', right: '右', bottom: '下', top: '上', corner: '圆角' };

/** 安装孔规格（ISO 273 精密级间隙孔、ISO 7089 平垫圈、ISO 7045 盘头螺钉），单位 mm。 */
// holeMin/holeMax：孔径可接受范围（should 级，M3 的 3.0 mm 为作者实物验证，3.2/3.4 为 ISO 273 精密级/中等级）；
// keepout：螺钉头或铜柱的禁布半径（WishBoard 默认值，待校准）。只有声明 washer: true 时才按垫圈外径算（作者经验 E14：M3 螺钉 + 铜柱，不带垫圈）。
export const SCREWS = {
  M2: { clearance: 2.2, washer: 5.0, head: 4.0, holeMin: 2.0, holeMax: 2.5, keepout: 2.0 },
  'M2.5': { clearance: 2.7, washer: 6.0, head: 5.0, holeMin: 2.5, holeMax: 3.0, keepout: 2.5 },
  M3: { clearance: 3.2, washer: 7.0, head: 5.6, holeMin: 3.0, holeMax: 3.5, keepout: 3.0 }
};

export function screwSpec(ctx) {
  const shortMm = G.mil2mm(Math.min(ctx.board.width, ctx.board.height));
  const declared = ctx.layout.mounting.screw;
  const name = declared && SCREWS[declared] ? declared : (shortMm >= 30 ? 'M3' : 'M2.5');
  const s = SCREWS[name];
  const washer = ctx.layout.mounting.washer === true;
  const odMm = washer ? s.washer : s.head;
  const keepoutMm = washer ? s.washer / 2 + 0.3 : s.keepout;
  const radius = G.mm2mil(keepoutMm);
  const source = ctx.layout.mounting.screwSource || null;
  return {
    name, declared: !!(declared && SCREWS[declared]), washer, odMm, od: G.mm2mil(odMm),
    clearanceMm: s.clearance, holeMinMm: s.holeMin, holeMaxMm: s.holeMax, keepoutMm, source,
    // 禁布半径 = 螺钉头或铜柱半径（有垫圈时 = 垫圈半径 + 0.3 mm）；孔心到板边至少一个禁布半径（螺钉头整个落在板内）
    radius, minEdge: radius,
    how: declared && SCREWS[declared] ? `meta.layout.mounting.screw${source ? `，${source}` : ''}` : `默认（板子短边 ${shortMm.toFixed(2)} mm ${shortMm >= 30 ? '≥' : '<'} 30 mm）`
  };
}

/** 安装孔：位号 H、MH 开头，或只有一个带钻孔焊盘的器件。 */
export function mountingHoles(ctx) {
  return ctx.partList.filter((p) => p.kind === 'mountingHole' || (p.pads.length === 1 && p.pads[0].hole > 0));
}

export function holeCenter(part) {
  if (part.pads.length) {
    const big = [...part.pads].sort((a, b) => (b.w * b.h) - (a.w * a.h))[0];
    return big.at;
  }
  return part.place ? [part.place[0], part.place[1]] : null;
}

/** 走线段铜边到点的距离。 */
export const segCopperDistToPoint = (s, p) => G.pointSegDist(p, s.a, s.b) - s.width / 2;
/** 走线段铜边到矩形的距离（相交时为负数或 0）。 */
export const segCopperDistToRect = (s, r) => G.segRectDist(s.a, s.b, r) - s.width / 2;

/** 电源网络（powers 中的 up）与电池网络（按网络名推断）。 */
export function powerLikeNets(ctx) {
  const nets = new Set(ctx.powerUp);
  const inferred = new Set();
  for (const p of ctx.partList) {
    for (const n of ctx.pinNets(p)) if (/BAT/i.test(n) && !ctx.isGround(n) && !nets.has(n)) inferred.add(n);
  }
  return { declared: [...nets], inferred: [...inferred] };
}

export function functionalBlocks(ctx) {
  // 考场自动生成的纯安装孔块不是功能块，不能遮住 place group 的确定分组。
  const ids = new Set(ctx.partList.filter(p => p.kind !== 'mountingHole').map(p => p.id));
  const blocks = ctx.blocks.filter(b => b.parts.some(id => ids.has(id)));
  return blocks.length ? blocks : (ctx.groups || [])
    .map(g => ({ title:g.main, main:g.main, parts:g.refs }));
}
