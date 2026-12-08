// 派生参数：由用户填的参数算出器件值（block.json 的 derive 字段）。
// 例如充电块由 charge_mA 算 R_PROG、555 块由 period_s 和 duty 算 RA、RB、CT、LED 块由 led_mA 算限流电阻。
// 计算全部复用 src/metrics/circuits.js 的反向公式（与 wish calc rprog / calc 555 / calc led 是同一份代码），
// 这里只负责把参数接进去、把结果取出来。用户在 blocks.json 里直接给了同名参数时不再计算（例如直接写 "ra": "47k"）。
import { tp4056Design, ne555Design, ledDesign } from '../metrics/circuits.js';

export const DERIVE_FUNCS = {
  'tp4056.rprog': {
    title: 'TP4056 充电电流 → R_PROG（E24 最接近值）',
    calc: 'wish calc rprog --current <A>',
    args: { current: 'current' },
    outputs: { rprog: 'resistance' },
    run: ({ current }) => ({ rprog: tp4056Design({ current }).nearest.rprog })
  },
  'ne555.design': {
    title: '555 无稳态：周期和占空比 → RA、RB、C（E24 电阻、E6 电容）',
    calc: 'wish calc 555 --period <s> --duty <0～1> [--c <F>]',
    args: { period: 'time', duty: 'ratio', c: 'capacitance' },
    optional: ['c'],
    outputs: { ra: 'resistance', rb: 'resistance', c: 'capacitance' },
    run: ({ period, duty, c }) => {
      const b = ne555Design({ period, duty, c: c || null }).best;
      return { ra: b.ra, rb: b.rb, c: b.c };
    }
  },
  'led.resistor': {
    title: 'LED 限流电阻：(Vs − Vf) / I，取不小于理想值的 E24',
    calc: 'wish calc led --vs <V> --vf <V> --current <A>',
    args: { vs: 'voltage', vf: 'voltage', current: 'current' },
    outputs: { r: 'resistance' },
    run: ({ vs, vf, current }) => ({ r: ledDesign({ vs, vf, current }).r })
  }
};

export const hasDerive = (fn) => Object.prototype.hasOwnProperty.call(DERIVE_FUNCS, fn);

/** 块定义的静态检查：函数存在、参数齐全、输出存在、目标参数的 default 为 null。返回错误信息数组。 */
export function validateDerive(block) {
  const errs = [];
  for (const [name, d] of Object.entries(block.derive || {})) {
    const f = DERIVE_FUNCS[d.fn];
    if (!f) { errs.push(`derive.${name}：没有函数 ${d.fn}（可选：${Object.keys(DERIVE_FUNCS).join('、')}）`); continue; }
    for (const a of Object.keys(f.args)) {
      if (d.args[a] === undefined && !(f.optional || []).includes(a)) errs.push(`derive.${name}（${d.fn}）缺少参数 ${a}`);
    }
    for (const a of Object.keys(d.args)) if (!f.args[a]) errs.push(`derive.${name}（${d.fn}）没有参数 ${a}`);
    if (!f.outputs[d.out]) errs.push(`derive.${name}：函数 ${d.fn} 没有输出 ${d.out}`);
    const def = (block.params || {})[name];
    if (!def) errs.push(`derive.${name}：params 里没有同名参数（派生值也要在 params 里声明单位和范围，default 写 null）`);
    else if (def.default !== null) errs.push(`derive.${name}：参数 ${name} 的 default 应为 null（由 derive 计算）`);
  }
  for (const [name, def] of Object.entries(block.params || {})) {
    if (def.default === null && !(block.derive || {})[name]) errs.push(`参数 ${name} 的 default 为 null，但 derive 里没有它的算法`);
  }
  return errs;
}
