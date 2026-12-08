// 安装孔块的几何：由螺钉规格和孔的类型算出内联封装的焊盘、钻孔、过孔环和禁布圆。
// 尺寸取自 skills/wishboard-layout/rules.json 的 WL-MECH-002（ISO 273 精密级间隙孔）、WL-MECH-003（ISO 7089 垫圈、
// 禁布半径 = 垫圈外径 / 2 + 0.3 mm）、WL-MECH-007（接地孔焊盘外径 ≥ 垫圈外径，6～8 个 GND 过孔）。
// 数值表与 lint 共用 src/lint/common.js 的 SCREWS，保证两边一致。
// 内联焊盘的写法 [编号, x, y, 宽, 高, 钻孔] 参照官方 eprj3 Skill 的 recipe/mounting-holes.json（只参照格式，没有复制内容）。
import { SCREWS } from '../lint/common.js';
import { mm2mil } from '../geom/index.js';

export const VIA = { diameter: 24, drill: 12 };
/** 过孔边缘到同网络焊盘边缘的距离（WL-RTE-007 的默认值 6 mil），再留 0.5 mil 余量。 */
const VIA_TO_PAD = 6.5;
/** 铜到板边（官方 pcb.rules.edgeClearance 默认 12 mil）。 */
const EDGE_CLEAR = 12;
/** 绝缘孔沿用官方配方的环宽（recipe/mounting-holes.json：焊盘 160、钻孔 126，环宽 17 mil）。 */
const ISOLATED_RING = 17;

const r1 = (v) => Math.round(v * 10) / 10;
const up5 = (v) => Math.ceil(v / 5 - 1e-9) * 5;

/**
 * @param {{screw: 'M2'|'M2.5'|'M3', type: 'grounded'|'isolated'}} o
 * @returns {{drill, pad, keepoutR, edge, vias: number[][], net, screw, type}} 单位 mil
 */
export function holeGeometry({ screw, type }) {
  const s = SCREWS[screw];
  if (!s) throw new Error(`螺钉规格只能是 ${Object.keys(SCREWS).join('、')}，收到 ${screw}`);
  if (type !== 'grounded' && type !== 'isolated') throw new Error(`安装孔类型只能是 grounded 或 isolated，收到 ${type}`);
  const drill = r1(mm2mil(s.clearance));
  const keepoutR = r1(mm2mil(s.washer / 2 + 0.3));
  if (type === 'isolated') {
    const pad = r1(drill + 2 * ISOLATED_RING);
    return { screw, type, net: 'NC', drill, pad, keepoutR, vias: [], edge: up5(Math.max(mm2mil(3), keepoutR)) };
  }
  const pad = Math.ceil(mm2mil(s.washer) * 10 - 1e-9) / 10; // 向上取到 0.1 mil，保证不小于垫圈外径
  const half = pad / 2;
  // 过孔放在方形焊盘四条边外侧，每边 2 个：中心离焊盘边 ≥ 过孔半径 + 6.5 mil；
  // 同时满足 WL-MECH-007 的“中心距 ≤ 焊盘半径 + 过孔外径”。
  const x = Math.ceil(half + VIA.diameter / 2 + VIA_TO_PAD);
  const yMax = Math.sqrt((half + VIA.diameter) ** 2 - x * x);
  const y = Math.min(30, Math.floor(yMax));
  const vias = [];
  for (const [sx, sy] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) {
    vias.push([sx * x, sy * y], [sx * y, sy * x]);
  }
  vias.sort((a, b) => Math.atan2(a[1], a[0]) - Math.atan2(b[1], b[0]));
  const edge = up5(Math.max(mm2mil(3), keepoutR, x + VIA.diameter / 2 + EDGE_CLEAR));
  return { screw, type, net: 'GND', drill, pad, keepoutR, vias, edge };
}
