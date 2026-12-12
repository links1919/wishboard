import * as G from '../geom/index.js';
import { buildObstacles, shapeBBox } from '../drc-lite/geometry.js';
import { pointShapeDist } from '../route/grid.js';

// 格心采样。0=可铺，1=不可铺或已访问，2=落在地焊盘/过孔。留一圈哨兵防止行间串接。
export function planes(ctx) {
  const { obstacles, board: { W,H,r }, rules } = buildObstacles(ctx.design, ctx.geometry);
  const step = 10, cols = Math.ceil(W/step), rows = Math.ceil(H/step), stride = cols+2;
  const pos = i => (i-0.5)*step;
  return [1,2].map(layer => {
    const cells = new Uint8Array(stride*(rows+2)).fill(1);
    for (let y=1; y<=rows; y++) for (let x=1; x<=cols; x++) {
      if (G.pointEdgeDist(pos(x),pos(y),W,H,r) >= rules.edgeClearance) cells[y*stride+x] = 0;
    }
    for (const o of obstacles) {
      if (!o.layers.includes(layer)) continue;
      const ground = ctx.isGround(o.net), ko = o.kind === 'keepout';
      if (ground && o.kind === 'track') continue;
      if (ko && (o.keepGround || !o.prohibit.some(p => ['POUR','COPPER','PLANE','FILL'].includes(p)))) continue;
      const margin = ground || ko ? 0 : rules.clearance;
      const b = G.expandRect(shapeBBox(o.shape),margin);
      for (let y=Math.max(1,Math.ceil(b.y1/step+0.5)); y<=rows && pos(y)<=b.y2; y++) {
        for (let x=Math.max(1,Math.ceil(b.x1/step+0.5)); x<=cols && pos(x)<=b.x2; x++) {
          const i = y*stride+x;
          if (cells[i] !== 1 && pointShapeDist([pos(x),pos(y)],o.shape) <= margin) cells[i] = ground ? 2 : 1;
        }
      }
    }
    let count=0, max=0, total=0, dead=0, area=0;
    for (let i=0; i<cells.length; i++) {
      if (cells[i] === 1) continue;
      const queue = [i];
      let live = cells[i] === 2;
      cells[i] = 1;
      for (const k of queue) for (const j of [k-1,k+1,k-stride,k+stride]) {
        if (cells[j] === 1) continue;
        live ||= cells[j] === 2;
        cells[j] = 1; queue.push(j);
      }
      const n = queue.length;
      if (n < 4) continue;
      count++; total += n; max = Math.max(max,n);
      if (!live) { dead++; area += n*step*step; }
    }
    return { 岛数: count, 最大占比: total ? G.round(max/total,5) : null, 死铜数: dead, '死铜面积mil²': area };
  });
}
