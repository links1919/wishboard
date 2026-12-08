// 常用电路的指标公式（正向：由器件值算指标；反向：由目标指标推荐 E 系列器件值）。
// 所有输入输出都用 SI 单位（Ω、F、V、A、s、Hz、W；电量用 Ah；占空比用 0～1 的小数）。
// 每个公式的出处写在 SOURCES 里；拿不准的部分明确标“待核实”，不编造章节号。
import { nearestE, seriesBetween } from './eseries.js';

export const SOURCES = {
  ne555: 'TI《LM555 Timer》数据手册（SNAS548）与《LMC555 CMOS Timer》数据手册（SNAS558）“Astable Operation”一节：'
    + 't_H = 0.693 (RA + RB) C，t_L = 0.693 RB C，f = 1.44 / ((RA + 2RB) C)。0.693 是 ln 2 的近似值。文档编号和章节号待核实',
  tp4056: '南京拓微（NanJing Top Power）《TP4056》数据手册，PROG 引脚说明：I_BAT = (V_PROG / R_PROG) × 1200，恒流阶段 V_PROG = 1 V；'
    + '可编程充电电流最大 1 A。手册另有 R_PROG 与充电电流的对照表，与公式在大电流端不完全一致，本工具只用公式；章节号待核实',
  led: '欧姆定律：I = (Vs − Vf) / R，电阻功耗 P = I² R。Vf 取所选 LED 数据手册在目标电流下的典型正向压降',
  rc: '一阶 RC 电路（电路理论通用结论）：τ = R C，截止频率 f_c = 1 / (2π R C)',
  ldo: '线性稳压器功耗 P = (Vin − Vout) × I_out + Vin × I_q；温升 ΔT = P × θJA。θJA 取所选器件数据手册的热参数表'
    + '（JEDEC JESD51 测试板条件），实际 PCB 上的热阻会不同',
  battery: '续航 ≈ 容量 × 可用比例 / 平均电流。可用比例默认 0.8，这是 WishBoard 的默认值，不来自数据手册；'
    + '实际可用容量随放电电流、截止电压、温度和老化变化'
};

/** WishBoard 默认的定时电阻范围（反向推荐时的约束；经验值，待核实，不来自数据手册）。 */
export const NE555_R_RANGE = [1e3, 1e6];
export const NE555_K = 0.693;

const pos = (v, name) => {
  if (!(typeof v === 'number' && Number.isFinite(v) && v > 0)) throw new Error(`${name} 必须是正数，收到 ${v}`);
  return v;
};

// ---------------------------------------------------------------- 555 无稳态

export function ne555Astable({ ra, rb, c }) {
  pos(ra, 'RA'); pos(rb, 'RB'); pos(c, 'C');
  const t_high = NE555_K * (ra + rb) * c;
  const t_low = NE555_K * rb * c;
  const period = t_high + t_low;
  return { t_high, t_low, period, frequency: 1 / period, duty: t_high / period };
}

/**
 * 反向：给定周期和占空比，推荐 E 系列的 RA、RB（以及 C）。
 * 基本接法的占空比必须大于 50 %。不给 C 时，在 1 nF～100 µF 的 E6 电容里挑误差最小的一组。
 */
export function ne555Design({ period, duty, c = null, series = 'E24', cSeries = 'E6' }) {
  pos(period, '周期');
  if (!(duty > 0.5 && duty < 1)) throw new Error(`无稳态 555 基本接法的占空比必须在 50 %～100 % 之间（不含端点），收到 ${(duty * 100).toFixed(1)} %；要 ≤ 50 % 需要在 RB 上并联二极管，本工具不支持`);
  const [rMin, rMax] = NE555_R_RANGE;
  const caps = c ? [pos(c, 'C')] : seriesBetween(cSeries, 1e-9, 100e-6);
  const options = [];
  for (const cv of caps) {
    const raIdeal = (period * (2 * duty - 1)) / (NE555_K * cv);
    const rbIdeal = (period * (1 - duty)) / (NE555_K * cv);
    const inRange = raIdeal >= rMin && raIdeal <= rMax && rbIdeal >= rMin && rbIdeal <= rMax;
    if (!inRange && !c) continue;
    const ra = nearestE(raIdeal, series).value;
    const rb = nearestE(rbIdeal, series).value;
    const r = ne555Astable({ ra, rb, c: cv });
    const periodErr = ((r.period - period) / period) * 100;
    const dutyErr = (r.duty - duty) * 100;
    options.push({ ra, rb, c: cv, ideal: { ra: raIdeal, rb: rbIdeal }, result: r, period_error_pct: periodErr, duty_error_pts: dutyErr,
      // 误差相同（例如 47k/330k/10µF 与 4.7k/33k/100µF）时取较小的电容：体积小、漏电小
      inRange, score: Math.round((Math.abs(periodErr) + Math.abs(dutyErr)) * 100) / 100 });
  }
  if (!options.length) throw new Error('在 1 nF～100 µF 的电容范围内找不到让 RA、RB 落在 1 kΩ～1 MΩ 的组合，请用 --c 指定电容');
  options.sort((a, b) => a.score - b.score || a.c - b.c);
  return { best: options[0], alternatives: options.slice(1, 3), series };
}

// ---------------------------------------------------------------- TP4056 充电电流

export const TP4056_K = 1200;
export const TP4056_MAX_A = 1.0;

export function tp4056Charge({ rprog }) {
  pos(rprog, 'R_PROG');
  return { charge_current: TP4056_K / rprog };
}

export function tp4056Design({ current, series = 'E24' }) {
  pos(current, '充电电流');
  const ideal = TP4056_K / current;
  const near = nearestE(ideal, series);
  const safe = nearestE(ideal, series, 'up');
  const notes = [];
  if (current > TP4056_MAX_A) notes.push(`目标 ${current} A 超过 TP4056 的最大充电电流 1 A`);
  return {
    ideal,
    nearest: { rprog: near.value, charge_current: TP4056_K / near.value },
    not_above: { rprog: safe.value, charge_current: TP4056_K / safe.value },
    series, notes
  };
}

// ---------------------------------------------------------------- LED 限流

export function ledCurrent({ vs, vf, r }) {
  pos(r, 'R');
  if (!(typeof vs === 'number' && typeof vf === 'number')) throw new Error('需要电源电压 Vs 和 LED 正向压降 Vf');
  const i = Math.max(0, (vs - vf) / r);
  return { led_current: i, r_power: i * i * r, led_power: vf * i, ...(vs <= vf ? { note: 'Vs ≤ Vf，LED 不亮' } : {}) };
}

/** 反向：取不小于理想值的 E 系列电阻，保证电流不超过目标。 */
export function ledDesign({ vs, vf, current, series = 'E24' }) {
  pos(current, 'LED 电流');
  if (!(vs > vf)) throw new Error(`电源电压 ${vs} V 必须高于 LED 正向压降 ${vf} V`);
  const ideal = (vs - vf) / current;
  const r = nearestE(ideal, series, 'up').value;
  return { ideal, r, result: ledCurrent({ vs, vf, r }), series };
}

// ---------------------------------------------------------------- RC

export function rcFilter({ r, c }) {
  pos(r, 'R'); pos(c, 'C');
  const tau = r * c;
  return { time_constant: tau, cutoff_freq: 1 / (2 * Math.PI * tau) };
}

/** 反向：给定 τ 或 f_c，以及 R、C 中的一个，推荐另一个（R 用 E24，C 用 E12）。 */
export function rcDesign({ tau = null, fc = null, r = null, c = null, series = 'E24', cSeries = 'E12' }) {
  if ((tau === null) === (fc === null)) throw new Error('τ 和 f_c 只给一个');
  if ((r === null) === (c === null)) throw new Error('R 和 C 只给一个');
  const t = tau !== null ? pos(tau, 'τ') : 1 / (2 * Math.PI * pos(fc, 'f_c'));
  if (r !== null) {
    const ideal = t / pos(r, 'R');
    const cv = nearestE(ideal, cSeries).value;
    return { solve: 'c', ideal, r, c: cv, result: rcFilter({ r, c: cv }) };
  }
  const ideal = t / pos(c, 'C');
  const rv = nearestE(ideal, series).value;
  return { solve: 'r', ideal, r: rv, c, result: rcFilter({ r: rv, c }) };
}

// ---------------------------------------------------------------- LDO

export function ldoThermal({ vin, vout, i, iq = 0, theta = null, ta = 25 }) {
  pos(vin, 'Vin'); pos(vout, 'Vout');
  if (!(i >= 0)) throw new Error(`输出电流必须 ≥ 0，收到 ${i}`);
  if (vin < vout) throw new Error(`Vin ${vin} V 低于 Vout ${vout} V：线性稳压器不能升压`);
  const p = (vin - vout) * i + vin * (iq || 0);
  const out = { ldo_dissipation: p, efficiency: vin > 0 && i > 0 ? (vout * i) / (vin * (i + (iq || 0))) : null };
  if (theta !== null && theta !== undefined) {
    pos(theta, 'θJA');
    out.temp_rise = p * theta;
    out.tj = ta + out.temp_rise;
  }
  return out;
}

// ---------------------------------------------------------------- 电池续航

export const BATTERY_USABLE_DEFAULT = 0.8;

/** capacity：Ah；current：A；返回续航（秒）。 */
export function batteryLife({ capacity, current, usable = BATTERY_USABLE_DEFAULT }) {
  pos(capacity, '容量'); pos(current, '平均电流');
  if (!(usable > 0 && usable <= 1)) throw new Error(`可用比例必须在 0～1 之间，收到 ${usable}`);
  return { battery_life: ((capacity * usable) / current) * 3600 };
}

/** 反向：要续航 hours 小时，需要多大容量（Ah）。 */
export function batteryDesign({ hours, current, usable = BATTERY_USABLE_DEFAULT }) {
  pos(hours, '续航'); pos(current, '平均电流');
  return { capacity: (hours * current) / usable };
}
