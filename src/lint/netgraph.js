// 同一网络的铜连接图：走线顶点、T 形分叉点、过孔和焊盘中心。用于计算“沿走线”的路径长度。
// 只看 design.json 中的 pcb.tracks 和 pcb.vias；铺铜和客户端布线不在其中。
import * as G from '../geom/index.js';

const TOL = 0.5; // mil：端点落在另一条线段上、或过孔与走线顶点重合的容差

export function netGraph(ctx, net) {
  const nodes = new Map();
  const adj = new Map();
  const key = (layer, p) => `${layer}:${p[0].toFixed(3)},${p[1].toFixed(3)}`;
  const addNode = (k, layer, p) => {
    if (!nodes.has(k)) { nodes.set(k, { k, layer, p }); adj.set(k, []); }
    return k;
  };
  const addEdge = (a, b, w, seg = null) => {
    adj.get(a).push({ to: b, w, seg });
    adj.get(b).push({ to: a, w, seg });
  };

  const segs = ctx.segments.filter((s) => s.net === net);
  const vias = ctx.vias.filter((v) => v.net === net);

  for (const s of segs) {
    const cuts = [s.a, s.b];
    for (const o of segs) {
      if (o === s || o.layer !== s.layer) continue;
      for (const q of [o.a, o.b]) if (G.pointOnSegmentInterior(q, s.a, s.b, TOL)) cuts.push(q);
    }
    for (const v of vias) if (G.pointOnSegmentInterior(v.at, s.a, s.b, TOL)) cuts.push(v.at);
    const len = G.dist(s.a, s.b);
    const t = (q) => ((q[0] - s.a[0]) * (s.b[0] - s.a[0]) + (q[1] - s.a[1]) * (s.b[1] - s.a[1])) / (len * len);
    const sorted = cuts.map((q) => [t(q), q]).sort((x, y) => x[0] - y[0]);
    for (let i = 1; i < sorted.length; i += 1) {
      const p = sorted[i - 1][1];
      const q = sorted[i][1];
      const d = G.dist(p, q);
      const k1 = addNode(key(s.layer, p), s.layer, p);
      const k2 = addNode(key(s.layer, q), s.layer, q);
      if (d > 1e-9) addEdge(k1, k2, d, s);
    }
  }

  // 端点在容差内重合但坐标不完全相同的顶点，用 0 长度边连起来
  const list = [...nodes.values()];
  for (let i = 0; i < list.length; i += 1) {
    for (let j = i + 1; j < list.length; j += 1) {
      if (list[i].layer === list[j].layer && G.dist(list[i].p, list[j].p) <= TOL) addEdge(list[i].k, list[j].k, 0);
    }
  }

  // 过孔连接两层
  for (const v of vias) {
    const k1 = addNode(key(1, v.at), 1, v.at);
    const k2 = addNode(key(2, v.at), 2, v.at);
    addEdge(k1, k2, 0);
    for (const n of [...nodes.values()]) {
      if (n.k !== k1 && n.k !== k2 && G.dist(n.p, v.at) <= TOL) addEdge(n.k, n.layer === 1 ? k1 : k2, 0);
    }
  }

  // 焊盘铜皮桥接：落在同一个同网络焊盘内的不同走线端点（焊盘到焊盘串珠、进焊盘偏心直进）通过焊盘铜连通
  if (Array.isArray(ctx.pads)) {
    const allNodes = [...nodes.values()];
    for (const pd of ctx.pads) {
      if (pd.net !== net) continue;
      const inPad = allNodes.filter((n) => pd.layers.includes(n.layer) && G.pointInRect(n.p, pd.rect, 0.01));
      for (let i = 0; i < inPad.length; i += 1) {
        for (let j = i + 1; j < inPad.length; j += 1) {
          addEdge(inPad[i].k, inPad[j].k, G.dist(inPad[i].p, inPad[j].p));
        }
      }
    }
  }

  /** 把焊盘加入图中：焊盘中心与落在焊盘内的走线顶点、过孔相连，边长为中心到顶点的距离。 */
  const padKey = (pad) => {
    const k = `pad:${pad.ref}.${pad.num}`;
    if (nodes.has(k)) return k;
    addNode(k, 0, pad.at);
    for (const n of [...nodes.values()]) {
      if (n.k.startsWith('pad:')) continue;
      if (!pad.layers.includes(n.layer)) continue;
      if (G.pointInRect(n.p, pad.rect, 0.01)) addEdge(k, n.k, G.dist(pad.at, n.p));
    }
    return k;
  };

  /** 从焊盘出发到一组目标焊盘中最近的一个，沿铜的最短路径。 */
  const shortest = (fromPad, toPads) => {
    const src = padKey(fromPad);
    const targets = new Map(toPads.map((p) => [padKey(p), p]));
    const distMap = new Map([[src, 0]]);
    const prev = new Map();
    const done = new Set();
    for (;;) {
      let best = null;
      for (const [k, d] of distMap) if (!done.has(k) && (best === null || d < distMap.get(best))) best = k;
      if (best === null) return null;
      done.add(best);
      if (targets.has(best) && best !== src) {
        const segsOnPath = [];
        let cur = best;
        while (prev.has(cur)) {
          const e = prev.get(cur);
          if (e.seg) segsOnPath.push(e.seg);
          cur = e.from;
        }
        return { length: distMap.get(best), target: targets.get(best), segments: segsOnPath.reverse() };
      }
      for (const e of adj.get(best)) {
        if (e.to.startsWith('pad:') && !targets.has(e.to)) continue; // 不穿过其他焊盘的中心
        const nd = distMap.get(best) + e.w;
        if (!distMap.has(e.to) || nd < distMap.get(e.to) - 1e-9) {
          distMap.set(e.to, nd);
          prev.set(e.to, { from: best, seg: e.seg });
        }
      }
    }
  };

  return { shortest, padKey, nodes, segments: segs, vias };
}

/** 位号.焊盘号 → 焊盘对象。 */
export function findPad(ctx, spec) {
  const m = /^([^.]+)\.(.+)$/.exec(String(spec || ''));
  if (!m) return null;
  const part = ctx.parts.get(m[1]);
  if (!part) return null;
  return part.pads.find((p) => p.num === m[2]) || null;
}
