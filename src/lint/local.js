import * as G from '../geom/index.js';
import { pass,fail,na,needGeometry } from './common.js';
import { leads,lanes,conflicts,capacitance,pin,supply } from '../placement/links.js';
import { group } from '../placement/group.js';
import { confirmedGroups } from '../placement/confirmed.js';

function inspect(ctx) {
  const checks = Array.from({length:4},() => ({count:0,bad:[]}));
  function test(i,bad,text) { checks[i].count++; if (bad) checks[i].bad.push(text); }
  const groups = ctx.groups ?? confirmedGroups(group(ctx.design));
  for (const {main,refs} of groups) {
    const root = ctx.parts.get(main);
    const members = refs.filter(r => r !== main).map(r => ctx.parts.get(r)).filter(p => p?.bbox);
    if (!root?.bbox || !members.length) continue;
    const links = leads(ctx,root,members), caps = [];
    for (const {a,b,distance,net} of links) {
      const p = a.part, ground = p.pads.find(q => ctx.isGround(q.net));
      if (p.kind !== 'capacitor' || !ground || !supply(ctx,net)) continue;
      test(0,distance >= G.dist(ground.at,b.at),`${pin(a)} 未比地端更靠近 ${pin(b)}`);
      const value = capacitance(p.value);
      if (Number.isFinite(value)) caps.push({a,b,value,distance});
    }
    caps.sort((a,b) => a.value-b.value);
    for (const [i,c] of caps.entries()) for (const d of caps.slice(i+1)) if (c.b === d.b && c.value < d.value)
      test(1,c.distance >= d.distance,`${pin(c.b)}：${c.a.ref} 容量较小却未比 ${d.a.ref} 更近`);
    for (const [i,l] of links.entries()) for (const r of links.slice(i+1)) if (l.b !== r.b)
      test(2,G.segmentsCrossProper(l.a.at,l.b.at,r.a.at,r.b.at),`${pin(l.a)} → ${pin(l.b)} 与 ${pin(r.a)} → ${pin(r.b)} 交叉`);
    const channels = lanes(ctx,root,members,ctx.partList,new Set(refs));
    checks[3].count += channels.length;
    checks[3].bad.push(...conflicts(channels,members));
  }
  return checks;
}
const memo = new WeakMap();
function rule(i,fix) {
  return ctx => {
    if (!ctx.groups && !ctx.placementOnly) return na(['未指定确定分组']);
    if (!ctx.hasGeometry) return needGeometry(ctx);
    if (!memo.has(ctx)) memo.set(ctx,inspect(ctx));
    const {count,bad} = memo.get(ctx)[i];
    return bad.length ? fail(bad,fix) : count ? pass([`检查 ${count} 项，均通过`]) : na(['确定分组中没有适用的引脚或器件对']);
  };
}
export const rules = {
  'WL-PART-008':rule(0,'旋转去耦电容，使电源端朝向电源脚'),
  'WL-PART-009':rule(1,'同一电源脚按容量从小到大向外排'),
  'WL-PART-010':rule(2,'沿边按目标引脚次序排列小件'),
  'WL-PART-011':rule(3,'沿排让开被占的直出通道')
};
