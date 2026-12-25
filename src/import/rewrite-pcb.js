// .epru 局部编辑：文档头、未改的行、换行符和非 PCB 文档都不重新序列化。
import { liveRecords, splitHead } from './epru.js';
import { flipAngle } from '../geom/index.js';

const norm = a => ((a % 360) + 360) % 360;
const round = n => Math.round(n * 1e6) / 1e6;
const opposite = new Map([[1, 2], [2, 1], [3, 4], [4, 3], [5, 6], [6, 5], [7, 8], [8, 7]]);

export function streamParts(bytes, r) {
  const text = bytes.toString('utf8');
  if (!Buffer.from(text).equals(bytes)) throw new Error('记录流不是有效 UTF-8');
  const doc = r.pcb.doc;
  const lines = text.split(/(?<=\n)/);
  const start = doc.lineIndex + 1;
  const end = (r.project.allDocs ?? r.project.docs)[doc.index + 1]?.lineIndex ?? lines.length;
  return { before: lines.slice(0, start).join(''), lines: lines.slice(start, end), after: lines.slice(end).join('') };
}

function rotate(x, y, degrees) {
  const a = degrees * Math.PI / 180;
  return [x * Math.cos(a) - y * Math.sin(a), x * Math.sin(a) + y * Math.cos(a)];
}

// ATTR 的锚点是板上绝对坐标。先撤销原旋转，翻面时镜像局部 x，再应用新旋转。
function moveAttr(b, { old, next, flip, from, to }) {
  const out = { ...b };
  if (flip && opposite.has(b.layerId)) out.layerId = opposite.get(b.layerId);
  if (Number.isFinite(b.x) && Number.isFinite(b.y)) {
    const [x, y] = rotate(b.x - old.x, b.y - old.y, -from);
    const [dx, dy] = rotate(flip ? -x : x, y, to);
    out.x = round(next.x + dx);
    out.y = round(next.y + dy);
  }
  if (Number.isFinite(b.angle)) out.angle = norm(to + (flip ? -1 : 1) * (b.angle - from));
  return out;
}

function placements(r, d, abs) {
  const moves = new Map();
  for (const [ref, comp] of r.refmap.schToPcb) {
    const p = d.pcb.place[ref];
    const bottom = !!d.meta?.wishboard?.bottomParts?.[ref];
    const flip = bottom !== (comp.side === 'bottom');
    const from = r.design.pcb.place[ref][2];
    const to = norm(p[2] ?? 0);
    if (!flip && from === to && r.design.pcb.place[ref].slice(0, 2).every((v, i) => v === p[i])) continue;
    const [x, y] = abs(p);
    moves.set(comp.id, { old: comp, next: { x, y, angle: bottom ? flipAngle(to) : to, layerId: bottom ? 2 : 1 }, flip, from, to });
  }
  return moves;
}

// 盖住全部铜层写成一个多层区域，否则每层一个。
export function regions(k, abs, copper) {
  const layers = k.layers === 'all' ? copper : k.layers;
  if (!layers?.length || layers.length !== new Set(layers).size || !Array.isArray(layers) || layers.some(l => !copper.includes(l)) ||
      !k.prohibit?.length || k.prohibit.some(t => !['POUR', 'TRACK', 'VIA', 'COMPONENT'].includes(t))) {
    throw new Error(`不支持的禁布区层或类型：${k.id}`);
  }
  const [x, y, u, v] = k.rect ?? [];
  const points = (k.polygon ?? [[x, y], [u, y], [u, v], [x, v]]).map(abs);
  if (points.length < 3) throw new Error(`禁布区顶点不足：${k.id}`);
  if (points[0].some((n, i) => n !== points.at(-1)[i])) points.push(points[0]);
  return (layers.length === copper.length ? [12] : layers).map(layerId => ({ layerId, width: 0.2,
    prohibitType: k.prohibit.map(t => t === 'POUR' ? 'COPPER' : t),
    path: [[...points[0], 'L', ...points.slice(1).flat()]], name: null, regionType: 'PROHIBIT' }));
}

const known = new Set(('CANVAS LAYER META ACTIVE_LAYER NET RULE_TEMPLATE PRIMITIVE SILK_OPTS PREFERENCE LAYER_PHYS RULE RULE_SELECTOR PANELIZE VIA LINE POLY POUR POURED REGION TEARDROP FILL ARC IMAGE STRING COMPONENT PAD_NET ATTR').split(' '));
function replaceRecord(type, b, preserveSilk, copper) {
  switch (type) {
    case 'LINE': return copper.includes(b.layerId ?? 1);
    case 'VIA': return !!b.netName || b.holeDiameter < 1 / 0.0254;
    case 'REGION': return (b.regionType ?? 'PROHIBIT') === 'PROHIBIT';
    case 'STRING': case 'IMAGE': return !preserveSilk && [3, 4].includes(b.layerId);
    case 'TEARDROP': case 'POURED': return true;
    default: return false;
  }
}

// 内层没改过的线保留原记录，只重写改过的。坐标按导入时的 0.001 mil 取整后比较。
function innerLines(d, name, abs) {
  const left = new Map();
  const key = (net, layer, width, a, b) => JSON.stringify([net, layer, Math.round(width * 1000), [a, b].map(p => p.map(v => Math.round(v * 1000))).sort((p, q) => p[0] - q[0] || p[1] - q[1])]);
  const take = k => { const n = left.get(k) ?? 0; if (n) left.set(k, n - 1); return n > 0; };
  for (const t of d.pcb.tracks ?? []) if (t.layer > 2) for (let i = 1; i < t.points.length; i++) {
    const k = key(name(t.net), t.layer, t.width, abs(t.points[i - 1]), abs(t.points[i]));
    left.set(k, (left.get(k) ?? 0) + 1);
  }
  const kept = new Map();
  return {
    keep(b) {
      if (!(b.layerId > 2)) return false;
      const k = key(b.netName ?? '', b.layerId, b.width, [b.startX, b.startY], [b.endX, b.endY]);
      if (!take(k)) return false;
      kept.set(k, (kept.get(k) ?? 0) + 1);
      return true;
    },
    written(net, layer, width, a, b) {
      const k = key(net, layer, width, a, b), n = kept.get(k) ?? 0;
      if (n) kept.set(k, n - 1);
      return n > 0;
    }
  };
}

export function rewritePcb(stream, r, d, nets, origin, preserveSilk) {
  const doc = r.pcb.doc, copper = r.pcb.copper;
  const eol = stream.before.endsWith('\r\n') ? '\r\n' : '\n';
  const abs = ([x, y]) => {
    if (![x, y].every(Number.isFinite)) throw new Error('无效坐标');
    return [round(x + origin[0]), round(y + origin[1])];
  };
  const moves = placements(r, d, abs);
  const removed = {}, added = {};
  const inner = innerLines(d, name, abs);
  const spot = (x, y, net) => [Math.round(x * 100), Math.round(y * 100), net].join(',');
  const unusedInner = new Map(liveRecords(doc, 'VIA').filter(v => v.body.unusedInnerLayers?.length)
    .map(({ body: b }) => [spot(b.centerX, b.centerY, b.netName), b.unusedInnerLayers]));
  const unknown = Object.entries(doc.stats.byType).filter(([type]) => !known.has(type));
  let ticket = 0, id = 0;
  const kept = [];
  for (const [i, line] of stream.lines.entries()) {
    if (!line.trim()) { kept.push(line); continue; }
    const [header] = splitHead(line);
    const h = JSON.parse(header);
    const rec = doc.records.get(`${h.type}\u0001${h.id === undefined ? '' : h.id}`);
    ticket = Math.max(ticket, Number(h.ticket) || 0);
    id = Math.max(id, Number(/^e(\d+)/.exec(h.id)?.[1]) || 0, Number(rec.body?.zIndex) || 0);
    const latest = rec.lineIndex === doc.lineIndex + 1 + i;
    const b = rec.body;
    // 彻底移除被替换对象的所有历史版本，否则旧版本会复活。原有墓碑不动。
    if (b && replaceRecord(h.type, b, preserveSilk, copper) && !(latest && h.type === 'LINE' && inner.keep(b))) {
      if (latest) removed[h.type] = (removed[h.type] ?? 0) + 1;
      continue;
    }
    let body;
    if (latest && b && h.type === 'COMPONENT' && moves.has(rec.id)) body = { ...b, ...moves.get(rec.id).next };
    if (latest && b && h.type === 'ATTR' && moves.has(b.parentId)) body = moveAttr(b, moves.get(b.parentId));
    kept.push(body ? `${header}||${JSON.stringify(body)}|${eol}` : line);
  }
  if (kept.length && !kept.at(-1).endsWith('\n')) kept.push(eol);
  function append(type, fields) {
    const head = { type, ticket: ++ticket, id: `e${++id}` };
    const body = { partitionId: '', groupId: 0, ...fields, locked: false, zIndex: id };
    kept.push(`${JSON.stringify(head)}||${JSON.stringify(body)}|${eol}`);
    added[type] = (added[type] ?? 0) + 1;
  }
  function name(net) {
    if (!net) return '';
    if (!nets.has(net)) throw new Error(`铜的网络没有匹配的引脚集合：${net}`);
    return nets.get(net);
  }
  for (const { net, layer, width, points } of d.pcb.tracks ?? []) {
    if (!copper.includes(layer) || !Number.isFinite(width) || width <= 0 || points.length < 2) throw new Error(`走线无效：${net}`);
    let [startX, startY] = abs(points[0]);
    for (const point of points.slice(1)) {
      const [endX, endY] = abs(point);
      if (!inner.written(name(net), layer, width, [startX, startY], [endX, endY])) append('LINE', { netName: name(net), layerId: layer, startX, startY, endX, endY, width });
      startX = endX; startY = endY;
    }
  }
  for (const v of d.pcb.vias ?? []) {
    if (!Number.isFinite(v.drill) || !Number.isFinite(v.diameter) || v.drill <= 0 || v.diameter < v.drill) {
      throw new Error(`过孔尺寸无效：${v.net}`);
    }
    const [centerX, centerY] = abs(v.at);
    append('VIA', { netName: name(v.net), ruleName: '', centerX, centerY, holeDiameter: v.drill,
      viaDiameter: v.diameter, viaType: 'NORMAL', topSolderExpansion: null, bottomSolderExpansion: null, unusedInnerLayers: unusedInner.get(spot(centerX, centerY, name(v.net))) ?? [] });
  }
  for (const k of d.meta?.layout?.keepouts ?? []) if (k.kind !== 'mounting') for (const b of regions(k, abs, copper)) append('REGION', b);
  return { text: stream.before + kept.join('') + stream.after,
    report: { removed, added, unknown, pours: liveRecords(doc, 'POUR').length,
      skippedTeardrops: d.meta?.layout?.teardrops?.length ?? 0, flipped: [...moves.values()].filter(m => m.flip).length } };
}
