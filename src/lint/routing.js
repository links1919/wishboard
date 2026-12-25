// 布线类规则：WL-RTE-001～005、007～010、012～018（WL-RTE-006、WL-RTE-011 只能人工检查）。
import { rte019 } from './power-pins.js';
import * as G from '../geom/index.js';
import { netGraph, findPad } from './netgraph.js';
import { declaredWidth, ipcWidthMil, powerTrunkWidth, groundWidth } from '../metrics/widths.js';
import { groundPlanes, mainPads, planeContacts, pouredPlanes } from '../metrics/planes.js';
import { INNER_LAYERS, copperLayers, layerName } from '../geom/layers.js';
import { protectionCircuit, WHOLE_BOARD_SHORT, WHOLE_BOARD_NOTE } from './power-nets.js';
import { exposedPad } from './thermal.js';
import {
  pass, fail, na, unknown, needGeometry, combine, listText, f1, f2, pt, trackName, powerLikeNets,
  mountingHoles, holeCenter, screwSpec, PASS, FAIL, UNKNOWN
} from './common.js';
import { rte016, rte017, inspectRouteBends, inspectTeeJunctions, logicalBends } from './routing-beauty.js';
import { rte018, inspectDeadEnds } from './deadend.js';

const uniqTracks = (segs) => [...new Map(segs.map((s) => [s.ti, s.track])).values()];

/** 需要按电流检查的网络：声明了 powerPaths 时取其中的网络；否则取电源网络、地网络和电池网络，电流用 meta.current_mA。 */
function currentNets(ctx) {
  const out = new Map();
  if (ctx.layout.powerPaths.length) {
    for (const p of ctx.layout.powerPaths) {
      const c = ctx.currentOf(p.net);
      if (c) out.set(p.net, c);
    }
    return out;
  }
  const { declared, inferred } = powerLikeNets(ctx);
  const nets = new Set([...declared, ...inferred, ...ctx.grounds]);
  for (const pc of protectionCircuit(ctx)) { if (pc.bNeg) nets.add(pc.bNeg); pc.drain.forEach((d) => nets.add(d)); }
  for (const n of nets) {
    if (!ctx.partsOnNet(n).length) continue;
    const mA = Number(ctx.meta.current_mA);
    if (mA > 0) out.set(n, { mA, source: WHOLE_BOARD_SHORT, inferred: true });
  }
  return out;
}

/** 声明路径上的走线段；没有声明路径时返回整个网络的走线段。 */
function pathSegments(ctx, net) {
  const paths = ctx.layout.powerPaths.filter((p) => p.net === net);
  if (!paths.length || !ctx.hasGeometry) return { segs: ctx.segments.filter((s) => s.net === net), how: '整个网络', unresolved: [] };
  const segs = new Map();
  const unresolved = [];
  for (const p of paths) {
    const from = findPad(ctx, p.from);
    const tos = (Array.isArray(p.to) ? p.to : [p.to]).map((t) => findPad(ctx, t)).filter(Boolean);
    const r = from && tos.length ? netGraph(ctx, net).shortest(from, tos) : null;
    if (!r) { unresolved.push(`${p.from} → ${[].concat(p.to).join('/')}`); continue; }
    for (const s of r.segments) segs.set(`${s.ti}:${s.si}`, s);
  }
  return { segs: [...segs.values()], how: '声明的路径', unresolved };
}

/** WL-RTE-001 按电流计算最小线宽（IPC-2221） */
function rte001(ctx) {
  const nets = currentNets(ctx);
  if (!nets.size) return unknown(['没有电流数据：meta.layout.powerPaths[].current_mA 和 meta.current_mA 都没有声明'], '在 meta.layout.powerPaths 中写明每条主干的持续电流');
  const items = [];
  let skipped = 0;
  for (const [net, c] of [...nets.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (c.mA < 100) { skipped += 1; continue; }
    const need = ipcWidthMil(c.mA / 1000);
    if (ctx.pourOf(net).length) { items.push([PASS, `${net}（${c.mA} mA）：声明了铺铜，按铺铜承载处理，铺铜宽度见 WL-RTE-013`]); continue; }
    const { segs, how, unresolved } = pathSegments(ctx, net);
    if (unresolved.length) items.push([UNKNOWN, `${net}：路径 ${unresolved.join('、')} 在 pcb.tracks 中没有连通`]);
    if (!segs.length) { items.push([UNKNOWN, `${net}（${c.mA} mA）：没有走线`]); continue; }
    const inner = segs.filter(s => INNER_LAYERS.includes(s.layer));
    if (inner.length) {
      const required = ipcWidthMil(c.mA / 1000, { layer: 'inner' });
      const narrow = inner.filter(s => s.width < required - 1e-9);
      items.push([narrow.length ? FAIL : PASS, `${net} 内层 IPC-2221 需要 ${f2(required)} mil${narrow.length ? '，' + uniqTracks(narrow).map(trackName).join('、') + ' 不够' : ''}`]);
    }
    const outer = segs.filter(s => !INNER_LAYERS.includes(s.layer));
    if (!outer.length) continue;
    const thin = outer.filter((s) => s.width < need - 1e-9);
    const minW = Math.min(...outer.map((s) => s.width));
    const msg = `${net}（${c.mA} mA，${c.source}）：IPC-2221 需要 ${f2(need)} mil，${how}最细 ${f1(minW)} mil`;
    items.push(thin.length ? [FAIL, `${msg}，${uniqTracks(thin).map((t) => trackName(t)).join('、')} 不够`] : [PASS, msg]);
  }
  const head = [...nets.values()].some((c) => c.inferred) ? [WHOLE_BOARD_NOTE] : [];
  if (!items.length) return na([...head, `所有网络的持续电流都 < 100 mA${skipped ? `（${skipped} 个网络）` : ''}`]);
  const status = combine(items.map((i) => i[0]));
  return { status, evidence: [...head, ...items.map((i) => i[1]), ctx.board.layers === 4 ? '计算条件：按走线所在内外层、1 oz、ΔT = 10 °C' : '计算条件：外层、1 oz、ΔT = 10 °C'], fix: status === PASS ? null : '把这些走线加宽到 IPC-2221 计算值以上，并写进 nets、netClasses' };
}

// 从细脚起按同层相接的窄段累计，拆开折线不能重置颈缩长度。
function neckSegments(ctx, net, required, items) {
  const thin = ctx.segments.filter(s => s.net === net && s.width < required - 1e-6);
  const seen = new Set(), exempt = new Set();
  for (const s of thin) {
    if (seen.has(s)) continue;
    const pad = ctx.pads.find(p => p.net === net && p.layers.includes(s.layer) && Math.min(p.w, p.h) < required
      && (G.pointInRect(s.a, p.rect, 0.01) || G.pointInRect(s.b, p.rect, 0.01)));
    if (!pad) continue;
    const chain = [s];
    seen.add(s);
    for (const seg of chain) for (const next of thin) {
      if (seen.has(next) || next.layer !== seg.layer) continue;
      if ([seg.a, seg.b].some(a => G.dist(a, next.a) < 0.01 || G.dist(a, next.b) < 0.01)) {
        seen.add(next);
        chain.push(next);
      }
    }
    const length = chain.reduce((sum, x) => sum + G.dist(x.a, x.b), 0);
    const limit = ctx.powerUp.has(net) ? 40 : Math.max(pad.w, pad.h);
    if (length <= limit + 1e-6) for (const seg of chain) exempt.add(seg);
    else if (items) items.push([FAIL, `${net} 细脚颈缩 ${f1(length)} mil，超过 ${limit} mil，干线 ${required} mil`]);
  }
  return exempt;
}

/** WL-RTE-002 电源干线比信号线宽一级，并且全程同宽 */
function rte002(ctx) {
  const nets = currentNets(ctx);
  const items = [];
  if (ctx.layout.powerPaths.length) {
    const g = needGeometry(ctx);
    if (g) return g;
    for (const p of ctx.layout.powerPaths) {
      const c = ctx.currentOf(p.net);
      const I = c ? c.mA / 1000 : 0;
      const isG = ctx.isGround(p.net);
      const req = isG ? groundWidth(I) : powerTrunkWidth(I);
      const label = `${p.net} ${p.from} → ${[].concat(p.to).join('/')}${c ? `（${c.mA} mA）` : ''}`;
      if (ctx.pourOf(p.net).length) { items.push([PASS, `${label}：声明了铺铜，按铺铜承载处理（见 WL-RTE-013）`]); continue; }
      const from = findPad(ctx, p.from);
      const tos = [].concat(p.to).map((t) => findPad(ctx, t)).filter(Boolean);
      const r = from && tos.length ? netGraph(ctx, p.net).shortest(from, tos) : null;
      if (!r) { items.push([UNKNOWN, `${label}：两端在 pcb.tracks 中没有连通`]); continue; }
      const segs = [...new Map(r.segments.map((s) => [`${s.ti}:${s.si}`, s])).values()];
      const exempt = neckSegments(ctx, p.net, req);
      const body = segs.filter((s) => !exempt.has(s));
      const thin = body.filter((s) => s.width < req - 1e-9);
      const widths = [...new Set(body.map((s) => s.width))].sort((a, b) => a - b);
      const sub = [];
      if (thin.length) sub.push(`${uniqTracks(thin).map((t) => trackName(t)).join('、')} 低于 ${req} mil`);
      if (widths.length > 1) sub.push(`路径上混用 ${widths.join('、')} mil`);
      const msg = `${label}：要求 ≥ ${req} mil（${isG ? '地 ≥ max(12, IPC-2221)' : '电源干线 ≥ max(20, IPC-2221)'}），路径宽度 ${widths.join('、') || '—'} mil`;
      items.push(sub.length ? [FAIL, `${msg}；${sub.join('；')}`] : [PASS, `${msg}，全程同宽（焊盘处收窄除外）`]);
    }
  } else {
    const { declared, inferred } = powerLikeNets(ctx);
    const powerNets = [...new Set([...declared, ...inferred])].sort();
    for (const pc of protectionCircuit(ctx)) for (const n of [pc.bNeg, ...pc.drain]) if (n && !powerNets.includes(n)) powerNets.push(n);
    if (!powerNets.length && !ctx.grounds.size) return na(['没有电源网络']);
    items.push([PASS, `${WHOLE_BOARD_NOTE}。电源网络取 powers 中的 up 网络、名字含 BAT 的网络和保护 MOSFET 之间的网络；只判断每个网络最宽的一段是否达到干线宽度`]);
    for (const net of powerNets) {
      const segs = ctx.segments.filter((s) => s.net === net);
      if (!segs.length) continue;
      if (ctx.pourOf(net).length) { items.push([PASS, `${net}：声明了铺铜，按铺铜承载处理`]); continue; }
      const c = nets.get(net);
      const req = powerTrunkWidth(c ? c.mA / 1000 : 0);
      const widths = [...new Set(segs.map((s) => s.width))].sort((a, b) => a - b);
      const lenBy = widths.map((w) => `${w} mil 约 ${f1(segs.filter((s) => s.width === w).reduce((a, s) => a + G.dist(s.a, s.b), 0))} mil 长`);
      const max = widths[widths.length - 1];
      const msg = `${net}：用了 ${lenBy.join('、')}`;
      if (max < req) items.push([FAIL, `${msg}；最宽只有 ${max} mil，没有一段达到干线宽度 ${req} mil`]);
      else if (widths.length > 1) items.push([PASS, `${msg}；主干可能是 ${max} mil，较窄的段需要声明 powerPaths 后才能区分是否为支路`]);
      else items.push([PASS, `${msg}，全程同宽`]);
    }
    for (const net of [...ctx.grounds]) {
      const segs = ctx.segments.filter((s) => s.net === net);
      if (!segs.length) continue;
      const widths = [...new Set(segs.map((s) => s.width))].sort((a, b) => a - b);
      items.push(widths[0] < 12 ? [FAIL, `${net}：最细 ${widths[0]} mil < 12 mil`] : [PASS, `${net}：用了 ${widths.join('、')} mil，都 ≥ 12 mil（地主要靠铺铜时的下限）`]);
    }
  }
  if (items.length <= 1 && !ctx.layout.powerPaths.length) return na(['电源网络没有走线']);
  for (const net of ctx.powerUp) {
    const width = declaredWidth(ctx.design, net)?.width;
    if (width) neckSegments(ctx, net, width, items);
  }
  const status = combine(items.map((i) => i[0]));
  return { status, evidence: items.map((i) => i[1]), fix: status === PASS ? null : '电源干线统一为 ≥ max(20 mil, IPC-2221 计算值)，全程同宽，只在进入小焊盘时局部收窄；在 meta.layout.powerPaths 中声明主干，区分主干和支路' };
}

/** 把一条折线中连续共线的线段合并成一段（沿板边的长线常被过孔或分叉点分成几段）。 */
function runsOf(track) {
  const runs = [];
  const pts = track.points;
  let start = 0;
  for (let i = 1; i < pts.length; i += 1) {
    const last = i === pts.length - 1;
    const straight = !last && G.cornerAngle(pts[i - 1], pts[i], pts[i + 1]) > 179;
    if (!straight) {
      if (G.dist(pts[start], pts[i]) > G.EPS) runs.push({ a: pts[start], b: pts[i], points: pts.slice(start, i + 1) });
      start = i;
    }
  }
  return runs;
}

/** WL-RTE-003 长走线不贴板边 */
function rte003(ctx) {
  if (!ctx.tracks.length) return na(['pcb.tracks 为空']);
  const W = ctx.board.width; const H = ctx.board.height;
  const edgeParts = ctx.partList.filter((p) => p.kind === 'connector' || p.kind === 'switch');
  const leadPads = edgeParts.flatMap((p) => p.pads);
  const bad = [];
  let checked = 0;
  for (const t of ctx.tracks) {
    for (const run of runsOf(t)) {
      checked += 1;
      const len = G.dist(run.a, run.b);
      const isLead = len <= 100 && leadPads.some((p) => G.pointInRect(run.a, p.rect, 0.01) || G.pointInRect(run.b, p.rect, 0.01));
      if (isLead) continue;
      const ax = G.segmentAxisAngle(run.a, run.b); // 0 水平、90 竖直
      const edges = [
        ['下', Math.min(run.a[1], run.b[1]), ax < 10],
        ['上', H - Math.max(run.a[1], run.b[1]), ax < 10],
        ['左', Math.min(run.a[0], run.b[0]), ax > 80],
        ['右', W - Math.max(run.a[0], run.b[0]), ax > 80]
      ];
      for (const [name, d, parallel] of edges) {
        const gap = d - t.width / 2;
        const limit = parallel && len >= 300 ? 80 : 40;
        if (gap < limit - 1e-9) {
          bad.push({ t, gap, limit, text: `${trackName(t)} ${pt(run.a)}→${pt(run.b)}（${f1(len)} mil${parallel ? `，与${name}板边平行` : ''}）铜边距${name}板边 ${f1(gap)} mil < ${limit} mil` });
        }
      }
    }
  }
  const ev = [`检查 ${ctx.tracks.length} 条走线（合并共线段后 ${checked} 段）；边缘连接器和开关焊盘的引出段（≤ 100 mil）豁免${ctx.hasGeometry ? '' : '（缺少 --geometry，无法识别引出段，不豁免）'}`];
  if (bad.length) {
    bad.sort((a, b) => a.gap - b.gap);
    return fail(ev.concat(listText(bad.map((b) => b.text), 10)), '把这些走线移到板内：任意走线铜边到板边 ≥ 40 mil，与板边平行且长 ≥ 300 mil 的 ≥ 80 mil；需要绕行时从板内走');
  }
  return pass(ev.concat('所有走线铜边到板边 ≥ 40 mil，与板边平行的长线 ≥ 80 mil'));
}

/** WL-RTE-004 走线不绕远 */
function rte004(ctx) {
  if (!ctx.tracks.length) return na(['pcb.tracks 为空']);
  const bad = [];
  let worst = null;
  let checked = 0;
  for (const t of ctx.tracks) {
    if (t.points.length < 2) continue;
    const a = t.points[0]; const b = t.points[t.points.length - 1];
    const man = G.manhattan(a, b);
    if (man < 150) continue;
    checked += 1;
    const ratio = G.polylineLength(t.points) / man;
    if (!worst || ratio > worst.ratio) worst = { t, ratio };
    if (ratio > 1.3 + 1e-9) bad.push(`${trackName(t)} 长度 ${f1(G.polylineLength(t.points))} mil / 端点曼哈顿距离 ${f1(man)} mil = ${ratio.toFixed(2)}`);
  }
  if (!checked) return na(['没有两端点距离 ≥ 150 mil 的走线']);
  if (bad.length) return fail([`检查 ${checked} 条走线（两端点曼哈顿距离 ≥ 150 mil）`, `比值 > 1.3：${listText(bad)}`], '先调整器件位置缩短路径，而不是继续绕线');
  return pass([`检查 ${checked} 条走线（两端点曼哈顿距离 ≥ 150 mil），最大比值 ${worst.ratio.toFixed(2)}（${trackName(worst.t)}）≤ 1.3`]);
}

const BOTTOM_GROUND_MIN_SHARE = 0.99; // 99 %（WishBoard 默认值，待校准）

function hasBottomGroundPour(ctx) {
  if (ctx.layout.pours.some((p) => ctx.isGround(p.net) && p.layers.includes(2))) return true;
  const raw = Array.isArray(ctx.layout.raw && ctx.layout.raw.pours) ? ctx.layout.raw.pours : [];
  return raw.some((p) => {
    if (!p || typeof p !== 'object' || !p.net || !ctx.isGround(String(p.net))) return false;
    const layers = Array.isArray(p.layers) ? p.layers.map(Number) : [Number(p.layer) || 1];
    return layers.includes(2);
  });
}

/** 四层板的回流靠内层整层地：看它是否铺了、有没有被内层走线切断，电源层同样不能断。 */
function innerPlanesWhole(ctx) {
  const g = needGeometry(ctx);
  if (g) return g;
  const rows = groundPlanes(ctx).filter((p) => p.net);
  if (!rows.some((p) => ctx.isGround(p.net))) return fail(['两个内层都没有整层铺地'], '至少留一个内层整层铺地（board.inner 写 net，meta.layout.pours 同时声明），信号线才有完整的参考平面');
  const cut = rows.filter((p) => p.maxShare == null || p.maxShare < BOTTOM_GROUND_MIN_SHARE || p.deadCount > 0);
  const ev = rows.map((p) => {
    const lines = uniqTracks(ctx.segments.filter((s) => s.layer === p.layer && s.net !== p.net));
    return `${layerName(p.layer)}（${p.net}）：最大一块占比 ${((p.maxShare || 0) * 100).toFixed(2)} %（阈值 ≥ 99 %），岛数 ${p.islands}，没接上的铜 ${p.deadCount} 块${lines.length ? `；这层有别的网络走线 ${lines.length} 条：${listText(lines.map(trackName), 6)}` : ''}`;
  });
  if (cut.length) return fail(ev, `把切断${cut.map((p) => layerName(p.layer)).join('、')}的走线移到外层，或改短、靠边，让整层铜保持一整块`);
  return pass(ev.concat('内层整层铜完整，外层信号的回流路径连续'));
}

/** WL-RTE-005 两层板底层以地为主，回流路径连续 */
function rte005(ctx) {
  if (ctx.board.layers === 4) return innerPlanesWhole(ctx);
  if (ctx.board.layers !== 2) return na([`板子是 ${ctx.board.layers} 层`]);
  const bottom = ctx.tracks.filter((t) => t.layer === 2);
  if (!bottom.length) return pass(['底层没有走线']);
  const sig = bottom.filter((t) => !ctx.isGround(t.net));
  const long = sig.filter((t) => G.polylineLength(t.points) > 300);
  const ev = [`底层 ${bottom.length} 条走线，其中非地网络 ${sig.length} 条${sig.length ? `（${[...new Set(sig.map((t) => t.net))].join('、')}）` : ''}`];
  if (!long.length) {
    return pass(ev.concat(sig.length ? '底层非地走线都 ≤ 300 mil' : '底层全部是地走线').concat('地铜是否连续要在客户端铺铜后确认（WL-RTE-006）'));
  }
  const longDesc = long.map((t) => `${trackName(t)} ${f1(G.polylineLength(t.points))} mil`).join('；');
  if (ctx.hasGeometry && hasBottomGroundPour(ctx)) {
    const [bot] = groundPlanes(ctx, { layers: [2] });
    const share = bot && bot.maxShare != null ? bot.maxShare : 0;
    const dead = bot ? bot.deadCount : 0;
    const islands = bot ? bot.islands : 0;
    const sharePct = (share * 100).toFixed(2);
    const evPlane = ev.concat(
      `超过 300 mil 的底层非地走线：${longDesc}`,
      `底层地平面：最大一块占比 ${sharePct} %（阈值 ≥ 99 %，WishBoard 默认值，待校准），岛数 ${islands}，死铜 ${dead} 块`
    );
    if (bot && bot.maxShare != null && share >= BOTTOM_GROUND_MIN_SHARE && dead === 0) {
      return pass(evPlane.concat('底层地平面保持完整（最大块 ≥ 99 % 且无死铜），回流路径连续'));
    }
    return fail(evPlane, '底层的走线要少而长，不要零散的短跳线，并避免纵横切割底层地平面（使最大一块占比 ≥ 99 % 且无死铜）');
  }
  const fallbackWhy = !ctx.hasGeometry
    ? '缺少 --geometry，无法评估底层地平面完整性，沿用 ≤ 300 mil 长度判定'
    : '未在 meta.layout.pours 中声明底层地铺铜，沿用 ≤ 300 mil 长度判定';
  return fail(
    ev.concat(`超过 300 mil 的底层非地走线：${longDesc}`, fallbackWhy),
    '底层的走线要少而长，不要零散的短跳线；判定看地平面是否仍是一整块（声明底层地铺铜并提供 --geometry，或将超长走线移到顶层）'
  );
}

/** 二分图最大匹配：每个焊盘分到自己的过孔。wish route 的 GND 扇出复用它，保证和 lint 的判定一致。 */
export function matchPadsToVias(cands) {
  const owner = new Map();
  const tryAssign = (i, seen) => {
    for (const v of cands[i]) {
      if (seen.has(v)) continue;
      seen.add(v);
      if (!owner.has(v) || tryAssign(owner.get(v), seen)) { owner.set(v, i); return true; }
    }
    return false;
  };
  const matched = new Set();
  for (let i = 0; i < cands.length; i += 1) if (tryAssign(i, new Set())) matched.add(i);
  for (const [, i] of owner) matched.add(i);
  return { matched, owner };
}

/**
 * 同一器件上相邻、同网络、并且用同层铜直接相连的焊盘分成一组（例如 FS8205A 的 2、3 脚），一组共用自己的过孔。
 * 相邻：中心距不超过该器件最小引脚间距的 1.5 倍，两中心的连线不穿过该器件的其他焊盘。
 * 直接相连：在两者共有的一层上，沿同网络走线从一个焊盘到另一个，不经过过孔和其他焊盘，
 * 路径长度不超过 2 × near（两个脚到汇合处都在“就近”范围内；按第 8.5 节各自引出再汇合也算，绕到远处的不算）。
 * wish route 的 GND 扇出复用它（与 lint 判定一致）。
 */
export function groundPadGroups(ctx, gPads, near) {
  const parent = gPads.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const byPart = new Map();
  gPads.forEach((p, i) => { if (!byPart.has(p.part)) byPart.set(p.part, []); byPart.get(p.part).push(i); });
  const graphs = new Map();
  const layerGraph = (net, layer) => {
    const k = `${net}@${layer}`;
    if (!graphs.has(k)) graphs.set(k, netGraph({ segments: ctx.segments.filter((s) => s.layer === layer), vias: [] }, net));
    return graphs.get(k);
  };
  for (const [part, list] of byPart) {
    if (list.length < 2) continue;
    let pitch = Infinity;
    for (let a = 0; a < part.pads.length; a += 1) {
      for (let b = a + 1; b < part.pads.length; b += 1) pitch = Math.min(pitch, G.dist(part.pads[a].at, part.pads[b].at));
    }
    for (let a = 0; a < list.length; a += 1) {
      for (let b = a + 1; b < list.length; b += 1) {
        const p = gPads[list[a]];
        const q = gPads[list[b]];
        if (p.net !== q.net) continue;
        const d = G.dist(p.at, q.at);
        if (d > 1.5 * pitch + 1e-6) continue;
        if (part.pads.some((o) => o !== p && o !== q && G.segmentLengthInRect(p.at, q.at, o.rect) > 1e-6)) continue;
        const layers = p.layers.filter((l) => q.layers.includes(l));
        const linked = layers.some((l) => {
          const path = layerGraph(p.net, l).shortest(p, [q]);
          return path && path.target === q && path.length <= 2 * near + 1e-6;
        });
        if (linked) parent[find(list[a])] = find(list[b]);
      }
    }
  }
  const groups = new Map();
  gPads.forEach((_, i) => { const r = find(i); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(i); });
  return [...groups.values()];
}

/** WL-RTE-007 地焊盘就近接到地平面（每个地焊盘有自己的地过孔） */
function rte007(ctx) {
  const g = needGeometry(ctx);
  if (g) return g;
  const LIMIT = 100;
  const minGap = ctx.layout.sameNetViaToPad;
  const gapHow = ctx.layout.sameNetViaToPadDeclared ? 'meta.layout.sameNetViaToPad_mil' : 'WishBoard 默认值，待按嘉立创工艺核实';
  const gPads = ctx.pads.filter((p) => p.net && ctx.isGround(p.net) && p.tht !== true &&
    (ctx.board.layers === 2 || ctx.pourOf(p.net).length));
  if (!gPads.length && (ctx.board.layers === 2 || !ctx.partList.some(p => p.kind === 'ic' &&
    p.pads.some(q => q.net && !ctx.isGround(q.net) && ctx.pourOf(q.net).length)))) return na(['没有贴片 GND 焊盘']);
  const contacts = planeContacts(ctx);
  const onPlane = x => !contacts.has(x.net) || contacts.get(x.net)(...x.at);
  const gVias = ctx.vias.filter((v) => ctx.isGround(v.net) && onPlane(v));
  const thtG = ctx.pads.filter((p) => p.net && ctx.isGround(p.net) && p.tht === true && onPlane(p));
  const eps = new Set(ctx.partList.map((p) => (p.pads.length ? exposedPad(p) : null)).filter(Boolean));
  const items = [];
  const unknownHole = gPads.filter((p) => p.tht === null);
  // 1. 100 mil 内有 GND 过孔或接地通孔焊盘
  const cands = gPads.map((p) => gVias.map((v, i) => ({ v, i, d: G.dist(p.at, v.at) })).filter((x) => x.d <= LIMIT && (ctx.board.layers === 2 || x.v.net === p.net)));
  const far = [];
  const distTxt = [];
  gPads.forEach((p, k) => {
    const near = cands[k];
    const tht = thtG.filter((q) => q !== p && (ctx.board.layers === 2 || q.net === p.net) && G.dist(q.at, p.at) <= LIMIT);
    if (!near.length && !tht.length) {
      const nv = gVias.filter(v => ctx.board.layers === 2 || v.net === p.net).map((v) => G.dist(p.at, v.at)).sort((a, b) => a - b)[0];
      far.push(`${p.ref}.${p.num}（最近的 GND 过孔 ${nv === undefined ? '无' : `${f1(nv)} mil`}）`);
    } else if (near.length) distTxt.push(Math.min(...near.map((x) => x.d)));
  });
  if (far.length) items.push([FAIL, `100 mil 内没有 GND 过孔或接地通孔焊盘：${listText(far, 10)}`]);
  else items.push([PASS, `所有贴片 GND 焊盘 100 mil 内都有 GND 过孔或接地通孔焊盘${distTxt.length ? `（到最近过孔 ${f1(Math.min(...distTxt))}–${f1(Math.max(...distTxt))} mil）` : ''}`]);
  // 2. 每个焊盘（或同一器件上相邻、同层直连的一组焊盘）有自己的地过孔，不与其他焊盘共用
  const groups = groundPadGroups(ctx, gPads, LIMIT);
  const gName = (g) => (g.length === 1 ? `${gPads[g[0]].ref}.${gPads[g[0]].num}` : `${g.map((i) => `${gPads[i].ref}.${gPads[i].num}`).join('+')}（同一器件上相邻、同层直连，算一组）`);
  const gIdx = groups.map((g) => [...new Set(g.flatMap((i) => cands[i].map((x) => x.i)))]);
  const { matched } = matchPadsToVias(gIdx);
  const shared = [];
  groups.forEach((g, k) => {
    if (!gIdx[k].length || matched.has(k)) return;
    const others = groups.filter((h, j) => j !== k && gIdx[j].some((v) => gIdx[k].includes(v))).map(gName);
    shared.push(`${gName(g)} 与 ${others.join('、')} 共用 ${gIdx[k].map((i) => pt(gVias[i].at)).join('、')}`);
  });
  const multi = groups.filter((g) => g.length > 1).map(gName);
  if (shared.length) items.push([FAIL, `没有自己的地过孔（只能与其他焊盘共用）：${listText(shared, 8)}`]);
  else items.push([PASS, `每个有过孔可用的 GND 焊盘都分得到自己的过孔${multi.length ? `；${multi.join('；')}共用这一组自己的过孔` : ''}`]);
  // 3. 过孔不打在焊盘上（外露焊盘内的同网络导热过孔除外，见 WL-THM-001）
  const onPad = [];
  const tooClose = [];
  for (const v of ctx.vias) {
    for (const p of ctx.pads) {
      if (eps.has(p) && p.net === v.net && G.pointInRect(v.at, p.rect)) continue;
      const gap = G.pointRectDist(v.at, p.rect) - v.diameter / 2;
      if (gap < -1e-6) onPad.push(`${v.net}@${pt(v.at)} 压在 ${p.ref}.${p.num} 上`);
      else if (p.net && p.net === v.net && gap < minGap - 1e-6) tooClose.push(`${v.net}@${pt(v.at)} 边缘距 ${p.ref}.${p.num} 边缘 ${f1(gap)} mil`);
    }
  }
  if (onPad.length) items.push([FAIL, `过孔打在焊盘上（盘中孔需要特殊工艺）：${listText(onPad)}`]);
  if (tooClose.length) items.push([FAIL, `过孔边缘离同网络焊盘边缘 < ${minGap} mil（sameNetViaToPad_mil，${gapHow}；风险是焊锡被吸进过孔，不是短路）：${listText(tooClose, 10)}`]);
  if (!onPad.length && !tooClose.length) items.push([PASS, `没有过孔压在焊盘上，过孔边缘到同网络焊盘边缘都 ≥ ${minGap} mil（sameNetViaToPad_mil，${gapHow}）`]);
  // 4. IC 电源脚靠另一层的铺铜供电时，要就近打过孔
  for (const ic of ctx.partList.filter((p) => p.kind === 'ic')) {
    for (const p of ic.pads) {
      if (!p.net || ctx.isGround(p.net)) continue;
      const pours = ctx.pourOf(p.net);
      if (!pours.length || pours.some((x) => x.layers.some((l) => p.layers.includes(l)))) continue;
      const v = ctx.vias.filter((x) => x.net === p.net && G.dist(x.at, p.at) <= LIMIT && onPlane(x));
      items.push(v.length ? [PASS, `${ic.id}.${p.num}（${p.net}，由层 ${pours[0].layers.join('、')} 的铺铜供电）100 mil 内有 ${v.length} 个过孔`] : [FAIL, `${ic.id}.${p.num}（${p.net}，由层 ${pours[0].layers.join('、')} 的铺铜供电）100 mil 内没有过孔`]);
    }
  }
  const ev = items.map((i) => i[1]);
  const unknownEdge = unknownHole.filter((p) => p.part.kind === 'connector' || p.part.kind === 'switch').map((p) => `${p.ref}.${p.num}`);
  if (unknownEdge.length) ev.push(`注意：geometry 没有钻孔信息的连接器、开关 GND 焊盘按贴片处理（官方 --geometry 对库器件不输出钻孔）：${listText(unknownEdge, 12)}；确实是通孔的，在 meta.layout.throughHole 中声明（例如 "J1.1" 或整颗 "SW1"）`);
  const declared = ctx.pads.filter((p) => p.thtDeclared && p.net && ctx.isGround(p.net)).map((p) => `${p.ref}.${p.num}`);
  if (declared.length) ev.push(`按 meta.layout.throughHole 当作接地通孔焊盘：${listText(declared, 12)}`);
  ev.push('同层铺铜是否覆盖地焊盘要在客户端确认');
  const status = combine(items.map((i) => i[0]));
  return { status, evidence: ev, fix: status === PASS ? null : `给每个 GND 焊盘（同一器件上相邻、同层直连的一组可以共用）就近打自己的 GND 过孔（写进 pcb.vias），过孔不打在焊盘上，过孔边缘到同网络焊盘边缘 ≥ ${minGap} mil` };
}

/** WL-RTE-008 大电流换层用多个过孔 */
function rte008(ctx) {
  const all = currentNets(ctx);
  const nets = [...all.entries()].filter(([, c]) => c.mA >= 500);
  const head = [...all.values()].some((c) => c.inferred) ? [WHOLE_BOARD_NOTE] : [];
  if (!nets.length) return na([...head, '没有持续电流 ≥ 0.5 A 的网络']);
  const items = [];
  for (const [net, c] of nets) {
    const vias = ctx.vias.filter((v) => v.net === net);
    if (!vias.length) { items.push([PASS, `${net}（${c.mA} mA）：没有换层`]); continue; }
    const groups = [];
    const seen = new Set();
    for (const v of vias) {
      if (seen.has(v)) continue;
      const grp = [v]; seen.add(v);
      for (let i = 0; i < grp.length; i += 1) {
        for (const w of vias) if (!seen.has(w) && G.dist(grp[i].at, w.at) < 100) { grp.push(w); seen.add(w); }
      }
      groups.push(grp);
    }
    // 接到内层整层铜的网络，只有总电流进出的地方要多孔；各用电脚自己的孔只走自己那一份电流。
    const main = pouredPlanes(ctx.design, ctx).has(net) ? mainPads(ctx, net) : null;
    const trunk = main && ctx.pads.filter((p) => main.has(`${p.ref}.${p.num}`) && p.layers.length === 1);
    const single = groups.filter((g) => g.length < 2 && (!trunk || trunk.some((p) => G.pointRectDist(g[0].at, p.rect) < 100)));
    items.push(single.length ? [FAIL, `${net}（${c.mA} mA）：${groups.length} 个换层点中 ${single.length} 个只有 1 个过孔：${single.map((g) => pt(g[0].at)).join('、')}`] : [PASS, main ? `${net}（${c.mA} mA）：由内层整层铜供电，总电流进出处的过孔都 ≥ 2 个` : `${net}（${c.mA} mA）：${groups.length} 个换层点都有 ≥ 2 个过孔`]);
  }
  const status = combine(items.map((i) => i[0]));
  return { status, evidence: items.map((i) => i[1]), fix: status === PASS ? null : '每个换层点至少 2 个过孔并联（相距 < 100 mil 的同网络过孔算一组）' };
}

/** WL-RTE-009 焊盘出线的宽度和方向 */
function rte009(ctx) {
  const g = needGeometry(ctx);
  if (g) return g;
  const bad = [];
  let n = 0;
  for (const t of ctx.tracks) {
    if (t.points.length < 2) continue;
    for (const end of [t.points[0], t.points[t.points.length - 1]]) {
      const pads = ctx.pads.filter((p) => p.net === t.net && p.layers.includes(t.layer) && G.pointInRect(end, p.rect, 0.01));
      for (const p of pads) {
        n += 1;
        const narrow = Math.min(p.w, p.h);
        if (t.width > narrow + 1e-9) bad.push(`${trackName(t)} 进入 ${p.ref}.${p.num}（窄边 ${f1(narrow)} mil）`);
      }
    }
  }
  if (!n) return na(['没有端点落在焊盘内的走线']);
  if (bad.length) return fail([`检查 ${n} 处焊盘出线`, `线宽大于焊盘窄边：${listText(bad)}`], '进入焊盘的线宽不超过焊盘窄边，出焊盘后再加宽');
  return pass([`检查 ${n} 处焊盘出线，线宽都不大于焊盘窄边`, '未检查：两端对称、从端面中心引出、细间距引脚间穿线']);
}

/** WL-RTE-010 走线拐角用 45° 倒角 */
function rte010(ctx) {
  if (!ctx.segments.length) return na(['pcb.tracks 为空']);
  // 同网络、同层、在同一点相接的线段端点（与官方 D012 统计拐点的方式相同）
  const joints = new Map();
  for (const s of ctx.segments) {
    for (const [p, q] of [[s.a, s.b], [s.b, s.a]]) {
      const k = `${s.net}|${s.layer}|${p[0].toFixed(3)},${p[1].toFixed(3)}`;
      if (!joints.has(k)) joints.set(k, []);
      joints.get(k).push({ s, p, q });
    }
  }
  const right = [];
  const acute = [];
  const exempt = [];
  let corners = 0;
  for (const arms of joints.values()) {
    if (arms.length !== 2) continue; // 只有两条线段相接的点才是拐点；三条及以上是 T 形分叉
    const [x, y] = arms;
    const ang = G.cornerAngle(x.q, x.p, y.q);
    if (ang === null || ang > 179) continue;
    corners += 1;
    if (ang > 91) continue;
    const inPad = ctx.pads.some((p) => p.net === x.s.net && p.layers.includes(x.s.layer) && G.pointInRect(x.p, p.rect, 0.01));
    const t = `${x.s.net}@${pt(x.p)} 层 ${x.s.layer}（#${x.s.ti}${y.s.ti !== x.s.ti ? `/#${y.s.ti}` : ''}，${f1(ang)}°）`;
    if (inPad) { exempt.push(t); continue; }
    if (ang < 89) acute.push(t); else right.push(t);
  }
  const ortho = ctx.segments.filter((s) => { const a = G.segmentAxisAngle(s.a, s.b); return a < 0.5 || a > 89.5; }).length;
  const exact = ctx.segments.filter((s) => s.a[0] === s.b[0] || s.a[1] === s.b[1]).length;
  const orthoTxt = exact === ortho ? `${ortho} 段` : `${ortho} 段（与坐标轴夹角 < 0.5°；坐标严格相等的只有 ${exact} 段，其余 ${ortho - exact} 段有很小的坐标误差）`;
  const ev = [
    `走线段 ${ctx.segments.length} 段，其中水平或竖直的正交线段 ${orthoTxt}；拐点 ${corners} 个（两条同网络、同层线段相接、夹角 < 179° 的点；三条及以上线段相接的 T 形分叉不算）`,
    `豁免：拐点落在同网络焊盘的铜内（焊盘内的短引出段，拐角被焊盘铜覆盖）——${exempt.length} 个${exempt.length ? `：${listText(exempt, 4)}` : ''}`
  ];
  if (right.length || acute.length) {
    if (right.length) ev.push(`90° 直角拐点 ${right.length} 个：${listText(right, 6)}`);
    if (acute.length) ev.push(`小于 90° 的锐角拐点 ${acute.length} 个：${listText(acute, 6)}`);
    return fail(ev, '把直角拐点改成 45° 倒角（两段 135° 相接）；规范的 45° 走线是版面习惯，低速板上 90° 拐角没有实质的电气影响');
  }
  return pass(ev.concat('没有 90° 或更小的拐角'));
}

/** WL-RTE-012 空白区地缝合过孔 */
function rte012(ctx) {
  if (![2, 4].includes(ctx.board.layers)) return na([`板子是 ${ctx.board.layers} 层（本规则按外层两面铺 GND 的情况编写）`]);
  const g = needGeometry(ctx);
  if (g) return g;
  const P = ctx.layout.stitchingPitch;
  const W = ctx.board.width; const H = ctx.board.height;
  const spec = screwSpec(ctx);
  const holes = mountingHoles(ctx).map((h) => holeCenter(h)).filter(Boolean);
  const blockers = ctx.layout.keepouts.map((k) => k.rect)
    .concat(ctx.layout.pours.filter((p) => !ctx.isGround(p.net) && p.layers.some((L) => L <= 2)).map((p) => p.rect)); // 内层电源铜会自己避开地孔
  const gVias = ctx.vias.filter((v) => ctx.isGround(v.net));
  const empty = [];
  const missing = [];
  let total = 0;
  // 网格居中：板子尺寸不是间距的整数倍时，余量平均分到两侧，避免某一侧整条漏检
  const x0 = (W - Math.floor((W + 1e-6) / P) * P) / 2;
  const y0 = (H - Math.floor((H + 1e-6) / P) * P) / 2;
  for (let x = x0; x + P <= W + 1e-6; x += P) {
    for (let y = y0; y + P <= H + 1e-6; y += P) {
      total += 1;
      const cell = { x1: x, y1: y, x2: x + P, y2: y + P };
      if (ctx.segments.some((s) => G.copperSegHitsRect(s.a, s.b, s.width, cell))) continue;
      if (ctx.pads.some((p) => G.rectsOverlap(p.rect, cell))) continue;
      if (ctx.partList.some((p) => p.bbox && G.rectsOverlap(p.bbox, cell))) continue;
      if (ctx.vias.some((v) => !ctx.isGround(v.net) && G.pointRectDist(v.at, cell) < v.diameter / 2)) continue;
      if (blockers.some((r) => G.rectsOverlap(r, cell))) continue;
      if (holes.some((c) => G.circleHitsRect(c, spec.radius, cell))) continue;
      empty.push(cell);
      if (!gVias.some((v) => G.pointInRect(v.at, cell))) missing.push(cell);
    }
  }
  const ev = [`按 ${P} mil 网格划分（${P === 200 ? 'WishBoard 默认值，约 5 mm' : 'meta.layout.stitching.pitch_mil'}，网格在板内居中，起点 (${f1(x0)}, ${f1(y0)})），完整落在板内的格子 ${total} 个；两层都没有走线、焊盘和器件外框，也不在禁布区、非 GND 铺铜和安装孔禁布圆内的空白格 ${empty.length} 个`];
  if (!empty.length) return pass(ev.concat('没有空白格'));
  const cellTxt = (c) => `[${f1(c.x1)}–${f1(c.x2)}, ${f1(c.y1)}–${f1(c.y2)}]`;
  if (missing.length) {
    return fail(ev.concat(`${missing.length} 个空白格里没有 GND 过孔：${listText(missing.map(cellTxt), 8)}`, '未检查：过孔是否堵死信号线通道（要人工确认）'),
      '在这些格子中心加 GND 过孔，以 net "GND" 写进 pcb.vias（重建后不会丢）；天线净空区和安装孔禁布区内不打');
  }
  return pass(ev.concat(`每个空白格都有 GND 过孔`, '未检查：过孔是否堵死信号线通道（要人工确认）'));
}

/** WL-RTE-013 大电流电源用铺铜代替走线 */
function rte013(ctx) {
  const nets = [...currentNets(ctx).entries()].filter(([n]) => !ctx.isGround(n));
  const maxMA = nets.length ? Math.max(...nets.map(([, c]) => c.mA)) : 0;
  const pours = ctx.layout.pours;
  const severity = maxMA >= 1000 ? 'should' : 'advisory';
  const inferred = nets.some(([, c]) => c.inferred);
  const sevNote = `持续电流最大 ${maxMA || '未知'} mA${inferred ? `（${WHOLE_BOARD_SHORT}）` : ''}，本条按 ${severity} 处理（≥ 1 A 为 should，其他为 advisory）`;
  if (!pours.length && maxMA < 1000) return na([sevNote, '没有 ≥ 1 A 的电源网络，也没有声明 meta.layout.pours；走线即可'], { severity });
  const items = [];
  for (const [net, c] of nets) {
    if (c.mA >= 1000 && !ctx.pourOf(net).length) items.push([FAIL, `${net}（${c.mA} mA）没有在 meta.layout.pours 中声明铺铜`]);
  }
  for (const p of pours) {
    const c = ctx.currentOf(p.net);
    const need = c ? ipcWidthMil(c.mA / 1000) : 0;
    const neck = p.neck ?? Math.min(G.rectWidth(p.rect), G.rectHeight(p.rect));
    const neckHow = p.neck ? '声明的最窄处 neck_mil' : '按矩形短边估计（避让后实际会更窄，需在客户端确认）';
    const sub = [];
    if (ctx.board.layers === 2 && !ctx.isGround(p.net) && p.layers.includes(2)) sub.push([FAIL, '两层板上电源铺铜放进了底层，会切断底层的地']);
    else sub.push([PASS, `层 ${p.layers.join('、')}`]);
    sub.push([neck + 1e-9 >= need ? PASS : FAIL, `最窄处 ${f1(neck)} mil（${neckHow}）${c ? `，IPC-2221 需要 ${f2(need)} mil（${c.mA} mA）` : '，没有电流数据'}`]);
    items.push([combine(sub.map((s) => s[0])), `${p.net} 铺铜 ${p.rect ? `X ${f1(p.rect.x1)}–${f1(p.rect.x2)}、Y ${f1(p.rect.y1)}–${f1(p.rect.y2)}` : ''}：${sub.map((s) => s[1]).join('；')}`]);
  }
  const status = combine(items.map((i) => i[0]));
  return {
    status, severity,
    evidence: [sevNote, ...items.map((i) => i[1]), '铺铜在构建后用 eda.js pour 完成，重建会丢失，参数要记在 meta.layout.pours（重放在任务 03 实现）'],
    fix: status === PASS ? null : '持续电流 ≥ 1 A 的电源网络在顶层用矩形铺铜承载，参数写进 meta.layout.pours；铺铜最窄处满足 IPC-2221，不放底层'
  };
}

/**
 * 统计走线中的斜线段（合并折线内连续共线段后，既不水平也不竖直的线段），供 WL-RTE-014 和基准脚本共用。
 *   - 水平 / 竖直：与坐标轴夹角 < 0.5° 或 > 89.5°（与 WL-RTE-010 一致）；
 *   - 45° 斜线：夹角与 45° 之差 ≤ 0.5°；其余为非 45° 任意角度斜线（一律不通过）；
 *   - 豁免：从焊盘引出的第一段（首段或末段，且之前/之后的段全在同焊盘内），并且整段离该同网络焊盘边缘 ≤ leadMargin（默认 30 mil）。
 */
export function inspectDiagonals(tracks, pads = [], { diagMax = 50, leadMargin = 30, hasGeometry = true } = {}) {
  let totalRuns = 0;
  const diag45 = [];
  const non45 = [];
  const tooLong = [];
  const exempt = [];
  const padCache = new Map();
  const samePadsOf = (net, layer) => {
    const k = `${net}|${layer}`;
    if (!padCache.has(k)) padCache.set(k, pads.filter((p) => p.net === net && p.layers.includes(layer)));
    return padCache.get(k);
  };
  for (let ti = 0; ti < tracks.length; ti += 1) {
    const t = tracks[ti];
    const runs = runsOf(t);
    for (let ri = 0; ri < runs.length; ri += 1) {
      totalRuns += 1;
      const run = runs[ri];
      const ang = G.segmentAxisAngle(run.a, run.b);
      if (ang < 0.5 || ang > 89.5) continue;
      const len = G.dist(run.a, run.b);
      const is45 = Math.abs(ang - 45) <= 0.5;
      const item = { ti: t.index ?? ti, net: t.net || null, layer: t.layer, a: run.a, b: run.b, len, ang, is45, exemptPad: null };
      if (!is45) { non45.push(item); continue; }
      diag45.push(item);
      if (len > diagMax + 1e-6) {
        let padHit = null;
        if (hasGeometry && t.net) {
          for (const p of samePadsOf(t.net, t.layer)) {
            const fromStart = G.pointInRect(run.a, p.rect, 0.01) && runs.slice(0, ri).every((r) => G.pointInRect(r.a, p.rect, 0.01) && G.pointInRect(r.b, p.rect, 0.01));
            const fromEnd = G.pointInRect(run.b, p.rect, 0.01) && runs.slice(ri + 1).every((r) => G.pointInRect(r.a, p.rect, 0.01) && G.pointInRect(r.b, p.rect, 0.01));
            if (!fromStart && !fromEnd) continue;
            // 点到凸矩形的距离沿线段是凸函数，最大值一定在两端点之一取得
            const maxD = Math.max(G.pointRectDist(run.a, p.rect), G.pointRectDist(run.b, p.rect));
            if (maxD <= leadMargin + 1e-6) { padHit = `${p.ref}.${p.num}`; break; }
          }
        }
        if (padHit) { item.exemptPad = padHit; exempt.push(item); } else tooLong.push(item);
      }
    }
  }
  const allDiags = [...diag45, ...non45];
  const maxDiag = allDiags.length ? Math.max(...allDiags.map((s) => s.len)) : 0;
  return { totalRuns, diagCount: allDiags.length, diag45, non45, tooLong, exempt, maxDiag };
}

/** WL-RTE-014 斜线只做拐角倒角，长线横平竖直（作者布线经验 E9） */
function rte014(ctx) {
  if (!ctx.segments.length) return na(['pcb.tracks 为空']);
  const diagMax = ctx.layout.diagMax;
  const diagHow = ctx.layout.diagMaxDeclared ? ctx.layout.diagMaxKey : 'WishBoard 默认值，待校准';
  const leadMargin = 30;
  const info = inspectDiagonals(ctx.tracks, ctx.pads, { diagMax, leadMargin, hasGeometry: ctx.hasGeometry });
  const fmt = (s) => `${s.net || '无网络'} 层 ${s.layer} ${pt(s.a)}→${pt(s.b)} 长度 ${f1(s.len)} mil`;
  const ev = [
    `检查走线段（合并共线段后）${info.totalRuns} 段，其中斜线 ${info.diagCount} 段（45° 斜线 ${info.diag45.length} 段，非 45° 任意角度 ${info.non45.length} 段`
      + `${info.diagCount ? `，最长 ${f1(info.maxDiag)} mil` : ''}）；阈值 diagMax = ${diagMax} mil（${diagHow}）`,
    `豁免：从焊盘引出的第一段且整段离同网络焊盘边缘 ≤ ${leadMargin} mil——${info.exempt.length} 段`
      + `${ctx.hasGeometry ? (info.exempt.length ? `（${listText(info.exempt.map((s) => `${fmt(s)}，${s.exemptPad}`), 4)}）` : '') : '（缺少 --geometry，无法识别焊盘引出豁免）'}`
  ];
  if (info.non45.length || info.tooLong.length) {
    if (info.non45.length) {
      const sorted = [...info.non45].sort((a, b) => b.len - a.len);
      ev.push(`非 45° 任意角度斜线 ${sorted.length} 段（一律不通过）：${listText(sorted.map((s) => `${fmt(s)}（${f1(s.ang)}°）`), 10)}`);
    }
    if (info.tooLong.length) {
      const sorted = [...info.tooLong].sort((a, b) => b.len - a.len);
      ev.push(`超过 diagMax（${diagMax} mil）的 45° 斜线 ${sorted.length} 段：${listText(sorted.map(fmt), 10)}`);
    }
    return fail(ev, `改成横平竖直，只在拐角处保留 ≤ ${diagMax} mil 的 45° 倒角`);
  }
  return pass(ev.concat(info.diagCount ? `没有任意角度斜线，未豁免的 45° 斜线长度都 ≤ ${diagMax} mil` : '全部为水平或竖直线段，没有斜线'));
}

/** 构建单个网络在某一层上的走线+过孔连接图（在 T 形分叉点和过孔中心切分线段）。 */
function singleLayerGraph(segs, vias, layer) {
  const TOL = 0.5;
  const nodes = new Map();
  const adj = new Map();
  const key = (p) => `${p[0].toFixed(3)},${p[1].toFixed(3)}`;
  const addNode = (k, p) => {
    if (!nodes.has(k)) { nodes.set(k, { k, p }); adj.set(k, []); }
    return k;
  };
  const addEdge = (a, b, w, seg = null) => {
    adj.get(a).push({ to: b, w, seg });
    adj.get(b).push({ to: a, w, seg });
  };
  const layerSegs = segs.filter((s) => s.layer === layer);
  for (const s of layerSegs) {
    const cuts = [s.a, s.b];
    for (const o of layerSegs) {
      if (o === s) continue;
      for (const q of [o.a, o.b]) if (G.pointOnSegmentInterior(q, s.a, s.b, TOL)) cuts.push(q);
    }
    for (const v of vias) if (G.pointOnSegmentInterior(v.at, s.a, s.b, TOL)) cuts.push(v.at);
    const len = G.dist(s.a, s.b);
    const tOf = (q) => ((q[0] - s.a[0]) * (s.b[0] - s.a[0]) + (q[1] - s.a[1]) * (s.b[1] - s.a[1])) / (len * len);
    const sorted = cuts.map((q) => [tOf(q), q]).sort((x, y) => x[0] - y[0]);
    for (let i = 1; i < sorted.length; i += 1) {
      const p = sorted[i - 1][1];
      const q = sorted[i][1];
      const d = G.dist(p, q);
      const k1 = addNode(key(p), p);
      const k2 = addNode(key(q), q);
      if (d > 1e-9) addEdge(k1, k2, d, s);
    }
  }
  const list = [...nodes.values()];
  for (let i = 0; i < list.length; i += 1) {
    for (let j = i + 1; j < list.length; j += 1) {
      if (G.dist(list[i].p, list[j].p) <= TOL) addEdge(list[i].k, list[j].k, 0);
    }
  }
  const viaKeys = new Map();
  for (const v of vias) {
    const vk = addNode(key(v.at), v.at);
    viaKeys.set(v, vk);
    for (const n of [...nodes.values()]) {
      if (n.k !== vk && G.dist(n.p, v.at) <= TOL) addEdge(n.k, vk, 0);
    }
  }
  const shortestFrom = (srcKeys) => {
    const distMap = new Map();
    const prev = new Map();
    const done = new Set();
    for (const k of srcKeys) distMap.set(k, 0);
    for (;;) {
      let best = null;
      for (const [k, d] of distMap) if (!done.has(k) && (best === null || d < distMap.get(best))) best = k;
      if (best === null) break;
      done.add(best);
      for (const e of adj.get(best) || []) {
        const nd = distMap.get(best) + e.w;
        if (!distMap.has(e.to) || nd < distMap.get(e.to) - 1e-9) {
          distMap.set(e.to, nd);
          prev.set(e.to, { from: best, seg: e.seg });
        }
      }
    }
    const pathTo = (dst) => {
      if (!distMap.has(dst)) return null;
      const outSegs = [];
      let cur = dst;
      while (prev.has(cur)) {
        const e = prev.get(cur);
        if (e.seg) outSegs.push(e.seg);
        cur = e.from;
      }
      return { length: distMap.get(dst), segs: outSegs.reverse() };
    };
    return { distMap, pathTo };
  };
  return { nodes, adj, viaKeys, shortestFrom };
}

/**
 * 统计短跳线式换层（WL-RTE-015，作者布线经验 E11），供规则与基准脚本共用。
 *   - 豁免：GND 扇出/缝合过孔（地网络过孔）、导热过孔（外露焊盘内或完全落在同网络焊盘内的过孔）、
 *     穿越禁布区（prohibit 含 COPPER/TRACK 且作用于主层）或安装孔禁布圆的必要换层；
 *   - 同一换层点并联的多个过孔（在主层上相距 < 100 mil 且主层走线连通长度 < 100 mil，与 WL-RTE-008 换层点口径一致）归为同一换层簇，不误判为短跳线；
 *   - 同一网络另一层上连接两个不同换层簇的走线段总长 ≤ jumpMax 判为可疑短跳线。
 */
export function inspectShortJumpers(ctx, { jumpMax = ctx.layout.jumpMax } = {}) {
  const eps = new Set(ctx.partList.map((p) => (p.pads.length ? exposedPad(p) : null)).filter(Boolean));
  const contacts = planeContacts(ctx);
  const exemptGround = [];
  const exemptThermal = [];
  const byNet = new Map();

  for (const v of ctx.vias) {
    if (!v.net || ctx.isGround(v.net)) {
      exemptGround.push(v);
      continue;
    }
    if (contacts.get(v.net)?.(...v.at)) continue; // 接内层整层铜的孔不是换层
    const isThermal = ctx.pads.some((p) => p.net === v.net && (
      (eps.has(p) && G.pointInRect(v.at, p.rect, 0.01))
      || G.pointInRect(v.at, p.rect, -(v.diameter || 24) / 2)
    ));
    if (isThermal) {
      exemptThermal.push(v);
      continue;
    }
    if (!byNet.has(v.net)) byNet.set(v.net, []);
    byNet.get(v.net).push(v);
  }

  const holes = mountingHoles(ctx).map((h) => ({ id: h.id, center: holeCenter(h) })).filter((h) => h.center);
  const holeR = screwSpec(ctx).radius;
  const crossingReason = (primaryLayer, v1, v2, segs) => {
    for (const k of ctx.layout.keepouts) {
      const hitsLayer = k.layers === 'all' || (Array.isArray(k.layers) && k.layers.includes(primaryLayer));
      const bansTrack = k.prohibit.some((x) => x === 'COPPER' || x === 'TRACK');
      if (!hitsLayer || !bansTrack) continue;
      if (G.segmentLengthInRect(v1.at, v2.at, k.rect) > 1e-6
        || segs.some((s) => G.segmentLengthInRect(s.a, s.b, k.rect) > 1e-6)) {
        return `穿越禁布区 ${k.id}${k.reason ? `（${k.reason}）` : ''}`;
      }
    }
    for (const h of holes) {
      if (G.pointSegDist(h.center, v1.at, v2.at) < holeR - 1e-6
        || segs.some((s) => G.pointSegDist(h.center, s.a, s.b) < holeR - 1e-6)) {
        return `穿越安装孔 ${h.id} 禁布圆`;
      }
    }
    return null;
  };

  const suspicious = [];
  const exemptCrossing = [];
  const longJumpers = [];
  let checkedVias = 0;

  for (const net of [...byNet.keys()].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))) {
    const vias = byNet.get(net);
    checkedVias += vias.length;
    if (vias.length < 2) continue;

    const netSegs = ctx.segments.filter((s) => s.net === net);
    const netPads = ctx.padsOfNet(net);
    const padL1 = netPads.filter((p) => p.layers.includes(1) && !p.layers.includes(2)).length;
    const padL2 = netPads.filter((p) => p.layers.includes(2) && !p.layers.includes(1)).length;
    const lenL1 = netSegs.filter((s) => s.layer === 1).reduce((a, s) => a + G.dist(s.a, s.b), 0);
    const lenL2 = netSegs.filter((s) => s.layer === 2).reduce((a, s) => a + G.dist(s.a, s.b), 0);
    const primaryLayer = padL1 !== padL2 ? (padL1 > padL2 ? 1 : 2) : (lenL2 > lenL1 + 1e-6 ? 2 : 1);
    const gPrimary = singleLayerGraph(netSegs, vias, primaryLayer);

    // 将在主层上相距 < 100 mil 且主层走线直连 < 100 mil 的并联过孔合并为一个换层簇（WL-RTE-008）
    const parent = vias.map((_, i) => i);
    const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
    for (let i = 0; i < vias.length; i += 1) {
      const k1 = gPrimary.viaKeys.get(vias[i]);
      const sp = gPrimary.shortestFrom([k1]);
      for (let j = i + 1; j < vias.length; j += 1) {
        if (G.dist(vias[i].at, vias[j].at) >= 100) continue;
        const k2 = gPrimary.viaKeys.get(vias[j]);
        const d = sp.distMap.get(k2);
        if (d !== undefined && d < 100) parent[find(i)] = find(j);
      }
    }
    const clusterMap = new Map();
    vias.forEach((v, i) => {
      const r = find(i);
      if (!clusterMap.has(r)) clusterMap.set(r, []);
      clusterMap.get(r).push(v);
    });
    const clusters = [...clusterMap.values()];
    if (clusters.length < 2) continue;
    for (const otherLayer of copperLayers(ctx.design)) {
    if (otherLayer === primaryLayer) continue;
    const gOther = singleLayerGraph(netSegs, vias, otherLayer);

    // 计算各换层簇之间在另一层上的最短路径，按连通分量各自做 MST 避免 3+ 过孔重复计数
    const pairBest = new Map();
    for (let i = 0; i < clusters.length; i += 1) {
      const srcKeys = clusters[i].map((v) => gOther.viaKeys.get(v));
      const sp = gOther.shortestFrom(srcKeys);
      for (let j = i + 1; j < clusters.length; j += 1) {
        let best = null;
        for (const v2 of clusters[j]) {
          const p = sp.pathTo(gOther.viaKeys.get(v2));
          if (!p || p.length <= 1e-6) continue;
          // 找出簇 i 里离 v2 最近的源过孔（用于精确报告坐标）
          let v1 = clusters[i][0];
          if (clusters[i].length > 1) {
            let bestD = Infinity;
            for (const cand of clusters[i]) {
              const d = G.dist(cand.at, v2.at);
              if (d < bestD) { bestD = d; v1 = cand; }
            }
          }
          if (!best || p.length < best.length - 1e-6) best = { i, j, v1, v2, length: p.length, segs: p.segs };
        }
        if (best) pairBest.set(`${i}:${j}`, best);
      }
    }

    // 另一层连通分量
    const cParent = clusters.map((_, i) => i);
    const cFind = (i) => (cParent[i] === i ? i : (cParent[i] = cFind(cParent[i])));
    for (const e of pairBest.values()) cParent[cFind(e.i)] = cFind(e.j);
    const comps = new Map();
    clusters.forEach((_, i) => {
      const r = cFind(i);
      if (!comps.has(r)) comps.set(r, []);
      comps.get(r).push(i);
    });

    for (const nodes of comps.values()) {
      if (nodes.length < 2) continue;
      // Prim MST 取出代表跳线（2 个过孔恰好 1 条，T 形 3 个过孔取 2 条）
      const inTree = new Set([nodes[0]]);
      const edges = [];
      while (inTree.size < nodes.length) {
        let best = null;
        for (const u of inTree) {
          for (const w of nodes) {
            if (inTree.has(w)) continue;
            const e = pairBest.get(u < w ? `${u}:${w}` : `${w}:${u}`);
            if (!e) continue;
            if (!best || e.length < best.length - 1e-6) best = { ...e, next: w };
          }
        }
        if (!best) break;
        inTree.add(best.next);
        edges.push(best);
      }
      for (const e of edges) {
        const reason = crossingReason(primaryLayer, e.v1, e.v2, e.segs);
        const rec = {
          net,
          layer: otherLayer,
          primaryLayer,
          v1: e.v1,
          v2: e.v2,
          length: e.length,
          short: e.length <= jumpMax + 1e-6,
          exemptReason: reason
        };
        if (rec.short) {
          if (reason) exemptCrossing.push(rec);
          else suspicious.push(rec);
        } else {
          longJumpers.push(rec);
        }
      }
    }
    }
  }

  return {
    jumpMax,
    checkedVias,
    exemptGround,
    exemptThermal,
    exemptCrossing,
    longJumpers,
    suspicious
  };
}

/** WL-RTE-015 避免短跳线式换层（作者布线经验 E11） */
function rte015(ctx) {
  if (![2, 4].includes(ctx.board.layers)) return na([`板子是 ${ctx.board.layers} 层（本规则按两层板、四层板的换层跳线编写）`]);
  if (!ctx.tracks.length) return na(['pcb.tracks 为空']);
  const jumpMax = ctx.layout.jumpMax;
  const jumpHow = ctx.layout.jumpMaxDeclared ? ctx.layout.jumpMaxKey : 'WishBoard 默认值，待校准';
  const info = inspectShortJumpers(ctx, { jumpMax });
  const fmt = (j) => `${j.net}：过孔 ${pt(j.v1.at)} ↔ ${pt(j.v2.at)}，层 ${j.layer} 跳线长度 ${f1(j.length)} mil`;
  const ev = [
    `检查非地换层过孔 ${info.checkedVias} 个，阈值 jumpMax = ${jumpMax} mil（${jumpHow}）；豁免：GND 扇出/缝合过孔 ${info.exemptGround.length} 个、导热过孔 ${info.exemptThermal.length} 个、穿越禁布区/安装孔禁布圆 ${info.exemptCrossing.length} 处`
  ];
  if (info.exemptCrossing.length) {
    ev.push(`必要换层豁免：${listText(info.exemptCrossing.map((j) => `${fmt(j)}（${j.exemptReason}）`), 6)}`);
  }
  if (info.suspicious.length) {
    const sorted = [...info.suspicious].sort((a, b) => a.length - b.length || a.net.localeCompare(b.net));
    ev.push(`可疑短跳线 ${sorted.length} 处（≤ ${jumpMax} mil）：${listText(sorted.map(fmt), 10)}`);
    return fail(ev, '检查能否在同一层绕过去' + (ctx.assist ? '；可用 wish route --explain 对比' : ''));
  }
  return pass(ev.concat(info.longJumpers.length
    ? `没有未豁免的 ≤ ${jumpMax} mil 短跳线（另有 ${info.longJumpers.length} 处 > ${jumpMax} mil 的长跨层走线）`
    : '没有可疑的短跳线式换层'));
}

export const rules = {
  'WL-RTE-001': rte001,
  'WL-RTE-002': rte002,
  'WL-RTE-003': rte003,
  'WL-RTE-004': rte004,
  'WL-RTE-005': rte005,
  'WL-RTE-007': rte007,
  'WL-RTE-008': rte008,
  'WL-RTE-009': rte009,
  'WL-RTE-010': rte010,
  'WL-RTE-012': rte012,
  'WL-RTE-013': rte013,
  'WL-RTE-014': rte014,
  'WL-RTE-015': rte015,
  'WL-RTE-016': rte016,
  'WL-RTE-017': rte017,
  'WL-RTE-018': rte018,
  'WL-RTE-019': rte019
};

export { inspectRouteBends, inspectTeeJunctions, logicalBends, inspectDeadEnds };
