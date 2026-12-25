// 板框几何：矩形板框 + 可选圆角半径（四个角同一个半径）。板框坐标 0..W × 0..H，单位 mil，Y 向上。
// 导入的非矩形板框是多边形（圆弧已采样成短线，在 meta.wishboard.import.outlinePolygon）。各函数的“圆角半径”参数 r
// 这时传 BoardShape：调用方只管把 cornerRadiusOf(design) 的结果原样带过去，不必区分两种板框。
//
// 圆角半径写在 design.meta.layout.board.cornerRadius（mil）。没有声明或不合法按 0（直角）。
// 凸区域的“点到边界距离”是凹函数，所以线段、多边形、圆到板边的最小距离只需要看端点/顶点/圆心——不用做曲线求交。

const CELL = 50; // mil：多边形板框按格缓存附近的边，布线网格逐点查询时不必每次扫全部边
const segDist = (x, y, e) => {
  const t = Math.max(0, Math.min(1, ((x - e.ax) * e.dx + (y - e.ay) * e.dy) / e.len2));
  return Math.hypot(x - e.ax - t * e.dx, y - e.ay - t * e.dy);
};

/** 多边形板框。当数字用（写进 JSON、画圆角、比较大小）时等于 0，即没有圆角。 */
export class BoardShape {
  constructor(points) {
    this.points = points;
    this.edges = [];
    points.forEach(([ax, ay], i) => {
      const [bx, by] = points[(i + 1) % points.length], dx = bx - ax, dy = by - ay;
      if (dx || dy) this.edges.push({ ax, ay, bx, by, dx, dy, len2: dx * dx + dy * dy });
    });
    this.cells = new Map();
    const area = this.edges.reduce((sum, e) => sum + e.ax * e.by - e.bx * e.ay, 0);
    this.ccw = area > 0;
  }

  valueOf() { return 0; }

  toJSON() { return 0; }

  inside(x, y) {
    let odd = false;
    for (const { ax, ay, bx, by } of this.edges) if ((ay > y) !== (by > y) && x < ax + ((bx - ax) * (y - ay)) / (by - ay)) odd = !odd;
    return odd;
  }

  /** 格内任何一点的最近边，到格心的距离都不超过“格心最近距离 + 一条对角线”，只留这些边，结果仍是精确的。 */
  cell(x, y) {
    const ix = Math.floor(x / CELL), iy = Math.floor(y / CELL), key = ix * 1e6 + iy;
    let c = this.cells.get(key);
    if (!c) {
      const cx = (ix + 0.5) * CELL, cy = (iy + 0.5) * CELL, diag = CELL * Math.SQRT2;
      const ds = this.edges.map((e) => segDist(cx, cy, e)), min = Math.min(...ds);
      c = { edges: this.edges.filter((_, i) => ds[i] <= min + diag + 1e-6), inside: min > diag / 2 ? this.inside(cx, cy) : null };
      this.cells.set(key, c);
    }
    return c;
  }

  /** 点到板边的距离，板外为负。 */
  dist(x, y) {
    const c = this.cell(x, y);
    let d = Infinity;
    for (const e of c.edges) d = Math.min(d, segDist(x, y, e));
    return (c.inside ?? this.inside(x, y)) ? d : -d;
  }

  /** 线段到板边的距离：两端都在板内也可能跨过缺口，所以还要看板边的顶点；跨过时不大于 0。 */
  segment([x1, y1], [x2, y2]) {
    const s = { ax: x1, ay: y1, dx: x2 - x1, dy: y2 - y1 };
    let d = Math.min(this.dist(x1, y1), this.dist(x2, y2));
    s.len2 = s.dx * s.dx + s.dy * s.dy;
    if (!s.len2 || d <= 0) return d;
    for (const e of this.edges) {
      d = Math.min(d, segDist(e.ax, e.ay, s));
      const o = (ax, ay, dx, dy, x, y) => dx * (y - ay) - dy * (x - ax);
      if (o(x1, y1, s.dx, s.dy, e.ax, e.ay) * o(x1, y1, s.dx, s.dy, e.bx, e.by) < 0 &&
          o(e.ax, e.ay, e.dx, e.dy, x1, y1) * o(e.ax, e.ay, e.dx, e.dy, x2, y2) < 0) return 0;
    }
    return d;
  }

  polygon(points) {
    let d = Infinity;
    points.forEach((p, i) => { d = Math.min(d, this.segment(p, points[(i + 1) % points.length])); });
    return d;
  }

  /** 矩形朝四个方向到最近板边的距离，缺口的边也算；伸出那条边为负。对着的方向没有边时按外接矩形。 */
  sides(r, W, H) {
    const mx = (r.x1 + r.x2) / 2, my = (r.y1 + r.y2) / 2;
    const d = { left: r.x1, right: W - r.x2, bottom: r.y1, top: H - r.y2 }, turn = this.ccw ? 1 : -1;
    const hit = (key, v) => { d[key] = Math.min(d[key], v); };
    for (const { ax, ay, bx, by, dx, dy } of this.edges) {
      const [ylo, yhi, xlo, xhi] = [Math.min(ay, by), Math.max(ay, by), Math.min(ax, bx), Math.max(ax, bx)];
      const nx = dy * turn, ny = -dx * turn;
      if (Math.abs(nx) >= Math.abs(ny) && ylo < r.y2 && yhi > r.y1) {
        if (nx < 0 && xhi <= mx) hit('left', r.x1 - xhi);
        if (nx > 0 && xlo >= mx) hit('right', xlo - r.x2);
      }
      if (Math.abs(ny) >= Math.abs(nx) && xlo < r.x2 && xhi > r.x1) {
        if (ny < 0 && yhi <= my) hit('bottom', r.y1 - yhi);
        if (ny > 0 && ylo >= my) hit('top', ylo - r.y2);
      }
    }
    return d;
  }
}

const shapes = new WeakMap();
/** 板框圆角半径（mil），限制在短边的一半以内；没有声明时为 0。非矩形板框返回 BoardShape。 */
export function cornerRadiusOf(design) {
  const polygon = design?.meta?.wishboard?.import?.outlinePolygon;
  if (polygon?.length >= 3) {
    if (!shapes.has(polygon)) shapes.set(polygon, new BoardShape(polygon));
    return shapes.get(polygon);
  }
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
  if (!(r > 0)) return typeof r === 'object' ? r.dist(x, y) : straight; // BoardShape 当数字是 0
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
  if (typeof r === 'object') {
    if (s.type === 'poly') return r.polygon(s.points);
    return s.type === 'circle' ? r.dist(...s.c) - s.r : r.segment(s.a, s.b) - (s.type === 'seg' ? s.w / 2 : s.r);
  }
  let pts; let ext;
  if (s.type === 'poly') { pts = s.points; ext = 0; } else if (s.type === 'seg') { pts = [s.a, s.b]; ext = s.w / 2; } else if (s.type === 'oval') { pts = [s.a, s.b]; ext = s.r; } else { pts = [s.c]; ext = s.r; }
  let x1 = Infinity; let y1 = Infinity; let x2 = -Infinity; let y2 = -Infinity;
  for (const [x, y] of pts) { if (x < x1) x1 = x; if (y < y1) y1 = y; if (x > x2) x2 = x; if (y > y2) y2 = y; }
  let d = Math.min(x1 - ext, y1 - ext, W - x2 - ext, H - y2 - ext);
  if (r > 0) for (const [x, y] of pts) d = Math.min(d, pointEdgeDist(x, y, W, H, r) - ext);
  return d;
}

/** 矩形四个角到圆角板框的距离（只算落在圆角区内的角）；没有角落在圆角区时返回 Infinity。非矩形板框返回整个矩形到板边的距离。 */
export function rectCornerDistance(rc, W, H, r) {
  if (typeof r === 'object') return r.polygon([[rc.x1, rc.y1], [rc.x2, rc.y1], [rc.x2, rc.y2], [rc.x1, rc.y2]]);
  if (!(r > 0)) return Infinity;
  let d = Infinity;
  for (const [x, y] of [[rc.x1, rc.y1], [rc.x2, rc.y1], [rc.x1, rc.y2], [rc.x2, rc.y2]]) {
    if ((x < r || x > W - r) && (y < r || y > H - r)) d = Math.min(d, pointEdgeDist(x, y, W, H, r));
  }
  return d;
}

/** 圆角板框的轮廓采样点（逆时针，每个圆角 segs 段），给预览和多边形判断用。 */
export function boardOutlinePoints(W, H, r = 0, segs = 12) {
  if (typeof r === 'object') return r.points;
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
