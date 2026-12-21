import fs from 'node:fs';
import path from 'node:path';
import { read, save, lockedSync } from '../util/atomic.js';
import { load } from '../exam/pack.js';
import { check, positionedFrame } from '../exam/placement.js';
import { moduleCheck } from '../placement/modules.js';
import { layoutChecks } from '../placement/checks.js';
import { confirmedGroups } from '../placement/confirmed.js';
import { loadReviewState, loadVersionGeometry, manualHead } from '../route/review.js';
import { runDrcLite, connectivity } from '../drc-lite/check.js';
import { runLint } from '../lint/index.js';
import { loadRules, DEFAULT_RULES } from '../lint/load.js';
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
const must = results => results.filter(r => r.status === 'fail' && r.severity === 'must').map(r => r.id);

function placement(dir, n, add) {
  const data = load(dir), rows = read(path.join(dir,'placement.json'));
  const groups = read(path.join(dir,'分组.json'));
  const invalid = new Set(), notes = [];
  const errors = check(data,rows,invalid,notes);
  const { ex } = positionedFrame(data,rows);
  const { results } = layoutChecks(ex,confirmedGroups(groups));
  if (n === 2) {
    const bad = !Array.isArray(rows) ? errors : confirmedGroups(groups).map(g => g.main).filter(id => invalid.has(id) || notes.some(x => x.refs.includes(id)));
    add('主件和接口已摆放且合法',bad,'wish place check --place <板目录>');
    const holes = results.filter(r => /MECH-00[23]$/.test(r.id) && r.status !== 'pass').map(r => r.id);
    // 展开会按孔参数生成实际孔，不能把漏孔或手改孔表当成合规。
    if (data.board.安装孔.length !== ex.holes.length || ex.holes.some(h => !data.board.安装孔.some(k =>
      h.ref === k.ref && ['drill','pad','r'].every(key => Math.abs(k[key]-h[key]) < .01) &&
      h.at.every((v,i) => Math.abs(v-k.at[i]) < .01)))) holes.push('安装孔与孔参数不符');
    add('安装孔合规',holes,'核对板子.json 的孔参数，再运行 wish place check --place <板目录>');
    const plan = moduleCheck(dir,data,groups,Array.isArray(rows)?rows:[]);
    const command = 'wish place modules --place <板目录>';
    add('模块占地互不重叠',plan.overlaps.map(o => o.text),command);
    add('模块不出板、不压安装孔',plan.bounds,command);
    add('对外接口靠板边（WL-MECH-001）',plan.edges,command);
    return plan;
  } else {
    add('确定成员已摆放且合法',errors,'wish place check --place <板目录>');
    add('布局 must 失败为 0',must(results),'wish place check --place <板目录>');
  }
}

function routed(dir,n,add) {
  const review = path.join(dir,'review'), exists = fs.existsSync(path.join(review,'review.json'));
  const start = 'wish route review start --place <板目录>';
  let design, geometry;
  if (exists) {
    const state = loadReviewState(review), id = state.current;
    if (!/^(v\d+|alt[12])$/.test(id) || !Object.hasOwn(state.versions,id)) throw Error('无效复查版本');
    design = read(path.join(review,id,'design.json'));
    geometry = loadVersionGeometry(review,id);
    if (manualHead(review,state)?.cursor) add('手动修改已保存',['仍有草稿'],'先在看板保存，再运行 wish stage check');
  } else if (n === 5) {
    design = read(path.join(dir,'design.json'));
    geometry = read(path.join(dir,'geometry.json'));
  }
  let trunks;
  const missing = ['缺少复查版本'], ready = design && geometry;
  if (n === 4) {
    add('已有复查版本',ready ? [] : missing,start);
    const open = ready ? connectivity(design,geometry).unconnected : missing;
    const locks = lockedNets(boardPlan(dir));
    trunks = boardTrunks(dir).map(net => ({net,connected:!!ready && !open.includes(net),locked:locks.has(net)}));
    add('干线全部布通',ready ? trunks.filter(t => !t.connected).map(t => t.net) : missing,start);
    add('全部网络布通',open,start);
  } else {
    if (ready) applyRoles(dir,design);
    add('lint must 失败为 0',ready ? must(runLint({design,geometry,rulesDoc:loadRules(DEFAULT_RULES)}).results) : missing,
      !ready ? start : exists ? 'wish lint-pcb --design <当前版本>/design.json --geometry <复查目录>/geometry.json' :
        'wish lint-pcb --design <板目录>/design.json --geometry <板目录>/geometry.json');
  }
  const errors = ready && runDrcLite(design,geometry).errors;
  add('drc-lite 错误为 0',!ready ? missing : errors.length ? [`${errors.length} 处`] : [],ready ? 'wish route review show --dir <板目录>/review' : start);
  return trunks;
}

// 检查使用最新角色；不回写导入底稿或历史版本。
export function applyRoles(dir,design) {
  const entries = read(path.join(dir,'电路要点.json'))?.网络;
  if (!entries) return;
  for (const [name,e] of Object.entries(entries)) if (e.状态 === '确定') {
    if (e.线宽) {
      (design.powers ??= {})[name] = e.角色 === '地' ? 'down' : 'up';
      (design.nets ??= {})[name] = { ...design.nets[name], width:e.线宽 };
    } else delete design.powers?.[name];
  }
}

export function inspect(dir,n) {
  const p = progress(dir), items = [];
  let plan,trunks;
  n ??= p.当前;
  if (!valid(n)) throw Error('步骤必须是 1～5');
  const add = (label, problems, command) => items.push({ label, ok:!problems.length, detail:problems.join('、'), command });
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
  } else if (n <= 3) plan = placement(dir,n,add);
  else trunks = routed(dir,n,add);
  return { n, name:names[n-1], items, plan, trunks, ok:items.every(item => item.ok) };
}
export function pass(dir,who,expected) {
  return lockedSync(file(dir), () => {
    const p = progress(dir), n = p.当前, step = p.步骤[n-1];
    if (step.状态 !== '进行中' || (expected !== undefined && n !== expected)) throw Error('步骤已变化或已完成，请刷新');
    const check = inspect(dir,n);
    if (!check.ok) throw Error('不能过关：'+check.items.filter(x => !x.ok).map(x => x.label+'：'+x.detail).join('；'));
    Object.assign(step,{ 状态:'已过关', 过关时间:new Date().toISOString(), 确认人:who, 检查摘要:check.items.map(x => x.label+'：通过') });
    const next = p.步骤.findIndex(s => s.状态 === '未开始');
    if (next >= 0) { p.当前 = next+1; p.步骤[next].状态 = '进行中'; }
    save(file(dir),p);
    return `用户确认第 ${n} 步过关，${next < 0 ? '画板五步已完成' : '进入'+names[next]}` + (n === 3 ? '，请运行 route review start --place <板目录>' : '');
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
