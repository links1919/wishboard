// wish route 的总流程：
//   1. 找出每个网络的“岛”（同网络、铜相接触的焊盘、走线、过孔连成一组；过孔和通孔焊盘连通两层）；只连还没连通的部分；
//   2. 布线顺序：电源网络（线宽从大到小）→ sensitiveNets → 其余（估计长度从短到长），同类按网络名，确定、可复现；
//   3. 每个网络：从已连好的树出发，A* 连到最近的一个岛，直到只剩一个岛；每连一段就做后处理（拉直、去多余过孔）；
//   4. 布不通：用“允许穿过工具走线、代价很高”的方式再搜一次，找出挡路的网络，拆掉它们的工具走线，先布这个网络再重布被拆的，
//      最多 maxRipup 轮；模型写的走线和块模板里的走线是固定障碍，不拆；
//   5. 复核：每段工具走线、每个工具过孔都用 querySegment 按真实几何检查（间距、板边、禁布区），不通过的网络整网退回；
//   6. GND 扇出过孔（fanout.js）；
//   7. 再跑一遍 drc-lite 和连通性；布不通的网络做失败诊断（diagnose.js），给出 2～4 个可以照做的修改。
import crypto from 'node:crypto';
import * as G from '../geom/index.js';
import { shapeDistance, shareLayer } from '../drc-lite/geometry.js';
import { runDrcLite, connectivity } from '../drc-lite/check.js';
import { declaredWidth, ipcWidthMil } from '../metrics/widths.js';
import { sensitiveNetsOf } from '../lint/signal.js';
import { buildContext } from '../lint/context.js';
import { inspectTeeJunctions } from '../lint/routing-beauty.js';
import { InputError } from '../lint/load.js';
import { Space } from './space.js';
import { search } from './astar.js';
import { buildPieces } from './post.js';
import { resolveParams, ROUTER_VERSION } from './params.js';
import { fanoutGround } from './fanout.js';
import { diagnose } from './diagnose.js';
import { explainNet, parseSketch } from './explain.js';
import { optimizeRoutes } from './optimize.js';
import { stitchVias } from '../floorplan/expand.js';
import { resolveProvenance, buildProvenance, isManualSource, routesHash } from './provenance.js';
import { trackId, viaId } from './ref.js';
import { measureRouting, compactRoutingMetrics } from '../metrics/routing.js';
import { findHotspots } from './hotspots.js';

const clone = (v) => JSON.parse(JSON.stringify(v));
const r1 = (v) => Math.round(v * 10) / 10;
const r3 = (v) => Math.round(v * 1000) / 1000;
const padLabel = (o) => `${o.ref}.${o.num}`;
const byName = (a, b) => a.localeCompare(b, 'en', { numeric: true });

/** 按 "a.b.c" 设置字段（中间的对象不存在就建；数字键可以写数组下标，例如 pcb.place.R2.1）。 */
export function setPath(obj, dotted, value) {
  const keys = dotted.split('.');
  let o = obj;
  for (const k of keys.slice(0, -1)) {
    if (!o[k] || typeof o[k] !== 'object') o[k] = {};
    o = o[k];
  }
  o[keys[keys.length - 1]] = value;
  return obj;
}

/**
 * 把同一网络的铜分成岛（只保留含焊盘的岛），按焊盘数从多到少、再按第一个焊盘名排序。
 * @param {object[]} copper drc-lite 障碍物格式
 */
export function islandsOf(copper) {
  const parent = copper.map((_, i) => i);
  const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  for (let i = 0; i < copper.length; i += 1) {
    for (let j = i + 1; j < copper.length; j += 1) {
      if (!shareLayer(copper[i], copper[j])) continue;
      if (shapeDistance(copper[i].shape, copper[j].shape) <= 0.01) { const a = find(i); const b = find(j); if (a !== b) parent[a] = b; }
    }
  }
  const groups = new Map();
  copper.forEach((o, i) => { const r = find(i); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(o); });
  const list = [...groups.values()].filter((g) => g.some((o) => o.kind === 'pad'));
  const key = (g) => g.filter((o) => o.kind === 'pad').map(padLabel).sort(byName);
  list.sort((a, b) => key(b).length - key(a).length || byName(key(a)[0], key(b)[0]));
  return list;
}

/** 岛的说明：焊盘，以及落在这个岛上的“实例.端口”锚点。 */
export function islandText(S, island) {
  const pads = island.filter((o) => o.kind === 'pad').map(padLabel).sort(byName);
  const anchors = (S.design.meta && S.design.meta.wishboard && S.design.meta.wishboard.anchors) || {};
  const ports = Object.entries(anchors).filter(([, at]) => island.some((o) => o.kind !== 'pad' && G.pointSegDist(at, o.shape.a || o.shape.c, o.shape.b || o.shape.c) <= (o.shape.w || 2 * (o.shape.r || 0)) / 2 + 0.5)).map(([k]) => k).sort();
  return { pads, ports, text: `${ports.length ? `${ports.join('、')}（` : ''}${pads.slice(0, 6).join('、')}${pads.length > 6 ? ` 等 ${pads.length} 个焊盘` : ''}${ports.length ? '）' : ''}` };
}

function netInfo(S, net, o) {
  const dw = declaredWidth(S.design, net);
  const w = dw ? dw.width : Number(S.rules.trackWidth);
  const cur = S.ctx.currentOf(net);
  const mA = cur ? cur.mA : 0;
  const need = mA ? Math.ceil(ipcWidthMil(mA / 1000) - 1e-9) : 0;
  const wn = Math.max(Number(S.rules.trackWidth), need);
  const lay = o.layers && Array.isArray(o.layers[net]) ? o.layers[net].map(Number).filter((l) => l === 1 || l === 2) : [1, 2];
  const baseVia = mA >= 500 ? S.p.cost.viaHighCurrent : S.p.cost.via;
  const isSens = o.sensitive.has(net);
  const isPower = o.power.has(net);
  const baseTee = S.isGround(net) ? 0 : (isPower ? S.p.cost.teePower : S.p.cost.tee);
  const teeCost = isSens ? baseTee / S.p.cost.sensitiveWeight : baseTee;
  return {
    net, w, wn: wn < w ? wn : null, mA, power: isPower, sensitive: isSens, layers: lay.length ? [...new Set(lay)].sort() : [1, 2],
    viaCost: isSens ? baseVia / S.p.cost.sensitiveWeight : baseVia, teeCost, own: S.ownBlocks(net), ownConn: S.ownConnectors(net)
  };
}

/** 网络 net 的焊盘中心的半周长（估计长度）。 */
function hpwl(S, net) {
  const pts = S.ctx.pads.filter((p) => p.net === net).map((p) => p.at);
  if (!pts.length) return 0;
  const r = G.rectOfPoints(pts);
  return (r.x2 - r.x1) + (r.y2 - r.y1);
}

/** 从树出发连一个岛。 */
function connect(S, info, pending, mode, neckAll, avoid = null) {
  const net = info.net;
  const copper = S.netCopper(net, S.copperObs(net, pending));
  const groups = islandsOf(copper);
  if (groups.length < 2) return { done: true };
  const tree = groups[0]; const rest = groups.slice(1);
  const arms = S.arms(copper);
  const base = { net, w: info.w, wn: info.wn, layers: info.layers, arms, neckAll, teeCost: info.teeCost };
  const sources = S.terminals(tree, { ...base, role: 'source' });
  const targets = new Map();
  const boxes = [];
  rest.forEach((isl, k) => {
    let box = null;
    for (const t of S.terminals(isl, { ...base, role: 'target' })) {
      const key = `${t.L}:${t.c}`;
      if (!targets.has(key) || t.cost < targets.get(key).cost - 1e-9) {
        targets.set(key, { mask: t.mask, cost: t.cost, stub: t.stub, pad: t.pad, island: k });
      }
      const [i, j] = S.grid.ij(t.c);
      box = box ? { i1: Math.min(box.i1, i), i2: Math.max(box.i2, i), j1: Math.min(box.j1, j), j2: Math.max(box.j2, j) } : { i1: i, i2: i, j1: j, j2: j };
    }
    if (box) boxes.push(box);
  });
  if (!sources.length || !targets.size) return { ok: false, reason: !sources.length ? 'no-source' : 'no-target', tree, rest };
  const P = {
    net, code: S.codeOf(net), ground: S.isGround(net), w: info.w, layers: info.layers, allowVia: info.layers.length > 1,
    viaCost: info.viaCost, sensitive: info.sensitive, own: info.own, ownConn: info.ownConn, sources, targets, boxes, mode, diagMax: S.p.diagMax, avoid
  };
  const res = search(S, P);
  if (!res.ok) return { ok: false, reason: res.aborted ? 'limit' : 'blocked', tree, rest, expanded: res.expanded };
  const sameNetByLayer = { 1: [], 2: [] };
  for (const o of copper) if (o.kind === 'track' && sameNetByLayer[o.layers[0]]) sameNetByLayer[o.layers[0]].push([o.shape.a, o.shape.b]);
  const pieces = buildPieces(S, P, res, { sameNetByLayer });
  return { ok: true, pieces, island: res.target.island, tree, rest, cost: res.cost, expanded: res.expanded };
}

/** 布一个网络（全有或全无）。 */
function routeNet(S, info, mode, avoid = null) {
  const pending = { tracks: [], vias: [] };
  const necks = [];
  const conns = [];
  const diagExceptions = [];
  let expanded = 0;
  for (let guard = 0; guard < 500; guard += 1) {
    let r = connect(S, info, pending, mode, false, avoid);
    if (r.done) return { ok: true, pending, necks, conns, diagExceptions, already: conns.length === 0, expanded };
    if (!r.ok && (info.wn || mode === 'strict')) {
      expanded += r.expanded || 0;
      r = connect(S, info, pending, mode, true, avoid);
    }
    expanded += r.expanded || 0;
    if (!r.ok) return { ok: false, pending, necks, conns, diagExceptions, reason: r.reason, expanded };
    pending.tracks.push(...r.pieces.tracks);
    pending.vias.push(...r.pieces.vias);
    necks.push(...r.pieces.necks.map((n) => ({ net: info.net, ...n })));
    diagExceptions.push(...(r.pieces.diagExceptions || []));
    const man = G.manhattan(r.pieces.start, r.pieces.end);
    conns.push({ from: r.pieces.start, to: r.pieces.end, length: r.pieces.length, vias: r.pieces.vias.length, manhattan: r1(man), ratio: man > 1e-9 ? r3(r.pieces.length / man) : null });
  }
  return { ok: false, pending, necks, conns, diagExceptions, reason: 'loop', expanded };
}

/** 软搜索的走线压到了哪些网络的工具铜（拆线重布的候选）。 */
function blockersOf(S, net, pending) {
  const hit = new Set();
  for (const t of pending.tracks) {
    for (let i = 1; i < t.points.length; i += 1) {
      for (const v of S.check(net, t.layer, t.points[i - 1], t.points[i], t.width)) if (v.obstacle.auto && v.obstacle.net !== net) hit.add(v.obstacle.net);
    }
  }
  for (const v of pending.vias) for (const x of S.checkVia(net, v.at)) if (x.obstacle.auto && x.obstacle.net !== net) hit.add(x.obstacle.net);
  return [...hit].sort(byName);
}

/** 复核一个网络的工具铜：返回违规说明（空数组表示通过）。 */
function verifyNet(S, net) {
  const cu = S.auto.get(net);
  if (!cu) return [];
  const bad = [];
  for (const t of cu.tracks) {
    for (let i = 1; i < t.points.length; i += 1) {
      for (const v of S.check(net, t.layer, t.points[i - 1], t.points[i], t.width)) {
        bad.push(`层 ${t.layer} (${t.points[i - 1].join(', ')})→(${t.points[i].join(', ')}) 宽 ${t.width}：离 ${v.obstacle.id}${v.obstacle.net ? `（${v.obstacle.net}）` : ''} ${r1(v.distance)} mil`);
      }
    }
  }
  for (const v of cu.vias) for (const x of S.checkVia(net, v.at)) bad.push(`过孔 (${v.at.join(', ')})：离 ${x.obstacle.id}${x.obstacle.net ? `（${x.obstacle.net}）` : ''} ${r1(x.distance)} mil`);
  return bad;
}

/** 输出设计里的 90° 及更小拐角（只数至少一条臂是工具走线的拐点；拐点在同网络焊盘里的豁免）。 */
function sharpCorners(design, pads, autoFrom) {
  const tracks = design.pcb.tracks || [];
  const S0 = new Map();
  tracks.forEach((t, ti) => {
    for (let i = 1; i < t.points.length; i += 1) {
      const a = t.points[i - 1]; const b = t.points[i];
      if (G.dist(a, b) < 1e-9) continue;
      for (const [p, q] of [[a, b], [b, a]]) {
        const k = `${t.net}|${t.layer}|${p[0].toFixed(3)},${p[1].toFixed(3)}`;
        if (!S0.has(k)) S0.set(k, []);
        S0.get(k).push({ p, q, net: t.net, layer: t.layer, auto: ti >= autoFrom });
      }
    }
  });
  let n = 0;
  for (const arms of S0.values()) {
    if (arms.length !== 2 || !arms.some((a) => a.auto)) continue;
    const ang = G.cornerAngle(arms[0].q, arms[0].p, arms[1].q);
    if (ang === null || ang > 91) continue;
    const [net, layer] = [arms[0].net, arms[0].layer];
    if (pads.some((p) => p.net === net && p.layers.includes(layer) && G.pointInRect(arms[0].p, p.rect, 0.01))) continue;
    n += 1;
  }
  return n;
}

/**
 * 单独运行（没有流水线）时怎么试一个修改：design.json 的器件位置、每个网络允许的层，可以直接改一份再布一次；
 * floorplan.json 的修改要重新展开，单独运行时做不了，返回 null（选项标“未试过”）。
 */
function standaloneTry(design, geometry, opts) {
  return (edit) => {
    if (!edit) return null;
    if (edit.file === 'design.json') {
      const d2 = setPath(clone(design), edit.path, edit.value);
      const r2 = routeDesign(d2, geometry, { ...opts, diagnose: false, optimize: false, tryOption: null });
      return r2.ok ? { ok: true } : { ok: false, why: `仍有 ${r2.report.failures.map((f) => f.net).join('、')} 布不通` };
    }
    if (edit.file === 'options' && edit.path.startsWith('layers.')) {
      const layers = { ...(opts.layers || {}), [edit.path.slice(7)]: edit.value };
      const r2 = routeDesign(design, geometry, { ...opts, layers, diagnose: false, optimize: false, tryOption: null });
      return r2.ok ? { ok: true } : { ok: false, why: `仍有 ${r2.report.failures.map((f) => f.net).join('、')} 布不通` };
    }
    return null;
  };
}

/**
 * 给设计布线。不修改输入。
 * @param {object} design design.json
 * @param {object} geometry geometry.json
 * @param {object} [opts]
 * @param {boolean} [opts.stripTracks] 先删掉全部走线和过孔，只保留器件位置（完全落在同网络焊盘里的导热过孔保留）
 * @param {string[]} [opts.nets] 只布这些网络
 * @param {Object<string, number[]>} [opts.layers] 每个网络允许的层（默认 [1, 2]）
 * @param {boolean} [opts.fanout] 打 GND 扇出过孔（默认 true）
 * @param {boolean} [opts.stitch] 布线、扇出之后补 GND 缝合过孔（只在声明了地铺铜时；默认 false。单独运行的 wish route 默认打开，
 *   流水线不用它：第 7 步按 routes.json 重新展开以后再补，与 L1 的第 6 步是同一个函数）
 * @param {object} [opts.params] 覆盖 params.js 的默认值（grid、maxRipup、cost…）
 * @param {object} [opts.floorplan] 平面布局（失败报告里的“移动实例”“加大板子”选项要用）
 * @param {object} [opts.spec] 规格（板子尺寸上限）
 * @param {'pipeline'|'standalone'} [opts.context] 失败报告的兜底选项按场合写
 * @param {(edit: {file, path, value}) => {ok: boolean, why?: string}} [opts.tryOption] 试一个修改能不能布通（流水线提供）
 * @param {boolean} [opts.diagnose] false：不做失败诊断（tryOption 里嵌套布线时用）
 * @param {boolean} [opts.allowLargeBoard] 取消 100 × 100 mm 的板子尺寸上限（只给规模压力测试 tools/bench-scale.js 用，默认关）
 * @param {(e: {pass, net, done, total, ok, ripRounds, expanded}) => void} [opts.onProgress] 每布完一个网络调用一次（规模压力测试用来在超时时报告进度）
 */
export function routeDesign(design, geometry, opts = {}) {
  const t0 = Date.now();
  if (!geometry) throw new InputError('wish route 需要 geometry.json（焊盘几何）');
  const p = resolveParams(opts.params);
  if (!(p.grid > 0) || p.grid > 50) throw new InputError(`--grid 要在 0～50 mil 之间，收到 ${p.grid}`);
  const d = clone(design);
  d.pcb = d.pcb || {};
  d.pcb.tracks = Array.isArray(d.pcb.tracks) ? d.pcb.tracks : [];
  d.pcb.vias = Array.isArray(d.pcb.vias) ? d.pcb.vias : [];
  const notes = [];
  // 逐条核对来源指纹（任务 04d1 第 4 节）：只替换 tool 走线，手动走线（model / author）作为固定障碍保留，除非 --release 或 --strip-tracks 放开
  const prov = resolveProvenance(d);
  for (const w of prov.warnings) notes.push(w);
  const prev = d.meta && d.meta.wishboard && d.meta.wishboard.routing && d.meta.wishboard.routing.auto;
  const tdKey = (td) => `${td.net}|${Number(td.layer) === 2 ? 2 : 1}|${r1(Number(td.at[0])).toFixed(1)},${r1(Number(td.at[1])).toFixed(1)}`;
  const releaseSet = new Set(Array.isArray(opts.release) ? opts.release.filter(Boolean) : []);
  const releasedManual = [];
  let keptTrackSources = [];
  let keptViaSources = [];

  if (!opts.stripTracks) {
    const keptT = [];
    const keptTSrc = [];
    let removedToolT = 0;
    d.pcb.tracks.forEach((t, ti) => {
      const src = prov.tracks[ti] || 'author';
      if (src === 'tool' && !opts.keepToolTracks) { removedToolT += 1; return; }
      if (isManualSource(src) && releaseSet.has(t.net)) {
        releasedManual.push({ kind: 'track', id: trackId(ti), net: t.net || null, source: src });
        return;
      }
      keptT.push(t);
      keptTSrc.push(src);
    });
    const keptV = [];
    const keptVSrc = [];
    let removedToolV = 0;
    d.pcb.vias.forEach((v, vi) => {
      const src = prov.vias[vi] || 'author';
      if (src === 'tool' && !opts.keepToolTracks) { removedToolV += 1; return; }
      if (isManualSource(src) && releaseSet.has(v.net)) {
        releasedManual.push({ kind: 'via', id: viaId(vi), net: v.net || null, source: src });
        return;
      }
      keptV.push(v);
      keptVSrc.push(src);
    });
    d.pcb.tracks = keptT;
    d.pcb.vias = keptV;
    keptTrackSources = keptTSrc;
    keptViaSources = keptVSrc;
    if ((removedToolT > 0 || removedToolV > 0) && prev && Array.isArray(prev.teardrops) && prev.teardrops.length && d.meta && d.meta.layout && Array.isArray(d.meta.layout.teardrops)) {
      const drop = new Set(prev.teardrops);
      d.meta.layout.teardrops = d.meta.layout.teardrops.filter((td) => !drop.has(tdKey(td)));
    }
    if (removedToolT > 0 || removedToolV > 0) {
      notes.push(`去掉上次工具生成的 ${removedToolT} 条走线、${removedToolV} 个过孔后重布`);
    }
    if (releasedManual.length) {
      notes.push(`--release 放开了 ${releasedManual.length} 条手动走线/过孔：${releasedManual.map((m) => `${m.id}(${m.net},${m.source})`).join('、')}`);
    }
  } else {
    // 完全落在同网络焊盘里的过孔（外露焊盘的导热过孔）属于封装和散热设计，不算走线，保留
    const pads = buildContext({ design: d, geometry }).pads;
    const inPad = (v) => {
      const r = (Number(v.diameter) || p.via.diameter) / 2;
      return Array.isArray(v.at) && pads.some((q) => q.net && q.net === v.net && G.pointInRect(v.at, q.rect, -r));
    };
    d.pcb.tracks.forEach((t, ti) => {
      const src = prov.tracks[ti] || 'author';
      if (isManualSource(src)) releasedManual.push({ kind: 'track', id: trackId(ti), net: t.net || null, source: src });
    });
    const keep = [];
    const keepSrc = [];
    d.pcb.vias.forEach((v, vi) => {
      const src = prov.vias[vi] || 'author';
      if (inPad(v)) { keep.push(v); keepSrc.push(src); }
      else if (isManualSource(src)) releasedManual.push({ kind: 'via', id: viaId(vi), net: v.net || null, source: src });
    });
    notes.push(`--strip-tracks：删掉 ${d.pcb.tracks.length} 条走线、${d.pcb.vias.length - keep.length} 个过孔，只保留器件位置`
      + (keep.length ? `；保留 ${keep.length} 个完全落在同网络焊盘里的过孔（导热过孔属于封装和散热设计，不算走线）` : ''));
    d.pcb.tracks = []; d.pcb.vias = keep;
    keptTrackSources = [];
    keptViaSources = keepSrc;
    if (d.meta && d.meta.layout && Array.isArray(d.meta.layout.teardrops)) delete d.meta.layout.teardrops;
  }
  if (d.meta && d.meta.wishboard) delete d.meta.wishboard.routing;
  if (d.pcb.tracks.length || d.pcb.vias.length) {
    d.meta = d.meta || {};
    d.meta.wishboard = d.meta.wishboard || {};
    d.meta.wishboard.routing = { provenance: buildProvenance(d.pcb.tracks, d.pcb.vias, keptTrackSources, keptViaSources) };
  }
  const W = Number(d.board && d.board.width) || 0; const H = Number(d.board && d.board.height) || 0;
  if (!(W > 0 && H > 0)) throw new InputError('design.json 没有板框尺寸（board.width、board.height）');
  if (!opts.allowLargeBoard && (W > 3937.1 || H > 3937.1)) throw new InputError(`wish route 只处理 100 × 100 mm 以内的板子，这块是 ${r1(G.mil2mm(W))} × ${r1(G.mil2mm(H))} mm`);
  if (Number(d.board.layers || 2) !== 2) throw new InputError(`wish route 只处理两层板，这块是 ${d.board.layers} 层`);
  // 若设计在 meta.layout 中覆盖了 diagMax（且调用方未在 opts.params 中显式覆盖），布线器自动采用该上限
  if (!(opts.params && opts.params.diagMax !== undefined)) {
    const lay = d.meta && d.meta.layout;
    const dm = lay && (Number(lay.diagMax) > 0 ? Number(lay.diagMax) : (Number(lay.diagMax_mil) > 0 ? Number(lay.diagMax_mil) : null));
    if (dm) p.diagMax = dm;
  }
  const inputHash = crypto.createHash('sha256').update(JSON.stringify({ d, geometry, p, nets: opts.nets || null, layers: opts.layers || null, fanout: opts.fanout !== false, stitch: !!opts.stitch, optimize: opts.optimize !== false })).digest('hex').slice(0, 16);

  const S = new Space(d, geometry, p);
  const ctx = S.ctx;
  const baseTracks = d.pcb.tracks.length; const baseVias = d.pcb.vias.length;
  const pourNets = new Set(ctx.layout.pours.map((x) => x.net));
  const padNets = [...new Set(ctx.pads.map((x) => x.net).filter(Boolean))].sort(byName);
  let nets = padNets.filter((n) => !S.isGround(n) && !pourNets.has(n) && ctx.pads.filter((x) => x.net === n).length >= 2);
  const skipped = padNets.filter((n) => !nets.includes(n)).map((n) => ({ net: n, why: S.isGround(n) ? '地网络：不走线，靠两面地铜（meta.layout.pours）连通，布线器只打扇出过孔' : pourNets.has(n) ? '声明了铺铜（meta.layout.pours）' : '只有一个焊盘' }));
  if (opts.nets && opts.nets.length) {
    const unknown = opts.nets.filter((n) => !padNets.includes(n));
    if (unknown.length) throw new InputError(`--nets 里的网络在设计中不存在：${unknown.join('、')}；有：${padNets.join('、')}`);
    const notRoutable = opts.nets.filter((n) => !nets.includes(n));
    if (notRoutable.length) notes.push(`这些网络不走线：${notRoutable.join('、')}（地网络或声明了铺铜）`);
    nets = nets.filter((n) => opts.nets.includes(n));
  }
  const explainNetName = opts.explain ? String(opts.explain).trim() : null;
  if (opts.sketch && !explainNetName) throw new InputError('--sketch 需要配合 --explain <网络名> 使用');
  if (explainNetName && !padNets.includes(explainNetName)) {
    throw new InputError(`--explain 指定的网络在设计中不存在：${explainNetName}；有：${padNets.join('、')}`);
  }
  const parsedSketch = opts.sketch
    ? (Array.isArray(opts.sketch) ? opts.sketch : parseSketch(opts.sketch))
    : null;
  const trackW = Number(S.rules.trackWidth);
  const power = new Set([
    ...ctx.powerUp,
    ...ctx.layout.powerPaths.map((x) => x.net),
    ...nets.filter((n) => { const dw = declaredWidth(S.design, n); return dw && dw.width > trackW; })
  ].filter((n) => !S.isGround(n)));
  const sens = new Set(sensitiveNetsOf(ctx).nets);
  const info = new Map(nets.map((n) => [n, netInfo(S, n, { layers: opts.layers, power, sensitive: sens })]));
  const ordered = [
    ...nets.filter((n) => info.get(n).power).sort((a, b) => info.get(b).w - info.get(a).w || byName(a, b)),
    ...nets.filter((n) => !info.get(n).power && info.get(n).sensitive).sort(byName),
    ...nets.filter((n) => !info.get(n).power && !info.get(n).sensitive).sort((a, b) => hpwl(S, a) - hpwl(S, b) || byName(a, b))
  ];
  const rank = new Map(ordered.map((n, i) => [n, i]));

  // ---------------------------------------------------------------- 布线与拆线重布
  // 拆线重布按“事务”做：软搜索找出挡路的网络 → 拆掉它们 → 先布这个网络 → 再按原顺序重布被拆的网络；
  // 其中任何一个布不通就整体撤销，恢复拆之前的状态。所以拆线重布只会让结果变好，不会兜圈子越拆越差。
  const results = new Map();
  const ripups = [];
  const ripCount = new Map();
  const reverted = new Set();
  let rounds = 0;
  let expanded = 0;
  const place = (net, r) => {
    if (r.pending.tracks.length || r.pending.vias.length) S.commit(net, r.pending);
    results.set(net, { status: r.already ? 'already' : 'routed', conns: r.conns, necks: r.necks, diagExceptions: r.diagExceptions || [] });
  };
  const tryStrict = (net) => {
    S.uncommit(net);
    const r = routeNet(S, info.get(net), 'strict');
    expanded += r.expanded;
    if (r.ok) place(net, r);
    return r;
  };
  const snapshot = () => ({ auto: new Map([...S.auto].map(([n, cu]) => [n, { tracks: [...cu.tracks], vias: [...cu.vias] }])), results: new Map(results) });
  const restore = (snap) => {
    S.auto = snap.auto; S.invalidateObs(); S._paintCache.clear(); S.rebuildLive();
    results.clear(); for (const [k, v] of snap.results) results.set(k, v);
  };
  const ripWithBlockers = (net, blockers, depth = 0, priority = [net]) => {
    const prio = [...new Set(priority)].filter((x) => x === net || (results.has(x) && results.get(x).status === 'routed'));
    const prioSet = new Set(prio);
    const sorted = [...new Set(blockers)].filter((b) => b !== net && results.has(b) && results.get(b).status === 'routed').sort((a, b) => rank.get(a) - rank.get(b));
    if (!sorted.length || rounds >= p.maxRipup) return false;
    const order = [...prio, ...sorted.filter((b) => !prioSet.has(b))];
    const sig = order.join(',');
    if (reverted.has(sig)) return false; // 同样的拆法与顺序已经撤销过一次
    reverted.add(sig);
    rounds += 1;
    const snap = snapshot();
    for (const b of sorted) { S.uncommit(b); results.delete(b); }
    for (let oi = 0; oi < order.length; oi += 1) {
      const n = order[oi];
      const r = tryStrict(n);
      if (!r.ok) {
        // 若某个被拆网络重布时又被别的已布网络挡住（避开本轮已先布好的网络），把它的挡路网络也并入拆线组，并把 n 排到挡路网络前面再试（最多扩 2 层，受 reverted 保护不兜圈）
        let extra = [];
        if (depth < 2 && oi > 0 && rounds < p.maxRipup) {
          const track = new Set();
          const via = new Set();
          for (let k = 0; k < oi; k += 1) {
            const av = S.avoidSetsFor(order[k], info.get(n).w);
            if (!av) continue;
            for (const c of av.track) track.add(c);
            for (const c of av.via) via.add(c);
          }
          const softN = routeNet(S, info.get(n), 'soft', { track, via });
          expanded += softN.expanded;
          if (softN.ok) {
            extra = blockersOf(S, n, softN.pending).filter((b) => b !== net && !sorted.includes(b) && results.has(b) && results.get(b).status === 'routed');
          }
        }
        restore(snap);
        ripups.push({ round: rounds, net, ripped: sorted, ok: false, why: n === net ? `拆掉以后 ${net} 仍布不通` : `${n} 重布不通，已撤销` });
        if (extra.length && ripWithBlockers(net, [...sorted, ...extra], depth + 1, [...prio, n])) return true;
        return false;
      }
    }
    for (const b of sorted) ripCount.set(b, (ripCount.get(b) || 0) + 1);
    ripups.push({ round: rounds, net, ripped: sorted, ok: true });
    return true;
  };
  const ripTransaction = (net) => {
    const soft = routeNet(S, info.get(net), 'soft');
    expanded += soft.expanded;
    if (!soft.ok) return false;
    const blockers = blockersOf(S, net, soft.pending);
    return ripWithBlockers(net, blockers, 0);
  };
  for (let pass = 0; pass < 2; pass += 1) {
    // 第二遍只重试第一遍失败的网络（后面的网络拆线重布以后，通道可能已经让出来）
    const list = pass === 0 ? ordered : ordered.filter((n) => results.get(n) && results.get(n).status === 'failed');
    for (const [li, net] of list.entries()) {
      const r = tryStrict(net);
      const done = () => { if (opts.onProgress) opts.onProgress({ pass, net, done: li + 1, total: list.length, ok: results.get(net) ? results.get(net).status !== 'failed' : r.ok, ripRounds: rounds, expanded }); };
      if (r.ok) { done(); continue; }
      if (rounds < p.maxRipup && ripTransaction(net)) { done(); continue; }
      results.set(net, { status: 'failed', reason: r.reason, conns: [], necks: [] });
      done();
    }
  }

  // ---------------------------------------------------------------- 布完再优化（优化轮，在 GND 扇出和缝合过孔之前）
  const allRoutedOk = ordered.every((n) => results.get(n) && results.get(n).status !== 'failed');
  const optimization = (opts.optimize !== false && allRoutedOk && p.maxOptRounds > 0)
    ? optimizeRoutes(S, { ordered, info, results, islandsOf, maxRounds: p.maxOptRounds })
    : { rounds: [], totalImprovements: 0, viasSaved: 0, costSaved: 0, expanded: 0 };
  expanded += optimization.expanded;

  // ---------------------------------------------------------------- 复核
  const rejected = [];
  let segs = 0; let viasChecked = 0;
  for (const net of ordered) {
    const cu = S.auto.get(net);
    if (!cu) continue;
    segs += cu.tracks.reduce((a, t) => a + t.points.length - 1, 0);
    viasChecked += cu.vias.length;
    const bad = verifyNet(S, net);
    if (bad.length) {
      S.uncommit(net);
      results.set(net, { status: 'failed', reason: 'verify', conns: [], necks: [], verify: bad.slice(0, 8) });
      rejected.push({ net, reasons: bad.slice(0, 8) });
    }
  }
  for (const net of ordered) {
    if (results.get(net).status !== 'routed') continue;
    if (islandsOf(S.netCopper(net)).length > 1) {
      S.uncommit(net);
      results.set(net, { status: 'failed', reason: 'verify', conns: [], necks: [], verify: ['连通性复核：布完仍不连通'] });
      rejected.push({ net, reasons: ['连通性复核：布完仍不连通'] });
    }
  }

  // ---------------------------------------------------------------- --explain（在 GND 扇出前分析信号布线代价）
  const explain = explainNetName
    ? explainNet(S, info.get(explainNetName) || netInfo(S, explainNetName, { layers: opts.layers, power, sensitive: sens }), { sketch: parsedSketch })
    : null;

  // ---------------------------------------------------------------- GND 扇出
  const fan = opts.fanout === false ? { added: [], failed: [], skipped: true } : fanoutGround(S);

  // ---------------------------------------------------------------- 组装、再跑一遍 drc-lite
  const assemble = () => {
    const out = clone(d);
    const autoT = []; const autoV = [];
    const order = [...ordered, ...[...S.auto.keys()].filter((n) => !ordered.includes(n)).sort(byName)];
    for (const net of order) {
      const cu = S.auto.get(net);
      if (!cu) continue;
      for (const t of cu.tracks) autoT.push({ net, layer: t.layer, width: t.width, points: t.points.map((q) => [r3(q[0]), r3(q[1])]), kind: t.kind });
      for (const v of cu.vias) autoV.push({ net, at: [r3(v.at[0]), r3(v.at[1])], diameter: S.via.D, drill: S.via.drill, kind: v.kind });
    }
    out.pcb.tracks.push(...autoT.map(({ kind, ...t }) => t));
    out.pcb.vias.push(...autoV.map(({ kind, ...v }) => v));
    return { out, autoT, autoV };
  };
  let built = assemble();
  let drc = runDrcLite(built.out, geometry);
  const autoErr = (e) => {
    const nets2 = [];
    for (const lab of [e.a, e.b]) {
      const m = /^(track|via) (\d+)/.exec(lab || '');
      if (!m) continue;
      const idx = Number(m[2]);
      const isAuto = m[1] === 'track' ? idx >= baseTracks : idx >= baseVias;
      if (isAuto) nets2.push(m[1] === 'track' ? built.out.pcb.tracks[idx].net : built.out.pcb.vias[idx].net);
    }
    return nets2;
  };
  for (let guard = 0; guard < 20; guard += 1) {
    const hit = [...new Set(drc.errors.flatMap(autoErr))].sort(byName);
    if (!hit.length) break;
    for (const net of hit) {
      S.uncommit(net);
      if (results.has(net)) results.set(net, { status: 'failed', reason: 'verify', conns: [], necks: [], verify: ['drc-lite 复核不通过'] });
      rejected.push({ net, reasons: drc.errors.filter((e) => autoErr(e).includes(net)).slice(0, 5).map((e) => e.text) });
    }
    built = assemble();
    drc = runDrcLite(built.out, geometry);
  }

  // ---------------------------------------------------------------- 缝合过孔（单独运行时；声明了地铺铜才补）
  const groundPour = ctx.layout.pours.some((x) => S.isGround(x.net));
  let stitch = { added: 0, skipped: opts.stitch ? (groundPour ? null : '没有声明地铺铜（meta.layout.pours）') : '没有打开' };
  if (opts.stitch && !groundPour) notes.push('没有声明地铺铜（meta.layout.pours），不补 GND 缝合过孔');
  if (opts.stitch && groundPour) {
    const before = built.out.pcb.vias.length;
    stitchVias(built.out, geometry);
    // 补完再复核一次；万一有缝合过孔出错，去掉它（缝合过孔不影响连通）
    const bad = new Set();
    drc = runDrcLite(built.out, geometry);
    for (const e of drc.errors) for (const lab of [e.a, e.b]) { const m = /^via (\d+)/.exec(lab || ''); if (m && Number(m[1]) >= before) bad.add(Number(m[1])); }
    if (bad.size) {
      built.out.pcb.vias = built.out.pcb.vias.filter((_, i) => !bad.has(i));
      drc = runDrcLite(built.out, geometry);
    }
    const added = built.out.pcb.vias.slice(before);
    for (const v of added) built.autoV.push({ ...v, kind: 'stitch' });
    stitch = { added: added.length, dropped: bad.size, skipped: null };
  }
  const conn = connectivity(built.out, geometry);

  // ---------------------------------------------------------------- 失败诊断
  const failures = [];
  for (const net of ordered) {
    const r = results.get(net);
    if (r.status !== 'failed') continue;
    if (opts.diagnose === false) { failures.push({ net, reason: r.reason, islands: [], blockages: [], options: [], tried: [] }); continue; }
    failures.push(diagnose(S, info.get(net), {
      reason: r.reason, verify: r.verify, floorplan: opts.floorplan || null, spec: opts.spec || null, context: opts.context || 'standalone',
      infoOf: (n) => info.get(n) || null, tryOption: opts.tryOption !== undefined ? opts.tryOption : standaloneTry(design, geometry, opts)
    }));
    if (opts.explainFailures) failures.at(-1).explain = explainNet(S, info.get(net));
  }

  // ---------------------------------------------------------------- T 形接头泪滴声明（03g 第 3.4 节）
  const out = built.out;
  out.meta = out.meta || {};
  const finalCtx = buildContext({ design: out, geometry });
  const teeInfo = inspectTeeJunctions(finalCtx);
  const existingTeardrops = (out.meta.layout && Array.isArray(out.meta.layout.teardrops)) ? clone(out.meta.layout.teardrops) : [];
  const autoTeardrops = teeInfo.uncovered.map((t) => ({
    at: [r1(t.at[0]), r1(t.at[1])],
    net: t.net,
    layer: t.layer,
    trunkWidth: t.trunkWidth,
    branchWidth: t.branchWidth,
    note: '泪滴由任务 04 在客户端生成'
  }));
  const allTeardrops = [...existingTeardrops, ...autoTeardrops].sort((a, b) => byName(a.net, b.net)
    || Number(a.layer) - Number(b.layer) || Number(a.at[0]) - Number(b.at[0]) || Number(a.at[1]) - Number(b.at[1]));
  if (allTeardrops.length) {
    out.meta.layout = out.meta.layout || {};
    out.meta.layout.teardrops = allTeardrops;
  } else if (out.meta.layout && Array.isArray(out.meta.layout.teardrops) && !out.meta.layout.teardrops.length) {
    delete out.meta.layout.teardrops;
  }

  // ---------------------------------------------------------------- 统计与记录
  const netRows = ordered.map((net) => {
    const r = results.get(net);
    const cu = S.auto.get(net) || { tracks: [], vias: [] };
    const len = cu.tracks.reduce((a, t) => a + G.polylineLength(t.points), 0);
    const ratios = r.conns.map((c) => c.ratio).filter((x) => x !== null);
    return {
      net, status: r.status, width: info.get(net).w, layers: info.get(net).layers,
      connections: r.conns.length, length_mil: r1(len), vias: cu.vias.length,
      bottom_mil: r1(cu.tracks.filter((t) => t.layer === 2).reduce((a, t) => a + G.polylineLength(t.points), 0)),
      ratio_max: ratios.length ? Math.max(...ratios) : null, ripped: ripCount.get(net) || 0, ...(r.reason ? { reason: r.reason } : {})
    };
  });
  const detours = [];
  for (const net of ordered) for (const c of results.get(net).conns) if (c.ratio !== null && c.manhattan >= 150 && c.ratio > p.detourRatio + 1e-9) detours.push({ net, from: c.from, to: c.to, length: c.length, manhattan: c.manhattan, ratio: c.ratio, warn: c.ratio > p.detourWarn + 1e-9 });
  const necks = ordered.flatMap((n) => results.get(n).necks || []);
  const diagExceptions = [...ordered.flatMap((n) => results.get(n).diagExceptions || []), ...(fan.diagExceptions || [])];
  const autoFrom = baseTracks;
  const routedTracks = built.autoT.filter((t) => t.kind !== 'fanout');
  const stats = {
    nets_total: ordered.length,
    nets_routed: netRows.filter((x) => x.status === 'routed').length,
    nets_already: netRows.filter((x) => x.status === 'already').length,
    nets_failed: netRows.filter((x) => x.status === 'failed').length,
    tracks: built.autoT.length, vias: built.autoV.length,
    route_vias: built.autoV.filter((v) => v.kind !== 'fanout' && v.kind !== 'stitch').length,
    fanout_vias: built.autoV.filter((v) => v.kind === 'fanout').length,
    stitch_vias: built.autoV.filter((v) => v.kind === 'stitch').length,
    length_mil: r1(routedTracks.reduce((a, t) => a + G.polylineLength(t.points), 0)),
    corners_90: sharpCorners(out, S.ctx.pads, autoFrom),
    tees: teeInfo.tees.length,
    teardrops: allTeardrops.length,
    drc_errors: drc.errors.length,
    expansion_limit_hits: S.counters.limitHits,
    unconnected: conn.unconnected
  };
  const finalTrackSources = [...keptTrackSources, ...built.autoT.map(() => 'tool')];
  const finalViaSources = [...keptViaSources, ...built.autoV.map(() => 'tool')];
  const meta = {
    tool: 'wish route', version: ROUTER_VERSION, grid: p.grid, maxRipup: p.maxRipup, inputHash,
    order: ordered, ripups, nets: netRows, failed: netRows.filter((x) => x.status === 'failed').map((x) => x.net),
    necks, fanout: { added: fan.added.length, failed: fan.failed.map((x) => x.pads.join('+')) }, stitch: stitch.added,
    teardrops: allTeardrops.length,
    auto: {
      tracks: { from: baseTracks, count: built.autoT.length },
      vias: { from: baseVias, count: built.autoV.length },
      teardrops: autoTeardrops.map(tdKey)
    },
    provenance: buildProvenance(out.pcb.tracks, out.pcb.vias, finalTrackSources, finalViaSources),
    note: '耗时不写在这里（同样的输入要得到逐字节相同的输出），见 --report 或 reports/route.json'
  };
  out.meta = out.meta || {};
  out.meta.wishboard = out.meta.wishboard || {};
  out.meta.wishboard.routing = meta;
  if (out.pcb.tracks.length) out.pcb.mode = 'routed';
  let qualityMetrics = null;
  let hotspots = null;
  if (opts.diagnose !== false && opts.metrics !== false) {
    const fullM = measureRouting(out, geometry, { ctx: finalCtx, drc, conn, includePlanes: opts.includePlanes !== false, includeCongestion: false });
    qualityMetrics = compactRoutingMetrics(fullM);
    if (opts.hotspots !== false) {
      hotspots = findHotspots(out, geometry, { ctx: finalCtx, metrics: fullM }).hotspots;
    }
  }
  const outRoutesHash = routesHash(out);
  const elapsed = Date.now() - t0;
  const report = {
    schema: 'wishboard-route-report/1', version: ROUTER_VERSION, grid: p.grid, diagMax: p.diagMax, inputHash, routesHash: outRoutesHash, elapsed_ms: elapsed, expanded,
    ok: failures.length === 0, notes, skipped, order: ordered, stats, nets: netRows, ripups,
    releasedManual,
    optimization: { rounds: optimization.rounds, totalImprovements: optimization.totalImprovements, viasSaved: optimization.viasSaved, costSaved: optimization.costSaved },
    detours, necks, diagExceptions, teardrops: allTeardrops,
    fanout: fan, stitch, verify: { segments: segs, vias: viasChecked, rejected }, drc: { errors: drc.errors.length, byCode: drc.byCode, list: drc.errors.slice(0, 20).map((e) => e.text) },
    connectivity: { unconnected: conn.unconnected }, failures,
    ...(qualityMetrics ? { metrics: qualityMetrics } : {}),
    ...(hotspots ? { hotspots } : {}),
    ...(explain ? { explain } : {})
  };
  return { ok: failures.length === 0, design: out, autoTracks: built.autoT, autoVias: built.autoV, autoTeardrops, meta, report, space: S };
}
