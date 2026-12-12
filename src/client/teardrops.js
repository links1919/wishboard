// 泪滴（任务 04 第 3 节第 4 步）：按 design.json 的 meta.layout.teardrops 声明，在 T 形接头处生成泪滴的铜皮多边形。
//
// 4.1.126 的客户端 API 没有泪滴功能（任务 04 实测：遍历 eda 下全部 119 个类的方法，名字里没有 teardrop；
// 工程文件格式里只有 PRIMITIVE "TEARDROP" 的显示开关，没有可写的泪滴图元）。所以退而用“一小块同网络铜皮”：
// 在分支走线接入主干的地方画一个梯形 FILL，分支一侧宽度等于分支线宽，主干一侧沿主干方向展开到 2 倍分支线宽。
//
//        主干 ───────────■■■■■■■───────────       ■ 是泪滴铜皮：底边在主干中心线上（长 2×分支线宽），
//                          ■■■■■                     顶边在分支上、离接头 L = 2×分支线宽（宽 = 分支线宽）
//                           ■■■
//                            │ 分支
//
// 多边形在这里离线算好（可以单元测试），客户端脚本 src/client/scripts/teardrops.js 只负责照着画。
// 泪滴要在铺铜之前画，铺铜才会按它避让和连接；铺铜、泪滴都是第 8 步的产物，重新构建后一起重做。
//
// 尺寸会自动收小：顶边离接头的距离 L 不超过分支这一段长度的一半（任务 04 实测：分支很短时 L = 2×线宽会伸到
// 别的网络的焊盘旁边，客户端 DRC 报 Safe Spacing）；再用 drc-lite 的障碍物按铜间距复核，
// 不够就依次试更小的尺寸，都不行就不画，写进 problems。
import { buildObstacles, querySegment } from '../drc-lite/geometry.js';
import { PCB_RULE_DEFAULTS } from '../lint/context.js';

const EPS = 0.5;
const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1]];
const mul = (a, k) => [a[0] * k, a[1] * k];
const len = (a) => Math.hypot(a[0], a[1]);
const unit = (a) => { const l = len(a); return l > 0 ? [a[0] / l, a[1] / l] : [0, 0]; };
const dist = (a, b) => len(sub(a, b));
const r2 = (v) => Math.round(v * 100) / 100;

/** 点 p 在线段 ab 内部（不含端点）？ */
function interior(p, a, b) {
  const ab = sub(b, a); const L = len(ab);
  if (L < EPS) return false;
  const t = ((p[0] - a[0]) * ab[0] + (p[1] - a[1]) * ab[1]) / (L * L);
  if (t * L < EPS || (1 - t) * L < EPS) return false;
  const q = add(a, mul(ab, t));
  return dist(p, q) < EPS;
}

/** 同网络同层的全部线段：{ a, b, width }。 */
function segmentsOf(design, net, layer) {
  const out = [];
  for (const t of (design.pcb && design.pcb.tracks) || []) {
    if (t.net !== net || Number(t.layer) !== Number(layer)) continue;
    for (let i = 0; i + 1 < t.points.length; i += 1) out.push({ a: t.points[i].map(Number), b: t.points[i + 1].map(Number), width: Number(t.width) || 10 });
  }
  return out;
}

/**
 * 一个 T 形接头 → 若干个泪滴多边形（通常 1 个分支 1 个）。
 * @returns {{ polygons: Array<{ points: number[][], branchWidth, trunkWidth, dir }>, problem: string|null }}
 */
export function teardropAt(design, td, { fits = () => true } = {}) {
  const at = td.at.map(Number);
  const segs = segmentsOf(design, td.net, td.layer);
  const through = segs.filter((s) => interior(at, s.a, s.b));
  const ending = segs.filter((s) => dist(s.a, at) < EPS || dist(s.b, at) < EPS)
    .map((s) => ({ ...s, dir: unit(sub(dist(s.a, at) < EPS ? s.b : s.a, at)) }));
  let trunk = null;
  let branches = [];
  if (through.length) {
    trunk = { dir: unit(sub(through[0].b, through[0].a)), width: through[0].width };
    branches = ending;
  } else {
    // 主干在接头处断成两段：找方向相反的一对
    for (let i = 0; i < ending.length && !trunk; i += 1) {
      for (let j = i + 1; j < ending.length; j += 1) {
        const d = ending[i].dir[0] * ending[j].dir[0] + ending[i].dir[1] * ending[j].dir[1];
        if (d < -0.999) { trunk = { dir: ending[i].dir, width: Math.max(ending[i].width, ending[j].width) }; branches = ending.filter((_, k) => k !== i && k !== j); break; }
      }
    }
  }
  if (!trunk || !branches.length) {
    // 例如三段在拐点相接的 Y 形接头：没有直通的主干，梯形泪滴不适用（不是空间问题）
    return { polygons: [], problem: `(${at.join(', ')}) 处没有直通的主干（${through.length} 段穿过、${ending.length} 段在此结束，没有方向相反的两段），梯形泪滴不适用` };
  }
  const t = trunk.dir;
  const polygons = [];
  const problems = [];
  for (const b of branches) {
    const d = b.dir;
    const n = [-d[1], d[0]];
    const wb = b.width;
    const segLen = dist(b.a, b.b);
    let done = null;
    // 依次试：(L 倍数, 底边半宽倍数)
    for (const [kl, kb] of [[2, 1], [1.5, 1], [1.5, 0.75], [1, 0.75], [1, 0.5]]) {
      const L = Math.min(kl * wb, segLen / 2);
      if (L < wb / 2) break;
      const p1 = add(add(at, mul(d, L)), mul(n, wb / 2));
      const p2 = add(add(at, mul(d, L)), mul(n, -wb / 2));
      const b1 = add(at, mul(t, kb * wb));
      const b2 = add(at, mul(t, -kb * wb));
      const [q1, q2] = dist(b1, p2) < dist(b2, p2) ? [b1, b2] : [b2, b1];
      const pts = [p1, p2, q1, q2].map((p) => p.map(r2));
      if (fits(pts, td)) { done = { points: pts, branchWidth: wb, trunkWidth: trunk.width, dir: d.map(r2), length: r2(L), base: r2(2 * kb * wb) }; break; }
    }
    if (done) polygons.push(done);
    else problems.push(`(${at.join(', ')}) 方向 (${d.map(r2).join(', ')}) 的分支：周围空间不够，按铜间距复核后没有画泪滴`);
  }
  return { polygons, problem: problems.length ? problems.join('；') : null };
}

/** 泪滴多边形与别的网络铜的间距复核（drc-lite 的近似几何：四条边当作 0 宽线段查障碍）。 */
export function clearanceChecker(design, geometry) {
  if (!geometry) return () => true;
  const { obstacles } = buildObstacles(design, geometry);
  const rules = { ...PCB_RULE_DEFAULTS, ...((design.pcb && design.pcb.rules) || {}) };
  const clearance = Number(rules.clearance) || 6;
  return (pts, td) => {
    for (let i = 0; i < pts.length; i += 1) {
      const a = pts[i]; const b = pts[(i + 1) % pts.length];
      if (querySegment(obstacles, { a, b, width: 0, layer: Number(td.layer), net: td.net }, clearance).length) return false;
    }
    return true;
  };
}

/**
 * 全部声明 → 要画的铜皮。
 * @returns {{ fills: Array<{ net, layer, at, points }>, problems: string[] }}
 */
export function teardropFills(design, geometry = null) {
  const list = (design.meta && design.meta.layout && design.meta.layout.teardrops) || [];
  const fills = [];
  const problems = [];
  const fits = clearanceChecker(design, geometry);
  for (const td of list) {
    const r = teardropAt(design, td, { fits });
    if (r.problem) problems.push(`${td.net} 第 ${td.layer} 层：${r.problem}`);
    for (const p of r.polygons) fills.push({ net: td.net, layer: Number(td.layer), at: td.at, points: p.points, branchWidth: p.branchWidth, trunkWidth: p.trunkWidth, length: p.length, base: p.base });
  }
  return { fills, problems, declared: list.length };
}
