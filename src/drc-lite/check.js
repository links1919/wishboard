// wish drc-lite 的检查部分：不同网络之间的铜间距、铜到板边、禁布区、过孔尺寸，以及网络连通性。
// 几何在 ./geometry.js；这里只做两两比较和归类。
//
// 这是预检：几何是近似的，不替代官方 DRC（D001～D014）和客户端 DRC，最终以官方结果为准。
// 它不属于布局质量规则，不写进 rules.json。
import { copperLayers } from '../geom/layers.js';
import { groundGroups, pourRules } from '../route/ground.js';
import * as G from '../geom/index.js';
import { buildObstacles, holeClearance, shapeBBox, pointInPoly, shapeDistance, edgeDistance, shareLayer } from './geometry.js';

export const DISCLAIMER = '预检，几何是近似的（走线 = 线段 + 半线宽，焊盘 = 旋转矩形，过孔 = 圆），不替代官方 DRC（D001～D014）和客户端 DRC，最终以官方结果为准。';

export const CODES = {
  'DL-01': '走线与走线间距不足',
  'DL-02': '走线与焊盘间距不足',
  'DL-03': '焊盘与焊盘间距不足',
  'DL-04': '过孔与其他铜间距不足',
  'DL-05': '铜到板边距离不足',
  'DL-06': '铜进入禁布区',
  'DL-07': '过孔孔径或环宽不足',
  'DL-08': '同网络过孔的孔间距不足',
  'DL-09': '走线宽度不足',
  'DL-10': '走线不在本板铜层上'
};

const f1 = (v) => (Math.round(v * 10) / 10).toFixed(1);
const where = (o) => {
  if (o.kind === 'pad') return [o.center[0], o.center[1]];
  if (o.kind === 'via') return o.shape.c;
  if (o.kind === 'track') return [(o.shape.a[0] + o.shape.b[0]) / 2, (o.shape.a[1] + o.shape.b[1]) / 2];
  const b = shapeBBox(o.shape);
  return [(b.x1 + b.x2) / 2, (b.y1 + b.y2) / 2];
};
const label = (o) => `${o.id}${o.net ? `（${o.net}）` : o.kind === 'pad' ? '（不接）' : ''}`;

function pairCode(a, b) {
  const k = [a.kind, b.kind].map((x) => (x === 'fill' ? 'track' : x)).sort().join('-');
  if (a.kind === 'via' || b.kind === 'via') return 'DL-04';
  if (k === 'track-track') return 'DL-01';
  if (k === 'pad-track') return 'DL-02';
  return 'DL-03';
}

// 布线 DRC 和摆放检查共用筛选、几何距离和浮点容差；调用方决定如何展示错误。
// trackClearance：嘉立创允许走线之间比走线到焊盘、过孔更近，四层板导入时单独带来；没有就都按 clearance。
export function checkCopperPairs(copper, clearance, report, trackClearance = clearance) {
  const boxes = copper.map((o) => shapeBBox(o.shape));
  const clr = Number(clearance);
  let pairs = 0;
  let samePartSkipped = 0;
  for (let i = 0; i < copper.length; i += 1) {
    const a = copper[i];
    const ba = boxes[i];
    for (let j = i + 1; j < copper.length; j += 1) {
      const b = copper[j];
      if (a.net && a.net === b.net) continue;
      if (!shareLayer(a, b)) continue;
      const bb = boxes[j];
      const lim = a.kind === 'track' || b.kind === 'track' ? Math.max(clr, a.cut || 0, b.cut || 0) : clr;
      if (bb.x1 > ba.x2 + lim || bb.x2 < ba.x1 - lim || bb.y1 > ba.y2 + lim || bb.y2 < ba.y1 - lim) continue;
      if (a.kind === 'pad' && b.kind === 'pad' && a.ref === b.ref) { samePartSkipped += 1; continue; }
      pairs += 1;
      const d = shapeDistance(a.shape, b.shape);
      const need = a.kind === 'track' && b.kind === 'track' ? trackClearance : lim;
      if (d < need - 1e-6) report(a, b, d, need);
    }
  }
  return { pairs, samePartSkipped };
}

/**
 * @param {object} design
 * @param {object|null} geometry
 * @param {{isGround?: (net) => boolean}} [opt]
 * @returns {{errors: object[], warnings: object[], notes: string[], counts: object, rules: object, disclaimer: string}}
 */
export function runDrcLite(design, geometry, opt = {}) {
  const { obstacles, board, rules, notes } = buildObstacles(design, geometry);
  const isGround = opt.isGround || ((n) => /^(A|D|P)?GND\d*$/i.test(String(n || '')));
  const errors = [];
  const warnings = [];
  const copper = obstacles.filter((o) => o.kind !== 'keepout');
  const keepouts = obstacles.filter((o) => o.kind === 'keepout');
  const { pairs, samePartSkipped } = checkCopperPairs(copper, rules.clearance, (a, b, d, clr) => {
    const code = pairCode(a, b);
    const [x, y] = where(a);
    errors.push({ code, title: CODES[code], a: label(a), b: label(b), distance: Math.round(d * 100) / 100, threshold: clr, at: [Math.round(x * 10) / 10, Math.round(y * 10) / 10],
      text: `${label(a)} 与 ${label(b)} 间距 ${d <= 0 ? '0（重叠）' : `${f1(d)} mil`} < ${clr} mil` });
  }, rules.trackClearance);
  // 铜到板边
  if (board.W > 0 && board.H > 0) {
    for (const o of copper) {
      if (o.cut) continue; // 器件自带的孔不是铜
      const d = edgeDistance(o.shape, board.W, board.H, board.r || 0);
      if (d < Number(rules.edgeClearance) - 1e-6) {
        errors.push({ code: 'DL-05', title: CODES['DL-05'], a: label(o), b: '板框', distance: Math.round(d * 100) / 100, threshold: rules.edgeClearance, at: where(o).map((v) => Math.round(v * 10) / 10),
          text: `${label(o)} 的铜边离板边 ${f1(d)} mil < ${rules.edgeClearance} mil` });
      }
    }
  } else notes.push('design.json 没有板框尺寸，没有检查铜到板边');
  // 禁布区
  for (const k of keepouts) {
    if (!k.prohibit.some((p) => ['COPPER', 'TRACK', 'VIA', 'FILL', 'PLANE'].includes(p))) continue;
    for (const o of copper) {
      if (!shareLayer(k, o)) continue;
      if (k.keepGround && isGround(o.net)) continue;
      if (k.ref && o.ref === k.ref) continue;
      if (o.kind === 'pad' && o.hole && k.shape.type === 'circle' && G.dist(o.center, k.shape.c) < 1) continue; // 安装孔自己的焊盘
      const d = shapeDistance(o.shape, k.shape);
      if (d < -1e-6) {
        errors.push({ code: 'DL-06', title: CODES['DL-06'], a: label(o), b: `${k.id}${k.reason ? `（${k.reason}）` : ''}`, distance: Math.round(d * 100) / 100, threshold: 0, at: where(o).map((v) => Math.round(v * 10) / 10),
          text: `${label(o)} 进入 ${k.id}${k.reason ? `（${k.reason}）` : ''}` });
      }
    }
  }
  // 同网络的孔打得太近（铜间距不查同网络，钻孔仍会破孔）
  const vias = copper.filter((o) => o.kind === 'via');
  const holeGap = holeClearance(rules);
  vias.forEach((a, i) => {
    for (const b of vias.slice(i + 1)) {
      if (!a.net || a.net !== b.net) continue;
      const d = G.dist(a.shape.c, b.shape.c) - (a.drill + b.drill) / 2;
      if (d < holeGap - 0.01) errors.push({ code: 'DL-08', title: CODES['DL-08'], a: label(a), b: label(b), distance: Math.round(d * 100) / 100, threshold: holeGap, at: a.shape.c,
        text: `${label(a)} 与 ${label(b)} 孔边相距 ${d <= 0 ? '0（重叠）' : `${f1(d)} mil`} < ${holeGap} mil` });
    }
  });
  const layers = copperLayers(design);
  let lastTrack;
  if (layers.length > 2) for (const o of copper) {
    if (o.kind !== 'track' || o.track === lastTrack) continue;
    lastTrack = o.track;
    const layer = o.layers[0];
    if (!layers.includes(layer)) errors.push({ code: 'DL-10', title: CODES['DL-10'], a: label(o), b: '', at: where(o),
      text: `${label(o)} 的层号 ${layer} 不在本板铜层中` });
    if (o.width < rules.minTrack - 1e-6) errors.push({ code: 'DL-09', title: CODES['DL-09'], a: label(o), b: '', at: where(o),
      text: `${label(o)} 线宽 ${o.width} mil 低于下限 ${rules.minTrack} mil` });
  }
  // 过孔尺寸
  for (const v of vias) {
    const ring = (v.diameter - v.drill) / 2;
    if (v.drill < Number(rules.minDrill) - 1e-6 || ring < Number(rules.minRing) - 1e-6) {
      errors.push({ code: 'DL-07', title: CODES['DL-07'], a: label(v), b: '', distance: null, threshold: null, at: v.shape.c,
        text: `${label(v)}：孔径 ${v.drill} mil（下限 ${rules.minDrill}），环宽 ${f1(ring)} mil（下限 ${rules.minRing}）` });
    }
  }
  if (samePartSkipped) notes.push(`同一器件内部不同网络焊盘之间的间距不检查（封装自带，官方 DRC 同样不报），跳过 ${samePartSkipped} 对`);
  const counts = { pads: copper.filter((o) => o.kind === 'pad').length, tracks: copper.filter((o) => o.kind === 'track').length, vias: copper.filter((o) => o.kind === 'via').length, keepouts: keepouts.length, pairsChecked: pairs };
  const byCode = {};
  for (const e of errors) byCode[e.code] = (byCode[e.code] || 0) + 1;
  return { errors, warnings, notes, counts, byCode, rules: { clearance: rules.clearance, edgeClearance: rules.edgeClearance, minDrill: rules.minDrill, minRing: rules.minRing }, disclaimer: DISCLAIMER };
}

// ---------------------------------------------------------------- 连通性

/**
 * 网络连通性：同网络、同层、铜相接触的焊盘、走线、过孔连成一组（过孔和通孔焊盘连通全部铜层）。
 * 双层沿用铺铜范围近似。四层按层计算避让和铜岛，热焊盘和窄缝仍以客户端结果为准。
 * @returns {{nets: Array<{net, pads, groups, connected, islands: string[][]}>, unconnected: string[], notes: string[]}}
 */
export function connectivity(design, geometry, rules = pourRules()) {
  const data = buildObstacles(design, geometry);
  const { obstacles, notes } = data;
  const four = copperLayers(design).length > 2;
  const copper = obstacles.filter((o) => o.kind !== 'keepout' && o.net);
  const parent = copper.map((_, i) => i);
  const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const union = (i, j) => { const a = find(i); const b = find(j); if (a !== b) parent[a] = b; };
  const byNet = new Map();
  copper.forEach((o, i) => { if (!byNet.has(o.net)) byNet.set(o.net, []); byNet.get(o.net).push(i); });
  const pours = ((design.meta && design.meta.layout && design.meta.layout.pours) || []).filter((p) => p && p.net && Array.isArray(p.outline));
  for (const [net, idx] of byNet) {
    const own = pours.filter((q) => q.net === net);
    // 四层板按每层实际铜岛合并，跨层必须经过通孔。idx 与 groundGroups 的同网铜顺序一致。
    if (four && own.length) {
      if (idx.filter((i) => copper[i].kind === 'pad').length >= 2) {
        for (const { items } of groundGroups(design, geometry, own, rules, data).groups) {
          for (const o of items) union(idx[items[0].index], idx[o.index]);
        }
      }
      continue;
    }
    for (let x = 0; x < idx.length; x += 1) {
      for (let y = x + 1; y < idx.length; y += 1) {
        const a = copper[idx[x]]; const b = copper[idx[y]];
        if (!shareLayer(a, b)) continue;
        if (shapeDistance(a.shape, b.shape) <= 0.01) union(idx[x], idx[y]);
      }
    }
    for (const p of own) {
      const r = G.rect(...p.outline.map(Number));
      const layers = Array.isArray(p.layers) ? p.layers.map(Number) : [Number(p.layer) || 1];
      const inside = idx.filter((i) => copper[i].layers.some((l) => layers.includes(l)) && G.rectInRect(shapeBBox(copper[i].shape), r, 0.01) &&
        (!p.polygon || pointInPoly(where(copper[i]), p.polygon)));
      for (let k = 1; k < inside.length; k += 1) union(inside[0], inside[k]);
    }
  }
  const nets = [];
  for (const [net, idx] of [...byNet.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const pads = idx.filter((i) => copper[i].kind === 'pad');
    if (pads.length < 2) continue;
    const groups = new Map();
    for (const i of pads) {
      const r = find(i);
      if (!groups.has(r)) groups.set(r, []);
      groups.get(r).push(`${copper[i].ref}.${copper[i].num}`);
    }
    const islands = [...groups.values()].map((g) => g.sort()).sort((a, b) => b.length - a.length || a[0].localeCompare(b[0]));
    nets.push({ net, pads: pads.length, groups: islands.length, connected: islands.length === 1, islands, viaPour: pours.some((p) => p.net === net) });
  }
  if (pours.length) notes.push(`按声明的铺铜计入连通：${pours.map((p) => `${p.net}（层 ${(p.layers || [p.layer]).join('、')}）`).join('、')}；铺铜由第 8 步 build 在客户端生成，实际连通以客户端铺铜后的飞线为准`);
  return { nets, unconnected: nets.filter((n) => !n.connected).map((n) => n.net), notes };
}
