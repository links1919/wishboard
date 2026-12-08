// 指标函数登记表：功能块的 metrics 和 design.json 的 meta.wishboard.metrics 用名字（如 "ne555.astable"）引用这里的函数。
// 每个函数写明参数的量纲、输出的指标名（与 src/spec/metric-keys.js 一致），以及“不达标时怎样推荐参数”。
import { parseValue, formatPart, sig } from './units.js';
import {
  SOURCES, ne555Astable, ne555Design, tp4056Charge, tp4056Design, ledCurrent, ledDesign,
  rcFilter, rcDesign, ldoThermal, batteryLife, batteryDesign
} from './circuits.js';

const v = (si, dim) => formatPart(si, dim);

export const FUNCS = {
  'ne555.astable': {
    title: '555 无稳态振荡', source: SOURCES.ne555,
    args: { ra: 'resistance', rb: 'resistance', c: 'capacitance' },
    outputs: { period: 'time', frequency: 'frequency', duty: 'ratio', t_high: 'time', t_low: 'time' },
    forward: ne555Astable,
    suggest(out, target, a) {
      const cur = ne555Astable(a);
      let period = cur.period;
      let duty = cur.duty;
      if (out === 'period') period = target;
      else if (out === 'frequency') period = 1 / target;
      else if (out === 'duty') duty = target;
      else return null;
      let d;
      try { d = ne555Design({ period, duty, c: a.c }); } catch { d = null; }
      if (!d || !d.best.inRange) d = ne555Design({ period, duty });
      const b = d.best;
      return {
        args: { ra: b.ra, rb: b.rb, c: b.c },
        text: `RA = ${v(b.ra, 'resistance')}，RB = ${v(b.rb, 'resistance')}，C = ${v(b.c, 'capacitance')}（周期 ${sig(b.result.period, 4)} s，占空比 ${sig(b.result.duty * 100, 3)} %）`,
        calc: `calc 555 --period ${sig(period, 4)} --duty ${sig(duty, 3)}${b.c === a.c ? ` --c ${v(a.c, 'capacitance')}` : ''}`
      };
    }
  },
  'tp4056.charge': {
    title: 'TP4056 充电电流', source: SOURCES.tp4056,
    args: { rprog: 'resistance' },
    outputs: { charge_current: 'current' },
    forward: tp4056Charge,
    suggest(out, target) {
      if (out !== 'charge_current') return null;
      const d = tp4056Design({ current: target });
      return {
        args: { rprog: d.nearest.rprog },
        text: `R_PROG = ${v(d.nearest.rprog, 'resistance')}（充电电流 ${sig(d.nearest.charge_current * 1000, 4)} mA）`,
        calc: `calc rprog --current ${sig(target, 4)}`
      };
    }
  },
  'led.current': {
    title: 'LED 限流电阻', source: SOURCES.led,
    args: { vs: 'voltage', vf: 'voltage', r: 'resistance' },
    outputs: { led_current: 'current', r_power: 'power' },
    forward: ledCurrent,
    suggest(out, target, a) {
      if (out !== 'led_current') return null;
      const d = ledDesign({ vs: a.vs, vf: a.vf, current: target });
      return {
        args: { r: d.r },
        text: `R = ${v(d.r, 'resistance')}（LED 电流 ${sig(d.result.led_current * 1000, 3)} mA）`,
        calc: `calc led --vs ${sig(a.vs, 4)} --vf ${sig(a.vf, 3)} --current ${sig(target, 4)}`
      };
    }
  },
  'rc.filter': {
    title: '一阶 RC', source: SOURCES.rc,
    args: { r: 'resistance', c: 'capacitance' },
    outputs: { time_constant: 'time', cutoff_freq: 'frequency' },
    forward: rcFilter,
    suggest(out, target, a) {
      const o = out === 'time_constant' ? { tau: target } : out === 'cutoff_freq' ? { fc: target } : null;
      if (!o) return null;
      const d = rcDesign({ ...o, c: a.c });
      return {
        args: { r: d.r },
        text: `R = ${v(d.r, 'resistance')}（C 保持 ${v(a.c, 'capacitance')}）`,
        calc: `calc rc --${out === 'time_constant' ? 'tau' : 'fc'} ${sig(target, 4)} --c ${v(a.c, 'capacitance')}`
      };
    }
  },
  'ldo.thermal': {
    title: '线性稳压器功耗与温升', source: SOURCES.ldo,
    args: { vin: 'voltage', vout: 'voltage', i: 'current', theta: null, iq: 'current', ta: null },
    optional: ['theta', 'iq', 'ta'],
    outputs: { ldo_dissipation: 'power', temp_rise: 'temperature' },
    forward: ldoThermal,
    suggest: () => null
  },
  'battery.life': {
    title: '电池续航', source: SOURCES.battery,
    args: { capacity: 'charge', current: 'current', usable: 'ratio' },
    optional: ['usable'],
    outputs: { battery_life: 'time' },
    forward: batteryLife,
    suggest(out, target, a) {
      if (out !== 'battery_life') return null;
      const d = batteryDesign({ hours: target / 3600, current: a.current, usable: a.usable });
      return {
        args: { capacity: d.capacity },
        text: `电池容量 ≥ ${sig(d.capacity * 1000, 3)} mAh`,
        calc: `calc battery --hours ${sig(target / 3600, 4)} --current ${sig(a.current * 1000, 4)}mA`
      };
    }
  }
};

export const hasFunc = (name) => Object.prototype.hasOwnProperty.call(FUNCS, name);

/**
 * 按函数名计算。rawArgs 的值可以是数字（SI）或 "47k"、"10uF" 这样的字符串。
 * @returns {{ok: true, outputs: object, args: object} | {ok: false, error: string}}
 */
export function evaluate(name, rawArgs) {
  const f = FUNCS[name];
  if (!f) return { ok: false, error: `没有名为 ${name} 的指标函数；可选：${Object.keys(FUNCS).join('、')}` };
  const args = {};
  for (const [k, dim] of Object.entries(f.args)) {
    if (rawArgs[k] === undefined || rawArgs[k] === null) {
      if ((f.optional || []).includes(k)) continue;
      return { ok: false, error: `${name} 缺少参数 ${k}` };
    }
    const p = parseValue(rawArgs[k], dim || undefined);
    if (!p.ok) return { ok: false, error: `${name} 的参数 ${k}：${p.error}` };
    args[k] = p.si;
  }
  try {
    return { ok: true, outputs: f.forward(args), args };
  } catch (e) {
    return { ok: false, error: `${name}：${e.message}` };
  }
}

/** 指标不达标时推荐参数：返回 { args, text, calc } 或 null。 */
export function suggestFor(name, out, targetSI, argsSI) {
  const f = FUNCS[name];
  if (!f || !f.suggest) return null;
  try {
    return f.suggest(out, targetSI, argsSI);
  } catch {
    return null;
  }
}
