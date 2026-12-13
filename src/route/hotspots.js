// 最差位置清单：wish route hotspots（任务 04d1 第 6 节）。
// 按第 2.1 节优先级（1 能不能用 → 2 电气 → 3 美观和代价）列出板上最该改的位置，
// 同一处的多个问题合并成一条；只指出问题与数字，不替模型决定怎么改。
import * as G from '../geom/index.js';
import { buildContext } from '../lint/context.js';
import { buildObstacles, shapeBBox } from '../drc-lite/geometry.js';
import { pointShapeDist } from './grid.js';
import { measureRouting } from '../metrics/routing.js';
import { groundPlanes } from '../metrics/planes.js';
import { trackId, viaId, cellOfPoint } from './ref.js';
import { resolveProvenance, routesHash } from './provenance.js';

const r1 = (v) => G.round(v, 1);
const r3 = (v) => G.round(v, 3);
const TIER_NAME = { 1: '能不能用', 2: '电气', 3: '美观和代价' };

export const HOTSPOT_KINDS = {
  drc: { tier: 1, label: 'DRC 错误' },
  unconnected: { tier: 1, label: '未布通网络' },
  sensitive_zone: { tier: 2, label: '晶振/电感下方异网铜' },
  plane_cut: { tier: 2, label: '切断地平面' },
  short_jumper: { tier: 3, label: '短跳线换层' },
  detour: { tier: 3, label: '走线绕远' },
  diagonal_exception: { tier: 3, label: '超限斜线段' },
  dead_end: { tier: 3, label: '死头' },
  simplifiable_bend: { tier: 3, label: '可简化的弯' }
};
const KIND_ORDER = Object.keys(HOTSPOT_KINDS);

function trackMidpoint(t) {
  const pts = t.points || [];
  if (!pts.length) return [0, 0];
  if (pts.length === 1) return pts[0].slice();
  const half = G.polylineLength(pts) / 2;
  let acc = 0;
  for (let i = 1; i < pts.length; i += 1) {
    const d = G.dist(pts[i - 1], pts[i]);
    if (acc + d >= half && d > 1e-9) {
      const f = (half - acc) / d;
      return [pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * f, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * f];
    }
    acc += d;
  }
  return pts[Math.floor(pts.length / 2)].slice();
}

function trackBBox(t) {
  const pts = t.points || [];
  if (!pts.length) return { x1: 0, y1: 0, x2: 0, y2: 0 };
  return G.expandRect(G.rectOfPoints(pts), (Number(t.width) || 10) / 2);
}

/** 找出每层地平面上邻接 ≥ 2 个不同地铜岛的候选非地走线，并精确计算去掉每条线后最大一块占比的增量。 */
function findPlaneCuttingTracks(ctx, obsData, basePlanes) {
  const cuts = [];
  const step = 10;
  const { W, H, r } = obsData.board;
  const { obstacles, rules } = obsData;
  const cols = Math.ceil(W / step);
  const rows = Math.ceil(H / step);
  const stride = cols + 2;
  const pos = (i) => (i - 0.5) * step;

  for (const layer of [1, 2]) {
    const base = basePlanes.find((p) => p.layer === layer);
    if (!base || base.maxShare == null || (base.islands <= 1 && base.deadCount === 0)) continue;

    // 标记每个格子的岛号（0 = 不可铺，1..K = 岛号）
    const cells = new Uint8Array(stride * (rows + 2)).fill(1);
    for (let y = 1; y <= rows; y += 1) {
      for (let x = 1; x <= cols; x += 1) {
        if (G.pointEdgeDist(pos(x), pos(y), W, H, r) >= rules.edgeClearance) cells[y * stride + x] = 0;
      }
    }
    for (const o of obstacles) {
      if (!o.layers.includes(layer)) continue;
      const ground = ctx.isGround(o.net);
      const ko = o.kind === 'keepout';
      if (ground && o.kind === 'track') continue;
      if (ko && (o.keepGround || !o.prohibit.some((p) => ['POUR', 'COPPER', 'PLANE', 'FILL'].includes(p)))) continue;
      const margin = ground || ko ? 0 : rules.clearance;
      const b = G.expandRect(shapeBBox(o.shape), margin);
      for (let y = Math.max(1, Math.ceil(b.y1 / step + 0.5)); y <= rows && pos(y) <= b.y2; y += 1) {
        for (let x = Math.max(1, Math.ceil(b.x1 / step + 0.5)); x <= cols && pos(x) <= b.x2; x += 1) {
          const idx = y * stride + x;
          if (cells[idx] !== 1 && pointShapeDist([pos(x), pos(y)], o.shape) <= margin) cells[idx] = ground ? 2 : 1;
        }
      }
    }
    const islandId = new Int32Array(cells.length);
    let nextId = 0;
    for (let i = 0; i < cells.length; i += 1) {
      if (cells[i] === 1) continue;
      const queue = [i];
      cells[i] = 1;
      for (const k of queue) {
        for (const j of [k - 1, k + 1, k - stride, k + stride]) {
          if (cells[j] === 1) continue;
          cells[j] = 1;
          queue.push(j);
        }
      }
      if (queue.length < 4) continue;
      nextId += 1;
      for (const k of queue) islandId[k] = nextId;
    }
    if (nextId < 2) continue;

    // 只测试邻域触及 ≥ 2 个不同地铜岛的非地走线
    const candidates = [];
    for (const t of ctx.tracks) {
      if (t.layer !== layer || ctx.isGround(t.net)) continue;
      const margin = rules.clearance + (Number(t.width) || 10) / 2 + step * 1.5;
      const b = G.expandRect(trackBBox(t), margin);
      const touched = new Set();
      for (let y = Math.max(1, Math.ceil(b.y1 / step + 0.5)); y <= rows && pos(y) <= b.y2; y += 1) {
        for (let x = Math.max(1, Math.ceil(b.x1 / step + 0.5)); x <= cols && pos(x) <= b.x2; x += 1) {
          const id = islandId[y * stride + x];
          if (id > 0) touched.add(id);
          if (touched.size >= 2) break;
        }
        if (touched.size >= 2) break;
      }
      if (touched.size >= 2) candidates.push(t);
    }

    for (const t of candidates) {
      const after = groundPlanes(ctx, { obsData, layers: [layer], excludeTrackIndices: new Set([t.index]) })[0];
      if (!after || after.maxShare == null) continue;
      const deltaShare = G.round(after.maxShare - base.maxShare, 5);
      const deltaIslands = base.islands - after.islands;
      const deltaDead = base.deadCount - after.deadCount;
      if (deltaShare > 0.005 || (deltaShare >= -1e-6 && (deltaIslands > 0 || deltaDead > 0))) {
        cuts.push({
          ti: t.index,
          track: t,
          layer,
          deltaShare,
          deltaSharePct: r1(deltaShare * 100),
          baseSharePct: r1(base.maxShare * 100),
          afterSharePct: r1(after.maxShare * 100),
          deltaIslands,
          deltaDead
        });
      }
    }
  }
  return cuts;
}

/** 解析 drc-lite 报错里的元素标签（如 "track 12"、"via 3"）。 */
function parseDrcElement(label, design, prov) {
  if (!label) return null;
  const mt = /^track (\d+)/.exec(label);
  if (mt) {
    const ti = Number(mt[1]);
    const t = design.pcb && design.pcb.tracks && design.pcb.tracks[ti];
    if (t) return { id: trackId(ti), kind: 'track', index: ti, net: t.net || null, layer: t.layer, source: prov.tracks[ti] || 'author' };
  }
  const mv = /^via (\d+)/.exec(label);
  if (mv) {
    const vi = Number(mv[1]);
    const v = design.pcb && design.pcb.vias && design.pcb.vias[vi];
    if (v) return { id: viaId(vi), kind: 'via', index: vi, net: v.net || null, layer: 0, source: prov.vias[vi] || 'author' };
  }
  return null;
}

/**
 * 扫描整板布线，返回按优先级排序的最差位置清单。
 * @param {object} design design.json
 * @param {object|null} geometry geometry.json
 * @param {{ top?: number, metrics?: object, ctx?: object, obsData?: object, checkPlaneCuts?: boolean }} [opts]
 */
export function findHotspots(design, geometry, opts = {}) {
  const kind = opts.kind ? String(opts.kind).trim() : null;
  const top = opts.top !== undefined && opts.top !== null ? Number(opts.top) : null;
  const perKind = opts.perKind !== undefined ? Number(opts.perKind) : 3;
  const ctx = opts.ctx || buildContext({ design, geometry });
  const obsData = opts.obsData || buildObstacles(design, geometry);
  const metrics = opts.metrics || measureRouting(design, geometry, { ctx, obsData, includeCongestion: false });
  const prov = resolveProvenance(design);
  const rHash = routesHash(design);
  const board = ctx.board;

  const trackElem = (ti) => {
    const t = (design.pcb && design.pcb.tracks || [])[ti];
    return t ? { id: trackId(ti), kind: 'track', index: ti, net: t.net || null, layer: t.layer, source: prov.tracks[ti] || 'author' } : null;
  };
  const viaElem = (vi) => {
    const v = (design.pcb && design.pcb.vias || [])[vi];
    return v ? { id: viaId(vi), kind: 'via', index: vi, net: v.net || null, layer: 0, source: prov.vias[vi] || 'author' } : null;
  };

  // 原始条目列表，后续按主元素或近邻合并
  const raw = [];
  const pushItem = ({ mergeKey, tier, score, kind, title, metric, value, detail, elements, at, rect, net, layer }) => {
    const cleanElems = (elements || []).filter(Boolean);
    raw.push({
      mergeKey,
      tier,
      score,
      problem: { kind, title, metric, value, detail },
      elements: cleanElems,
      at: at ? [r1(at[0]), r1(at[1])] : [0, 0],
      rect: rect || (at ? { x1: at[0] - 30, y1: at[1] - 30, x2: at[0] + 30, y2: at[1] + 30 } : { x1: 0, y1: 0, x2: 100, y2: 100 }),
      net: net ?? (cleanElems[0] ? cleanElems[0].net : null),
      layer: layer ?? (cleanElems[0] ? cleanElems[0].layer : null)
    });
  };

  // ---------------- Tier 1: DRC 错误、未布通网络 ----------------
  for (const e of metrics.drc.list || []) {
    const elems = [parseDrcElement(e.a, design, prov), parseDrcElement(e.b, design, prov)].filter(Boolean);
    const at = Array.isArray(e.at) ? e.at : (elems[0] && elems[0].kind === 'via' ? design.pcb.vias[elems[0].index].at : elems[0] ? trackMidpoint(design.pcb.tracks[elems[0].index]) : [0, 0]);
    const deficit = e.required != null && e.distance != null ? Math.max(0, e.required - e.distance) : 10;
    pushItem({
      mergeKey: elems.length ? `elem:${elems[0].id}` : `drc:${e.code}:${r1(at[0])},${r1(at[1])}`,
      tier: 1,
      score: 10000 + deficit * 100,
      kind: 'drc',
      title: `DRC 错误（${e.code}）`,
      metric: e.distance != null ? `${r1(e.distance)} mil` : e.code,
      value: r1(deficit),
      detail: e.text,
      elements: elems,
      at,
      net: elems[0]?.net || null,
      layer: e.layer || elems[0]?.layer || null
    });
  }

  for (const netName of metrics.connectivity.unconnected || []) {
    const info = (metrics.connectivity.nets || []).find((n) => n.net === netName);
    const pads = ctx.pads.filter((p) => p.net === netName);
    const pts = pads.map((p) => p.at);
    const rect = pts.length ? G.expandRect(G.rectOfPoints(pts), 40) : { x1: 0, y1: 0, x2: 100, y2: 100 };
    const at = pts.length ? [(rect.x1 + rect.x2) / 2, (rect.y1 + rect.y2) / 2] : [0, 0];
    const groups = info ? info.groups : 2;
    pushItem({
      mergeKey: `open:${netName}`,
      tier: 1,
      score: 9000 + groups * 100,
      kind: 'unconnected',
      title: '未布通网络',
      metric: `分成 ${groups} 组`,
      value: groups,
      detail: `网络 ${netName} 尚未连通（分成 ${groups} 组${info && info.islands ? `：${info.islands.map((g) => g.join('、')).join(' / ')}` : ''}）`,
      elements: [],
      at,
      rect,
      net: netName,
      layer: null
    });
  }

  // ---------------- Tier 2: 晶振/电感下方异网铜、切断地平面的线 ----------------
  for (const z of metrics.sensitiveZones.items || []) {
    for (const tr of z.tracks) {
      const el = trackElem(tr.ti);
      const t = design.pcb.tracks[tr.ti];
      pushItem({
        mergeKey: `elem:${el.id}`,
        tier: 2,
        score: 5000 + G.polylineLength(t.points),
        kind: 'sensitive_zone',
        title: `${z.kind === 'crystal' ? '晶振' : '电感'} ${z.part} 下方异网走线`,
        metric: `${r1(G.polylineLength(t.points))} mil`,
        value: r1(G.polylineLength(t.points)),
        detail: `${el.id}（${tr.net}，层 ${tr.layer}）穿过 ${z.part} 下方禁走线区（WL-SIG-006）`,
        elements: [el],
        at: trackMidpoint(t),
        rect: z.rect,
        net: tr.net,
        layer: tr.layer
      });
    }
    for (const vi of z.vias) {
      const el = viaElem(vi.vi);
      pushItem({
        mergeKey: `elem:${el.id}`,
        tier: 2,
        score: 5000,
        kind: 'sensitive_zone',
        title: `${z.kind === 'crystal' ? '晶振' : '电感'} ${z.part} 下方异网过孔`,
        metric: '1 个过孔',
        value: 1,
        detail: `${el.id}（${vi.net}）落在 ${z.part} 下方禁走线区（WL-SIG-006）`,
        elements: [el],
        at: vi.at,
        rect: z.rect,
        net: vi.net,
        layer: 0
      });
    }
  }

  if (opts.checkPlaneCuts !== false) {
    const planeCuts = findPlaneCuttingTracks(ctx, obsData, metrics.planes);
    for (const c of planeCuts) {
      const el = trackElem(c.ti);
      const t = design.pcb.tracks[c.ti];
      const ln = c.layer === 1 ? '顶层' : '底层';
      pushItem({
        mergeKey: `elem:${el.id}`,
        tier: 2,
        score: 1000 + c.deltaShare * 100000 + c.deltaDead * 50 + c.deltaIslands * 20,
        kind: 'plane_cut',
        title: `切断${ln}地平面`,
        metric: `去掉后最大占比 +${c.deltaSharePct}%（${c.baseSharePct}% → ${c.afterSharePct}%）`,
        value: c.deltaSharePct,
        detail: `${el.id}（${t.net}，${ln}）切断地平面：去掉后最大一块占比从 ${c.baseSharePct}% 升至 ${c.afterSharePct}%（+${c.deltaSharePct}%${c.deltaIslands > 0 ? `，岛数 -${c.deltaIslands}` : ''}${c.deltaDead > 0 ? `，死铜 -${c.deltaDead}` : ''}）`,
        elements: [el],
        at: trackMidpoint(t),
        rect: trackBBox(t),
        net: t.net,
        layer: c.layer
      });
    }
  }

  // ---------------- Tier 3: 短跳线、绕远、斜线例外、可简化弯、死头 ----------------
  for (const j of metrics.shortJumpers.list || []) {
    const e1 = viaElem(j.v1.index);
    const e2 = viaElem(j.v2.index);
    // 找出连接这两个过孔的另一层走线
    const elems = [e1, e2].filter(Boolean);
    const mid = [(j.v1.at[0] + j.v2.at[0]) / 2, (j.v1.at[1] + j.v2.at[1]) / 2];
    const rect = G.expandRect(G.rectOfPoints([j.v1.at, j.v2.at]), 30);
    // 尝试找到在 j.layer 上连接 v1/v2 的走线编号
    const jumperTrackIds = [];
    for (const t of ctx.tracks) {
      if (t.net !== j.net || t.layer !== j.layer) continue;
      if (t.points.some((p) => G.dist(p, j.v1.at) <= 15 || G.dist(p, j.v2.at) <= 15)) {
        const te = trackElem(t.index);
        if (te) { elems.push(te); jumperTrackIds.push(te.id); }
      }
    }
    const len = r1(j.length);
    // 越短的跳线（或按长度）排在 Tier 3 前列：用 500 + (jumpMax - len) 让短跳线整体靠前，越短越突出
    pushItem({
      mergeKey: e1 ? `jumper:${e1.id}:${e2 ? e2.id : ''}` : `jumper:${j.net}:${r1(mid[0])},${r1(mid[1])}`,
      tier: 3,
      score: 500 + Math.max(0, (metrics.shortJumpers.jumpMax || 200) - len),
      kind: 'short_jumper',
      title: '短跳线换层',
      metric: `${len} mil（≤ ${metrics.shortJumpers.jumpMax} mil）`,
      value: len,
      detail: `${j.net} 在第 ${j.layer} 层短跳线 ${len} mil（过孔 ${e1 ? e1.id : '?'} ↔ ${e2 ? e2.id : '?'}${jumperTrackIds.length ? `，走线 ${jumperTrackIds.join('、')}` : ''}）`,
      elements: elems,
      at: mid,
      rect,
      net: j.net,
      layer: j.layer
    });
  }

  for (const d of metrics.detours.items || []) {
    const el = trackElem(d.ti);
    const t = design.pcb.tracks[d.ti];
    pushItem({
      mergeKey: `elem:${el.id}`,
      tier: 3,
      score: 300 + (d.ratio - 1.3) * 100,
      kind: 'detour',
      title: '走线绕远',
      metric: `绕远比 ${d.ratio}（${d.length_mil} / ${d.manhattan_mil} mil）`,
      value: d.ratio,
      detail: `${el.id}（${d.net}，层 ${d.layer}）长 ${d.length_mil} mil，端点曼哈顿距离 ${d.manhattan_mil} mil，绕远比 ${d.ratio}`,
      elements: [el],
      at: trackMidpoint(t),
      rect: trackBBox(t),
      net: d.net,
      layer: d.layer
    });
  }

  for (const diag of metrics.diagonals.tooLong || []) {
    const ti = diag.ti ?? (diag.track ? diag.track.index : null);
    const el = ti != null ? trackElem(ti) : null;
    const t = ti != null ? design.pcb.tracks[ti] : null;
    const at = diag.a && diag.b ? [(diag.a[0] + diag.b[0]) / 2, (diag.a[1] + diag.b[1]) / 2] : (t ? trackMidpoint(t) : [0, 0]);
    const len = r1(diag.len ?? diag.length ?? 0);
    pushItem({
      mergeKey: el ? `elem:${el.id}` : `diag:${r1(at[0])},${r1(at[1])}`,
      tier: 3,
      score: 200 + len,
      kind: 'diagonal_exception',
      title: '超限斜线段',
      metric: `${len} mil（> ${metrics.diagonals.diagMax} mil）`,
      value: len,
      detail: `${el ? el.id : '走线'}（${diag.net || el?.net || ''}，层 ${diag.layer || el?.layer || 1}）斜段长 ${len} mil，超过上限 ${metrics.diagonals.diagMax} mil`,
      elements: el ? [el] : [],
      at,
      rect: t ? trackBBox(t) : null,
      net: diag.net || el?.net || null,
      layer: diag.layer || el?.layer || null
    });
  }

  const bendDetail = metrics.bends.detail;
  if (bendDetail) {
    const bendItems = [
      ...(bendDetail.smallSteps || []).map((x) => ({ ...x, bKind: '小台阶' })),
      ...(bendDetail.zigzags || []).map((x) => ({ ...x, bKind: '锯齿' })),
      ...(bendDetail.simplifiable || []).map((x) => ({ ...x, bKind: '可简化弯' }))
    ];
    for (const b of bendItems) {
      const ti = b.ti ?? (Array.isArray(b.tis) ? b.tis[0] : null);
      const el = ti != null ? trackElem(ti) : null;
      const t = ti != null ? design.pcb.tracks[ti] : null;
      const at = b.at || (Array.isArray(b.points) && b.points.length ? b.points[Math.floor(b.points.length / 2)] : (t ? trackMidpoint(t) : [0, 0]));
      const saved = b.savedBends || b.bends || 1;
      pushItem({
        mergeKey: el ? `elem:${el.id}` : `bend:${b.net}:${r1(at[0])},${r1(at[1])}`,
        tier: 3,
        score: 100 + saved * 20,
        kind: 'simplifiable_bend',
        title: `可简化的弯（${b.bKind}）`,
        metric: `${b.bKind}${saved ? `（可省 ${saved} 弯）` : ''}`,
        value: saved,
        detail: `${el ? el.id : '走线'}（${b.net || el?.net || ''}，层 ${b.layer || el?.layer || 1}）存在${b.bKind}`,
        elements: el ? [el] : [],
        at,
        rect: t ? trackBBox(t) : null,
        net: b.net || el?.net || null,
        layer: b.layer || el?.layer || null
      });
    }
  }

  for (const de of metrics.deadEnds.list || []) {
    const el = trackElem(de.ti);
    pushItem({
      mergeKey: el ? `elem:${el.id}` : `deadend:${de.net}:${r1(de.at[0])},${r1(de.at[1])}`,
      tier: 3,
      score: 150,
      kind: 'dead_end',
      title: '死头（悬空端点）',
      metric: `(${r1(de.at[0])}, ${r1(de.at[1])})`,
      value: 1,
      detail: `${el ? el.id : '走线'}（${de.net}，层 ${de.layer}）端点 (${r1(de.at[0])}, ${r1(de.at[1])}) 悬空未接铜`,
      elements: el ? [el] : [],
      at: de.at,
      rect: { x1: de.at[0] - 25, y1: de.at[1] - 25, x2: de.at[0] + 25, y2: de.at[1] + 25 },
      net: de.net,
      layer: de.layer
    });
  }

  // ---------------- 合并同一处的多个问题 ----------------
  const mergedMap = new Map();
  for (const item of raw) {
    const key = item.mergeKey;
    if (!mergedMap.has(key)) {
      mergedMap.set(key, {
        tier: item.tier,
        score: item.score,
        problems: [item.problem],
        elemMap: new Map(item.elements.map((e) => [e.id, e])),
        at: item.at,
        rect: item.rect,
        net: item.net,
        layer: item.layer
      });
    } else {
      const m = mergedMap.get(key);
      if (item.tier < m.tier || (item.tier === m.tier && item.score > m.score)) {
        m.tier = item.tier;
        m.score = item.score;
        m.at = item.at;
        m.problems.unshift(item.problem);
      } else {
        m.problems.push(item.problem);
      }
      for (const e of item.elements) if (!m.elemMap.has(e.id)) m.elemMap.set(e.id, e);
      m.rect = G.unionRect([m.rect, item.rect]);
    }
  }

  const all = [...mergedMap.values()].map((m) => {
    const elements = [...m.elemMap.values()];
    const hasAuthor = elements.some((e) => e.source === 'author');
    const primarySource = elements.length
      ? (hasAuthor ? 'author' : elements.some((e) => e.source === 'model') ? 'model' : 'tool')
      : null;
    return {
      tier: m.tier,
      tierName: TIER_NAME[m.tier],
      kind: m.problems[0].kind,
      score: r3(m.score),
      net: m.net,
      layer: m.layer,
      source: primarySource,
      authorWarning: hasAuthor ? '作者画的，修改前要征得同意' : null,
      cell: cellOfPoint(m.at, board),
      at: m.at,
      rect: { x1: r1(m.rect.x1), y1: r1(m.rect.y1), x2: r1(m.rect.x2), y2: r1(m.rect.y2) },
      elements,
      problems: m.problems
    };
  });

  // 按优先级（tier 升序）、同级按分数降序，再用确定性字段打破平局
  all.sort((a, b) => a.tier - b.tier
    || b.score - a.score
    || String(a.net || '').localeCompare(String(b.net || ''), 'en', { numeric: true })
    || a.at[0] - b.at[0]
    || a.at[1] - b.at[1]);

  all.forEach((h, idx) => { h.rank = idx + 1; });

  const byKind = {};
  for (const k of KIND_ORDER) {
    const cnt = all.filter((h) => h.kind === k).length;
    if (cnt > 0) byKind[k] = cnt;
  }

  let list;
  if (kind) {
    const filtered = all.filter((h) => h.kind === kind || h.problems.some((p) => p.kind === kind));
    const lim = top !== null ? top : 10;
    list = lim > 0 ? filtered.slice(0, lim) : filtered;
  } else if (opts.grouped === false) {
    const lim = top !== null ? top : 10;
    list = lim > 0 ? all.slice(0, lim) : all;
  } else {
    // 分类显示：第 1 级（DRC、未布通）全部排最前；其余每类按优先级取最差的 perKind（默认 3）处
    const grouped = [];
    const seen = new Set();
    for (const h of all) {
      if (h.tier === 1) {
        grouped.push(h);
        seen.add(h.rank);
      }
    }
    for (const k of KIND_ORDER) {
      if (HOTSPOT_KINDS[k].tier === 1) continue;
      let taken = 0;
      for (const h of all) {
        if (seen.has(h.rank) || h.kind !== k) continue;
        grouped.push(h);
        seen.add(h.rank);
        taken += 1;
        if (taken >= perKind) break;
      }
    }
    list = top !== null && top > 0 ? grouped.slice(0, top) : grouped;
  }

  return {
    routesHash: rHash,
    total: all.length,
    shown: list.length,
    kind,
    byKind,
    hotspots: list,
    all
  };
}

/** 格式化最差位置清单（给模型和人看）。 */
export function formatHotspots(res) {
  const hashTag = res.routesHash ? `routesHash ${res.routesHash}` : '';
  if (!res.total) return `最差位置清单${hashTag ? `（${hashTag}）` : ''}：未发现需要优先修改的问题。`;
  const kindEntries = Object.entries(res.byKind || {});
  const summary = kindEntries.map(([k, n]) => `${HOTSPOT_KINDS[k]?.label || k}(${k}) ${n}`).join('、');
  const filterNote = res.kind ? `，筛选类别 ${HOTSPOT_KINDS[res.kind]?.label || res.kind}(${res.kind})` : '，按类显示';
  const lines = [
    `最差位置清单（${hashTag ? `${hashTag}，` : ''}共 ${res.total} 处，显示 ${res.shown} 处${filterNote}）：`,
    `分类统计：${summary || '无'}`
  ];
  if (!res.hotspots.length) {
    lines.push('  （该筛选条件下无匹配项）');
    return lines.join('\n');
  }
  let curGroup = null;
  for (const h of res.hotspots) {
    if (!res.kind) {
      const grpKey = h.tier === 1 ? 'tier1' : h.kind;
      if (grpKey !== curGroup) {
        curGroup = grpKey;
        const grpTitle = h.tier === 1
          ? `【第1级·能不能用】`
          : `【第${h.tier}级·${HOTSPOT_KINDS[h.kind]?.label || h.kind}(${h.kind})，共 ${res.byKind[h.kind] || 0} 处，显示最差】`;
        lines.push(grpTitle);
      }
    }
    const elemStr = h.elements.length
      ? h.elements.map((e) => `${e.id}(${e.net || '无网'},层${e.layer || '双'},${e.source})`).join('、')
      : (h.net ? `网络 ${h.net}` : '—');
    const probStr = h.problems.map((p) => `${p.title}：${p.metric}`).join('；');
    lines.push(`  #${h.rank} [第${h.tier}级·${h.tierName}] ${h.cell} (${h.at[0]}, ${h.at[1]}) | ${probStr}`);
    lines.push(`      元素：${elemStr}${h.authorWarning ? ` ⚠ ${h.authorWarning}` : ''}`);
    for (const p of h.problems) lines.push(`      详情：${p.detail}`);
  }
  return lines.join('\n');
}
