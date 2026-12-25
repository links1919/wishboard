// GND 扇出过孔（WL-RTE-007，也是用户的布线习惯）：信号线和电源线布完、复核通过以后才打，免得过孔占掉通道。
//   - 每个贴片 GND 焊盘：100 mil 内要有 GND 过孔或接地通孔焊盘；并且要有“自己的”过孔
//     （同一器件上相邻、同层直连的焊盘算一组，可以共用一组自己的过孔）。分组和二分匹配直接复用 lint 的实现，判定完全一致；
//   - 缺过孔的组：在焊盘 100 mil 内找一个合法的过孔位置（各层间距、不压焊盘、离同网络焊盘边缘 ≥ 6 mil、不在禁布区），
//     由近到远试，用一小段走线连到焊盘（A* 搜索，只在焊盘所在层）；
//   - 每打一个过孔重新匹配一次，直到每组都分到自己的过孔，或者实在打不下（写进报告）。
import * as G from '../geom/index.js';
import { buildContext } from '../lint/context.js';
import { groundPadGroups, matchPadsToVias } from '../lint/routing.js';
import { declaredWidth } from '../metrics/widths.js';
import { search } from './astar.js';
import { buildPieces } from './post.js';
import { passable } from './grid.js';

const LIMIT = 100;

/** 当前状态（固定铜 + 工具铜）下的 lint 上下文。 */
function contextWith(S) {
  const design = { ...S.design, pcb: { ...S.design.pcb, tracks: [...(S.design.pcb.tracks || [])], vias: [...(S.design.pcb.vias || [])] } };
  for (const [net, cu] of S.auto) {
    for (const t of cu.tracks) design.pcb.tracks.push({ net, layer: t.layer, width: t.width, points: t.points });
    for (const v of cu.vias) design.pcb.vias.push({ net, at: v.at, diameter: S.via.D, drill: S.via.drill });
  }
  return buildContext({ design, geometry: S.geometry });
}

/** 哪些组还缺自己的过孔（与 WL-RTE-007 的第 1、2 项判定相同）。 */
function needy(S) {
  const ctx = contextWith(S);
  // 四层板上没铺铜的地（单独的模拟地）已经按普通网络拉了线，不打扇出过孔。
  const fan = (net) => ctx.isGround(net) && (S.copper.length === 2 || ctx.pourOf(net).length > 0);
  const gPads = ctx.pads.filter((p) => p.net && fan(p.net) && p.tht !== true);
  if (!gPads.length) return { ctx, list: [] };
  const onPlane = x => !S.planes.has(x.net) || S.planeContacts.get(x.net)(...x.at);
  const gVias = ctx.vias.filter((v) => ctx.isGround(v.net) && onPlane(v));
  const thtG = ctx.pads.filter((p) => p.net && ctx.isGround(p.net) && p.tht === true && onPlane(p));
  const cands = gPads.map((p) => gVias.map((v, i) => ({ i, d: G.dist(p.at, v.at) })).filter((x) => x.d <= LIMIT && (ctx.board.layers === 2 || gVias[x.i].net === p.net)));
  const groups = groundPadGroups(ctx, gPads, LIMIT);
  const gIdx = groups.map((g) => [...new Set(g.flatMap((i) => cands[i].map((x) => x.i)))]);
  const { matched } = matchPadsToVias(gIdx);
  const list = [];
  groups.forEach((g, k) => {
    const uncovered = g.filter((i) => !cands[i].length && !thtG.some((q) => q !== gPads[i] && (ctx.board.layers === 2 || q.net === gPads[i].net) && G.dist(q.at, gPads[i].at) <= LIMIT));
    const shared = gIdx[k].length && !matched.has(k);
    if (uncovered.length || shared) list.push({ pads: g.map((i) => gPads[i]), why: uncovered.length ? 'none' : 'shared' });
  });
  list.sort((a, b) => `${a.pads[0].ref}.${a.pads[0].num}`.localeCompare(`${b.pads[0].ref}.${b.pads[0].num}`, 'en', { numeric: true }));
  return { ctx, list };
}

/** 给一个焊盘就近打 GND 过孔并连线。成功返回 { via, pieces }。 */
function placeFor(S, pad, net, w) {
  const g = S.grid;
  const code = S.codeOf(net);
  const r = LIMIT;
  const { i1, i2, j1, j2 } = g.range(pad.at[0] - r, pad.at[1] - r, pad.at[0] + r, pad.at[1] + r);
  const spots = [];
  for (let j = j1; j <= j2; j += 1) {
    for (let i = i1; i <= i2; i += 1) {
      const c = g.cell(i, j);
      const p = [i * g.step, j * g.step];
      const d = G.dist(p, pad.at);
      if (d > r - 1e-9) continue;
      if (S.planes.has(net) && !S.planeContacts.get(net)(...p)) continue;
      if (!passable(S.via.live[c], code, true)) continue;
      spots.push({ c, p, d });
    }
  }
  spots.sort((a, b) => a.d - b.d || a.c - b.c);
  const L = pad.layers[0];
  const padObs = S.fixedObs.find((o) => o.kind === 'pad' && o.ref === pad.ref && o.num === pad.num);
  if (!padObs) return null;
  const arms = S.arms(S.netCopper(net));
  const sameVias = [...(S.design.pcb.vias || []).filter((v) => v.net === net), ...((S.auto.get(net) && S.auto.get(net).vias) || [])];
  const minViaPitch = Math.max(S.via.D + (Number(S.rules.clearance) || 10), S.holePitch());
  let tries = 0;
  for (const s of spots) {
    if (tries >= 40) break;
    if (sameVias.some((v) => G.dist(v.at, s.p) < minViaPitch - 1e-6)) continue;
    if (S.checkVia(net, s.p).length) continue;
    tries += 1;
    const tab = S.width(w).live;
    if (!passable(tab[g.off(L) + s.c], code, true)) continue;
    const sources = S.terminals([padObs], { net, w, wn: S.repair?.widths.has(net) ? null : Math.min(w, Math.max(Number(S.rules.trackWidth), S.rules.minTrack || 0)), layers: [L], role: 'source', neckAll: false, arms });
    if (!sources.length) return null;
    const targets = new Map([[`${L}:${s.c}`, { mask: 0xff, cost: 0, stub: null, island: 0 }]]);
    const [ti, tj] = g.ij(s.c);
    const P = { net, code, ground: true, w, layers: [L], allowVia: false, viaCost: 0, sensitive: false, own: null, sources, targets, boxes: [{ i1: ti, i2: ti, j1: tj, j2: tj }], mode: 'strict', limit: 20000 };
    const res = search(S, P);
    if (!res.ok || res.cost > 3 * LIMIT) continue;
    const pieces = buildPieces(S, P, res);
    let ok = true;
    for (const t of pieces.tracks) for (let k = 1; k < t.points.length && ok; k += 1) if (S.check(net, t.layer, t.points[k - 1], t.points[k], t.width).length) ok = false;
    if (!ok) continue;
    return { via: s.p, pieces };
  }
  return null;
}

/**
 * @param {import('./space.js').Space} S
 * @returns {{added: Array<{net, pad, at, length}>, failed: Array<{pads: string[], why}>}}
 */
export function fanoutGround(S) {
  const { repair } = S;
  // 补线按实际断开的地铜岛各补一次，不用整板的“附近是否已有过孔”启发式。
  const pending = repair?.groups.map(ids => ({ pads: S.ctx.pads.filter(p => ids.includes(`${p.ref}.${p.num}`) && !p.tht) }))
    .filter(group => group.pads.length);
  const added = [];
  const failed = [];
  const diagExceptions = [];
  const tried = new Map();
  const keyOf = (x) => x.pads.map((p) => `${p.ref}.${p.num}`).join('+');
  for (let guard = 0; guard < 400; guard += 1) {
    const list = pending || needy(S).list;
    const next = pending ? pending.shift() : list.find((x) => (tried.get(keyOf(x)) || 0) < 2);
    if (!next) {
      for (const x of list) failed.push({ pads: x.pads.map((p) => `${p.ref}.${p.num}`), why: x.why === 'none' ? '100 mil 内没有 GND 过孔，旁边也打不下' : '只能和别的焊盘共用过孔，旁边打不下自己的' });
      break;
    }
    tried.set(keyOf(next), (tried.get(keyOf(next)) || 0) + 1);
    const net = next.pads[0].net;
    const dw = declaredWidth(S.design, net);
    const w = Math.max(dw?.width || repair?.widths.get(net) || Number(S.rules.trackWidth), S.rules.minTrack || 0);
    let done = null;
    for (const pad of next.pads) {
      done = placeFor(S, pad, net, w);
      if (done) {
        S.commit(net, { tracks: done.pieces.tracks.map((t) => ({ ...t, kind: 'fanout' })), vias: [{ at: done.via, kind: 'fanout' }] });
        added.push({ net, pad: `${pad.ref}.${pad.num}`, at: done.via, length: done.pieces.length });
        diagExceptions.push(...(done.pieces.diagExceptions || []));
        break;
      }
    }
    if (pending && !done) failed.push({ pads: next.pads.map(p => `${p.ref}.${p.num}`), why: '找不到可用的接地过孔位置' });
  }
  return { added, failed, diagExceptions };
}
