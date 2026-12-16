// 评估器不参与分组。真值只依赖原始器件分类和独立提供的摆放（或模板功能块）。
import { isNC } from '../src/lint/context.js';
import { sameNetGaps } from '../src/exam/metrics.js';
import { isMain } from '../src/placement/group.js';

export const LIMIT = 300, CLOSE = 30; // mil；用未舍入数判定
const natural = (a, b) => a.localeCompare(b, 'en', { numeric: true });

export function placementAnswers(ctx) {
  const mainPads = ctx.pads.filter(q => isMain(q.part));
  return ctx.partList.filter(p => !isMain(p)).map(p => {
    const best = new Map();
    for (const pad of p.pads) {
      if (isNC(pad.net) || ctx.isGround(pad.net)) continue;
      for (const t of sameNetGaps(pad, mainPads)) {
        if (best.has(t.ref) && best.get(t.ref).gap <= t.gap) continue;
        best.set(t.ref, { ...t, net: pad.net, from: `${p.id}.${pad.num}` });
      }
    }
    const nearest = [...best.values()].sort((a, b) => a.gap - b.gap || natural(a.ref, b.ref));
    const [a, b] = nearest;
    return { 位号: p.id, 答案: [a && a.gap <= LIMIT ? a.ref : '独立'], 距离: nearest.slice(0, 2),
      接近: !!b && b.gap - a.gap <= CLOSE, 背面: !!ctx.meta.wishboard?.bottomParts?.[p.id] };
  });
}

export function blockAnswers({ parts, blocks }) {
  if (!blocks?.length) throw Error('没有功能块成员表，不能按功能块评分');
  const mains = new Set(parts.filter(isMain).map(p => p.id));
  return blocks.flatMap(block => {
    const refs = block.parts.filter(id => mains.has(id));
    return block.parts.filter(id => !mains.has(id)).map(id => ({ 位号: id, 功能块: block.title, 答案: refs.length ? refs : ['独立'] }));
  });
}

export function evaluate(result, answers) {
  const byId = new Map();
  for (const g of result.分组) for (const set of g.小组) for (const p of set.成员) {
    byId.set(p.位号, { ...p, 类型: set.类型, 首选: g.主件 });
  }
  for (const set of result.独立小组) for (const id of set.成员) {
    byId.set(id, { 状态: '独立', 首选: '独立', 理由: set.理由, 同组: set.成员 });
  }
  for (const p of result.没分组) byId.set(p.位号, { ...p, 状态: '没分组' });
  // 局部小件评直接归属；局部主件自己评上一级。两层各按位号计一次。
  for (const set of [...result.分组.flatMap(g => g.小组), ...result.独立小组]) {
    if (!set.局部主件) continue;
    for (const member of set.成员) {
      const id = member.位号 ?? member;
      if (id !== set.局部主件) byId.set(id, { 状态: '确定', 首选: set.局部主件, 理由: `私网归 ${set.局部主件}` });
    }
  }
  for (const p of result.不计 || []) byId.set(p.位号, { ...p, 状态: '不计', 首选: '不计' });
  const rows = answers.map(a => {
    const p = byId.get(a.位号);
    if (!p) throw Error(`${a.位号} 的主件分类或位号与输入不一致`);
    const first = a.答案.includes(p.首选);
    const hit = p.候选 ? p.候选.some(id => a.答案.includes(id)) : first;
    return { ...a, ...p, 命中: hit, 首选正确: first };
  });
  const count = (status, key) => rows.filter(r => r.状态 === status && (!key || r[key])).length;
  const total = rows.length - count('不计');
  const certain = count('确定'), ok = count('确定', '命中');
  return { 统计: { 非主件: total, 确定: certain, 确定正确: ok, 确定正确率: certain ? ok / certain : null,
    确定覆盖率: total ? certain / total : null, 待定: count('待定'), 候选命中: count('待定', '命中'),
    首选正确: count('待定', '首选正确'), 独立: count('独立'), 独立正确: count('独立', '命中'), 没分组: count('没分组'),
    没分组中答案独立: rows.filter(r => r.状态 === '没分组' && r.答案.includes('独立')).length }, 明细: rows };
}
