// 功能块参数：按单位解析、检查范围，以及 ${名字} 占位符的代入。
//   - 数字按参数自己的单位理解（unit 为 mA 时 300 表示 300 mA）；
//   - 字符串按带单位的写法解析（"47k"、"10uF"、"0.3A"），只有前缀没有单位时按基本单位（"47k" 对 Ω 是 47 kΩ）；
//   - 代入到 parts 等文本里时，保留用户写的字符串；数字按 design.json 的习惯写法（47k、10uF）。
import { parseValue, parseUnit, toSI, formatPart, formatHuman } from '../metrics/units.js';
import { closest } from '../schema/validator.js';
import { DERIVE_FUNCS } from './derive.js';

const PLACEHOLDER = /\$\{([^}]+)\}/g;

/** 参数单位 → 量纲；无单位返回 null。 */
export function dimOfUnit(unit) {
  if (!unit) return null;
  const u = parseUnit(unit);
  return u ? u.dim : null;
}

/** 把一个取值（数字或字符串）按参数定义换成 SI。布尔和 choices 类参数不换算。 */
export function valueSI(def, raw) {
  if (typeof raw === 'boolean') return { ok: true, si: null };
  const dim = dimOfUnit(def.unit);
  if (typeof raw === 'number') {
    if (!def.unit) return { ok: true, si: raw };
    const si = toSI(raw, def.unit);
    return Number.isFinite(si) ? { ok: true, si } : { ok: false, error: `单位 ${def.unit} 无法识别` };
  }
  if (typeof raw === 'string' && /^\s*[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?\s*$/.test(raw)) return valueSI(def, Number(raw));
  if (def.choices) return { ok: true, si: null };
  const p = parseValue(raw, dim || undefined);
  if (!p.ok) return p;
  return { ok: true, si: p.si };
}

function display(def, raw, si) {
  if (typeof raw === 'string' || typeof raw === 'boolean') return String(raw);
  const dim = dimOfUnit(def.unit);
  if (dim === 'resistance' || dim === 'capacitance' || dim === 'inductance') return formatPart(si, dim);
  return String(raw);
}

/**
 * 解析一个实例的全部参数（默认值 + 实例覆盖）。
 * @returns {{values: Object<string, {raw, si, text}>, problems: Array<{code, param, msg, fix}>}}
 */
export function resolveParams(block, given = {}) {
  const defs = block.params || {};
  const values = {};
  const problems = [];
  for (const k of Object.keys(given)) {
    if (!defs[k]) {
      const near = closest(k, Object.keys(defs));
      problems.push({ code: 'ARCH-P01', param: k, msg: `功能块 ${block.id} 没有参数 ${k}`,
        fix: near ? `是不是想写 "${near}"？` : `可用的参数：${Object.keys(defs).join('、') || '（无）'}` });
    }
  }
  const pendingDerive = [];
  for (const [name, def] of Object.entries(defs)) {
    const raw = Object.prototype.hasOwnProperty.call(given, name) ? given[name] : def.default;
    const fromUser = Object.prototype.hasOwnProperty.call(given, name);
    if (raw === null && block.derive && block.derive[name]) { pendingDerive.push(name); continue; }
    if (raw === null) {
      problems.push({ code: 'ARCH-P02', param: name, msg: `参数 ${name} 没有取值（default 为 null，也没有 derive 算法）`, fix: '给这个参数写一个值' });
      continue;
    }
    if (def.choices) {
      if (!def.choices.some((c) => JSON.stringify(c) === JSON.stringify(raw))) {
        problems.push({ code: 'ARCH-P02', param: name, msg: `参数 ${name} = ${JSON.stringify(raw)} 不在可选值里：${def.choices.join(' / ')}`, fix: '从可选值里选一个' });
      }
      // 数字型可选值按参数单位换成 SI（例如 500 mA → 0.5 A），与普通数字参数一致
      const cv = typeof raw === 'number' && def.unit ? valueSI(def, raw) : null;
      values[name] = { raw, si: typeof raw === 'number' ? (cv && cv.ok ? cv.si : raw) : null, text: String(raw) };
      continue;
    }
    const v = valueSI(def, raw);
    if (!v.ok) {
      problems.push({ code: 'ARCH-P02', param: name, msg: `参数 ${name} 的值 ${JSON.stringify(raw)} 无法理解：${v.error}`,
        fix: `写数字（单位 ${def.unit || '无'}），或 "47k"、"10uF" 这样带前缀的字符串` });
      continue;
    }
    const dim = dimOfUnit(def.unit);
    const lim = (x) => (x === undefined ? null : valueSI(def, x));
    const lo = lim(def.min);
    const hi = lim(def.max);
    const fmt = (si) => (dim ? formatHuman(si, dim) : String(si));
    if (v.si !== null && ((lo && lo.ok && v.si < lo.si * (1 - 1e-9)) || (hi && hi.ok && v.si > hi.si * (1 + 1e-9)))) {
      problems.push({
        code: 'ARCH-P02', param: name,
        msg: `参数 ${name} = ${JSON.stringify(raw)}（${fmt(v.si)}）超出允许范围 ${lo && lo.ok ? fmt(lo.si) : '−∞'}～${hi && hi.ok ? fmt(hi.si) : '+∞'}${fromUser ? '' : '（默认值本身越界，是功能块的错误）'}`,
        fix: `改到范围内。需要具体数值时用 wish calc 计算`
      });
    }
    values[name] = { raw, si: v.si, text: display(def, raw, v.si) };
  }
  deriveValues(block, values, pendingDerive, problems);
  return { values, problems };
}

/** 计算派生参数（block.derive）。参数之间可以有依赖（例如 RA 用到派生的 CT），按依赖顺序多轮计算。 */
function deriveValues(block, values, pending, problems) {
  let left = [...pending];
  for (let round = 0; left.length && round < 8; round += 1) {
    const next = [];
    for (const name of left) {
      const d = block.derive[name];
      const f = DERIVE_FUNCS[d.fn];
      const def = block.params[name];
      if (!f) { problems.push({ code: 'ARCH-P02', param: name, msg: `派生参数 ${name} 的函数 ${d.fn} 不存在`, fix: '功能块的错误，报告给块的作者' }); continue; }
      const args = {};
      let wait = false;
      let bad = null;
      for (const [a, expr] of Object.entries(d.args)) {
        const m = typeof expr === 'string' && /^\$\{([^}:]+)\}$/.exec(expr.trim());
        if (m && !values[m[1]]) {
          if (left.includes(m[1])) { wait = true; break; }
          bad = `依赖的参数 ${m[1]} 没有有效取值`;
          break;
        }
        const r = resolveNumber(expr, values, { dim: f.args[a] || undefined });
        if (!r.ok) { bad = `${a}：${r.error}`; break; }
        args[a] = r.si;
      }
      if (wait) { next.push(name); continue; }
      if (bad) { problems.push({ code: 'ARCH-P02', param: name, msg: `无法计算派生参数 ${name}（${bad}）`, fix: '先修好它依赖的参数' }); continue; }
      let si;
      try {
        si = f.run(args)[d.out];
      } catch (e) {
        problems.push({ code: 'ARCH-P02', param: name, msg: `无法计算派生参数 ${name}：${e.message}`, fix: `调整它依赖的参数（${Object.keys(d.args).join('、')}）；需要具体数值时用 ${f.calc}` });
        continue;
      }
      const dim = dimOfUnit(def.unit);
      const lo = def.min === undefined ? null : valueSI(def, def.min);
      const hi = def.max === undefined ? null : valueSI(def, def.max);
      if ((lo && lo.ok && si < lo.si * (1 - 1e-9)) || (hi && hi.ok && si > hi.si * (1 + 1e-9))) {
        const fmt = (x) => (dim ? formatHuman(x, dim) : String(x));
        problems.push({ code: 'ARCH-P02', param: name,
          msg: `由参数算出的 ${name} = ${fmt(si)} 超出允许范围 ${lo && lo.ok ? fmt(lo.si) : '−∞'}～${hi && hi.ok ? fmt(hi.si) : '+∞'}`,
          fix: `调整 ${Object.values(d.args).filter((x) => typeof x === 'string').join('、')}，或直接给 ${name} 一个范围内的值` });
      }
      const text = dim === 'resistance' || dim === 'capacitance' || dim === 'inductance' ? formatPart(si, dim) : String(si);
      values[name] = { raw: text, si, text, derived: { fn: d.fn, args } };
    }
    left = next;
  }
  for (const name of left) problems.push({ code: 'ARCH-P02', param: name, msg: `派生参数 ${name} 的依赖成环，无法计算`, fix: '功能块的错误，报告给块的作者' });
}

/** 字符串里出现的占位符名字。 */
export function placeholdersIn(obj, out = new Set()) {
  if (typeof obj === 'string') {
    for (const m of obj.matchAll(PLACEHOLDER)) out.add(m[1]);
  } else if (Array.isArray(obj)) {
    obj.forEach((x) => placeholdersIn(x, out));
  } else if (obj && typeof obj === 'object') {
    Object.values(obj).forEach((x) => placeholdersIn(x, out));
  }
  return out;
}

/** 把 ${名字} 换成参数的文本写法（用于 parts、sch、pcb 等）。返回新对象，不改原对象。 */
export function substituteText(obj, values) {
  if (typeof obj === 'string') {
    const whole = /^\$\{([^}]+)\}$/.exec(obj);
    if (whole && values[whole[1]] && typeof values[whole[1]].raw !== 'string') {
      const raw = values[whole[1]].raw;
      return typeof raw === 'number' && values[whole[1]].text !== String(raw) ? values[whole[1]].text : raw;
    }
    return obj.replace(PLACEHOLDER, (m, name) => (values[name] ? values[name].text : m));
  }
  if (Array.isArray(obj)) return obj.map((x) => substituteText(x, values));
  if (obj && typeof obj === 'object') return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, substituteText(v, values)]));
  return obj;
}

/**
 * 把端口电压、指标参数里的表达式换成 SI 数值：
 *   数字 → 原样（这些字段的单位是 V / mA，由调用方说明）；"${名字}" → 参数的 SI 值；"${port:端口}" → portVoltage(端口)；其他字符串按 dim 解析。
 */
export function resolveNumber(expr, values, { dim, portVoltage } = {}) {
  if (typeof expr === 'number') return { ok: true, si: expr };
  if (typeof expr !== 'string') return { ok: false, error: `应为数字或字符串，收到 ${JSON.stringify(expr)}` };
  const m = /^\$\{([^}]+)\}$/.exec(expr.trim());
  if (m) {
    const name = m[1];
    if (name.startsWith('port:')) {
      if (!portVoltage) return { ok: false, error: `这里不能用 ${expr}` };
      const v = portVoltage(name.slice(5));
      return v === null || v === undefined ? { ok: false, error: `端口 ${name.slice(5)} 所接网络的电压未知` } : { ok: true, si: v };
    }
    const val = values[name];
    if (!val) return { ok: false, error: `没有参数 ${name}` };
    if (val.si === null) return { ok: false, error: `参数 ${name} 不是数值` };
    return { ok: true, si: val.si };
  }
  const p = parseValue(expr, dim || undefined);
  return p.ok ? { ok: true, si: p.si } : p;
}
