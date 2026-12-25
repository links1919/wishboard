// 原理图改了，已有的板子接着画：没变的摆放、走线、分组和锁定沿用，只留下受影响的部分要重做。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { read, save, alive, lockedSync } from '../util/atomic.js';
import { json, load, material } from '../exam/pack.js';
import { frame, positionedFrame, boardLayers, boardFile, layerFields } from '../exam/placement.js';
import { copperLayers, innerPlan } from '../geom/layers.js';
import { openProject, readSchematic, readPcb } from '../import/index.js';
import { selectBoard } from '../import/project.js';
import { blankPcb } from '../import/blank-pcb.js';
import { liveRecords } from '../import/epru.js';
import { runDrcLite, connectivity } from '../drc-lite/check.js';
import { writeProvenance } from '../route/provenance.js';
import { initReviewFromRouted } from '../route/review.js';
import { recordSource } from './create.js';
import { currentBoard, boardName } from './current.js';
import { updateNets } from './nets.js';
import { initial, inspect, names, progress } from './progress.js';
import { boardPlan, boardTrunks, lockedNets } from './trunks.js';

export const ROUTES = '沿用走线.json';
const natural = (a,b) => String(a).localeCompare(String(b),'en',{numeric:true});
const near = (a,b) => Math.abs(a-b) < .01;
const samePlace = (r,p) => !!p && Number.isFinite(r?.x) && near(r.x,p.x) && near(r.y,p.y) && (r.rot||0)===(p.rot||0) && r.side===p.side;
const located = r => [r?.x,r?.y].every(Number.isFinite) && [0,90,180,270].includes(r.rot) && !!r.side;
const setKey = pins => [...new Set(pins)].sort(natural).join('\u0001');
const pinRef = pin => pin.slice(0,pin.indexOf('.'));
const pads = p => JSON.stringify(p.焊盘.map(q=>[q.num,q.at,q.width,q.height,q.layer,q.shape ?? null,q.hole ?? null]).sort((a,b)=>natural(JSON.stringify(a),JSON.stringify(b))));

// ---------------------------------------------------------------- 读新旧两边
const withoutPcb = project => ({...project,docs:project.docs.filter(d=>d.docType!=='PCB')});
function schematic(project) {
  const data = material(withoutPcb(project),'C',{});
  data.uid = new Map(readSchematic(project).parts.map(p=>[p.ref,p.uid]));
  return data;
}
// 记下的板名只用来在多板工程里选板；换成单板工程后板名不同也没关系。
function onlyBoard(project,board) {
  return project.docs.filter(d=>d.docType==='BOARD').length>1 ? selectBoard(project,board) : project;
}
function oldSide(dir,state,board) {
  const file = path.join(dir,'original.epro2'), source = state.原工程?.path;
  const bytes = fs.existsSync(file) ? fs.readFileSync(file) : source && fs.existsSync(source) ? fs.readFileSync(source) : null;
  if (!bytes && state.已有PCB) throw Error('缺少 original.epro2，请重新导入原工程再改原理图');
  const project = bytes && onlyBoard(openProject(bytes),board);
  if (state.已有PCB) {
    const data = schematic(project), pcb = readPcb(project,readSchematic(project).lib);
    data.nets = read(path.join(dir,'原始网络.json'));
    return {...data,pcb};
  }
  return {...load(dir),nets:read(path.join(dir,'原始网络.json')),
    uid:new Map(project ? readSchematic(project).parts.map(p=>[p.ref,p.uid]) : [])};
}

// ---------------------------------------------------------------- 比对
// 位号和 Unique ID 都相同最可靠；重新编号时跟着 Unique ID 走；ID 换了但位号还在，仍是原来那个。
function matchParts(before,after) {
  const uids = side => {
    const m = new Map();
    for (const [ref,uid] of side.uid) if (uid) m.set(uid,m.has(uid) ? null : ref);
    return m;
  };
  const olds = new Map(before.parts.map(p=>[p.位号,p])), byUid = uids(before), unique = uids(after);
  const from = new Map(), taken = new Set();
  const pair = (now,was) => { from.set(now,was); taken.add(was); };
  for (const {位号:r} of after.parts) if (olds.has(r) && before.uid.get(r) && before.uid.get(r)===after.uid.get(r)) pair(r,r);
  for (const {位号:r} of after.parts) {
    const uid = after.uid.get(r), was = uid && unique.get(uid)===r && byUid.get(uid);
    if (!from.has(r) && was && olds.has(was) && !taken.has(was)) pair(r,was);
  }
  for (const {位号:r} of after.parts) if (!from.has(r) && olds.has(r) && !taken.has(r)) pair(r,r);
  return {from,to:new Map([...from].map(([a,b])=>[b,a])),olds};
}

function matchNets(before,after,to) {
  const translate = pin => { const r = pinRef(pin); return (to.get(r) ?? '\u0000'+r)+pin.slice(r.length); };
  const olds = before.nets.map(n=>({name:n.网络,pins:[...new Set(n.引脚.map(translate))]}));
  const news = after.nets.map(n=>({name:n.网络,pins:[...new Set(n.引脚)]}));
  const pairs = new Map(), used = new Set();
  const put = (o,n) => { pairs.set(o,n); used.add(n); };
  const byKey = new Map(news.map(n=>[setKey(n.pins),n]));
  for (const o of olds) { const n = byKey.get(setKey(o.pins)); if (n) put(o,n); }
  const shared = (o,n) => n.pins.filter(p=>o.pins.includes(p)).length;
  for (const o of olds) if (!pairs.has(o)) {
    const n = news.find(n=>!used.has(n) && n.name===o.name);
    if (n && shared(o,n)) put(o,n);
  }
  for (const o of olds) if (!pairs.has(o)) {
    const [best] = news.filter(n=>!used.has(n) && shared(o,n)*2>o.pins.length).sort((a,b)=>shared(o,b)-shared(o,a));
    if (best) put(o,best);
  }
  const show = pin => pin.replace('\u0000','');
  const changed = [], same = new Map(), grown = new Map(), name = new Map();
  for (const o of olds) {
    const n = pairs.get(o);
    if (!n) { changed.push({网络:o.name,状态:'删除',加:[],减:o.pins.map(show)}); continue; }
    name.set(o.name,n.name);
    const 加 = n.pins.filter(p=>!o.pins.includes(p)), 减 = o.pins.filter(p=>!n.pins.includes(p)).map(show);
    if (!加.length && !减.length) same.set(o.name,n.name);
    else {
      if (!减.length) grown.set(o.name,n.name);
      changed.push({网络:n.name,...(o.name!==n.name && {旧名:o.name}),状态:'改动',加,减});
    }
  }
  for (const n of news) if (!used.has(n)) changed.push({网络:n.name,状态:'新增',加:n.pins,减:[]});
  return {changed,same,grown,name,renamed:[...name].filter(([a,b])=>a!==b).map(([旧,新])=>({旧,新}))};
}

function compareParts(before,after,{from,to,olds}) {
  const out = {新增:[],删除:before.parts.filter(p=>!to.has(p.位号)).map(p=>p.位号),改名:[],换值:[],换型号:[],换封装:[]};
  const refit = new Set();
  for (const p of after.parts) {
    const ref = p.位号, old = olds.get(from.get(ref));
    if (!old) { out.新增.push(ref); continue; }
    if (old.位号!==ref) out.改名.push({旧:old.位号,新:ref});
    if ((old.值||'')!==(p.值||'')) out.换值.push({位号:ref,旧:old.值||'空',新:p.值||'空'});
    if (old.名称!==p.名称) out.换型号.push({位号:ref,旧:old.名称,新:p.名称});
    const moved = pads(old)!==pads(p);
    if (moved) refit.add(ref);
    if (moved || old.封装!==p.封装) out.换封装.push({位号:ref,旧:old.封装,新:p.封装,焊盘:moved ? '变了' : '没变'});
  }
  return {out,refit};
}

// ---------------------------------------------------------------- 沿用
const designPlace = (design,ref) => {
  const p = design?.pcb?.place?.[ref];
  return p && {x:p[0],y:p[1],rot:(p[2]||0)%360,side:design.meta?.wishboard?.bottomParts?.[ref] ? 'bottom' : 'top'};
};
function placeRows(dir,state,design,after,from) {
  const saved = new Map(read(path.join(dir,'placement.json'),[]).map(r=>[r.ref,r])), skewed = [];
  const locked = new Set((design?.parts||[]).filter(p=>p.locked).map(p=>p.id));
  const rows = after.parts.map(({位号:ref})=>{
    const was = from.get(ref), empty = {ref,x:null,y:null,rot:null,side:null};
    if (!was) return empty;
    const old = saved.get(was), p = designPlace(design,was);
    // 走到布线后，器件以当前布线版本里的位置为准；退回改过摆放的，以摆放为准。
    let row = p && (state.已有PCB || state.当前>=4) ? {...old,...p,ref} : old ? {...old,ref} : empty;
    if (state.已有PCB && locked.has(was)) row = {...row,locked:true};
    if (Number.isFinite(row.rot)) {
      const rot = Math.round(row.rot/90)*90;
      if (!near(row.rot,rot)) skewed.push(ref);
      row.rot = ((rot%360)+360)%360;
    }
    return row;
  });
  return {rows,skewed};
}

// 内层跟着网络改名；整层铺的网络没有了就空着，在第 1 步重选。
function innerOf(board,name) {
  if (copperLayers(board).length===2) return {};
  const inner = Object.fromEntries([...innerPlan(board)].map(([id,x])=>[id,{...x,net:name.get(x.net) ?? null}]));
  return layerFields({layers:4,inner});
}
function boardOf(dir,state,design,after,name) {
  if (!state.已有PCB) {
    const b = read(path.join(dir,'板子.json'));
    return {...b,...innerOf(boardLayers(b),name)};
  }
  if (design.meta?.wishboard?.import?.outlinePolygon) throw Error('暂不支持非矩形板框的板子改原理图，请先在嘉立创里改成矩形板框');
  const used = new Set(after.parts.map(p=>p.位号));
  let n = 100;
  const holes = (design.meta?.wishboard?.import?.mountingHoles||[]).map(h=>{
    do n++; while (used.has('H'+n));
    return {ref:'H'+n,at:h.at,drill:h.drill,pad:h.diameter};
  });
  const board = {...after.board,...boardFile(design.board),...innerOf(design.board,name),圆角:design.meta?.layout?.board?.cornerRadius ?? 0,安装孔:holes,
    规则:{...after.board.规则,...design.pcb?.rules}};
  delete board.孔参数;
  if (!holes.length) board.无需安装孔 = true;
  board.安装孔 = frame({board}).holes;
  return board;
}

const viaOrTrack = label => /^(track|via) (\d+)/.exec(label || '');
const errorKey = e => [e.code,Math.round(e.at?.[0]),Math.round(e.at?.[1]),e.distance].join();
// 走线原样放回新摆放里检查；撞上别的铜的网络也要重布。before 是原来就有的问题，不算这次造成的。
function dropConflicts(data,rows,routes,before,drop) {
  const known = new Set(before.map(errorKey));
  for (;;) {
    const {ex} = positionedFrame(data,rows);
    Object.assign(ex.design.pcb,structuredClone(routes));
    const bad = new Set();
    for (const e of runDrcLite(ex.design,ex.geometry).errors) {
      if (known.has(errorKey(e))) continue;
      for (const label of [e.a,e.b]) {
        const m = viaOrTrack(label);
        if (m) { bad.add(routes[m[1]==='via' ? 'vias' : 'tracks'][m[2]].net); break; }
      }
    }
    if (!bad.size) return ex;
    for (const net of bad) drop(net);
    for (const k of ['tracks','vias']) routes[k] = routes[k].filter(t=>!bad.has(t.net));
  }
}

function carryRoutes({design,geometry,data,rows,same,name,refit,from,skewed}) {
  const byRef = new Map(rows.map(r=>[r.ref,r])), redo = new Map(), kept = new Map();
  const newPins = new Map(data.nets.map(n=>[n.网络,n.引脚]));
  let loose = 0;
  for (const net of new Set([...design.pcb.tracks||[],...design.pcb.vias||[]].map(t=>t.net))) {
    if (!net) continue;
    const now = same.get(net);
    if (!now) { redo.set(name.get(net) ?? net,name.has(net) ? '连接变了' : '网络没有了'); continue; }
    const refs = [...new Set(newPins.get(now).map(pinRef))].filter(r=>from.has(r));
    const bad = refs.filter(r=>refit.has(r)), off = refs.filter(r=>skewed.includes(r) || !samePlace(byRef.get(r),designPlace(design,from.get(r))));
    if (bad.length) redo.set(now,bad.join('、')+' 换了封装');
    else if (off.length) redo.set(now,off.slice(0,4).join('、')+' 的位置和布线时不同');
    else kept.set(net,now);
  }
  const take = list => (list||[]).flatMap(t=>{
    if (!t.net) loose++;
    return kept.has(t.net) ? [{...structuredClone(t),net:kept.get(t.net)}] : [];
  });
  const routes = {tracks:take(design.pcb.tracks),vias:take(design.pcb.vias)};
  const ex = dropConflicts(data,rows,routes,runDrcLite(design,geometry).errors,net=>redo.set(net,'和改动后的器件或板框靠得太近'));
  return {routes,redo,loose,ex};
}

// 新器件摆进来或挪动旧器件后再布线，先用它把不再合适的网络去掉。
export function refreshRoutes(dir) {
  const file = path.join(dir,ROUTES), routes = read(file);
  if (!routes?.摆放) return [];
  const data = load(dir), rows = read(path.join(dir,'placement.json'));
  const by = new Map(rows.map(r=>[r.ref,r])), gone = new Set();
  for (const n of data.nets) if (n.引脚.some(pin=>routes.摆放[pinRef(pin)] && !samePlace(by.get(pinRef(pin)),routes.摆放[pinRef(pin)]))) gone.add(n.网络);
  const next = {tracks:routes.tracks.filter(t=>!gone.has(t.net)),vias:routes.vias.filter(t=>!gone.has(t.net))};
  dropConflicts(data,rows,next,[],net=>gone.add(net));
  const had = new Set([...routes.tracks,...routes.vias].map(t=>t.net)), dropped = [...gone].filter(n=>had.has(n));
  if (dropped.length) save(file,{...next,摆放:routes.摆放});
  return dropped;
}

function carryPlan(dir,same,redo) {
  const plan = read(path.join(dir,'route-plan.json'));
  if (!plan) return {lost:[]};
  const lost = [], ok = net => same.has(net) && !redo.has(same.get(net));
  const out = structuredClone(plan);
  out.locks = (plan.locks||[]).flatMap(l=>{
    const nets = l.nets || [l.net];
    lost.push(...nets.filter(n=>!ok(n)));
    const left = nets.filter(ok).map(n=>same.get(n));
    if (!left.length) return [];
    return [l.nets ? {...l,nets:left} : {...l,net:left[0]}];
  });
  for (const k of ['nets','chains']) if (plan[k]) out[k] = plan[k].filter(x=>ok(x.net)).map(x=>({...x,net:same.get(x.net)}));
  return {plan:out,lost};
}

// 用户选过的归属按小组记在一个成员名下。展开到全组，那个成员删掉后其余成员仍保留选择。
function carryChoices(groups,to) {
  const picked = groups?.选择 || {}, out = {};
  const units = [...(groups?.分组||[]).flatMap(g=>g.小组),...(groups?.独立小组||[])]
    .map(u=>u.成员.map(m=>m.位号 ?? m));
  for (const [id,target] of Object.entries(picked)) {
    const goal = ['独立','不计'].includes(target) ? target : to.get(target);
    if (!goal) continue;
    for (const ref of units.find(u=>u.includes(id)) || [id]) if (to.has(ref)) out[to.get(ref)] = goal;
  }
  return out;
}
export function carryRoles(old,name) {
  const out = Object.create(null);
  for (const [n,e] of Object.entries(old||{})) if (['AI','作者'].includes(e.来源) && name.has(n)) out[name.get(n)] = e;
  return out;
}

function lostItems(pcb,design) {
  const plan = innerPlan(design), pourNet = new Map((design.meta?.wishboard?.import?.pours || []).map(p=>[p.id,p.net]));
  const carried = p => plan.get(p.layer)?.net && plan.get(p.layer).net===(pourNet.get(p.id) ?? p.net);
  const n = {'丝印文字':pcb.strings.length,'图形':liveRecords(pcb.doc,'IMAGE').length+pcb.polys.filter(p=>p!==pcb.outlineRec).length,'填充块和圆弧线':pcb.fills.length,
    '泪滴':pcb.teardrops.length,'手画的禁止区':pcb.regions.length,
    '非地铺铜':pcb.pours.filter(p=>!carried(p) && design.powers?.[p.net]!=='down' && !/GND/i.test(p.net)).length,
    '两面以外的走线':pcb.segs.filter(s=>!pcb.copper.includes(s.layer)).length};
  return Object.entries(n).filter(([,v])=>v).map(([k,v])=>k+' '+v+' 处');
}

// ---------------------------------------------------------------- 进度
function setProgress(stage,state,limit) {
  const p = {...state,...initial(false),初始摆放:createHash('sha256').update(fs.readFileSync(path.join(stage,'placement.json'))).digest('hex')};
  delete p.已有PCB; p.已有PCB = false;
  const mains = new Set(read(path.join(stage,'分组.json')).主件);
  // 第 2 步的检查把独立小组的首件也算主件。只差小件时直接到第 3 步。
  const onlySmall = check => check.n===2 && check.items.every(i=>i.ok || i.detail.split('、').every(ref=>!mains.has(ref)));
  let n = 1;
  for (; n<=4; n++) {
    const check = inspect(stage,n);
    if (n===limit || n===4 || !(check.ok || onlySmall(check))) break;
    const old = state.步骤[n-1];
    p.步骤[n-1] = old.状态==='已过关' ? {...old,改图后复查:new Date().toISOString()} : {名称:names[n-1],状态:'已过关',
      过关时间:new Date().toISOString(),确认人:'改图检查',检查摘要:check.items.filter(i=>i.ok && !i.advice).map(i=>i.label+'：通过')};
  }
  p.当前 = n;
  p.步骤[n-1] = {名称:names[n-1],状态:'进行中'};
  save(path.join(stage,'进度.json'),p);
  return n;
}

// ---------------------------------------------------------------- 报告
const list = (a,n=20) => a.slice(0,n).join('、')+(a.length>n ? ' 等 '+a.length+' 个' : '');
function reportText(r) {
  const lines = ['# 改图报告','',r.概要,'','## 变了什么',''];
  const say = (title,items,n) => { if (items.length) lines.push('- '+title+'：'+list(items,n)); };
  const c = r.器件;
  say('新增器件',c.新增); say('删除器件',c.删除);
  say('改了位号',c.改名.map(x=>x.旧+' → '+x.新));
  say('换值',c.换值.map(x=>x.位号+'（'+x.旧+' → '+x.新+'）'));
  say('换型号',c.换型号.map(x=>x.位号+'（'+x.旧+' → '+x.新+'）'));
  say('换封装，位置没动，请核对放不放得下',c.换封装.map(x=>x.位号+'（'+x.旧+' → '+x.新+(x.焊盘==='没变' ? '，焊盘没变' : '')+'）'));
  for (const n of r.网络.slice(0,30)) lines.push('- '+(n.状态==='改动' ? '网络 ' : n.状态+'网络 ')+n.网络+
    (n.旧名 ? '（原名 '+n.旧名+'）' : '')+'：'+[n.加.length && '接上 '+list(n.加,12),n.减.length && '断开 '+list(n.减,12)].filter(Boolean).join('；'));
  if (r.网络.length>30) lines.push('- 另有 '+(r.网络.length-30)+' 个网络有变化');
  say('只改了名字的网络',r.网络改名.map(x=>x.旧+' → '+x.新));
  if (lines.at(-1)==='') lines.push('- 器件和连接都没有变化');
  lines.push('','## 保留了什么','','- 板框、安装孔、布线规则和板名','- '+r.保留摆放+' 个器件的位置、方向和正反面',
    '- 你和 AI 定过的分组、关键网络');
  if (r.走线) lines.push('- '+r.走线.沿用网络+' 个网络的走线原样保留：'+r.走线.沿用走线+' 条线、'+r.走线.沿用过孔+' 个过孔');
  const redo = r.走线?.重布 || [];
  if (redo.length || r.走线?.只补线.length || r.没摆.length || r.待处理.length || r.失效锁.length || r.角度.length || r.丢失.length || r.走线?.无网络) {
    lines.push('','## 要重做或核对的','');
    say('还没摆的器件',r.没摆);
    say('待确认的归属和网络',r.待处理);
    say('只补线的网络，原来的线不动，接上新引脚就行',r.走线?.只补线 || [],30);
    say('要重新布线的网络',redo.map(x=>x.网络+'（'+x.原因+'）'),30);
    if (r.失效锁.length) lines.push('- **原来锁定的网络受影响，锁定已解除，走线要重画**：'+r.失效锁.join('、'));
    say('原来不是 90° 整倍，已转到最近的直角，请核对',r.角度);
    if (r.走线?.无网络) lines.push('- 没有网络的铜线 '+r.走线.无网络+' 条没有带过来');
    if (r.丢失.length) lines.push('- 原 PCB 里这些内容不会带过来，需要的话交付后在嘉立创里补：'+r.丢失.join('、'));
  }
  lines.push(...r.提醒.map(s=>'- 提醒：'+s),'','## 下一步','','- '+r.下一步,'- 改图前的全部文件在 '+r.旧文件+'/ 里，想回到以前可以找回来。','');
  return lines.join('\n');
}
function nextStep(n,r) {
  const redo = r.走线?.重布.length;
  if (n===1) return '在第 1 步“看懂电路”确认：'+list(r.待处理,8)+'。之后按顺序往下走。';
  if (n===2) return r.没摆.length ? '在第 2 步“模块落位”摆放：'+list(r.没摆,8)+'。旧器件不用动。' : '在第 2 步“模块落位”核对标红的主件。';
  if (n===3) return r.没摆.length ? '在第 3 步“小件就位”摆放：'+list(r.没摆,8)+'。旧器件不用动。' : '在第 3 步“小件就位”核对标红的器件。';
  if (!r.走线) return '摆放不用动，在第 4 步开始布线。';
  return redo || r.未通.length ? '在第 4 步“模块互连”补通剩下的 '+Math.max(r.未通.length,1)+' 个网络，其余走线不用动。' : '布线仍然全通，在第 4 步看一眼就可以继续到第 5 步检查交付。';
}

// ---------------------------------------------------------------- 主流程
// sch/ 是原理图各版和它的消息队列，不属于某一版板子。
const keepHere = name => name==='ui' || name==='sch' || /^改图前-\d+$/.test(name) || name.endsWith('.lock') || name.startsWith('.改图-');
// 看板的消息和对话留着；摆放的撤销记录和旧方案里是改图前的器件，跟着旧文件走。
const staleUi = ['place-history.json','proposals.json','proposals'];

function busy(dir) {
  for (const f of ['review/review.json','终审报告.json','placement.json','网络.json','review/manual.json']) {
    const lock = path.join(dir,f+'.lock');
    let owner;
    try { owner = JSON.parse(fs.readFileSync(lock,'utf8')); } catch { continue; }
    if (alive(owner?.pid)) throw Error('这块板正在布线、检查或保存，等它做完再改原理图');
  }
}

// 这些属于某一版板子，留在原处会和新内容混在一起；其余（临时工程、AI 的草稿、交付文件夹）被别的程序打开时可以不挪。
const ofBoard = new Set(['review','摆放历史','进度.json','placement.json','板子.json','器件.json','网络.json','原始网络.json','原理图位置.json','分组.json','分组.md','模块.json',
  '电路要点.json','电路要点.md','design.json','geometry.json','original.epro2','终审报告.json','终审报告.md','终审整板.svg','改图报告.md',ROUTES,'笔记.md']);
const inUse = e => ['EPERM','EBUSY','EACCES'].includes(e.code);

// 先挪旧的，再放新的。每一步都记下来，出错时倒着还原。返回被占用而留在原处的名字。
function swap(dir,stage,archive) {
  const left = [], fresh = new Set(fs.readdirSync(stage));
  const done = [], move = (a,b) => { fs.mkdirSync(path.dirname(b),{recursive:true}); fs.renameSync(a,b); done.push([a,b]); };
  fs.mkdirSync(archive);
  try {
    for (const name of fs.readdirSync(dir)) if (!keepHere(name)) {
      try { move(path.join(dir,name),path.join(archive,name)); }
      catch (e) { if (!inUse(e) || ofBoard.has(name) || fresh.has(name)) throw e; left.push(name); }
    }
    for (const name of staleUi) if (fs.existsSync(path.join(dir,'ui',name))) move(path.join(dir,'ui',name),path.join(archive,'ui',name));
    for (const name of fresh) move(path.join(stage,name),path.join(dir,name));
    return left;
  } catch (e) {
    for (const [a,b] of done.reverse()) fs.renameSync(b,a);
    fs.rmSync(archive,{recursive:true,force:true});
    if (inUse(e)) throw Error('有程序正占用板目录里的文件（'+path.basename(e.path||'')+'），关掉后再试。原来的文件没有变');
    throw e;
  }
}

// AI 自己写的交接说明、试摆结果和脚本，下一轮还要用：存档里留一份，原处也放一份。看板生成的不放回。
function keepNotes(dir,archive) {
  for (const e of fs.readdirSync(archive,{withFileTypes:true})) {
    const from = path.join(archive,e.name), to = path.join(dir,e.name);
    if (!e.isFile() || ofBoard.has(e.name) || !/\.(md|json|txt|csv|m?js|py)$/i.test(e.name) || fs.existsSync(to) || fs.statSync(from).size>3*1024**2) continue;
    try { fs.copyFileSync(from,to,fs.constants.COPYFILE_EXCL); } catch { /* 放不回也不影响这块板，存档里有 */ }
  }
}

/**
 * 用改过原理图的 .epro2 更新板目录。返回 { report, step, text }；出错时板目录保持原样。
 * keepGrown：只多接了引脚的网络（例如给 GND 加一颗电容）沿用旧铜，只补新引脚的线；false 则整条重布。
 */
export function revise(dir,bytes,{board,keepGrown=true}={}) {
  dir = path.resolve(dir);
  if (!Buffer.isBuffer(bytes)) throw Error('需要 .epro2 文件内容');
  const state = progress(dir);
  board ??= boardName(dir,state);
  return lockedSync(path.join(dir,'进度.json'),()=>{
    busy(dir);
    const old = currentBoard(dir);
    if (old.draft) throw Error('看板还有没保存的手动修改，请先保存或撤销，再改原理图');
    const project = onlyBoard(openProject(bytes),board);
    if (project.board) state.原工程板名 = project.board;
    if (project.parseErrors.length) throw Error('新工程读不完整：'+project.parseErrors[0]);
    const before = oldSide(dir,state,board), after = schematic(project);
    const refs = after.parts.map(p=>p.位号), ids = refs.map(r=>after.uid.get(r));
    const twice = refs.filter((r,i)=>refs.indexOf(r)!==i);
    if (twice.length) throw Error('位号重复：'+[...new Set(twice)].join('、')+'。请在原理图里改开');
    const noId = refs.filter((r,i)=>!ids[i] || ids.indexOf(ids[i])!==i);
    if (noId.length) throw Error(list(noId)+' 的 Unique ID 缺少或重复，交付时对不上器件。请在嘉立创里删掉重放，或保存一次再导出');

    const match = matchParts(before,after), {from,to} = match;
    const {out:器件,refit} = compareParts(before,after,match);
    const nets = matchNets(before,after,to);
    const same = keepGrown ? new Map([...nets.same,...nets.grown]) : nets.same;
    const {rows,skewed} = placeRows(dir,state,old.design,after,from);
    const no = 1+Math.max(0,...fs.readdirSync(dir).map(n=>+(/^改图前-(\d+)$/.exec(n)?.[1] || 0)));
    const stage = fs.mkdtempSync(path.join(dir,'.改图-'));
    const put = (name,value) => save(path.join(stage,name+'.json'),Buffer.from(json(value)));
    try {
      const clean = blankPcb(bytes,project.board);
      put('器件',after.parts);
      put('板子',boardOf(dir,state,old.design,after,nets.name));
      put('原理图位置',after.positions);
      const raw = after.nets.map(n=>({...n,类型:({up:'电源',down:'地'})[after.symbols[n.网络]] || '信号'}));
      put('原始网络',raw); put('网络',raw); put('placement',rows);
      put('分组',{选择:carryChoices(read(path.join(dir,'分组.json')),to)});
      put('电路要点',{网络:carryRoles(read(path.join(dir,'电路要点.json'))?.网络,nets.name)});
      const modules = read(path.join(dir,'模块.json'),[]).filter(m=>to.has(m.主件))
        .map(m=>({...m,主件:to.get(m.主件),成员:m.成员.filter(r=>to.has(r)).map(r=>to.get(r))}));
      if (modules.length) put('模块',modules);
      updateNets(stage);
      save(path.join(stage,'original.epro2'),clean);

      const data = load(stage);
      const report = {概要:'',器件,网络:nets.changed,网络改名:nets.renamed,保留摆放:rows.filter(located).length,
        没摆:rows.filter(r=>!located(r)).map(r=>r.ref),角度:skewed,待处理:Object.values(read(path.join(stage,'电路要点.json')).未处理).flat(),
        走线:null,未通:[],失效锁:[],丢失:state.已有PCB ? lostItems(before.pcb,old.design) : [],提醒:[],旧文件:'改图前-'+no};
      let carried;
      if (old.design && old.geometry && (old.design.pcb?.tracks?.length || old.design.pcb?.vias?.length)) {
        carried = carryRoutes({design:old.design,geometry:old.geometry,data,rows,same,name:nets.name,refit,from,skewed});
        const {routes,redo,loose} = carried;
        const place = Object.fromEntries(rows.filter(located).map(({ref,x,y,rot,side})=>[ref,{x,y,rot,side}]));
        save(path.join(stage,ROUTES),{...routes,摆放:place});
        report.走线 = {沿用网络:new Set([...routes.tracks,...routes.vias].map(t=>t.net)).size,沿用走线:routes.tracks.length,沿用过孔:routes.vias.length,
          重布:[...redo].map(([网络,原因])=>({网络,原因})),
          只补线:keepGrown ? [...nets.grown.values()].filter(n=>!redo.has(n) && [...routes.tracks,...routes.vias].some(t=>t.net===n)) : [],无网络:loose};
      }
      // 锁住却没有铜的网络，布线器会当成“保持原样”而一直不布，所以受影响的锁必须解除。
      const {plan,lost} = carryPlan(dir,same,carried?.redo ?? new Map());
      report.失效锁 = lost;
      if (plan) save(path.join(stage,'route-plan.json'),plan);
      if (!state.已有PCB && clean!==bytes) report.提醒.push('新工程里的 PCB 内容没有采用，摆放和走线以这块板为准');
      if (old.stale) report.提醒.push('改图前板框或安装孔已改过，还没重新布线，请核对沿用的走线');

      const limit = state.已有PCB ? 4 : Math.min(state.当前,4);
      save(path.join(stage,'进度.json'),{...state,...initial(false)});
      let n = setProgress(stage,state,limit);
      if (n===4 && carried) {
        const {design,geometry} = carried.ex;
        design.pcb.mode = 'routed';
        design.meta.wishboard.trunks = boardTrunks(stage);
        writeProvenance(design,design.pcb.tracks.map(()=>'model'),design.pcb.vias.map(()=>'model'));
        report.未通 = connectivity(design,geometry).unconnected;
        const review = path.join(stage,'review');
        initReviewFromRouted({reviewDir:review,designObj:design,geometryObj:geometry,planDoc:lockedNets(plan).size ? boardPlan(stage) : null});
        const file = path.join(review,'review.json'), r = read(file);
        r.versions.v0.goal = '改图后沿用的走线'+(report.未通.length ? '（还差 '+report.未通.length+' 个网络）' : '');
        save(file,r);
      }
      const counts = [['新增',器件.新增],['删除',器件.删除],['改位号',器件.改名],['换值',器件.换值],['换型号',器件.换型号],['换封装',器件.换封装]]
        .filter(([,a])=>a.length).map(([k,a])=>k+' '+a.length+' 个器件');
      report.概要 = '原理图第 '+no+' 次修改已接到这块板上。'+(counts.join('，') || '器件没有变')+'；'+
        (nets.changed.length ? nets.changed.length+' 个网络的连接有变化' : '连接没有变')+'。从第 '+n+' 步“'+names[n-1]+'”接着做。';
      report.下一步 = nextStep(n,report);
      save(path.join(stage,'改图报告.md'),Buffer.from(reportText(report)));
      const note = path.join(dir,'笔记.md');
      const notes = fs.existsSync(note) ? fs.readFileSync(note,'utf8') : '# 板子笔记\n\n用户的要求一直有效，后面的覆盖前面的。\n\n';
      save(path.join(stage,'笔记.md'),Buffer.from(notes.replace(/\n*$/,'\n')+(fs.existsSync(note) ? '' : '\n')+
        '- 原理图已改（第 '+no+' 次）：'+report.概要.replace(/^[^。]*。/,'')+'详见改图报告.md'+
        (carried ? '。第 4 步用 wish route review start --place <板目录> --from '+ROUTES+' --tool 补通其余网络，沿用的线不用重画' : '')+'\n'));
      recordSource(stage,path.join(dir,'original.epro2'),clean);
      const left = swap(dir,stage,path.join(dir,report.旧文件));
      keepNotes(dir,path.join(dir,report.旧文件));
      if (left.length) {
        report.提醒.push(left.join('、')+' 正被别的程序打开，留在原处，不影响这块板');
        save(path.join(dir,'改图报告.md'),Buffer.from(reportText(report)));
      }
      return {report,step:n,text:reportText(report)};
    } finally { fs.rmSync(stage,{recursive:true,force:true}); }
  });
}
