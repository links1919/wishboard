// 布完后消除过孔（任务 04d2 第 3.4 节）：
//   所有网络布完后，逐个检查非地过孔（短跳线优先），在其他走线不动的前提下尝试单层重布；
//   同时用 compare 与“上一步”及“消除过孔前基线”比较：相对上一步必须“更好”，相对基线不能“更差”才采纳；
//   被拒绝的尝试记录键，同一处不重复尝试；带连接顺序（chains）的网络验证链拓扑未被破坏。
import * as G from '../geom/index.js';
import { buildContext } from '../lint/context.js';
import { measureRouting } from '../metrics/routing.js';
import { compareRouting } from '../metrics/compare.js';
import { verifyChainTopology } from './plan.js';
import { search } from './astar.js';
import { buildPieces } from './post.js';

const r1 = (v) => Math.round(v * 10) / 10;
const r3 = (v) => Math.round(v * 1000) / 1000;
const byName = (a, b) => a.localeCompare(b, 'en', { numeric: true });
const samePt = (a, b, tol = 1.5) => G.dist(a, b) <= tol;

/** 仅拆掉某短跳线对应的 2 个过孔及另一层连接段，在目标层单层直连。 */
function tryEliminateJumperLocal(S, inf, islandsOf, jumper, targetLayer) {
  const net = inf.net;
  const oldCu = S.auto.get(net);
  if (!oldCu || oldCu.vias.length < 2) return null;

  const v1Idx = oldCu.vias.findIndex((v) => samePt(v.at, jumper.v1.at));
  const v2Idx = oldCu.vias.findIndex((v, i) => i !== v1Idx && samePt(v.at, jumper.v2.at));
  if (v1Idx < 0 || v2Idx < 0) return null;

  const v1At = oldCu.vias[v1Idx].at;
  const v2At = oldCu.vias[v2Idx].at;
  const jLayer = jumper.layer;

  // 找出该短跳线在 jLayer 上连接 v1/v2 的工具走线
  const dropTrackIdx = new Set();
  oldCu.tracks.forEach((t, ti) => {
    if (t.layer !== jLayer) return;
    if (t.points.some((p) => samePt(p, v1At, 15) || samePt(p, v2At, 15))) dropTrackIdx.add(ti);
  });
  if (!dropTrackIdx.size) return null;

  const keptTracks = oldCu.tracks.filter((_, ti) => !dropTrackIdx.has(ti));
  const keptVias = oldCu.vias.filter((_, vi) => vi !== v1Idx && vi !== v2Idx);

  // 临时把剩余铜放进 S，测试在 targetLayer 单层重连
  S.uncommit(net);
  if (keptTracks.length || keptVias.length) S.commit(net, { tracks: keptTracks, vias: keptVias });

  const copper = S.netCopper(net);
  const groups = islandsOf(copper);
  if (groups.length < 2) {
    // 删掉这两个过孔和短跳线就已经连通（纯多余跳线）
    return {
      tracks: keptTracks,
      vias: keptVias,
      conns: [],
      necks: [],
      diagExceptions: [],
      expanded: 0
    };
  }
  if (groups.length > 2) {
    // 拆掉一段产生 > 2 岛时交给整网单层重布处理
    return null;
  }

  const masks = S.planMasksFor ? S.planMasksFor(net, inf.w) : {};
  const arms = S.arms(copper);
  const base = {
    net, w: inf.w, wn: inf.wn, layers: [targetLayer], arms, neckAll: false, teeCost: inf.teeCost,
    hardAvoidTrack: masks.hardAvoidTrack || null,
    layerEntryCost: inf.layerEntryCost || null
  };
  let sources = S.terminals(groups[0], { ...base, role: 'source' });
  const buildTargets = (neckAll) => {
    const tMap = new Map();
    const boxes = [];
    let box = null;
    for (const t of S.terminals(groups[1], { ...base, neckAll, role: 'target' })) {
      const k = `${t.L}:${t.c}`;
      if (!tMap.has(k) || t.cost < tMap.get(k).cost - 1e-9) {
        tMap.set(k, { mask: t.mask, cost: t.cost, stub: t.stub, pad: t.pad, island: 0 });
      }
      const [i, j] = S.grid.ij(t.c);
      box = box ? { i1: Math.min(box.i1, i), i2: Math.max(box.i2, i), j1: Math.min(box.j1, j), j2: Math.max(box.j2, j) } : { i1: i, i2: i, j1: j, j2: j };
    }
    if (box) boxes.push(box);
    return { targets: tMap, boxes };
  };
  let { targets, boxes } = buildTargets(false);
  let res = null;
  let expanded = 0;
  if (sources.length && targets.size) {
    const P = {
      net, code: S.codeOf(net), ground: false, w: inf.w, layers: [targetLayer], allowVia: false,
      viaCost: inf.viaCost, sensitive: inf.sensitive, own: inf.own, ownConn: inf.ownConn,
      prefLayer: inf.prefLayer || 0, layerEntryCost: inf.layerEntryCost || null,
      corridorMask: masks.corridorMask || null, softAvoidMask: masks.softAvoidMask || null,
      hardAvoidTrack: masks.hardAvoidTrack || null, hardAvoidVia: masks.hardAvoidVia || null,
      sources, targets, boxes, mode: 'strict', diagMax: S.p.diagMax
    };
    res = search(S, P);
    expanded += res.expanded || 0;
    if (!res.ok && inf.wn) {
      sources = S.terminals(groups[0], { ...base, neckAll: true, role: 'source' });
      ({ targets, boxes } = buildTargets(true));
      if (sources.length && targets.size) {
        res = search(S, { ...P, sources, targets, boxes });
        expanded += res.expanded || 0;
      }
    }
    if (!res.ok) return null;
    const sameNetByLayer = { 1: [], 2: [] };
    for (const o of copper) if (o.kind === 'track' && sameNetByLayer[o.layers[0]]) sameNetByLayer[o.layers[0]].push([o.shape.a, o.shape.b]);
    const pieces = buildPieces(S, P, res, { sameNetByLayer });
    return {
      tracks: [...keptTracks, ...pieces.tracks],
      vias: [...keptVias, ...pieces.vias],
      conns: [{ from: pieces.start, to: pieces.end, length: pieces.length, vias: pieces.vias.length, manhattan: r1(G.manhattan(pieces.start, pieces.end)), ratio: G.manhattan(pieces.start, pieces.end) > 1e-9 ? r3(pieces.length / G.manhattan(pieces.start, pieces.end)) : null }],
      necks: pieces.necks.map((n) => ({ net, ...n })),
      diagExceptions: pieces.diagExceptions || [],
      expanded
    };
  }
  return null;
}

/**
 * 布完后消除非地过孔（短跳线优先），受双重 compare（上一步更好 + 基线不更差）保护。
 */
export function eliminateVias(S, {
  ordered, info, results, islandsOf, assembleDesign, geometry,
  routeNetFn, verifyNetFn, compiledPlan = null, allowedNets = null, maxPasses = 3
}) {
  const allowSet = allowedNets ? new Set(allowedNets) : null;
  const eligible = (n) => {
    if (allowSet && !allowSet.has(n)) return false;
    if (compiledPlan && compiledPlan.locks.has(n)) return false;
    const r = results.get(n);
    const cu = S.auto.get(n);
    return r && r.status === 'routed' && cu && cu.vias.length > 0;
  };
  const anyWithVia = ordered.some(eligible);
  if (!anyWithVia || maxPasses <= 0) {
    return { passes: 0, attempted: 0, accepted: [], rejected: [], viasSaved: 0, expanded: 0 };
  }

  const measureCurrent = () => {
    const built = assembleDesign();
    return { design: built.out, metrics: measureRouting(built.out, geometry, { includeCongestion: false }) };
  };

  const baseSnap = measureCurrent();
  const baseMetrics = baseSnap.metrics;
  let curMetrics = baseMetrics;

  const rejectedKeys = new Set();
  const accepted = [];
  const rejected = [];
  let attempted = 0;
  let viasSaved = 0;
  let expanded = 0;
  let passes = 0;

  const checkChainsOk = (candDesign, net) => {
    if (!compiledPlan || !compiledPlan.chainsByNet.has(net)) return true;
    const ctx = buildContext({ design: candDesign, geometry });
    for (const ch of compiledPlan.chainsByNet.get(net)) {
      if (!verifyChainTopology(candDesign, ctx, ch).ok) return false;
    }
    return true;
  };

  for (let pass = 1; pass <= maxPasses; pass += 1) {
    passes = pass;
    let passAccepted = 0;

    // 组装候选清单：短跳线优先（按跳线长度升序），其次其余有非地过孔的网络
    const candidates = [];
    const shortList = [...(curMetrics.shortJumpers.list || [])]
      .filter((j) => eligible(j.net))
      .sort((a, b) => a.length - b.length || byName(a.net, b.net));

    for (const j of shortList) {
      const inf = info.get(j.net);
      const keepL = 3 - j.layer;
      if (!inf.layers.includes(keepL)) continue;
      const vKey = `${r1(j.v1.at[0])},${r1(j.v1.at[1])}-${r1(j.v2.at[0])},${r1(j.v2.at[1])}`;
      if (!(inf.hasChains || inf.hasWaypoints)) {
        candidates.push({ key: `jumper:${j.net}:${vKey}:L${keepL}`, kind: 'jumper', net: j.net, targetLayer: keepL, jumper: j });
      }
      candidates.push({ key: `net:${j.net}:L${keepL}`, kind: 'net', net: j.net, targetLayer: keepL });
    }

    const otherNets = ordered
      .filter(eligible)
      .sort((a, b) => (S.auto.get(a).vias.length - S.auto.get(b).vias.length) || byName(a, b));
    for (const net of otherNets) {
      const inf = info.get(net);
      const pref = inf.prefLayer === 2 ? [2, 1] : [1, 2];
      for (const L of pref) {
        if (!inf.layers.includes(L)) continue;
        candidates.push({ key: `net:${net}:L${L}`, kind: 'net', net, targetLayer: L });
      }
    }

    // 按 key 去重，保持短跳线优先顺序
    const seenCand = new Set();
    const uniqCands = [];
    for (const c of candidates) {
      if (seenCand.has(c.key) || rejectedKeys.has(c.key)) continue;
      seenCand.add(c.key);
      uniqCands.push(c);
    }

    for (const cand of uniqCands) {
      if (rejectedKeys.has(cand.key)) continue;
      if (!eligible(cand.net)) continue;
      const net = cand.net;
      const inf = info.get(net);
      const oldCu = S.auto.get(net);
      const oldCuCopy = { tracks: [...oldCu.tracks], vias: [...oldCu.vias] };
      const oldRes = results.get(net);
      const oldVias = oldCuCopy.vias.length;
      if (oldVias === 0) continue;

      attempted += 1;
      let nextCu = null;
      let nextRes = null;

      if (cand.kind === 'jumper') {
        const local = tryEliminateJumperLocal(S, inf, islandsOf, cand.jumper, cand.targetLayer);
        if (local) {
          expanded += local.expanded || 0;
          nextCu = { tracks: local.tracks, vias: local.vias };
          nextRes = {
            status: 'routed',
            conns: [...(oldRes.conns || []), ...local.conns],
            necks: [...(oldRes.necks || []), ...local.necks],
            diagExceptions: [...(oldRes.diagExceptions || []), ...local.diagExceptions]
          };
        }
      } else {
        S.uncommit(net);
        const r = routeNetFn(S, { ...inf, layers: [cand.targetLayer] }, 'strict');
        expanded += r.expanded || 0;
        if (r.ok) {
          nextCu = r.pending;
          nextRes = { status: r.already ? 'already' : 'routed', conns: r.conns, necks: r.necks, diagExceptions: r.diagExceptions || [] };
        }
      }

      const restoreOld = () => {
        S.uncommit(net);
        S.commit(net, oldCuCopy);
        results.set(net, oldRes);
      };

      if (!nextCu || nextCu.vias.length >= oldVias) {
        restoreOld();
        rejectedKeys.add(cand.key);
        rejected.push({ key: cand.key, net, kind: cand.kind, targetLayer: cand.targetLayer, reason: nextCu ? '未减少过孔' : '单层重布不通' });
        continue;
      }

      // 提交候选并复核真实几何、连通性与链拓扑
      S.uncommit(net);
      if (nextCu.tracks.length || nextCu.vias.length) S.commit(net, nextCu);
      const bad = verifyNetFn(S, net);
      const stillConn = islandsOf(S.netCopper(net)).length <= 1;
      if (bad.length || !stillConn) {
        restoreOld();
        rejectedKeys.add(cand.key);
        rejected.push({ key: cand.key, net, kind: cand.kind, targetLayer: cand.targetLayer, reason: bad.length ? '几何复核不通过' : '连通性复核不通过' });
        continue;
      }

      const candSnap = measureCurrent();
      if (!checkChainsOk(candSnap.design, net)) {
        restoreOld();
        rejectedKeys.add(cand.key);
        rejected.push({ key: cand.key, net, kind: cand.kind, targetLayer: cand.targetLayer, reason: '破坏连接顺序 chains 拓扑' });
        continue;
      }

      const cmpPrev = compareRouting(curMetrics, candSnap.metrics);
      const cmpBase = compareRouting(baseMetrics, candSnap.metrics);
      if (cmpPrev.verdict === 'better' && cmpBase.verdict !== 'worse') {
        results.set(net, nextRes);
        curMetrics = candSnap.metrics;
        const saved = oldVias - nextCu.vias.length;
        viasSaved += saved;
        passAccepted += 1;
        accepted.push({
          key: cand.key,
          net,
          kind: cand.kind,
          targetLayer: cand.targetLayer,
          viasBefore: oldVias,
          viasAfter: nextCu.vias.length,
          viasSaved: saved,
          verdictVsPrev: cmpPrev.verdict,
          verdictVsBase: cmpBase.verdict
        });
      } else {
        restoreOld();
        rejectedKeys.add(cand.key);
        rejected.push({
          key: cand.key,
          net,
          kind: cand.kind,
          targetLayer: cand.targetLayer,
          verdictVsPrev: cmpPrev.verdict,
          verdictVsBase: cmpBase.verdict,
          reason: cmpPrev.verdict !== 'better' ? `相对上一步为 ${cmpPrev.verdict_cn}` : `相对基线为 ${cmpBase.verdict_cn}`
        });
      }
    }

    if (passAccepted === 0) break;
  }

  return { passes, attempted, accepted, rejected, viasSaved, expanded };
}
