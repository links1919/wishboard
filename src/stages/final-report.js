import { loadRules, DEFAULT_RULES } from '../lint/load.js';
import { load } from '../exam/pack.js';
import { read } from '../util/atomic.js';
import { moduleCheck } from '../placement/modules.js';
import path from 'node:path';
import { save } from '../util/atomic.js';
import { buildContext } from '../lint/context.js';
import { previewViewport, renderRouteSvg } from '../route/preview.js';

const rationale=new Map(loadRules(DEFAULT_RULES).rules.map(r=>[r.id,r.rationale]));
export function moduleAdvice(dir,existing) {
  const groups = read(path.join(dir,'分组.json'));
  const rows = read(path.join(dir,'placement.json'));
  if (!groups || !Array.isArray(rows)) return [];
  const plan = existing ?? moduleCheck(dir,load(dir),groups,rows);
  // 预留框只用来给还没摆的小件估位置。小件都摆好后以实际摆放为准，不再劝人把模块摊开。
  const placed = rows.every(r=>Number.isFinite(r.x) && Number.isFinite(r.y));
  return [
    ...(placed ? [] : plan.overlaps.map(o=>({rule:'模块占地重叠',step:2,text:o.text+'，小件空间可能不足'}))),
    ...(placed ? [] : plan.bounds.map(text=>({rule:'模块边界',step:2,text:text+'，预留范围可能无法使用'}))),
    ...plan.edges.map(text=>({rule:'WL-MECH-001',step:2,text:text+'，外壳可能挡住插头'}))
  ];
}

export function lintIssues(results,dir) {
  if (dir && read(path.join(dir,'板子.json'))?.无需安装孔)
    results=results.filter(r=>!['WL-MECH-002','WL-MECH-003'].includes(r.id));
  return [...results].sort((a,b)=>Number(b.id==='WL-RTE-001')-Number(a.id==='WL-RTE-001')).flatMap(r => r.problems?.map(p => ({
    rule:r.id,net:p.net,step:1,text:[r.severity,rationale.get(r.id),p.text].join('，')+'。在电路要点确认供电角色和线宽后重检'
  })) || [{rule:r.id,step:/^WL-RTE/.test(r.id) ? 4 : /^WL-MECH/.test(r.id) ? 2 : 3,
    text:[r.severity,r.title,rationale.get(r.id),...(r.evidence||[]),r.fix].filter(Boolean).join('，')}]);
}

export const UNCHECKED = '工程已导出，嘉立创正式检查没做';
const clean = v => String(v).replace(/[\r\n]+/g,' ').replaceAll('|','｜');
function locate(issues,design,geometry,offset=0) {
  const pads = design && geometry ? buildContext({design,geometry}).pads : [];
  const aliases = design?.meta?.wishboard?.import?.netAliases || {};
  return issues.map((item,i) => {
    const {rule,text} = item;
    const netlist = /Netlist Error|Import Changes/i.test([rule,item.type,text].join(' '));
    const step = netlist ? 5 : item.step;
    const refs = item.refs?.length ? item.refs : Object.keys(design?.pcb.place || {}).filter(ref =>
      text.split(/[^\w]+/).includes(ref));
    const net = item.net || Object.keys(design?.nets || {}).find(n=>text.includes('（'+n+'）'));
    const actual = Object.keys(aliases).find(k=>aliases[k].includes(net)) || net;
    const pad = pads.find(p=>refs.includes(p.ref+'.'+p.num) || refs.includes(p.ref) && (!actual || p.net===actual))
      || pads.find(p=>p.net===actual);
    const at = (item.at || pad?.at || design?.pcb.place[refs[0]])?.slice(0,2).map(n=>Math.round(n*1000)/1000);
    const ref = refs.join('、') || (pad ? pad.ref+'.'+pad.num : '—');
    const name = net || pad?.net || '—';
    const position = at ? '('+at.join(', ')+') mil' : '全板';
    const fix = rule === 'WL-PWR-002' && actual !== net
      ? `。若确认 ${net} 是 ${actual} 的别名，在设计副本的 nets.${net}.width 填入 ${actual} 的已确认线宽（mil），再运行终审` : '';
    const action = netlist ? '在嘉立创里打开 PCB，从原理图导入变更，核对后重跑' : `回第 ${step} 步`;
    const line = clean(`#${i+1+offset} · ${rule} · ${ref} / ${name} · ${position} · ${action} · ${text}${fix}`);
    return {no:i+1+offset,rule,ref,net:name,at,step,line};
  });
}

function boardImage(design,geometry,issues) {
  const opts = {design,geometry,hotspots:{},metrics:{shortJumpers:{list:[]}}};
  const {X,Y} = previewViewport(design.board,opts);
  const marks = issues.filter(i=>i.at).map(({no,at}) =>
    `<g transform="translate(${X(at[0])} ${Y(at[1])})"><circle r="13" fill="#bb232f" stroke="white" stroke-width="2"/><text text-anchor="middle" y="5" font-size="14" font-weight="bold" fill="white">${no}</text></g>`);
  return renderRouteSvg(opts).svg.replace('</svg>',marks.join('')+'</svg>');
}

export function writeReport(dir,board,result) {
  const {design,geometry,version,signature} = board;
  const issues = locate(result.issues,design,geometry);
  const advice = locate(result.advice || [],design,geometry,issues.length);
  const {steps,out,stop,unchecked} = result;
  const ok = !stop;
  const conclusion = !ok ? `暂不能下单，停在${stop}（${steps.at(-1).status}），共 ${issues.length} 项`
    : (unchecked ? UNCHECKED+(board.source ? '' : '；缺原理图和丝印') : board.source ? '可以下单' : '电气检查通过；缺原理图和丝印，不能直接下单') + (advice.length ? `，有 ${advice.length} 条建议先看` : '');
  const report = {ok,version,signature,conclusion,stop,steps,out,unchecked,issues,advice};
  const lines = ['# 终审报告 · '+version,'','**'+conclusion+'**','',
    ...steps.map(s=>'- '+s.name+' · '+s.status+' · '+clean(s.detail)),''];
  if (out) lines.push('导出工程 `'+out+'`','');
  if (unchecked) lines.push('没做的原因：'+clean(unchecked)+'。下单前在嘉立创EDA 专业版里导入这个工程，按 Shift+B 重建铺铜，再点 设计 → 检查DRC，要 0 错误、没有剩余飞线。','');
  if (design && geometry) {
    save(path.join(dir,'终审整板.svg'),Buffer.from(boardImage(design,geometry,[...issues,...advice])));
    lines.push('![终审整板](终审整板.svg)','');
  }
  lines.push(...issues.map(i=>'- '+i.line),'');
  if (!board.source) lines.push('独立工程缺原理图和丝印，生产前请补齐。','');
  if (advice.length) lines.push('## 建议','',...advice.map(i=>'- '+(i.rule==='WL-RTE-001' ? '<span style="color:red">🔴 '+i.line+'</span>' : i.line)));
  save(path.join(dir,'终审报告.md'),Buffer.from(lines.join('\n')));
  save(path.join(dir,'终审报告.json'),report);
  return report;
}
