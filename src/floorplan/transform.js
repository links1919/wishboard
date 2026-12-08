// 块坐标 → 板坐标的变换：先绕块原点逆时针旋转 rot，再平移到 (x, y)。器件角度 = 模板角度 + rot。
import * as G from '../geom/index.js';

const r3 = (v) => Math.round(v * 1000) / 1000;

export function makeTransform({ x = 0, y = 0, rot = 0 }) {
  const pt = ([px, py]) => {
    const [rx, ry] = G.rotate(px, py, rot);
    return [r3(x + rx), r3(y + ry)];
  };
  const angle = (a) => G.normAngle((a || 0) + rot);
  const rect = ([x1, y1, x2, y2]) => {
    const ps = [[x1, y1], [x2, y1], [x2, y2], [x1, y2]].map(pt);
    const r = G.rectOfPoints(ps);
    return [r.x1, r.y1, r.x2, r.y2];
  };
  const dir = (d) => G.rotateDir(d, rot);
  return { pt, angle, rect, dir, x, y, rot };
}

/** 板边名 → 外法线方向；方向 → 板边名。 */
export const EDGE_OF_DIR = G.NORMAL_EDGE;
export const DIR_OF_EDGE = G.EDGE_NORMAL;
export const SIDE_DIR = { left: '-X', right: '+X', bottom: '-Y', top: '+Y' };
