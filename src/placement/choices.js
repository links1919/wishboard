import { group } from './group.js';

export function examNetlist(devices, nets) {
  const parts = devices.map(p => ({ id: p.位号, ic: p.名称, value: p.值, footprint: p.封装,
    pins: Object.fromEntries(p.焊盘.map(q => [q.num, q.net || 'NC'])) }));
  const index = new Map(parts.map(p => [p.id, p])), powers = {};
  for (const n of nets) {
    if (n.类型 === '电源' || n.类型 === '地') powers[n.网络] = n.类型 === '电源' ? 'up' : 'down';
    for (const pin of n.引脚) {
      const dot = pin.indexOf('.'), p = index.get(pin.slice(0, dot));
      if (!p || dot < 1) throw Error(`无法匹配考场引脚 ${pin}`);
      p.pins[pin.slice(dot + 1)] = n.网络;
    }
  }
  return { parts, powers };
}

// 每次从网表重建，只继承按小组首成员保存的选择，不把手改的成员表当成移动授权。
export function resolveGroups(data, positions, previous = {}, changes = {}) {
  const design = examNetlist(data.parts, data.nets);
  const result = group(design, { positions });
  const pins = new Map(design.parts.map(p => [p.id, Object.values(p.pins).filter(n => n && n !== 'NC')]));
  const owners = new Map(result.分组.map(g => [g.主件, g]));
  const units = new Map(), originals = [];
  for (const g of result.分组) {
    for (const u of g.小组) {
      originals.push([g, u]);
      for (const m of u.成员) units.set(m.位号, u);
    }
    g.小组 = [];
  }
  const loose = new Map(result.没分组.map(m => [m.位号, m]));
  function normalize(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('选择应为位号到主件的对象');
    const out = new Map();
    for (const [id, target] of Object.entries(input)) {
      if (loose.has(id)) {
        if (!['独立','不计'].includes(target)) throw Error(`${id} 只能选独立或不计`);
        out.set(loose.get(id), target);
        continue;
      }
      const u = units.get(id);
      if (!u) throw Error(`${id} 不是可选择的小件`);
      const m = u.成员[0];
      const links = new Set(u.成员.flatMap(x => pins.get(x.位号)));
      const allowed = new Set([...(m.候选 || result.主件.filter(k => pins.get(k).some(n => links.has(n)))), '独立']);
      if (!allowed.has(target)) throw Error(`${id} 不能选 ${target}，可选：${[...allowed].join('、')}`);
      if (out.has(u) && out.get(u) !== target) throw Error(`${id} 同组选择矛盾`);
      out.set(u, target);
    }
    return out;
  }
  const picked = new Map([...normalize(previous), ...normalize(changes)]);
  const saved = [];
  result.没分组 = result.没分组.filter(m => {
    if (!picked.has(m)) return true;
    const target = picked.get(m);
    saved.push([m.位号, target]);
    if (target === '独立') result.独立小组.push({ 类型:'单件', 成员:[m.位号], 理由:'人工选择独立' });
    else (result.不计 ??= []).push({ ...m, 理由:'人工选择不计' });
    return false;
  });
  for (const [g, u] of originals) {
    if (!picked.has(u)) { g.小组.push(u); continue; }
    const m = u.成员[0], target = picked.get(u);
    saved.push([m.位号, target]);
    const source = { 来源: 'place group --choose', 原状态: m.状态, ...(m.状态 === '确定' && { 原主件: g.主件, 改判: g.主件 !== target }) };
    const reason = `人工${source.改判 ? '改判' : '选择'}：${target}。原判：${m.理由}`;
    if (target === '独立') result.独立小组.push({ ...u, ...source, 成员: u.成员.map(x => x.位号), 理由: reason });
    else {
      for (const x of u.成员) Object.assign(x, source, { 状态: '确定', 理由: reason });
      owners.get(target).小组.push(u);
    }
  }
  if (saved.length) result.选择 = Object.fromEntries(saved);
  return result;
}

export function describeGroups(result) {
  const text = ['# 分组', '', '待定暂列首选下，未选不摆。每组任选一员代表整组，也可选择独立。'];
  for (const g of result.分组) {
    text.push('', `## ${g.主件}`, '');
    for (const u of g.小组) {
      const m = u.成员[0];
      const options = m.状态 === '待定' ? `候选：${m.候选.join('、')}。${m.排序依据}。` : '';
      text.push(`- ${m.状态} · ${u.类型} ${u.成员.map(x => x.位号).join('、')}：${options}${m.理由}`);
    }
    if (!g.小组.length) text.push('暂无成员。');
  }
  for (const key of ['独立小组','没分组','不计']) {
    text.push('', `## ${key}`, '');
    for (const u of result[key] || []) text.push(`- ${u.位号 ?? u.成员.join('、')}：${u.理由}`);
  }
  return text.join('\n') + '\n';
}
