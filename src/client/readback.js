// 构建后回读（任务 04 第 6 节，任务 05 的增量修订也要用）：src/client/scripts/readback.js 从客户端读回的原始数据 →
//   - design.json 的 pcb.tracks（同网络、同层、同线宽、首尾相接的线段串成折线）和 pcb.vias；
//   - 通孔焊盘的钻孔数据（官方 --geometry 对库器件不输出钻孔，工程文件里有）。
// 不需要客户端：输入是录制好的回读结果（test/fixtures/client/）。
import { refOwners } from './geomcmp.js';
import { copperLayers } from '../geom/layers.js';

const key = (p) => `${Math.round(p[0] * 10)},${Math.round(p[1] * 10)}`;
const r3 = (v) => Math.round(v * 1000) / 1000;

/**
 * 线段 → 折线：同网络、同层、同线宽的线段，按端点相接串起来；端点度数不是 2 的地方断开（T 形接头、焊盘处）。
 * @param {Array<{net, layer, width, from:[x,y], to:[x,y]}>} lines
 * @returns {Array<{net, layer, width, points: number[][]}>}
 */
export function chainSegments(lines) {
  const groups = new Map();
  for (const l of lines) {
    if (!l || !l.from || !l.to) continue;
    if (key(l.from) === key(l.to)) continue;
    const g = `${l.net || ''}|${l.layer}|${r3(Number(l.width) || 0)}`;
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(l);
  }
  const out = [];
  for (const [g, segs] of [...groups.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const [net, layer, width] = g.split('|');
    const adj = new Map();
    segs.forEach((s, i) => {
      for (const p of [s.from, s.to]) {
        const k = key(p);
        if (!adj.has(k)) adj.set(k, []);
        adj.get(k).push(i);
      }
    });
    const used = new Set();
    const walk = (startIdx, startPt) => {
      const pts = [startPt.slice()];
      let idx = startIdx;
      let at = startPt;
      while (idx !== undefined && !used.has(idx)) {
        used.add(idx);
        const s = segs[idx];
        const next = key(s.from) === key(at) ? s.to : s.from;
        pts.push(next.slice());
        at = next;
        const around = adj.get(key(at)) || [];
        idx = around.length === 2 ? around.find((j) => !used.has(j)) : undefined;
      }
      return pts;
    };
    // 先从端点（度数 ≠ 2）开始走，剩下的是闭环
    segs.forEach((s, i) => {
      if (used.has(i)) return;
      for (const p of [s.from, s.to]) {
        if (used.has(i)) break;
        if ((adj.get(key(p)) || []).length !== 2) out.push({ net: net || null, layer: Number(layer), width: Number(width), points: walk(i, p) });
      }
    });
    segs.forEach((s, i) => { if (!used.has(i)) out.push({ net: net || null, layer: Number(layer), width: Number(width), points: walk(i, s.from) }); });
  }
  return out;
}

/**
 * 回读结果 → design.json 的铜。
 * @param {object} rb src/client/scripts/readback.js 的返回值
 * @returns {{tracks: Array, vias: Array, arcs: number, segments: number, nets: string[]}}
 */
export function toDesignCopper(rb) {
  const copper = copperLayers({ layers: rb.copperLayers });
  const lines = (rb.lines || []).filter((l) => copper.includes(l.layer));
  const arcs = (rb.arcs || []).filter((a) => copper.includes(a.layer));
  // 圆弧按弦近似成直线段（只用于 lint、drc-lite 的回读检查；数量单独报告）
  const segs = [...lines, ...arcs.map((a) => ({ ...a, arc: true }))];
  const tracks = chainSegments(segs).map((t) => ({ net: t.net, layer: t.layer, width: t.width, points: t.points }));
  const vias = (rb.vias || []).map((v) => ({ net: v.net, at: v.at, diameter: v.diameter, drill: v.drill }));
  return { tracks, vias, arcs: arcs.length, segments: lines.length, nets: [...new Set(segs.map((s) => s.net).filter(Boolean))].sort() };
}

/** 通孔焊盘（有钻孔的焊盘）：[{ ref, num, net, shape, hole: { type, width, length }, plated }]。 */
export function holesFromReadback(rb) {
  const out = [];
  for (const c of rb.components || []) {
    for (const p of c.pads || []) {
      const h = p.hole;
      if (!Array.isArray(h) || !(Number(h[1]) > 0)) continue;
      out.push({
        ref: c.ref, num: String(p.num), net: p.net || null, layer: p.layer,
        shape: Array.isArray(p.pad) ? p.pad[0] : null, size: Array.isArray(p.pad) ? [p.pad[1], p.pad[2]] : null,
        hole: { type: h[0], width: r3(Number(h[1])), length: h[2] !== undefined ? r3(Number(h[2])) : r3(Number(h[1])) },
        plated: p.plated !== false
      });
    }
  }
  return out.sort((a, b) => (a.ref === b.ref ? a.num.localeCompare(b.num, 'en', { numeric: true }) : a.ref.localeCompare(b.ref, 'en', { numeric: true })));
}

/**
 * 通孔焊盘与几何缓存对照：缓存里没有钻孔数据的列出来，并指出是哪个功能块的缓存。
 * @returns {{ holes, missing: Array<{ref, num, hole, block, inst, local}>, declared: string[], summary }}
 */
export function holesVsGeometry(holes, geometry, design) {
  const owners = refOwners(design);
  const fps = new Map(((geometry && geometry.footprints) || []).map((f) => [String(f.ref), f]));
  const declared = ((design && design.meta && design.meta.layout && design.meta.layout.throughHole) || []).map(String);
  const missing = [];
  for (const h of holes) {
    const fp = fps.get(h.ref);
    const pad = fp && (fp.pads || []).find((p) => String(p.num) === h.num);
    const known = pad && (pad.hole !== undefined || Number(pad.layer) === 12);
    if (!known) missing.push({ ...h, declared: declared.includes(h.ref) || declared.includes(`${h.ref}.${h.num}`), ...(owners[h.ref] || {}) });
  }
  const refs = [...new Set(missing.map((m) => m.ref))];
  return {
    holes, missing, declared,
    summary: missing.length
      ? `工程里有 ${holes.length} 个通孔焊盘，其中 ${missing.length} 个在几何缓存里没有钻孔数据（${refs.join('、')}）`
      : `工程里有 ${holes.length} 个通孔焊盘，几何缓存都有钻孔数据`
  };
}
