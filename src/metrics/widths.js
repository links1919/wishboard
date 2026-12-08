// IPC-2221 导体载流公式、WishBoard 线宽分级，以及读取 design.json 中已声明的线宽。
// lint（WL-RTE-001、WL-RTE-002、WL-PWR-002、WL-RTE-013）和 trace-width 共用这一份，保证两边算出的数一致。
//
//   I = k × ΔT^0.44 × A^0.725
//   I：持续电流（A）；ΔT：允许温升（°C）；A：导体截面积（mil²）
//   k：外层 0.048，内层 0.024
//   1 oz 铜厚 35 µm ≈ 1.378 mil，线宽 W = A / (1.378 × oz)
//
// 常数与 skills/wishboard-layout/references/routing.md §1.1 一致；
// test/trace-width.test.js 逐项复现该节表格（误差 ≤ 0.01 mil）。

export const K_OUTER = 0.048;
export const K_INNER = 0.024;
export const MIL_PER_OZ = 1.378;
export const DEFAULT_DT = 10;

/** WishBoard 线宽分级（策略值，见 routing.md §1.2）。 */
export const GRADE = { signal: 10, powerFloor: 20, groundFloor: 12 };

function kOf(layer) {
  if (layer === 'inner') return K_INNER;
  if (layer === 'outer' || layer === undefined || layer === null) return K_OUTER;
  throw new Error(`layer 只能是 outer 或 inner，收到 ${layer}`);
}

/** 按电流求最小线宽（mil）。 */
export function ipcWidthMil(currentA, { dt = DEFAULT_DT, layer = 'outer', oz = 1 } = {}) {
  if (!(currentA > 0)) return 0;
  if (!(dt > 0)) throw new Error('温升 ΔT 必须大于 0');
  if (!(oz > 0)) throw new Error('铜厚 oz 必须大于 0');
  const area = (currentA / (kOf(layer) * dt ** 0.44)) ** (1 / 0.725);
  return area / (MIL_PER_OZ * oz);
}

/** 按线宽求载流（A）。 */
export function ipcCurrentA(widthMil, { dt = DEFAULT_DT, layer = 'outer', oz = 1 } = {}) {
  if (!(widthMil > 0)) return 0;
  const area = widthMil * MIL_PER_OZ * oz;
  return kOf(layer) * dt ** 0.44 * area ** 0.725;
}

export const mil2mm = (mil) => mil * 0.0254;

/** 电源干线下限：max(20 mil, IPC-2221 计算值)，向上取整到 1 mil。 */
export function powerTrunkWidth(currentA, opts) {
  return Math.max(GRADE.powerFloor, Math.ceil(ipcWidthMil(currentA, opts) - 1e-9));
}

/** 地走线下限：max(12 mil, IPC-2221 计算值)，向上取整到 1 mil。 */
export function groundWidth(currentA, opts) {
  return Math.max(GRADE.groundFloor, Math.ceil(ipcWidthMil(currentA, opts) - 1e-9));
}

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

/** 官方 design.js 的解析规则：width 优先，其次 class 对应的 netClasses 宽度。 */
export function declaredWidth(design, net) {
  const nets = isObj(design.nets) ? design.nets : {};
  const classes = isObj(design.netClasses) ? design.netClasses : {};
  const spec = nets[net];
  if (!isObj(spec)) return null;
  if (Number(spec.width) > 0) return { width: Number(spec.width), via: 'width' };
  if (spec.class && isObj(classes[spec.class]) && Number(classes[spec.class].width) > 0) {
    return { width: Number(classes[spec.class].width), via: `class ${spec.class}` };
  }
  return null;
}
