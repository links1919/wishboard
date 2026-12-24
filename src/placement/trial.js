import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as G from '../geom/index.js';
import { buildContext } from '../lint/context.js';
import { findPad } from '../lint/netgraph.js';
import { leads,pin,width,supply } from './links.js';
import { frame } from '../exam/placement.js';
import { routeDesign } from '../route/router.js';
import { connectivity } from '../drc-lite/check.js';
import { confirmedGroups } from './confirmed.js';
import { trunkNets } from '../stages/trunks.js';

// 仅在新展开的副本上布一遍，不建复查版、不改线宽和净距。
// 粗布不拆线、搜索步数少，常把能布通的说成不通，只供自动摆小件时快速比较。
// thorough 允许拆线重布，40 件的板约 10～30 秒，未通才值得信。
export function boardTrial(data,groups,rows,roles,{thorough=false}={}) {
  const route = extra => {
    const {design,geometry} = frame(data,rows);
    design.meta.wishboard.trunks = trunkNets(data.nets,groups,roles);
    return {geometry,...routeDesign(design,geometry,{context:'standalone',optimize:false,...extra})};
  };
  const {design:r,geometry} = route(thorough ? {diagnose:false} : {params:{maxNegotiate:0,maxRipup:0,maxExpansions:350000}});
  const trunks = r.meta.wishboard.trunks;
  const c = connectivity(r,geometry), signal = n => r.powers[n]!=='down';
  const total = c.nets.filter(n => signal(n.net)).length, open = c.unconnected.filter(signal);
  const owner = new Map(confirmedGroups(groups).flatMap(g => g.refs.map(id => [id,g.main])));
  const counts = new Map();
  for (const {net} of r.pcb.vias) if (signal(net)) counts.set(net,(counts.get(net)||0)+1);
  const top = [...counts].sort((a,b) => b[1]-a[1]).slice(0,5).map(([net,vias]) => {
    const pins = data.nets.find(n => n.网络===net).引脚;
    const modules = [...new Set(pins.map(p => owner.get(p.split('.')[0])).filter(Boolean))];
    return {net,vias,modules};
  });
  const length = r.pcb.tracks.filter(t => signal(t.net))
    .reduce((sum,t) => sum+t.points.slice(1).reduce((a,p,i) => a+G.dist(t.points[i],p),0),0);
  // 真布不通时再诊断一次，说清哪两脚之间被什么挡住。
  const why = thorough && open.length ? route({}).report.failures.filter(f => open.includes(f.net)).map(f => ({net:f.net,between:f.islands || [],
    text:f.reason==='limit' ? '搜索步数用完，不一定真不通' : f.blockages?.map(b => b.text).slice(0,2).join('；') || '没找到路'})) : [];
  return {connected:total-open.length,total,vias:[...counts.values()].reduce((a,b) => a+b,0),length:Math.round(length),
    open,missed:open.filter(n => trunks.includes(n)),top,why,thorough};
}

export function trialText(t) {
  if (!t) return '整板试布跳过，缺少完整合法摆放';
  const hot = t.top.map(n => n.net+' '+n.vias+' 孔（'+n.modules.join('、')+'）');
  if (t.thorough) return [`整板试布 ${t.connected}/${t.total}，非地过孔 ${t.vias}，非地线长 ${t.length} mil；过孔较多：${hot.join('；') || '无'}`,
    ...whyText(t)].join('\n');
  return `整板快速试布 ${t.connected}/${t.total}（粗布，未通不等于布不通），非地过孔 ${t.vias}，未通干线：${t.missed.join('、') || '无'}；过孔较多：${hot.join('；') || '无'}`;
}
export function whyText(t) {
  return t.open.map(net => {
    const w = t.why.find(f => f.net===net);
    return `未通 ${net}`+(w ? `（${w.between.join(' ↔ ')}）：${w.text}` : '：诊断时又能布通，属于临界情况');
  });
}

// 保留组外焊盘的铜障碍，但断开端点，不能让同名电源把试布扩展到整板。
function prepare({ex,items},job,{board,ctx:netlist}) {
  const {design,geometry,holes} = structuredClone(ex);
  const absent = new Set(holes.filter(h => !board.安装孔.some(p => p.ref===h.ref)).map(h => h.ref));
  Object.assign(design.board,{width:board.width,height:board.height});
  design.meta.layout.board.cornerRadius = board.圆角;
  design.parts = design.parts.filter(p => !absent.has(p.id));
  design.meta.layout.keepouts = design.meta.layout.keepouts.filter(k => !absent.has(k.ref));
  geometry.footprints = geometry.footprints.filter(f => !absent.has(f.ref));
  const ctx = buildContext({design,geometry}), root = ctx.parts.get(job.main);
  const members = ctx.partList.filter(p => p!==root && job.refs.has(p.id));
  const lines = [], terminals = [], used = new Set();
  function add(a,b) {
    if (!a?.net || a.net!==b?.net || ctx.isGround(a.net)) return;
    const pad = pin(a), target = pin(b);
    lines.push({pad,target,net:a.net});
    used.add(pad); used.add(target);
  }
  // 指定目标优先；原位成员、整组移动及晶振另一脚用实物关系补齐。
  for (const r of items) add(findPad(ctx,r.pad),findPad(ctx,r.target));
  for (const {a,b} of leads(ctx,root,members)) {
    if (!lines.some(l => l.pad===pin(a) || a.part.kind!=='crystal' && l.pad.startsWith(a.ref+'.'))) add(a,b);
  }
  // 按完整网表判断私网，未摆的组外端点也算。只补连尚未连通的分支。
  for (const net of new Set(members.flatMap(p => p.pads.map(q => q.net)))) {
    if (!net || ctx.isGround(net) || netlist.partsOnNet(net).some(p => !job.refs.has(p.id))) continue;
    const pads = ctx.padsOfNet(net);
    if (new Set(pads.map(q => q.ref)).size<2) continue;
    const components = pads.map(q => [q]);
    const component = id => components.find(c => c.some(q => pin(q)===id));
    function join(x,y) {
      if (x===y) return;
      x.push(...y); components.splice(components.indexOf(y),1);
    }
    for (const l of lines) if (l.net===net) join(component(l.pad),component(l.target));
    while (components.length>1) {
      const [a,b] = components[0].flatMap(a => components.slice(1).flat().map(b => [a,b]))
        .sort(([a,b],[c,d]) => G.dist(a.at,b.at)-G.dist(c.at,d.at))[0];
      add(a,b); join(components[0],component(pin(b)));
    }
  }
  for (const p of members) for (const q of p.pads) if (q.net && !used.has(pin(q))) {
    const mode = ctx.isGround(q.net) ? '接地孔' : supply(ctx,q.net) ? '接干线' : '组外信号';
    terminals.push({pad:pin(q),net:q.net,mode});
  }
  // 路由器按网工作：只筛引线还不够，同网未选焊盘也须断开，铜障碍仍保留。
  for (const p of design.parts) for (const n in p.pins) if (!used.has(`${p.id}.${n}`)) p.pins[n] = 'NC';
  for (const f of geometry.footprints) for (const q of f.pads) if (!used.has(`${f.ref}.${q.num}`)) q.net = 'NC';
  return {design,geometry,lines,terminals};
}

// 不猜过孔。直连或 L 折，按板层检查异网焊盘和已接受的线段。
function geometric(input) {
  const ctx = buildContext(input), accepted = [], gap = ctx.pcbRules.clearance;
  let length = 0;
  const lines = input.lines.map(l => {
    const a = findPad(ctx,l.pad), b = findPad(ctx,l.target), r = width(ctx,l.net)/2;
    const [x,y] = a.at, [u,v] = b.at;
    let blocker;
    for (const layer of a.layers.filter(i => b.layers.includes(i))) for (const mid of [null,[x,v],[u,y]]) {
      const segments = mid ? [[a.at,mid],[mid,b.at]] : [[a.at,b.at]];
      const hit = segments.some(([p,q]) => {
        const pad = ctx.pads.find(t => t.net!==l.net && t.layers.includes(layer) && G.segRectDist(p,q,t.rect)<gap+r-G.EPS);
        const track = accepted.find(t => t.net!==l.net && t.layer===layer && G.segSegDist(p,q,t.p,t.q)<gap+r+t.r-G.EPS);
        if (pad || track) blocker ??= pad?.ref || track.net;
        return pad || track;
      });
      if (hit) continue;
      for (const [p,q] of segments) { length += G.dist(p,q); accepted.push({p,q,net:l.net,r,layer}); }
      return {...l,ok:true};
    }
    length += G.dist(a.at,b.at);
    return {...l,ok:false,blocker};
  });
  return {lines,terminals:input.terminals,vias:0,length:G.round(length,3),fallback:true};
}

export function trial(candidates,job,state,timeout=10000) {
  const inputs = candidates.map(c => prepare(c,job,state));
  if (!timeout) return inputs.map(geometric);
  const child = spawnSync(process.execPath,[fileURLToPath(new URL('./trial-worker.js',import.meta.url))],{
    input:JSON.stringify(inputs),encoding:'utf8',timeout:Math.min(timeout,10000),windowsHide:true,maxBuffer:16*1024*1024
  });
  if (child.error?.code==='ETIMEDOUT') return inputs.map(geometric);
  if (child.status!==0) throw child.error || Error(child.stderr);
  return JSON.parse(child.stdout).map((result,i) => {
    if (result.lines.some(l => !l.ok)) {
      const approx = geometric(inputs[i]);
      result.lines.forEach((l,j) => { if (!l.ok) l.blocker = approx.lines[j].blocker; });
    }
    return {...result,terminals:inputs[i].terminals};
  });
}
