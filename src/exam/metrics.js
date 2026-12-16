import * as G from '../geom/index.js';
import { buildContext } from '../lint/context.js';
import { loadRules, DEFAULT_RULES } from '../lint/load.js';
import { runLint } from '../lint/index.js';
import { measureRouting } from '../metrics/routing.js';
import { mirror, facing } from './placement.js';

const r = n => G.round(n, 2);
// Prim；等权时保留位号、焊盘号顺序中先到的边。
export function wires(ctx) {
  return wireDetails(ctx).stats;
}

// 先建同一棵树，再按视图筛边；不改变评分的取边、顺序或交叉判定。
export function wireDetails(ctx, { include, onCross, ground: groundLines } = {}) {
  const groups = new Map(), lines = [];
  let signal = 0, ground = 0, crossings = 0;
  for (const p of ctx.pads) if (p.net) {
    if (!groups.has(p.net)) groups.set(p.net, []);
    groups.get(p.net).push(p);
  }
  for (const [net, pads] of groups) {
    pads.sort((a,b) => `${a.ref}.${a.num}`.localeCompare(`${b.ref}.${b.num}`, 'en', { numeric: true }));
    const todo = new Map(pads.map(p => [p, { d: Infinity }]));
    let a = pads[0]; todo.delete(a);
    while (todo.size) {
      let best;
      for (const [b, edge] of todo) {
        const d = G.manhattan(a.at,b.at);
        if (d < edge.d) Object.assign(edge, { a, b, d });
        if (!best || edge.d < best.d) best = edge;
      }
      if (!include || include(best)) {
        if (ctx.isGround(net)) { ground += best.d; groundLines?.push(best); }
        else { signal += best.d; lines.push(best); }
      }
      a = best.b; todo.delete(a);
    }
  }
  lines.forEach(({ a,b },i) => {
    for (let j=0; j<i; j++) {
      const t = lines[j];
      if (G.segmentsCrossProper(a.at,b.at,t.a.at,t.b.at)) {
        crossings++;
        onCross?.(a.at, b.at, t.a.at, t.b.at);
      }
    }
  });
  const stats = { 非地飞线: r(signal), 地飞线: r(ground), 飞线交叉: crossings, 背面器件: Object.keys(ctx.design.meta?.wishboard?.bottomParts || {}).length };
  return { stats, lines };
}

/** 俯视投影下同网焊盘的边缘间距，考试与分组验证共用。 */
export function sameNetGaps(q, pads) {
  return pads.filter(t => t.net === q.net).map(t => ({ ref: t.ref, pin: `${t.ref}.${t.num}`, gap: G.rectGap(q.rect, t.rect) }))
    .sort((a, b) => a.gap - b.gap);
}

export function distances(ctx, parts, { gaps, directions } = {}) {
  const caps = {}, crystal = {}, edge = {}, values = [];
  const chips = ctx.pads.filter(q => q.part.kind === 'ic');
  const { width, height, cornerRadius } = ctx.board;
  for (const p of ctx.partList) {
    const cap = p.kind === 'capacitor' && p.pads.some(q => ctx.isGround(q.net));
    if (cap || p.kind === 'crystal') for (const q of p.pads) {
      const xtal = /^(XTAL|XIN|XOUT)/i.test(q.net);
      if (!xtal && !(cap && ctx.powerUp.has(q.net))) continue;
      const key = xtal ? `${p.id}.${q.num}` : p.id;
      const targets = sameNetGaps(q, chips);
      const t = targets[0];
      gaps?.push({ xtal, key, pin: t?.pin, gap: t && r(t.gap) });
      (xtal ? crystal : caps)[key] = t ? `${t.pin}: ${r(t.gap)}` : '无同网芯片脚';
      if (t && !xtal) values.push(t.gap);
    }
    if (!['connector','switch','header'].includes(p.kind) || !p.place) continue;
    const part = parts.find(x => x.位号 === p.id), body = part?.本体框;
    const box = body ? G.placeRect(p.place,ctx.design.meta?.wishboard?.bottomParts?.[p.id] ? mirror(body) : body) : p.bbox;
    const ds = G.edgeDistances(box,width,height,cornerRadius);
    const min = Math.min(...Object.values(ds));
    edge[p.id] = r(min);
    if (part?.板边方向 || directions?.has(p.id)) {
      const dir = directions?.get(p.id) ?? facing(part,p.place[2],ctx.design.meta?.wishboard?.bottomParts?.[p.id]);
      const gap = ds[G.NORMAL_EDGE[dir]];
      edge[`${p.id}朝外`] = dir ? gap === Math.min(ds.left,ds.right,ds.top,ds.bottom) : '未知';
      edge[`${p.id}操作侧本体间距`] = dir ? r(gap) : '未知';
      edge[`${p.id}操作端伸出`] = dir && /TYPE[-_ ]?C/i.test(p.ic) ? r(-gap) : '未知';
    }
  }
  return { 去耦: caps, 去耦平均: values.length ? r(values.reduce((a,b)=>a+b)/values.length) : null,
    去耦最大: values.length ? r(Math.max(...values)) : null, 晶振及负载: crystal, 距板边: edge };
}

export function measure({design,geometry}, parts) {
  const ctx = buildContext({ design,geometry });
  const rm = measureRouting(design, geometry, { ctx, includeCongestion: false });
  const lint = runLint({ design,geometry,rulesDoc: loadRules(DEFAULT_RULES) });
  const rate = lint.summary.passRate;
  const gnd = ctx.vias.filter(v => ctx.isGround(v.net));
  const distancesG = ctx.pads.filter(q => ctx.isGround(q.net)).map(q => Math.min(...gnd.map(v => G.dist(q.at,v.at))));
  const dead = rm.deadEnds.list;
  const planeRows = rm.planes.map(p => ({ 岛数: p.islands, 最大占比: p.maxShare, 死铜数: p.deadCount, '死铜面积mil²': p.deadArea_mil2 }));
  const stats = { ...wires(ctx), ...distances(ctx,parts),
    摆放规则: Object.fromEntries(lint.results.filter(x => /^WL-(PART|OUT|MECH)-/.test(x.id)).map(x => [x.id,x.status])),
    布通: rm.connectivity.ratio, 未通: rm.connectivity.unconnected,
    非地过孔: ctx.vias.length - gnd.length, 地过孔: gnd.length,
    非地线长: rm.length.nonGnd_mil,
    弯数: rm.bends.total, T形接头: rm.tees.total, 死头: dead.length,
    电源穿脚: rm.powerPins.count ? `${rm.powerPins.count} 处（${rm.powerPins.list.map(x => x.pad).join('、')}）` : '0 处',
    斜线超出总长: rm.diagonals.excess_mil,
    斜段: rm.diagonals.count, 最长斜段: rm.diagonals.max_mil, 超限斜段: rm.diagonals.overDiagMax,
    DRC错误: rm.drc.errors, lint: `${rate.pass}/${rate.of}`, 短跳线: rm.shortJumpers.count,
    晶振下异网走线: rm.sensitiveZones.crystalTrackCount,
    地孔最远: !distancesG.length ? null : gnd.length ? r(Math.max(...distancesG)) : '无地孔',
    地孔超过100: distancesG.filter(x => x>100).length, 地平面: planeRows };
  const electrical = lint.results.filter(x => (/^WL-(PWR|SIG)-/.test(x.id) || x.id === 'WL-RTE-019') && x.status === 'fail');
  const usable = !rm.drc.errors && !stats.未通.length;
  stats.逐级结论 = {
    能不能用: usable ? '离线 DRC 无错误，非地全通' : `DRC 错误 ${rm.drc.errors}，非地未通 ${stats.未通.length}`,
    电气: `电气规则未过 ${electrical.length}，电源穿脚 ${stats.电源穿脚}，晶振/电感下异网铜 ${rm.sensitiveZones.count}，死头 ${dead.length}`,
    整齐: usable ? `短跳线 ${stats.短跳线}，斜线超出总长 ${stats.斜线超出总长} mil` : '未全通或有 DRC 错误，不比较整齐',
    代价: `非地过孔 ${stats.非地过孔}，非地线长 ${stats.非地线长} mil，弯 ${stats.弯数}，小台阶+锯齿 ${rm.bends.smallSteps + rm.bends.zigzags}`
  };
  return { stats, dead, drc: rm.drc.list, opens: rm.connectivity.nets.filter(n => !n.connected), failures: lint.results.filter(x => x.status === 'fail') };
}
