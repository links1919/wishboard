// 板框几何：矩形板框 + 可选圆角半径（四个角同一个半径）。板框坐标 0..W × 0..H，单位 mil，Y 向上。
//
// 圆角半径写在 design.meta.layout.board.cornerRadius（mil）。没有声明或不合法按 0（直角）。
// 凸区域的“点到边界距离”是凹函数，所以线段、多边形、圆到板边的最小距离只需要看端点/顶点/圆心——不用做曲线求交。

/** 板框圆角半径（mil），限制在短边的一半以内；没有声明时为 0。 */
export function cornerRadiusOf(design) {
  const board = design && design.board ? design.board : {};
  const W = Number(board.width) || 0;
  const H = Number(board.height) || 0;
  const L = design && design.meta && design.meta.layout && design.meta.layout.board;
  const r = L && Number(L.cornerRadius) > 0 ? Number(L.cornerRadius) : 0;
  return Math.max(0, Math.min(r, Math.min(W, H) / 2));
}

/**
 * 板内一点到板框边界的距离（板外为负数）。圆角处是到圆弧的距离：r − |p − 圆心|。
 * 点在圆角区（离某个角的两条边都不到 r）时取圆弧距离，其余取到直边的距离。
 */
export function pointEdgeDist(x, y, W, H, r = 0) {
  const straight = Math.min(x, y, W - x, H - y);
  if (!(r > 0)) return straight;
  const cx = x < r ? r : x > W - r ? W - r : null;
  const cy = y < r ? r : y > H - r ? H - r : null;
  if (cx === null || cy === null) return straight;
  return r - Math.hypot(x - cx, y - cy);
}

/** 点是否在板内（含边界），圆角板框按圆弧判断。 */
export function pointInBoard(p, W, H, r = 0, tol = 0) {
  return pointEdgeDist(p[0], p[1], W, H, r) >= -tol;
}

/**
 * drc-lite 形状（seg / circle / poly）到板框的距离（铜边到板边，伸出板外为负数）。
 * 直边部分用外接矩形（和原来一样），圆角区内的端点/顶点再按圆弧精算。
 */
export function shapeEdgeDistance(s, W, H, r = 0) {
  let pts; let ext;
  if (s.type === 'poly') { pts = s.points; ext = 0; } else if (s.type === 'seg') { pts = [s.a, s.b]; ext = s.w / 2; } else if (s.type === 'oval') { pts = [s.a, s.b]; ext = s.r; } else { pts = [s.c]; ext = s.r; }
  let x1 = Infinity; let y1 = Infinity; let x2 = -Infinity; let y2 = -Infinity;
  for (const [x, y] of pts) { if (x < x1) x1 = x; if (y < y1) y1 = y; if (x > x2) x2 = x; if (y > y2) y2 = y; }
  let d = Math.min(x1 - ext, y1 - ext, W - x2 - ext, H - y2 - ext);
  if (r > 0) for (const [x, y] of pts) d = Math.min(d, pointEdgeDist(x, y, W, H, r) - ext);
  return d;
}

/** 矩形四个角到圆角板框的距离（只算落在圆角区内的角）；没有角落在圆角区时返回 Infinity。 */
export function rectCornerDistance(rc, W, H, r) {
  if (!(r > 0)) return Infinity;
  let d = Infinity;
  for (const [x, y] of [[rc.x1, rc.y1], [rc.x2, rc.y1], [rc.x1, rc.y2], [rc.x2, rc.y2]]) {
    if ((x < r || x > W - r) && (y < r || y > H - r)) d = Math.min(d, pointEdgeDist(x, y, W, H, r));
  }
  return d;
}

/** 圆角板框的轮廓采样点（逆时针，每个圆角 segs 段），给预览和多边形判断用。 */
export function boardOutlinePoints(W, H, r = 0, segs = 12) {
  if (!(r > 0)) return [[0, 0], [W, 0], [W, H], [0, H]];
  const pts = [];
  const corners = [[W - r, r, -90], [W - r, H - r, 0], [r, H - r, 90], [r, r, 180]];
  for (const [cx, cy, a0] of corners) {
    for (let i = 0; i <= segs; i += 1) {
      const a = ((a0 + (90 * i) / segs) * Math.PI) / 180;
      pts.push([Math.round((cx + r * Math.cos(a)) * 1000) / 1000, Math.round((cy + r * Math.sin(a)) * 1000) / 1000]);
    }
  }
  return pts;
}
