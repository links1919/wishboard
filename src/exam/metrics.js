import * as G from '../geom/index.js';
import { buildContext } from '../lint/context.js';
import { foreignCopper, sensitiveZones } from '../lint/zones.js';
import { inspectDiagonals, inspectShortJumpers, inspectRouteBends, inspectTeeJunctions, inspectDeadEnds } from '../lint/routing.js';
import { loadRules, DEFAULT_RULES } from '../lint/load.js';
import { runLint } from '../lint/index.js';
import { runDrcLite, connectivity } from '../drc-lite/check.js';
import { mirror, facing } from './placement.js';
import { planes } from './planes.js';

const r = n => G.round(n, 2);
// Prim；等权时保留位号、焊盘号顺序中先到的边。
export function wires(ctx) {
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
      if (ctx.isGround(net)) ground += best.d;
      else { signal += best.d; lines.push(best); }
      a = best.b; todo.delete(a);
    }
  }
  lines.forEach(({ a,b },i) => {
    for (let j=0; j<i; j++) {
      const t = lines[j];
      if (G.segmentsCrossProper(a.at,b.at,t.a.at,t.b.at)) crossings++;
    }
  });
  return { 非地飞线: r(signal), 地飞线: r(ground), 飞线交叉: crossings, 背面器件: Object.keys(ctx.design.meta?.wishboard?.bottomParts || {}).length };
}

export function distances(ctx, parts) {
  const caps = {}, crystal = {}, edge = {}, values = [];
  const chips = ctx.pads.filter(q => q.part.kind === 'ic');
  const { width, height, cornerRadius } = ctx.board;
  for (const p of ctx.partList) {
    const cap = p.kind === 'capacitor' && p.pads.some(q => ctx.isGround(q.net));
    if (cap || p.kind === 'crystal') for (const q of p.pads) {
      const xtal = /^(XTAL|XIN|XOUT)/i.test(q.net);
      if (!xtal && !(cap && ctx.powerUp.has(q.net))) continue;
      const key = xtal ? `${p.id}.${q.num}` : p.id;
      const targets = chips.filter(t => t.net === q.net).map(t => ({ pin: `${t.ref}.${t.num}`, gap: G.rectGap(q.rect,t.rect) })).sort((a,b) => a.gap-b.gap);
      const t = targets[0];
      (xtal ? crystal : caps)[key] = t ? `${t.pin}: ${r(t.gap)}` : '无同网芯片脚';
      if (t && !xtal) values.push(t.gap);
    }
    if (!['connector','switch','header'].includes(p.kind)) continue;
    const part = parts.find(x => x.位号 === p.id), body = part?.本体框;
    const box = body ? G.placeRect(p.place,ctx.design.meta?.wishboard?.bottomParts?.[p.id] ? mirror(body) : body) : p.bbox;
    const ds = G.edgeDistances(box,width,height,cornerRadius);
    const min = Math.min(...Object.values(ds));
    edge[p.id] = r(min);
    if (part?.板边方向) {
      const dir = facing(part,p.place[2],ctx.design.meta?.wishboard?.bottomParts?.[p.id]);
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
  const drc = runDrcLite(design,geometry), conn = connectivity(design,geometry);
  const lint = runLint({ design,geometry,rulesDoc: loadRules(DEFAULT_RULES) });
  const rate = lint.summary.passRate;
  const gnd = ctx.vias.filter(v => ctx.isGround(v.net));
  const distancesG = ctx.pads.filter(q => ctx.isGround(q.net)).map(q => Math.min(...gnd.map(v => G.dist(q.at,v.at))));
  const need = conn.nets.filter(n => !ctx.isGround(n.net) && n.pads > 1);
  const dead = inspectDeadEnds(ctx).deadEnds;
  const dia = inspectDiagonals(ctx.tracks,ctx.pads,{ diagMax: ctx.layout.diagMax || 50 });
  const under = sensitiveZones(ctx).filter(z => z.part.kind === 'crystal').flatMap(z => foreignCopper(ctx,z).tracks);
  const stats = { ...wires(ctx), ...distances(ctx,parts),
    摆放规则: Object.fromEntries(lint.results.filter(x => /^WL-(PART|OUT|MECH)-/.test(x.id)).map(x => [x.id,x.status])),
    布通: `${need.filter(n => n.connected).length}/${need.length}`, 未通: conn.unconnected,
    非地过孔: ctx.vias.length-gnd.length, 地过孔: gnd.length,
    非地线长: r(ctx.tracks.reduce((s,t) => s+(ctx.isGround(t.net) ? 0 : G.polylineLength(t.points)),0)),
    弯数: inspectRouteBends(ctx).totalBends, T形接头: inspectTeeJunctions(ctx).tees.length, 死头: dead.length,
    斜段: dia.diagCount, 最长斜段: r(dia.maxDiag), 超限斜段: dia.tooLong.length,
    DRC错误: drc.errors.length, lint: `${rate.pass}/${rate.of}`, 短跳线: inspectShortJumpers(ctx).suspicious.length,
    晶振下异网走线: new Set(under.map(t => t.index)).size,
    地孔最远: !distancesG.length ? null : gnd.length ? r(Math.max(...distancesG)) : '无地孔',
    地孔超过100: distancesG.filter(x => x>100).length, 地平面: planes(ctx) };
  const electrical = lint.results.filter(x => /^WL-(PWR|SIG)-/.test(x.id) && x.status === 'fail');
  stats.逐级结论 = {
    安全: drc.errors.length ? `DRC 错误 ${drc.errors.length}，需修正` : '离线 DRC 无错误',
    电气: electrical.length || dead.length ? `电源/信号规则未过 ${electrical.length}，死头 ${dead.length}` : '未见电源/信号规则失败或死头',
    布通: stats.未通.length ? `仍有 ${stats.未通.length} 个非地断网` : '非地全通',
    美观: stats.未通.length ? '未全通，不比较美观' : `短跳线 ${stats.短跳线}，超限斜段 ${stats.超限斜段}`
  };
  return { stats, dead, drc: drc.errors, opens: conn.nets.filter(n => !n.connected), failures: lint.results.filter(x => x.status === 'fail') };
}
