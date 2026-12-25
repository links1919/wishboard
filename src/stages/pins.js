// 能互换的引脚：画原理图时标明哪些脚可以换，摆放时看着交叉数定谁接谁，再写回原理图。
import fs from 'node:fs';
import path from 'node:path';
import { lockedSync, read, save } from '../util/atomic.js';
import { json, load, material } from '../exam/pack.js';
import { openProject } from '../import/index.js';
import { activeProposal, evaluate, hasReview, readPlacement } from '../ui/place.js';
import { applyEdits } from '../sch/edit.js';
import { onLine, readSheet } from '../sch/sheet.js';
import { bytesOf, checkAll, openSheet, schOf, swapVersion } from '../sch/workspace.js';
import { recordSource } from './create.js';
import { inspect, progress } from './progress.js';
import { carryRoles, ROUTES } from './revise.js';
import { updateNets } from './nets.js';

const groupFile = dir => path.join(schOf(dir),'可换脚.json');
const swapFile = dir => path.join(schOf(dir),'换脚.json');
const list = (a,n=12) => a.slice(0,n).join('、')+(a.length>n ? ' 等 '+a.length+' 个' : '');
const EXAMPLE = '[{"ref":"U5","pins":["1","2","3"],"note":"列输出，换了要改程序的地址表"}]';

/** 可换脚.json 的写法对不对。has(引脚) 说明图里有没有这个脚。返回 [{ref,pins:['U5.1',…],note}]。 */
export function readGroups(dir,has) {
  if (!fs.existsSync(groupFile(dir))) return null;
  let rows;
  try { rows = JSON.parse(fs.readFileSync(groupFile(dir),'utf8').replace(/^\uFEFF/,'')); } catch (e) { throw Error('sch/可换脚.json 读不了：'+e.message); }
  if (!Array.isArray(rows) || rows.some(g=>typeof g?.ref!=='string' || !Array.isArray(g.pins) || g.pins.length<2)) throw Error('sch/可换脚.json 每组写位号和至少两个脚：'+EXAMPLE);
  const groups = rows.map(g=>({ref:g.ref,note:String(g.note || ''),pins:g.pins.map(n=>g.ref+'.'+n)})), all = groups.flatMap(g=>g.pins);
  const twice = all.filter((p,i)=>all.indexOf(p)!==i), none = has ? all.filter(p=>!has(p)) : [];
  if (twice.length) throw Error('sch/可换脚.json 里重复写了 '+list([...new Set(twice)]));
  if (none.length) throw Error('sch/可换脚.json 里的 '+list(none)+' 在图里找不到');
  return groups;
}
const netOf = nets => new Map(nets.flatMap(n=>n.引脚.map(p=>[p,n.网络])));
function groupsOf(dir,data) {
  const pads = new Set(data.parts.flatMap(p=>p.焊盘.map(q=>p.位号+'.'+q.num)));
  const groups = readGroups(dir,p=>pads.has(p)), net = netOf(data.nets), kind = new Map(data.nets.map(n=>[n.网络,n.类型]));
  if (!groups) throw Error('还没标哪些脚能互换。确认能换的写进板目录的 sch/可换脚.json：'+EXAMPLE);
  const power = groups.flatMap(g=>g.pins).filter(p=>['电源','地'].includes(kind.get(net.get(p))));
  if (power.length) throw Error(list(power)+' 接的是电源或地，不能换');
  return groups;
}
/** 换脚后的板数据。plan：引脚 → 网络名，null 是空着。 */
export function withPins(data,plan) {
  const nets = data.nets.map(n=>({...n,引脚:[...n.引脚.filter(p=>!plan.has(p)),...[...plan].filter(([,to])=>to===n.网络).map(([p])=>p)]}));
  return {...data,nets,parts:data.parts.map(p=>({...p,焊盘:p.焊盘.map(q=>plan.has(p.位号+'.'+q.num) ? {...q,net:plan.get(p.位号+'.'+q.num)} : q)}))};
}
/** 手写的换法：同组里的网络只能互相换，不能多也不能少。 */
function given(data,groups,wish) {
  const net = netOf(data.nets), plan = new Map();
  for (const [pin,to] of Object.entries(wish || {})) {
    if (!groups.some(g=>g.pins.includes(pin))) throw Error(pin+' 不在 sch/可换脚.json 里');
    if ((net.get(pin) ?? null)!==(to || null)) plan.set(pin,to || null);
  }
  for (const g of groups) {
    const was = g.pins.map(p=>net.get(p) ?? '空脚').sort(), now = g.pins.map(p=>(plan.has(p) ? plan.get(p) : net.get(p)) ?? '空脚').sort();
    if (was.join('\n')!==now.join('\n')) throw Error(g.ref+' 这组换完和原来接的网络对不上：少了 '+list(was.filter(n=>!now.includes(n)))+'，多了 '+list(now.filter(n=>!was.includes(n))));
  }
  return plan;
}

// ---------------------------------------------------------------- 找最少交叉的接法
const CROSS = 400, KEEP = 20; // 一处交叉大约抵 400 mil 线长；差不多时少动几个脚。
const side = (a,b,c) => (b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]);
const crosses = (s,t) => !!s && !!t && side(s[0],s[1],t[0])*side(s[0],s[1],t[1])<0 && side(t[0],t[1],s[0])*side(t[0],t[1],s[1])<0;
const size = s => s ? Math.hypot(s[0][0]-s[1][0],s[0][1]-s[1][1]) : 0;

/** 飞线按“引脚到同网络最近的另一脚”估，退火加逐对交换。同样的输入得到同样的结果。 */
export function bestPins(data,rows,groups,{rounds=2,steps=30000}={}) {
  const {ctx,lines} = evaluate(data,rows), at = new Map(ctx.pads.map(p=>[p.ref+'.'+p.num,p.at])), net = netOf(data.nets);
  const away = groups.filter(g=>g.pins.some(p=>!at.has(p))).map(g=>g.ref);
  if (away.length) throw Error('先摆好 '+list([...new Set(away)])+' 再算换脚');
  const slots = groups.flatMap((g,k)=>g.pins.map(pin=>({k,pin,at:at.get(pin)}))), mine = new Map(slots.map((s,i)=>[s.pin,i]));
  // 第 i 个网络现在放在第 seat[i] 个脚上。
  const nets = slots.map(s=>net.get(s.pin) ?? null), pins = new Map(data.nets.map(n=>[n.网络,n.引脚]));
  const ends = nets.map((n,i)=>!n ? [] : pins.get(n).filter(p=>p!==slots[i].pin && (mine.has(p) || at.has(p))).map(p=>mine.has(p) ? {i:mine.get(p)} : {at:at.get(p)}));
  const linked = ends.map((_,i)=>[i,...ends.flatMap((e,j)=>j!==i && e.some(x=>x.i===i) ? [j] : [])]);
  const fixed = lines.filter(w=>!mine.has(w.a.ref+'.'+w.a.num) && !mine.has(w.b.ref+'.'+w.b.num)).map(w=>[w.a.at,w.b.at]);
  const seat = slots.map((_,i)=>i), segs = [];
  const seg = i=>{
    const a = slots[seat[i]].at;
    let best, near = Infinity, to;
    for (const e of ends[i]) { const b = e.at ?? slots[seat[e.i]].at, d = Math.hypot(a[0]-b[0],a[1]-b[1]); if (d<near) { near=d; best=b; to=e.i; } }
    return best && !(to<i && ends[to].length===1) ? [a,best] : null; // 两头都能换的线只算一次
  };
  // 只算和这几根线有关的代价，交换前后各算一次就知道差多少。
  const part = of=>{
    let c = 0;
    for (const i of of) {
      const s = segs[i];
      if (seat[i]!==i) c += KEEP;
      if (!s) continue;
      c += size(s);
      for (const f of fixed) if (crosses(s,f)) c += CROSS;
      for (let j = 0; j<segs.length; j++) if (j!==i && !(j<i && of.has(j)) && crosses(s,segs[j])) c += CROSS;
    }
    return c;
  };
  const trade = (i,j,limit)=>{
    const of = new Set([...linked[i],...linked[j]]), was = part(of);
    const flip = ()=>{ [seat[i],seat[j]] = [seat[j],seat[i]]; for (const k of of) segs[k] = seg(k); };
    flip();
    const gain = part(of)-was;
    if (gain<limit) return gain;
    flip();
    return 0;
  };
  const same = groups.map((_,k)=>slots.flatMap((s,i)=>s.k===k ? [i] : []));
  const reset = from=>{ from.forEach((v,i)=>{ seat[i]=v; }); seat.forEach((_,i)=>{ segs[i]=seg(i); }); };
  const settle = ()=>{
    for (let turn = 0, better = true; better && turn<20; turn++) {
      better = false;
      for (const g of same) for (let a = 0; a<g.length; a++) for (let b = 0; b<a; b++) if (trade(g[a],g[b],-1e-6)) better = true;
    }
  };
  const all = new Set(seat);
  let best = [...seat], low;
  reset(best); low = part(all);
  for (let r = 0; r<=rounds; r++) {
    reset(r ? best : seat);
    let seed = 7919*r+1;
    const random = ()=>(seed = (seed*1103515245+12345)&0x7fffffff)/0x7fffffff;
    if (r) for (let n = 0; n<steps; n++) {
      const g = same[random()*same.length|0], i = g[random()*g.length|0], j = g[random()*g.length|0];
      if (i!==j) trade(i,j,-Math.log(random() || 1e-9)*900*(1-n/steps)+1e-9);
    }
    settle();
    const cost = part(all);
    if (cost<low-1e-6) { low = cost; best = [...seat]; }
  }
  return new Map(best.flatMap((s,i)=>s===i ? [] : [[slots[s].pin,nets[i]]]).filter(([p,n])=>(net.get(p) ?? null)!==n));
}

// ---------------------------------------------------------------- 画回原理图
const setKey = pins => [...pins].sort().join('\u0001');
const strayPins = (nets,want) => {
  const now = netOf(nets), whole = new Map(nets.map(n=>[n.网络,setKey(n.引脚)]));
  return want.filter(n=>n.引脚.length>1).flatMap(n=>n.引脚.every(p=>whole.get(now.get(p))===setKey(n.引脚)) ? [] : [n]);
};
const schematicOf = bytes => { const project = openProject(bytes); return material({...project,docs:project.docs.filter(d=>d.docType!=='PCB')},'C',{}); };
/** 引脚自己带一小段线和标签的，改标签；连着别的器件的，断开后各自写上网络名。 */
function draw(bytes,plan,want) {
  let out = bytes;
  const did = [], edit = (page,edits)=>{
    if (!edits.length) return;
    const r = applyEdits(out,edits,{page});
    if (r.errors.length) throw Error('换脚没有画成，原理图没变：'+r.errors.join('；'));
    out = r.bytes; did.push(...r.did);
  };
  const pages = readSheet(bytes).pages;
  for (const page of pages) {
    const s = readSheet(out,{page}), first = [], then = [], all = s.parts.flatMap(p=>p.pins.map(q=>({...q,label:p.ref+'.'+q.num})));
    for (const q of all.filter(q=>plan.has(q.label))) {
      const to = plan.get(q.label), wire = s.wires.find(w=>w.lines.some(l=>onLine(q.at,l))), on = o=>wire.lines.some(l=>onLine(o.at,l));
      const alone = wire && !all.some(o=>o.label!==q.label && on(o)) && !s.powers.some(on);
      if (to && alone) first.push({op:'label',net:to,at:q.label});
      else {
        if (wire) first.push({op:'unwire',at:q.label});
        then.push(to ? {op:'connect',net:to,pins:[q.label]} : {op:'nc',at:q.label});
      }
    }
    edit(page,[...first,...then]);
  }
  const lost = strayPins(schematicOf(out).nets,want).flatMap(n=>{
    const now = netOf(schematicOf(out).nets);
    return n.引脚.filter(p=>now.get(p)!==n.网络).map(p=>[p,n.网络]);
  });
  if (lost.length) for (const page of pages) {
    const here = new Set(readSheet(out,{page}).parts.flatMap(p=>p.pins.map(q=>p.ref+'.'+q.num)));
    edit(page,lost.filter(([p])=>here.has(p)).map(([p,net])=>({op:'connect',net,pins:[p]})));
  }
  const after = schematicOf(out), wrong = strayPins(after.nets,want);
  if (wrong.length) throw Error('换脚后有网络没接对，没有保存：'+list(wrong.map(n=>n.网络))+'。请少换几个，或在汇报里请用户改原理图');
  return {bytes:out,after,did};
}

// ---------------------------------------------------------------- 命令
function pinNames(dir) {
  const bytes = bytesOf(dir,openSheet(dir).当前), names = new Map();
  for (const page of readSheet(bytes).pages) for (const p of readSheet(bytes,{page}).parts) for (const q of p.pins) names.set(p.ref+'.'+q.num,q.name);
  return pin => pin+(names.get(pin) && names.get(pin)!==pin.split('.').at(-1) ? '（'+names.get(pin)+'）' : '');
}
/** 算出（或按 wish 指定）换法。返回 {data,rows,plan,before,after}。 */
export function planPins(dir,{file,wish}={}) {
  const data = load(dir), groups = groupsOf(dir,data);
  const rows = file ? JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,'')) : readPlacement(dir).rows;
  const plan = wish ? given(data,groups,wish) : bestPins(data,rows,groups), next = withPins(data,plan);
  return {data,next,rows,groups,plan,pin:pinNames(dir),before:evaluate(data,rows).stats,after:evaluate(next,rows).stats};
}
export function pinsText({data,groups,plan,pin,before,after}) {
  const net = netOf(data.nets);
  return ['飞线交叉 '+before.cross+' → '+after.cross+'，非地飞线 '+before.wire+' → '+after.wire+' mil',
    plan.size ? '要换 '+plan.size+' 个脚：' : '不用换脚，现在的接法已经最好',
    ...groups.flatMap(g=>{
      const rows = g.pins.filter(p=>plan.has(p));
      return rows.length ? ['  '+g.ref+(g.note ? '（'+g.note+'）' : '')+'：'+rows.map(p=>pin(p).slice(g.ref.length+1)+' '+(net.get(p) ?? '空')+'→'+(plan.get(p) ?? '空')).join('，')] : [];
    })].join('\n');
}
export function applyPins(dir,plan,note='') {
  if (!plan.size) throw Error('没有要换的脚');
  return lockedSync(swapFile(dir),()=>{
    const p = progress(dir);
    if (p.已有PCB || p.当前!==2 || hasReview(dir) || fs.existsSync(path.join(dir,ROUTES))) throw Error('只有第 2 步、还没布线时能直接换脚。之后换脚要改原理图，由用户确认');
    if (activeProposal(dir)?.auto===false) throw Error('有一版摆放还在等用户采用。换脚要按最后定下的摆放来，先等用户决定');
    const st = openSheet(dir);
    if (st.已确认!==st.当前) throw Error('原理图页有一版还没确认（'+st.当前+'），先请用户确认或退回');
    const file = name=>path.join(dir,name+'.json'), raw = read(file('原始网络')), was = netOf(raw), pin = pinNames(dir);
    const {bytes,after,did} = draw(bytesOf(dir,st.当前),plan,withPins({parts:[],nets:raw},plan).nets);
    const {errors} = checkAll(bytes), old = checkAll(bytesOf(dir,st.当前)).errors;
    if (errors.length>old.length) throw Error('换脚后原理图多出错误，没有保存：'+errors.slice(0,3).map(e=>e.text).join('；'));
    // 没起名的网络换了代表引脚会改名，用户和 AI 定过的角色跟着新名字走。
    const now = netOf(after.nets), name = new Map(withPins({parts:[],nets:raw},plan).nets.filter(n=>n.引脚.length).map(n=>[n.网络,now.get(n.引脚[0])]));
    // 板子和原理图要么一起换好，要么都不变。
    const touched = [...['器件','原始网络','网络','电路要点','分组','进度'].map(file),...['分组.md','电路要点.md','original.epro2'].map(f=>path.join(dir,f)),swapFile(dir)];
    let v;
    const kept = touched.map(f=>[f,fs.existsSync(f) ? fs.readFileSync(f) : null]);
    try {
      save(file('器件'),Buffer.from(json(after.parts)));
      save(file('原始网络'),Buffer.from(json(after.nets.map(n=>({...n,类型:({up:'电源',down:'地'})[after.symbols[n.网络]] || '信号'})))));
      const points = read(file('电路要点'));
      save(file('电路要点'),Buffer.from(json({...points,网络:carryRoles(points?.网络,name)})));
      updateNets(dir);
      save(path.join(dir,'original.epro2'),bytes);
      recordSource(dir,path.join(dir,'original.epro2'),bytes);
      const rows = new Map(read(swapFile(dir),[]).map(r=>[r.pin,r]));
      for (const [id,to] of plan) rows.set(id,{pin:id,name:pin(id),from:rows.has(id) ? rows.get(id).from : was.get(id) ?? null,to:to && (name.get(to) ?? to)});
      const changed = [...rows.values()].filter(r=>r.from!==r.to);
      save(swapFile(dir),changed);
      save(path.join(schOf(dir),'换脚对照.md'),Buffer.from(['# 换脚对照','','程序里的引脚表按“现在接”这一列写。','','| 引脚 | 原来接 | 现在接 |','| --- | --- | --- |',
        ...changed.map(r=>'| '+[r.name,r.from ?? '空',r.to ?? '空'].join(' | ')+' |'),''].join('\n')));
      v = swapVersion(dir,bytes,{说明:'摆放时换脚 '+plan.size+' 个。'+note,did});
    } catch (e) {
      for (const [f,bytes] of kept) if (bytes) fs.writeFileSync(f,bytes); else fs.rmSync(f,{force:true});
      throw e;
    }
    return {v,count:plan.size,todo:inspect(dir,1).items.filter(i=>!i.ok)};
  });
}
