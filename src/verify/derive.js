// 从 design.json 的实际器件值反算指标，与 spec 的量化指标比较（wish verify 的“规格达标”关卡）。
// 指标从哪几个器件算，有两种来源，前者优先：
//   1. design.meta.wishboard.metrics：{ "period": { "fn": "ne555.astable", "args": { "ra": "R8", "rb": "R9", "c": "C6" } } }
//      args 的值是位号时取该器件的 value，否则按数值解析（"5V"、3.7）。第 4 步 compose（任务 03b）会写这一段。
//   2. 内置识别规则：按芯片引脚的连接关系找外围器件（见 RECOGNIZERS）。识别不唯一时不猜，记为“无法核对”。
import { FUNCS, evaluate } from '../metrics/registry.js';
import { toSI, formatIn } from '../metrics/units.js';
import { allMetrics, metricRange, isKnownMetric, METRIC_KEYS } from '../spec/metric-keys.js';

const partKind = (p) => (/^R\d/.test(p.id) ? 'R' : /^C\d/.test(p.id) ? 'C' : null);
const partLabel = (p) => p.ic || p.value || p.id;

/** 两端器件（电阻、电容）：{ id, value, nets: [a, b] }。 */
function twoTerminal(design, kind) {
  const out = [];
  for (const p of design.parts || []) {
    if (partKind(p) !== kind || !p.pins) continue;
    const nets = Object.values(p.pins);
    if (nets.length === 2) out.push({ id: p.id, value: p.value, nets });
  }
  return out;
}
const between = (list, a, b) => list.filter((x) => (x.nets[0] === a && x.nets[1] === b) || (x.nets[0] === b && x.nets[1] === a));

/**
 * 内置识别规则。每条返回若干“候选”：{ fn, args: { 参数: 位号 }, where, problem? }。
 * 引脚号取自各芯片数据手册的引脚定义（555 系列 8 脚封装、TP4056 SOP-8/ESOP-8 通用）。
 */
export const RECOGNIZERS = [
  {
    id: 'ne555-astable',
    title: '555 无稳态（RA 接 VCC–DIS，RB 接 DIS–THR/TRIG，C 接 THR–GND）',
    match: (p) => /555/.test(`${p.ic || ''} ${p.value || ''}`) && p.pins && p.pins['7'] && p.pins['6'],
    find(design, u) {
      const pin = (n) => u.pins[String(n)];
      const [vcc, gnd, dis, thr, trig] = [pin(8), pin(1), pin(7), pin(6), pin(2)];
      const where = `${u.id}（${partLabel(u)}）`;
      if (thr !== trig) return { where, problem: `${u.id} 的 2 脚（${trig}）和 6 脚（${thr}）不在同一网络，不是基本无稳态接法` };
      const R = twoTerminal(design, 'R');
      const C = twoTerminal(design, 'C');
      const ra = between(R, vcc, dis); const rb = between(R, dis, thr); const c = between(C, thr, gnd);
      const one = (list, name) => (list.length === 1 ? null : `${name} ${list.length ? `有 ${list.length} 个（${list.map((x) => x.id).join('、')}）` : '没找到'}`);
      const bad = [one(ra, `RA（${vcc}–${dis}）`), one(rb, `RB（${dis}–${thr}）`), one(c, `C（${thr}–${gnd}）`)].filter(Boolean);
      if (bad.length) return { where, problem: bad.join('；') };
      return { where, fn: 'ne555.astable', args: { ra: ra[0].id, rb: rb[0].id, c: c[0].id } };
    }
  },
  {
    id: 'tp4056-prog',
    title: 'TP4056 充电电流（R_PROG 接 PROG 2 脚–GND 3 脚）',
    match: (p) => /TP4056/i.test(`${p.ic || ''} ${p.value || ''}`) && p.pins && p.pins['2'],
    find(design, u) {
      const where = `${u.id}（${partLabel(u)}）`;
      const prog = u.pins['2']; const gnd = u.pins['3'];
      const r = between(twoTerminal(design, 'R'), prog, gnd);
      if (r.length !== 1) return { where, problem: `PROG（${prog}）到 GND（${gnd}）的电阻${r.length ? `有 ${r.length} 个` : '没找到'}` };
      return { where, fn: 'tp4056.charge', args: { rprog: r[0].id } };
    }
  }
];

/** 把一个绑定（args 里是位号或数值）算出来。 */
function compute(design, binding, where) {
  const f = FUNCS[binding.fn];
  if (!f) return { ok: false, where, error: `没有指标函数 ${binding.fn}` };
  const parts = new Map((design.parts || []).map((p) => [p.id, p]));
  const raw = {};
  const used = [];
  for (const [arg, ref] of Object.entries(binding.args || {})) {
    if (typeof ref === 'string' && parts.has(ref)) {
      const p = parts.get(ref);
      if (p.value === undefined || p.value === '') return { ok: false, where, error: `${ref} 没有 value，读不出器件值` };
      raw[arg] = p.value;
      used.push(`${ref} ${p.value}`);
    } else {
      raw[arg] = ref;
      used.push(`${arg} = ${ref}`);
    }
  }
  const r = evaluate(binding.fn, raw);
  if (!r.ok) return { ok: false, where, error: r.error };
  return { ok: true, where, fn: binding.fn, outputs: r.outputs, used, how: `${where}：${used.join('、')} → ${binding.fn}` };
}

/** 收集 design.json 能提供的指标：key → [来源]。 */
export function collectProviders(design) {
  const providers = new Map();
  const notes = [];
  const add = (key, src) => { if (!providers.has(key)) providers.set(key, []); providers.get(key).push(src); };
  const meta = design.meta && design.meta.wishboard && design.meta.wishboard.metrics;
  const fromMeta = new Set();
  if (meta && typeof meta === 'object') {
    for (const [key, b] of Object.entries(meta)) {
      const res = compute(design, b || {}, `meta.wishboard.metrics.${key}`);
      fromMeta.add(key);
      add(key, { ...res, out: (b && b.out) || key, origin: 'meta' });
    }
  }
  for (const rec of RECOGNIZERS) {
    for (const u of (design.parts || []).filter(rec.match)) {
      const found = rec.find(design, u);
      if (found.problem) { notes.push(`识别规则 ${rec.id}：${found.where} ${found.problem}，不从它反算`); continue; }
      const res = compute(design, found, found.where);
      for (const out of Object.keys(FUNCS[found.fn].outputs)) {
        if (!isKnownMetric(out) || fromMeta.has(out)) continue;
        add(out, { ...res, out, origin: rec.id });
      }
    }
  }
  return { providers, notes };
}

/**
 * 逐条比较 spec 的量化指标。
 * @returns {{ items: Array<{key,label,where,status:'pass'|'fail'|'unchecked',value?,unit,min,max,how?,reason?}>, notes: string[] }}
 */
export function deriveMetrics(design, spec) {
  const { providers, notes } = collectProviders(design);
  const items = [];
  for (const { metric: m, where } of allMetrics(spec)) {
    const label = m.label || (METRIC_KEYS[m.key] && METRIC_KEYS[m.key].label) || m.key;
    const want = metricRange(m, toSI);
    const base = { key: m.key, label, where, unit: m.unit, min: want ? want.min : null, max: want ? want.max : null };
    if (!want) { items.push({ ...base, status: 'unchecked', reason: `单位 "${m.unit}" 不能识别` }); continue; }
    const list = providers.get(m.key) || [];
    if (!list.length) {
      items.push({ ...base, status: 'unchecked', reason: '没有识别规则能从 design.json 算出这个指标，也没有 meta.wishboard.metrics 绑定' });
      continue;
    }
    const metaOnes = list.filter((p) => p.origin === 'meta');
    const pick = metaOnes.length ? metaOnes : list;
    if (pick.length > 1) {
      items.push({ ...base, status: 'unchecked', reason: `有 ${pick.length} 处都能算出 ${m.key}（${pick.map((p) => p.where).join('、')}），请在 design.json 的 meta.wishboard.metrics 里指定` });
      continue;
    }
    const p = pick[0];
    if (!p.ok) { items.push({ ...base, status: 'unchecked', reason: `${p.where}：${p.error}` }); continue; }
    const value = p.outputs[p.out];
    if (typeof value !== 'number') { items.push({ ...base, status: 'unchecked', reason: `${p.fn} 没有输出 ${p.out}` }); continue; }
    const ok = (want.min === null || value >= want.min * (1 - 1e-9)) && (want.max === null || value <= want.max * (1 + 1e-9));
    items.push({ ...base, status: ok ? 'pass' : 'fail', value, how: p.how });
  }
  return { items, notes };
}

/** 一条结果的中文描述。 */
export function metricText(it) {
  const show = (si) => (si === null ? null : formatIn(si, it.unit));
  const range = `${show(it.min) ?? '−∞'}～${show(it.max) ?? '+∞'}`;
  if (it.status === 'unchecked') return `${it.label}（${it.key}）：无法核对。${it.reason}`;
  return `${it.label}（${it.key}）：实际 ${show(it.value)}，要求 ${range}，${it.status === 'pass' ? '达标' : '不达标'}。${it.how}`;
}

