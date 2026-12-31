import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { read, save, lockedSync } from '../util/atomic.js';
import { runLint } from '../lint/index.js';
import { loadRules, DEFAULT_RULES } from '../lint/load.js';
import { runDrcLite, connectivity } from '../drc-lite/check.js';
import { stitchVias } from '../floorplan/expand.js';
import { groundGroups, pourRules } from '../route/ground.js';
import { importProject } from '../import/index.js';
import { pcbProject } from '../client/pcb-project.js';
import { exportEpro2 } from '../import/export.js';
import { verifyPcb } from '../client/finish.js';
import { currentBoard, boardName, applyRoles } from './current.js';
import { boardPlan, lockedNets } from './trunks.js';
import { innerPlan, layerName } from '../geom/layers.js';
import { lintIssues, moduleAdvice, writeReport } from './final-report.js';

export function finishInput(dir,board = currentBoard(dir)) {
  const locks = lockedNets(boardPlan(dir));
  const state = read(path.join(dir,'进度.json'));
  const source = state?.原工程;
  const existing = state?.已有PCB;
  const needsSource = existing || fs.existsSync(path.join(dir,'original.epro2'));
  const signature = createHash('sha256').update(JSON.stringify([board,source,[...locks],
    read(path.join(dir,'电路要点.json'))?.网络])).digest('hex');
  const localPower = board.design && applyRoles(dir,board.design);
  return {...board,signature,locks,localPower,source,existing,needsSource};
}

function sourceBytes({source,needsSource}) {
  if (!source) {
    if (needsSource) throw Error('缺少原工程路径或哈希，请重新导入原工程');
    return null;
  }
  let bytes;
  try { bytes = fs.readFileSync(source.path); }
  catch { throw Error('原工程已移动或无法读取：'+source.path); }
  if (createHash('sha256').update(bytes).digest('hex') !== source.sha256)
    throw Error('原工程内容已变化，请重新导入：'+source.path);
  return bytes;
}

export function currentReport(dir,input) {
  const report = read(path.join(dir,'终审报告.json'));
  if (report?.signature !== input.signature) return null;
  if (report.ok && (!report.out || !fs.existsSync(report.out) ||
      (!input.source && !fs.existsSync(path.join(path.dirname(report.out),'pcb/PCB1.epcb2'))))) return null;
  if (report.ok) try { sourceBytes(input); } catch { return null; }
  return report;
}

export function finishLint({design,geometry,localPower}) {
  return runLint({design,geometry,localPower,rulesDoc:loadRules(DEFAULT_RULES)}).results
    .filter(r=>r.status==='fail');
}

function drcIssues(design,geometry,rules) {
  const errors = runDrcLite(design,geometry).errors.map(e=>({
    rule:e.code,at:e.at,text:e.text,step:e.code==='DL-03' ? 3 : 4,
    net:[e.a,e.b].map(s=>s.match(/（(.+?)）/)?.[1]).filter(Boolean).join('/'),
    refs:[e.a,e.b].filter(s=>s.startsWith('pad ')).map(s=>s.slice(4).split('（')[0])
  }));
  for (const net of connectivity(design,geometry,rules).unconnected) {
    if (!rules && innerPlan(design).size && design.meta?.layout?.pours?.some(p=>p.net===net && (design.powers?.[net]==='down' || net==='GND'))) continue;
    errors.push({rule:'drc-lite 连通',net,step:4,text:'网络未通，回布线视图检查断点'});
  }
  return errors;
}

// 同一网络分几块画的铺铜，经别的那块连起来也算通：把每块铜各自的分组合并。
function joined([first,...rest]) {
  let groups = first;
  for (const next of rest) for (const {items} of next) {
    const ids = new Set(items.map(o=>o.id)), hit = groups.filter(g=>g.items.some(o=>ids.has(o.id)));
    groups = [{items:hit.flatMap(g=>g.items)},...groups.filter(g=>!hit.includes(g))];
  }
  return groups.sort((a,b)=>b.items.length-a.items.length);
}

// 地铜看所有铺地的层；内层整层的电源铜也要查，信号线和过孔可能把它切成几块。
export function brokenPours(design,geometry,rules) {
  const out = [], inner = new Set(innerPlan(design).keys());
  const ground = p => design.powers?.[p.net]==='down' || /^GND$/i.test(p.net);
  const byNet = new Map();
  for (const p of design.meta?.layout?.pours ?? []) byNet.set(p.net,[...(byNet.get(p.net) ?? []),p]);
  for (const [net,pours] of byNet) {
    if (!pours.some(p=>ground(p) || p.layers?.some(l=>inner.has(l)))) continue;
    const layers = [...new Set(pours.flatMap(p=>p.layers))].map(layerName).join('、');
    const groups = inner.size ? groundGroups(design,geometry,pours,rules).groups : joined(pours.map(p=>groundGroups(design,geometry,p,rules).groups));
    for (const group of groups.slice(1)) out.push(ground(pours[0]) ?
      {rule:'地铜连通',net,step:4,at:group.items[0].at,text:group.items[0].id+' 未接入主地铜'} :
      {rule:'电源铜连通',net,step:4,at:group.items[0].at,text:group.items[0].id+' 没有接到'+layers+'的 '+net+' 主铜，可能是铜被别的线切断，或附近缺过孔'});
  }
  return out;
}

// 只改内存中的交付副本，工程按次隔离。终审不改变进度和复查版本。
export function finish(dir,{exportProject=pcbProject,verify=verifyPcb}={}) {
  return lockedSync(path.join(dir,'终审报告.json'),()=>{
    const input = finishInput(dir);
    const {design,geometry,draft,locks} = input;
    const steps = [];
    let name = 'lint', out, advice=[];
    const pass = detail => steps.push({name,status:'通过',detail});
    function stop(issues,status='未通过',detail=issues.length+' 项') {
      steps.push({name,status,detail});
      return writeReport(dir,input,{steps,advice,issues,out,stop:name});
    }
    try {
      if (input.stale) throw Error('板框或安装孔已修改，请按当前板子重新布线');
      if (draft || !design || !geometry) throw Error(draft ? '请先保存手动草稿' : '缺少复查版本或底稿');
      const bad = finishLint(input);
      advice = [...lintIssues(bad,dir),...moduleAdvice(dir)];
      pass('建议 '+advice.length+' 项');
      name = 'drc-lite';
      const errors = drcIssues(design,geometry);
      if (errors.length) return stop(errors);
      pass('错误 0，未通 0');
      name = '地缝合孔';
      const vias = design.pcb.vias ??= [];
      const before = vias.length;
      const base = sourceBytes(input);
      const board = base ? boardName(dir,read(path.join(dir,'进度.json'))) : undefined;
      const pcb = base && importProject(base,{board,netlist:'pcb',allowNetlistDiff:true}).pcb;
      const rules = pourRules(pcb?.rules,!base);
      const tracks = design.pcb.tracks.length;
      stitchVias(design,geometry,{finish:true,lockedNets:locks,pourRules:rules});
      const after = [...drcIssues(design,geometry,rules),...brokenPours(design,geometry,rules)];
      if (after.length) return stop(after);
      pass('新增 '+(vias.length-before)+' 个，补地线 '+(design.pcb.tracks.length-tracks)+' 条');
      name = '导出嘉立创工程';
      const work = fs.mkdtempSync(path.join(dir,'交付-'));
      fs.mkdirSync(path.join(work,'reports'));
      save(path.join(work,'design.json'),design);
      if (base) {
        const result = exportEpro2({base,design,geometry,preserveSilk:true,initializeBlank:!input.existing,board,
          out:path.join(work,'WishBoard.epro2')});
        if (!result.ok) throw Error(result.error);
        out = result.out;
        pass('原工程副本');
      } else {
        out = exportProject(path.join(work,'project'),design,geometry);
        if (!out) throw Error('没有生成工程');
        pass('独立 PCB 工程');
      }
      name = '客户端 PCB DRC 和铺铜连通';
      const check = verify(work,design,geometry,base ? out : undefined,{board});
      const mismatch = check.issues?.find(i=>i.rule==='Netlist Error');
      if (base && mismatch) {
        // 客户端按标签原文分网。用交付副本复核，不能沿用导入时的别名推断。
        const {cmp} = importProject(out,{board,netlist:'pcb',allowNetlistDiff:true,labelAlias:'none',powerAlias:'none'});
        const merged = cmp?.differences.filter(d=>d.sch.length>1 && d.pcb.length===1)
          .map(d=>d.sch.map(n=>n.name).join(' 与 '));
        if (merged?.length) mismatch.text += ' 关闭别名推断后原理图 '+cmp.stats.schNets+
          ' 网，PCB '+cmp.stats.pcbNets+' 网。PCB 合并了 '+merged.join('、')+'。先核对原理图标签，勿直接应用拆网变更。';
      }
      if (check.issues?.length) return stop(check.issues,'未通过',check.summary);
      if (base) sourceBytes(input);
      if (finishInput(dir).signature !== input.signature) throw Error('检查期间板子已变化，请重新终审');
      if (check.skipped) {
        // 连不上客户端也把工程交出来，写明这项没做，由用户导入后自己查。
        steps.push({name,status:'没做',detail:check.reason});
        return writeReport(dir,input,{steps,advice,issues:[],out,unchecked:check.reason});
      }
      pass(check.summary);
    } catch (e) {
      return stop([{rule:name,step:draft || !design || !geometry ? 4 : 5,text:e.message}]);
    }
    return writeReport(dir,input,{steps,advice,issues:[],out});
  });
}
