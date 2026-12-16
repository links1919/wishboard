// 只在已放锚点附近搜索。粗筛负责提速，最终合法性始终交给考场 check。
import { confirmedGroups } from './confirmed.js';
import * as G from '../geom/index.js';
import { clearanceBox, partClearance, spacingPairs, spacingViolation } from '../lint/dfm.js';
import { CRYSTAL_CLEARANCE, crystalClearance } from '../lint/signal.js';
import { examNetlist } from './choices.js';
import { buildContext, classify } from '../lint/context.js';
import { CRYSTAL_LIMIT, DECOUPLING_TARGET, LOAD_TOLERANCE, ZONE_MARGIN } from '../lint/zones.js';
import { layoutChecks, layoutText } from './checks.js';
import { check, mirror, positionedFrame } from '../exam/placement.js';
import { snap5 } from '../tidy/plan.js';

const RADIUS = 300; // 小件搜索半径和晶振逐圈步长；不是晶振中心限距。
const ESCAPE_LENGTH = 150; // mil，自主件本体边缘起算
const natural = (a, b) => a.localeCompare(b, 'en', { numeric: true });
const through = p => p.焊盘.some(q => q.layer === 12);
const complete = r => Number.isFinite(r?.x) && Number.isFinite(r.y) && [0,90,180,270].includes(r.rot) && ['top','bottom'].includes(r.side);
function capacitance(value) {
  const m = /^(\d*\.?\d+)\s*([pnuµμm]?)f?$/i.exec(value?.trim());
  return m ? +m[1] * ({ p:1, n:1e3, u:1e6, µ:1e6, μ:1e6, m:1e9, '':1e12 })[m[2].toLowerCase()] : NaN;
}
function geometry(p, row) {
  const { x,y,rot,side } = row, back = side === 'bottom', place = [x,y,rot];
  const box = clearanceBox(place, back ? mirror(p.占位框) : p.占位框);
  const pads = p.焊盘.map(q => ({ net:q.net, at:G.placePoint(place, back ? [-q.at[0],q.at[1]] : q.at),
    layers: q.layer === 12 || q.hole > 0 ? [1,2] : [(q.layer === 2) !== back ? 2 : 1] }));
  const kind = classify({ id:p.位号, ic:p.名称, value:p.值, pins:Object.fromEntries(p.焊盘.map(q => [q.num,q.net])) });
  return { p, row, bbox:box, kind, pads, sensitive:['crystal','inductor'].includes(kind), tht:through(p) };
}

// 信号优于电源，地只作最后的回退。保留同一信号上的多只焊盘供择近。
function links(pads, anchor, types) {
  const pairs = [];
  for (const a of pads) for (const b of anchor.pads) if (a.net && a.net !== 'NC' && a.net === b.net) {
    const type = types.get(a.net);
    pairs.push({ net:a.net, from:a.at, to:b.at, rank:type === '地' ? 2 : type === '电源' ? 1 : 0 });
  }
  const rank = Math.min(...pairs.map(l => l.rank));
  return pairs.filter(l => l.rank === rank);
}
function edgeOf(anchor, x, y) {
  const { x1,x2,y1,y2 } = anchor.bbox;
  const dx = (2*x-x1-x2)/(x2-x1 || 1), dy = (2*y-y1-y2)/(y2-y1 || 1);
  return Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'R' : 'L') : (dy > 0 ? 'T' : 'B');
}

// 从焊盘中心投向最近的本体边。中线上的单排插针两边都要出线；
// 封装坐标有舍入误差，等距按 0.01 mil 容差判断。直插焊盘在两层都保留通道。
function escapeLanes({ p, row, pads }, clearance) {
  const { x,y,rot,side } = row, back = side === 'bottom';
  const { x1,x2,y1,y2 } = G.placeRect([x,y,rot], back ? mirror(p.本体框) : p.本体框);
  const lanes = [], len = ESCAPE_LENGTH;
  for (const [i, { at:[px,py], net }] of pads.entries()) {
    const q = p.焊盘[i], pad = G.expandRect(G.padRect(px,py,q.width,q.height,rot), clearance);
    const face = q.layer === 12 ? 'both' : (q.layer === 2) !== back ? 'bottom' : 'top';
    const nearest = Math.min(px-x1,x2-px,py-y1,y2-py) + 0.01;
    function add(box) { lanes.push({ pin:`${row.ref}.${q.num}`, net, face, box }); }
    if (px-x1 <= nearest) add({ ...pad, x1:x1-len, x2:x1 });
    if (x2-px <= nearest) add({ ...pad, x1:x2, x2:x2+len });
    if (py-y1 <= nearest) add({ ...pad, y1:y1-len, y2:y1 });
    if (y2-py <= nearest) add({ ...pad, y1:y2, y2:y2+len });
  }
  return lanes;
}

// 只取晶振朝时钟脚的半平面。信号端靠近对应晶振脚，地端朝两脚外侧。
function facesClock(clock, pair, local, x, y) {
  const { center, toward, pairs } = clock;
  const [cx, cy] = G.rectCenter(local.bbox);
  if ((x+cx-center[0])*toward[0] + (y+cy-center[1])*toward[1] <= 0) return false;
  const signal = [x+pair.from[0], y+pair.from[1]];
  const pin = pairs.get(pair.net);
  if (!pin || G.dist(signal,pin.to) > G.dist(pair.to,pin.to)+LOAD_TOLERANCE) return false;
  const ground = local.pads.find(q => q.net !== pair.net)?.at;
  if (!ground) return true;
  const dx = ground[0]-pair.from[0], dy = ground[1]-pair.from[1];
  return dx*(pair.to[0]-center[0]) + dy*(pair.to[1]-center[1]) >= 0 &&
    G.dist([x+ground[0],y+ground[1]],pair.to) > G.dist(signal,pair.to);
}

function search(state, p, anchor, clock, crystal, decoupling) {
  const { board, fixed, types, corridors, lines } = state;
  // 重摆只临时释放自己；别的件即使稍后要重摆，也不能先抢走它们的退路。
  const occupied = [...fixed.values()].filter(o => o.p !== p);
  const parts = [...occupied.map(o => o.p), p], rows = occupied.map(o => o.row);
  const own = new Set(p.焊盘.map(q => q.net).filter(n => n && n !== 'NC'));
  const same = anchor.row.side, sides = state.side ? [state.side] : through(p) ? ['top'] : [same, same === 'top' ? 'bottom' : 'top'];
  const lanes = state.lanes.filter(l => !own.has(l.net));
  const reserved = corridors.filter(l => !own.has(l.net));
  const neighbors = occupied.concat(state.holes);
  const crystals = occupied.filter(o => o.kind === 'crystal');
  function scan(side, soft, radius = RADIUS, inner = 0) {
    const candidates = [];
    for (const rot of [0,90,180,270]) {
      const local = geometry(p, { ref:p.位号, x:0, y:0, rot, side }), b = local.bbox;
      const spacing = neighbors.map(o => ({ o, limit:partClearance(local,o) })).filter(pair => pair.limit);
      const candidate = { ...local };
      const zones = crystal ? [] : crystals.map(x => crystalClearance(x,[candidate],state.ctx));
      const ownZone = crystal && !soft && crystalClearance(local,neighbors,state.ctx);
      const blockers = occupied.filter(o => o.tht || local.tht || o.row.side === side || local.sensitive || o.sensitive)
        .map(o => local.sensitive || o.sensitive ? G.expandRect(o.bbox, ZONE_MARGIN) : o.bbox);
      // 两轮用同一套通道几何；晶振、电感的扩边也影响另一面。
      const active = lanes.filter(l => local.sensitive || local.tht || l.face === 'both' || l.face === side)
        .map(l => ({ pin:l.pin, box:local.sensitive ? G.expandRect(l.box, ZONE_MARGIN) : l.box }));
      if (!soft) for (const lane of active) blockers.push(lane.box);
      const pairs = links(local.pads, anchor, types);
      const byNet = new Map();
      for (const pair of pairs) {
        if (!byNet.has(pair.net)) byNet.set(pair.net, []);
        byNet.get(pair.net).push(pair);
      }
      // 普通件按焊盘对搜索；晶振按占位框中心搜索，不能用封装原点或某一只脚代替。
      const nets = [...byNet.values()], seen = new Set(), center = G.rectCenter(b);
      for (const pair of pairs) {
        const { to } = pair, from = crystal ? center : pair.from;
        const cx = snap5(to[0]-from[0]), cy = snap5(to[1]-from[1]);
        for (let x=cx-radius; x<=cx+radius; x+=5) for (let y=cy-radius; y<=cy+radius; y+=5) {
          const d2 = (x+from[0]-to[0])**2 + (y+from[1]-to[1])**2;
          if (d2 > radius**2 || (inner && d2 <= inner**2)) continue;
          if (pairs.length > 1) {
            const key = `${x},${y}`;
            if (seen.has(key)) continue;
            seen.add(key);
          }
          const box = { x1:x+b.x1, x2:x+b.x2, y1:y+b.y1, y2:y+b.y2 };
          if (box.x1 < 0 || box.y1 < 0 || box.x2 > board.width || box.y2 > board.height) continue;
          if (blockers.some(q => G.rectsOverlap(box,q)) || board.安装孔.some(h => G.pointRectDist(h.at, box) < h.r)) continue;
          candidate.bbox = box;
          if (zones.some(z => z.conflicts().length)) {
            state.crystalBlocked.add(p.位号);
            continue;
          }
          if (spacing.some(({o,limit}) => spacingViolation(candidate,o,limit))) continue;
          if (clock && !facesClock(clock,pair,local,x,y)) continue;
          if (reserved.some(l => G.segRectDist(l.from,l.to,box) < 5)) continue;
          let score = 0;
          for (const net of nets) {
            let best = Infinity;
            for (const l of net) best = Math.min(best, Math.hypot(x+l.from[0]-l.to[0], y+l.from[1]-l.to[1]));
            score = crystal ? Math.max(score,best) : score + best;
          }
          const row = { ref:p.位号, x,y,rot,side };
          if (soft) {
            // 同一焊盘可能向两条边出线。按脚去重，不把排齐奖励混进距离。
            const pins = new Set();
            for (const lane of active) if (G.rectsOverlap(box,lane.box)) pins.add(lane.pin);
            if (inner) {
              const distance = Math.min(...pairs.map(l => G.dist(G.rectCenter(box),l.to)));
              if (distance > inner) candidates.push({ distance, score, row, pins });
            } else if (pins.size) candidates.push({ score, row, pins });
            continue;
          }
          const edge = edgeOf(anchor,x,y), axis = 'LR'.includes(edge) ? 'x' : 'y';
          const line = lines.get(`${anchor.row.ref}:${side}:${edge}`);
          if (line && !crystal && !clock) score += Math.min(32, Math.abs(line[axis] - (axis === 'x' ? x : y))) + (line.rot === rot ? 0 : 12);
          candidates.push({ score, row, crowded:ownZone && ownZone.conflicts(box).length > 0 });
        }
      }
    }
    return candidates;
  }
  function legal({ row }) {
    const invalid = new Set();
    check({ board, parts }, [...rows,row], invalid);
    return !invalid.has(row.ref);
  }
  const byPins = (a,b) => a.pins.size-b.pins.size || a.score-b.score;
  // 去耦先在目标距离内逐面找；两面都挤不下再按普通小件搜索，超距由检查提示。
  if (decoupling) for (const side of sides) {
    const best = scan(side,false,DECOUPLING_TARGET).sort((a,b) => a.score-b.score).find(legal);
    if (best) return best;
  }
  // 第一轮仍逐面优先；两面都无解才放宽通道，跨所有允许的面一起择优。
  let fallback;
  for (const side of sides) {
    const best = scan(side,false).sort((a,b) => a.crowded-b.crowded || a.score-b.score).find(legal);
    if (best && !best.crowded) return best;
    fallback ??= best; // 晶振另一面也无干净解时，保留原来的逐面优先顺序。
  }
  if (fallback) return fallback;
  if (lanes.length) {
    const best = sides.flatMap(side => scan(side,true)).sort(byPins).find(legal);
    if (best) return best;
  }
  // 仅晶振允许超距。逐圈向外找，优先中心距离，再比较压脚数和最远脚。
  if (!crystal) return;
  const diagonal = Math.hypot(board.width,board.height);
  for (let r=RADIUS; r<diagonal; r+=RADIUS) {
    const best = sides.flatMap(side => scan(side,true,r+RADIUS,r))
      .sort((a,b) => a.distance-b.distance || byPins(a,b)).find(legal);
    if (best) return best;
  }
}

function orderUnits(units, parts) {
  const id = u => u.成员[0].位号;
  const priority = u => u.核心 ? 0 : u.类型 === '去耦电容' ? 1 : u.局部主件 ? 2 : 3;
  const values = new Map(units.filter(u => priority(u) === 1).map(u => [u, capacitance(parts.get(id(u)).值)]));
  const readable = [...values.values()].every(Number.isFinite);
  return [...units].sort((a,b) => priority(a)-priority(b) || (readable && values.get(a)-values.get(b)) || natural(id(a),id(b)));
}

// 由已摆端沿私网逐步向外；局部主件和晶振先于其余成员。
function fill(state, unit, ids, root) {
  const { fixed, parts, types, lines, reasons, moved, corridors } = state;
  const core = unit.核心 || unit.局部主件;
  const todo = new Set(ids.filter(id => id !== root?.row.ref && (state.redo || !fixed.has(id))));
  function reserveClock() {
    const crystal = fixed.get(unit.核心);
    if (!root || !crystal) return;
    const pairs = links(crystal.pads, root, types);
    corridors.push(...pairs);
    if (!pairs.length) return;
    const center = G.rectCenter(crystal.bbox);
    const toward = center.map((v,i) => pairs.reduce((s,l) => s+l.to[i],0)/pairs.length - v);
    // 同一时钟网有多个脚时，与 WL-SIG-002 一样取离晶振焊盘最近的脚。
    const nearest = new Map();
    for (const link of pairs) {
      const prev = nearest.get(link.net);
      if (!prev || G.dist(link.from,link.to) < G.dist(prev.from,prev.to)) nearest.set(link.net,link);
    }
    return { center, toward, pairs:nearest };
  }
  let clock = todo.has(unit.核心) ? undefined : reserveClock();
  while (todo.size) {
    let next;
    const anchors = ids.filter(id => !todo.has(id)).map(id => fixed.get(id)).filter(Boolean);
    if (root && (!core || todo.has(core) || !fixed.has(core))) anchors.push(root);
    for (const id of todo) {
      if (core && todo.has(core) && id !== core) continue;
      for (const anchor of anchors) {
        if (id === unit.核心 && root && anchor !== root) continue;
        if (unit.核心 && id !== unit.核心 && anchor.row.ref !== unit.核心) continue;
        const pair = links(parts.get(id).焊盘, anchor, types)[0];
        if (pair && (!next || pair.rank < next.rank)) next = { id, anchor, rank:pair.rank };
      }
    }
    if (!next) break;
    const { id, anchor } = next, p = parts.get(id);
    todo.delete(id);
    const best = search(state, p, anchor, clock, id === unit.核心, unit.类型 === '去耦电容');
    if (!best) {
      const face = state.side === 'bottom' ? '背面' : state.side === 'top' || through(p) ? '正面' : '两面';
      const area = id === unit.核心 ? face : `相关脚 ${RADIUS} mil 内${face}`;
      const zone = state.crystalBlocked.has(id) ? `晶振净空 WL-SIG-002（${CRYSTAL_CLEARANCE} mil）、` : '';
      reasons.set(id, `${area}无合法位置（需满足器件间距 WL-DFM-001、${zone}板边和禁布区等限制）`);
      if (id === unit.核心) reserveClock();
      if (id === core) break;
      continue;
    }
    const { row, pins } = best;
    if (best.distance > CRYSTAL_LIMIT) state.warnings.push(`${id} 离时钟脚 ${Math.round(best.distance)} mil，超过 ${CRYSTAL_LIMIT}，建议挪开旁边的件或主件`);
    if (pins?.size) state.warnings.push(`${id}：压了 ${[...pins].sort(natural).join('、')} 的出线通道`);
    fixed.set(id, geometry(p,row));
    moved.push(row);
    const key = `${anchor.row.ref}:${row.side}:${edgeOf(anchor,row.x,row.y)}`;
    if (!lines.has(key)) lines.set(key,row);
    if (id === unit.核心) clock = reserveClock();
  }
  for (const id of todo) reasons.set(id,'缺少可连接的已摆锚点');
}

export function arrange(data, input, groups, { only, redo = false, side, assist } = {}) {
  if (side !== undefined && !only) throw Error('--side 只能和 --only 一起用');
  if (side !== undefined && !['top','bottom'].includes(side)) throw Error('--side 限 top 或 bottom');
  if (only !== undefined && !groups.主件.includes(only)) throw Error(`未知主件 ${only}`);
  const parts = new Map(data.parts.map(p => [p.位号,p]));
  if (!Array.isArray(input) || input.some(r => !parts.has(r?.ref)) || new Set(input.map(r => r.ref)).size !== input.length) throw Error('摆放须为数组，位号不得重复或未知');
  const rows = new Map(input.map(r => [r.ref, { ...r }]));
  const fixed = new Map(input.filter(complete).map(r => [r.ref,geometry(parts.get(r.ref),r)]));
  const reasons = new Map(), moved = [], jobs = [];
  const lanes = groups.主件.filter(id => fixed.has(id)).flatMap(id => escapeLanes(fixed.get(id), data.board.规则.clearance));
  // 圆形禁布区不一定覆盖安装孔方形 bbox 的四角及其间距。
  const holes = data.board.安装孔.map(({ ref, at, pad }) => {
    const a = pad / 2;
    return { row:{ ref }, kind:'mountingHole', pads:[{ layers:[1,2] }], bbox:clearanceBox([...at,0], G.rect(-a,-a,a,a)) };
  });
  const state = { board:data.board, parts, fixed, holes, reasons, moved, lanes, warnings:[], side, redo:redo || !!side,
    crystalBlocked:new Set(), ctx:buildContext({ design:examNetlist(data.parts,data.nets) }),
    types:new Map(data.nets.map(n => [n.网络,n.类型])), lines:new Map(), corridors:[] };
  function schedule(u, ids, root, skip) {
    if (skip) {
      for (const id of ids) if (!fixed.has(id)) reasons.set(id,skip);
      return;
    }
    const tht = side === 'bottom' && ids.find(id => through(parts.get(id)));
    if (tht) throw Error(`${tht} 是直插件，只能放正面 top`);
    jobs.push({ u, ids, root });
  }
  for (const g of groups.分组) {
    if (only && only !== g.主件) continue;
    const root = fixed.get(g.主件);
    for (const u of orderUnits(g.小组, parts)) schedule(u, u.成员.map(m => m.位号), root,
      u.成员[0].状态 === '待定' ? '待定未选' : !root ? `主件 ${g.主件} 未摆` : null);
  }
  if (!only) for (const u of groups.独立小组) {
    const root = u.成员.map(id => fixed.get(id)).find(Boolean);
    schedule(u,u.成员,root,root ? null : '独立小组须先摆一件');
  }
  jobs.sort((a,b) => Number(!!b.u.核心)-Number(!!a.u.核心));
  for (const {u,ids,root} of jobs) fill(state,u,ids,root);
  for (const id of parts.keys()) if (!fixed.has(id)) {
    if (!rows.has(id)) rows.set(id,{ ...rows.get(id), ref:id, x:null,y:null,rot:null,side:null });
    if (!reasons.has(id)) reasons.set(id,groups.主件.includes(id) ? '主件须手摆' : only ? '不在指定组' : '没分组或不计');
  }
  for (const row of moved) rows.set(row.ref,{ ...rows.get(row.ref), ...row });
  const missing = [...reasons].filter(([id]) => !fixed.has(id));
  const retained = [...reasons].filter(([id]) => fixed.has(id));
  const movedRefs = new Set(moved.map(r => r.ref));
  const all = [...fixed.values(), ...holes];
  const existing = spacingPairs(all.filter(o => !movedRefs.has(o.row.ref)));
  const main = [], placed = [], caused = [];
  for (const x of all.filter(o => o.kind === 'crystal')) {
    for (const o of crystalClearance(x,all,state.ctx).conflicts()) {
      const list = movedRefs.has(o.row.ref) ? placed : movedRefs.has(x.row.ref) ? caused : main;
      list.push(`${x.row.ref}–${o.row.ref}`);
    }
  }
  const summary = [`放了 ${moved.length} 件，其中背面 ${moved.filter(r => r.side === 'bottom').length} 件；没放 ${missing.length} 件。`,
    `主件之间：间距不足 ${existing.length} 对` + (existing.length ? '：' + existing.map(([a,b]) => `${a.row.ref}–${b.row.ref}`).join('、') : ''),
    ...(all.some(o => o.kind === 'crystal') ? [
      `主件之间：晶振净空 ${main.join('、') || '无冲突'}`,
      `晶振净空：新摆小件 ${placed.join('、') || '无冲突'}；由晶振位置引起的 ${caused.join('、') || '无冲突'}`
    ] : []),
    ...state.warnings,
    ...retained.map(([id, why]) => `${id}：${why}，保留原位`),
    ...missing.map(([id, why]) => `${id}：${why}`)].join('\n');
  const result = [...rows.values()];
  const layout = layoutChecks(positionedFrame(data, result).ex, confirmedGroups(groups), assist);
  return { rows:result, summary:summary + '\n' + layoutText(layout) };
}
