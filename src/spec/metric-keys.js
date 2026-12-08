// 指标的标准名字（key）。规格（spec.json）和功能块（block.json 的 metrics）用同一套名字，
// 工具才能自动把“块的公式算出来的值”和“规格要求”对上，并在 wish verify 里从 design.json 反算。
// 不在表里的 key 也允许写，但只能人工核对。

export const METRIC_KEYS = {
  period: { label: '周期（振荡、呼吸、闪烁）', dim: 'time', unit: 's' },
  frequency: { label: '频率', dim: 'frequency', unit: 'Hz' },
  duty: { label: '占空比', dim: 'ratio', unit: '%' },
  charge_current: { label: '电池充电电流', dim: 'current', unit: 'A' },
  led_current: { label: 'LED 电流', dim: 'current', unit: 'mA' },
  battery_life: { label: '电池续航', dim: 'time', unit: 'h' },
  output_voltage: { label: '输出电压', dim: 'voltage', unit: 'V' },
  cutoff_freq: { label: 'RC 截止频率', dim: 'frequency', unit: 'Hz' },
  time_constant: { label: 'RC 时间常数', dim: 'time', unit: 's' },
  ldo_dissipation: { label: '线性稳压器功耗', dim: 'power', unit: 'W' },
  temp_rise: { label: '温升', dim: 'temperature', unit: '°C' }
};

export const isKnownMetric = (key) => Object.prototype.hasOwnProperty.call(METRIC_KEYS, key);

/** 只写 target 时的默认容差（WishBoard 默认值，可用 tolerance_pct 覆盖）。 */
export const DEFAULT_TOLERANCE_PCT = 10;

/**
 * 指标的目标范围（SI）。返回 { min, max, target }，没写的为 null；只写 target 时按容差展开。
 * 单位认不出时返回 null（一致性规则 SPEC-C04 会报错）。
 */
export function metricRange(m, toSI) {
  const conv = (v) => (typeof v === 'number' ? toSI(v, m.unit) : null);
  let min = conv(m.min);
  let max = conv(m.max);
  const target = conv(m.target);
  if ([min, max, target].some((v) => v !== null && !Number.isFinite(v))) return null;
  if (target !== null && min === null && max === null) {
    const tol = (typeof m.tolerance_pct === 'number' ? m.tolerance_pct : DEFAULT_TOLERANCE_PCT) / 100;
    min = target * (1 - tol);
    max = target * (1 + tol);
  }
  return { min, max, target };
}

/** 所有功能里的所有指标，附带位置。 */
export function allMetrics(spec) {
  const out = [];
  (Array.isArray(spec.functions) ? spec.functions : []).forEach((f, i) => {
    (Array.isArray(f && f.metrics) ? f.metrics : []).forEach((m, j) => {
      if (m && typeof m === 'object') out.push({ metric: m, fn: f, where: `functions[${i}].metrics[${j}]` });
    });
  });
  return out;
}
