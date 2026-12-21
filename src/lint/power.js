import { DECOUPLING_TARGET } from './zones.js';
// 电源类规则：WL-PWR-001～005（WL-PWR-006、WL-PWR-007 只能人工检查）。
import * as G from '../geom/index.js';
import { netGraph, findPad } from './netgraph.js';
import { declaredWidth } from '../metrics/widths.js';
import { pass, fail, na, unknown, needGeometry, combine, itemEvidence, listText, f1, pt, PASS, FAIL, UNKNOWN } from './common.js';
import { SUPPLY_NET, protectionCircuit, inferredPowerNets } from './power-nets.js';

/** 一个 IC 的电源网络：powers 中的 up 网络，或按网络名推断（VCC、VDD、VIN、VBUS、VBAT、VSYS、3V3 等）。 */
function supplyNetsOf(ctx, ic) {
  const nets = [...new Set(ctx.pinNets(ic))].filter((n) => !ctx.isGround(n));
  return nets.filter((n) => ctx.powerUp.has(n) || SUPPLY_NET.test(n)).map((n) => ({ net: n, how: ctx.powerUp.has(n) ? 'powers' : '按网络名推断' }));
}

/** WL-PWR-001 去耦电容紧贴 IC 电源引脚 */
function pwr001(ctx) {
  const ics = ctx.partList.filter((p) => p.kind === 'ic');
  if (!ics.length) return na(['没有 IC（位号 U）']);
  const g = needGeometry(ctx);
  if (g) return g;
  // 两级（作者实物板校准 2026-12-12，must = 功能缺陷）：> MUST_LIMIT 才是 must；两层板在 150–250 mil 之间为 should
  const MUST_LIMIT = 250;
  const LIMIT = ctx.board.layers >= 4 ? 250 : DECOUPLING_TARGET;
  const caps = ctx.partList.filter((p) => p.kind === 'capacitor' && p.pads.length === 2);
  const items = [];
  const hints = [];
  for (const ic of ics) {
    if (!ic.pads.length) { items.push([UNKNOWN, `${ic.id}：缺少焊盘数据`]); continue; }
    const icNets = new Set(ctx.pinNets(ic));
    for (const { net, how } of supplyNetsOf(ctx, ic)) {
      const icPads = ic.pads.filter((p) => p.net === net);
      if (!icPads.length) continue;
      const cands = [];
      for (const c of caps) {
        const [p1, p2] = c.pads;
        for (const [a, b] of [[p1, p2], [p2, p1]]) {
          if (a.net !== net || !b.net || b.net === net) continue;
          if (!(ctx.isGround(b.net) || icNets.has(b.net))) continue;
          const best = icPads.map((ip) => ({ ip, d: G.dist(a.at, ip.at) })).sort((x, y) => x.d - y.d)[0];
          cands.push({ c, a, ...best, ret: b.net });
        }
      }
      const label = `${ic.id}（${ic.ic}）${net}（${how}，${icPads.map((p) => `${ic.id}.${p.num}`).join('、')}）`;
      if (!cands.length) { items.push([FAIL, `${label}：没有找到一端接 ${net}、另一端接地或接该 IC 回流脚的电容`, 'must']); continue; }
      cands.sort((x, y) => x.d - y.d);
      const b = cands[0];
      const msg = `${label}：最近的 ${b.c.id} 的 ${net} 焊盘 ${pt(b.a.at)} 到 ${ic.id}.${b.ip.num} ${f1(b.d)} mil`;
      if (b.d <= LIMIT) items.push([PASS, `${msg} ≤ ${LIMIT} mil`]);
      else if (b.d <= MUST_LIMIT) items.push([FAIL, `${msg} > ${LIMIT} mil 目标，但 ≤ ${MUST_LIMIT} mil（should 级）`, 'should']);
      else items.push([FAIL, `${msg} > ${MUST_LIMIT} mil（must 级）`, 'must']);
      for (const ip of icPads) {
        const d = Math.min(...cands.map((c) => G.dist(c.a.at, ip.at)));
        if (d > LIMIT && icPads.length > 1) hints.push(`${ic.id}.${ip.num}（${net}）${LIMIT} mil 内没有电容（最近 ${f1(d)} mil）`);
      }
    }
  }
  if (!items.length) return na(['IC 的引脚中没有识别出电源网络']);
  const status = combine(items.map((i) => i[0]));
  const ev = itemEvidence(ctx, items);
  ev.push(`判据：${ctx.board.layers >= 4 ? '四层及以上' : '两层板'}，电容电源焊盘到同网络 IC 焊盘中心距 ≤ ${LIMIT} mil 为目标（should）；> ${MUST_LIMIT} mil 才是 must（WishBoard 默认值，待校准；作者实物板校准 2026-12-12）；电源脚多的 IC 只要求每个电源网络有一颗电容在范围内`);
  if (hints.length) ev.push(`提示（不计入结论）：${listText(hints)}`);
  ev.push('未检查：电源入口储能电容到入口的距离（≤ 500 mil）、电容与 IC 之间是否经过过孔');
  const out = { status, evidence: ev, fix: status === PASS ? null : `把去耦电容移到电源脚旁 ${LIMIT} mil 内（目标 50–100 mil），同层直连，地焊盘就近打地过孔` };
  if (status === FAIL && !items.some((i) => i[0] === FAIL && i[2] === 'must')) out.severity = 'should';
  return out;
}

/** WL-PWR-002 电源网络在 design.json 中声明线宽下限 */
function pwr002(ctx) {
  const set = new Map();
  for (const n of ctx.powerUp) set.set(n, 'powers');
  for (const n of ctx.grounds) if (ctx.partsOnNet(n).length) set.set(n, 'powers（地）');
  for (const p of ctx.layout.powerPaths) if (!set.has(p.net)) set.set(p.net, 'meta.layout.powerPaths');
  for (const [n, how] of inferredPowerNets(ctx)) if (!set.has(n)) set.set(n, how);
  if (!set.size) return na(['没有电源网络（powers 为空，也没有 powerPaths）']);
  const floor = Number(ctx.pcbRules.trackWidth);
  const ok = [];
  const bad = [];
  const problems = [];
  for (const [net, how] of set) {
    const w = declaredWidth(ctx.design, net);
    if (!w) bad.push(`${net}（${how}）没有在 nets 中声明 width 或 class`);
    // 已确认的局部电源默认就用板规 trackWidth，其他供电和地仍须大于它。
    else if (w.width < floor || (w.width === floor && !ctx.localPower?.has(net))) {
      bad.push(`${net}（${how}）声明 ${w.width} mil（${w.via}），不满足全局 trackWidth ${floor} mil 的供电要求`);
    } else {
      ok.push(`${net} ${w.width} mil（${w.via}）`);
      continue;
    }
    problems.push({net,text:bad.at(-1)});
  }
  const ev = [];
  if (!ctx.design.nets && !ctx.design.netClasses) ev.push('design.json 没有 nets 和 netClasses');
  if (bad.length) ev.push(`未声明或声明无效：${bad.join('；')}`);
  if (ok.length) ev.push(`已声明：${ok.join('；')}`);
  if (bad.length) return { ...fail(ev, '用 node bin/wish.js trace-width --design design.json --out <new.json> 生成 netClasses 和 nets，核对后替换'), problems };
  return pass(ev);
}

/** WL-PWR-003 电源主干按电流方向首尾相接 */
function pwr003(ctx) {
  const paths = ctx.layout.powerPaths;
  if (!paths.length) {
    return unknown(['没有声明 meta.layout.powerPaths，无法自动确定哪条是主干（起点焊盘、终点焊盘）'], '在 meta.layout.powerPaths 中写明每条主干的 net、from、to、current_mA');
  }
  const g = needGeometry(ctx);
  if (g) return g;
  const RATIO = 1.3;
  const items = [];
  for (const p of paths) {
    const from = findPad(ctx, p.from);
    const tos = (Array.isArray(p.to) ? p.to : [p.to]).map((t) => findPad(ctx, t)).filter(Boolean);
    const label = `${p.net} ${p.from} → ${(Array.isArray(p.to) ? p.to : [p.to]).join('/')}`;
    if (!from || !tos.length) { items.push([UNKNOWN, `${label}：起点或终点焊盘在 geometry 中找不到`]); continue; }
    const r = netGraph(ctx, p.net).shortest(from, tos);
    if (!r) {
      const pour = ctx.pourOf(p.net).length ? '（该网络声明了铺铜，可能由铺铜承载）' : '';
      items.push([UNKNOWN, `${label}：pcb.tracks 中两端没有连通${pour}`]);
      continue;
    }
    const man = G.manhattan(from.at, r.target.at);
    const ratio = man > 1e-6 ? r.length / man : 1;
    const msg = `${label}：走线 ${f1(r.length)} mil，曼哈顿距离 ${f1(man)} mil，比值 ${ratio.toFixed(2)}`;
    items.push(ratio <= RATIO + 1e-9 ? [PASS, `${msg} ≤ ${RATIO}`] : [FAIL, `${msg} > ${RATIO}`]);
  }
  const status = combine(items.map((i) => i[0]));
  return { status, evidence: items.map((i) => i[1]).concat('未检查：开关电源输入回路（见 WL-PWR-007，人工检查）'), fix: status === PASS ? null : '让主干器件顺着电流方向依次相邻摆放，缩短主干走线' };
}

/** WL-PWR-004 锂电保护回路紧凑布置 */
function pwr004(ctx) {
  const circuits = protectionCircuit(ctx);
  if (!circuits.length) return na(['没有识别出锂电保护 IC 加双 MOSFET 的保护电路']);
  const g = needGeometry(ctx);
  if (g) return g;
  const items = [];
  for (const pc of circuits) {
    const { ic, fet, conn, bNeg } = pc;
    const tag = `${ic.id}（${ic.ic}）+ ${fet.id}（${fet.ic}），电池接口 ${conn.id}，B− 网络 ${bNeg}`;
    items.push([PASS, tag]);
    if (!ctx.placementOnly) {
      const cPad = conn.pads.find((p) => p.net === bNeg);
      const fPads = fet.pads.filter((p) => p.net === bNeg);
      if (!cPad || !fPads.length) items.push([UNKNOWN, `找不到 ${conn.id} 或 ${fet.id} 上的 ${bNeg} 焊盘`]);
      else {
        const r = netGraph(ctx, bNeg).shortest(cPad, fPads);
        if (!r) items.push([UNKNOWN, `${conn.id}.${cPad.num} 到 ${fet.id} 的 ${bNeg} 焊盘在 pcb.tracks 中没有连通`]);
        else {
          const msg = `${conn.id}.${cPad.num} → ${fet.id}.${r.target.num} 的 ${bNeg} 走线 ${f1(r.length)} mil`;
          items.push(r.length <= 300 ? [PASS, `${msg} ≤ 300 mil`] : [FAIL, `${msg} > 300 mil`]);
        }
      }
    }
    const gap = G.rectGap(ic.bbox, fet.bbox);
    items.push(gap <= 250 ? [PASS, `${ic.id} 与 ${fet.id} 外框间距 ${f1(gap)} mil ≤ 250 mil`] : [FAIL, `${ic.id} 与 ${fet.id} 外框间距 ${f1(gap)} mil > 250 mil`]);
    const icNets = new Set(ctx.pinNets(ic));
    const caps = ctx.partList.filter((p) => p.kind === 'capacitor' && p.pads.length === 2);
    const filt = [];
    for (const c of caps) {
      for (const [a, b] of [[c.pads[0], c.pads[1]], [c.pads[1], c.pads[0]]]) {
        if (!a.net || a.net === bNeg || !icNets.has(a.net) || ctx.isGround(a.net)) continue;
        if (!(b.net === bNeg || ctx.isGround(b.net))) continue;
        const ip = ic.pads.filter((p) => p.net === a.net).map((p) => ({ p, d: G.dist(p.at, a.at) })).sort((x, y) => x.d - y.d)[0];
        if (ip) filt.push({ c, a, ...ip });
      }
    }
    if (!filt.length) items.push([UNKNOWN, `没有找到 ${ic.id} 的 VCC 滤波电容（一端接 ${ic.id} 的引脚网络、另一端接 ${bNeg} 或地）`]);
    else {
      const b = filt.sort((x, y) => x.d - y.d)[0];
      const msg = `滤波电容 ${b.c.id}（${b.a.net}）到 ${ic.id}.${b.p.num} 中心距 ${f1(b.d)} mil`;
      items.push(b.d <= 150 ? [PASS, `${msg} ≤ 150 mil`] : [FAIL, `${msg} > 150 mil`]);
    }
  }
  const status = combine(items.map((i) => i[0]));
  return { status, evidence: itemEvidence(ctx, items).concat('B− 走线长度 300 mil、IC 到 MOSFET 250 mil 为 WishBoard 默认值'), fix: status === PASS ? null : '把电池接口负极、双 MOSFET 和保护 IC 排成一线并紧挨着，VCC 滤波电容贴近保护 IC' };
}

const PROT_DEVICE = /TVS|ESD|SMAJ|SMBJ|SMCJ|SMF\d|PESD|USBLC|SRV05|LESD|ULC\d|ESD\d|PRTR|TPD\d|FUSE|保险丝|PTC|SMD\d{4}P|自恢复/i;

/** WL-PWR-005 接口保护器件紧贴连接器 */
function pwr005(ctx) {
  let devices; let how;
  if (ctx.layout.classes.hasKey('protection')) {
    devices = ctx.layout.classes.protection.map((id) => ctx.parts.get(id)).filter(Boolean);
    how = 'meta.layout.classes.protection';
  } else {
    devices = ctx.partList.filter((p) => p.kind === 'fuse' || ((p.kind === 'diode' || p.kind === 'ic' || p.kind === 'other') && PROT_DEVICE.test(p.ic)));
    how = '按位号（F、FU、PTC）和型号（TVS、ESD、SMAJ、PESD、USBLC 等）推断';
  }
  if (!devices.length) return na([`${how}：没有 TVS、ESD、保险丝或防反接器件`]);
  const g = needGeometry(ctx);
  if (g) return g;
  const items = [];
  const protIds = new Set(devices.map((d) => d.id));
  for (const dev of devices) {
    for (const dp of dev.pads) {
      if (!dp.net || ctx.isGround(dp.net)) continue;
      const cps = ctx.pads.filter((p) => p.net === dp.net && p.part.kind === 'connector');
      if (!cps.length) continue;
      const best = cps.map((c) => ({ c, d: G.dist(c.at, dp.at) })).sort((x, y) => x.d - y.d)[0];
      const msg = `${dev.id}.${dp.num}（${dp.net}）到 ${best.c.ref}.${best.c.num} 中心距 ${f1(best.d)} mil`;
      if (best.d > 200) { items.push([FAIL, `${msg} > 200 mil`]); continue; }
      if (ctx.placementOnly) { items.push([PASS, `${msg} ≤ 200 mil`]); continue; }
      const graph = netGraph(ctx, dp.net);
      const toDev = graph.shortest(best.c, [dp]);
      const others = ctx.pads.filter((p) => p.net === dp.net && !protIds.has(p.ref) && p.part.kind !== 'connector');
      const toOther = others.length ? graph.shortest(best.c, others) : null;
      if (toDev && toOther && toOther.length < toDev.length) items.push([FAIL, `${msg}；但沿走线 ${toOther.target.ref} 比它更靠近连接器（${f1(toOther.length)} < ${f1(toDev.length)} mil）`]);
      else items.push([PASS, `${msg} ≤ 200 mil${toDev ? '；沿走线位于连接器和其他器件之间' : '（走线未连通，没有检查顺序）'}`]);
    }
  }
  if (!items.length) return na([`${how}：保护器件 ${devices.map((d) => d.id).join('、')} 没有与连接器共用的网络`]);
  const status = combine(items.map((i) => i[0]));
  return { status, evidence: ctx.placementOnly ? itemEvidence(ctx, items) : [how, ...items.map((i) => i[1])], fix: status === PASS ? null : '按“连接器 → 保护器件 → 其他电路”的顺序摆放，保护器件距连接器对应引脚 ≤ 200 mil' };
}

export const rules = { 'WL-PWR-001': pwr001, 'WL-PWR-002': pwr002, 'WL-PWR-003': pwr003, 'WL-PWR-004': pwr004, 'WL-PWR-005': pwr005 };
