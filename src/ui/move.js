import * as G from '../geom/index.js';
import { shareLayer, obstacleDistance } from '../drc-lite/geometry.js';
import { closestPairOnSegments, closestPointOnSegment } from '../route/ref.js';
import { resolveBlockTrackOwners } from '../route/edit.js';
import { resolveProvenance, writeProvenance } from '../route/provenance.js';

const same = (a, b) => G.dist(a, b) < 0.001;
const touches = (a, b) => a.net === b.net && shareLayer(a, b) && obstacleDistance(a, b) <= 0.001;

// 在线段内部的 T 点也设节点。只把实际剪断的线拆段，其余线（包括共用干线）原样保留。
function detach(design, space, refs) {
  const nets = new Set(space.padObs.filter(p => refs.has(p.ref) && p.net).map(p => p.net));
  const copper = space.fixedObs.filter(o => nets.has(o.net));
  const anchors = copper.filter(o => o.kind === 'pad' || o.kind === 'via');
  const lines = copper.filter(o => o.kind === 'track');
  const nodes = new Map(), pieces = new Map(), viaNodes = new Map();
  function node(s, at) {
    const key = JSON.stringify([s.net, s.layers[0], ...at.map(x => Math.round(x * 1000))]);
    if (!nodes.has(key)) nodes.set(key, { edges: [], at });
    return nodes.get(key);
  }
  for (const s of lines) {
    const { a, b } = s.shape;
    const cuts = new Set([node(s, a), node(s, b)]);
    for (const o of anchors) {
      if (!touches(s, o)) continue;
      const at = closestPointOnSegment(o.center || o.shape.c, a, b);
      const n = node(s, at);
      cuts.add(n);
      if (o.kind === 'via') {
        if (!viaNodes.has(o)) viaNodes.set(o, new Set());
        viaNodes.get(o).add(n);
        n.via = true;
      } else if (refs.has(o.ref)) n.start = true;
      else n.pad = true;
    }
    for (const t of lines) {
      if (s === t || !touches(s, t)) continue;
      const [p, q] = closestPairOnSegments(a, b, t.shape.a, t.shape.b);
      const n = node(s, p);
      cuts.add(n);
      if (!same(p, q)) n.branch = true;
    }
    const sorted = [...cuts].sort((u, v) => G.dist(u.at, a) - G.dist(v.at, a));
    const edges = [];
    for (let i = 1; i < sorted.length; i++) {
      const u = sorted[i - 1], v = sorted[i];
      const edge = { u, v };
      edges.push(edge); u.edges.push(edge); v.edges.push(edge);
    }
    pieces.set(s.track + ':' + s.seg, edges);
  }
  const pending = [...nodes.values()].filter(n => n.start);
  while (pending.length) {
    const n = pending.pop();
    for (const edge of n.edges) {
      if (edge.cut) continue;
      edge.cut = true;
      const next = edge.u === n ? edge.v : edge.u;
      if (!next.pad && !next.via && !next.branch && next.edges.length === 2) pending.push(next);
    }
  }
  const sources = resolveProvenance(design), owners = resolveBlockTrackOwners(design);
  const tracks = [], ts = [], vs = [], remove = new Set();
  for (const [via, ends] of viaNodes) {
    if (space.isGround(via.net) && [...ends].every(n => n.edges.every(e => e.cut)) &&
        !anchors.some(o => o.kind === 'pad' && !refs.has(o.ref) && touches(via, o))) remove.add(via.via);
  }
  (design.pcb.tracks || []).forEach((t, i) => {
    const segments = t.points.slice(1).map((_, j) => pieces.get(i + ':' + j));
    if (!segments.some(es => es?.some(e => e.cut))) { tracks.push(t); ts.push(sources.tracks[i]); return; }
    if (owners[i]) throw Error('不能断开功能块内部的线');
    let points = [];
    function flush() {
      if (points.length > 1) { tracks.push({ ...t, points }); ts.push(sources.tracks[i]); }
      points = [];
    }
    segments.forEach((edges, j) => {
      if (!edges) return;
      if (!edges.some(e => e.cut)) {
        if (!points.length) points.push(t.points[j]);
        points.push(t.points[j + 1]);
        return;
      }
      for (const e of edges) {
        if (e.cut) { flush(); continue; }
        if (!points.length) points.push(e.u.at);
        points.push(e.v.at);
      }
    });
    flush();
  });
  if (!remove.size && tracks.every((t, i) => t === design.pcb.tracks[i]) && tracks.length === design.pcb.tracks?.length) return;
  design.pcb.tracks = tracks;
  design.pcb.vias = (design.pcb.vias || []).filter((_, i) => {
    if (remove.has(i)) return false;
    vs.push(sources.vias[i]); return true;
  });
  writeProvenance(design, ts, vs);
}

// 与 import/footprintGeometry 的局部坐标一致：先镜像局部 X，再按 place 旋转。
function flipPart(design, geometry, ref, angle) {
  const fp = geometry.footprints.find(f => f.ref === ref);
  if (!fp?.bbox || !fp.pads) throw Error(ref + ' 缺少封装几何，不能翻面');
  const b = fp.bbox;
  [b.x1, b.x2] = [-b.x2, -b.x1];
  for (const pad of fp.pads) {
    pad.at[0] = -pad.at[0];
    if (!pad.hole && pad.layer !== 12) pad.layer = pad.layer === 2 ? 1 : 2;
  }
  design.meta ??= {};
  const meta = design.meta.wishboard ??= {};
  const bottom = meta.bottomParts ??= {};
  if (bottom[ref]) {
    delete bottom[ref];
    if (!Object.keys(bottom).length) delete meta.bottomParts;
  } else bottom[ref] = { side:'bottom', angle:G.flipAngle(angle), pcbRef:ref };
}

// 只有含多个器件、或者带模板走线的功能块才受保护。
// 考场展开时每个器件各算一个功能块（refMap 的块名只对应一个位号），不应受保护。
export function protectedRefs(design) {
  const blocks = new Map();
  for (const [key, ref] of Object.entries(design.meta?.wishboard?.refMap || {})) {
    const id = key.slice(0, Math.max(0, key.indexOf('.')));
    if (!blocks.has(id)) blocks.set(id, new Set());
    blocks.get(id).add(ref);
  }
  const withTracks = new Set((design.meta?.wishboard?.blockTracks || []).map(t => t.block));
  const result = new Set();
  for (const [id, refs] of blocks) if (refs.size > 1 || withTracks.has(id)) for (const ref of refs) result.add(ref);
  return result;
}

export function moveParts(model, action, targets = null) {
  const { space, work } = model;
  if (work) throw Error('这块板的器件位置由流水线管理，想挪的话请告诉 AI');
  const refs = new Set(action.refs);
  const guarded = protectedRefs(model.design);
  if (!refs.size) throw Error('请先选中器件');
  const design = structuredClone(model.design);
  const geometry = action.type === 'flip' ? structuredClone(model.geometry) : model.geometry;
  for (const ref of refs) {
    const p = space.ctx.parts.get(ref), pos = design.pcb.place[ref];
    if (!p?.bbox || !Array.isArray(pos)) throw Error('找不到已放置的器件');
    if (p.kind === 'mountingHole') throw Error(ref + ' 是安装孔，不能移动');
    if (design.parts.find(part => part.id === ref)?.locked) throw Error(ref + ' 已锁定，不能移动');
    if (targets) {
      if (guarded.has(ref)) throw Error(ref + ' 属于功能块，不能移动');
      const { at, angle } = targets.get(ref);
      [pos[0], pos[1]] = at;
      if (angle != null) pos[2] = G.normAngle(angle);
    } else if (action.type === 'move') {
      if (!Array.isArray(action.delta) || action.delta.length !== 2 || !action.delta.every(x => Number.isFinite(x) && Math.abs(x) < 1e6)) throw Error('移动量无效');
      if (!action.delta.some(Boolean)) return { noop:true };
      for (let i = 0; i < 2; i++) pos[i] = +(pos[i] + action.delta[i]).toFixed(3);
    } else if (action.type === 'flip') flipPart(design, geometry, ref, pos[2] || 0);
    else pos[2] = G.normAngle((pos[2] || 0) + 90);
    const bottom = design.meta?.wishboard?.bottomParts?.[ref];
    if (bottom === true) design.meta.wishboard.bottomParts[ref] = { side:'bottom', angle:G.flipAngle(pos[2]), pcbRef:ref };
    else if (bottom) bottom.angle = G.flipAngle(pos[2]);
  }
  detach(design, space, refs);
  return { design, geometry };
}
