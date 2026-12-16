import * as G from '../geom/index.js';
import { mirror } from '../exam/placement.js';
import { partClearance,spacingViolation } from '../lint/dfm.js';
import { CRYSTAL_LIMIT,ZONE_MARGIN,LOAD_TOLERANCE } from '../lint/zones.js';
import { crystalClearance } from '../lint/signal.js';
import { pairs,pin,capacitance,natural,lanes,blocks,supply } from './links.js';

const snap = x => Math.round(x/5)*5;
const up = x => Math.ceil(x/5)*5;
const axes = ['x','y'];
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
const end = (r,i,sign) => sign*r[axes[i]+(sign>0 ? '2' : '1')];
const extent = (o,e) => end(o.bbox,e.i,e.sign);
const inner = (o,e) => end(o.bbox,e.i,-e.sign);
const span = (o,j) => end(o.bbox,j,1)+end(o.bbox,j,-1);
function edges(s,root,at) {
  // 与原 escapeLanes 相同：比较焊盘到四条本体边的有符号距离。等距优先板内空间大的一侧。
  return [0,1].flatMap(i => [-1,1].map(sign => {
    const dist = end(root.body,i,sign)-sign*at[i];
    const room = (sign>0 ? [s.board.width,s.board.height][i] : 0)-end(root.bbox,i,sign);
    return {i,j:1-i,sign,dist,room,name:(i ? sign>0?'上':'下' : sign>0?'右':'左')};
  })).sort((a,b) => Math.abs(a.dist-b.dist) > .01 ? a.dist-b.dist : b.room-a.room);
}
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
  let link = links[0], first = 0;
  if (unit.类型==='去耦电容') {
    const pins = links.filter(l => l.net===link.net && l.b.ref===link.b.ref).sort((a,b) => natural(pin(a.b),pin(b.b)));
    if (variant.reverse) pins.reverse();
    const count = l => counts.get(pin(l.b)) || 0;
    link = pins.sort((a,b) => count(a)-count(b))[0];
    first = count(link);
  }
  const anchor = s.fixed.get(link.b.ref);
  const edge = edges(s,anchor,link.b.at)[0];
  // 串联电阻沿边出线时，外端朝组外同网焊盘的重心。上拉、下拉仍按径向。
  let exit;
  if (p.kind==='resistor' && p.pads.length===2 && !link.rank) {
    const other = p.pads.find(q => q.net!==link.net)?.net;
    if (other && other!=='NC' && !s.ctx.isGround(other) && !supply(s.ctx,other)) {
      const out = [...s.fixed.values()].filter(o => !refs.has(o.id)).flatMap(o => o.pads.filter(q => q.net===other));
      if (out.length) exit = link.b.at.map((v,i) => out.reduce((sum,q) => sum+q.at[i]-v,0)/out.length);
    }
  }
  return {id,unit,link,first,anchor,edge,exit,t:link.b.at[edge.j]};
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
  const cap = plan.unit.类型==='去耦电容';
  const prev = cap && s.items.findLast(r => r.target===pin(link.b) && s.fixed.get(r.ref).kind==='capacitor');
  const minRow = Math.max(first,prev?.row || 0);
  let best;
  for (const side of sides(s,s.parts.get(id),anchor)) {
    const back = !through(s.parts.get(id)) && side!==anchor.row.side;
    const key = `${anchor.id}:${e.name}:${side}`;
    const lines = rows.get(key) || [];
    const under = back && !through(s.parts.get(anchor.id)) && !s.side;
    let start = under ? normal(e,link.b.at)-20 : extent(anchor,e);
    for (let i=0;i<minRow+3;i++) {
      const line = lines[i];
      const tangent = line?.tangent ?? (plan.turn || variant.turn && i>first);
      const base = orient(s,id,side,e,link,tangent);
      const gap = i ? 15 : 20+variant.margin;
      const min = !i && !under ? plan.base : -Infinity;
      const n = line?.n ?? up(Math.max(start+gap+inner(base,e),min));
      start = Math.max(line?.outer ?? -Infinity,n+extent(base,e));
      if (i<minRow) continue;
      const reverse = tangent ? orient(s,id,side,e,link,true,-1) : base;
      const fits = fit(s,base), reversed = reverse===base ? fits : fit(s,reverse);
      const ordered = line?.slots || [];
      const aim = snap(plan.aim ?? t);
      for (const d of offsets(300+Math.abs(aim-t))) {
        const u = aim+d, at = point(e,n,u);
        if (G.dist(at,link.b.at)>330 || ordered.some(q => q.t<=t ? q.u>=u : q.u<=u)) continue;
        const flip = tangent && plan.exit?.[e.j] ? plan.exit[e.j]<0 : u<t;
        const o = flip ? reverse : base;
        if (!(flip ? reversed : fits)(...at)) continue;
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
        const center = o => G.rectCenter(G.rectOfPoints(o.pads.map(q => q.at)));
        const c = center(o);
        const near = o.pads.length===2 && s.items.some(r => {
          const prev = s.fixed.get(r.ref);
          return prev.pads.length===2 && G.rectGap(prev.bbox,box)<=150 && center(prev).some((x,i) => {
            const d = Math.abs(x-at[i]-c[i]);
            return d>.5 && d<=15;
          });
        });
        const cost = hit*(variant.compact || plan.aligned ? 0 : 1e4)+Number(near)*1e6+i*140+Math.abs(d);
        if (!best || cost<best.cost) best = {o,at,cost,save() {
          lines[i] = {n,outer:Math.max(line?.outer ?? -Infinity,n+extent(o,e)),tangent,slots:[...ordered,{t,u,tip,pin:link.b.at}]};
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
  if (best) for (const p of line) { p.aim = p.t+best.d; p.aligned = true; }
}

function rowPlans(s,plans,variant,channels) {
  const edges = new Map();
  for (const p of plans) {
    const k = `${p.anchor.id}:${p.edge.name}:${p.first}`;
    if (!edges.has(k)) edges.set(k,[]);
    edges.get(k).push(p);
  }
  for (const line of edges.values()) {
    line.sort((a,b) => a.t-b.t || natural(a.id,b.id));
    const {anchor,edge:e} = line[0];
    const parts = line.map(p => orient(s,p.id,'top',e,p.link,false));
    const pitch = up(Math.max(...parts.map(o => span(o,e.j)))+12);
    const lateral = line.some(p => p.exit && Math.abs(p.exit[e.j])>Math.abs(p.exit[e.i]));
    const crowded = line.some(p => p.unit.类型==='去耦电容' && plans.some(q => q.first>0 && q.anchor===p.anchor)) || line.some((p,i) => i && p.t-line[i-1].t<pitch);
    const turn = lateral || (crowded && variant.turn);
    const step = turn ? up(Math.max(...parts.map(o => span(o,e.i)))+12) : pitch;
    const mid = line.reduce((a,p) => a+p.t,0)/line.length + (variant.shift || 0);
    const base = extent(anchor,e)+20+variant.margin+Math.max(...parts.map(o => turn ? span(o,e.j)/2 : inner(o,e)));
    line.forEach((p,i) => Object.assign(p,{turn,crowded,base,aim:crowded && line.at(-1).t-line[0].t<step*(line.length-1) ? mid+(i-(line.length-1)/2)*step : p.t}));
    if (!turn) alignRun(s,line,channels,variant);
  }
  return [...edges.values()].flat();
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
      if (u.类型==='去耦电容') counts.set(pin(plan.link.b),plan.first+1);
      plans.push(plan);
    }
    if (!plans.length) break;
    const rank = Math.min(...plans.map(p => p.link.rank));
    const batch = plans.filter(p => p.link.rank===rank || p.unit.类型==='去耦电容');
    const envelope = {bbox:G.rect(0,0,s.board.width,s.board.height),pads:[]};
    const outgoing = lanes(s.ctx,root,[envelope],[...s.fixed.values()],refs);
    for (const p of rowPlans(s,batch,variant,outgoing)) {
      const members = [...refs].filter(k => k!==main && k!==p.id).map(k => s.fixed.get(k)).filter(Boolean);
      const channels = lanes(s.ctx,root,[...members,envelope],[...s.fixed.values()],refs);
      const free = job.independent || ['跨电源','地连接'].includes(p.unit.类型);
      const best = free ? nearby(s,p,variant) : search(s,p,rows,channels,variant);
      if (best) best.save(); else fail(s,p.id);
      todo.delete(p.id);
    }
  }
  for (const id of todo) fail(s,id,'没有可用的相连目标引脚');
}
