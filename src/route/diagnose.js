// 布不通时给模型出选择题（第 8 节）：
//   1. 诊断搜索：除了板边和禁布区，别的都允许“穿过”——穿过工具走线代价高，穿过固定的铜（焊盘、模板走线）代价更高。
//      路径上穿过障碍的几段就是卡住的地方；
//   2. 每处卡点：坐标、层、挡路的东西（属于哪个实例或器件；或者是哪个网络的工具走线），以及通道宽度：
//      需要 = 本网络线宽 + 两侧间距（通道里还有别的网络的工具走线时，再加上它们的线宽和间距），
//      实际 = 只算固定障碍（焊盘、模板走线、禁布区、板边），沿垂直方向量出的空隙；
//   3. 候选修改：移动通道两侧的实例（floorplan.json → blocks.X.x/y）、加大板子（通道一侧是右边或上边的板边、安装孔时）、
//      允许走底层（只在网络被 routing.layers 限定为顶层时）。
//      调用方给了 tryOption 时（流水线里），每个候选都真的改一份、重新检查平面布局、展开、布线，只保留能布通的；
//   4. 诊断搜索也找不到路（两个岛被禁布区完全隔开）：去掉禁布区再搜一次，路径穿过的禁布区就是隔断。
//      禁布区是机械约束或用户约束（例如晶振下方全层禁铺），工具和模型都不能改，也不作为选项：
//      最后一个选项写成“把错误原文发给用户：网络 X 被禁布区 Y 隔开，Y 来自 Z（机械 / 用户约束），工具不能修改它”；
//      移动功能块之类的选项照常保留。这时不给“手写这条线”的兜底：手写的线同样穿不过禁布区；
//   5. 选项 2～4 个，最后一个总是“把错误原文发给用户”。
import * as G from '../geom/index.js';
import { layerName } from '../geom/layers.js';
import { passable } from './grid.js';
import { search } from './astar.js';
import { DX, DY, Space } from './space.js';
import { islandsOf, islandText } from './router.js';

const r1 = (v) => Math.round(v * 10) / 10;
const ceil5 = (v) => Math.max(5, Math.ceil(v / 5 - 1e-9) * 5);
const MOVE_CN = { '+x': '向右', '-x': '向左', '+y': '向上', '-y': '向下' };
const MAX_TRIES = 8;

/** 障碍物属于谁：板边、安装孔、禁布区、实例（功能块）、器件、工具走线。 */
function ownerOf(S, o) {
  const wb = (S.design.meta && S.design.meta.wishboard) || {};
  const refMap = wb.refMap || {};
  if (!o || o.kind === 'edge') return { kind: 'edge', id: '板边', text: '板边' };
  if (o.auto) return { kind: 'auto', id: o.net, net: o.net, text: `${o.net} 的工具走线` };
  if (o.kind === 'zone') return { kind: 'zone', id: o.id, ref: o.ref, text: `${o.ref} 下方的禁走线区（晶振或非屏蔽电感，WL-SIG-006，别的网络不许进）` };
  if (o.kind === 'keepout') {
    const holes = (wb.floorplan && wb.floorplan.holes) || [];
    if (o.ref && holes.some((h) => h.ref === o.ref)) return { kind: 'hole', id: o.ref, text: `安装孔 ${o.ref} 的禁布圆` };
    return { kind: 'keepout', id: o.id, text: `禁布区${o.reason ? `（${o.reason}）` : ''}` };
  }
  const ref = o.ref || null;
  if (ref) {
    const inst = Object.entries(refMap).find(([, v]) => v === ref);
    if (inst) {
      const id = inst[0].split('.')[0];
      if (/^mh\d+$/.test(id) || /^H\d+$/.test(ref) && !S.blocks.some((b) => b.id === id)) return { kind: 'hole', id: ref, text: `安装孔 ${ref}` };
      return { kind: 'inst', id, ref, text: `实例 ${id} 的 ${ref}` };
    }
    const blk = S.blocks.find((b) => G.pointInRect(o.center || shapeCenter(o), b.bbox, 1));
    if (blk) return { kind: 'inst', id: blk.id, ref, text: `实例 ${blk.id} 的 ${ref}` };
    return { kind: 'part', id: ref, ref, text: `器件 ${ref}` };
  }
  if (o.manualSource && (o.kind === 'track' || o.kind === 'via')) {
    const elemId = o.kind === 'track' && o.track != null ? `t${o.track + 1}` : o.kind === 'via' && o.via != null ? `v${o.via + 1}` : o.id;
    return { kind: 'manual', id: elemId, net: o.net, source: o.manualSource, text: `手动${o.kind === 'via' ? '过孔' : '走线'} ${elemId}（${o.net || '不接'}，${o.manualSource}）` };
  }
  const blk = S.blocks.find((b) => G.pointInRect(shapeCenter(o), b.bbox, 1));
  if (blk) return { kind: 'inst', id: blk.id, text: `实例 ${blk.id} 的${o.kind === 'via' ? '过孔' : '走线'}（${o.net || '不接'}）` };
  return { kind: 'copper', id: o.id, text: `${o.kind === 'via' ? '过孔' : '走线'}（${o.net || '不接'}）` };
}

function shapeCenter(o) {
  const s = o.shape;
  if (s.type === 'circle') return s.c;
  if (s.type === 'seg') return [(s.a[0] + s.b[0]) / 2, (s.a[1] + s.b[1]) / 2];
  const b = G.rectOfPoints(s.points);
  return [(b.x1 + b.x2) / 2, (b.y1 + b.y2) / 2];
}

function shapeBox(o) {
  const s = o.shape;
  if (s.type === 'circle') return { x1: s.c[0] - s.r, y1: s.c[1] - s.r, x2: s.c[0] + s.r, y2: s.c[1] + s.r };
  if (s.type === 'seg') return G.expandRect(G.rectOfPoints([s.a, s.b]), s.w / 2);
  return G.rectOfPoints(s.points);
}

function pointIn(p, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]; const [xj, yj] = poly[j];
    if ((yi > p[1]) !== (yj > p[1]) && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** 点到障碍物铜边的距离（在里面为 0 或负）。 */
function distTo(q, o) {
  const s = o.shape;
  if (s.type === 'circle') return G.dist(q, s.c) - s.r;
  if (s.type === 'seg') return G.pointSegDist(q, s.a, s.b) - s.w / 2;
  if (pointIn(q, s.points)) return 0;
  return Math.min(...s.points.map((a, i) => G.pointSegDist(q, a, s.points[(i + 1) % s.points.length])));
}

/** 只看固定障碍：点 q 在层 L 上是否被占住（板边按铜到板边间距算）。 */
function occupied(S, net, L, q, near) {
  const W = S.board.W; const H = S.board.H;
  if (G.pointEdgeDist(q[0], q[1], W, H, S.board.r || 0) < S.edgeClearance) return { kind: 'edge' };
  for (const o of near) {
    if (!o.layers.includes(L)) continue;
    if (o.kind !== 'keepout' && o.net === net) continue;
    if (o.kind === 'zone' && o.allowNets.has(net)) continue;
    if (o.kind === 'keepout' && o.keepGround && S.isGround(net)) continue;
    if (distTo(q, o) <= 0) return o;
  }
  return null;
}

/** 在点 p 处沿法向 n 量物理通道（只算固定障碍）：两侧第一个占住的位置和障碍。 */
function measureChannel(S, net, L, p, n) {
  const reach = 400;
  const box = G.expandRect(G.rectOfPoints([p]), reach + 50);
  const near = S.fixedObs.filter((o) => { const b = shapeBox(o); return !(b.x2 < box.x1 || b.x1 > box.x2 || b.y2 < box.y1 || b.y1 > box.y2); });
  const scan = (sgn, from) => {
    for (let t = from; t <= reach; t += 0.5) {
      const q = [p[0] + sgn * n[0] * t, p[1] + sgn * n[1] * t];
      const o = occupied(S, net, L, q, near);
      if (o) return { t, o };
    }
    return { t: reach, o: null };
  };
  const at0 = occupied(S, net, L, p, near);
  if (!at0) {
    const plus = scan(1, 0.5); const minus = scan(-1, 0.5);
    return { have: r1(plus.t + minus.t), plus, minus, inside: null };
  }
  // 路径压在固定障碍上：实际通道记 0，两侧取压住的这个障碍
  return { have: 0, plus: { t: 0, o: at0 }, minus: { t: 0, o: at0 }, inside: at0 };
}

/**
 * 诊断一个布不通的网络。
 * @param {import('./space.js').Space} S
 * @param {object} info netInfo
 * @param {{reason, verify, floorplan, spec, context, infoOf, tryOption}} o
 *   infoOf(net)：别的网络的线宽、层（算通道需要多宽、出“允许走底层”的选项）；
 *   tryOption(edit)：真的试一下某个修改能不能布通，返回 {ok, why}；不给就不试（选项标“未试过”）。
 */
export function diagnose(S, info, o = {}) {
  const net = info.net;
  const copper = S.netCopper(net);
  const groups = islandsOf(copper);
  const out = { net, reason: o.reason || 'blocked', islands: [], blockages: [], options: [], tried: [] };
  if (o.verify) out.verify = o.verify;
  if (groups.length < 2) {
    out.islands = groups.map((g) => islandText(S, g).text);
    out.options = finalize(out, [], o, info, S);
    return out;
  }
  const tree = groups[0];
  const bb = (g) => G.unionRect(g.map(shapeBox));
  const tb = bb(tree);
  const target = groups.slice(1).map((g) => ({ g, d: G.rectGap(tb, bb(g)) })).sort((a, b) => a.d - b.d)[0].g;
  out.islands = [islandText(S, tree).text, islandText(S, target).text];

  // 任务 04d2 审核意见 2.3：若启用了 route-plan.json 硬约束，先去掉硬约束试布一次；能布通则明确指出是哪条规划挡住，把“放宽这一条”排为首个选项
  if (typeof o.probePlanHard === 'function') {
    const planProbe = o.probePlanHard(net);
    if (planProbe && planProbe.causes && planProbe.causes.length) {
      out.reason = 'plan-hard';
      out.planCauses = planProbe.causes;
      for (const c of planProbe.causes) {
        out.blockages.push({
          at: null,
          planItem: c.id,
          section: c.section,
          text: c.text
        });
      }
      const planOpts = planProbe.causes.map((c) => ({
        kind: 'plan-relax',
        planItem: c.id,
        text: `${c.relaxText}——已试过：放宽该规划硬约束后网络 ${net} 可布通`,
        edit: { file: 'route-plan.json', path: c.id, action: 'relax' },
        tested: true
      }));
      const picked = [...planOpts.slice(0, 3)];
      picked.push({
        kind: 'ask-user',
        text: `把错误原文发给用户：网络 ${net} 被规划硬约束 ${planProbe.causes.map((c) => c.id).join('、')} 拦断，需放宽该条规划`,
        edit: null
      });
      out.options = picked.slice(0, 4).map((x, i) => ({ id: 'ABCD'[i], ...x }));
      return out;
    }
  }
  // 内层整层铜不是拉线拉过去的，问题只会是旁边打不下孔。
  if (target.some((x) => x.kind === 'plane') || tree.some((x) => x.kind === 'plane')) {
    const from = out.islands[tree.some((x) => x.kind === 'plane') ? 1 : 0];
    out.blockages.push({ text: `${from} 附近找不到能打过孔接到${S.planes.get(net).map(layerName).join('、')}整层铜的位置`, at: null });
    out.options = finalize(out, [], o, info, S);
    return out;
  }
  const arms = S.arms(copper);
  const base = { net, w: info.w, wn: info.wn, layers: info.layers, arms, neckAll: true };
  const sources = S.terminals(tree, { ...base, role: 'source' });
  const targets = new Map();
  let box = null;
  for (const t of S.terminals(target, { ...base, role: 'target' })) {
    targets.set(`${t.L}:${t.c}`, { mask: t.mask, cost: t.cost, stub: t.stub, island: 0 });
    const [i, j] = S.grid.ij(t.c);
    box = box ? { i1: Math.min(box.i1, i), i2: Math.max(box.i2, i), j1: Math.min(box.j1, j), j2: Math.max(box.j2, j) } : { i1: i, i2: i, j1: j, j2: j };
  }
  if (!sources.length || !targets.size) {
    const which = !sources.length ? out.islands[0] : out.islands[1];
    out.blockages.push({ text: `${which} 周围没有能以 ${info.w} mil 线宽出线的位置（焊盘四周已被别的网络的铜占满）`, at: null });
    out.options = finalize(out, [], o, info, S);
    return out;
  }
  const P = { net, code: S.codeOf(net), ground: S.isGround(net), w: info.w, layers: info.layers, allowVia: info.layers.length > 1, viaCost: info.viaCost, sensitive: info.sensitive, own: info.own, ownConn: info.ownConn, sources, targets, boxes: [box], mode: 'diag' };
  const res = search(S, P);
  if (!res.ok) {
    const cut = keepoutBarriers(S, info, net);
    if (cut.blockages.length) out.blockages.push(...cut.blockages);
    else out.blockages.push({ text: '诊断搜索（允许穿过别的铜）也找不到路：两个岛之间被板边、安装孔或禁布区完全隔开', at: null });
    out.options = finalize(out, [], o, info, S, { separated: true, askText: cut.askText });
    return out;
  }
  // 路径上被挡住的连续几段
  const g = S.grid;
  const live = S.width(info.w).live;
  const code = S.codeOf(net);
  const ground = S.isGround(net);
  const runs = [];
  let cur = null;
  res.nodes.forEach((nd, k) => {
    if (passable(live[g.off(nd.L) + nd.c], code, ground)) return;
    if (cur && cur.L === nd.L && cur.last === k - 1) { cur.nodes.push(nd); cur.last = k; } else { cur = { L: nd.L, nodes: [nd], last: k }; runs.push(cur); }
  });
  const all = S.allObs();
  for (const run of runs.slice(0, 3)) {
    const mid = run.nodes[Math.floor(run.nodes.length / 2)];
    const p = g.xy(mid.c);
    let d = mid.d;
    if (d === 8) d = (run.nodes.find((x) => x.d !== 8) || { d: 0 }).d;
    const len = Math.hypot(DX[d], DY[d]);
    const n = [-DY[d] / len, DX[d] / len];
    // 这一段穿过了哪些障碍（按搜索时的膨胀半径）
    const hit = new Map();
    for (const nd of run.nodes) {
      const q = g.xy(nd.c);
      for (const ob of all) {
        if (!ob.layers.includes(run.L) || (ob.kind !== 'keepout' && ob.net === net)) continue;
        if (ob.kind === 'zone' && ob.allowNets.has(net)) continue;
        const R = ob.kind === 'keepout' || ob.kind === 'zone' ? info.w / 2 : S.clearance + info.w / 2;
        const b = shapeBox(ob);
        if (q[0] < b.x1 - R || q[0] > b.x2 + R || q[1] < b.y1 - R || q[1] > b.y2 + R) continue;
        if (distTo(q, ob) < R - 1e-6) hit.set(ob.id, ob);
      }
    }
    const obs = [...hit.values()];
    const autoNets = [...new Set(obs.filter((x) => x.auto).map((x) => x.net))].sort();
    const fixedHit = obs.filter((x) => !x.auto);
    const ch = measureChannel(S, net, run.L, p, n);
    let need = info.w + 2 * S.clearance;
    for (const an of autoNets) need += ((o.infoOf && o.infoOf(an)) ? o.infoOf(an).w : Number(S.rules.trackWidth)) + S.clearance;
    need = r1(need);
    const sides = { plus: ch.plus.o ? ownerOf(S, ch.plus.o) : null, minus: ch.minus.o ? ownerOf(S, ch.minus.o) : null };
    const fixedText = [...new Set(fixedHit.map((x) => {
      const ow = ownerOf(S, x);
      return x.kind === 'pad' ? `${ow.text}（焊盘 ${x.id.replace(/^pad /, '')}，${x.net || '不接'}）` : ow.text;
    }))].slice(0, 4);
    const parts = [];
    if (autoNets.length) parts.push(`通道已被 ${autoNets.join('、')} 的工具走线占用（拆线重布试过，让不开）`);
    if (fixedText.length) parts.push(`被 ${fixedText.join('、')} 挡住`);
    const sideText = [sides.minus, sides.plus].filter(Boolean).map((x) => x.text);
    const between = `两侧（${[...new Set(sideText)].join(' 与 ') || '—'}）之间`;
    const widthText = !autoNets.length
      ? `通道需要 ${need} mil（线宽 ${info.w} + 两侧间距 ${S.clearance}），实际 ${ch.have} mil`
      : ch.have >= need
        ? `通道需要 ${need} mil，${between}有 ${ch.have} mil，宽度够：是同一层上的走线交叉，只能走这一层的网络在这里绕不开`
        : `通道需要 ${need} mil（${net} 和 ${autoNets.join('、')} 的线宽加间距），${between}只有 ${ch.have} mil`;
    out.blockages.push({
      at: p.map(r1), layer: run.L, length: r1(run.nodes.length * g.step), normal: n.map((v) => Math.round(v * 1000) / 1000),
      obstacles: obs.slice(0, 8).map((x) => ({ id: x.id, kind: x.kind, net: x.net || null, auto: !!x.auto, owner: ownerOf(S, x).id })),
      autoNets, need_mil: need, have_mil: ch.have, sides,
      text: `(${r1(p[0])}, ${r1(p[1])}) ${layerName(run.L)}：${parts.join('；') || '（未识别）'}；${widthText}`
    });
  }
  if (!out.blockages.length) out.blockages.push({ text: '诊断搜索的路径没有穿过障碍：多半是搜索超过上限，或进出焊盘的方向受限', at: null });
  out.options = finalize(out, out.blockages.filter((b) => b.at), o, info, S);
  return out;
}

/** 禁布区从哪里来、属于哪类约束。 */
function keepoutOrigin(S, k) {
  const all = S.ctx.layout.keepouts;
  const i = all.indexOf(k);
  const own = ownerOf(S, { kind: 'keepout', ref: k.ref, id: k.id });
  const kind = own.kind === 'hole' || k.kind === 'mechanical' ? '机械约束' : '用户约束';
  let from;
  if (k.source === 'floorplan.json') from = `floorplan.json 的 keepouts[${all.slice(0, i).filter((x) => x.source === 'floorplan.json').length}]`;
  else if (own.kind === 'hole') from = `安装孔 ${own.id}`;
  else if (k.ref) from = `器件 ${k.ref} 所在功能块的模板`;
  else from = `design.json 的 meta.layout.keepouts[${i}]`;
  return { from, kind };
}

/**
 * 两个岛被完全隔开时：去掉全部禁布区（只用于分析），再做一次诊断搜索；路径穿过的禁布区就是隔断。
 * 只报告，不给修改禁布区的选项：禁布区是机械约束或用户约束，工具和模型都不能改。
 */
function keepoutBarriers(S, info, net) {
  const out = { blockages: [], askText: null };
  const ks = S.ctx.layout.keepouts;
  if (!ks.length) return out;
  const layout = (S.design.meta && S.design.meta.layout) || {};
  const d2 = { ...S.design, meta: { ...(S.design.meta || {}), layout: { ...layout, keepouts: [] } } };
  const S2 = new Space(d2, S.geometry, S.p);
  if (S.auto.has(net)) S2.commit(net, S.auto.get(net));
  const groups = islandsOf(S2.netCopper(net));
  if (groups.length < 2) return out;
  const bb = (g) => G.unionRect(g.map(shapeBox));
  const tb = bb(groups[0]);
  const target = groups.slice(1).map((g) => ({ g, d: G.rectGap(tb, bb(g)) })).sort((a, b) => a.d - b.d)[0].g;
  const base = { net, w: info.w, wn: info.wn, layers: info.layers, arms: S2.arms(S2.netCopper(net)), neckAll: true };
  const sources = S2.terminals(groups[0], { ...base, role: 'source' });
  const targets = new Map();
  let box = null;
  for (const t of S2.terminals(target, { ...base, role: 'target' })) {
    targets.set(`${t.L}:${t.c}`, { mask: t.mask, cost: t.cost, stub: t.stub, island: 0 });
    const [i, j] = S2.grid.ij(t.c);
    box = box ? { i1: Math.min(box.i1, i), i2: Math.max(box.i2, i), j1: Math.min(box.j1, j), j2: Math.max(box.j2, j) } : { i1: i, i2: i, j1: j, j2: j };
  }
  if (!sources.length || !targets.size) return out;
  const res = search(S2, { net, code: S2.codeOf(net), ground: S2.isGround(net), w: info.w, layers: info.layers, allowVia: info.layers.length > 1, viaCost: info.viaCost, sensitive: info.sensitive, own: info.own, ownConn: S2.ownConnectors(net), sources, targets, boxes: [box], mode: 'diag' });
  if (!res.ok) return out;
  const g = S2.grid;
  const asks = [];
  for (const k of ks) {
    if (k.keepGround && S.isGround(net)) continue;
    const crossed = res.nodes.some((nd) => (k.layers === 'all' || k.layers.includes(nd.L)) && G.pointRectDist(g.xy(nd.c), k.rect) < info.w / 2 + 1e-6);
    if (!crossed) continue;
    const r = k.rect;
    const name = `禁布区（${k.reason ? `${k.reason}，` : ''}[${[r.x1, r.y1, r.x2, r.y2].map(r1).join(', ')}]）`;
    const og = keepoutOrigin(S, k);
    out.blockages.push({
      at: null, keepout: k.id, from: og.from, constraint: og.kind,
      text: `${out.blockages.length ? '' : '诊断搜索（允许穿过别的铜）也找不到路：'}两个岛被${name}完全隔开（${k.layers === 'all' ? (S.copper.length > 2 ? '所有层' : '两层') : `层 ${k.layers.join('、')}`}都不能走铜，手写走线也穿不过去）；它来自 ${og.from}（${og.kind}），工具不能修改它`
    });
    asks.push(`${name}隔开，它来自 ${og.from}（${og.kind}）`);
  }
  if (asks.length) out.askText = `把错误原文发给用户：网络 ${net} 被${asks.join('；又被')}，工具不能修改它`;
  return out;
}

/** 候选修改：移动通道两侧的实例、加大板子、允许走底层。 */
function candidates(out, blocks, o, info, S) {
  const list = [];
  const seen = new Set();
  const add = (x) => { const k = JSON.stringify(x.edit); if (!seen.has(k)) { seen.add(k); list.push(x); } };
  const fp = o.floorplan || null;
  const spec = o.spec || null;
  // 流水线里改 floorplan.json 的 routing.layers；单独运行时是调用参数 layers（wish route 命令行不限层，不会出现）
  const layerOpt = (n) => add(fp
    ? { kind: 'layer', net: n, text: `允许网络 ${n} 走底层（floorplan.json → routing.layers.${n} 改为 [1, 2]）`, edit: { file: 'floorplan.json', path: `routing.layers.${n}`, value: [1, 2] } }
    : { kind: 'layer', net: n, text: `允许网络 ${n} 走底层（布线参数 layers.${n} 改为 [1, 2]）`, edit: { file: 'options', path: `layers.${n}`, value: [1, 2] } });
  if (!info.layers.includes(2)) layerOpt(info.net);
  const worst = [...blocks].sort((a, b) => (a.have_mil - a.need_mil) - (b.have_mil - b.need_mil));
  for (const b of worst) {
    for (const an of b.autoNets || []) {
      const ai = o.infoOf ? o.infoOf(an) : null;
      if (ai && !ai.layers.includes(2)) layerOpt(an);
    }
    if (b.have_mil >= b.need_mil) continue; // 宽度够：移块没用（交叉要靠换层）
    const delta = ceil5(b.need_mil - b.have_mil);
    for (const [side, sgn] of [['plus', 1], ['minus', -1]]) {
      const own = b.sides[side];
      if (!own) continue;
      const mv = [b.normal[0] * sgn, b.normal[1] * sgn]; // 远离通道的方向
      const axis = Math.abs(mv[0]) >= Math.abs(mv[1]) ? 'x' : 'y';
      const comp = axis === 'x' ? mv[0] : mv[1];
      const key = `${comp > 0 ? '+' : '-'}${axis}`;
      for (const amount of [ceil5(delta / Math.max(Math.abs(comp), 0.5)), ceil5(2 * delta / Math.max(Math.abs(comp), 0.5))]) {
        if (own.kind === 'inst' && fp && fp.blocks && fp.blocks[own.id]) {
          const val = Math.round(Number(fp.blocks[own.id][axis]) + Math.sign(comp) * amount);
          add({ kind: 'move', text: `把实例 ${own.id} ${MOVE_CN[key]}移 ${amount} mil（floorplan.json → blocks.${own.id}.${axis} 改为 ${val}）`, edit: { file: 'floorplan.json', path: `blocks.${own.id}.${axis}`, value: val } });
        } else if ((own.kind === 'inst' || own.kind === 'part') && own.ref && !fp && S.design.pcb.place && S.design.pcb.place[own.ref]) {
          const k = axis === 'x' ? 0 : 1;
          const val = r1(Number(S.design.pcb.place[own.ref][k]) + Math.sign(comp) * amount);
          add({ kind: 'move', text: `把器件 ${own.ref} ${MOVE_CN[key]}移 ${amount} mil（design.json → pcb.place.${own.ref}[${k}] 改为 ${val}）`, edit: { file: 'design.json', path: `pcb.place.${own.ref}.${k}`, value: val } });
        } else if ((own.kind === 'edge' || own.kind === 'hole') && fp && comp > 0) {
          // 右边、上边的板边（以及右上角的安装孔）可以靠加大板子让开
          if (axis === 'x' && b.at[0] > S.board.W / 2) add(boardOption('x', amount, fp, spec));
          if (axis === 'y' && b.at[1] > S.board.H / 2) add(boardOption('y', amount, fp, spec));
        }
      }
    }
  }
  return list;
}

function boardOption(axis, mil, fp, spec) {
  const key = axis === 'x' ? 'width_mm' : 'height_mm';
  const addMm = Math.max(0.5, Math.ceil(G.mil2mm(mil) * 2 - 1e-9) / 2);
  const val = Math.round((Number(fp.board[key]) + addMm) * 10) / 10;
  const lim = spec && spec.mechanical ? spec.mechanical[axis === 'x' ? 'max_width_mm' : 'max_height_mm'] : undefined;
  const warn = typeof lim === 'number' ? (val > lim + 1e-9 ? `；注意：超过 spec 的尺寸上限 ${lim} mm，要先问用户` : `；不超过 spec 的尺寸上限 ${lim} mm`) : '；可能超过 spec 的尺寸上限，先核对';
  return { kind: 'board', text: `板子${axis === 'x' ? '加宽' : '加高'} ${Math.round(G.mm2mil(addMm))} mil（floorplan.json → board.${key} 改为 ${val}）${warn}`, edit: { file: 'floorplan.json', path: `board.${key}`, value: val } };
}

/** 选项：试过能布通的候选（最多 3 个）+ 兜底 + “问用户”。 */
function finalize(out, blocks, o, info, S, { separated = false, askText = null } = {}) {
  const pipeline = o.context === 'pipeline';
  const cands = S && info ? candidates(out, blocks, o, info, S) : [];
  const picked = [];
  if (o.tryOption) {
    for (const c of cands) {
      if (picked.length >= 3 || out.tried.length >= MAX_TRIES) break;
      const r = o.tryOption(c.edit);
      out.tried.push({ text: c.text, ok: !!(r && r.ok), why: r && r.why ? r.why : null });
      if (r && r.ok) picked.push({ ...c, text: `${c.text}——已试过：这样改能布通${r.note ? `（${r.note}）` : ''}`, tested: true });
    }
  } else {
    for (const c of cands.slice(0, 3)) picked.push({ ...c, text: `${c.text}——未试过，改完重新运行`, tested: false });
  }
  if (picked.length < 2 && separated) {
    // 被禁布区隔开：手写走线也过不去，兜底是改位置，让两个岛落在禁布区同一侧
    picked.push(pipeline
      ? { kind: 'place', text: `回到第 5 步改平面布局：把 ${out.islands.join(' 和 ')} 所在的实例放到禁布区的同一侧（floorplan.json → blocks.<实例>.x / y）`, edit: null }
      : { kind: 'place', text: `改器件位置：把 ${out.islands.join(' 和 ')} 放到禁布区的同一侧（design.json → pcb.place）`, edit: null });
  } else if (picked.length < 2) {
    picked.push(pipeline
      ? { kind: 'level', text: `改用 L3：wish level --work <工作目录> L3 --reason "${out.net} 布不通"，然后在 routes.json 里手写 ${out.net} 这条线（工具保留它，只补其余网络）`, edit: null }
      : { kind: 'manual', text: `手工在 design.json 的 pcb.tracks 里补 ${out.net} 这条线，再运行 wish route（手写的走线不会被拆）`, edit: null });
  }
  picked.push({ kind: 'ask-user', text: askText || '把错误原文发给用户，问用户怎么办', edit: null });
  return picked.slice(0, 4).map((x, i) => ({ id: 'ABCD'[i], ...x }));
}
