// 布线美观规则：WL-RTE-016（走线不做多余的弯，作者经验 E12）与 WL-RTE-017（焊盘到焊盘、T 形接头泪滴，作者经验 E13）。
// 导出 inspectRouteBends 和 inspectTeeJunctions 供布线器（泪滴声明）、基准测试和回归测试共用，保证口径完全一致。
import * as G from '../geom/index.js';
import { buildObstacles, querySegment } from '../drc-lite/geometry.js';
import { pass, fail, na, listText, f1, pt } from './common.js';

const TOL = 0.5; // mil：端点重合、落在线段中段的容差（与 netgraph.js / rte010 一致）
const r1 = (v) => Math.round(v * 10) / 10;
const r3 = (v) => Math.round(v * 1000) / 1000;
const roundPt = (p) => [r3(p[0]), r3(p[1])];
const samePt = (a, b) => Math.abs(a[0] - b[0]) < 1e-6 && Math.abs(a[1] - b[1]) < 1e-6;
const DX = [1, 1, 0, -1, -1, -1, 0, 1];
const DY = [0, 1, 1, 1, 0, -1, -1, -1];
const byName = (a, b) => a.localeCompare(b, 'en', { numeric: true });

function dirOf(dx, dy) {
  const ax = Math.abs(dx); const ay = Math.abs(dy);
  if (ax < 1e-9 && ay < 1e-9) return -1;
  const sx = ax < 1e-6 ? 0 : Math.sign(dx); const sy = ay < 1e-6 ? 0 : Math.sign(dy);
  if (sx && sy && Math.abs(ax - ay) > 1e-6) return -1;
  for (let d = 0; d < 8; d += 1) if (DX[d] === sx && DY[d] === sy) return d;
  return -1;
}

const segDir = (a, b) => dirOf(b[0] - a[0], b[1] - a[1]);
const isH = (a, b) => G.segmentAxisAngle(a, b) < 0.5;
const isV = (a, b) => G.segmentAxisAngle(a, b) > 89.5;
const is45 = (a, b) => Math.abs(G.segmentAxisAngle(a, b) - 45) <= 0.5;

function mergeCollinearPts(points) {
  const pts = [];
  for (const p of points) if (!pts.length || !samePt(pts[pts.length - 1], p)) pts.push(p);
  if (pts.length < 3) return pts;
  const out = [pts[0]];
  for (let i = 1; i < pts.length - 1; i += 1) {
    const ang = G.cornerAngle(out[out.length - 1], pts[i], pts[i + 1]);
    if (ang !== null && ang > 179.5) continue;
    out.push(pts[i]);
  }
  out.push(pts[pts.length - 1]);
  return out;
}

function selfIntersects(pts) {
  for (let i = 1; i < pts.length; i += 1) {
    for (let j = i + 2; j < pts.length; j += 1) {
      if (G.segmentsIntersect(pts[i - 1], pts[i], pts[j - 1], pts[j])) return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------- 同网同层走线切分图

/**
 * 在端点重合（≤ TOL）、端点落入另一段中段（≤ TOL）和同网络过孔位置切分同网同层走线段，
 * 并把容差内的端点聚成同一顶点。返回 { vertices, edges }。
 */
function buildLayerGraph(segs, vias) {
  const rawPts = [];
  const subs = [];
  for (const s of segs) {
    const cuts = [s.a, s.b];
    for (const o of segs) {
      if (o === s) continue;
      for (const q of [o.a, o.b]) if (G.pointOnSegmentInterior(q, s.a, s.b, TOL)) cuts.push(q);
    }
    for (const v of vias) if (G.pointOnSegmentInterior(v.at, s.a, s.b, TOL)) cuts.push(v.at);
    const len = G.dist(s.a, s.b);
    if (len < 1e-6) continue;
    const tOf = (q) => ((q[0] - s.a[0]) * (s.b[0] - s.a[0]) + (q[1] - s.a[1]) * (s.b[1] - s.a[1])) / (len * len);
    const sorted = cuts.map((q) => [tOf(q), q]).sort((x, y) => x[0] - y[0]);
    for (let i = 1; i < sorted.length; i += 1) {
      const a = sorted[i - 1][1]; const b = sorted[i][1];
      if (G.dist(a, b) <= 1e-6) continue;
      const ai = rawPts.length; rawPts.push(a);
      const bi = rawPts.length; rawPts.push(b);
      subs.push({ ai, bi, a, b, width: s.width, ti: s.ti, si: s.si, seg: s });
    }
  }

  // 把距离 ≤ TOL 的端点聚成顶点（并查集，取第一个端点作为精确坐标）
  const parent = rawPts.map((_, i) => i);
  const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  for (let i = 0; i < rawPts.length; i += 1) {
    for (let j = i + 1; j < rawPts.length; j += 1) {
      if (G.dist(rawPts[i], rawPts[j]) <= TOL) {
        const ra = find(i); const rb = find(j);
        if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb);
      }
    }
  }
  const vMap = new Map();
  const vertices = [];
  const vidOf = (idx) => {
    const r = find(idx);
    if (!vMap.has(r)) {
      const id = vertices.length;
      vMap.set(r, id);
      vertices.push({ id, p: rawPts[r], arms: [] });
    }
    return vMap.get(r);
  };

  // 去重完全重合的平行边（保留最大线宽与全部来源线段索引）
  const edgeMap = new Map();
  const edges = [];
  for (const sub of subs) {
    const u = vidOf(sub.ai);
    const v = vidOf(sub.bi);
    if (u === v) continue;
    const lo = Math.min(u, v); const hi = Math.max(u, v);
    const k = `${lo}:${hi}`;
    if (edgeMap.has(k)) {
      const e = edgeMap.get(k);
      e.width = Math.max(e.width, sub.width);
      e.segKeys.add(`${sub.ti}:${sub.si}`);
      continue;
    }
    const e = { id: edges.length, u, v, width: sub.width, segKeys: new Set([`${sub.ti}:${sub.si}`]) };
    edgeMap.set(k, e);
    edges.push(e);
    const pu = vertices[u].p; const pv = vertices[v].p;
    const d = G.dist(pu, pv);
    if (d > 1e-9) {
      vertices[u].arms.push({ edge: e, to: v, dir: [(pv[0] - pu[0]) / d, (pv[1] - pu[1]) / d], width: e.width });
      vertices[v].arms.push({ edge: e, to: u, dir: [(pu[0] - pv[0]) / d, (pu[1] - pv[1]) / d], width: e.width });
    }
  }
  // 回写去重后的最大线宽到 arms
  for (const vert of vertices) for (const a of vert.arms) a.width = a.edge.width;
  return { vertices, edges };
}

// ---------------------------------------------------------------- WL-RTE-017：T 形接头与泪滴

/**
 * 找出设计中所有的 T 形接头（走线端点落在同网络另一段走线中段，或走线在非焊盘/非过孔处形成 ≥ 3 路分叉），
 * 并对照 meta.layout.teardrops 判断是否已声明泪滴。供 WL-RTE-017、布线器和基准脚本共用。
 */
export function inspectTeeJunctions(ctx, opts = {}) {
  const rb = ctx.layout && ctx.layout.routeBeauty;
  const teardropTol = opts.teardropTol !== undefined ? opts.teardropTol : (rb ? rb.teardropTol.v : 2);
  const teardrops = (ctx.layout && ctx.layout.teardrops) || [];

  const groups = new Map();
  for (const s of ctx.segments) {
    if (!s.net) continue;
    const k = `${s.net}|${s.layer}`;
    if (!groups.has(k)) groups.set(k, { net: s.net, layer: s.layer, segs: [] });
    groups.get(k).segs.push(s);
  }

  const tees = [];
  let exemptPad = 0;
  let exemptVia = 0;

  for (const { net, layer, segs } of groups.values()) {
    const netVias = ctx.vias.filter((v) => v.net === net);
    const netPads = ctx.pads.filter((p) => p.net === net && p.layers.includes(layer));
    const { vertices } = buildLayerGraph(segs, netVias);

    for (const vert of vertices) {
      // 合并同方向重叠臂（dot > 0.999 视为同一方向，不算分叉）
      const dirs = [];
      for (const arm of vert.arms) {
        const hit = dirs.find((d) => d.dir[0] * arm.dir[0] + d.dir[1] * arm.dir[1] > 0.999);
        if (hit) hit.width = Math.max(hit.width, arm.width);
        else dirs.push({ dir: arm.dir, width: arm.width });
      }
      if (dirs.length < 3) continue;

      if (netPads.some((pd) => G.pointInRect(vert.p, pd.rect, 0.01))) { exemptPad += 1; continue; }
      if (netVias.some((v) => G.dist(vert.p, v.at) <= (v.diameter || 24) / 2 + 0.01)) { exemptVia += 1; continue; }

      // 识别主干（成 180° 共线的两臂）与支线
      let bestTrunk = null;
      for (let i = 0; i < dirs.length; i += 1) {
        for (let j = i + 1; j < dirs.length; j += 1) {
          const dot = dirs[i].dir[0] * dirs[j].dir[0] + dirs[i].dir[1] * dirs[j].dir[1];
          if (dot < -0.999) {
            const w = Math.max(dirs[i].width, dirs[j].width);
            if (!bestTrunk || w > bestTrunk.w) bestTrunk = { i, j, w };
          }
        }
      }
      let trunkWidth;
      let branchWidth;
      if (bestTrunk) {
        trunkWidth = bestTrunk.w;
        const branches = dirs.filter((_, idx) => idx !== bestTrunk.i && idx !== bestTrunk.j);
        branchWidth = Math.min(...branches.map((b) => b.width));
      } else {
        trunkWidth = Math.max(...dirs.map((d) => d.width));
        branchWidth = Math.min(...dirs.map((d) => d.width));
      }

      const matched = teardrops.find((td) => td.net === net && td.layer === layer
        && G.dist(td.at, vert.p) <= teardropTol + 1e-6) || null;
      tees.push({
        at: [r1(vert.p[0]), r1(vert.p[1])],
        rawAt: vert.p,
        net,
        layer,
        trunkWidth: r1(trunkWidth),
        branchWidth: r1(branchWidth),
        degree: dirs.length,
        teardrop: matched
      });
    }
  }

  tees.sort((a, b) => byName(a.net, b.net) || a.layer - b.layer || a.at[0] - b.at[0] || a.at[1] - b.at[1]);
  const covered = tees.filter((t) => t.teardrop);
  const uncovered = tees.filter((t) => !t.teardrop);
  return { tees, covered, uncovered, exemptPad, exemptVia, teardropTol };
}

/** WL-RTE-017 焊盘到焊盘，少用 T 形接头；T 形接头要有泪滴（作者经验 E13） */
export function rte017(ctx) {
  if (!ctx.segments.length) return na(['pcb.tracks 为空']);
  const tolOpt = ctx.layout.routeBeauty.teardropTol;
  const tolHow = tolOpt.declared ? tolOpt.key : 'WishBoard 默认值，待校准';
  const info = inspectTeeJunctions(ctx, { teardropTol: tolOpt.v });
  const fmt = (t) => `${t.net}@${pt(t.at)} 层 ${t.layer}（主干 ${f1(t.trunkWidth)} mil / 支线 ${f1(t.branchWidth)} mil）`;
  const ev = [
    `检查 ${ctx.segments.length} 段走线：发现走线中段 T 形接头 ${info.tees.length} 处（其中 ${info.covered.length} 处已在 meta.layout.teardrops 中声明泪滴，${info.uncovered.length} 处未声明）；匹配容差 teardropTol = ${tolOpt.v} mil（${tolHow}）`,
    `豁免：焊盘内分叉 ${info.exemptPad} 处、过孔处分叉 ${info.exemptVia} 处；泪滴由任务 04 在客户端生成，design.json 中只保存声明`
  ];
  if (info.uncovered.length) {
    ev.push(`未声明泪滴的 T 形接头 ${info.uncovered.length} 处：${listText(info.uncovered.map(fmt), 10)}`);
    if (info.covered.length) ev.push(`已声明泪滴的 T 形接头 ${info.covered.length} 处：${listText(info.covered.map(fmt), 6)}`);
    return fail(ev, '尽量改为焊盘到焊盘串珠连接，减少走线中段分叉；实在避免不了的 T 形接头，在 meta.layout.teardrops 中补充泪滴声明（at、net、layer、trunkWidth、branchWidth）');
  }
  if (!info.tees.length) {
    return pass(ev.concat('没有走线中段的 T 形接头（全部为焊盘或过孔处连接）'));
  }
  return pass(ev.concat(`全部 ${info.tees.length} 处 T 形接头均已声明泪滴：${listText(info.covered.map(fmt), 10)}`));
}

// ---------------------------------------------------------------- WL-RTE-016：逻辑弯数与走线美观

/**
 * 统计一条已合并共线点的折线上的逻辑弯：
 *   - 水平与竖直垂直相交时中间那段同向 45° 倒角（横→45°→竖 或 竖→45°→横），两个 45° 顶点合算为 1 个逻辑弯（位于倒角中点）；
 *   - 其余每个非共线顶点各自算 1 个逻辑弯（例如 90° L 弯 = 1、45° 折角 = 1、横→45°→横 台阶 = 2、倒角 Z = 2）。
 * 返回 [{ s, at, viStart, viEnd, chamfer }]，s 为沿折线的弧长坐标（mil）。
 */
export function logicalBends(pts0) {
  const pts = mergeCollinearPts(pts0);
  const m = pts.length - 1;
  if (m < 2) return [];
  const lens = [];
  const units = [];
  const cum = [0];
  for (let i = 0; i < m; i += 1) {
    const l = G.dist(pts[i], pts[i + 1]);
    lens.push(l);
    units.push(l > 1e-9 ? [(pts[i + 1][0] - pts[i][0]) / l, (pts[i + 1][1] - pts[i][1]) / l] : [0, 0]);
    cum.push(cum[i] + l);
  }
  const bends = [];
  let v = 1;
  while (v < m) {
    if (v + 1 < m && is45(pts[v], pts[v + 1])) {
      const prevH = isH(pts[v - 1], pts[v]);
      const prevV = isV(pts[v - 1], pts[v]);
      const nextH = isH(pts[v + 1], pts[v + 2]);
      const nextV = isV(pts[v + 1], pts[v + 2]);
      if ((prevH && nextV) || (prevV && nextH)) {
        const c1 = units[v - 1][0] * units[v][1] - units[v - 1][1] * units[v][0];
        const c2 = units[v][0] * units[v + 1][1] - units[v][1] * units[v + 1][0];
        if (c1 * c2 > 1e-6) {
          bends.push({
            s: (cum[v] + cum[v + 1]) / 2,
            at: [(pts[v][0] + pts[v + 1][0]) / 2, (pts[v][1] + pts[v + 1][1]) / 2],
            viStart: v,
            viEnd: v + 1,
            chamfer: true
          });
          v += 2;
          continue;
        }
      }
    }
    bends.push({ s: cum[v], at: pts[v], viStart: v, viEnd: v, chamfer: false });
    v += 1;
  }
  return bends;
}

/** 从同网同层切分图中抽出连续走线链（在焊盘、过孔、端点、T 形分叉处断开；跨功能块锚点不断开）。 */
function extractChains(ctx) {
  const groups = new Map();
  for (const s of ctx.segments) {
    if (!s.net) continue;
    const k = `${s.net}|${s.layer}`;
    if (!groups.has(k)) groups.set(k, { net: s.net, layer: s.layer, segs: [] });
    groups.get(k).segs.push(s);
  }
  const chains = [];

  for (const { net, layer, segs } of groups.values()) {
    const netVias = ctx.vias.filter((v) => v.net === net);
    const netPads = ctx.pads.filter((p) => p.net === net && p.layers.includes(layer));
    const { vertices, edges } = buildLayerGraph(segs, netVias);

    const inPad = (p) => netPads.some((pd) => G.pointInRect(p, pd.rect, 0.01));
    const onVia = (p) => netVias.some((v) => G.dist(p, v.at) <= TOL);
    // 度为 2 的顶点若仅在起/终点焊盘内蹭边（相邻某段整段落在同一焊盘铜内），不断开，保留完整连续走线链
    const isPadGraze = (vert) => {
      if (vert.arms.length !== 2) return false;
      const p0 = vertices[vert.arms[0].to].p;
      const p1 = vertices[vert.arms[1].to].p;
      return netPads.some((pd) => G.pointInRect(vert.p, pd.rect, 0.01)
        && (G.pointInRect(p0, pd.rect, 0.01) || G.pointInRect(p1, pd.rect, 0.01)));
    };
    const isBreak = (vert) => vert.arms.length !== 2 || onVia(vert.p) || (inPad(vert.p) && !isPadGraze(vert));

    const visited = new Uint8Array(edges.length);

    const recordChain = (vertIds, edgeList) => {
      if (vertIds.length < 2) return;
      // 整条单段全落在同一个同网络焊盘铜内的跳过
      if (vertIds.length === 2) {
        const a = vertices[vertIds[0]].p; const b = vertices[vertIds[1]].p;
        if (netPads.some((pd) => G.pointInRect(a, pd.rect, 0.01) && G.pointInRect(b, pd.rect, 0.01))) return;
      }
      // 合并共线中间点，同时记录每合并段对应的宽度与来源线段键集合
      const pts = [vertices[vertIds[0]].p];
      const widths = [edgeList[0].width];
      const segKeySets = [new Set(edgeList[0].segKeys)];
      for (let i = 1; i < edgeList.length; i += 1) {
        const prevA = pts[pts.length - 1];
        const mid = vertices[vertIds[i]].p;
        const nextB = vertices[vertIds[i + 1]].p;
        const ang = G.cornerAngle(prevA, mid, nextB);
        if (ang !== null && ang > 179.5) {
          widths[widths.length - 1] = Math.max(widths[widths.length - 1], edgeList[i].width);
          for (const sk of edgeList[i].segKeys) segKeySets[segKeySets.length - 1].add(sk);
        } else {
          pts.push(mid);
          widths.push(edgeList[i].width);
          segKeySets.push(new Set(edgeList[i].segKeys));
        }
      }
      pts.push(vertices[vertIds[vertIds.length - 1]].p);
      const startV = vertices[vertIds[0]];
      const endV = vertices[vertIds[vertIds.length - 1]];
      const firstEdgeId = edgeList[0].id;
      const lastEdgeId = edgeList[edgeList.length - 1].id;
      const startOtherArms = inPad(startV.p) ? [] : startV.arms.filter((a) => a.edge.id !== firstEdgeId).map((a) => a.dir);
      const endOtherArms = inPad(endV.p) ? [] : endV.arms.filter((a) => a.edge.id !== lastEdgeId).map((a) => a.dir);
      chains.push({
        net,
        layer,
        points: pts,
        widths,
        segKeySets,
        startOtherArms,
        endOtherArms
      });
    };

    // 1. 从断点出发走完整链
    for (const vert of vertices) {
      if (!isBreak(vert)) continue;
      for (const arm of vert.arms) {
        if (visited[arm.edge.id]) continue;
        visited[arm.edge.id] = 1;
        const vIds = [vert.id, arm.to];
        const eList = [arm.edge];
        let cur = vertices[arm.to];
        while (!isBreak(cur)) {
          const nextArm = cur.arms.find((a) => !visited[a.edge.id]);
          if (!nextArm) break;
          visited[nextArm.edge.id] = 1;
          eList.push(nextArm.edge);
          vIds.push(nextArm.to);
          cur = vertices[nextArm.to];
        }
        recordChain(vIds, eList);
      }
    }
    // 2. 闭合环兜底
    for (const e of edges) {
      if (visited[e.id]) continue;
      visited[e.id] = 1;
      const vIds = [e.u, e.v];
      const eList = [e];
      let cur = vertices[e.v];
      while (cur.id !== e.u) {
        const nextArm = cur.arms.find((a) => !visited[a.edge.id]);
        if (!nextArm) break;
        visited[nextArm.edge.id] = 1;
        eList.push(nextArm.edge);
        vIds.push(nextArm.to);
        cur = vertices[nextArm.to];
      }
      recordChain(vIds, eList);
    }
  }
  chains.sort((a, b) => byName(a.net, b.net) || a.layer - b.layer
    || a.points[0][0] - b.points[0][0] || a.points[0][1] - b.points[0][1]);
  return chains;
}

/**
 * 检测一条链上的 ① 小台阶（两段同向平行正交线错开 < stepMax，中间由短斜线、短直线或短倒角 Z 相接）。
 * 当提供了真实几何环境 obsEnv 时，同步核对“直线或单次 45° 转过去是否本来就合法”（避让障碍的不可避免错位不误报）。
 */
function findSmallStepsOnChain(ctx, chain, stepMax, obsEnv = null) {
  const pts = chain.points;
  const m = pts.length - 1;
  if (m < 3) return [];
  const out = [];
  const used = new Set();

  const sameOrthoDir = (a1, b1, a2, b2) => {
    if (isH(a1, b1) && isH(a2, b2)) {
      if ((b1[0] - a1[0]) * (b2[0] - a2[0]) <= 0) return null;
      return { axis: 'H', offset: Math.abs(a2[1] - a1[1]) };
    }
    if (isV(a1, b1) && isV(a2, b2)) {
      if ((b1[1] - a1[1]) * (b2[1] - a2[1]) <= 0) return null;
      return { axis: 'V', offset: Math.abs(a2[0] - a1[0]) };
    }
    return null;
  };

  // 判断一个小台阶窗口 [i0..j0] 能否合法地用直线或单次 45° 转过去替代
  const hasLegalStraightOrSingle45 = (i0, j0, axis) => {
    if (!obsEnv) return true;
    const net = chain.net;
    const layer = chain.layer;
    const winW = Math.max(...chain.widths.slice(i0, j0));
    const netPads = ctx.pads.filter((p) => p.net === net && p.layers.includes(layer));
    const netVias = ctx.vias.filter((v) => v.net === net);
    const inPad = (p) => netPads.some((pd) => G.pointInRect(p, pd.rect, 0.01));
    const inPadInset = (p) => netPads.some((pd) => {
      const ins = Math.max(0.5, winW / 2);
      return p[0] >= pd.rect.x1 + ins - 1e-6 && p[0] <= pd.rect.x2 - ins + 1e-6
        && p[1] >= pd.rect.y1 + ins - 1e-6 && p[1] <= pd.rect.y2 - ins + 1e-6;
    });
    const onVia = (p) => netVias.some((v) => G.dist(p, v.at) <= (v.diameter || 24) / 2 + 0.01);
    const allSameLayerSegs = ctx.segments.filter((s) => s.net === net && s.layer === layer);

    const tryWindow = (lo, hi, extraSubs = []) => {
      const winPts = pts.slice(lo, hi + 1);
      const wMax = Math.max(...chain.widths.slice(lo, hi));
      const winSegKeys = new Set();
      for (let k = lo; k < hi; k += 1) for (const sk of chain.segKeySets[k]) winSegKeys.add(sk);
      const otherSameSegs = allSameLayerSegs.filter((s) => !winSegKeys.has(`${s.ti}:${s.si}`));
      const origEdgeBad = obsEnv.guard.edgeViol(winPts, wMax);
      const origConnBad = obsEnv.guard.connViol(winPts, wMax, net);
      const subs = [...extraSubs, ...simpleShapeCandidates(pts[lo], pts[hi], obsEnv.diagMax, 1, 5)];
      for (const rawSub of subs) {
        const sub = mergeCollinearPts(rawSub);
        if (sub.length < 2) continue;
        // 必须是直线或单弯（≤ 1 个逻辑弯）
        if (logicalBends(sub).length > 1) continue;
        const cand = mergeCollinearPts([...pts.slice(0, lo), ...sub, ...pts.slice(hi + 1)]);
        if (selfIntersects(cand)) continue;
        let badCorner = false;
        for (let k = 1; k < cand.length - 1; k += 1) {
          const ang = G.cornerAngle(cand[k - 1], cand[k], cand[k + 1]);
          if ((ang === null || ang <= 91) && !inPad(cand[k])) { badCorner = true; break; }
        }
        if (badCorner) continue;
        if (!origEdgeBad && obsEnv.guard.edgeViol(sub, wMax)) continue;
        if (!origConnBad && obsEnv.guard.connViol(sub, wMax, net)) continue;
        let sameBad = false;
        for (let k = 1; k < sub.length && !sameBad; k += 1) {
          const p = sub[k - 1]; const q = sub[k];
          for (const os of otherSameSegs) {
            if (G.segmentsCrossProper(p, q, os.a, os.b)) { sameBad = true; break; }
            for (const ep of [os.a, os.b]) {
              if (G.pointOnSegmentInterior(ep, p, q, TOL) && !inPad(ep) && !onVia(ep)) { sameBad = true; break; }
            }
            if (sameBad) break;
            if (k < sub.length - 1 && G.pointSegDist(q, os.a, os.b) <= TOL && !inPad(q) && !onVia(q)) { sameBad = true; break; }
          }
        }
        if (sameBad) continue;
        let drcBad = false;
        for (let k = 1; k < sub.length; k += 1) {
          if (querySegment(obsEnv.obstacles, { layer, net, a: sub[k - 1], b: sub[k], width: wMax }, obsEnv.clearance, { board: obsEnv.board, edgeClearance: obsEnv.edgeClearance, isGround: ctx.isGround }).length) {
            drcBad = true; break;
          }
        }
        if (!drcBad) return true;
      }
      return false;
    };

    // 1. 若台阶一端在焊盘内，尝试把该端平移到对齐另一段的焊盘内缩点上拉成纯直线
    const padStraight = [];
    const A = pts[i0]; const B = pts[j0];
    if (axis === 'H') {
      const bAtA = roundPt([B[0], A[1]]);
      const aAtB = roundPt([A[0], B[1]]);
      if (j0 === m && inPad(B) && inPadInset(bAtA)) padStraight.push([A, bAtA]);
      if (i0 === 0 && inPad(A) && inPadInset(aAtB)) padStraight.push([aAtB, B]);
    } else {
      const bAtA = roundPt([A[0], B[1]]);
      const aAtB = roundPt([B[0], A[1]]);
      if (j0 === m && inPad(B) && inPadInset(bAtA)) padStraight.push([A, bAtA]);
      if (i0 === 0 && inPad(A) && inPadInset(aAtB)) padStraight.push([aAtB, B]);
    }
    if (tryWindow(i0, j0, padStraight)) return true;
    // 2. 尝试把紧邻的 45° 斜段一起拉成单次 45°（如前后段原本就带倒角进入台阶）
    if (i0 > 0 && is45(pts[i0 - 1], pts[i0]) && tryWindow(i0 - 1, j0)) return true;
    if (j0 < m && is45(pts[j0], pts[j0 + 1]) && tryWindow(i0, j0 + 1)) return true;
    if (i0 > 0 && j0 < m && is45(pts[i0 - 1], pts[i0]) && is45(pts[j0], pts[j0 + 1]) && tryWindow(i0 - 1, j0 + 1)) return true;
    return false;
  };

  for (let i = 0; i + 2 < m; i += 1) {
    if (used.has(i)) continue;
    // 形式 1a：3 段（H→短斜/短竖→H 或 V→短斜/短横→V）
    const d3 = sameOrthoDir(pts[i], pts[i + 1], pts[i + 2], pts[i + 3]);
    if (d3 && d3.offset > 1e-6 && d3.offset < stepMax - 1e-6) {
      const bridgeLen = G.dist(pts[i + 1], pts[i + 2]);
      if (bridgeLen <= stepMax * Math.SQRT2 + 1e-6) {
        if (hasLegalStraightOrSingle45(i, i + 3, d3.axis)) {
          out.push({
            net: chain.net,
            layer: chain.layer,
            offset: r1(d3.offset),
            bridgeLen: r1(bridgeLen),
            points: pts.slice(i, i + 4)
          });
          used.add(i); used.add(i + 1);
          continue;
        }
      }
    }
    // 形式 1b：5 段倒角 Z 小台阶（H→45°→V→45°→H 总错开 < stepMax）
    if (i + 4 < m) {
      const d5 = sameOrthoDir(pts[i], pts[i + 1], pts[i + 4], pts[i + 5]);
      if (d5 && d5.offset > 1e-6 && d5.offset < stepMax - 1e-6
        && is45(pts[i + 1], pts[i + 2]) && is45(pts[i + 3], pts[i + 4])
        && ((d5.axis === 'H' && isV(pts[i + 2], pts[i + 3])) || (d5.axis === 'V' && isH(pts[i + 2], pts[i + 3])))) {
        if (hasLegalStraightOrSingle45(i, i + 5, d5.axis)) {
          out.push({
            net: chain.net,
            layer: chain.layer,
            offset: r1(d5.offset),
            bridgeLen: r1(G.polylineLength(pts.slice(i + 1, i + 5))),
            points: pts.slice(i, i + 6)
          });
          for (let k = i; k <= i + 3; k += 1) used.add(k);
        }
      }
    }
  }
  return out;
}

/** 检测一条链上的 ② 锯齿（zigzagWindow 弧长范围内出现 ≥ zigzagTurns 个逻辑弯）。 */
function findZigzagsOnChain(chain, bends, zigzagWindow, zigzagTurns) {
  if (bends.length < zigzagTurns) return [];
  const out = [];
  let i = 0;
  while (i + zigzagTurns - 1 < bends.length) {
    let j = i;
    while (j + 1 < bends.length && bends[j + 1].s - bends[i].s <= zigzagWindow + 1e-6) j += 1;
    const count = j - i + 1;
    if (count >= zigzagTurns) {
      const span = bends[j].s - bends[i].s;
      out.push({
        net: chain.net,
        layer: chain.layer,
        turns: count,
        span: r1(span),
        from: bends[i].at,
        to: bends[j].at,
        points: chain.points.slice(Math.max(0, bends[i].viStart - 1), Math.min(chain.points.length, bends[j].viEnd + 2))
      });
      i = j + 1; // 跳过同一段锯齿，不重复计数
    } else {
      i += 1;
    }
  }
  return out;
}

/** 生成 A→B 的简单候选形状（直线、1 弯 45°+正交、倒角 L 形、倒角 Z 形），限制 45° 斜段 ≤ diagMax。 */
export function simpleShapeCandidates(A, B, diagMax, maxBends = 2, step = 5) {
  const dx = B[0] - A[0]; const dy = B[1] - A[1];
  const ax = Math.abs(dx); const ay = Math.abs(dy);
  if (ax < 1e-6 && ay < 1e-6) return [];
  const out = [];
  const sx = Math.sign(dx); const sy = Math.sign(dy);
  const maxLeg = diagMax > 0 ? Math.floor(((diagMax - 1e-3) / Math.SQRT2) * 1000) / 1000 : Infinity;

  // 0 弯：直线（水平、竖直或 ≤ diagMax 的 45°）
  const d0 = dirOf(dx, dy);
  if (d0 >= 0) {
    const isDiag = (d0 & 1) === 1;
    if (!isDiag || !(diagMax > 0) || G.dist(A, B) <= diagMax + 1e-6) out.push([A, B]);
  }
  if (maxBends < 1 || ax < 1e-6 || ay < 1e-6) return out;

  // 1 弯：45°+正交（octiLinks）
  const s = Math.min(ax, ay);
  if (!(diagMax > 0) || s * Math.SQRT2 <= diagMax + 1e-6) {
    out.push([A, roundPt([A[0] + sx * s, A[1] + sy * s]), B]);
    out.push([A, roundPt([B[0] - sx * s, B[1] - sy * s]), B]);
  }

  // 1 弯：倒角 L 形（L-HV、L-VH）
  const minDim = Math.min(ax, ay);
  const legLimit = Math.min(minDim, maxLeg);
  const legs = [];
  if (legLimit >= step - 1e-6) {
    const maxGrid = Math.floor((legLimit + 1e-6) / step) * step;
    for (let c = step; c <= maxGrid + 1e-6; c += step) legs.push(r3(c));
  }
  if (minDim > 0.1 && minDim <= legLimit + 1e-6 && !legs.some((c) => Math.abs(c - minDim) < 1e-6)) legs.push(r3(minDim));
  if (!legs.length && legLimit > 0.25) legs.push(r3(legLimit));
  legs.sort((a, b) => a - b);

  for (const c of legs) {
    if (c > minDim + 1e-6) continue;
    out.push([A, roundPt([B[0] - sx * c, A[1]]), roundPt([B[0], A[1] + sy * c]), B]);
    out.push([A, roundPt([A[0], B[1] - sy * c]), roundPt([A[0] + sx * c, B[1]]), B]);
  }
  if (maxBends < 2) return out;

  // 2 弯：倒角 Z 形（Z-HVH、Z-VHV）与“短斜+直线+短斜”
  const zLegs = legs.length <= 4 ? legs : [legs[0], legs[Math.floor(legs.length / 2)], legs[legs.length - 1]];
  const snap = (v) => r3(Math.round(v / step) * step);
  const splits = (lo, hi) => {
    if (hi < lo - 1e-6) return [];
    const vs = [r3(lo), r3(hi)];
    for (let k = 1; k < 6; k += 1) {
      const u = snap(lo + ((hi - lo) * k) / 6);
      if (u >= lo - 1e-6 && u <= hi + 1e-6) vs.push(r3(Math.min(hi, Math.max(lo, u))));
    }
    vs.sort((a, b) => a - b);
    return vs.filter((v, idx) => idx === 0 || Math.abs(v - vs[idx - 1]) > 1e-6);
  };
  for (const c of zLegs) {
    if (2 * c < ay - 1e-6 && 2 * c <= ax + 1e-6) {
      for (const u of splits(c, ax - c)) {
        out.push([
          A,
          roundPt([A[0] + sx * (u - c), A[1]]),
          roundPt([A[0] + sx * u, A[1] + sy * c]),
          roundPt([A[0] + sx * u, B[1] - sy * c]),
          roundPt([A[0] + sx * (u + c), B[1]]),
          B
        ]);
      }
    }
    if (2 * c < ax - 1e-6 && 2 * c <= ay + 1e-6) {
      for (const v of splits(c, ay - c)) {
        out.push([
          A,
          roundPt([A[0], A[1] + sy * (v - c)]),
          roundPt([A[0] + sx * c, A[1] + sy * v]),
          roundPt([B[0] - sx * c, A[1] + sy * v]),
          roundPt([B[0], A[1] + sy * (v + c)]),
          B
        ]);
      }
    }
  }
  if (ay < ax - 1e-6 && ay <= 2 * maxLeg + 1e-6) {
    const c1List = [r3(ay / 2), snap(ay / 2)];
    for (const c1 of c1List) {
      const c2 = r3(ay - c1);
      if (c1 > 1e-6 && c1 <= maxLeg + 1e-6 && c2 > 1e-6 && c2 <= maxLeg + 1e-6) {
        out.push([A, roundPt([A[0] + sx * c1, A[1] + sy * c1]), roundPt([B[0] - sx * c2, B[1] - sy * c2]), B]);
      }
    }
  }
  if (ax < ay - 1e-6 && ax <= 2 * maxLeg + 1e-6) {
    const c1List = [r3(ax / 2), snap(ax / 2)];
    for (const c1 of c1List) {
      const c2 = r3(ax - c1);
      if (c1 > 1e-6 && c1 <= maxLeg + 1e-6 && c2 > 1e-6 && c2 <= maxLeg + 1e-6) {
        out.push([A, roundPt([A[0] + sx * c1, A[1] + sy * c1]), roundPt([B[0] - sx * c2, B[1] - sy * c2]), B]);
      }
    }
  }
  return out;
}

/** 构造更高优先级规则护栏（WL-RTE-003 板边、WL-MECH-004 连接器固定脚和本体），防止 ③ 建议非法或更差路线。 */
function makeHigherRuleGuard(ctx) {
  const W = ctx.board.width; const H = ctx.board.height;
  const edgeParts = ctx.partList.filter((p) => p.kind === 'connector' || p.kind === 'switch');
  const leadPads = edgeParts.flatMap((p) => p.pads);
  const fixPins = edgeParts.flatMap((p) => p.pads.filter((pd) => !pd.net));
  const connBodies = edgeParts.filter((p) => p.padEnv).map((p) => ({
    part: p,
    env: p.padEnv,
    nets: new Set(p.pads.map((pd) => pd.net).filter(Boolean))
  }));

  const edgeViol = (pts, width) => {
    const merged = mergeCollinearPts(pts);
    for (let i = 1; i < merged.length; i += 1) {
      const a = merged[i - 1]; const b = merged[i];
      const len = G.dist(a, b);
      if (len < G.EPS) continue;
      const isLead = len <= 100 && leadPads.some((p) => G.pointInRect(a, p.rect, 0.01) || G.pointInRect(b, p.rect, 0.01));
      if (isLead) continue;
      const ax = G.segmentAxisAngle(a, b);
      const checks = [
        [Math.min(a[1], b[1]), ax < 10],
        [H - Math.max(a[1], b[1]), ax < 10],
        [Math.min(a[0], b[0]), ax > 80],
        [W - Math.max(a[0], b[0]), ax > 80]
      ];
      for (const [d, par] of checks) {
        const lim = par && len >= 300 ? 80 : 40;
        if (d - width / 2 < lim - 1e-9) return true;
      }
    }
    return false;
  };

  const connViol = (pts, width, net) => {
    for (let i = 1; i < pts.length; i += 1) {
      const a = pts[i - 1]; const b = pts[i];
      if (G.dist(a, b) < G.EPS) continue;
      for (const fp of fixPins) {
        if (G.segRectDist(a, b, fp.rect) - width / 2 < 40 - 1e-9) return true;
      }
      for (const cb of connBodies) {
        if (net && cb.nets.has(net)) continue;
        if (G.copperSegHitsRect(a, b, width, cb.env)) return true;
      }
    }
    return false;
  };

  return { edgeViol, connViol };
}

/** 检查 ③ 可简化：在一条链上寻找连续 2～6 段可用直线/L/Z 合法替代且弯更少的子段。 */
function findSimplifiableOnChain(ctx, chain, origBends, { obstacles, board, clearance, edgeClearance, diagMax, guard }) {
  const pts = chain.points;
  const m = pts.length - 1;
  if (m < 2 || origBends.length < 1) return [];
  const net = chain.net;
  const layer = chain.layer;
  const netPads = ctx.pads.filter((p) => p.net === net && p.layers.includes(layer));
  const netVias = ctx.vias.filter((v) => v.net === net);
  const inPad = (p) => netPads.some((pd) => G.pointInRect(p, pd.rect, 0.01));
  const onVia = (p) => netVias.some((v) => G.dist(p, v.at) <= (v.diameter || 24) / 2 + 0.01);
  const allSameLayerSegs = ctx.segments.filter((s) => s.net === net && s.layer === layer);

  // 检查替换后的折线在被改动区域（含边界连接处）是否引入 90° 或锐角（焊盘内豁免）
  const cornersOk = (cand, iStart, iEnd, startArms, endArms) => {
    for (let k = Math.max(1, iStart); k <= Math.min(cand.length - 2, iEnd); k += 1) {
      const ang = G.cornerAngle(cand[k - 1], cand[k], cand[k + 1]);
      if (ang === null || ang <= 91) {
        if (!inPad(cand[k])) return false;
      }
    }
    // 检查链起止点与其他单臂相接时是否引入 ≤ 91° 拐角
    if (startArms.length === 1 && cand.length >= 2 && !inPad(cand[0])) {
      const len = G.dist(cand[0], cand[1]);
      if (len > 1e-9) {
        const u = [(cand[1][0] - cand[0][0]) / len, (cand[1][1] - cand[0][1]) / len];
        const dot = u[0] * startArms[0][0] + u[1] * startArms[0][1];
        if (dot > -Math.cos(Math.PI / 2 - 0.02)) return false; // 夹角 ≤ 91°
      }
    }
    if (endArms.length === 1 && cand.length >= 2 && !inPad(cand[cand.length - 1])) {
      const n = cand.length;
      const len = G.dist(cand[n - 1], cand[n - 2]);
      if (len > 1e-9) {
        const u = [(cand[n - 2][0] - cand[n - 1][0]) / len, (cand[n - 2][1] - cand[n - 1][1]) / len];
        const dot = u[0] * endArms[0][0] + u[1] * endArms[0][1];
        if (dot > -Math.cos(Math.PI / 2 - 0.02)) return false;
      }
    }
    return true;
  };

  const countLongDiags = (poly) => {
    if (!(diagMax > 0)) return 0;
    let c = 0;
    for (let k = 1; k < poly.length; k += 1) {
      const d = segDir(poly[k - 1], poly[k]);
      if ((d < 0 || (d & 1) === 1) && G.dist(poly[k - 1], poly[k]) > diagMax + 1e-6) c += 1;
    }
    return c;
  };
  const origLongDiags = countLongDiags(pts);

  const candidates = [];
  for (let i = 0; i < m - 1; i += 1) {
    const maxJ = Math.min(m, i + 6);
    for (let j = i + 2; j <= maxJ; j += 1) {
      const winPts = pts.slice(i, j + 1);
      const winBends = logicalBends(winPts).length;
      if (winBends === 0) continue;
      const A = pts[i]; const B = pts[j];
      const dx = Math.abs(B[0] - A[0]); const dy = Math.abs(B[1] - A[1]);
      // 若窗口仅 1 个弯且两端不对齐也无法单段 45° 直连，不可能在仅改动此窗口时减少弯数（除非与邻段共线合并）
      const canStraight = dirOf(B[0] - A[0], B[1] - A[1]) >= 0 && (dx < 1e-6 || dy < 1e-6 || G.dist(A, B) <= diagMax + 1e-6);
      if (winBends === 1 && !canStraight && i === 0 && j === m) continue;

      const winW = Math.max(...chain.widths.slice(i, j));
      // 若窗口端点落在比 winW 更窄的焊盘内（收窄引出段），不把窄段加宽
      const violatesNarrow = [A, B].some((end) => netPads.some((pd) => G.pointInRect(end, pd.rect, 0.01) && winW > Math.min(pd.w, pd.h) + 1e-9));
      if (violatesNarrow) continue;

      const winSegKeys = new Set();
      for (let k = i; k < j; k += 1) for (const sk of chain.segKeySets[k]) winSegKeys.add(sk);
      const otherSameSegs = allSameLayerSegs.filter((s) => !winSegKeys.has(`${s.ti}:${s.si}`));

      const origEdgeBad = guard.edgeViol(winPts, winW);
      const origConnBad = guard.connViol(winPts, winW, net);
      const origLen = G.polylineLength(winPts);

      const maxTargetBends = Math.min(2, winBends);
      const subs = simpleShapeCandidates(A, B, diagMax, maxTargetBends, 5);
      const seen = new Set();
      let bestWin = null;

      for (const rawSub of subs) {
        const sub = mergeCollinearPts(rawSub);
        if (sub.length < 2) continue;
        const key = sub.map((p) => `${p[0]},${p[1]}`).join(';');
        if (seen.has(key)) continue;
        seen.add(key);

        const cand = mergeCollinearPts([...pts.slice(0, i), ...sub, ...pts.slice(j + 1)]);
        const newTotalBends = logicalBends(cand).length;
        if (newTotalBends >= origBends.length) continue;

        // 保证子段全为 45° 正交且合并后的整条链不新增超长斜线（WL-RTE-014）
        let shapeOk = true;
        for (let k = 1; k < sub.length; k += 1) {
          const d = segDir(sub[k - 1], sub[k]);
          if (d < 0) { shapeOk = false; break; }
          if ((d & 1) === 1 && diagMax > 0 && G.dist(sub[k - 1], sub[k]) > diagMax + 1e-6) { shapeOk = false; break; }
        }
        if (!shapeOk || countLongDiags(cand) > origLongDiags) continue;
        if (selfIntersects(cand)) continue;
        const deltaLen = cand.length - pts.length;
        if (!cornersOk(cand, i - 1, j + deltaLen + 1, chain.startOtherArms, chain.endOtherArms)) continue;

        // 不新增高优先级违规（WL-RTE-003、WL-MECH-004）
        if (!origEdgeBad && guard.edgeViol(sub, winW)) continue;
        if (!origConnBad && guard.connViol(sub, winW, net)) continue;

        // 不与同层同网络其他走线交叉、重合或新增 T 形接头
        let sameBad = false;
        for (let k = 1; k < sub.length && !sameBad; k += 1) {
          const p = sub[k - 1]; const q = sub[k];
          for (const os of otherSameSegs) {
            if (G.segmentsCrossProper(p, q, os.a, os.b)) { sameBad = true; break; }
            // 他段端点落入新段内部（新增 T 形接头）
            for (const ep of [os.a, os.b]) {
              if (G.pointOnSegmentInterior(ep, p, q, TOL) && !inPad(ep) && !onVia(ep)) { sameBad = true; break; }
            }
            if (sameBad) break;
            // 新段内部拐点落入他段（新增 T 形接头）
            if (k < sub.length - 1 && G.pointSegDist(q, os.a, os.b) <= TOL && !inPad(q) && !onVia(q)) { sameBad = true; break; }
          }
        }
        if (sameBad) continue;

        // drc-lite 真实几何复核（间距、板边、禁布区）
        let drcBad = false;
        for (let k = 1; k < sub.length; k += 1) {
          if (querySegment(obstacles, { layer, net, a: sub[k - 1], b: sub[k], width: winW }, clearance, { board, edgeClearance, isGround: ctx.isGround }).length) {
            drcBad = true;
            break;
          }
        }
        if (drcBad) continue;

        const newLen = G.polylineLength(sub);
        const saved = origBends.length - newTotalBends;
        const better = !bestWin
          || saved > bestWin.saved
          || (saved === bestWin.saved && (sub.length < bestWin.sub.length
            || (sub.length === bestWin.sub.length && (newLen < bestWin.newLen - 1e-6
              || (Math.abs(newLen - bestWin.newLen) <= 1e-6 && key < bestWin.key)))));
        if (better) {
          let dispI = i; let dispJ = j;
          let dispSub = sub;
          if (dispI > 0 && G.cornerAngle(pts[dispI - 1], dispSub[0], dispSub[1]) > 179.5) {
            dispI -= 1;
            dispSub = mergeCollinearPts([pts[dispI], ...dispSub]);
          }
          if (dispJ < m && G.cornerAngle(dispSub[dispSub.length - 2], dispSub[dispSub.length - 1], pts[dispJ + 1]) > 179.5) {
            dispJ += 1;
            dispSub = mergeCollinearPts([...dispSub, pts[dispJ]]);
          }
          bestWin = {
            i: dispI, j: dispJ, saved, key, sub: dispSub, newLen: G.polylineLength(dispSub),
            origLen: G.polylineLength(pts.slice(dispI, dispJ + 1)),
            bendsBefore: origBends.length,
            bendsAfter: newTotalBends,
            origPoints: pts.slice(dispI, dispJ + 1),
            suggestedPoints: dispSub,
            width: winW
          };
        }
      }
      if (bestWin) candidates.push(bestWin);
    }
  }

  // 贪心选出不重叠的可简化窗口（优先省弯最多、再看窗口最简洁）
  candidates.sort((a, b) => b.saved - a.saved || (a.j - a.i) - (b.j - b.i) || a.newLen - b.newLen || a.i - b.i || a.key.localeCompare(b.key));
  const picked = [];
  for (const c of candidates) {
    if (picked.some((p) => !(c.j <= p.i || c.i >= p.j))) continue;
    picked.push(c);
  }
  picked.sort((a, b) => a.i - b.i);
  return picked.map((p) => ({
    net,
    layer,
    width: r1(p.width),
    bendsBefore: p.bendsBefore,
    bendsAfter: p.bendsAfter,
    saved: p.saved,
    lenBefore: r1(p.origLen),
    lenAfter: r1(p.newLen),
    origPoints: p.origPoints.map(roundPt),
    suggestedPoints: p.suggestedPoints.map(roundPt)
  }));
}

/**
 * 综合检查整板走线弯数、① 小台阶、② 锯齿和 ③ 可简化（WL-RTE-016）。
 * 供 WL-RTE-016 规则和基准脚本共用。
 */
export function inspectRouteBends(ctx, opts = {}) {
  const rb = ctx.layout && ctx.layout.routeBeauty;
  const stepMax = opts.stepMax !== undefined ? opts.stepMax : (rb ? rb.stepMax.v : 30);
  const zigzagWindow = opts.zigzagWindow !== undefined ? opts.zigzagWindow : (rb ? rb.zigzagWindow.v : 150);
  const zigzagTurns = opts.zigzagTurns !== undefined ? opts.zigzagTurns : (rb ? rb.zigzagTurns.v : 3);
  const diagMax = opts.diagMax !== undefined ? opts.diagMax : (ctx.layout ? ctx.layout.diagMax : 50);
  const checkSimplify = opts.checkSimplify !== undefined ? opts.checkSimplify : ctx.hasGeometry;

  const chains = extractChains(ctx);
  let totalBends = 0;
  const smallSteps = [];
  const zigzags = [];
  const simplifiable = [];

  let obsEnv = null;
  if (checkSimplify && chains.length) {
    const built = buildObstacles(ctx.design, ctx.geometry);
    obsEnv = {
      obstacles: built.obstacles,
      board: built.board,
      clearance: Number(built.rules.clearance),
      edgeClearance: Number(built.rules.edgeClearance),
      diagMax,
      guard: makeHigherRuleGuard(ctx)
    };
  }

  for (const ch of chains) {
    const bends = logicalBends(ch.points);
    totalBends += bends.length;
    smallSteps.push(...findSmallStepsOnChain(ctx, ch, stepMax, obsEnv));
    zigzags.push(...findZigzagsOnChain(ch, bends, zigzagWindow, zigzagTurns));
    if (obsEnv) simplifiable.push(...findSimplifiableOnChain(ctx, ch, bends, obsEnv));
  }

  return {
    chains,
    totalBends,
    smallSteps,
    zigzags,
    simplifiable,
    thresholds: { stepMax, zigzagWindow, zigzagTurns, diagMax }
  };
}

const polyText = (pts) => pts.map((p) => pt(p)).join('→');

/** WL-RTE-016 走线不做多余的弯（作者经验 E12） */
export function rte016(ctx) {
  if (!ctx.segments.length) return na(['pcb.tracks 为空']);
  const rb = ctx.layout.routeBeauty;
  const tag = (o, unit = ' mil') => `${o.v}${unit}（${o.declared ? o.key : 'WishBoard 默认值，待校准'}）`;
  const info = inspectRouteBends(ctx);

  const ev = [
    `检查 ${info.chains.length} 条连续走线链（共 ${info.totalBends} 个逻辑弯；45° 倒角 L 弯计 1 弯、倒角 Z 弯计 2 弯）；阈值：小台阶错开 < ${tag(rb.stepMax)}，锯齿 ${tag(rb.zigzagWindow)} 内转向 ≥ ${tag(rb.zigzagTurns, ' 次')}`
      + `${ctx.hasGeometry ? '；可简化项按 drc-lite 真实几何复核' : '（缺少 --geometry，跳过第 ③ 项真实几何可简化判断）'}`
  ];

  const badCount = info.smallSteps.length + info.zigzags.length + info.simplifiable.length;
  if (info.smallSteps.length) {
    ev.push(`① 小台阶 ${info.smallSteps.length} 处：${listText(info.smallSteps.map((s) => `${s.net} 层 ${s.layer} 错开 ${f1(s.offset)} mil（${polyText(s.points)}）`), 8)}`);
  }
  if (info.zigzags.length) {
    ev.push(`② 锯齿 ${info.zigzags.length} 处：${listText(info.zigzags.map((z) => `${z.net} 层 ${z.layer} 在 ${f1(z.span)} mil 内转向 ${z.turns} 次（${pt(z.from)}～${pt(z.to)}）`), 8)}`);
  }
  if (info.simplifiable.length) {
    ev.push(`③ 可简化 ${info.simplifiable.length} 处：${listText(info.simplifiable.map((s) => `${s.net} 层 ${s.layer} 弯数 ${s.bendsBefore}→${s.bendsAfter}（原 ${polyText(s.origPoints)} → 建议 ${polyText(s.suggestedPoints)}）`), 8)}`);
  }

  if (badCount > 0) {
    const fixParts = [];
    if (info.simplifiable.length) {
      const sugg = info.simplifiable.slice(0, 6).map((s) => `${s.net} 层 ${s.layer} 改为 ${polyText(s.suggestedPoints)}（弯数 ${s.bendsBefore}→${s.bendsAfter}）`);
      fixParts.push(`可简化的走线建议改为：${sugg.join('；')}${info.simplifiable.length > 6 ? ` 等共 ${info.simplifiable.length} 处` : ''}`);
    }
    if (info.smallSteps.length) fixParts.push('去掉 < 30 mil 错开的小台阶：偏差在焊盘铜皮范围内直接直线进入，或用单段 45°+正交替代中段台阶');
    if (info.zigzags.length) fixParts.push('合并 150 mil 内的多次连续转向，整理布局或用 wish route 重新布线');
    return fail(ev, fixParts.join('；'));
  }

  return pass(ev.concat('没有小台阶、锯齿或可按真实几何简化减少弯数的走线'));
}
