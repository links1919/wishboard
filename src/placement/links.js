// 摆放与 lint 共用的引脚、引线和出线定义。只用实接网络，不靠位号猜目标。
import * as G from '../geom/index.js';
import { SUPPLY_NET } from '../lint/power-nets.js';

export const pin = q => `${q.ref}.${q.num}`;
export const natural = (a,b) => a.localeCompare(b,'en',{numeric:true});
export const supply = (ctx,n) => n && !ctx.isGround(n) && (ctx.powerUp.has(n) || SUPPLY_NET.test(n));
export const width = (ctx,n) => ctx.design.nets?.[n]?.width || ctx.pcbRules.trackWidth;
export function capacitance(value) {
  const m = /^(\d*\.?\d+)\s*([pnuµμm]?)f?$/i.exec(value?.trim());
  return m ? +m[1] * ({p:1,n:1e3,u:1e6,µ:1e6,μ:1e6,m:1e9,'':1e12})[m[2].toLowerCase()] : NaN;
}

export function pairs(ctx,part,anchors) {
  const links = [];
  for (const a of part.pads) if (a.net && a.net !== 'NC') for (const anchor of anchors) {
    for (const b of anchor.pads) if (a.net === b.net) links.push({a,b,net:a.net,
      rank:ctx.isGround(a.net) ? 2 : supply(ctx,a.net) ? 1 : 0, distance:G.dist(a.at,b.at)});
  }
  return links.sort((a,b) => a.rank-b.rank || a.distance-b.distance || natural(pin(a.b),pin(b.b)));
}

// 从主件逐层走私网，避免把链尾误配到主件公共电源。手摆也按最近的同网引脚判断。
export function leads(ctx,root,members) {
  const todo = new Set(members), seen = [root], links = [];
  while (todo.size) {
    const choices = [...todo].map(p => ({p, link:pairs(ctx,p,seen)[0]})).filter(x => x.link);
    if (!choices.length) break;
    const rank = Math.min(...choices.map(x => x.link.rank));
    for (const {p,link} of choices) if (link.rank === rank) {
      const direct = pairs(ctx,p,[root]).filter(l => l.rank === rank);
      links.push(...(p.kind === 'crystal' && direct.length ? direct.filter((l,i) => direct.findIndex(t => t.net === l.net) === i) : [direct[0] || link]));
      seen.push(p); todo.delete(p);
    }
  }
  return links;
}

// 从焊盘沿组外同网焊盘的重心方向，精确截到组框。串联链只沿唯一的双端信号支路走。
export function lanes(ctx,root,members,all,refs) {
  const box = G.unionRect([root,...members].map(p => p.bbox));
  const outside = all.filter(p => !refs.has(p.id)).flatMap(p => p.pads);
  const result = [];
  for (const start of root.pads) {
    let q = start;
    const visited = new Set([root.id]);
    while (q.net && q.net !== 'NC' && !ctx.isGround(q.net)) {
      const out = outside.filter(p => p.net === q.net);
      if (out.length) {
        const [x,y] = q.at;
        const [dx,dy] = q.at.map((v,i) => out.reduce((s,p) => s+p.at[i]-v,0)/out.length);
        if (!dx && !dy) break;
        const t = Math.min(dx ? ((dx>0 ? box.x2 : box.x1)-x)/dx : Infinity,
          dy ? ((dy>0 ? box.y2 : box.y1)-y)/dy : Infinity);
        result.push({pin:pin(start),from:pin(q),owner:q.ref,net:q.net,layers:q.layers,a:q.at,b:[x+dx*t,y+dy*t],
          radius:width(ctx,q.net)/2+ctx.pcbRules.clearance});
        break;
      }
      if (supply(ctx,q.net)) break;
      const next = members.filter(p => !visited.has(p.id) && p.pads.some(a => a.net === q.net));
      if (next.length !== 1 || next[0].pads.length !== 2) break;
      visited.add(next[0].id);
      const other = next[0].pads.find(a => a.net !== q.net);
      if (!other || supply(ctx,other.net)) break;
      q = other;
    }
  }
  return result;
}
export function blocks(p,l) {
  return p.id !== l.owner && p.pads.some(q => q.layers.some(k => l.layers.includes(k))) &&
    G.segRectDist(l.a,l.b,p.bbox) < l.radius-G.EPS;
}
export function conflicts(channels,members) {
  return channels.flatMap(l => members.filter(p => blocks(p,l)).map(p => `${p.id} 压住 ${l.from}（${l.net}）`));
}
