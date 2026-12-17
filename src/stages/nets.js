import path from 'node:path';
import { read, save, lockedSync } from '../util/atomic.js';
import { json, load } from '../exam/pack.js';
import { classify, HEADER_NAME, PCB_RULE_DEFAULTS } from '../lint/context.js';
import { SUPPLY_NET } from '../lint/power-nets.js';
import { examNetlist, resolveGroups, describeGroups } from '../placement/choices.js';

export const roles = ['地','电源','局部电源','时钟','模拟','对外接口','普通'];
export const widths = board => ({ 地:20, 电源:27, 局部电源:board.规则?.trackWidth ?? PCB_RULE_DEFAULTS.trackWidth });
const ground = /^(?:[ADPS]?GND|VSS)\d*$/i;
const clock = /(?:^|[_/+-])(?:[MBLS]?CLK|BICK|LRCK|SCK|XTAL|XIN|XOUT)\d*(?:$|[_/+-])/i;
const analog = /(?:^|[_/+-])(?:AIN|AOUT|VREF|VCOM|MIC|AGND)(?:[PN]?\d*)?(?:$|[_/+-])/i;
const manual = x => ['AI','作者'].includes(x?.来源);

function localPower(parts, name, rails) {
  let chips = 0, caps = 0;
  for (const p of parts) {
    if (p.kind === 'ic') { chips++; continue; }
    const pins = Object.values(p.pins), other = pins.find(n => n !== name);
    if (pins.length !== 2 || !other) return false;
    if (p.kind === 'capacitor' && rails.get(other) === '地') caps++;
    else if (!['resistor','inductor','ferrite'].includes(p.kind) || rails.get(other) !== '电源') return false;
  }
  return chips === 1 && caps > 0;
}

// 先识别干线，避免局部支路的判断依赖网表顺序。每网一个主角色，接口证据另记。
export function suggest(data, previous = {}) {
  const { parts } = examNetlist(data.parts, data.nets);
  const members = new Map(data.nets.map(n => [n.网络, []])), rails = new Map();
  for (const p of parts) {
    p.kind = classify(p);
    if (p.kind === 'other' && HEADER_NAME.test(p.ic)) p.kind = 'connector';
    if (/振荡器|oscillator/i.test(p.ic)) p.kind = 'crystal';
    for (const n of new Set(Object.values(p.pins))) members.get(n)?.push(p);
  }
  const defaults = widths(data.board), result = Object.create(null);
  for (const { 网络:n, 类型 } of data.nets) {
    const role = manual(previous[n]) ? previous[n].角色 : ['地','电源'].includes(类型) ? 类型 :
      ground.test(n) ? '地' : SUPPLY_NET.test(n) ? '电源' : null;
    if (role) rails.set(n,role);
  }
  for (const { 网络:n, 类型 } of data.nets) {
    const ps = members.get(n), port = ps.some(p => p.kind === 'connector');
    const put = (角色,来源,理由,状态 = '待确认') => {
      result[n] = { 角色, 状态, 来源, 理由, ...(defaults[角色] && { 线宽:defaults[角色] }), ...(port && { 接口:true }) };
    };
    if (manual(previous[n])) result[n] = previous[n];
    else if (rails.has(n)) {
      if (类型 === '信号') put(rails.get(n),'网名','网名符合' + rails.get(n) + '命名');
      else put(类型,'原理图符号','原理图标有' + 类型 + '符号','确定');
    } else if (ps.some(p => p.kind === 'crystal')) put('时钟','结构','连接晶振或振荡器','确定');
    else if (localPower(ps,n,rails)) put('局部电源','结构','单芯片私网，有对地电容，其他支路仅经阻感或磁珠接电源');
    else if (clock.test(n)) put('时钟','网名','网名含时钟标记');
    else if (analog.test(n)) put('模拟','网名','网名含模拟信号标记');
    else if (port) put('对外接口','结构','连接外部接口','确定');
  }
  return result;
}

export function pending(groups, entries) {
  const members = groups.分组.flatMap(g => g.小组.flatMap(u => u.成员.filter(m => m.状态 !== '确定').map(m => m.位号)));
  return { 待定:members, 没分组:groups.没分组.map(m => m.位号),
    待确认:Object.keys(entries).filter(n => entries[n].状态 !== '确定') };
}

function summary(dir, groups, entries) {
  const 模块 = groups.分组.map(g => ({ 主件:g.主件, 成员数:g.小组.reduce((s,u) => s+u.成员.length,0) }));
  const 未处理 = pending(groups, entries);
  const lines = ['# 电路要点', '', ...Object.entries(未处理).map(([k,v]) => `- ${k}：${v.join('、') || '无'}`), '', '## 关键网络'];
  for (const role of roles) {
    const names = Object.keys(entries).filter(n => entries[n].角色 === role);
    if (names.length) lines.push(`- ${role}：${names.join('、')}`);
  }
  lines.push('', '## 模块', ...模块.map(m => `- ${m.主件}：${m.成员数} 件`));
  if (lines.length > 40) lines.splice(39, Infinity, '其余见电路要点.json');
  save(path.join(dir,'电路要点.json'), { 网络:entries, 模块, 未处理 });
  save(path.join(dir,'电路要点.md'), Buffer.from(lines.map(s => s.replace(/[\r\n]/g,' ')).join('\n')+'\n'));
}

export function writeGroups(dir, groups, entries = read(path.join(dir,'电路要点.json')).网络) {
  save(path.join(dir,'分组.json'), Buffer.from(json(groups)));
  save(path.join(dir,'分组.md'), Buffer.from(describeGroups(groups)));
  summary(dir, groups, entries);
}

// 用未确认网表再生，否决可以恢复为信号；原始数据不从上次生成的线宽反推。
export function updateNets(dir, changes, source = 'AI') {
  return lockedSync(path.join(dir,'进度.json'), () => {
    const data = load(dir), file = name => path.join(dir,name+'.json');
    data.nets = read(file('原始网络'));
    const old = read(file('电路要点'))?.网络 || {};
    let entries = suggest(data, old), defaults = widths(data.board);
    if (changes !== undefined) {
      if (!changes || typeof changes !== 'object' || Array.isArray(changes) || !Object.keys(changes).length) throw Error('需要网络到角色的对象');
      const names = new Set(data.nets.map(n => n.网络));
      for (const [n,v] of Object.entries(changes)) {
        if (!names.has(n)) throw Error(`未知网络 ${n}`);
        if (source !== '作者' && old[n]?.来源 === '作者') throw Error(`${n} 已由作者确认，AI 不能修改，请作者在看板上更改`);
        const role = v === '普通' ? v : v?.角色;
        if (!roles.includes(role)) throw Error(`${n} 角色无效`);
        const reason = v?.理由 ?? (role === '普通' ? '否掉建议' : `确认${role}`);
        if (typeof reason !== 'string' || !reason.trim()) throw Error(`${n} 请填写理由`);
        const width = v?.线宽 === undefined ? defaults[role] : v.线宽;
        if (defaults[role] ? !(Number.isFinite(width) && width > 0) : width !== undefined) throw Error(`${n} 线宽无效，仅地和供电网络可填正数`);
        entries[n] = { 角色:role, 状态:'确定', 来源:source, 理由:reason, ...(width && { 线宽:width }), ...(entries[n]?.接口 && { 接口:true }) };
      }
      entries = suggest(data,entries);
    }
    for (const n of data.nets) {
      const item = entries[n.网络];
      delete n.线宽;
      n.类型 = '信号';
      if (item?.状态 === '确定' && item.线宽) {
        n.类型 = item.角色 === '地' ? '地' : '电源';
        n.线宽 = item.线宽;
      }
    }
    const positions = read(file('原理图位置'), {}), previous = read(file('分组'))?.选择 || {};
    // 角色变化可能拆开或合并原来的小组。只沿用仍适用的选择。
    let groups;
    try { groups = resolveGroups(data,positions,previous); }
    catch {
      const kept = Object.create(null);
      for (const [id,target] of Object.entries(previous)) {
        try { resolveGroups(data,positions,{...kept,[id]:target}); kept[id] = target; }
        catch { /* 不再是可选择的成员或候选，按新网表重新判断 */ }
      }
      groups = resolveGroups(data,positions,kept);
    }
    save(file('网络'), Buffer.from(json(data.nets)));
    writeGroups(dir,groups,entries);
    return entries;
  });
}

export function choose(dir,changes = {},reset = false) {
  return lockedSync(path.join(dir,'进度.json'), () => {
    const previous = reset ? {} : read(path.join(dir,'分组.json'))?.选择;
    const groups = resolveGroups(load(dir), read(path.join(dir,'原理图位置.json'),{}), previous, changes);
    writeGroups(dir,groups);
    return groups;
  });
}
