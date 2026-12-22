import * as G from '../geom/index.js';
import { edges,end } from './edges.js';
import { mirror } from '../exam/placement.js';
import { partClearance,spacingViolation } from '../lint/dfm.js';
import { CRYSTAL_LIMIT,ZONE_MARGIN,LOAD_TOLERANCE,DECOUPLING_TARGET } from '../lint/zones.js';
import { crystalClearance } from '../lint/signal.js';
import { pairs,pin,capacitance,natural,lanes,blocks,supply } from './links.js';

const snap = x => Math.round(x/5)*5;
const up = x => Math.ceil(x/5)*5;

const angles = [0,90,180,270];
export const through = p => p.焊盘.some(q => q.layer === 12 || q.hole > 0);
const sides = (s,p,root) => through(p) ? ['top'] : s.side ? [s.side] : [root.row.side,root.row.side === 'top' ? 'bottom' : 'top'];
const shift = (r,x,y) => ({x1:r.x1+x,y1:r.y1+y,x2:r.x2+x,y2:r.y2+y});

// 每种封装、角度、板面只变换一次。候选只移动占位框；落位后才展开焊盘。
function local(s,id,rot,side) {
  const key = `${id}:${rot}:${side}`;
  if (s.cache.has(key)) return s.cache.get(key);
  const p = s.parts.get(id), back = side === 'bottom';
  const box = r => G.placeRect([0,0,rot],back ? mirror(r) : r);
  const pads = p.焊盘.map(q => ({ref:id,num:String(q.num),net:q.net,
    at:G.rotate(back ? -q.at[0] : q.at[0],q.at[1],rot),
    layers:q.layer === 12 || q.hole > 0 ? [1,2] : [(q.layer === 2) !== back ? 2 : 1]}));
  const o = {id,kind:s.ctx.parts.get(id).kind,bbox:box(p.占位框),body:box(p.本体框),pads,rot,side};
  s.cache.set(key,o);
  return o;
}
export function placed(s,row) {
  const {ref,x,y,rot,side} = row, o = local(s,ref,rot,side);
  return {...o,row,bbox:shift(o.bbox,x,y),body:shift(o.body,x,y),
    pads:o.pads.map(q => ({...q,at:[q.at[0]+x,q.at[1]+y]}))};
}
const point = (e,n,t) => e.i ? [t,e.sign*n] : [e.sign*n,t];
const normal = (e,at) => e.sign*at[e.i];

const extent = (o,e) => end(o.bbox,e.i,e.sign);
const inner = (o,e) => end(o.bbox,e.i,-e.sign);
const span = (o,j) => end(o.bbox,j,1)+end(o.bbox,j,-1);
function* offsets(max) {
  yield 0;
  for (let d=5;d<=max;d+=5) { yield -d; yield d; }
}
function fit(s,o,extra=[]) {
  const {width:w,height:h,圆角:r,规则:{edgeClearance:m}} = s.board;
  const other = [...s.fixed.values(),...s.holes,...extra].filter(p => p.id !== o.id);
  const near = other.map(p => [p,partClearance(o,p),[o,p].some(x => ['crystal','inductor'].includes(x.kind))]);
  const zones = other.filter(p => p.kind === 'crystal').filter(x => {
    const z = crystalClearance(x,[o],s.ctx);
    return !z.loadCaps.length && !z.ics.length;
  }).map(x => G.expandRect(x.bbox,s.clearance));
  return (x,y) => {
    const b = shift(o.bbox,x,y);
    if (b.x1<m || b.x2>w-m || b.y1<m || b.y2>h-m || G.rectCornerDistance(b,w,h,r)<m) return false;
    if (s.board.安装孔.some(h => G.pointRectDist(h.at,b)<h.r)) return false;
    for (const [p,limit,zone] of near) {
      if (limit && spacingViolation({bbox:b},p,limit)) return false;
      if (zone && G.rectsOverlap(G.expandRect(b,ZONE_MARGIN),p.bbox)) return false;
    }
    // 只对非负载、非所接 IC 检查跨面净空。
    if (zones.some(z => G.rectsOverlap(z,b))) return false;
    return true;
  };
}
function put(s,o,[x,y],link,row,mode,edge) {
  const ref = o.id, r = {ref,x,y,rot:o.rot,side:o.side};
  s.fixed.set(ref,placed(s,r));
  s.items.push({...r,target:link && pin(link.b),pad:link && pin(link.a),row,mode,edge:edge?.name});
}
function fail(s,id,reason) {
  const face = through(s.parts.get(id)) || s.side === 'top' ? '正面' : s.side === 'bottom' ? '背面' : '两面';
  s.reasons.set(id,reason || `${face}无合法位置（器件间距 WL-DFM-001、晶振净空 WL-SIG-002、板边或槽位不足）`);
}
function orient(s,id,side,e,link,tangent,dir=1) {
  const axis = tangent ? e.j : e.i, sign = tangent ? dir : e.sign;
  const score = o => {
    const pad = o.pads.find(q => pin(q) === pin(link.a));
    return sign*(pad.at[axis]-G.rectCenter(o.bbox)[axis]);
  };
  return angles.map(a => local(s,id,a,side)).sort((a,b) => score(a)-score(b))[0];
}

// 晶振与成对负载联合占位。优先沿边放晶振；狭窄时允许转为径向，仍保持负载镜像。
function clock(s,unit,root,todo) {
  const id = unit.核心, p = s.parts.get(id), init = local(s,id,0,'top');
  const links = pairs(s.ctx,init,[root]).filter(l => !l.rank);
  if (!links.length) return;
  const center = [0,1].map(i => links.reduce((a,l) => a+l.b.at[i],0)/links.length);
  const e = edges(s,root,center)[0], old = s.fixed.get(id);
  const loads = unit.ids.filter(k => k !== id && todo.has(k)).map(k => {
    const l = pairs(s.ctx,local(s,k,0,'top'),[root]).find(a => !a.rank && (!s.targets[k] || pin(a.b)===s.targets[k]));
    return l && {id:k,link:l};
  }).filter(Boolean).sort((a,b) => a.link.b.at[e.j]-b.link.b.at[e.j]);
  let best;
  for (const side of sides(s,p,root)) {
    const loadRow = tangent => loads.map(({id,link},i) => {
      const o = orient(s,id,through(s.parts.get(id))?'top':side,e,link,tangent,i?1:-1);
      return {o,link,fits:fit(s,o)};
    });
    const cs = loadRow(true), radial = loadRow(false);
    const rowCenter = row => up(extent(root,e)+Math.max(20,...row.map(c => inner(c.o,e)+20)));
    const cN = rowCenter(cs);
    const gap = up(Math.max(0,...cs.map(c => span(c.o,e.j)/2+6)));
    const start = Math.max(extent(root,e)+ZONE_MARGIN,cN+Math.max(...cs.map(c => extent(c.o,e)+ZONE_MARGIN)));
    for (const rot of angles) {
      const x = local(s,id,rot,side), fits = fit(s,x);
      if (!todo.has(id) && (!old || old.rot !== rot || old.side !== side)) continue;
      const zone = crystalClearance(x,[...s.fixed.values(),...s.holes].filter(q => q.id !== id),s.ctx);
      // 直插外壳过宽时，成对负载也可对称地分居外壳两端，仍在芯片与晶振中心之间。
      const min = up((cs.length===2 ? extent(root,e)+ZONE_MARGIN : start)+inner(x,e));
      const n0 = todo.has(id) ? min : normal(e,[old.row.x,old.row.y]);
      for (let n=n0;n<=n0+(todo.has(id)?150:0);n+=5) {
        if (n-normal(e,center)>CRYSTAL_LIMIT+50) break;
        for (const dt of offsets(todo.has(id)?CRYSTAL_LIMIT:0)) {
          const t = todo.has(id) ? snap(center[e.j])+dt : [old.row.x,old.row.y][e.j];
          const at = point(e,n,t), dist = Math.min(...links.map(l => G.dist(at,l.b.at)));
          if (dist>CRYSTAL_LIMIT || !fits(...at)) continue;
          const bad = zone.conflicts(shift(x.bbox,...at)).length;
          const legs = pairs(s.ctx,x,[root]).filter(l => !l.rank);
          // 径向晶振的两脚沿法线前后排列，不能只靠总线长判断极性。
          const tip = l => l.a.at.map((v,i) => v+at[i]);
          const length = l => G.dist(tip(l),l.b.at);
          const crossed = legs.some((l,i) => legs.slice(i+1).some(r => G.segmentsCrossProper(tip(l),l.b.at,tip(r),r.b.at)));
          const cost = bad*1e5 + Number(crossed)*1e4 + (n<start+inner(x,e)?1000:0) + legs.reduce((a,l) => a+length(l),0) + dist + Math.abs(dt);
          if (best && cost>=best.cost) continue;
          const between = n>=up(start+inner(x,e));
          const row = between ? cs : radial, centerN = between ? cN : rowCenter(row);
          const positions = row.map(({o,link,fits},i) => {
            const delta = between ? gap : up(span(x,e.j)/2+ZONE_MARGIN+Math.max(...row.map(c => span(c.o,e.j)/2)));
            const xy = point(e,centerN,snap(t+(i-(cs.length-1)/2)*2*delta));
            const signal = o.pads.find(q => pin(q) === pin(link.a)).at.map((v,j) => v+xy[j]);
            const leg = legs.find(l => l.net === link.net);
            return !G.rectsOverlap(G.expandRect(shift(x.bbox,...at),ZONE_MARGIN),shift(o.bbox,...xy)) && fits(...xy) && leg && G.dist(signal,link.b.at)<=length(leg)+LOAD_TOLERANCE && n>centerN ? xy : null;
          });
          if (positions.every(Boolean)) best = {cost,x,at,cs:row,between,positions,leg:s.targets[id] ? legs.find(l => pin(l.b)===s.targets[id]) : legs[0],bad};
        }
      }
    }
    if (best) break;
  }
  if (best) {
    if (todo.has(id)) put(s,best.x,best.at,best.leg,best.cs.length?2:1,span(best.x,e.j)>=span(best.x,e.i)?'切向':'径向',e);
    best.cs.forEach(({o,link},i) => put(s,o,best.positions[i],link,1,best.between?'切向对称':'径向对称',e));
    for (const c of best.cs) todo.delete(c.o.id);
  } else if (todo.has(id)) fail(s,id,`时钟脚所在边 ${CRYSTAL_LIMIT} mil 内无合法晶振及负载槽位`);
  todo.delete(id);
}

// 同一边按目标脚排队，先给每个脚一颗，再按容量向外分排。
function assign(s,unit,id,root,counts,variant,refs) {
  const p = local(s,id,0,'top');
  const anchors = [root,...unit.ids.filter(k => k!==id).map(k => s.fixed.get(k)).filter(Boolean)];
  let links = pairs(s.ctx,p,anchors);
  const target = s.targets[id];
  if (target) links = links.filter(l => pin(l.b)===target);
  if (unit.局部主件 && id!==unit.局部主件 && !target) {
    const own = links.filter(l => l.b.ref===unit.局部主件);
    if (own.length) links = own;
  }
  if (!links.length) return;
  const rank = links[0].rank;
  const direct = links.filter(l => l.rank===rank && l.b.ref===root.id);
  if (direct.length) links = direct;
  // 仅凭连通关系辨认支路，不把未确认的私网改成电源。
  const outside = n => s.ctx.partsOnNet(n).some(q => !refs.has(q.id));
  const branch = p.kind==='resistor' && p.pads.length===2 && links.find(l =>
    l.b.ref===root.id && l.rank!==2 && !outside(l.net) &&
    p.pads.some(q => supply(s.ctx,q.net) && outside(q.net)) &&
    (l.rank===1 || s.ctx.partsOnNet(l.net).some(q => q.kind==='capacitor')));
  let link = branch || links[0], first = branch ? 1 : 0;
  const cap = unit.类型==='去耦电容' || (p.kind==='capacitor' && !link.rank && !outside(link.net) &&
    p.pads.some(q => s.ctx.isGround(q.net)) && s.ctx.partsOnNet(link.net).filter(q => q.kind==='capacitor').length>1);
  if (cap) {
    const pins = links.filter(l => l.net===link.net && l.b.ref===link.b.ref).sort((a,b) => natural(pin(a.b),pin(b.b)));
    if (variant.reverse) pins.reverse();
    // 多边共享电源优先让开两侧都有信号出线的脚，减少把去耦夹在两条引线之间的情况。
    if (pins.length>2 && outside(link.net)) {
      const other = root.pads.filter(q => q.net && q.net!=='NC' && q.net!==link.net && !s.ctx.isGround(q.net));
      const room = l => Math.min(...other.map(q => G.dist(l.b.at,q.at)));
      pins.sort((a,b) => room(b)-room(a));
    }
    const count = l => counts.get(pin(l.b)) || 0;
    link = pins.sort((a,b) => count(a)-count(b))[0];
    first = Math.min(1,count(link));
  }
  const anchor = s.fixed.get(link.b.ref);
  const edge = edges(s,anchor,link.b.at)[0];
  // 串联电阻沿边出线时，外端朝组外同网焊盘的重心。上拉、下拉仍按径向。
  let exit;
  if (p.kind==='resistor' && p.pads.length===2 && (!link.rank || branch)) {
    const other = p.pads.find(q => q.net!==link.net)?.net;
    if (other && other!=='NC' && !s.ctx.isGround(other) && (branch || !supply(s.ctx,other))) {
      const out = [...s.fixed.values()].filter(o => !refs.has(o.id)).flatMap(o => o.pads.filter(q => q.net===other));
      if (out.length) exit = link.b.at.map((v,i) => out.reduce((sum,q) => sum+q.at[i]-v,0)/out.length);
    }
  }
  return {id,unit,link,first,anchor,edge,exit,cap,filter:!!branch,t:link.b.at[edge.j]};
}

// 不成排的支路：枚举与锚点四边相切的合法位置，先同面，再按焊盘距离取最近。
function nearby(s,{id,anchor,link},variant) {
  for (const side of sides(s,s.parts.get(id),anchor)) {
    let best;
    for (const e of edges(s,anchor,link.b.at)) {
      const o = orient(s,id,side,e,link,false), fits = fit(s,o);
      const pad = o.pads.find(q => pin(q)===pin(link.a));
      const n = up(extent(anchor,e)+partClearance(o,anchor)+variant.margin+inner(o,e));
      for (const d of offsets(300)) {
        const at = point(e,n,snap(link.b.at[e.j]-pad.at[e.j])+d);
        if (!fits(...at)) continue;
        const dist = G.dist(link.b.at,pad.at.map((x,i) => x+at[i]));
        if (!best || dist<best.dist) best = {dist,save:() => put(s,o,at,link,null,'未按槽位摆')};
        if (d>=0) break;
      }
    }
    if (best) return best;
  }
}

function search(s,plan,rows,channels,variant) {
  const {id,anchor,edge:e,link,t,first} = plan;
  const {cap} = plan;
  const prev = cap && s.items.findLast(r => r.target===pin(link.b) && s.fixed.get(r.ref).kind==='capacitor');
  const minRow = Math.max(first,prev ? 1 : 0);
  let best;
  for (const side of sides(s,s.parts.get(id),anchor)) {
    const back = !through(s.parts.get(id)) && side!==anchor.row.side;
    const key = `${anchor.id}:${e.name}:${side}`;
    const lines = rows.get(key) || [];
    const under = back && !through(s.parts.get(anchor.id)) && !s.side;
    let start = under ? normal(e,link.b.at)-20 : extent(anchor,e);
    for (let i=0;i<minRow+3;i++) {
      const line = lines[i];
      const tangent = plan.filter ? !!plan.exit?.[e.j] : line?.tangent ?? (plan.branch ? false : (plan.turn || variant.turn && i>first));
      const base = orient(s,id,side,e,link,tangent);
      const gap = i ? 15 : 20+(plan.rc ? 0 : variant.margin);
      const min = !i && !under ? plan.base : -Infinity;
      const n = plan.branch && !i ? up(plan.base) : line?.n ?? up(Math.max(start+gap+inner(base,e),min));
      start = plan.branch && line && !i ? Math.min(...line.slots.map(q => q.outer)) : Math.max(line?.outer ?? -Infinity,n+extent(base,e));
      if (i<minRow) continue;
      const reverse = tangent ? orient(s,id,side,e,link,true,-1) : base;
      const fits = fit(s,base), reversed = reverse===base ? fits : fit(s,reverse);
      const ordered = line?.slots || [];
      const aim = snap(plan.aim ?? t);
      // 外排若已被并联大件占满，沿同一支路试其侧面的切向余位。
      const levels = [n];
      if (plan.filter && line && i===1) {
        const inward = Math.max(...ordered.filter(q => q.t===t).map(q => q.inner));
        if (Number.isFinite(inward)) levels.push(snap(inward-15-extent(base,e)));
      }
      for (const level of levels) for (const d of offsets(300+Math.abs(aim-t))) {
        const u = aim+d, at = point(e,level,u);
        if (G.dist(at,link.b.at)>330 || ordered.some(q => q.t===t && first ? false : q.t<=t ? q.u>=u : q.u<=u)) continue;
        const flip = tangent && plan.exit?.[e.j] ? plan.exit[e.j]<0 : u<t;
        const o = flip ? reverse : base;
        if (!(flip ? reversed : fits)(...at)) continue;
        if (!i && plan.range && (u-end(o.bbox,e.j,-1)<plan.range[0] || u+end(o.bbox,e.j,1)>plan.range[1])) continue;
        const tip = o.pads.find(q => pin(q)===pin(link.a)).at.map((v,j) => v+at[j]);
        if (lines.some(row => row?.slots.some(q => G.segmentsCrossProper(q.pin,q.tip,link.b.at,tip)))) continue;
        if (cap) {
          const distance = q => G.dist(q.at.map((x,i) => x+at[i]),link.b.at);
          const ground = o.pads.find(q => s.ctx.isGround(q.net));
          const dist = distance(o.pads.find(q => pin(q)===pin(link.a)));
          if (ground && dist>=distance(ground)) continue;
          if (prev && dist<=G.dist(s.fixed.get(prev.ref).pads.find(q => pin(q)===prev.pad).at,link.b.at)) continue;
        }
        const box = shift(o.bbox,...at), hit = channels.filter(l => blocks({...o,bbox:box},l)).length;
        if (plan.filter && hit) continue;
        const center = o => G.rectCenter(G.rectOfPoints(o.pads.map(q => q.at)));
        const c = center(o);
        const near = o.pads.length===2 && s.items.some(r => {
          const prev = s.fixed.get(r.ref);
          return prev.pads.length===2 && G.rectGap(prev.bbox,box)<=150 && center(prev).some((x,i) => {
            const d = Math.abs(x-at[i]-c[i]);
            return d>.5 && d<=15;
          });
        });
        const cost = Math.abs(level-n)+hit*(variant.compact || plan.aligned ? 0 : 1e4)+Number(near)*1e6+i*140+Math.abs(d);
        if (!best || cost<best.cost) best = {o,at,cost,save() {
          lines[i] = {n,outer:Math.max(line?.outer ?? -Infinity,level+extent(o,e)),tangent:line?.tangent ?? tangent,slots:[...ordered,{t,u,tip,pin:link.b.at,inner:level-inner(o,e),outer:level+extent(o,e)}]};
          rows.set(key,lines);
          put(s,o,at,link,i+1,tangent?'切向':'径向',e);
        }};
        if ((!hit || variant.compact || plan.aligned) && !near) break;
      }
      if (best && best.cost<(i+1)*140) break;
      // 大封装中心焊盘：同面各排均够不到时，背面可在焊盘正下方起排。
      if (!line && back && i===0 && n-normal(e,link.b.at)>330) start = normal(e,link.b.at);
    }
    if (best) break;
  }
  return best;
}

// 等脚距的长排先整体沿边滑动，避免为绕一条通道把中间的件挤到队尾。
function alignRun(s,line,channels,variant) {
  if (line.length<3 || line[0].crowded || line.some(p => p.first)) return;
  const pitch = line[1].t-line[0].t, e = line[0].edge;
  if (line.some((p,i) => Math.abs(p.t-line[0].t-i*pitch)>.1)) return;
  const slots = line.map(p => {
    const side = sides(s,s.parts.get(p.id),p.anchor)[0];
    const o = orient(s,p.id,side,e,p.link,false);
    return {p,o,fits:fit(s,o)};
  });
  let best;
  for (const d of offsets(variant.compact ? 0 : Math.floor(pitch/2))) {
    const placed = slots.map(({p,o,fits}) => {
      const at = point(e,up(p.base),snap(p.t)+d);
      return fits(...at) && {...o,bbox:shift(o.bbox,...at)};
    });
    if (!placed.every(Boolean)) continue;
    const hit = channels.filter(l => placed.some(o => blocks(o,l))).length;
    if (!best || hit<best.hit) best = {hit,d};
  }
  if (best) {
    for (const p of line) { p.aim = p.t+best.d; p.aligned = true; }
    return;
  }
  // 单排通孔两侧同样近。首选侧放不下整排时，另试对侧，不能只翻一部分。
  const {anchor,link} = line[0];
  if (!variant.flip || !anchor.pads.every(q => q.layers.length===2 && Math.abs(q.at[e.i]-link.b.at[e.i])<.01)) return;
  const other = edges(s,anchor,link.b.at).find(q => q.i===e.i && q.sign!==e.sign && Math.abs(q.dist-e.dist)<.01);
  if (!other) return;
  const opposite = line.map(p => ({...p,edge:other,base:p.base-extent(anchor,e)+extent(anchor,other)}));
  alignRun(s,opposite,channels,{...variant,flip:false});
  if (opposite.every(p => p.aligned)) line.forEach((p,i) => Object.assign(p,opposite[i]));
}

// 以本边焊盘中心的投影为界，首排两端各留默认 100 mil（待校准）。
const ROW_OVERHANG = 100;
function splitRows(s,plans) {
  for (const p of plans) {
    const {anchor,edge:e} = p;
    const line = plans.filter(q => q.anchor===anchor && q.edge.name===e.name);
    if (line[0]!==p || line.length===1 || !['ic','connector'].includes(anchor.kind)) continue;
    const ts = anchor.pads.filter(q => edges(s,anchor,q.at)[0].name===e.name).map(q => q.at[e.j]);
    const range = [Math.min(...ts)-ROW_OVERHANG,Math.max(...ts)+ROW_OVERHANG];
    const width = q => span(orient(s,q.id,'top',e,q.link,false),e.j);
    const inner = line.filter(q => !q.first);
    let need = inner.reduce((v,q) => v+width(q)+12,-12);
    // 已分配外排的并联件不再挤占内排；仍溢出时先移宽件和大容量件。
    const priority = q => (q.link.rank===2 ? 2 : q.cap ? 1 : 0);
    for (const q of inner.sort((a,b) => priority(b)-priority(a) || width(b)-width(a) ||
      capacitance(s.parts.get(b.id).值)-capacitance(s.parts.get(a.id).值))) {
      if (need<=range[1]-range[0]) break;
      q.first = 1; need -= width(q)+12;
    }
    for (const q of line) q.range = range;
  }
}

function rowPlans(s,plans,variant,channels) {
  splitRows(s,plans);
  const edges = new Map();
  for (const p of plans) {
    const k = `${p.anchor.id}:${p.edge.name}:${p.first}`;
    if (!edges.has(k)) edges.set(k,[]);
    edges.get(k).push(p);
  }
  for (const line of edges.values()) {
    line.sort((a,b) => a.t-b.t || Number(a.filter)-Number(b.filter) ||
      capacitance(s.parts.get(a.id).值)-capacitance(s.parts.get(b.id).值) || natural(a.id,b.id));
    const {anchor,edge:e} = line[0];
    const parts = line.map(p => orient(s,p.id,'top',e,p.link,false));
    const pitch = up(Math.max(...parts.map(o => span(o,e.j)))+12);
    const lateral = line.some(p => p.exit && Math.abs(p.exit[e.j])>Math.abs(p.exit[e.i]));
    const crowded = line.some(p => p.unit.类型==='去耦电容' && plans.some(q => q.first>0 && q.anchor===p.anchor)) || line.some((p,i) => i && p.t-line[i-1].t<pitch);
    const branched = line[0].range && plans.some(q => q.anchor===anchor && q.edge.name===e.name && q.filter);
    // 同一信号脚上的 RC 支路沿切向分到两侧，给信号正向留出扇出空间。
    const rc = line.length===2 && !line[0].link.rank && pin(line[0].link.b)===pin(line[1].link.b) &&
      ['capacitor','resistor'].every(kind => parts.some(o => o.kind===kind));
    const turn = !branched && (rc || lateral || (crowded && variant.turn));
    const step = turn ? up(Math.max(...parts.map(o => span(o,e.i)))+12) : pitch;
    const mid = line.reduce((a,p) => a+p.t,0)/line.length + (rc ? 0 : variant.shift || 0);
    const base = extent(anchor,e)+20+(rc ? 0 : variant.margin)+Math.max(...parts.map(o => turn ? span(o,e.j)/2 : inner(o,e)));
    line.forEach((p,i) => Object.assign(p,{turn,crowded,base,rc,aim:crowded && line.at(-1).t-line[0].t<step*(line.length-1) ? mid+(i-(line.length-1)/2)*step : p.t}));
    // 共脚 RC 居中时若一端被占，先成对沿边避让，避免单件挪动挤窄间距。
    if (rc && turn && !line[0].first) {
      const fits = line.map(p => {
        const side = sides(s,s.parts.get(p.id),anchor)[0];
        return fit(s,orient(s,p.id,side,e,p.link,true,p.aim<p.t ? -1 : 1));
      });
      const room = d => line.every((p,i) => fits[i](...point(e,up(base),snap(p.aim)+d)));
      if (!room(0)) {
        const d = [-60,60].find(room);
        if (d) for (const p of line) p.aim+=d;
      }
    }
    if (branched) {
      // 支路入口按各自宽度排紧，不让单个大封装撑宽整排。
      const widths = parts.map(o => span(o,e.j));
      // 支路外侧预留一条含双侧净距的供电引出通道。
      const fanout = line.some(p => p.cap && p.link.rank===1);
      const wide = Math.max(...line.map(p => s.ctx.design.nets?.[p.link.net]?.width || s.board.规则.trackWidth));
      const gap = up(wide+2*s.board.规则.clearance);
      const positions = [0];
      for (let i=1;i<line.length;i++) {
        const bank = plans.some(q => q.filter && q.link.net===line[i-1].link.net);
        const leave = fanout && bank && i>1 ? gap : fanout || variant.compact ? 12 : 20;
        positions.push(positions[i-1]+up((widths[i-1]+widths[i])/2+leave));
      }
      const origin = Math.min(fanout ? line[0].t+(variant.shift || 0) : mid-positions.at(-1)/2,line[0].range[1]-widths.at(-1)/2-positions.at(-1));
      line.forEach((p,i) => {
        p.aim = p.first ? p.t : origin+positions[i];
        p.base = extent(anchor,e)+20+variant.margin+(fanout ? gap/2 : 0)+inner(parts[i],e);
        p.branch = true;
      });
    }
    if (!turn && !branched) alignRun(s,line,channels,variant);
    // 密脚边先给去耦留位；相邻串阻、上拉可在目标脚的另一侧避让。
    if (!branched && crowded && line.length>=3 && line.every(p => ['resistor','capacitor'].includes(s.ctx.parts.get(p.id).kind)) && line.some(p => !p.link.rank)) {
      // 相邻信号脚和电源脚间放不下一条带净距的线时，首排外移，给信号留出转弯空间。
      const {trackWidth,clearance} = s.board.规则;
      const tight = line.some(p => p.cap && p.link.rank===1 && line.some(q => !q.link.rank && Math.abs(q.t-p.t)<trackWidth+2*clearance));
      if (!turn && line.filter(p => p.cap && p.link.rank===1).length>=2) {
        // 并排电源脚沿边再错开一个网格。
        for (const p of line) { p.base+=10; p.aim+=5; }
      } else if (tight) {
        for (const p of line) p.base+=up(trackWidth+clearance);
      }
      line.sort((a,b) => Number(b.cap)-Number(a.cap));
    }
  }
  return [...edges.values()].flat();
}

// 等同行的支路落定，再单独把首颗去耦换到内排，避免把串阻推到信号出口。
function closerSlot(s,plan,channels) {
  const {id,anchor,link,edge:e} = plan, old = s.fixed.get(id);
  if (!old || G.dist(old.pads.find(p => pin(p)===pin(link.a)).at,link.b.at)<=DECOUPLING_TARGET) return;
  const o = orient(s,id,old.row.side,e,link,false);
  const pad = o.pads.find(p => pin(p)===pin(link.a));
  const n = up(Math.max(plan.base,extent(anchor,e)+20+inner(o,e)));
  const fits = fit(s,o);
  const exits = channels.filter(l => edges(s,anchor,l.a)[0].name===e.name);
  let best;
  for (const d of offsets(DECOUPLING_TARGET)) {
    const at = point(e,n,snap(plan.t)+d);
    const distance = G.dist(pad.at.map((v,i) => v+at[i]),link.b.at);
    if (distance>DECOUPLING_TARGET || !fits(...at)) continue;
    const bbox = shift(o.bbox,...at);
    const clearance = Math.min(DECOUPLING_TARGET,...exits.filter(l => supply(s.ctx,l.net))
      .map(l => G.segRectDist(l.a,l.b,bbox)-l.radius));
    const cost = exits.filter(l => blocks({...o,bbox},l)).length*1000+distance-2*clearance;
    if (!best || cost<best.cost) best = {cost,at};
  }
  if (best) {
    s.items.splice(s.items.findIndex(r => r.ref===id),1);
    put(s,o,best.at,link,1,'径向',e);
  }
}

export function generate(s,job,variant) {
  const {units,main,refs} = job, root = s.fixed.get(main);
  const todo = new Set(job.move), rows = new Map(), counts = new Map();
  for (const u of units) if (u.核心 && u.ids.some(k => todo.has(k))) clock(s,u,root,todo);
  // 补空位时，原位保留的去耦也占一个分配名额。
  for (const u of units) if (u.类型==='去耦电容') for (const id of u.ids) if (!todo.has(id) && s.fixed.has(id)) {
    const nearest = pairs(s.ctx,s.fixed.get(id),[root]).find(l => l.rank===1);
    if (nearest) counts.set(pin(nearest.b),(counts.get(pin(nearest.b)) || 0)+1);
  }
  const value = id => capacitance(s.parts.get(id).值)||Infinity;
  const ids = [...todo].sort((a,b) => value(a)-value(b) || natural(a,b));
  while (todo.size) {
    const plans = [];
    for (const id of ids) if (todo.has(id)) {
      const u = units.find(u => u.ids.includes(id));
      if (u.局部主件 && u.局部主件!==id && todo.has(u.局部主件) && !s.targets[id]) continue;
      const plan = assign(s,u,id,root,counts,variant,refs);
      if (!plan) continue;
      if (plan.cap) counts.set(pin(plan.link.b),(counts.get(pin(plan.link.b)) || 0)+1);
      plans.push(plan);
    }
    if (!plans.length) break;
    const rank = Math.min(...plans.map(p => p.link.rank));
    const batch = plans.filter(p => p.link.rank===rank || p.cap || p.filter);
    const envelope = {bbox:G.rect(0,0,s.board.width,s.board.height),pads:[]};
    const outgoing = lanes(s.ctx,root,[envelope],[...s.fixed.values()],refs);
    const ordered = rowPlans(s,batch,variant,outgoing);
    for (const p of ordered) {
      const members = [...refs].filter(k => k!==main && k!==p.id).map(k => s.fixed.get(k)).filter(Boolean);
      const channels = lanes(s.ctx,root,[...members,envelope],[...s.fixed.values()],refs);
      const free = job.independent || !p.filter && ['跨电源','地连接'].includes(p.unit.类型);
      const best = free ? nearby(s,p,variant) : search(s,p,rows,channels,variant);
      if (best) best.save(); else fail(s,p.id);
      todo.delete(p.id);
    }
    for (const p of ordered) if (p.cap && !p.first && p.link.rank===1 && !job.independent)
      closerSlot(s,p,outgoing);
  }
  for (const id of todo) fail(s,id,'没有可用的相连目标引脚');
}
