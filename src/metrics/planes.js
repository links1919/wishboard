// 地平面碎裂离线估算（自 src/exam/planes.js 迁入 src/metrics/，供 route 报告、B 系列基准、exam place score 与 hotspots 共用）。
// 口径：每层独立，10 mil 格心采样，去掉板边内缩之外、禁铺区和按规则间距扩张的非地铜，四连通分岛，忽略不足 4 格（400 mil²）的碎块。
// 没有格心落在地焊盘或地过孔铜形上的岛算死铜。
import * as G from '../geom/index.js';
import { buildObstacles, shapeBBox } from '../drc-lite/geometry.js';
import { pointShapeDist } from '../route/grid.js';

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
      if (G.pointEdgeDist(pos(x), pos(y), W, H, r) >= rules.edgeClearance) cells[y * stride + x] = 0;
    }
  }
  for (const o of obstacles) {
    if (!o.layers.includes(layer)) continue;
    if (skipTracks && o.kind === 'track' && skipTracks.has(o.track)) continue;
    if (skipVias && o.kind === 'via' && skipVias.has(o.via)) continue;
    const ground = isGround(o.net);
    const ko = o.kind === 'keepout';
    if (ground && o.kind === 'track') continue;
    if (ko && (o.keepGround || !o.prohibit.some((p) => ['POUR', 'COPPER', 'PLANE', 'FILL'].includes(p)))) continue;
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
 * 估算两层地平面碎裂指标。可传入已构建的 obsData（避免重复 buildObstacles），以及排除特定走线/过孔（用于热点分析）。
 * @param {object} ctx buildContext({ design, geometry })
 * @param {{ step?: number, obsData?: object, excludeTrackIndices?: Set<number>, excludeViaIndices?: Set<number>, layers?: number[] }} [opts]
 */
export function groundPlanes(ctx, opts = {}) {
  const obsData = opts.obsData || buildObstacles(ctx.design, ctx.geometry);
  const layers = opts.layers || [1, 2];
  return layers.map((layer) => evalLayer(layer, obsData.obstacles, obsData.board, obsData.rules, ctx.isGround, opts));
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
