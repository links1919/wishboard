import { CRYSTAL_LIMIT, CRYSTAL_TRACE_TARGET, LOAD_TOLERANCE, sensitiveZones, foreignCopper } from './zones.js';
// 信号类规则：WL-SIG-001、002、003、005、006（WL-SIG-004 只能人工检查）。
import * as G from '../geom/index.js';
import { copperLayers } from '../geom/layers.js';
import { netGraph } from './netgraph.js';
import { na, needGeometry, combine, itemEvidence, f1, pt, rectText, nearestEdge, EDGE_CN, PASS, FAIL, UNKNOWN } from './common.js';

const SENSITIVE_NET = /(^|_)(FB|TMR|TIM|THR|TRIG|DIS|CV|CT|RT|ADC|AIN|VREF|XIN|XOUT|XTAL\w*|OSC\w*)\d*(_|$)/i;
const NOISY_NET = /^(SW|LX|PH|SWN|SW_?NODE)\d*$|_(SW|LX)\d*$/i;

const netLength = (ctx, net) => ctx.segments.filter((s) => s.net === net).reduce((a, s) => a + G.dist(s.a, s.b), 0);

/** 两条线段平行段的重叠长度和中心距（不平行时返回 null）。 */
function parallelOverlap(s, t) {
  const ang = G.segmentsAngle(s.a, s.b, t.a, t.b);
  if (ang === null || ang > 10) return null;
  const len = G.dist(s.a, s.b);
  const ux = (s.b[0] - s.a[0]) / len; const uy = (s.b[1] - s.a[1]) / len;
  const proj = (p) => (p[0] - s.a[0]) * ux + (p[1] - s.a[1]) * uy;
  const lo = Math.max(0, Math.min(proj(t.a), proj(t.b)));
  const hi = Math.min(len, Math.max(proj(t.a), proj(t.b)));
  if (hi - lo <= 0) return null;
  const mid = (lo + hi) / 2;
  const m = [s.a[0] + ux * mid, s.a[1] + uy * mid];
  return { overlap: hi - lo, gap: G.pointSegDist(m, t.a, t.b) };
}

/** WL-SIG-001 检查哪些网络：meta.layout.sensitiveNets，没有声明时按网络名推断。wish route 用同一份名单决定优先布哪些网络。 */
export function sensitiveNetsOf(ctx) {
  if (ctx.layout.sensitiveNets) return { nets: ctx.layout.sensitiveNets, how: 'meta.layout.sensitiveNets' };
  const all = new Set();
  for (const p of ctx.partList) for (const n of ctx.pinNets(p)) if (SENSITIVE_NET.test(n) && !/_OUT\d*$/i.test(n) && !ctx.isGround(n)) all.add(n);
  return { nets: [...all].sort(), how: '按网络名推断（FB、TMR、ADC、VREF 等，不含以 _OUT 结尾的输出网络）' };
}

/** WL-SIG-001 高阻抗、定时和反馈节点要短 */
function sig001(ctx) {
  const { nets, how } = sensitiveNetsOf(ctx);
  if (!nets.length) return na([`${how}：没有高阻抗、定时或反馈网络`]);
  const noisy = new Set();
  for (const s of ctx.segments) if (s.net && NOISY_NET.test(s.net)) noisy.add(s.net);
  for (const p of ctx.layout.powerPaths) noisy.add(p.net);
  const items = [];
  for (const net of nets) {
    const segs = ctx.segments.filter((s) => s.net === net);
    if (!segs.length) { items.push([PASS, `${net}：pcb.tracks 中没有走线`]); continue; }
    const len = netLength(ctx, net);
    let par = 0;
    const with_ = new Set();
    for (const s of segs) {
      for (const t of ctx.segments) {
        if (t.layer !== s.layer || !noisy.has(t.net) || t.net === net) continue;
        const o = parallelOverlap(s, t);
        if (o && o.gap < 3 * Math.max(s.width, t.width)) { par += o.overlap; with_.add(t.net); }
      }
    }
    const st = len <= 500 && par <= 200 ? PASS : FAIL;
    items.push([st, `${net}：走线总长 ${f1(len)} mil${len <= 500 ? ' ≤' : ' >'} 500 mil；与噪声网络平行且中心距 < 3 倍线宽的长度 ${f1(par)} mil${with_.size ? `（${[...with_].join('、')}）` : ''}${par <= 200 ? ' ≤' : ' >'} 200 mil`]);
  }
  const status = combine(items.map((i) => i[0]));
  const noisyText = noisy.size ? `噪声网络：${[...noisy].join('、')}（开关节点按网络名推断，大电流网络取自 powerPaths）` : '没有识别出噪声网络（开关节点 SW、LX，或 powerPaths 中的大电流网络），平行长度按 0 计';
  return { status, evidence: [how, ...items.map((i) => i[1]), noisyText], fix: status === PASS ? null : '把定时电容、反馈电阻贴近芯片引脚，缩短这些网络；不要与开关节点或大电流走线长距离平行' };
}

// 比较同一时钟脚的两段直线距离，不依赖走线。仅检查一端接信号、另一端接地的负载电容。
export function loadPositions(ctx, xp, targets) {
  const pin = targets.reduce((a,b) => G.dist(xp.at,a.at) <= G.dist(xp.at,b.at) ? a : b);
  const limit = G.dist(xp.at,pin.at);
  const items = [];
  for (const pad of ctx.pads) {
    if (pad.net !== xp.net || pad.part.kind !== 'capacitor' || !pad.part.pads.some(p => ctx.isGround(p.net))) continue;
    const distance = G.dist(pad.at,pin.at);
    const ok = distance <= limit + LOAD_TOLERANCE;
    items.push([ok ? PASS : FAIL, `负载电容 ${pad.ref}.${pad.num} 到 ${pin.ref}.${pin.num} ${f1(distance)} mil ${ok ? '≤' : '>'} ${xp.ref}.${xp.num} 到该脚 ${f1(limit)} + ${LOAD_TOLERANCE} mil`]);
  }
  return items;
}

export const CRYSTAL_CLEARANCE = 200; // mil，自晶振外框起算

// 净空跨面。预先筛掉所接芯片和信号对地负载，搜索时只需平移外框。
export function crystalClearance(x, parts, { isGround, powerUp }) {
  const nets = new Set(x.pads.map(p => p.net).filter(n => n && n !== 'NC' && !isGround(n) && !powerUp.has(n)));
  const connected = p => p.pads.some(q => nets.has(q.net));
  const loadCaps = parts.filter(p => p.kind === 'capacitor' && connected(p) && p.pads.some(q => isGround(q.net)));
  const ics = parts.filter(p => p.kind === 'ic' && connected(p));
  const allowed = new Set([x, ...ics, ...loadCaps]);
  const unrelated = parts.filter(p => p.bbox && !allowed.has(p));
  function conflicts(box = x.bbox) {
    const zone = G.expandRect(box, CRYSTAL_CLEARANCE);
    return unrelated.filter(p => G.rectsOverlap(p.bbox, zone));
  }
  return { ics, loadCaps, conflicts };
}

/** WL-SIG-002 晶振紧靠芯片，周围只放负载电容，并打过孔包地 */
function sig002(ctx) {
  const xs = ctx.partList.filter((p) => p.kind === 'crystal');
  if (!xs.length) return na(['没有晶振或振荡器（位号 X、Y，或型号含 crystal、晶振、XTAL）']);
  const g = needGeometry(ctx);
  if (g) return g;
  const items = [];
  for (const x of xs) {
    if (!x.bbox) { items.push([UNKNOWN, `${x.id}：没有坐标或封装数据`]); continue; }
    const sigNets = [...new Set(x.pads.map((p) => p.net).filter((n) => n && !ctx.isGround(n)))];
    const icPads = ctx.pads.filter((p) => sigNets.includes(p.net) && p.part.kind === 'ic');
    const { ics, loadCaps, conflicts } = crystalClearance(x, ctx.partList, ctx);
    const sub = [];
    const center = G.rectCenter(x.bbox);
    if (!icPads.length) sub.push([UNKNOWN, '没有找到与晶振信号网络相连的 IC 焊盘']);
    else {
      const best = icPads.map((p) => ({ p, d: G.dist(center, p.at) })).sort((a, b) => a.d - b.d)[0];
      sub.push([best.d <= CRYSTAL_LIMIT ? PASS : FAIL, `中心到 ${best.p.ref}.${best.p.num} ${f1(best.d)} mil（≤ ${CRYSTAL_LIMIT}）`]);
      for (const xp of x.pads.filter((p) => sigNets.includes(p.net))) {
        const targets = icPads.filter((p) => p.net === xp.net);
        if (!targets.length) continue;
        if (!ctx.powerUp.has(xp.net)) sub.push(...loadPositions(ctx, xp, targets));
        if (ctx.placementOnly) continue;
        const r = netGraph(ctx, xp.net).shortest(xp, targets);
        if (!r) sub.push([UNKNOWN, `${x.id}.${xp.num}（${xp.net}）到芯片在 pcb.tracks 中没有连通`]);
        else sub.push([r.length <= CRYSTAL_TRACE_TARGET ? PASS : FAIL, `${xp.net} 走线 ${f1(r.length)} mil（目标 ≤ ${CRYSTAL_TRACE_TARGET}）`]);
      }
    }
    const others = conflicts().map(p => p.id);
    sub.push([others.length ? FAIL : PASS, others.length ? `外框外扩 ${CRYSTAL_CLEARANCE} mil 内有其他器件 ${others.join('、')}` : `外框外扩 ${CRYSTAL_CLEARANCE} mil 内只有晶振、负载电容${ics.length ? `和所接芯片 ${ics.map((i) => i.id).join('、')}` : ''}`]);
    if (ctx.placementOnly) {
      for (const [status, text] of sub) items.push([status, `${x.id}：${text}`]);
      continue;
    }
    const under = [...new Set(ctx.segments.filter((s) => !(x.pads.some((p) => p.net === s.net)) && G.copperSegHitsRect(s.a, s.b, s.width, x.bbox)).map((s) => s.track))];
    sub.push([under.length ? FAIL : PASS, under.length ? `外框下方有其他网络的走线 ${under.map((t) => `#${t.index}（${t.net}）`).join('、')}` : '外框下方没有其他网络的走线']);
    const group = G.unionRect([x.bbox, ...loadCaps.map((c) => c.bbox)]);
    const ringZone = G.expandRect(group, 100);
    const gndVias = ctx.vias.filter((v) => ctx.isGround(v.net) && G.pointInRect(v.at, ringZone) && !G.pointInRect(v.at, group));
    const per = 2 * (G.rectWidth(group) + G.rectHeight(group)) + 8 * 50;
    const need = Math.max(2, Math.ceil(per / 200));
    sub.push([gndVias.length >= need ? PASS : FAIL, `晶振和负载电容外围 100 mil 内有 ${gndVias.length} 个 GND 过孔（按周长 ${f1(per)} mil、每 ≤ 200 mil 一个，需要 ≥ ${need} 个）`]);
    const st = combine(sub.map((s) => s[0]));
    items.push([st, `${x.id}（负载电容 ${loadCaps.map((c) => c.id).join('、') || '无'}）：${sub.map((s) => s[1]).join('；')}`]);
  }
  const status = combine(items.map((i) => i[0]));
  const fix = '晶振靠近时钟脚，负载电容放在晶振和芯片之间，移开周围其他器件';
  if (ctx.placementOnly) return { status, evidence: itemEvidence(ctx, items), fix: status === FAIL ? fix : null };
  return { status, evidence: items.map((i) => i[1]).concat('包地铜是否完整、是否多点接地要在客户端铺铜后确认'), fix: status === PASS ? null : fix + '；用 GND 铜围一圈并每隔 ≤ 200 mil 打一个 GND 过孔' };
}

/** WL-SIG-003 差分对成对走线 */
function sig003(ctx) {
  const pairs = Array.isArray(ctx.expect.pairs) ? ctx.expect.pairs.filter((p) => Array.isArray(p) && p.length === 2) : [];
  if (!pairs.length) return na(['expect 中没有 pairs（差分对配对）']);
  const items = [];
  for (const [a, b] of pairs) {
    const sa = ctx.segments.filter((s) => s.net === a);
    const sb = ctx.segments.filter((s) => s.net === b);
    if (!sa.length || !sb.length) { items.push([UNKNOWN, `${a}/${b}：pcb.tracks 中${!sa.length ? ` ${a}` : ''}${!sb.length ? ` ${b}` : ''} 没有走线（差分走线可能在客户端完成）`]); continue; }
    const la = new Set(sa.map((s) => s.layer)); const lb = new Set(sb.map((s) => s.layer));
    const sameLayer = la.size === 1 && lb.size === 1 && [...la][0] === [...lb][0];
    const lenA = sa.reduce((x, s) => x + G.dist(s.a, s.b), 0);
    const lenB = sb.reduce((x, s) => x + G.dist(s.a, s.b), 0);
    const diff = Math.abs(lenA - lenB) / Math.max(lenA, lenB);
    const gaps = [];
    for (const s of sa) for (const t of sb) {
      if (s.layer !== t.layer) continue;
      const o = parallelOverlap(s, t);
      if (o && o.gap < 5 * Math.max(s.width, t.width)) gaps.push(o.gap);
    }
    const sub = [];
    sub.push([sameLayer ? PASS : FAIL, sameLayer ? `同在层 ${[...la][0]}` : `层不一致（${a}: ${[...la].join('/')}，${b}: ${[...lb].join('/')}）`]);
    sub.push([diff <= 0.1 ? PASS : FAIL, `长度 ${f1(lenA)} / ${f1(lenB)} mil，相差 ${(diff * 100).toFixed(1)}%（≤ 10%）`]);
    if (!gaps.length) sub.push([FAIL, '没有找到平行段']);
    else {
      const var_ = (Math.max(...gaps) - Math.min(...gaps)) / Math.min(...gaps);
      sub.push([var_ <= 0.2 ? PASS : FAIL, `平行段中心距 ${f1(Math.min(...gaps))}–${f1(Math.max(...gaps))} mil，变化 ${(var_ * 100).toFixed(1)}%（≤ 20%）`]);
    }
    items.push([combine(sub.map((s) => s[0])), `${a}/${b}：${sub.map((s) => s[1]).join('；')}`]);
  }
  const status = combine(items.map((i) => i[0]));
  return { status, evidence: items.map((i) => i[1]), fix: status === PASS ? null : '两条线同层、平行、间距一致、长度相近；两层板做不了阻抗控制，保持短而紧耦合' };
}

/** 禁布区里有哪些东西。 */
function keepoutHits(ctx, ko, exceptRef) {
  const onLayer = (layer) => ko.layers === 'all' || ko.layers.includes(layer);
  const tracks = [...new Set(ctx.segments.filter((s) => onLayer(s.layer) && G.copperSegHitsRect(s.a, s.b, s.width, ko.rect)).map((s) => s.track))];
  const vias = ctx.vias.filter((v) => G.pointRectDist(v.at, ko.rect) < v.diameter / 2);
  const parts = ctx.partList.filter((p) => p.id !== exceptRef && p.bbox && G.rectsOverlap(p.bbox, ko.rect)).map((p) => p.id);
  return { tracks, vias, parts };
}

/** WL-SIG-005 模组天线净空 */
function sig005(ctx) {
  const modules = ctx.partList.filter((p) => p.antennaModule);
  const kos = ctx.layout.keepouts.filter((k) => k.kind === 'antenna');
  if (!modules.length && !kos.length) return na(['没有带 PCB 天线或陶瓷天线的模组（按型号推断：ESP32-xx-MINI、WROOM、WROVER 等），也没有声明 antenna 禁布区']);
  const items = [];
  for (const m of modules) {
    const mine = kos.filter((k) => k.ref === m.id || (!k.ref && modules.length === 1));
    if (!mine.length) items.push([FAIL, `${m.id}（${m.ic}）是带天线的模组，但 meta.layout.keepouts 中没有 kind = "antenna" 的禁布区`]);
  }
  for (const k of kos) {
    const ne = nearestEdge(ctx, k.rect);
    const sub = [];
    sub.push([ne.dist <= 20 ? PASS : FAIL, `禁布区 ${rectText(k.rect)} 距${EDGE_CN[ne.edge]}板边 ${f1(ne.dist)} mil${ne.dist <= 20 ? '（伸出或贴齐板边）' : '，天线没有伸出或贴齐板边'}`]);
    const h = keepoutHits(ctx, k, k.ref);
    if (!ctx.placementOnly) sub.push([h.tracks.length ? FAIL : PASS, h.tracks.length ? `区内有走线 ${h.tracks.map((t) => `#${t.index}（${t.net}，层 ${t.layer}）`).join('、')}` : '区内没有走线']);
    if (!ctx.placementOnly) sub.push([h.vias.length ? FAIL : PASS, h.vias.length ? `区内有过孔 ${h.vias.map((v) => `${v.net}@${pt(v.at)}`).join('、')}` : '区内没有过孔']);
    if (!ctx.hasGeometry) sub.push([UNKNOWN, '缺少 --geometry，无法检查区内有没有其他器件']);
    else sub.push([h.parts.length ? FAIL : PASS, h.parts.length ? `区内有其他器件 ${h.parts.join('、')}` : '区内没有其他器件']);
    if (!ctx.placementOnly && k.layers !== 'all' && !copperLayers(ctx.design).every((L) => k.layers.includes(L))) sub.push([FAIL, `禁布层只有 ${k.layers.join('、')}，天线下方所有层都要禁铜`]);
    items.push([combine(sub.map((s) => s[0])), `${k.id}${k.ref ? `（${k.ref}）` : ''}：${itemEvidence(ctx, sub).join('；')}`]);
  }
  const status = combine(items.map((i) => i[0]));
  if (ctx.placementOnly) return { status, evidence: itemEvidence(ctx, items), fix: status === FAIL ? '天线伸出或贴齐板边，声明净空区并移开区内其他器件' : null };
  return { status, evidence: items.map((i) => i[1]).concat('净空尺寸以模组手册为准；铺铜是否避开要在客户端确认（构建后用 add-region.js 画禁布区）'), fix: status === PASS ? null : '把模组天线伸出或贴齐板边，按手册在 meta.layout.keepouts 中声明天线净空区，区内所有层不走线、不打过孔、不放器件' };
}


/** WL-SIG-006 晶振、非屏蔽电感下方的铜 */
function sig006(ctx) {
  const targets = sensitiveZones(ctx);
  if (!targets.length) return ctx.partList.some(p => p.kind === 'inductor') ? { status: PASS, evidence: ['屏蔽电感保留地'], fix: null } : na(['没有晶振或电感']);
  const g = needGeometry(ctx);
  if (g) return g;
  const items = [];
  for (const zone of targets) {
    const { part: t, rect: need } = zone;
    if (!need) { items.push([UNKNOWN, `${t.id}：没有坐标或封装数据`]); continue; }
    const kind = t.kind === 'crystal' ? '晶振' : '非屏蔽电感';
    const ko = ctx.layout.keepouts.find((k) => k.ref === t.id) || null;
    const keepGround = !!(ko && ko.keepGround && ko.reason);
    const sub = [];
    const { tracks: badU, vias } = foreignCopper(ctx, zone);
    sub.push([badU.length ? FAIL : PASS, badU.length ? `外扩框有其他网络走线 ${badU.map(x => `#${x.index}（${x.net}，层 ${x.layer}）`).join('、')}` : '无其他网络走线']);
    sub.push([vias.length ? FAIL : PASS, vias.length ? `外扩框有其他网络过孔 ${vias.map(v => `${v.net}@${pt(v.at)}`).join('、')}` : '无其他网络过孔']);
    // 禁铺区声明独立于走线检查
    if (!ko) sub.push([FAIL, `meta.layout.keepouts 中没有 ref = "${t.id}" 的禁铺区（应覆盖外框外扩 20 mil：${rectText(need)}）`]);
    else if (keepGround) sub.push([PASS, `${ko.id} 声明保留地（keepGround），依据：${ko.reason}——偏离 WishBoard 默认值，需在运行记录中写明`]);
    else {
      const covers = G.rectInRect(need, ko.rect, 0.5);
      // 有内层整层地屏蔽时，禁铺区管到外层就够，不必在内层铜上挖洞。
      const shielded = zone.layers.length < copperLayers(ctx.design).length;
      const allLayers = ko.layers === 'all' || zone.layers.every((L) => ko.layers.includes(L) || (shielded && L > 2));
      const copper = ko.prohibit.some((p) => ['COPPER', 'FILL', 'PLANE', 'POUR'].includes(p));
      const ok = covers && allLayers && copper;
      sub.push([ok ? PASS : FAIL, `${ko.id}：${covers ? '覆盖外框外扩 20 mil' : `没有覆盖外框外扩 20 mil（需要 ${rectText(need)}）`}；${allLayers ? '所有层' : `只有层 ${ko.layers.join('、')}`}；禁止 ${ko.prohibit.join('、')}${copper ? '' : '（缺少 COPPER）'}`]);
    }
    items.push([combine(sub.map((s) => s[0])), `${t.id}（${kind}）：${sub.map((s) => s[1]).join('；')}`]);
  }
  const status = combine(items.map((i) => i[0]));
  return { status, evidence: items.map((i) => i[1]).concat('铺铜实际是否避开要在客户端确认；禁铺区构建后可以用 add-region.js 画出'), fix: status === PASS ? null : '晶振和非屏蔽电感外框外扩 20 mil 内不走其他网络的线、不打其他网络的过孔，并在 meta.layout.keepouts 中声明禁铺区（外框外扩 ≥ 20 mil）；手册明确要求保留地时写 keepGround 和 reason' };
}

export const rules = { 'WL-SIG-001': sig001, 'WL-SIG-002': sig002, 'WL-SIG-003': sig003, 'WL-SIG-005': sig005, 'WL-SIG-006': sig006 };
