// 只在已放锚点附近搜索。粗筛负责提速，最终合法性始终交给考场 check。
import * as G from '../geom/index.js';
import { classify } from '../lint/context.js';
import { ZONE_MARGIN } from '../lint/zones.js';
import { check, mirror } from '../exam/placement.js';
import { snap5 } from '../tidy/plan.js';

const RADIUS = 300;
const natural = (a, b) => a.localeCompare(b, 'en', { numeric: true });
const through = p => p.焊盘.some(q => q.layer === 12);
const complete = r => Number.isFinite(r?.x) && Number.isFinite(r.y) && [0,90,180,270].includes(r.rot) && ['top','bottom'].includes(r.side);
function capacitance(value) {
  const m = /^(\d*\.?\d+)\s*([pnuµμm]?)f?$/i.exec(value?.trim());
  return m ? +m[1] * ({ p:1, n:1e3, u:1e6, µ:1e6, μ:1e6, m:1e9, '':1e12 })[m[2].toLowerCase()] : NaN;
}
function geometry(p, row) {
  const { x,y,rot,side } = row, back = side === 'bottom', place = [x,y,rot];
  const box = G.placeRect(place, back ? mirror(p.占位框) : p.占位框);
  const pads = p.焊盘.map(q => ({ net:q.net, at:G.placePoint(place, back ? [-q.at[0],q.at[1]] : q.at) }));
  const kind = classify({ id:p.位号, ic:p.名称, value:p.值, pins:Object.fromEntries(p.焊盘.map(q => [q.num,q.net])) });
  return { p, row, box, pads, sensitive:['crystal','inductor'].includes(kind), tht:through(p) };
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
  const { x1,x2,y1,y2 } = anchor.box;
  const dx = (2*x-x1-x2)/(x2-x1 || 1), dy = (2*y-y1-y2)/(y2-y1 || 1);
  return Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'R' : 'L') : (dy > 0 ? 'T' : 'B');
}

function search(state, p, anchor, outside) {
  const { board, fixed, types, corridors, lines } = state;
  const occupied = [...fixed.values()], parts = [...occupied.map(o => o.p), p], rows = occupied.map(o => o.row);
  const same = anchor.row.side, sides = through(p) ? ['top'] : [same, same === 'top' ? 'bottom' : 'top'];
  for (const side of sides) {
    const candidates = [];
    for (const rot of [0,90,180,270]) {
      const local = geometry(p, { ref:p.位号, x:0, y:0, rot, side }), b = local.box;
      const blockers = occupied.filter(o => o.tht || local.tht || o.row.side === side || local.sensitive || o.sensitive)
        .map(o => local.sensitive || o.sensitive ? G.expandRect(o.box, ZONE_MARGIN) : o.box);
      const pairs = links(local.pads, anchor, types);
      const byNet = new Map();
      for (const pair of pairs) {
        if (!byNet.has(pair.net)) byNet.set(pair.net, []);
        byNet.get(pair.net).push(pair);
      }
      // 每条相关网取最近的焊盘对；晶振两个时钟脚一起算。
      const nets = [...byNet.values()], seen = new Set();
      for (const { from, to } of pairs) {
        const cx = snap5(to[0]-from[0]), cy = snap5(to[1]-from[1]);
        for (let x=cx-RADIUS; x<=cx+RADIUS; x+=5) for (let y=cy-RADIUS; y<=cy+RADIUS; y+=5) {
          if ((x+from[0]-to[0])**2 + (y+from[1]-to[1])**2 > RADIUS**2) continue;
          if (pairs.length > 1) {
            const key = `${x},${y}`;
            if (seen.has(key)) continue;
            seen.add(key);
          }
          const box = { x1:x+b.x1, x2:x+b.x2, y1:y+b.y1, y2:y+b.y2 };
          if (box.x1 < 0 || box.y1 < 0 || box.x2 > board.width || box.y2 > board.height) continue;
          if (blockers.some(q => G.rectsOverlap(box,q)) || board.安装孔.some(h => G.pointRectDist(h.at, box) < h.r)) continue;
          if (outside && (x-anchor.row.x)*outside[0] + (y-anchor.row.y)*outside[1] <= 0) continue;
          if (corridors.some(([a,b]) => G.segRectDist(a,b,box) < 5)) continue;
          let score = 0;
          for (const net of nets) {
            let best = Infinity;
            for (const l of net) best = Math.min(best, Math.hypot(x+l.from[0]-l.to[0], y+l.from[1]-l.to[1]));
            score += best;
          }
          const edge = edgeOf(anchor,x,y), axis = 'LR'.includes(edge) ? 'x' : 'y';
          const line = lines.get(`${anchor.row.ref}:${side}:${edge}`);
          if (line) score += Math.min(32, Math.abs(line[axis] - (axis === 'x' ? x : y))) + (line.rot === rot ? 0 : 12);
          candidates.push({ score, row:{ ref:p.位号, x,y,rot,side } });
        }
      }
    }
    candidates.sort((a,b) => a.score-b.score);
    for (const { row } of candidates) {
      const invalid = new Set();
      check({ board, parts }, [...rows,row], invalid);
      if (!invalid.has(row.ref)) return row;
    }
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
  const todo = new Set(ids.filter(id => !fixed.has(id)));
  function reserveClock() {
    const crystal = fixed.get(unit.核心);
    if (!root || !crystal) return;
    const pairs = links(crystal.pads, root, types);
    for (const pair of pairs) corridors.push([pair.from,pair.to]);
    if (!pairs.length) return;
    return [0,1].map(i => [crystal.row.x,crystal.row.y][i] - pairs.reduce((s,l) => s+l.to[i],0)/pairs.length);
  }
  let outside = reserveClock();
  while (todo.size) {
    let next;
    const anchors = ids.map(id => fixed.get(id)).filter(Boolean);
    if (root && (!core || !fixed.has(core))) anchors.push(root);
    for (const id of todo) {
      if (core && todo.has(core) && id !== core) continue;
      for (const anchor of anchors) {
        if (unit.核心 && fixed.has(unit.核心) && anchor.row.ref !== unit.核心) continue;
        const pair = links(parts.get(id).焊盘, anchor, types)[0];
        if (pair && (!next || pair.rank < next.rank)) next = { id, anchor, rank:pair.rank };
      }
    }
    if (!next) break;
    const { id, anchor } = next, p = parts.get(id);
    todo.delete(id);
    const row = search(state, p, anchor, outside);
    if (!row) {
      reasons.set(id, `相关脚 ${RADIUS} mil 内${through(p) ? '正面' : '两面'}都无合法位置`);
      if (id === core) break;
      continue;
    }
    fixed.set(id, geometry(p,row));
    moved.push(row);
    const key = `${anchor.row.ref}:${row.side}:${edgeOf(anchor,row.x,row.y)}`;
    if (!lines.has(key)) lines.set(key,row);
    if (id === unit.核心) outside = reserveClock();
  }
  for (const id of todo) reasons.set(id,'缺少可连接的已摆锚点');
}

export function arrange(data, input, groups, { only, redo = false } = {}) {
  if (only !== undefined && !groups.主件.includes(only)) throw Error(`未知主件 ${only}`);
  const parts = new Map(data.parts.map(p => [p.位号,p]));
  if (!Array.isArray(input) || input.some(r => !parts.has(r?.ref)) || new Set(input.map(r => r.ref)).size !== input.length) throw Error('摆放须为数组，位号不得重复或未知');
  const rows = new Map(input.map(r => [r.ref, { ...r }]));
  const fixed = new Map(input.filter(complete).map(r => [r.ref,geometry(parts.get(r.ref),r)]));
  const reasons = new Map(), moved = [], jobs = [];
  const state = { board:data.board, parts, fixed, reasons, moved, types:new Map(data.nets.map(n => [n.网络,n.类型])), lines:new Map(), corridors:[] };
  function schedule(u, ids, root, skip) {
    for (const id of ids) {
      if (skip) reasons.set(id,skip);
      else if (redo && id !== root?.row.ref) fixed.delete(id);
    }
    if (!skip) jobs.push({ u, ids, root });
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
    if (!rows.has(id) || complete(rows.get(id))) rows.set(id,{ ...rows.get(id), ref:id, x:null,y:null,rot:null,side:null });
    if (!reasons.has(id)) reasons.set(id,groups.主件.includes(id) ? '主件须手摆' : only ? '不在指定组' : '没分组或不计');
  }
  for (const row of moved) rows.set(row.ref,{ ...rows.get(row.ref), ...row });
  const missing = [...reasons].filter(([id]) => !fixed.has(id));
  const summary = [`放了 ${moved.length} 件，其中背面 ${moved.filter(r => r.side === 'bottom').length} 件；没放 ${missing.length} 件。`,
    ...missing.map(([id, why]) => `${id}：${why}`)].join('\n');
  return { rows:[...rows.values()], summary };
}
