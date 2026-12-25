import { buildContext } from '../lint/context.js';
import { compareRouting } from '../metrics/compare.js';
import { renderRouteSvg } from '../route/preview.js';
import { segId, viaId } from '../route/ref.js';
import { trackFingerprint, viaFingerprint } from '../route/provenance.js';
import { loadVersionDesign, loadVersionGeometry, loadVersionMetrics, loadReviewState } from '../route/review.js';

// 线号会随拆线重排，按几何指纹匹配。两张图共享一个板坐标系。
function segments({ tracks = [], vias = [] }) {
  const items = vias.map((v,i) => ({ id: viaId(i), key: viaFingerprint(v), points: [v.at] }));
  tracks.forEach((t,i) => {
    for (let j = 1; j < t.points.length; j++) {
      const points = [t.points[j-1], t.points[j]].sort(([x,y],[u,v]) => x-u || y-v);
      const key = trackFingerprint({ ...t, points, width: 0 });
      items.push({ id: segId(i,j-1), key, width: t.width, points });
    }
  });
  return items;
}
function delta(a, b, moved) {
  const ids = [], points = [], boxes = [], widths = new Set();
  const old = new Map(b.items.map(item => [item.key,item]));
  for (const { id, key, width, points: ends } of a.items) {
    const prev = old.get(key);
    if (prev && prev.width === width) continue;
    if (prev) widths.add(`${prev.width} → ${width} mil`);
    ids.push(id);
    points.push(...ends);
  }
  if (moved.length) {
    const { parts } = buildContext(a);
    for (const ref of moved) {
      const box = parts.get(ref)?.bbox;
      if (box) boxes.push(box);
    }
  }
  return { ids, points, boxes, widths };
}
function summary(a, b, moved, before, after) {
  const numbers = compareRouting(a,b).tiers.flatMap(t => t.items).map(({ key, label, a, b, status }) => {
    const show = n => n == null ? '—' : key.endsWith('Share') ? +(n*100).toFixed(3)+'%' : n;
    return { label: label.replace('DRC 错误','布线错误').replace('未布通网络','没连好的网络'), a: show(a), b: show(b), status };
  });
  const changes = [];
  if (moved.length) changes.push(moved.join('、') + ' 位置或方向改变');
  const count = side => side.ids.filter(id => id.startsWith('t')).length;
  const n = Math.max(count(before),count(after));
  if (n) changes.push(`改动 ${n} 段线` + (after.widths.size ? '，线宽 ' + [...after.widths].join('、') : ''));
  if (a.vias.total === b.vias.total && after.ids.some(id => id.startsWith('v'))) changes.push('过孔位置或尺寸改变');
  for (const [label, x, y, unit] of [['过孔', a.vias.total,b.vias.total,' 个'], ['整板线长',a.length.total_mil,b.length.total_mil,' mil']]) {
    numbers.unshift({ label: label + (unit === ' mil' ? ' (mil)' : ''), a:x, b:y });
    if (x !== y) changes.push(label + (x > y ? '少了 ' : '多了 ') + +Math.abs(x-y).toFixed(2) + unit);
  }
  const worse = numbers.filter(n => n.status === 'worse').map(n => `${n.label} ${n.a} → ${n.b}`);
  if (worse.length) changes.push('变差：' + worse.join('、'));
  return { summary: changes.join('；') || '线和器件位置相同', numbers };
}
export function difference(dir, from, to, pictures = false) {
  const review = loadReviewState(dir);
  function load(id) {
    if (!Object.hasOwn(review.versions, id)) throw Error('版本不存在');
    const design = loadVersionDesign(dir, id);
    return { design, items: segments(design.pcb), geometry: loadVersionGeometry(dir, id) };
  }
  const a = load(from), b = load(to);
  const changed = (start, ref) => JSON.stringify(start.design.pcb.place[ref]) !== JSON.stringify(b.design.pcb.place[ref]) ||
    !!start.design.meta?.wishboard?.bottomParts?.[ref] !== !!b.design.meta?.wishboard?.bottomParts?.[ref];
  const moved = Object.keys(a.design.pcb.place).filter(ref => changed(a, ref));
  const before = delta(a,b,moved), after = delta(b,a,moved);
  const result = summary(loadVersionMetrics(dir, from), loadVersionMetrics(dir, to), moved, before, after);
  if (!pictures) return result;
  // 高亮整条链的变化，但定位到当前这一步。
  const parent = review.versions[to].from;
  const start = parent === from ? a : load(parent);
  const refs = moved.filter(ref => changed(start, ref));
  const sides = parent === from ? [before,after] : [delta(start,b,refs),delta(b,start,refs)];
  const points = sides.flatMap(s => s.boxes.length ? s.boxes.flatMap(r => [[r.x1,r.y1],[r.x2,r.y2]]) : s.points);
  const bounds = points.reduce((r,[x,y]) => r ? [Math.min(x,r[0]), Math.min(y,r[1]), Math.max(x,r[2]), Math.max(y,r[3])] : [x,y,x,y], null);
  const image = data => renderRouteSvg({ ...data, interactive: true, scale: 1, margin: 56 }).svg;
  return { ...result, bounds, moved, boxes: before.boxes, before: { ids: before.ids, svg: image(a) }, after: { ids: after.ids, svg: image(b) } };
}
