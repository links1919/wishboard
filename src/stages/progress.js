import { lintIssues, moduleAdvice } from './final-report.js';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { read, save, lockedSync } from '../util/atomic.js';
import { load } from '../exam/pack.js';
import { check, positionedFrame } from '../exam/placement.js';
import { moduleCheck } from '../placement/modules.js';
import { layoutChecks } from '../placement/checks.js';
import { confirmedGroups } from '../placement/confirmed.js';
import { currentBoard, movedParts } from './current.js';
export { applyRoles } from './current.js';
import { finishInput, finishLint, currentReport } from './finish.js';
import { runDrcLite, connectivity } from '../drc-lite/check.js';
import { boardTrunks, boardPlan, lockedNets } from './trunks.js';
import { pending } from './nets.js';

export const names = ['看懂电路','模块落位','小件就位','模块互连','检查交付'];
const file = dir => path.join(dir,'进度.json');
export function boardDir({ placeDir, reviewDir, workDir }) {
  const dir = placeDir || workDir || (reviewDir && (path.basename(reviewDir) === 'review' ? path.dirname(reviewDir) : reviewDir));
  return dir && fs.existsSync(file(dir)) ? dir : null;
}
export function initial(existing = false, matched = true) {
  return { 当前:1, 已有PCB:existing, 网表已核对:matched, 步骤:names.map((名称,i) => ({ 名称,
    状态:i === 0 ? '进行中' : existing && i < 4 ? '跳过' : '未开始' })) };
}
function valid(n) { return Number.isInteger(n) && n >= 1 && n <= 5; }
export function progress(dir) {
  const p = read(file(dir));
  if (!p) throw Error('板子还不存在或缺少进度.json，请用 wish new 建板');
  if (!valid(p.当前) || p.步骤?.length !== 5 || names.some((name,i) => {
    const s = p.步骤[i];
    return s?.名称 !== name || (p.已有PCB && i > 0 && i < 4 ? s.状态 !== '跳过' :
      i+1 < p.当前 ? s.状态 !== '已过关' : i+1 > p.当前 ? s.状态 !== '未开始' :
      s.状态 !== '进行中' && !(i === 4 && s.状态 === '已过关'));
  })) throw Error('进度.json 步骤或状态无效');
  return p;
}
function placement(dir, n, add, advise) {
  const data = load(dir), rows = read(path.join(dir,'placement.json'));
  const groups = read(path.join(dir,'分组.json'));
  const invalid = new Set(), notes = [];
  const errors = check(data,rows,invalid,notes);
  const { ex } = positionedFrame(data,rows);
  const { results } = layoutChecks(ex,confirmedGroups(groups));
  if (n === 2) {
    const bad = !Array.isArray(rows) ? errors : confirmedGroups(groups).map(g => g.main).filter(id => invalid.has(id) || notes.some(x => x.refs.includes(id)));
    add('主件和接口已摆放且合法',bad,'wish place check --place <板目录>');
    const plan = moduleCheck(dir,data,groups,Array.isArray(rows)?rows:[]);
    advise([...lintIssues(results.filter(r=>r.status==='fail'),dir),...moduleAdvice(dir,plan)]);
    return plan;
  } else {
    add('确定成员已摆放且合法',errors,'wish place check --place <板目录>');
    advise([...lintIssues(results.filter(r=>r.status==='fail'),dir),...moduleAdvice(dir)]);
  }
}

// 摆放时换过的脚（和最初的接法比）。原理图后来又改过的不算。
function swapped(dir) {
  const rows = read(path.join(dir,'sch','换脚.json'),[]);
  if (!rows.length) return [];
  const net = new Map(read(path.join(dir,'原始网络.json'),[]).flatMap(n=>n.引脚.map(p=>[p,n.网络])));
  return rows.filter(r=>(net.get(r.pin) ?? null)===r.to);
}

// 连通、间距和规则检查在大板上要算几秒，页面打开、点确认会连着问。按内容记住最近几份，内容一变就重算。
const analyzed = new Map();
function analyze({design,geometry,localPower}) {
  const key = createHash('sha256').update(JSON.stringify([design,geometry,[...localPower || []]])).digest('hex');
  const hit = analyzed.get(key) || {};
  analyzed.delete(key);
  analyzed.set(key,hit);
  if (analyzed.size > 4) analyzed.delete(analyzed.keys().next().value);
  return {
    get open() { return hit.open ??= connectivity(design,geometry).unconnected; },
    get errors() { return hit.errors ??= runDrcLite(design,geometry).errors.length; },
    get lint() { return hit.lint ??= finishLint({design,geometry,localPower}); },
  };
}
function routed(dir,n,add,advise,items) {
  const start = 'wish route review start --place <板目录>';
  const board = currentBoard(dir,n===5);
  const {design,geometry,draft} = board;
  if (board.stale) add('布线匹配板框',['板框或安装孔已修改'],start);
  if (draft) add('手动修改已保存',['仍有草稿'],'先在看板保存，再运行 wish stage check');
  const missing = ['缺少复查版本'], ready = design && geometry;
  if (n === 5) {
    const cmd = 'wish stage finish --board <板目录>';
    if (!ready) { add('已有 PCB 或复查版本',missing,start); return {}; }
    const input = finishInput(dir,board);
    const report = currentReport(dir,input);
    const {lint,errors} = analyze(input);
    advise([...lintIssues(lint,dir),...moduleAdvice(dir)]);
    add('drc-lite 错误为 0',errors ? [errors+' 处'] : [],cmd);
    if (report?.unchecked) {
      add('工程已导出',[],cmd);
      items.push({label:'嘉立创正式检查',ok:true,unchecked:true,detail:'没做，'+report.unchecked,command:cmd});
    } else add('终审通过',report?.ok ? [] : [report?.conclusion || '终审未跑或已过期'],cmd);
    return {report};
  }
  add('已有复查版本',ready ? [] : missing,start);
  const known = ready && analyze(board), open = ready ? known.open : missing;
  const locks = lockedNets(boardPlan(dir));
  const trunks = boardTrunks(dir).map(net => ({net,connected:!!ready && !open.includes(net),locked:locks.has(net)}));
  const rows = read(path.join(dir,'placement.json')), moved = ready && Array.isArray(rows) ? movedParts(design,rows) : [];
  if (moved.length) advise([{rule:'摆放和布线不同',text:moved.length+' 个器件（'+moved.slice(0,6).join('、')+(moved.length>6?' 等':'')+'）。在这一步挪的不用管；退回改过摆放的，要重新运行 '+start+' 再 pick 新版本'}]);
  add('干线全部布通',ready ? trunks.filter(t => !t.connected).map(t => t.net) : missing,start);
  add('全部网络布通',open,start);
  add('drc-lite 错误为 0',!ready ? missing : known.errors ? [`${known.errors} 处`] : [],ready ? 'wish route review show --dir <板目录>/review' : start);
  if (ready) advise(lintIssues(known.lint,dir));
  return {trunks};
}

export function inspect(dir,n) {
  const p = progress(dir), items = [];
  let plan,routing;
  n ??= p.当前;
  if (!valid(n)) throw Error('步骤必须是 1～5');
  const add = (label, problems, command) => items.push({ label, ok:!problems.length, detail:problems.join('、'), command });
  const advise = list=>items.push(...list.map(i=>({label:i.rule,detail:i.text,ok:true,advice:true})));
  if (p.步骤[n-1].状态 === '跳过') add('已有 PCB，跳过',[],'');
  else if (n === 1) {
    const groups = read(path.join(dir,'分组.json')), entries = read(path.join(dir,'电路要点.json'))?.网络;
    const left = groups && entries && pending(groups,entries);
    const choose = 'wish place group --place <板目录> --choose 选择.json';
    add('没有待定成员',left?.待定 ?? ['请生成分组和电路要点'],choose);
    add('未分组器件已设独立或不计',left?.没分组 ?? ['请生成分组和电路要点'],choose);
    add('关键网络已确认',left?.待确认 ?? ['请运行 wish nets suggest'],'wish nets set --board <板目录> --file 角色.json');
    if (p.已有PCB) add('原理图与 PCB 网表一致或差异已确认',p.网表已核对 ? [] : ['网表未核对'],'核对后 wish import --allow-netlist-diff');
    const b = read(path.join(dir,p.已有PCB ? 'design.json' : '板子.json'));
    const board = p.已有PCB ? b?.board : b;
    add('有板框',board?.width > 0 && board.height > 0 ? [] : ['缺少有效板框'],'补板框后 wish stage check --board <板目录>');
  } else if (n <= 3) plan = placement(dir,n,add,advise);
  else routing = routed(dir,n,add,advise,items);
  const pins = n>1 ? swapped(dir) : [];
  if (pins.length) advise([{rule:'换过引脚',text:pins.length+' 个，程序要按 sch/换脚对照.md 写：'+pins.slice(0,6).map(r=>r.name+' 接 '+(r.to ?? '空')).join('、')+(pins.length>6 ? ' 等' : '')}]);
  return { n, name:names[n-1], items, plan, ...routing, ok:items.every(item => item.ok) };
}
export function pass(dir,who,expected) {
  return lockedSync(file(dir), () => {
    const p = progress(dir), n = p.当前, step = p.步骤[n-1];
    if (step.状态 !== '进行中' || (expected !== undefined && n !== expected)) throw Error('步骤已变化或已完成，请刷新');
    const check = inspect(dir,n);
    if (!check.ok) throw Error('不能过关：'+check.items.filter(x => !x.ok).map(x => x.label+'：'+x.detail).join('；'));
    Object.assign(step,{ 状态:'已过关', 过关时间:new Date().toISOString(), 确认人:who, 检查摘要:check.items.map(x => x.label+(x.advice?'：建议 '+x.detail:x.unchecked?'：没做':'：通过')) });
    const next = p.步骤.findIndex(s => s.状态 === '未开始');
    if (next >= 0) { p.当前 = next+1; p.步骤[next].状态 = '进行中'; }
    save(file(dir),p);
    return `${who==='自动检查'?'自动检查第':'用户确认第'} ${n} 步过关，${next < 0 ? '画板五步已完成' : '进入'+names[next]}` + (n === 3 ? '，请运行 route review start --place <板目录>' : '');
  });
}
export function back(dir,n) {
  return lockedSync(file(dir), () => {
    const p = progress(dir);
    if (!valid(n) || n > p.当前 || p.步骤[n-1].状态 === '跳过' || (n === p.当前 && p.步骤[n-1].状态 !== '已过关')) throw Error('只能退回已过关的步骤');
    p.当前 = n;
    for (const [i,s] of p.步骤.entries()) if (i+1 >= n && s.状态 !== '跳过') s.状态 = i+1 === n ? '进行中' : '未开始';
    save(file(dir),p);
    return p;
  });
}
