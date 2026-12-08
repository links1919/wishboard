// 单位和数值：解析 "47k"、"10uF"、"4k7"、"150R"、"500mAh"、"4.9 s" 这类写法，换算到 SI 基本单位，再按需要格式化。
// 规格里的指标、功能块参数、design.json 的器件值都用这一份解析，保证各处换算一致。

const PREFIX = { p: 1e-12, n: 1e-9, u: 1e-6, 'µ': 1e-6, 'μ': 1e-6, m: 1e-3, '': 1, k: 1e3, K: 1e3, M: 1e6, G: 1e9 };

/** 基本单位：符号 → 量纲。电荷以 Ah 为基本单位（电池容量的习惯写法）。 */
const BASE = {
  s: 'time', Hz: 'frequency', V: 'voltage', A: 'current', W: 'power', Ah: 'charge',
  'Ω': 'resistance', F: 'capacitance', H: 'inductance', m: 'length', cd: 'luminous'
};

/** 不能加前缀、或者有特殊倍数的单位。 */
const SPECIAL = {
  min: { dim: 'time', f: 60 },
  h: { dim: 'time', f: 3600 },
  '%': { dim: 'ratio', f: 0.01 },
  '1': { dim: 'ratio', f: 1 },
  '°C': { dim: 'temperature', f: 1 },
  '℃': { dim: 'temperature', f: 1 },
  mil: { dim: 'length', f: 25.4e-6 },
  mm: { dim: 'length', f: 1e-3 },
  cm: { dim: 'length', f: 1e-2 },
  dB: { dim: 'decibel', f: 1 }
};

export const DIM_CN = {
  time: '时间', frequency: '频率', voltage: '电压', current: '电流', power: '功率', charge: '电量', resistance: '电阻',
  capacitance: '电容', inductance: '电感', length: '长度', luminous: '发光强度', ratio: '比例', temperature: '温度', decibel: '分贝'
};

/** num × factor；factor 是 10 的负整数次幂时改用除法，避免 10 × 1e-6 = 9.999999999999999e-6 这类误差。 */
export function scale(num, factor) {
  const e = Math.log10(factor);
  if (factor < 1 && Math.abs(e - Math.round(e)) < 1e-9) return num / 10 ** -Math.round(e);
  return num * factor;
}

function normalizeUnit(u) {
  return String(u).trim()
    .replace(/^(?:ohms?|OHMS?|Ohms?)$/, 'Ω')
    .replace(/(k|K|M|m)(?:ohms?|Ohms?)$/, '$1Ω')
    .replace(/^R$/, 'Ω')
    .replace(/^°?℃$/, '℃');
}

/**
 * 单位符号 → { dim, factor }（乘以 factor 得到 SI）；认不出返回 null。
 * 区分大小写：m 是毫，M 是兆。
 */
export function parseUnit(unit) {
  if (unit === undefined || unit === null) return null;
  const u = normalizeUnit(unit);
  if (SPECIAL[u]) return { dim: SPECIAL[u].dim, factor: SPECIAL[u].f };
  if (BASE[u]) return { dim: BASE[u], factor: 1 };
  const p = u[0];
  const rest = u.slice(1);
  if (PREFIX[p] !== undefined && p !== '' && BASE[rest] && !(rest === 'm' && p !== 'k')) return { dim: BASE[rest], factor: PREFIX[p] };
  return null;
}

export const isKnownUnit = (u) => parseUnit(u) !== null;

/**
 * 解析一个数值。数字原样返回；字符串支持：
 *   47k、3.9k、150R、4k7、4R7、2u2、10uF、100nF、0.1u、1M、5V、300mA、500mAh、4.9s、53%
 * @param {number|string} input
 * @param {string} [expectDim] 期望的量纲（如 'resistance'）。写了单位但量纲不符时报错；没写单位时按期望量纲理解。
 * @returns {{ok: true, si: number, dim: string|null} | {ok: false, error: string}}
 */
export function parseValue(input, expectDim) {
  if (typeof input === 'number') {
    return Number.isFinite(input) ? { ok: true, si: input, dim: expectDim || null } : { ok: false, error: `不是有限的数：${input}` };
  }
  if (typeof input !== 'string') return { ok: false, error: `应为数字或带单位的字符串，收到 ${JSON.stringify(input)}` };
  let s = input.replace(/\s+/g, '');
  if (!s) return { ok: false, error: '空字符串' };
  // RKM 写法：4k7 = 4.7k，4R7 = 4.7，2u2 = 2.2u
  const rkm = /^(\d+)([RKkMmunpµμ])(\d+)(Ω|F|H)?$/.exec(s);
  if (rkm) s = `${rkm[1]}.${rkm[3]}${rkm[2] === 'R' ? '' : rkm[2]}${rkm[4] || (rkm[2] === 'R' ? 'Ω' : '')}`;
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)(.*)$/.exec(s);
  if (!m) return { ok: false, error: `无法识别的数值：${input}` };
  const num = Number(m[1]);
  const rest = m[2];
  if (!rest) return { ok: true, si: num, dim: expectDim || null };
  // 单独一个 m：期望的不是长度时按“毫”理解（1m 电阻没有意义，1 m 长度在这里也用不到）
  let u = rest === 'm' && expectDim && expectDim !== 'length' ? null : parseUnit(rest);
  if (!u && PREFIX[rest] !== undefined) u = { dim: expectDim || null, factor: PREFIX[rest] };
  // 只有前缀加单位缩写的情况：47kR、10u 已处理；"100R" 由 normalizeUnit 识别为 Ω
  if (!u) return { ok: false, error: `无法识别的单位 "${rest}"（${input}）` };
  if (expectDim && u.dim && u.dim !== expectDim) {
    return { ok: false, error: `单位不符：${input} 是${DIM_CN[u.dim] || u.dim}，这里需要${DIM_CN[expectDim] || expectDim}` };
  }
  return { ok: true, si: scale(num, u.factor), dim: u.dim || expectDim || null };
}

/** 用指定单位表示的数换成 SI。单位认不出时返回 NaN。 */
export function toSI(value, unit) {
  const u = parseUnit(unit);
  return u ? scale(value, u.factor) : NaN;
}

export function fromSI(si, unit) {
  const u = parseUnit(unit);
  return u ? si / u.factor : NaN;
}

/** 保留 digits 位有效数字，去掉多余的 0。 */
export function sig(v, digits = 3) {
  if (!Number.isFinite(v)) return String(v);
  if (v === 0) return '0';
  return String(Number(v.toPrecision(digits)));
}

const HUMAN_UNIT = {
  resistance: 'Ω', capacitance: 'F', inductance: 'H', voltage: 'V', current: 'A', power: 'W', frequency: 'Hz', time: 's', charge: 'Ah'
};
const STEPS = [[1e9, 'G'], [1e6, 'M'], [1e3, 'k'], [1, ''], [1e-3, 'm'], [1e-6, 'µ'], [1e-9, 'n'], [1e-12, 'p']];

/** 给人看的写法：47 kΩ、10 µF、307.7 mA、4.9 s。 */
export function formatHuman(si, dim, digits = 4) {
  if (!Number.isFinite(si)) return String(si);
  if (dim === 'ratio') return `${sig(si * 100, digits)} %`;
  if (dim === 'temperature') return `${sig(si, digits)} °C`;
  const unit = HUMAN_UNIT[dim];
  if (!unit) return sig(si, digits);
  if (dim === 'time' && si >= 3600) return `${sig(si / 3600, digits)} h`;
  if (dim === 'time' && si >= 1) return `${sig(si, digits)} s`;
  // 低于 1 Hz 的频率直接写 Hz：mHz 很容易被看成 MHz
  if (dim === 'frequency' && Math.abs(si) < 1) return `${sig(si, digits)} Hz`;
  const abs = Math.abs(si);
  for (const [f, p] of STEPS) {
    if (abs >= f * 0.9999 || f === 1e-12) return `${sig(si / f, digits)} ${p}${unit}`;
  }
  return `${sig(si, digits)} ${unit}`;
}

/** design.json 器件值的写法（与基线一致）：150R、3.9k、47k、1M、10uF、100nF、10nF。 */
export function formatPart(si, dim) {
  if (dim === 'resistance') {
    if (si < 1e3) return `${sig(si, 3)}R`;
    if (si < 1e6) return `${sig(si / 1e3, 3)}k`;
    return `${sig(si / 1e6, 3)}M`;
  }
  if (dim === 'capacitance' || dim === 'inductance') {
    const u = dim === 'capacitance' ? 'F' : 'H';
    for (const [f, p] of [[1, ''], [1e-3, 'm'], [1e-6, 'u'], [1e-9, 'n'], [1e-12, 'p']]) {
      if (si >= f * 0.9999 || f === 1e-12) return `${sig(si / f, 3)}${p}${u}`;
    }
  }
  return sig(si, 4);
}

/** 把 SI 值按指定单位写出来：formatIn(4.9, 's') → "4.9 s"，formatIn(0.3077, 'mA') → "307.7 mA"。 */
export function formatIn(si, unit, digits = 4) {
  const v = fromSI(si, unit);
  if (!Number.isFinite(v)) return String(si);
  return `${sig(v, digits)}${unit === '%' ? ' %' : ` ${unit}`}`;
}
