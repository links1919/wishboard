import { NORMAL_EDGE, mil2mm } from './index.js';
import { buildObstacles, edgeDistance } from '../drc-lite/geometry.js';

// 沿旋转后的操作方向量取，不能用包含拨杆的封装总 bbox 代替本体。
export function reach(place, facing, o, W, H) {
  if (!place || !NORMAL_EDGE[facing] || ![...place.slice(0, 2), W, H, o.tipMil, o.bodyMil, o.minMm, o.maxInsetMm].every(Number.isFinite)) {
    return { ok: false, text: '缺少位置、操作方向或轮廓尺寸' };
  }
  const [x, y] = place;
  const d = { left: x, right: W - x, bottom: y, top: H - y }[NORMAL_EDGE[facing]];
  const tip = mil2mm(o.tipMil - d);
  const body = mil2mm(d - o.bodyMil);
  const ok = tip >= o.minMm - 1e-8 && body >= -1e-8 && body <= o.maxInsetMm + 1e-8;
  return { ok, text: `${o.part}伸出 ${tip.toFixed(3)} mm（要求 ≥ ${o.minMm}），本体内缩 ${body.toFixed(3)} mm（要求 0～${o.maxInsetMm}）` };
}

// 机械豁免不改变铜边界。复用 drc-lite 的焊盘、线宽、过孔形状和工艺间距。
export function copperAtEdge(design, geometry) {
  const { obstacles, board, rules } = buildObstacles(design, geometry);
  return obstacles.some((o) => edgeDistance(o.shape, board.W, board.H, board.r || 0) < rules.edgeClearance - 1e-6);
}
