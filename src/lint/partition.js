// 功能分区类规则：WL-PART-001～004。
import * as G from '../geom/index.js';
import { pass, fail, na, unknown, needGeometry, combine, listText, f1, pt, PASS, FAIL } from './common.js';

function blockRects(ctx) {
  return ctx.blocks.map((b) => {
    const members = b.parts.map((id) => ctx.parts.get(id)).filter((p) => p && p.bbox);
    return { ...b, members, rect: G.unionRect(members.map((p) => p.bbox)) };
  }).filter((b) => b.rect);
}

/** WL-PART-001 功能块各占一片区域，互不重叠 */
function part001(ctx) {
  if (!ctx.blocks.length) return na(['design.json 没有 blocks[]']);
  const g = needGeometry(ctx);
  if (g) return g;
  const blocks = blockRects(ctx);
  if (blocks.length < 2) return na(['只有一个功能块']);
  const GAP = 50;
  const pairs = [];
  for (let i = 0; i < blocks.length; i += 1) {
    for (let j = i + 1; j < blocks.length; j += 1) {
      const a = blocks[i]; const b = blocks[j];
      const ov = G.intersectRect(a.rect, b.rect);
      if (ov) pairs.push({ a, b, text: `${a.title} 与 ${b.title} 重叠 ${f1(G.rectWidth(ov))} × ${f1(G.rectHeight(ov))} mil`, gap: -1 });
      else {
        const gap = G.rectGap(a.rect, b.rect);
        if (gap < GAP) pairs.push({ a, b, text: `${a.title} 与 ${b.title} 间隔 ${f1(gap)} mil`, gap });
      }
    }
  }
  const intruders = [];
  for (const b of blocks) {
    for (const o of blocks) {
      if (o === b) continue;
      for (const p of o.members) {
        if (G.pointInRect(G.rectCenter(p.bbox), b.rect)) intruders.push(`${p.id}（属于 ${o.title}）落在 ${b.title} 的矩形内`);
      }
    }
  }
  const ev = [`各块成员外框的外接矩形：${blocks.map((b) => `${b.title} X ${f1(b.rect.x1)}–${f1(b.rect.x2)}、Y ${f1(b.rect.y1)}–${f1(b.rect.y2)}`).join('；')}`];
  if (!pairs.length && !intruders.length) return pass(ev.concat(`所有块两两间隔 ≥ ${GAP} mil，没有器件落进别的块`));
  pairs.sort((x, y) => x.gap - y.gap);
  if (pairs.length) ev.push(`重叠或间隔 < ${GAP} mil 的块 ${pairs.length} 对：${listText(pairs.map((p) => p.text), 8)}`);
  if (intruders.length) ev.push(`闯入者：${listText(intruders, 10)}`);
  return fail(ev, '去耦电容归入它所服务的芯片所在的块；把闯入别的块的器件移回本块区域；块与块之间留 ≥ 50 mil');
}

/** WL-PART-002 按功率流和信号流排布，不折返 */
function part002(ctx) {
  if (ctx.blocks.length < 2) return na(['功能块少于两个']);
  const g = needGeometry(ctx);
  if (g) return g;
  const all = blockRects(ctx);
  let order;
  let how;
  if (ctx.layout.flow && ctx.layout.flow.length) {
    const byTitle = new Map(all.map((b) => [b.title, b]));
    const missing = ctx.layout.flow.filter((t) => !byTitle.has(t));
    if (missing.length) return unknown([`meta.layout.flow 中的块名在 blocks[] 中找不到：${missing.join('、')}`], '让 meta.layout.flow 使用 blocks[].title 的原文');
    order = ctx.layout.flow.map((t) => byTitle.get(t));
    how = 'meta.layout.flow';
  } else {
    order = all;
    how = 'blocks[] 的顺序';
  }
  if (order.length < 2) return na(['有坐标的功能块少于两个']);
  const centers = order.map((b) => G.rectCenter(b.rect));
  const ev = [`按${how}连接各块中心：${order.map((b, i) => `${b.title} ${pt(centers[i])}`).join(' → ')}`];
  const crosses = [];
  for (let i = 0; i + 1 < centers.length; i += 1) {
    for (let j = i + 2; j + 1 < centers.length; j += 1) {
      if (G.segmentsCrossProper(centers[i], centers[i + 1], centers[j], centers[j + 1])) {
        crosses.push(`${order[i].title}→${order[i + 1].title} 与 ${order[j].title}→${order[j + 1].title} 交叉`);
      }
    }
  }
  const sandwiched = [];
  for (let i = 0; i + 1 < order.length; i += 1) {
    for (const o of all) {
      if (o === order[i] || o === order[i + 1]) continue;
      if (G.segRectDist(centers[i], centers[i + 1], o.rect) === 0) sandwiched.push(`${order[i].title} → ${order[i + 1].title} 的连线穿过 ${o.title}`);
    }
  }
  if (!crosses.length && !sandwiched.length) return pass(ev.concat('折线不自交；流向上相邻的两块之间没有夹着第三块（以中心连线是否穿过第三块的矩形近似判断）'));
  if (crosses.length) ev.push(`折线自交：${crosses.join('；')}`);
  if (sandwiched.length) ev.push(`夹着第三块：${sandwiched.join('；')}`);
  return fail(ev, '按“输入 → 保护 → 充电或稳压 → 电池和开关 → 负载”的顺序重新排列功能块，或在 meta.layout.flow 中写明实际流向');
}

const ANCHOR = new Set(['ic', 'transistor']);
const NOT_SUPPORT = new Set(['ic', 'transistor', 'connector', 'switch', 'mountingHole', 'testPoint']);

/** WL-PART-003 支撑器件紧靠所服务的芯片或接口 */
function part003(ctx) {
  const g = needGeometry(ctx);
  if (g) return g;
  const LIMIT = 250;
  const CC_LIMIT = 150;
  const items = [];
  const blocks = blockRects(ctx);
  for (const b of blocks) {
    const anchors = b.members.filter((p) => ANCHOR.has(p.kind));
    const support = b.members.filter((p) => !NOT_SUPPORT.has(p.kind));
    if (!anchors.length || !support.length) continue;
    let worst = null;
    const far = [];
    for (const s of support) {
      const best = anchors.map((a) => ({ a, d: G.rectGap(s.bbox, a.bbox) })).sort((x, y) => x.d - y.d)[0];
      if (!worst || best.d > worst.d) worst = { s, ...best };
      if (best.d > LIMIT) far.push(`${s.id} 距 ${best.a.id} ${f1(best.d)} mil`);
    }
    if (far.length) items.push([FAIL, `${b.title}：${far.join('；')}，超过 ${LIMIT} mil`]);
    else items.push([PASS, `${b.title}：最远的 ${worst.s.id} 距 ${worst.a.id} ${f1(worst.d)} mil ≤ ${LIMIT} mil`]);
  }
  // Type-C 的 CC 下拉电阻
  const ccNets = new Set(ctx.pads.filter((p) => p.net && /(^|_)CC\d?$/i.test(p.net)).map((p) => p.net));
  for (const net of [...ccNets].sort()) {
    const conns = ctx.pads.filter((p) => p.net === net && p.part.kind === 'connector');
    const res = ctx.pads.filter((p) => p.net === net && p.part.kind === 'resistor');
    for (const r of res) {
      if (!conns.length) continue;
      const best = conns.map((c) => ({ c, d: G.dist(r.at, c.at) })).sort((x, y) => x.d - y.d)[0];
      const msg = `CC 下拉 ${r.ref}.${r.num} 到 ${best.c.ref}.${best.c.num}（${net}）中心距 ${f1(best.d)} mil`;
      items.push(best.d <= CC_LIMIT ? [PASS, `${msg} ≤ ${CC_LIMIT} mil`] : [FAIL, `${msg} > ${CC_LIMIT} mil`]);
    }
  }
  if (!items.length) return na(['没有同时包含 IC 或晶体管与支撑器件的功能块，也没有 CC 下拉电阻']);
  const status = combine(items.map((i) => i[0]));
  return { status, evidence: items.map((i) => i[1]), fix: status === PASS ? null : `把支撑器件移到所服务的 IC 外框外扩 ${LIMIT} mil 内；CC 下拉电阻距连接器 CC 脚 ≤ ${CC_LIMIT} mil` };
}

const NOISY_NET = /^(SW|LX|PH|SWN|SW_?NODE)\d*$|_(SW|LX)\d*$/i;
const SENSITIVE_NET = /(^|_)(ADC|AIN|VREF|REF|SENSE|SNS|NTC|TEMP|MIC|AUDIO)\d*(_|$)/i;

/** WL-PART-004 噪声源与敏感电路分开 */
function part004(ctx) {
  const L = ctx.layout.classes;
  let noisy; let sensitive; let how;
  if (L.hasKey('noisy') || L.hasKey('sensitive')) {
    noisy = L.noisy.map((id) => ctx.parts.get(id)).filter(Boolean);
    sensitive = L.sensitive.map((id) => ctx.parts.get(id)).filter(Boolean);
    how = 'meta.layout.classes';
  } else {
    noisy = ctx.partList.filter((p) => p.kind === 'crystal' || ctx.pinNets(p).some((n) => NOISY_NET.test(n)));
    sensitive = ctx.partList.filter((p) => ctx.pinNets(p).some((n) => SENSITIVE_NET.test(n)));
    how = '按网络名和位号推断（SW、LX 开关节点和晶振为噪声源；ADC、AIN、VREF、SENSE 等为敏感电路）';
  }
  if (!noisy.length || !sensitive.length) return na([`${how}：${noisy.length ? `噪声源 ${noisy.map((p) => p.id).join('、')}` : '没有噪声源'}，${sensitive.length ? `敏感器件 ${sensitive.map((p) => p.id).join('、')}` : '没有敏感器件'}`]);
  const g = needGeometry(ctx);
  if (g) return g;
  const LIMIT = 250;
  const bad = [];
  let min = null;
  for (const a of noisy) {
    for (const b of sensitive) {
      if (a === b || !a.bbox || !b.bbox) continue;
      const d = G.rectGap(a.bbox, b.bbox);
      if (!min || d < min.d) min = { a, b, d };
      if (d < LIMIT) bad.push(`${a.id} 与 ${b.id} ${f1(d)} mil`);
    }
  }
  const ev = [`${how}`, '模拟与数字器件 100 mil 的间隔无法从数据区分，没有检查'];
  if (bad.length) return fail(ev.concat(`噪声源与敏感器件间距 < ${LIMIT} mil：${listText(bad)}`), '把噪声源和敏感电路分开摆放；只有一个 GND 时不要割地');
  if (!min) return na(ev);
  return pass(ev.concat(`最近的是 ${min.a.id} 与 ${min.b.id} ${f1(min.d)} mil ≥ ${LIMIT} mil`));
}

export const rules = { 'WL-PART-001': part001, 'WL-PART-002': part002, 'WL-PART-003': part003, 'WL-PART-004': part004 };
