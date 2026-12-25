import fs from 'node:fs';
import path from 'node:path';
import { save } from '../util/atomic.js';
import { connect } from './index.js';
import { poursOf } from './stage.js';
import { parsePcbDrc, parsePour } from './parse.js';
import { teardropFills } from './teardrops.js';
import { clientGate } from '../verify/index.js';

// board 是多板工程里要检查的板名，单板工程不用给。
export function verifyPcb(work,design,geometry,copy,{board}={}) {
  const client = connect({logDir:path.join(work,'logs')});
  if (!client.ok) return {skipped:true,reason:client.reason};
  if (!copy) return check(client,work,design,geometry,false,path.join(work,'project'));
  const project = client.importCopy(copy,path.join(work,'check'));
  try { return check(client,work,design,geometry,true,project,board); }
  finally {
    // 临时检查工程用完就删，客户端还占着时留给系统清理。
    try { fs.rmSync(path.dirname(project),{recursive:true,force:true}); } catch {}
  }
}
function check(client,work,design,geometry,copy,project,board) {
  function run(name,args) {
    const r = client.run(project,name,args,{board});
    if (!r.ok || !r.value) throw Error(name+'：'+(r.error?.message || r.error || '客户端没有返回结果'));
    return r.value;
  }
  const fills = copy ? [] : teardropFills(design,geometry).fills;
  if (fills.length) {
    const td = run('teardrops',{fills,replace:true,save:true});
    if (td.errors?.length || td.saved === false) throw Error('泪滴写入失败 '+td.errors.join('、'));
  }
  const pours = poursOf(design);
  const raw = run('pour',copy ? {preserve:true,removeIslands:false,save:true} :
    {pours,inset:design.pcb.rules?.edgeClearance ?? 20,removeIslands:true,save:true});
  const pour = parsePour(raw,{nets:pours.map(p=>p.net)});
  const pcb = parsePcbDrc(run('pcb-drc'));
  save(path.join(work,'reports/pour.json'),{...pour,raw});
  save(path.join(work,'reports/pcb-drc.json'),pcb);
  const gate = clientGate(work);
  const issues = pcb.violations.map(v => ({...v,step:4,text:v.text || v.rule}));
  if (!pcb.ok && !issues.length) issues.push({rule:'PCB DRC',text:pcb.summary,step:5});
  for (const [net,count] of Object.entries(pour.ratlines.byNet)) {
    const point = raw.ratlines.sample?.find(s=>s.net===net)?.start;
    issues.push({rule:'铺铜连通',net,step:4,at:point && [point.x,point.y],text:'未通，剩 '+count+' 条飞线'});
  }
  if (raw.saved !== true || pour.ratlines.total === null || raw.ratlines?.hasMore ||
      pour.layers.length !== pours.flatMap(p=>p.layers).length || !pour.ok && !Object.keys(pour.ratlines.byNet).length) {
    issues.push({rule:'铺铜连通',step:5,text:pour.errors.join('、') || '铺铜、飞线或保存结果不完整'});
  }
  if ((gate.verdict !== 'pass' || pour.ratlines.total !== 0) && !issues.length)
    issues.push({rule:'客户端检查',step:5,text:gate.summary});
  return {issues,summary:pcb.summary+'，铺铜后飞线 '+(pour.ratlines.total ?? '未知')};
}
