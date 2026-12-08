// wish calc：常用电路的指标计算。模型需要数值时一律用它，不要自己心算。
// 每个子命令都有正向（器件值 → 指标）和反向（目标指标 → 推荐 E 系列器件值），输出都附公式出处。
// 退出码：0 正常；1 算出来了，但结果超出器件极限（输出末尾以 ! 开头的行；--json 里 ok: false 和 violations[]）；2 参数错误。
// 每条超限（violation）写明超了哪个极限（limit）、实际值（actual）和这个极限的来源（source）。
import { parseArgs } from '../args.js';
import { formatHelp } from '../help.js';
import { InputError } from '../../lint/load.js';
import { parseValue, formatHuman, formatPart, sig } from '../../metrics/units.js';
import { nearestE, SERIES_NAMES } from '../../metrics/eseries.js';
import {
  SOURCES, NE555_R_RANGE, TP4056_MAX_A, BATTERY_USABLE_DEFAULT,
  ne555Astable, ne555Design, tp4056Charge, tp4056Design, ledCurrent, ledDesign, rcFilter, rcDesign, ldoThermal, batteryLife, batteryDesign
} from '../../metrics/circuits.js';
import { widthOptions, singleWidth } from './trace-width.js';

/** 一般 LDO 的结温上限（WishBoard 默认值，以所选器件数据手册的 Absolute Maximum Ratings 为准）。 */
const TJ_MAX_DEFAULT = 125;
const hum = formatHuman;

/** 极限的来源（写进 violations[].source）。 */
const LIMIT_SRC = {
  ne555R: 'WishBoard 经验范围，不来自数据手册，待核实（src/metrics/circuits.js 的 NE555_R_RANGE）',
  tp4056Max: 'TP4056 数据手册：可编程充电电流最大 1 A（章节号待核实）',
  ledOn: '欧姆定律：Vs > Vf 时 LED 才有电流；Vf 取所选 LED 数据手册',
  tjDefault: 'WishBoard 默认值 125 °C，不来自数据手册；以所选 LDO 数据手册的 Absolute Maximum Ratings 为准（可用 --tj-max 指定）',
  tjUser: '命令行 --tj-max（应取自所选 LDO 数据手册的 Absolute Maximum Ratings）'
};
const violation = (limit, actual, message, source) => ({ limit, actual, message, source });
const R_RANGE_TEXT = '555 定时电阻 1 kΩ～1 MΩ';

function val(a, key, dim, { optional = false } = {}) {
  if (a[key] === undefined) {
    if (optional) return null;
    throw new InputError(`缺少 --${key}`);
  }
  const p = parseValue(a[key], dim);
  if (!p.ok) throw new InputError(`--${key}：${p.error}`);
  return p.si;
}

/** 占空比：0.53 或 53%。 */
function ratio(a, key, { optional = false } = {}) {
  const v = val(a, key, 'ratio', { optional });
  if (v === null) return null;
  if (!(v > 0 && v < 1)) throw new InputError(`--${key} 写成 0～1 的小数或百分数，例如 0.53 或 53%；收到 ${a[key]}`);
  return v;
}

function series(a, fallback = 'E24') {
  const s = (a.series || fallback).toUpperCase();
  if (!SERIES_NAMES.includes(s)) throw new InputError(`--series 只能是 ${SERIES_NAMES.join('、')}，收到 ${a.series}`);
  return s;
}

function has(a, ...keys) { return keys.some((k) => a[k] !== undefined); }
function only(a, allowed, mode) {
  const extra = Object.keys(a).filter((k) => !allowed.includes(k) && k !== 'json');
  if (extra.length) throw new InputError(`${mode}不用 ${extra.map((k) => `--${k}`).join('、')}`);
}
const call = (fn, args) => {
  try { return fn(args); } catch (e) { throw new InputError(e.message); }
};
const pct = (v) => `${v >= 0 ? '+' : ''}${sig(v, 2)} %`;

// ---------------------------------------------------------------- 各子命令：返回 { title, lines, violations, source, json }
// summary、params、examples 用于 wish calc <种类> --help。

const SUBS = {
  '555': {
    values: ['ra', 'rb', 'c', 'period', 'freq', 'duty', 'series'],
    usage: 'calc 555 --ra 47k --rb 330k --c 10uF | --period 4.9 [--duty 0.53] [--c 10uF] [--series E24]',
    run(a) {
      if (has(a, 'ra', 'rb')) {
        only(a, ['ra', 'rb', 'c'], '正向计算（给 RA、RB、C）');
        const ra = val(a, 'ra', 'resistance'); const rb = val(a, 'rb', 'resistance'); const c = val(a, 'c', 'capacitance');
        const r = call(ne555Astable, { ra, rb, c });
        const violations = [];
        const [lo, hi] = NE555_R_RANGE;
        for (const [n, v] of [['RA', ra], ['RB', rb]]) {
          if (v < lo || v > hi) violations.push(violation(R_RANGE_TEXT, `${n} = ${hum(v, 'resistance')}`, `${n} = ${hum(v, 'resistance')} 不在 WishBoard 默认的定时电阻范围 1 kΩ～1 MΩ 内（经验范围，待核实）`, LIMIT_SRC.ne555R));
        }
        return {
          title: '555 无稳态振荡（正向）',
          lines: [
            `输入：RA = ${hum(ra, 'resistance')}，RB = ${hum(rb, 'resistance')}，C = ${hum(c, 'capacitance')}`,
            `t_H = 0.693 × (RA + RB) × C = ${hum(r.t_high, 'time')}；t_L = 0.693 × RB × C = ${hum(r.t_low, 'time')}`,
            `周期 ${hum(r.period, 'time')}，频率 ${hum(r.frequency, 'frequency')}，占空比 ${hum(r.duty, 'ratio', 3)}`
          ],
          violations, source: SOURCES.ne555,
          json: { mode: 'forward', inputs: { ra, rb, c }, outputs: r }
        };
      }
      if (!has(a, 'period', 'freq')) throw new InputError('555 需要 --ra --rb --c（正向）或 --period / --freq（反向）');
      if (a.period !== undefined && a.freq !== undefined) throw new InputError('--period 和 --freq 只给一个');
      const period = a.period !== undefined ? val(a, 'period', 'time') : 1 / val(a, 'freq', 'frequency');
      const duty = ratio(a, 'duty', { optional: true }) ?? 0.55;
      const c = val(a, 'c', 'capacitance', { optional: true });
      const s = series(a);
      const d = call(ne555Design, { period, duty, c, series: s });
      const b = d.best;
      const violations = b.inRange ? [] : [violation(R_RANGE_TEXT, `理想 RA ${hum(b.ideal.ra, 'resistance')}、RB ${hum(b.ideal.rb, 'resistance')}`,
        `给定 C = ${hum(c, 'capacitance')} 时，理想 RA ${hum(b.ideal.ra, 'resistance')}、RB ${hum(b.ideal.rb, 'resistance')} 超出 1 kΩ～1 MΩ（经验范围，待核实）；换一个电容或去掉 --c 让工具挑`, LIMIT_SRC.ne555R)];
      const opt = (o) => `RA = ${formatPart(o.ra, 'resistance')}，RB = ${formatPart(o.rb, 'resistance')}，C = ${formatPart(o.c, 'capacitance')} → 周期 ${hum(o.result.period, 'time')}（${pct(o.period_error_pct)}），占空比 ${hum(o.result.duty, 'ratio', 3)}`;
      return {
        title: `555 无稳态振荡（反向，电阻取 ${s}${c ? '' : '，电容取 E6'}）`,
        lines: [
          `目标：周期 ${hum(period, 'time')}，占空比 ${hum(duty, 'ratio', 3)}${a.duty === undefined ? '（没给 --duty，按 55 % 算）' : ''}`,
          `推荐：${opt(b)}`,
          ...d.alternatives.map((o) => `备选：${opt(o)}`)
        ],
        violations, source: SOURCES.ne555,
        json: { mode: 'reverse', inputs: { period, duty, c, series: s }, recommend: { ra: b.ra, rb: b.rb, c: b.c, outputs: b.result, period_error_pct: b.period_error_pct }, alternatives: d.alternatives.map((o) => ({ ra: o.ra, rb: o.rb, c: o.c, outputs: o.result })) }
      };
    }
  },

  rprog: {
    values: ['r', 'current', 'series'],
    usage: 'calc rprog --r 3.9k | --current 300mA [--series E24|E96]',
    run(a) {
      if (has(a, 'r')) {
        only(a, ['r'], '正向计算（给 R_PROG）');
        const r = val(a, 'r', 'resistance');
        const o = call(tp4056Charge, { rprog: r });
        const violations = o.charge_current > TP4056_MAX_A
          ? [violation('TP4056 最大充电电流 1 A', hum(o.charge_current, 'current'), `${hum(o.charge_current, 'current')} 超过 TP4056 的最大充电电流 1 A（R_PROG 不能小于 1.2 kΩ）`, LIMIT_SRC.tp4056Max)] : [];
        return {
          title: 'TP4056 充电电流（正向）',
          lines: [`R_PROG = ${hum(r, 'resistance')} → I_BAT = 1200 / R_PROG = ${hum(o.charge_current, 'current')}`],
          violations, source: SOURCES.tp4056, json: { mode: 'forward', inputs: { rprog: r }, outputs: o }
        };
      }
      if (!has(a, 'current')) throw new InputError('rprog 需要 --r（正向）或 --current（反向）');
      const current = val(a, 'current', 'current');
      const s = series(a);
      const d = call(tp4056Design, { current, series: s });
      return {
        title: `TP4056 编程电阻（反向，${s}）`,
        lines: [
          `目标 ${hum(current, 'current')} → 理想 R_PROG = 1200 / I = ${hum(d.ideal, 'resistance')}`,
          `最接近：${formatPart(d.nearest.rprog, 'resistance')} → ${hum(d.nearest.charge_current, 'current')}`,
          `不超过目标电流：${formatPart(d.not_above.rprog, 'resistance')} → ${hum(d.not_above.charge_current, 'current')}`
        ],
        violations: d.notes.map((n) => violation('TP4056 最大充电电流 1 A', hum(current, 'current'), n, LIMIT_SRC.tp4056Max)), source: SOURCES.tp4056,
        json: { mode: 'reverse', inputs: { current, series: s }, ideal: d.ideal, nearest: d.nearest, not_above: d.not_above }
      };
    }
  },

  led: {
    values: ['vs', 'vf', 'r', 'current', 'series'],
    usage: 'calc led --vs 5 --vf 2 --r 1k | --vs 5 --vf 2 --current 3mA [--series E24]',
    run(a) {
      const vs = val(a, 'vs', 'voltage'); const vf = val(a, 'vf', 'voltage');
      if (has(a, 'r')) {
        only(a, ['vs', 'vf', 'r'], '正向计算（给 Vs、Vf、R）');
        const r = val(a, 'r', 'resistance');
        const o = call(ledCurrent, { vs, vf, r });
        return {
          title: 'LED 限流（正向）',
          lines: [`I = (Vs − Vf) / R = (${sig(vs, 4)} − ${sig(vf, 4)}) / ${hum(r, 'resistance')} = ${hum(o.led_current, 'current')}`,
            `电阻功耗 ${hum(o.r_power, 'power')}，LED 功耗 ${hum(o.led_power, 'power')}`],
          violations: o.note ? [violation('LED 导通条件 Vs > Vf', `Vs = ${sig(vs, 4)} V，Vf = ${sig(vf, 4)} V`, o.note, LIMIT_SRC.ledOn)] : [], source: SOURCES.led, json: { mode: 'forward', inputs: { vs, vf, r }, outputs: o }
        };
      }
      if (!has(a, 'current')) throw new InputError('led 需要 --r（正向）或 --current（反向）');
      const current = val(a, 'current', 'current');
      const s = series(a);
      const d = call(ledDesign, { vs, vf, current, series: s });
      return {
        title: `LED 限流电阻（反向，${s}，取不小于理想值的电阻，电流不超过目标）`,
        lines: [`理想 R = (Vs − Vf) / I = ${hum(d.ideal, 'resistance')} → 取 ${formatPart(d.r, 'resistance')}`,
          `实际电流 ${hum(d.result.led_current, 'current')}，电阻功耗 ${hum(d.result.r_power, 'power')}`],
        violations: [], source: SOURCES.led, json: { mode: 'reverse', inputs: { vs, vf, current, series: s }, ideal: d.ideal, r: d.r, outputs: d.result }
      };
    }
  },

  rc: {
    values: ['r', 'c', 'tau', 'fc', 'series'],
    usage: 'calc rc --r 10k --c 100nF | --tau 1ms --c 100nF | --fc 1kHz --r 10k',
    run(a) {
      if (!has(a, 'tau', 'fc')) {
        only(a, ['r', 'c'], '正向计算（给 R、C）');
        const r = val(a, 'r', 'resistance'); const c = val(a, 'c', 'capacitance');
        const o = call(rcFilter, { r, c });
        return {
          title: '一阶 RC（正向）',
          lines: [`τ = R × C = ${hum(o.time_constant, 'time')}；f_c = 1 / (2π R C) = ${hum(o.cutoff_freq, 'frequency')}`],
          violations: [], source: SOURCES.rc, json: { mode: 'forward', inputs: { r, c }, outputs: o }
        };
      }
      const tau = val(a, 'tau', 'time', { optional: true }); const fc = val(a, 'fc', 'frequency', { optional: true });
      const r = val(a, 'r', 'resistance', { optional: true }); const c = val(a, 'c', 'capacitance', { optional: true });
      const d = call(rcDesign, { tau, fc, r, c, series: series(a) });
      const solved = d.solve === 'r' ? `R = ${formatPart(d.r, 'resistance')}（理想 ${hum(d.ideal, 'resistance')}）` : `C = ${formatPart(d.c, 'capacitance')}（理想 ${hum(d.ideal, 'capacitance')}，取 E12）`;
      return {
        title: '一阶 RC（反向）',
        lines: [`推荐 ${solved}`, `实际 τ = ${hum(d.result.time_constant, 'time')}，f_c = ${hum(d.result.cutoff_freq, 'frequency')}`],
        violations: [], source: SOURCES.rc, json: { mode: 'reverse', inputs: { tau, fc, r, c }, recommend: { r: d.r, c: d.c }, outputs: d.result }
      };
    }
  },

  ldo: {
    values: ['vin', 'vout', 'i', 'iq', 'theta', 'ta', 'tj-max'],
    usage: 'calc ldo --vin 5 --vout 3.3 --i 200mA [--iq 5uA] [--theta 180] [--ta 25] [--tj-max 125]',
    run(a) {
      const vin = val(a, 'vin', 'voltage'); const vout = val(a, 'vout', 'voltage'); const i = val(a, 'i', 'current');
      const iq = val(a, 'iq', 'current', { optional: true }) || 0;
      const theta = a.theta !== undefined ? Number(a.theta) : null;
      const ta = a.ta !== undefined ? Number(a.ta) : 25;
      const tjMax = a['tj-max'] !== undefined ? Number(a['tj-max']) : TJ_MAX_DEFAULT;
      for (const [k, v] of [['theta', theta], ['ta', ta], ['tj-max', tjMax]]) if (v !== null && !Number.isFinite(v)) throw new InputError(`--${k} 必须是数字`);
      const o = call(ldoThermal, { vin, vout, i, iq, theta, ta });
      const lines = [`P = (Vin − Vout) × I + Vin × Iq = (${sig(vin, 4)} − ${sig(vout, 4)}) × ${hum(i, 'current')}${iq ? ` + ${sig(vin, 4)} × ${hum(iq, 'current')}` : ''} = ${hum(o.ldo_dissipation, 'power')}`];
      if (o.efficiency !== null) lines.push(`效率约 ${hum(o.efficiency, 'ratio', 3)}`);
      const violations = [];
      if (o.temp_rise !== undefined) {
        lines.push(`温升 ΔT = P × θJA = ${sig(o.temp_rise, 3)} °C；环境 ${sig(ta, 3)} °C 时结温约 ${sig(o.tj, 3)} °C`);
        if (o.tj > tjMax) {
          violations.push(violation(`结温上限 ${sig(tjMax, 3)} °C`, `${sig(o.tj, 3)} °C`,
            `结温 ${sig(o.tj, 3)} °C 超过 ${sig(tjMax, 3)} °C${a['tj-max'] === undefined ? '（WishBoard 默认上限，以器件手册为准）' : ''}：换封装、降压差或改用开关稳压`,
            a['tj-max'] === undefined ? LIMIT_SRC.tjDefault : LIMIT_SRC.tjUser));
        }
      } else lines.push('没给 --theta（θJA，°C/W），不算温升');
      return { title: '线性稳压器功耗与温升', lines, violations, source: SOURCES.ldo, json: { mode: 'forward', inputs: { vin, vout, i, iq, theta, ta, tj_max: tjMax }, outputs: o } };
    }
  },

  battery: {
    values: ['capacity', 'current', 'usable', 'hours'],
    usage: 'calc battery --capacity 500mAh --current 20mA [--usable 0.8] | --hours 24 --current 20mA',
    run(a) {
      const current = val(a, 'current', 'current');
      const usable = ratio(a, 'usable', { optional: true }) ?? BATTERY_USABLE_DEFAULT;
      const note = a.usable === undefined ? `（可用比例 ${usable}，WishBoard 默认值）` : '';
      if (has(a, 'capacity')) {
        if (has(a, 'hours')) throw new InputError('--capacity 和 --hours 只给一个');
        const capacity = val(a, 'capacity', 'charge');
        const o = call(batteryLife, { capacity, current, usable });
        return {
          title: '电池续航（正向）',
          lines: [`续航 ≈ 容量 × 可用比例 / 平均电流 = ${hum(capacity, 'charge')} × ${usable} / ${hum(current, 'current')} = ${sig(o.battery_life / 3600, 4)} h${note}`],
          violations: [], source: SOURCES.battery, json: { mode: 'forward', inputs: { capacity, current, usable }, outputs: o }
        };
      }
      if (!has(a, 'hours')) throw new InputError('battery 需要 --capacity（正向）或 --hours（反向）');
      const hours = Number(a.hours);
      if (!(hours > 0)) throw new InputError('--hours 必须是正数（小时）');
      const d = call(batteryDesign, { hours, current, usable });
      return {
        title: '电池容量（反向）',
        lines: [`容量 ≥ 续航 × 平均电流 / 可用比例 = ${sig(hours, 4)} h × ${hum(current, 'current')} / ${usable} = ${sig(d.capacity * 1000, 4)} mAh${note}`],
        violations: [], source: SOURCES.battery, json: { mode: 'reverse', inputs: { hours, current, usable }, capacity_Ah: d.capacity }
      };
    }
  },

  series: {
    values: ['value', 'series'],
    usage: 'calc series --value 3.43k [--series E24|E96]',
    run(a) {
      const p = parseValue(a.value ?? '', undefined);
      if (a.value === undefined || !p.ok || !(p.si > 0)) throw new InputError(`--value 需要一个正数，例如 3.43k、2.2uF${p.ok ? '' : `（${p.error}）`}`);
      const s = series(a);
      const dim = p.dim || 'resistance';
      const show = (x) => formatPart(x, dim);
      const n = nearestE(p.si, s); const up = nearestE(p.si, s, 'up'); const down = nearestE(p.si, s, 'down');
      return {
        title: `${s} 系列取值（IEC 60063）`,
        lines: [`${a.value}：最接近 ${show(n.value)}（${pct(n.error_pct)}），向上 ${show(up.value)}（${pct(up.error_pct)}），向下 ${show(down.value)}（${pct(down.error_pct)}）`],
        violations: [], source: 'IEC 60063:2015 优选数系列（表值，见 src/metrics/eseries.js）',
        json: { value: p.si, series: s, nearest: n, up, down }
      };
    }
  }
};

/** 单位写法（calc <种类> --help 里引用）。 */
const U = {
  r: '电阻，例如 47k、4k7、470R、2.2kΩ、1M',
  c: '电容，例如 10uF、4.7µF、100nF、100n、22p',
  t: '时间，例如 4.9（秒）、4.9s、500ms、2min',
  f: '频率，例如 0.2（Hz）、0.2Hz、1kHz',
  i: '电流，例如 300mA、0.3（A）、5uA',
  v: '电压，例如 5（V）、3.3V、200mV',
  q: '容量，例如 500mAh、2Ah',
  ratio: '比例，例如 0.53 或 53%'
};
const SERIES_TEXT = () => `${SERIES_NAMES.join('|')}`;

const HELP = {
  '555': {
    summary: '555 无稳态振荡。正向：RA、RB、C → 周期、频率、占空比；反向：目标周期 → 推荐 E 系列器件值',
    params: [
      `--ra <电阻>        正向：RA（VCC 到 7 脚）。${U.r}`,
      '--rb <电阻>        正向：RB（7 脚到 6 脚）',
      `--c <电容>         正向必填；反向可选（固定定时电容，不给则从 E6 里挑）。${U.c}`,
      `--period <时间>    反向：目标周期。${U.t}`,
      `--freq <频率>      反向：目标频率（与 --period 二选一）。${U.f}`,
      `--duty <比例>      反向：目标占空比（必须大于 0.5）。${U.ratio}；不写按 0.55（WishBoard 默认值）`,
      `--series <系列>    反向：电阻取值系列 ${SERIES_TEXT()}，默认 E24`
    ],
    examples: ['node bin/wish.js calc 555 --ra 47k --rb 330k --c 10uF', 'node bin/wish.js calc 555 --period 4.9 --duty 53%']
  },
  rprog: {
    summary: 'TP4056 充电电流。正向：R_PROG → 充电电流；反向：目标电流 → 推荐 R_PROG',
    params: [`--r <电阻>         正向：R_PROG（PROG 脚到 GND）。${U.r}`, `--current <电流>   反向：目标充电电流（最大 1 A）。${U.i}`, `--series <系列>    反向：取值系列 ${SERIES_TEXT()}，默认 E24`],
    examples: ['node bin/wish.js calc rprog --r 3.9k', 'node bin/wish.js calc rprog --current 300mA --series E96']
  },
  led: {
    summary: 'LED 限流。正向：Vs、Vf、R → 电流和功耗；反向：目标电流 → 推荐电阻（电流不超过目标）',
    params: [`--vs <电压>        电源电压（必填）。${U.v}`, '--vf <电压>        LED 正向压降（必填，取 LED 数据手册在目标电流下的值）', `--r <电阻>         正向：限流电阻。${U.r}`, `--current <电流>   反向：目标 LED 电流。${U.i}`, `--series <系列>    反向：取值系列 ${SERIES_TEXT()}，默认 E24`],
    examples: ['node bin/wish.js calc led --vs 5 --vf 2 --current 3mA']
  },
  rc: {
    summary: '一阶 RC。正向：R、C → 时间常数和截止频率；反向：目标 τ 或 f_c，给 R 求 C 或给 C 求 R',
    params: [`--r <电阻>         ${U.r}`, `--c <电容>         ${U.c}`, `--tau <时间>       反向：目标时间常数。${U.t}`, `--fc <频率>        反向：目标截止频率（与 --tau 二选一）。${U.f}`, `--series <系列>    反向求 R 时的取值系列 ${SERIES_TEXT()}，默认 E24；求 C 时取 E12`],
    examples: ['node bin/wish.js calc rc --r 10k --c 100nF', 'node bin/wish.js calc rc --fc 1kHz --r 10k']
  },
  ldo: {
    summary: '线性稳压器（LDO）功耗与温升；给 --theta 时算结温，超过上限时退出码 1',
    params: [`--vin <电压>       输入电压（必填）。${U.v}`, '--vout <电压>      输出电压（必填）', `--i <电流>         负载电流（必填）。${U.i}`, '--iq <电流>        静态电流，默认 0', '--theta <数字>     θJA，°C/W，只写数字，取器件数据手册', '--ta <数字>        环境温度 °C，只写数字，默认 25', '--tj-max <数字>    结温上限 °C，只写数字，默认 125（WishBoard 默认值，以器件手册为准）'],
    examples: ['node bin/wish.js calc ldo --vin 5 --vout 3.3 --i 200mA --theta 180']
  },
  battery: {
    summary: '电池续航。正向：容量 → 续航小时数；反向：目标小时数 → 需要的容量',
    params: [`--current <电流>   平均电流（必填）。${U.i}`, `--capacity <容量>  正向：电池容量。${U.q}`, '--hours <数字>     反向：目标续航，单位小时，只写数字（与 --capacity 二选一）', `--usable <比例>    可用比例，默认 0.8（WishBoard 默认值）。${U.ratio}`],
    examples: ['node bin/wish.js calc battery --capacity 500mAh --current 20mA', 'node bin/wish.js calc battery --hours 24 --current 20mA']
  },
  series: {
    summary: 'E 系列（IEC 60063）取值：最接近、向上、向下三个标准值',
    params: ['--value <数值>     任意带单位的数值，例如 3.43k、2.2uF、47（量纲由单位判断，不带单位按电阻）', `--series <系列>    ${SERIES_TEXT()}，默认 E24`],
    examples: ['node bin/wish.js calc series --value 3.43k --series E96']
  },
  'trace-width': {
    summary: 'IPC-2221 线宽（与 wish trace-width --current 相同）',
    params: ['--current <数字>   电流，单位 A，只写数字，例如 0.31', '--dt <数字>        允许温升 °C，默认 10', '--layer outer|inner  外层或内层，默认 outer', '--oz <数字>        铜厚 oz，默认 1'],
    examples: ['node bin/wish.js calc trace-width --current 0.31']
  }
};

const LIST = [...Object.keys(SUBS), 'trace-width'];
const EXIT_TEXT = '0 正常；1 结果超出器件极限（输出末尾以 ! 开头；--json 里 ok: false 和 violations[]）；2 参数错误';

/** wish calc --help 和 wish calc <种类> --help。 */
function calcHelp(argv) {
  const kind = argv.find((x) => !x.startsWith('-'));
  if (!kind) {
    return formatHelp({
      name: 'calc',
      summary: '常用电路的指标计算。需要数值时用它，不要心算',
      usage: ['node bin/wish.js calc <种类> [参数] [--json]'],
      optionsTitle: '种类',
      options: LIST.map((k) => `${k.padEnd(12)} ${HELP[k].summary.split('。')[0]}`),
      examples: ['node bin/wish.js calc 555 --ra 47k --rb 330k --c 10uF'],
      notes: ['每一种加 --help 看全部参数和单位写法，例如 node bin/wish.js calc 555 --help', '数值可带单位和前缀 p n u（或 µ）m k M，例如 47k、4k7、10uF、300mA、1kHz、53%。'],
      exit: EXIT_TEXT
    });
  }
  const h = HELP[kind];
  if (!h) throw new InputError(`calc 没有子命令 ${kind}；可选：${LIST.join('、')}`);
  const usage = kind === 'trace-width' ? 'calc trace-width --current 0.31 [--dt 10] [--layer outer|inner] [--oz 1]' : SUBS[kind].usage;
  return formatHelp({
    name: `calc ${kind}`,
    summary: h.summary,
    usage: [`node bin/wish.js ${usage} [--json]`],
    options: [...h.params, '--json             输出 JSON'],
    examples: h.examples,
    exit: kind === 'trace-width' ? '0；2 参数错误' : EXIT_TEXT
  });
}

async function calc(argv, io) {
  const [sub, ...rest] = argv;
  if (!sub || sub.startsWith('--')) throw new InputError(`用法：wish calc <${LIST.join('|')}> ...；例如 ${SUBS['555'].usage}；看参数：wish calc 555 --help`);
  if (sub === 'trace-width') {
    const a = parseArgs(rest, { values: ['current', 'dt', 'layer', 'oz'], flags: ['json'] });
    widthOptions(a);
    if (a.current === undefined) throw new InputError('calc trace-width 需要 --current <A>；为整个设计生成线宽用 wish trace-width --design');
    return singleWidth(a, io);
  }
  const def = SUBS[sub];
  if (!def) throw new InputError(`calc 没有子命令 ${sub}；可选：${LIST.join('、')}`);
  const a = parseArgs(rest, { values: def.values, flags: ['json'] });
  const r = def.run(a);
  const ok = r.violations.length === 0;
  if (a.json) {
    io.stdout(JSON.stringify({ calc: sub, title: r.title, ok, ...r.json, violations: r.violations, source: r.source }, null, 2));
  } else {
    // 先输出完整的计算结果和出处，最后写超限说明。
    const lines = [r.title, ...r.lines.map((l) => `  ${l}`), `出处：${r.source}`];
    for (const v of r.violations) lines.push(`! ${v.message}`, `  极限：${v.limit}；来源：${v.source}`);
    io.stdout(lines.join('\n'));
  }
  return ok ? 0 : 1;
}

export const command = {
  name: 'calc',
  order: 8,
  usage: [
    ...Object.values(SUBS).map((d) => `node bin/wish.js ${d.usage}`),
    'node bin/wish.js calc trace-width --current 0.31 [--dt 10] [--oz 1] [--layer outer]   # 同 wish trace-width --current',
    '  # calc 全部加 --json 输出 JSON；退出码 1 表示结果超出器件极限（! 开头的行，JSON 里 ok: false）；calc <种类> --help 看参数'
  ],
  help: calcHelp,
  helpTopics: LIST,
  run: calc
};
