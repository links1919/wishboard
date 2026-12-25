// 拥挤图估算：把板子划成粗网格（默认 100 mil），统计每格经过的走线数与可容纳数之比。
import * as G from '../geom/index.js';
import { copperLayers, routingLayers } from '../geom/layers.js';

export const DEFAULT_CONGESTION_CELL = 100; // mil（WishBoard 默认值，待校准）

/**
 * 计算板子各粗网格的拥挤度。
 * 每格按经过的不同走线数（同一条走线在一格内分多段只计 1 次）除以该格各可走层加起来能容纳的走线数。
 * @param {object} ctx buildContext({ design, geometry })
 * @param {{ cellSize?: number }} [opts]
 */
export function congestionMap(ctx, opts = {}) {
  const cellSize = Number(opts.cellSize) > 0 ? Number(opts.cellSize) : DEFAULT_CONGESTION_CELL;
  const W = Number(ctx.board.width) || 0;
  const H = Number(ctx.board.height) || 0;
  const cols = Math.max(1, Math.ceil(W / cellSize));
  const rows = Math.max(1, Math.ceil(H / cellSize));
  const trackW = Number(ctx.pcbRules.trackWidth) || 10;
  const clr = Number(ctx.pcbRules.clearance) || 10;
  const pitch = Math.max(1, trackW + clr);
  // 铺成整层铜、不走信号的内层不算容量；手画在上面的线仍计数。
  const copper = copperLayers(ctx.board);
  const layers = routingLayers(ctx.design ?? ctx.board).length;
  const capacityPerLayer = Math.max(1, Math.floor(cellSize / pitch));
  const capacityTotal = capacityPerLayer * layers;

  // 每格记录经过的走线索引集合（按层分开）
  const grid = Array.from({ length: rows }, (_, row) => Array.from({ length: cols }, (_, col) => ({
    col,
    row,
    x1: G.round(col * cellSize, 2),
    y1: G.round(row * cellSize, 2),
    x2: G.round(Math.min(W, (col + 1) * cellSize), 2),
    y2: G.round(Math.min(H, (row + 1) * cellSize), 2),
    used: new Map(copper.map((L) => [L, new Set()]))
  })));

  for (const s of ctx.segments || []) {
    const half = (Number(s.width) || trackW) / 2;
    const minX = Math.min(s.a[0], s.b[0]) - half;
    const maxX = Math.max(s.a[0], s.b[0]) + half;
    const minY = Math.min(s.a[1], s.b[1]) - half;
    const maxY = Math.max(s.a[1], s.b[1]) + half;
    const c1 = Math.max(0, Math.floor(minX / cellSize));
    const c2 = Math.min(cols - 1, Math.floor(maxX / cellSize));
    const r1 = Math.max(0, Math.floor(minY / cellSize));
    const r2 = Math.min(rows - 1, Math.floor(maxY / cellSize));
    for (let r = r1; r <= r2; r += 1) {
      for (let c = c1; c <= c2; c += 1) {
        const cell = grid[r][c];
        const rect = { x1: cell.x1, y1: cell.y1, x2: cell.x2, y2: cell.y2 };
        if (G.segRectDist(s.a, s.b, rect) <= half + 1e-6) {
          (cell.used.get(s.layer) || cell.used.get(1)).add(s.ti);
        }
      }
    }
  }

  const cells = [];
  let maxRatio = 0;
  let maxLayerRatio = 0;
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const cell = grid[r][c];
      const countL1 = cell.used.get(1).size;
      const countL2 = cell.used.get(2).size;
      const counts = copper.map((L) => cell.used.get(L).size);
      const count = counts.reduce((a, n) => a + n, 0);
      const ratio = G.round(count / capacityTotal, 3);
      const ratioL1 = G.round(countL1 / capacityPerLayer, 3);
      const ratioL2 = G.round(countL2 / capacityPerLayer, 3);
      if (ratio > maxRatio) maxRatio = ratio;
      maxLayerRatio = Math.max(maxLayerRatio, ...counts.map((n) => G.round(n / capacityPerLayer, 3)));
      cells.push({
        col: c,
        row: r,
        rect: [cell.x1, cell.y1, cell.x2, cell.y2],
        count,
        countL1,
        countL2,
        ...(copper.length > 2 ? { countInner: count - countL1 - countL2 } : {}),
        capacity: capacityTotal,
        capacityPerLayer,
        ratio,
        ratioL1,
        ratioL2
      });
    }
  }

  const hotCells = cells
    .filter((c) => c.count > 0)
    .sort((a, b) => b.ratio - a.ratio || b.count - a.count || a.row - b.row || a.col - b.col)
    .slice(0, 10);

  return {
    cellSize,
    cols,
    rows,
    pitch_mil: G.round(pitch, 2),
    capacityPerLayer,
    capacityTotal,
    maxRatio,
    maxLayerRatio,
    cells,
    hotCells
  };
}
