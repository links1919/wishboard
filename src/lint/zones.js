import * as G from '../geom/index.js';

export const ZONE_MARGIN = 20;
export const CRYSTAL_LIMIT = 400; // WL-SIG-002 晶振中心到时钟脚，mil
export const CRYSTAL_TRACE_TARGET = 300; // 同网走线目标，mil
export const LOAD_TOLERANCE = 10; // WL-SIG-002，两个 5 mil 格点
export const DECOUPLING_TARGET = 150; // WL-PWR-001，两层板，mil

export function sensitiveZones(ctx) {
  const shielded = new Set(ctx.layout.classes.shielded);
  return ctx.partList.filter(p => p.kind === 'crystal' || (p.kind === 'inductor' && !shielded.has(p.id)))
    .map(part => ({ part, rect: part.bbox && G.expandRect(part.bbox, ZONE_MARGIN),
      own: new Set(part.pads.map(p => p.net).filter(Boolean)) }));
}

export function foreignCopper(ctx, { rect, own }) {
  const tracks = new Map();
  for (const s of ctx.segments) {
    if (!own.has(s.net) && G.copperSegHitsRect(s.a, s.b, s.width, rect)) tracks.set(s.track.index, s.track);
  }
  const vias = ctx.vias.filter(v => !own.has(v.net) && G.pointRectDist(v.at, rect) < v.diameter / 2);
  return { tracks: [...tracks.values()], vias };
}
