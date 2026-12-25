import * as G from '../geom/index.js';
import { copperLayers, planeNets } from '../geom/layers.js';

export const ZONE_MARGIN = 20;
export const CRYSTAL_LIMIT = 400; // WL-SIG-002 晶振中心到时钟脚，mil
export const CRYSTAL_TRACE_TARGET = 300; // 同网走线目标，mil
export const LOAD_TOLERANCE = 10; // WL-SIG-002，两个 5 mil 格点
export const DECOUPLING_TARGET = 150; // WL-PWR-001，两层板，mil

/** 晶振、电感影响哪几层：从器件那一面往里数，数到内层整层地为止，地的另一侧有屏蔽；插件两面都露脚，两面都数。没有内层地就是全部铜层。 */
function exposedLayers(ctx, part) {
  const all = copperLayers(ctx.design);
  const planes = planeNets(ctx.design);
  const shield = all.findIndex((L) => ctx.layout.pours.some((p) => ctx.isGround(p.net) && p.layers.includes(L) && planes.get(p.net)?.includes(L)));
  if (shield < 0) return all;
  const faces = new Set(part.pads.flatMap((p) => p.layers));
  return all.filter((_, i) => (i < shield && faces.has(1)) || (i > shield && faces.has(2)));
}

export function sensitiveZones(ctx) {
  const shielded = new Set(ctx.layout.classes.shielded);
  return ctx.partList.filter(p => p.kind === 'crystal' || (p.kind === 'inductor' && !shielded.has(p.id)))
    .map(part => ({ part, layers: exposedLayers(ctx, part), rect: part.bbox && G.expandRect(part.bbox, ZONE_MARGIN),
      own: new Set(part.pads.map(p => p.net).filter(Boolean)) }));
}

export function foreignCopper(ctx, { rect, own, layers }) {
  const tracks = new Map();
  for (const s of ctx.segments) {
    if (!own.has(s.net) && layers.includes(s.layer) && G.copperSegHitsRect(s.a, s.b, s.width, rect)) tracks.set(s.track.index, s.track);
  }
  const vias = ctx.vias.filter(v => !own.has(v.net) && G.pointRectDist(v.at, rect) < v.diameter / 2);
  return { tracks: [...tracks.values()], vias };
}
