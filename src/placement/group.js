// 只读电气信息。原理图符号位置需显式传入，绝不从 design.pcb / meta / blocks 推断。
import { buildContext, classify, HEADER_NAME } from '../lint/context.js';
import { SUPPLY_NET } from '../lint/power-nets.js';

const natural = (a, b) => a.localeCompare(b, 'en', { numeric: true });
const byId = (a, b) => natural(a.id, b.id);
const unique = list => [...new Set(list)];

export function isMain(part) {
  const kind = classify(part);
  return ['ic', 'connector', 'switch'].includes(kind) ||
    (kind === 'other' && (HEADER_NAME.test(part.ic) || Object.keys(part.pins).length >= 3));
}

function symbolDistance(members, main, positions) {
  const a = positions[main.id];
  let best = Infinity;
  for (const p of members) {
    const b = positions[p.id];
    if (a?.page == null || a.page !== b?.page || ![a.x, a.y, b.x, b.y].every(Number.isFinite)) continue;
    best = Math.min(best, Math.hypot(a.x - b.x, a.y - b.y));
  }
  return best;
}

// 只沿两端各有一个两脚小件的私网串接；不跨总线。晶振负载是例外，允许同网上还有芯片。
function clusters(small, onNet, signals, grounded) {
  const edges = new Map(small.map(p => [p, new Set()]));
  const two = p => Object.keys(p.pins).length === 2;
  function join(a, b) { edges.get(a).add(b); edges.get(b).add(a); }
  for (const [net, all] of onNet) {
    if (!signals(net)) continue;
    const items = all.filter(p => edges.has(p));
    if (all.length === 2 && items.length === 2 && items.every(two)) join(...items);
    const xtals = items.filter(p => p.kind === 'crystal');
    if (xtals.length === 1) for (const c of items) {
      if (c.kind === 'capacitor' && two(c) && grounded(c)) join(xtals[0], c);
    }
  }
  const seen = new Set(), result = [];
  for (const p of small) {
    if (seen.has(p)) continue;
    const group = [p];
    seen.add(p);
    for (const q of group) for (const other of edges.get(q)) {
      if (!seen.has(other)) { seen.add(other); group.push(other); }
    }
    result.push(group.sort(byId));
  }
  return result;
}

/** positions: { [位号]: {page, x, y} }。待定小组只在首选主件下列一次，不代表已确定。 */
export function group({ parts, powers, nets }, { positions = {} } = {}) {
  const ctx = buildContext({ design: { parts, powers, nets } });
  const mains = new Set(ctx.partList.filter(isMain).sort(byId));
  const small = ctx.partList.filter(p => !mains.has(p)).sort(byId);
  const groups = new Map([...mains].map(p => [p.id, { 主件: p.id, 小组: [] }]));
  const independent = [], unassigned = [];
  const ground = ctx.isGround;
  const supply = n => !ground(n) && (ctx.powerUp.has(n) || SUPPLY_NET.test(n));
  const signal = n => !ground(n) && !supply(n);
  const grounded = p => ctx.pinNets(p).some(ground);
  const onNet = new Map();
  for (const p of ctx.partList) for (const n of unique(ctx.pinNets(p))) {
    if (!onNet.has(n)) onNet.set(n, []);
    onNet.get(n).push(p);
  }
  for (const items of clusters(small, onNet, signal, grounded)) {
    const pins = items.flatMap(ctx.pinNets);
    const rails = unique(pins.filter(supply));
    const cap = items.length === 1 && items[0].kind === 'capacitor' && pins.length === 2 && rails.length === 1 && grounded(items[0]);
    const crystal = items.find(p => p.kind === 'crystal');
    const type = cap ? '去耦电容' : crystal ? '晶振及负载' : items.length > 1 ? '串联链' : '单件';
    const links = unique(cap ? rails : pins.filter(signal)).sort(natural);
    const targets = unique(links.flatMap(n => onNet.get(n)).filter(p => mains.has(p)));
    const ids = items.map(p => p.id).join('、');
    if (!targets.length) {
      // 只有两端都实接电源/地的闭合支路才判独立；悬空或仅有内部信号不猜。
      const ends = pins.filter(n => !signal(n));
      if (type === '串联链' && ends.length === 2 && rails.length && new Set(ends).size === 2) {
        independent.push({ 类型: type, 成员: items.map(p => p.id), 理由: `${ids} 串联，两端只接 ${ends.join(' 和 ')}，独立。` });
      } else {
        const why = !pins.length ? '没有有效连线' : cap ? `电源 ${rails[0]} 未接主件` : '无可归属的信号主件，也不是完整的独立串联支路';
        for (const p of items) unassigned.push({ 位号: p.id, 理由: `${p.id} ${why}。` });
      }
      continue;
    }
    const candidates = targets.map(p => ({ id: p.id, distance: symbolDistance(items, p, positions),
      pins: ctx.pinNets(p).filter(n => links.includes(n)).length }));
    candidates.sort((a, b) => a.distance - b.distance || b.pins - a.pins || byId(a, b));
    const refs = candidates.map(c => c.id);
    const pending = refs.length > 1;
    const order = '同页最近符号距离升序（跨页或缺失记 —），再按相关脚数降序、位号自然序：' +
      candidates.map(c => `${c.id}(${Number.isFinite(c.distance) ? c.distance.toFixed(1) : '—'}/${c.pins}脚)`).join('、');
    const evidence = cap ? `去耦电容一脚接 ${rails[0]}、一脚接地，该电源` : `${type}经信号 ${links.join('、')}`;
    const reason = `${ids} ${evidence}${pending ? `连接多个主件 ${refs.join('、')}，待定` : `只连 ${refs[0]}，归 ${refs[0]}`}。`;
    groups.get(refs[0]).小组.push({ 类型: type, ...(crystal && { 核心: crystal.id }), 成员: items.map(p => ({
      位号: p.id, 状态: pending ? '待定' : '确定', 理由: reason, ...(pending && { 候选: refs, 排序依据: order })
    })) });
  }
  return { 主件: [...groups.keys()], 分组: [...groups.values()], 独立小组: independent, 没分组: unassigned };
}
