import * as G from '../geom/index.js';
import { spacingPairs } from '../lint/dfm.js';
import { CRYSTAL_CLEARANCE,crystalClearance } from '../lint/signal.js';
import { buildContext } from '../lint/context.js';
import { check,positionedFrame } from '../exam/placement.js';
import { examNetlist } from './choices.js';
import { confirmedGroups } from './confirmed.js';
import { layoutChecks } from './checks.js';
import { lanes,conflicts,pin,blocks } from './links.js';
import { through,placed,generate } from './slots.js';
import { trial,boardTrial,trialText } from './trial.js';

const complete = r => Number.isFinite(r?.x) && Number.isFinite(r.y) && [0,90,180,270].includes(r.rot) && ['top','bottom'].includes(r.side);
const variants = [{margin:0},{margin:10,reverse:true},{margin:0,turn:true},{margin:0,compact:true},{margin:0,turn:true,shift:-60},{margin:0,turn:true,shift:60,flip:true}];
const tidy = ['WL-PART-005','WL-PART-006','WL-PART-007','WL-DFM-002'];
function initial(data,input,groups,{only,side,targets={}}) {
  if (side!==undefined && !only) throw Error('--side 只能和 --only 一起用');
  if (side!==undefined && !['top','bottom'].includes(side)) throw Error('--side 限 top 或 bottom');
  if (only!==undefined && !groups.主件.includes(only)) throw Error(`未知主件 ${only}`);
  const parts = new Map(data.parts.map(p => [p.位号,p]));
  if (!Array.isArray(input) || input.some(r => !parts.has(r?.ref)) || new Set(input.map(r => r.ref)).size!==input.length) throw Error('摆放须为数组，位号不得重复或未知');
  const board = data.board, design = examNetlist(data.parts,data.nets);
  design.pcb = {rules:board.规则};
  design.nets = Object.fromEntries(data.nets.filter(n => n.类型!=='信号').map(n => [n.网络,{width:n.线宽 ?? (n.类型==='地' ? 20 : 27)}]));
  const holes = board.安装孔.map(({ref:id,at:[x,y],pad}) => ({id,kind:'mountingHole',pads:[{layers:[1,2]}],
    bbox:G.rect(x-pad/2,y-pad/2,x+pad/2,y+pad/2)}));
  const s = {parts,board,holes,side,targets,ctx:buildContext({design}),fixed:new Map(),cache:new Map(),clearance:CRYSTAL_CLEARANCE};
  s.locked = new Set([...data.parts.filter(p => p.locked).map(p => p.位号),
    ...input.filter(r => r.locked || r.锁定).map(r => r.ref)]);
  for (const r of input.filter(complete)) s.fixed.set(r.ref,placed(s,r));
  if (!targets || typeof targets!=='object' || Array.isArray(targets)) throw Error('--targets 应为位号到目标引脚的对象');
  for (const [id,target] of Object.entries(targets)) {
    const group = confirmedGroups(groups).find(g => g.main!==id && g.refs.includes(id));
    const q = s.fixed.get(group?.main)?.pads.find(p => pin(p)===target);
    if (!q?.net || q.net==='NC' || s.ctx.isGround(q.net) || !parts.get(id).焊盘.some(p => p.net===q.net) || only && only!==group.main)
      throw Error(`--targets ${id} → ${target}：须指定本组已摆主件的同网非地引脚`);
  }
  return s;
}

function jobsFor(s,groups,opts,reasons) {
  const jobs = [];
  function schedule(main,units,independent=false) {
    const refs = new Set([main,...units.flatMap(u => u.ids)]);
    const move = [...refs].filter(id => id!==main && !s.locked.has(id) && (!s.fixed.has(id) || opts.redo || opts.side || s.targets[id]));
    if (!move.length) return;
    if (!s.fixed.has(main)) {
      for (const u of units) for (const id of u.ids) if (!s.fixed.has(id)) reasons.set(id,independent?'独立小组须先摆一件':`主件 ${main} 未摆`);
      return;
    }
    const tht = move.find(id => through(s.parts.get(id)));
    if (opts.side==='bottom' && tht) throw Error(`${tht} 是直插件，只能放正面 top`);
    jobs.push({main,units,refs,move,independent});
  }
  for (const g of groups.分组) if (!opts.only || opts.only===g.主件) {
    const units = g.小组.map(u => {
      for (const m of u.成员) if (m.状态!=='确定' && !s.fixed.has(m.位号)) reasons.set(m.位号,'待定未选');
      return {...u,ids:u.成员.filter(m => m.状态==='确定').map(m => m.位号)};
    }).filter(u => u.ids.length);
    schedule(g.主件,units);
  }
  if (!opts.only) for (const u of groups.独立小组) schedule(u.成员.find(id => s.fixed.has(id)),[{...u,ids:u.成员}],true);
  const clock = j => Number(j.units.some(u => u.核心));
  return jobs.sort((a,b) => clock(b)-clock(a));
}

function inspect(s,data,job,index) {
  const {fixed,items,reasons} = s, all = [...fixed.values()], rows = all.map(p => p.row);
  const parts = data.parts.filter(p => fixed.has(p.位号));
  const errors = check({...data,parts},rows);
  const moved = new Set(items.map(r => r.ref));
  const obstacles = all.concat(s.holes);
  const spacing = spacingPairs(obstacles).filter(pair => pair.some(o => moved.has(o.id))).map(pair => pair.map(o => o.id));
  const clearance = all.filter(p => p.kind==='crystal').flatMap(x => crystalClearance(x,obstacles,s.ctx).conflicts()
    .filter(p => moved.has(p.id) || moved.has(x.id)).map(p => [x.id,p.id]));
  const ex = positionedFrame(data,rows).ex;
  const layout = layoutChecks(ex,[{main:job.main,refs:[...job.refs]}]);
  const passes = layout.results.filter(r => tidy.includes(r.id) && r.severity==='should' && r.status==='pass').length;
  // 固定的组外主件自身不合规不能掩盖组内 must。跨组间距、净空在上面单独硬检查。
  const local = positionedFrame(data,rows.filter(p => job.refs.has(p.ref))).ex;
  const must = layoutChecks(local,[{main:job.main,refs:[...job.refs]}]).results.filter(r => r.severity==='must' && r.status==='fail').map(r => r.id);
  const members = all.filter(p => job.refs.has(p.id) && p.id!==job.main);
  const channels = lanes(s.ctx,fixed.get(job.main),members,all,job.refs);
  const blocked = conflicts(channels,members);
  const blockedCount = channels.filter(l => members.some(m => blocks(m,l))).length;
  const back = members.filter(p => p.row.side==='bottom').length;
  return {fixed,ex,items,reasons,detail:{index,must,back,errors,spacing,clearance,passes,channels,blocked,blockedCount,items,reasons:Object.fromEntries(reasons)}};
}
const order = ['合法且放全','合法且放全','must 级布局检查全部通过','背面件更少','局部引线全通','非地过孔更少','受阻通道更少','should 级整齐检查通过更多','线更短','序号更小'];
export function candidateScore(d) {
  const invalid = !!(d.errors.length || d.spacing.length || d.clearance.length), t = d.trial;
  return [+invalid,Object.keys(d.reasons).length,+!!d.must.length,d.back,+t.lines.some(l => !l.ok),t.vias,d.blockedCount,-d.passes,t.length,d.index];
}
function compare(a,b) {
  const x = a.detail.score, y = b.detail.score;
  return x.reduce((d,v,i) => d || v-y[i],0);
}
function select(s,data,job,opts) {
  const candidates = [], keys = new Set();
  for (const [i,v] of variants.entries()) {
    const candidate = { ...s,fixed:new Map(s.fixed),items:[],reasons:new Map() };
    // 旧位置始终留作退路。联合重摆时先释放整组，失败才带旧占位重试。
    if (!opts.transform) for (const id of job.move) candidate.fixed.delete(id);
    if (opts.transform) opts.transform(candidate,job);
    else generate(candidate,job,v);
    if (candidate.reasons.size && job.move.some(id => s.fixed.has(id))) {
      candidate.fixed = new Map(s.fixed); candidate.items = []; candidate.reasons.clear();
      generate(candidate,job,v);
    }
    const key = JSON.stringify(candidate.items);
    if (keys.has(key)) continue;
    keys.add(key);
    candidates.push(inspect(candidate,data,job,i+1));
    if (opts.transform) break;
  }
  const results = trial(candidates,job,s,opts.timeout);
  candidates.forEach(({detail:d},i) => {
    d.trial = results[i];
    d.score = candidateScore(d);
  });
  candidates.sort(compare);
  const winner = candidates[0];
  s.fixed = winner.fixed;
  const reason = candidates.length===1 ? '唯一方案' : order[winner.detail.score.findIndex((x,i) => x!==candidates[1].detail.score[i])];
  return {main:job.main,chosen:winner.detail,reason,candidates:candidates.map(c => c.detail)};
}

function finish(s,data,input,groups,results,reasons,opts) {
  const rows = new Map(input.map(r => [r.ref,{...r}]));
  const chosen = results.map(r => r.chosen), items = chosen.flatMap(c => c.items);
  for (const d of chosen) for (const [id,why] of Object.entries(d.reasons)) reasons.set(id,why);
  for (const id of s.parts.keys()) if (!s.fixed.has(id)) {
    if (!rows.has(id)) rows.set(id,{ref:id,x:null,y:null,rot:null,side:null});
    if (!reasons.has(id)) reasons.set(id,groups.主件.includes(id)?'主件须手摆':opts.only?'不在指定组':'没分组或不计');
  }
  for (const r of items) rows.set(r.ref,{...rows.get(r.ref),...s.fixed.get(r.ref).row});
  const moved = new Set(items.map(r => r.ref)), all = [...s.fixed.values(),...s.holes];
  const existing = spacingPairs(all.filter(o => !moved.has(o.id))).map(([a,b]) => `${a.id}–${b.id}`);
  const main = [], placed = [], caused = [];
  for (const x of all.filter(p => p.kind==='crystal')) for (const o of crystalClearance(x,all,s.ctx).conflicts()) {
    (moved.has(o.id)?placed:moved.has(x.id)?caused:main).push(`${x.id}–${o.id}`);
  }
  const result = [...rows.values()], layout = layoutChecks(positionedFrame(data,result).ex,confirmedGroups(groups),opts.assist);
  const lines = chosen.flatMap(c => c.trial.lines), blocked = chosen.flatMap(c => c.blocked);
  const fallback = chosen.filter(c => c.trial.fallback).length;
  const terminals = chosen.flatMap(c => c.trial.terminals);
  const local = {connected:lines.filter(l => l.ok).length,total:lines.length,trunk:terminals.filter(t => t.mode==='接干线').length,terminals};
  const header = [
    `局部引线 ${local.connected}/${local.total}；接干线 ${local.trunk} 个端子`,
    `放了 ${items.length} 件，其中背面 ${items.filter(r => r.side==='bottom').length} 件；没放 ${[...reasons.keys()].filter(k => !s.fixed.has(k)).length} 件`,
    `主件之间：间距不足 ${existing.length} 对`+(existing.length?'：'+existing.join('、'):''),
    ...(all.some(o => o.kind==='crystal')?[`主件之间：晶振净空 ${main.join('、') || '无冲突'}；晶振净空：新摆小件 ${placed.join('、') || '无冲突'}；由晶振位置引起的 ${caused.join('、') || '无冲突'}`]:[]),
    `候选（相对次选）：${results.map(r => `${r.main} #${r.chosen.index} ${r.reason}`).join('、') || '无'}；超时改几何检查 ${fallback} 组`,
    `出线通道 ${chosen.reduce((n,c) => n+c.channels.length,0)} 条：${blocked.join('；') || '无阻挡'}；布局检查：${layout.totals}`,
  ];
  const failed = lines.filter(l => !l.ok).map(l => `${l.pad} → ${l.target}（${l.net}）：没布通${l.blocker?`，直连受 ${l.blocker} 阻挡`:''}`);
  const summary = [header.slice(0,-2).join('；'),[...header.slice(-2),...failed].join('；'),
    ...[...reasons].map(([id,why]) => `${id}：${why}${s.fixed.has(id)?'，保留原位':''}`),
    ...items.map(r => {
      const links = lines.filter(l => l.pad.startsWith(r.ref+'.') || l.target.startsWith(r.ref+'.'));
      const lead = links.find(l => l.pad.startsWith(r.ref+'.'));
      const status = !links.length?'无局部线':links.every(l => l.ok)?'通':'没布通';
      return `${r.pad || lead?.pad || r.ref} → ${r.target || lead?.target || '—'} ${r.edge || ''}${r.row?`第${r.row}排`:''} ${r.mode} ${r.rot}° ${r.side} ${status}` +
        terminals.filter(t => t.pad.startsWith(r.ref+'.')).map(t => `；${t.pad} ${t.mode}`).join('');
    })
  ];
  // 留一行给命令行的最终合法性结论。
  if (summary.length>29) summary.splice(28,Infinity,`其余 ${summary.length-28} 行见明细 JSON`);
  return {rows:result,summary:summary.join('\n'),details:{local,fallback,results,reasons:Object.fromEntries(reasons),layout}};
}

// 只重试一次相邻两组，不移动手摆件、已有摆放或晶振组。新组合必须都合法、齐件、过 must。
function retryDecoupling(s,data,jobs,results,before,result,opts) {
  const job = jobs[results.length];
  const movable = j => !j.independent && !j.units.some(u => u.核心);
  if (opts.side || opts.redo || !movable(job) || !result.chosen.back) return;
  const caps = new Set(job.units.filter(u => u.类型==='去耦电容').flatMap(u => u.ids));
  const back = result.chosen.items.filter(p => caps.has(p.ref) && p.side==='bottom');
  if (!back.length) return;
  const index = results.findIndex((r,i) => movable(jobs[i]) && r.chosen.items.some(p =>
    p.side==='top' && back.some(c => G.rectGap(before.get(p.ref).bbox,s.fixed.get(c.ref).bbox)<150)));
  if (index<0) return;
  const retry = {...s,fixed:new Map(before)};
  for (const p of results[index].chosen.items) retry.fixed.delete(p.ref);
  const valid = c => !c.errors.length && !c.spacing.length && !c.clearance.length && !c.must.length && !Object.keys(c.reasons).length;
  const first = select(retry,data,job,opts);
  if (!valid(first.chosen) || first.chosen.back>=result.chosen.back) return;
  const second = select(retry,data,jobs[index],opts);
  if (!valid(second.chosen) || second.chosen.back>results[index].chosen.back) return;
  s.fixed = retry.fixed;
  results[index] = second;
  return first;
}

// 两步共用同一把尺。候选必须齐件、合法，不用去耦退步换取少打过孔。
export function chooseBoard(data,groups,candidates,roles) {
  const valid = candidates.filter(c => !check(data,c.rows).length);
  if (!valid.length) return candidates[0];
  const quality = c => c.details.layout.results.reduce((n,r) =>
    n + (r.status!=='fail' ? 0 : r.severity==='must' ? 2 : Number(r.id==='WL-PWR-001')),0);
  const best = Math.min(...valid.map(quality));
  const pool = valid.filter(c => quality(c)===best);
  for (const c of pool) c.details.board = boardTrial(data,groups,c.rows,roles);
  const compare = (a,b) => b.connected-a.connected || a.vias-b.vias;
  return pool.sort((a,b) => compare(a.details.board,b.details.board))[0];
}

export function arrange(data,input,groups,opts={}) {
  const s = initial(data,input,groups,opts), reasons = new Map();
  const jobs = jobsFor(s,groups,opts,reasons), results = [];
  for (const job of jobs) {
    const before = s.fixed, result = select(s,data,job,opts);
    results.push(retryDecoupling(s,data,jobs,results,before,result,opts) || result);
  }
  const base = finish(s,data,input,groups,results,reasons,opts);
  if (!opts.wholeBoard || check(data,base.rows).length) return base;
  const candidates = [base];
  // 只换一组，优先比较端子多的组。其他组不重摆，仍要复核全板的间距和净空。
  const jobsBySize = results.slice().sort((a,b) => b.chosen.items.length-a.chosen.items.length);
  for (const r of jobsBySize) {
    for (const c of r.candidates.slice(1)) {
      if (candidates.length>=3) break;
      if (c.score[0] || c.score[1] || c.must.length || c.back>r.chosen.back || c.items.length!==r.chosen.items.length) continue;
      const fixed = new Map(s.fixed);
      for (const {ref,x,y,rot,side} of c.items) fixed.set(ref,placed(s,{ref,x,y,rot,side}));
      const all = [...fixed.values(),...s.holes], moved = new Set(c.items.map(p => p.ref));
      if (spacingPairs(all).some(pair => pair.some(p => moved.has(p.id))) ||
          all.some(p => p.kind==='crystal' && crystalClearance(p,all,s.ctx).conflicts().some(q => moved.has(p.id) || moved.has(q.id)))) continue;
      const alt = results.map(x => x===r ? {...r,chosen:c,reason:'整板试布择优'} : x);
      candidates.push(finish({...s,fixed},data,input,groups,alt,new Map(reasons),opts));
    }
  }
  const winner = chooseBoard(data,groups,candidates,opts.roles);
  winner.summary = trialText(winner.details.board)+'\n'+winner.summary;
  return winner;
}

export function moveGroup(data,input,groups,opts) {
  const {group:main,by,to,rotate} = opts, s = initial(data,input,groups,{only:main});
  const origin = s.fixed.get(main)?.row;
  if (!origin) throw Error('需要 --group 指定已摆主件');
  if ((by===undefined)===(to===undefined)) throw Error('--by 与 --to 必须二选一');
  const pair = (by ?? to).split(',');
  if (pair.length!==2 || pair.some(v => !v.trim() || !Number.isFinite(+v))) throw Error('坐标应为 x,y');
  if (rotate!==undefined && ![90,180,270].includes(+rotate)) throw Error('--rotate 限 90、180、270');
  const angle = +(rotate || 0), x = +pair[0]+(by?origin.x:0), y = +pair[1]+(by?origin.y:0);
  const refs = new Set(confirmedGroups(groups).find(g => g.main===main).refs);
  for (const id of refs) if (s.locked.has(id)) throw Error(id+' 已锁定，不能整组移动');
  function transform(c) {
    for (const ref of refs) if (s.fixed.has(ref)) {
      const r = s.fixed.get(ref).row, [dx,dy] = G.rotate(r.x-origin.x,r.y-origin.y,angle);
      const row = {...r,x:x+dx,y:y+dy,rot:G.normAngle(r.rot+angle)};
      c.fixed.set(ref,placed(c,row));
      c.items.push({...row,mode:'整组移动'});
    }
  }
  const result = select(s,data,{main,refs,move:[...refs]},{...opts,transform});
  return finish(s,data,input,groups,[result],new Map(),{...opts,only:main});
}

// 第 2 步只生成本组的几何候选，不展开整板或试布线。
export function localTrial(data,groups,row) {
  const root = {...row,x:5000,y:5000};
  const s = initial({...data,board:{...data.board,width:10000,height:10000,安装孔:[]}},[root],groups,{});
  const job = jobsFor(s,groups,{},new Map()).find(j => j.main===row.ref);
  if (job) {
    s.items = [];
    s.reasons = new Map();
    generate(s,job,variants[0]);
  }
  const box = G.unionRect([...s.fixed.values()].map(p => p.bbox));
  // 试摆剩下的件按单排留位，避免无可用槽位时低估面积。
  for (const id of job?.move ?? []) if (!s.fixed.has(id)) {
    const b = s.parts.get(id).占位框;
    box.x2 += b.x2-b.x1+12;
    box.y2 = Math.max(box.y2,box.y1+b.y2-b.y1);
  }
  return G.placeRect([-root.x,-root.y,0],box);
}
