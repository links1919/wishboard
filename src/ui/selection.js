// 服务端的选区只引用当前复查快照。浏览器只传手势，不接收它声称的网络、锁定状态或坐标清单。
import * as G from '../geom/index.js';
import { copperLayers, layerName } from '../geom/layers.js';
import { buildContext } from '../lint/context.js';
import { resolveBlockTrackOwners } from '../route/edit.js';
import { cellsOfRect } from '../route/ref.js';
import { regionInventory } from '../route/preview.js';

const unique = values => [...new Set(values.filter(Boolean))];
const key = item => `${item.kind}:${item.id}`;
const visible = (item, { layer, ground }) => {
  if (!ground && item.ground) return false;
  return !layer || (item.layers ? item.layers.includes(layer) : !item.layer || item.layer === layer);
};

function describe(item) {
  const net = item.net || '未连接';
  if (item.kind === 'part') return `器件 ${item.id}`;
  if (item.kind === 'pad') return `焊盘 ${item.id}，${net}`;
  if (item.kind === 'via') return `过孔 ${item.id}，${net}，孔径 ${item.drill} mil`;
  return `${net}，${layerName(item.layer || 1)}，长 ${G.round(item.length_mil, 1)} mil（${(item.length_mil * 0.0254).toFixed(1)} mm）`;
}

export function makePicker(design, geometry) {
  const { board, isGround } = buildContext({ design, geometry });
  const inv = regionInventory(design, geometry, board.rect);
  const owners = resolveBlockTrackOwners(design);
  const whole = new Map(), segments = [];
  for (const { id, net, layer, width, points, segments: pieces } of inv.tracks) {
    const track = { kind: 'track', id, net, layer, width, locked: !!owners[Number(id.slice(1)) - 1] };
    whole.set(id, { ...track, points, from: points[0], to: points.at(-1), length_mil: G.polylineLength(points) });
    for (const piece of pieces) segments.push({ ...track, ...piece, track: id });
  }
  const objects = [
    ...inv.vias.map(v => ({ ...v, kind: 'via', ground: isGround(v.net) })),
    ...inv.pads.map(p => ({ ...p, kind: 'pad' })),
    ...inv.parts.map(p => ({ id: p.ref, kind: 'part', bbox: p.bbox }))
  ];
  const all = [...whole.values(), ...objects];
  function box(rect, filter) {
    const hits = regionInventory(design, geometry, rect);
    const ids = new Set([
      ...hits.tracks.map(t => `track:${t.id}`), ...hits.vias.map(v => `via:${v.id}`),
      ...hits.pads.map(p => `pad:${p.id}`), ...hits.parts.map(p => `part:${p.ref}`)
    ]);
    return all.filter(i => ids.has(key(i)) && visible(i, filter));
  }
  function point(at, radius, filter) {
    const hits = [];
    for (const i of [...objects, ...segments]) {
      if (!visible(i, filter)) continue;
      let d;
      if (i.track) d = G.pointSegDist(at, i.from, i.to) - (i.width || 10) / 2;
      else if (i.kind === 'via') d = G.dist(at, i.at) - (i.diameter || 24) / 2;
      else d = G.pointRectDist(at, G.rect(...(i.rect || i.bbox)));
      // 器件外框覆盖了焊盘与整段走线；实际铜优先，框内空白仍可点器件。
      if (d <= radius) hits.push({ i, d: i.bbox ? radius + 1 : Math.max(0, d) });
    }
    hits.sort((a, b) => a.d - b.d);
    // 焊盘命中时只在所属器件、该焊盘、取消之间轮换，不串到邻近的铜。
    const first = hits[0]?.i;
    if (first?.kind === 'pad') {
      const owner = objects.find(i => i.kind === 'part' && i.id === first.ref);
      if (owner) return [owner, first];
    }
    return hits.map(h => h.i);
  }
  // tN / vN 只在一个版本内稳定。跨版本按实际铜的位置、网络和层匹配。
  const identity = i => {
    if (i.kind === 'via') return JSON.stringify(['via', i.net, i.at]);
    if (i.kind !== 'track') return key(i);
    const points = i.points || [i.from, i.to];
    const path = [JSON.stringify(points), JSON.stringify([...points].reverse())].sort()[0];
    return JSON.stringify([!!i.track, i.net, i.layer, path]);
  };
  const index = new Map([...all, ...segments].map(i => [identity(i), i]));
  return function pick(action, previous = {}) {
    const { type, coords, radius, layer = 0, ground = true } = action;
    if (layer !== 0 && !copperLayers(design).includes(layer) || typeof ground !== 'boolean') throw Error('图层无效');
    const before = previous.items || [];
    let items = before, rect = previous.rect || null, cycle = null, scope = '', hit = false;
    if (type === 'restore') {
      items = before.flatMap(i => {
        const found = index.get(identity(i));
        if (!found) action.missing.push(i.id);
        return found ? [found] : [];
      });
    } else if (type === 'clear') {
      items = []; rect = null;
    } else if (type === 'only') {
      items = before.filter(i => i.kind === action.kind);
      rect = null;
    } else if (type === 'remove' || type === 'filter') {
      items = before.filter(i => visible(i, { layer, ground }) && (i.kind !== action.kind || action.id && i.id !== action.id));
      if (type === 'remove' && !items.length) rect = null;
    } else {
      if (!['point', 'box'].includes(type) || !Array.isArray(coords) || coords.length !== (type === 'point' ? 2 : 4)
        || !coords.every(Number.isFinite)) throw Error('选择位置无效');
      if (type === 'box') {
        const r = G.rect(...coords);
        if (G.rectsOverlap(r, board.rect)) {
          rect = [Math.max(0, r.x1), Math.max(0, r.y1), Math.min(board.width, r.x2), Math.min(board.height, r.y2)];
          items = [...before, ...box(G.rect(...rect), { layer, ground })];
        }
      } else {
        if (!Number.isFinite(radius) || radius <= 0) throw Error('点击范围无效');
        const hits = point(coords, radius, { layer, ground });
        hit = hits.length > 0;
        // 重叠时先轮换对象；再点击进入整根、整网。单一命中时就是三档。
        const choices = hits.map(i => ({ items: [i], scope: i.track ? '这一段' : '' }));
        const tracks = unique(hits.map(i => i.track)).map(id => whole.get(id));
        for (const t of tracks) choices.push({ items: [t], scope: '整根' });
        for (const net of unique(tracks.map(t => t.net))) {
          choices.push({ items: all.filter(i => i.net === net && visible(i, { layer, ground })), scope: '整个网络' });
        }
        if (choices.length) {
          const signature = JSON.stringify(hits.map(key));
          const last = previous.cycle;
          const same = signature === last?.signature;
          const at = same ? last.at + 1 : 0;
          const base = same ? last.base : before.filter(i => key(i) !== key(hits[0]));
          items = base;
          if (at < choices.length && (same || base.length === before.length)) {
            cycle = { signature, at, base };
            items = [...base, ...choices[at].items];
            scope = choices[at].scope;
          }
        }
      }
    }
    items = [...new Map(items.map(i => [key(i), i])).values()];
    const roots = new Set(items.filter(i => !i.track && i.kind === 'track').map(i => i.id));
    items = items.filter(i => !roots.has(i.track));
    const bounds = selectionBounds(items, rect);
    return { items, rect, bounds, region: bounds ? cellsOfRect(G.rect(...bounds), board) : null,
      nets: unique(items.map(i => i.net)), parts: unique(items.map(i => i.ref || (i.bbox && i.id))), cycle, scope, hit };
  };
}

function itemBounds(i) {
  if (i.bbox || i.rect) return i.bbox || i.rect;
  const r = G.rectOfPoints(i.points || (i.at ? [i.at] : [i.from, i.to]));
  const pad = (i.diameter || i.width || 0) / 2;
  return [r.x1 - pad, r.y1 - pad, r.x2 + pad, r.y2 + pad];
}
function selectionBounds(items, rect) {
  if (!items.length) return rect;
  const bounds = items.map(itemBounds);
  if (rect) bounds.push(rect);
  return bounds.reduce(([a,b,c,d], [x,y,z,w]) => [Math.min(a,x), Math.min(b,y), Math.max(c,z), Math.max(d,w)]);
}
export function displaySelection({ items, rect, bounds, region, scope, hit }) {
  return { rect, bounds, region, scope, hit, items: items.map(i => ({ id: i.id, kind: i.kind, bounds: itemBounds(i), locked: i.locked, description: describe(i) })) };
}

export function nearby(hotspots, { items, rect }) {
  if (!hotspots) return ['已知问题还在计算'];
  const ids = new Set(items.map(i => i.track || i.id));
  return hotspots.filter(h => rect && G.pointInRect(h.at, G.rect(...rect))
    || !rect && !items.length || h.elements.some(e => ids.has(e.id))).slice(0, 5)
    .map(h => `${h.at.join(',')} mil：${h.problems.map(p => p.title).join('、')}`);
}
