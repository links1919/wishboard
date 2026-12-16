import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as G from '../geom/index.js';
import { buildContext } from '../lint/context.js';
import { findPad } from '../lint/netgraph.js';
import { leads,pin,width } from './links.js';

// 保留组外焊盘的铜障碍，但断开端点，不能让同名电源把试布扩展到整板。
function prepare({ex,items},job,board) {
  const {design,geometry,holes} = structuredClone(ex);
  const absent = new Set(holes.filter(h => !board.安装孔.some(p => p.ref===h.ref)).map(h => h.ref));
  Object.assign(design.board,{width:board.width,height:board.height});
  design.meta.layout.board.cornerRadius = board.圆角;
  design.parts = design.parts.filter(p => !absent.has(p.id));
  design.meta.layout.keepouts = design.meta.layout.keepouts.filter(k => !absent.has(k.ref));
  geometry.footprints = geometry.footprints.filter(f => !absent.has(f.ref));
  for (const p of design.parts) if (!job.refs.has(p.id)) for (const n in p.pins) p.pins[n] = 'NC';
  for (const f of geometry.footprints) if (!job.refs.has(f.ref)) for (const q of f.pads) q.net = 'NC';
  const ctx = buildContext({design,geometry}), root = ctx.parts.get(job.main);
  const members = ctx.partList.filter(p => p!==root && job.refs.has(p.id));
  const lines = [];
  function add(a,b) {
    if (!a || !b || !a.net || ctx.isGround(a.net)) return;
    const pad = pin(a), target = pin(b);
    if (!lines.some(l => l.pad===pad && l.target===target)) lines.push({pad,target,net:a.net});
  }
  for (const r of items) add(findPad(ctx,r.pad),findPad(ctx,r.target));
  for (const {a,b} of leads(ctx,root,members)) if (!lines.some(l => l.pad===pin(a))) add(a,b);
  // 引线以外的组内支路（如两颗上拉的公共电源）也要试布。
  for (const net of new Set(ctx.pads.map(p => p.net))) if (net && !ctx.isGround(net)) {
    const pads = ctx.padsOfNet(net);
    if (new Set(pads.map(q => q.ref)).size<2) continue;
    const seen = [pads[0]];
    for (const q of pads.slice(1)) {
      if (!lines.some(l => l.pad===pin(q) || l.target===pin(q)))
        add(q,seen.filter(p => p.ref!==q.ref).sort((a,b) => G.dist(a.at,q.at)-G.dist(b.at,q.at))[0]);
      seen.push(q);
    }
    if (!lines.some(l => l.net===net)) add(pads.find(q => q.ref!==pads[0].ref),pads[0]);
  }
  return {design,geometry,lines};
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
  return {lines,vias:0,length:G.round(length,3),fallback:true};
}

export function trial(candidates,job,board,timeout=10000) {
  const inputs = candidates.map(c => prepare(c,job,board));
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
    return result;
  });
}
