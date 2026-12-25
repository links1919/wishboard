import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as G from '../geom/index.js';
import { read, save } from '../util/atomic.js';
import { load } from '../exam/pack.js';
import { positionedFrame } from '../exam/placement.js';
import { buildContext } from '../lint/context.js';
import { EDGE_THRESHOLD } from '../lint/mechanical.js';
import { confirmedGroups,candidateInput } from './confirmed.js';
import { localTrial,arrange,chooseBoard } from './arrange.js';
import { boardTrial, trialText, whyText } from './trial.js';
import { wires } from '../exam/metrics.js';
import { check } from '../exam/placement.js';

const located = r => Number.isFinite(r.x) && Number.isFinite(r.y);
const shift = (b,r) => G.placeRect([r.x,r.y,0],b);
const mil = d => Math.ceil(d*100-1e-7)/100+' mil';

export function estimate(data,groups,rows,previous=[]) {
  const members = confirmedGroups(groups);
  const roots = members.map(({main}) => {
    const r = rows.find(r => r.ref===main);
    return {ref:main,x:0,y:0,rot:[0,90,180,270].includes(r?.rot)?r.rot:0,side:r?.side==='bottom'?'bottom':'top'};
  });
  const ctx = buildContext(positionedFrame(data,roots).ex);
  return members.map(({main,refs},i) => {
    const root = roots[i], part = ctx.parts.get(main);
    const custom = previous.find(m => m.主件===main && m.来源==='作者');
    const b = G.expandRect(localTrial(data,groups,root),12);
    const w = custom?.宽 ?? Math.ceil(b.x2)-Math.floor(b.x1), h = custom?.高 ?? Math.ceil(b.y2)-Math.floor(b.y1);
    if (![w,h].every(x => Number.isFinite(x) && x>0)) throw Error(main+' 模块宽高无效');
    const x = custom?.左 ?? Math.floor(b.x1), y = custom?.下 ?? Math.floor(b.y1);
    if (![x,y].every(Number.isFinite)) throw Error(main+' 模块偏移无效');
    const connector = part.kind==='connector';
    return {主件:main,成员:refs,宽:w,高:h,左:x,下:y,来源:custom?'作者':'试摆',
      root,local:G.rect(x,y,x+w,y+h),body:part.bbox,connector,
      edge:connector && G.NORMAL_EDGE[ctx.facingOf(part).facing]};
  });
}

function persist(dir,modules) {
  const file = path.join(dir,'模块.json');
  const list = modules.map(({主件,成员,宽,高,左,下,来源}) => ({主件,成员,宽,高,左,下,来源}));
  if (JSON.stringify(read(file))!==JSON.stringify(list)) save(file,list);
}

function limits(board,m,row,box) {
  const distances = b => G.edgeDistances(b,board.width,board.height,board.圆角);
  const outside = -Math.min(...Object.values(distances(box)));
  let edge = 0;
  if (m.connector) {
    const d = distances(shift(m.body,row));
    edge = (d[m.edge] ?? Math.min(...Object.values(d)))-EDGE_THRESHOLD;
  }
  return {outside,edge};
}

export function moduleCheck(dir,data,groups,rows) {
  const modules = estimate(data,groups,rows,read(path.join(dir,'模块.json'),[]));
  persist(dir,modules);
  const boxes=[], overlaps=[], bounds=[], edges=[];
  for (const m of modules) {
    const ref = m.主件, row = rows.find(r => r.ref===ref);
    if (!row || !located(row)) continue;
    const box = shift(m.local,row), {outside,edge} = limits(data.board,m,row,box);
    if (outside>1e-6) bounds.push(ref+' 出板 '+mil(outside));
    if (edge>1e-6) edges.push(ref+' 靠板边还差 '+mil(edge));
    for (const h of data.board.安装孔) {
      const [x,y] = h.at;
      const inside = Math.max(0,Math.min(x-box.x1,box.x2-x,y-box.y1,box.y2-y));
      const d = h.r+inside-G.pointRectDist(h.at,box);
      if (d>1e-6) bounds.push(ref+' 压 '+h.ref+'，差 '+mil(d));
    }
    for (const b of boxes) if (G.rectsOverlap(b,box)) {
      const d = Math.min(box.x2-b.x1,b.x2-box.x1,box.y2-b.y1,b.y2-box.y1);
      overlaps.push({x1:Math.max(box.x1,b.x1),y1:Math.max(box.y1,b.y1),
        x2:Math.min(box.x2,b.x2),y2:Math.min(box.y2,b.y2),text:b.ref+' 与 '+ref+' 重叠，差 '+mil(d)});
    }
    boxes.push({ref,...box});
  }
  return {boxes,overlaps,bounds,edges};
}

// 优先保留已有合法位置，再按长边从大到小填空。信号网每跨一对模块记一票。
export function placeModules(data,groups,input,previous=[]) {
  const rows = structuredClone(input), board = data.board;
  const modules = estimate(data,groups,rows,previous);
  const fixed = [], todo = [], failed = [];
  const owner = new Map(modules.flatMap(m => m.成员.map(id => [id,m.主件])));
  const nets = data.nets.filter(n => n.类型==='信号').map(n => new Set(n.引脚.map(pin => owner.get(pin.split('.')[0]))));
  function fits(m,r,b) {
    const {outside,edge} = limits(board,m,r,b);
    return outside<=1e-6 && edge<=1e-6 && !board.安装孔.some(h => G.pointRectDist(h.at,b)<h.r)
      && !fixed.some(f => G.rectsOverlap(f.box,b));
  }
  for (const m of modules) {
    let row = rows.find(r => r.ref===m.主件);
    if (!row) rows.push(row={ref:m.主件});
    m.row = row;
    if (row.locked || row.锁定 || data.parts.some(p => p.位号===row.ref && p.locked)) {
      if (!located(row)) failed.push(row.ref);
      else {
        const box = shift(m.local,row);
        if (!fits(m,row,box)) failed.push(row.ref);
        fixed.push({row,box});
      }
    } else todo.push(m);
  }
  todo.sort((a,b) => Math.max(b.宽,b.高)-Math.max(a.宽,a.高));
  const pending = todo.filter(m => {
    const row = m.row;
    if (!located(row) || row.rot!==m.root.rot || row.side!==m.root.side) return true;
    const box = shift(m.local,row);
    if (!fits(m,row,box)) return true;
    fixed.push({row,box});
    return false;
  });
  function axis(min,max) {
    const values = [min,max];
    for (let x=Math.ceil(min/25)*25;x<max;x+=25) values.push(x);
    return values;
  }
  for (const m of pending) {
    const {row,local:b} = m;
    const weights = fixed.map(f => nets.filter(n => n.has(row.ref) && n.has(f.row.ref)).length);
    let best, score=Infinity;
    const xs = axis(-b.x1,board.width-b.x2), ys = axis(-b.y1,board.height-b.y2);
    for (const x of xs) for (const y of ys) {
      const pos = {x,y}, box = shift(b,pos);
      if (!fits(m,pos,box)) continue;
      const dist = r => Math.abs(x-r.x)+Math.abs(y-r.y);
      const center = dist({x:board.width/2,y:board.height/2});
      const cost = (located(row)?dist(row):0) + (m.宽>board.width/2 ? -center : center*.1)
        + fixed.reduce((a,f,i) => a+weights[i]*dist(f.row),0);
      if (cost<score) { best=pos; score=cost; }
    }
    if (!best) { failed.push(row.ref); continue; }
    Object.assign(row,m.root,best);
    fixed.push({row,box:shift(b,row)});
  }
  return {rows,failed,modules};
}

function preview(data,groups,rows) {
  // 主件候选只在内存里补小件。局部几何筛选后再试布整板。
  return arrange(data,rows,groups,{timeout:0});
}

export function tryOne(dir,file=path.join(dir,'placement.json'),data=load(dir)) {
  const groups = read(path.join(dir,'分组.json'));
  const {rows} = preview(data,groups,candidateInput(dir,data,file)), errors = check(data,rows);
  if (errors.length) return {errors};
  const {飞线交叉:cross} = wires(buildContext(positionedFrame(data,rows).ex));
  return {errors,cross,board:boardTrial(data,groups,rows,read(path.join(dir,'电路要点.json'))?.网络,{thorough:true})};
}
export function tryFile(dir,file,data) {
  const {errors,cross,board} = tryOne(dir,file,data);
  if (errors.length) throw Error(errors.join('；'));
  return trialText(board)+'\n飞线交叉 '+cross;
}

// 多个候选各开一个进程，最多占一半处理器，免得拖慢用户的电脑。
export async function tryFiles(dir,files) {
  const worker = fileURLToPath(new URL('./try-worker.js',import.meta.url)), todo = files.entries(), rows = [];
  const run = file => new Promise(done => {
    const child = spawn(process.execPath,[worker,dir,file],{windowsHide:true,stdio:['ignore','pipe','pipe']});
    let out = '', err = '';
    child.stdout.setEncoding('utf8').on('data',s => { out += s; });
    child.stderr.setEncoding('utf8').on('data',s => { err += s; });
    child.on('error',e => done({errors:[e.message]}));
    child.on('close',() => { try { done(JSON.parse(out)); } catch { done({errors:[err.trim().split('\n').at(-1) || '试布中断']}); } });
  });
  await Promise.all(Array.from({length:Math.max(1,Math.min(4,files.length,os.cpus().length>>1))},async() => {
    for (const [i,file] of todo) rows[i] = {file:path.basename(file),...await run(file)};
  }));
  const ok = rows.filter(r => !r.errors.length).sort((a,b) => b.board.connected-a.board.connected ||
    a.board.vias-b.board.vias || a.board.length-b.board.length);
  return [...ok.map((r,i) => [`${i+1}. ${r.file}：布通 ${r.board.connected}/${r.board.total}，非地过孔 ${r.board.vias}，飞线交叉 ${r.cross}，非地线长 ${r.board.length} mil`,
    ...whyText(r.board).map(s => '   '+s)].join('\n')),
  ...rows.filter(r => r.errors.length).map(r => `不合法 ${r.file}：${r.errors.slice(0,3).join('；')}`),
  '试布只粗布一遍，数字用来排序。过孔差两三个算持平，再看交叉和线长；入选的用 route review start 细布。'].join('\n');
}

export function modulesFile(dir,out=path.join(dir,'候选.json'),file=path.join(dir,'placement.json')) {
  if (/^(placement|模块|分组|板子|器件|网络|进度|电路要点)\.json[ .]*$/i.test(path.basename(out))) throw Error('--out 不能覆盖摆放或板数据');
  const data = load(dir), groups = read(path.join(dir,'分组.json'));
  const input = candidateInput(dir,data,file), previous = read(path.join(dir,'模块.json'),[]);
  const base = placeModules(data,groups,input,previous);
  const pool = [];
  function add(plan) {
    if (plan.failed.length) return;
    pool.push({...preview(data,groups,plan.rows),plan});
  }
  add(base);
  // 找跨模块信号最多的可动主件，比较原方向和两种转向，重新估算占地。
  const degree = m => data.nets.filter(n => n.类型==='信号' &&
    n.引脚.some(p => m.成员.includes(p.split('.')[0])) && n.引脚.some(p => !m.成员.includes(p.split('.')[0]))).length;
  const movable = base.modules.filter(m => !m.connector && m.来源!=='作者' &&
    !m.row.locked && !m.row.锁定 && !data.parts.some(p => p.位号===m.主件 && p.locked));
  const hub = movable.sort((a,b) => degree(b)-degree(a))[0];
  if (hub && degree(hub)) for (const angle of [90,180]) {
    const seed = base.rows.map(r => r.ref===hub.主件 ? {...r,rot:(hub.root.rot+angle)%360} : r);
    add(placeModules(data,groups,seed,previous));
  }
  const winner = pool.length && chooseBoard(data,groups,pool,read(path.join(dir,'电路要点.json'))?.网络);
  const result = winner ? winner.plan : base;
  save(out,result.rows);
  return {out,failed:result.failed,feedback:trialText(winner ? winner.details.board : null)};
}
