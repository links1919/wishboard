import { buildObstacles, shapeDistance, shareLayer } from '../drc-lite/geometry.js';
import { declaredWidth } from '../metrics/widths.js';
import { pass, fail, na, needGeometry } from './common.js';

const pin = (p) => `${p.ref}.${p.num}`;

// 与 drc-lite 同口径建铜接触图。仅遍历删点前与该焊盘相连的岛，不把原有断网算作穿脚。
export function inspectPowerPins(ctx, obsData = null) {
  const list = [];
  const nets = new Set([...ctx.powerUp, ...ctx.layout.powerPaths.map((p) => p.net)]);
  const normal = Number(ctx.pcbRules.trackWidth);
  for (const p of ctx.pads) if (declaredWidth(ctx.design, p.net)?.width > normal) nets.add(p.net);
  let checked = 0;
  for (const net of nets) {
    if (ctx.isGround(net) || ctx.pourOf(net).length) continue;
    const width = declaredWidth(ctx.design, net)?.width ?? normal;
    if (!ctx.pads.some((p) => p.net === net && ctx.parts.get(p.ref)?.kind === 'ic' && Math.min(p.w, p.h) < width)) continue;
    obsData ??= buildObstacles(ctx.design, ctx.geometry);
    const copper = obsData.obstacles.filter((o) => o.net === net && o.kind !== 'keepout');
    const adj = new Map(copper.map((o) => [o, []]));
    for (let i = 0; i < copper.length; i++) {
      const a = copper[i];
      for (let j = 0; j < i; j++) {
        const b = copper[j];
        if (shareLayer(a, b) && shapeDistance(a.shape, b.shape) <= 0.01) {
          adj.get(a).push(b); adj.get(b).push(a);
        }
      }
    }
    for (const pad of copper) {
      if (pad.kind !== 'pad' || ctx.parts.get(pad.ref)?.kind !== 'ic' || Math.min(pad.w, pad.h) >= width) continue;
      checked++;
      const seen = new Set([pad]);
      const islands = [];
      for (const start of adj.get(pad)) {
        if (seen.has(start)) continue;
        const group = [], queue = [start];
        seen.add(start);
        for (const x of queue) {
          if (x.kind === 'pad') group.push(pin(x));
          for (const y of adj.get(x)) if (!seen.has(y)) { seen.add(y); queue.push(y); }
        }
        if (group.length) islands.push(group);
      }
      if (islands.length < 2) continue;
      const source = ctx.layout.powerPaths.find((p) => p.net === net && p.from)?.from;
      // 无显式源时，按大 IC 焊盘、最大岛依次推断；保留所有分组供人工复核。
      const supply = copper.find((p) => p.kind === 'pad' && ctx.parts.get(p.ref)?.kind === 'ic' && Math.min(p.w, p.h) >= width);
      islands.sort((a, b) => b.length - a.length);
      const upstream = islands.find((g) => g.includes(source)) || islands.find((g) => supply && g.includes(pin(supply))) || islands[0];
      list.push({ net, pad: pin(pad), at: pad.center, width, islands, inferred: !upstream.includes(source), downstream: islands.filter((g) => g !== upstream).flat() });
    }
  }
  return { count: list.length, checked, list };
}

export const describePin = (x) => `${x.net} 穿过 ${x.pad}，下游${x.inferred ? '（推断）' : ''}：${x.downstream.join('、')}`;

export function rte019(ctx) {
  if (!ctx.segments.length) return na(['pcb.tracks 为空']);
  const missing = needGeometry(ctx);
  if (missing) return missing;
  const result = inspectPowerPins(ctx);
  if (!result.checked) return na(['无未铺铜电源网络上的窄芯片焊盘']);
  return result.count ? fail(result.list.map(describePin), '干线在焊盘外分支，窄引脚仅作支路终点。') : pass([`检查 ${result.checked} 个窄芯片焊盘，均不承接下游供电`]);
}
