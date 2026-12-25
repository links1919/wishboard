// 地平面碎裂离线估算（自 src/exam/planes.js 迁入 src/metrics/，供 route 报告、B 系列基准、exam place score 与 hotspots 共用）。
// 口径：每层独立，10 mil 格心采样，去掉板边内缩之外、禁铺区和按规则间距扩张的非地铜，四连通分岛，忽略不足 4 格（400 mil²）的碎块。
// 没有格心落在地焊盘或地过孔铜形上的岛算死铜。
import * as G from '../geom/index.js';
import { buildObstacles, shapeBBox } from '../drc-lite/geometry.js';
import { pointShapeDist } from '../route/grid.js';
import { layerName, planeNets } from '../geom/layers.js';

/** 确实声明了内层整层铺铜的网络 → 所在内层。板子只写了内层用途、没声明铺铜的不算，免得打了孔却接不到铜。 */
export function pouredPlanes(design, ctx) {
  const out = new Map();
  for (const [net, layers] of planeNets(design)) {
    const on = layers.filter((L) => ctx.layout.pours.some((p) => p.net === net && p.layers.includes(L)));
    if (on.length) out.set(net, on);
  }
  return out;
}

/** 四层板指标行的附加段：接内层的孔数、每个内层整层铜最大一块的占比。双层板返回空串。 */
export function innerPlaneText(m) {
  const rows = (m.planes || []).filter((p) => p.layer > 2);
  if (!rows.length) return '';
  return `、接内层的孔 ${m.vias.plane ?? 0}、${rows.map((p) => `${layerName(p.layer)} ${p.net} 最大 ${p.maxShare == null ? '—' : `${(p.maxShare * 100).toFixed(1)}%`}`).join('、')}`;
}

/** 主地平面所在的层：四层板优先取内层的整层地，双层板是底层。 */
export function groundLayer(design, ctx) {
  for (const [net, [layer]] of pouredPlanes(design, ctx)) if (ctx.isGround(net)) return layer;
  return 2;
}

/** 内层只在声明的铺铜轮廓内分岛，热点筛选也用同一边界。 */
export function planeRegion(ctx, layer, net) {
  if (!net) return null;
  const pours = ctx.pourOf(net).filter(p => p.layers.includes(layer));
  return (x, y) => pours.some(p => G.pointInRect([x, y], p.rect) &&
    (!p.polygon || pointShapeDist([x, y], { type: 'poly', points: p.polygon }) === 0));
}

/** 孔心须落在本网络实际铺铜内，并避开这一层的禁铺区。 */
export function planeContacts(ctx, planes = pouredPlanes(ctx.design, ctx), obstacles) {
  const out = new Map();
  if (!planes.size) return out;
  obstacles ??= buildObstacles(ctx.design, ctx.geometry).obstacles;
  for (const [net, layers] of planes) {
    const tests = layers.map(layer => {
      const inside = planeRegion(ctx, layer, net);
      const bans = obstacles.filter(o => o.kind === 'keepout' && o.layers.includes(layer) &&
        !(o.keepGround && ctx.isGround(net)) && o.prohibit.some(p => ['POUR', 'COPPER', 'PLANE', 'FILL', 'ALL'].includes(p)));
      return (x, y) => inside(x, y) && !bans.some(o => pointShapeDist([x, y], o.shape) <= 0);
    });
    out.set(net, (x, y) => tests.some(test => test(x, y)));
  }
  return out;
}

function evalLayer(layer, obstacles, { W, H, r }, rules, isGround, opts = {}) {
  const step = opts.step || 10;
  const cols = Math.ceil(W / step);
  const rows = Math.ceil(H / step);
  const stride = cols + 2;
  const pos = (i) => (i - 0.5) * step;
  const skipTracks = opts.excludeTrackIndices || null;
  const skipVias = opts.excludeViaIndices || null;

  const cells = new Uint8Array(stride * (rows + 2)).fill(1);
  for (let y = 1; y <= rows; y += 1) {
    for (let x = 1; x <= cols; x += 1) {
      if ((!opts.region || opts.region(pos(x), pos(y))) && G.pointEdgeDist(pos(x), pos(y), W, H, r) >= rules.edgeClearance) cells[y * stride + x] = 0;
    }
  }
  for (const o of obstacles) {
    if (!o.layers.includes(layer)) continue;
    if (skipTracks && o.kind === 'track' && skipTracks.has(o.track)) continue;
    if (skipVias && o.kind === 'via' && skipVias.has(o.via)) continue;
    const ground = isGround(o.net);
    const ko = o.kind === 'keepout';
    if (ground && o.kind === 'track') continue;
    if (ko && ((o.keepGround && opts.keepGround) || !o.prohibit.some((p) => ['POUR', 'COPPER', 'PLANE', 'FILL'].includes(p)))) continue;
    const margin = ground || ko ? 0 : rules.clearance;
    const b = G.expandRect(shapeBBox(o.shape), margin);
    for (let y = Math.max(1, Math.ceil(b.y1 / step + 0.5)); y <= rows && pos(y) <= b.y2; y += 1) {
      for (let x = Math.max(1, Math.ceil(b.x1 / step + 0.5)); x <= cols && pos(x) <= b.x2; x += 1) {
        const i = y * stride + x;
        if (cells[i] !== 1 && pointShapeDist([pos(x), pos(y)], o.shape) <= margin) cells[i] = ground ? 2 : 1;
      }
    }
  }
  let count = 0; let max = 0; let total = 0; let dead = 0; let deadCells = 0;
  for (let i = 0; i < cells.length; i += 1) {
    if (cells[i] === 1) continue;
    const queue = [i];
    let live = cells[i] === 2;
    cells[i] = 1;
    for (const k of queue) {
      for (const j of [k - 1, k + 1, k - stride, k + stride]) {
        if (cells[j] === 1) continue;
        live ||= cells[j] === 2;
        cells[j] = 1;
        queue.push(j);
      }
    }
    const n = queue.length;
    if (n < 4) continue;
    count += 1;
    total += n;
    max = Math.max(max, n);
    if (!live) { dead += 1; deadCells += n; }
  }
  const pourableArea = total * step * step;
  // 比例和面积共用整数格数，固定五位精度，避免动态舍入把有死铜的层报成 1。
  const share = cells => total ? Math.round(cells * 100000 / total) / 100000 : null;
  const liveCells = total - deadCells;
  return {
    layer,
    islands: count,
    maxShare: share(max),
    liveShare: share(liveCells),
    deadCount: dead,
    deadArea_mil2: deadCells * step * step,
    liveArea_mil2: liveCells * step * step,
    pourableArea_mil2: pourableArea,
    totalCells: total
  };
}

/**
 * 估算顶层、底层地平面的碎裂指标；四层板再加上内层整层铜（带 net，按它自己的网络算）。可传入已构建的 obsData（避免重复 buildObstacles），以及排除特定走线/过孔（用于热点分析）。
 * @param {object} ctx buildContext({ design, geometry })
 * @param {{ step?: number, obsData?: object, excludeTrackIndices?: Set<number>, excludeViaIndices?: Set<number>, layers?: number[] }} [opts]
 */
export function groundPlanes(ctx, opts = {}) {
  const obsData = opts.obsData || buildObstacles(ctx.design, ctx.geometry);
  const inner = new Map([...pouredPlanes(ctx.design, ctx)].flatMap(([net, on]) => on.map((L) => [L, net])));
  return (opts.layers || [1, 2, ...[...inner.keys()].sort((a, b) => a - b)]).map((layer) => {
    const net = inner.get(layer);
    const row = evalLayer(layer, obsData.obstacles, obsData.board, obsData.rules, net ? (n) => n === net : ctx.isGround, { ...opts, region: planeRegion(ctx, layer, net), keepGround: !net || ctx.isGround(net) });
    return net ? { ...row, net } : row;
  });
}

/** 这个网络的总电流从哪些焊盘进出（"位号.焊盘号"）：声明了 powerPaths 取它的两端；没有就取连接器，和同时接两路电源的芯片（稳压器）。 */
export function mainPads(ctx, net) {
  const paths = ctx.layout.powerPaths.filter((p) => p.net === net);
  if (paths.length) return new Set(paths.flatMap((p) => [p.from, ...[].concat(p.to)]));
  const pads = ctx.padsOfNet(net).filter(({ part }) => part.kind === 'connector'
    || (part.kind === 'ic' && ctx.pinNets(part).filter((n) => ctx.powerUp.has(n)).length > 1));
  return new Set(pads.map((p) => `${p.ref}.${p.num}`));
}

/** 兼容 04c exam 口径的中文键名输出。 */
export function planes(ctx, opts = {}) {
  return groundPlanes(ctx, opts).map((p) => ({
    岛数: p.islands,
    最大占比: p.maxShare,
    死铜数: p.deadCount,
    '死铜面积mil²': p.deadArea_mil2
  }));
}
