// 可制造性类规则：WL-DFM-001～005。
import { edges } from '../placement/edges.js';
import * as G from '../geom/index.js';
import { functionalBlocks, pass, fail, na, unknown, needGeometry, listText, f1, placedParts, oppositeSides, mountingHoles, result, MANUAL } from './common.js';

const PASSIVE = new Set(['resistor', 'capacitor', 'inductor', 'ferrite']);
const SMALL_KINDS = new Set(['resistor', 'capacitor', 'inductor', 'ferrite', 'diode']);
const BIG_KINDS = new Set(['connector', 'switch', 'ic']);

/** 小件：两焊盘的电阻、电容、电感、磁珠、二极管，外框长边 ≤ 170 mil（0805 及以下，近似 0603 档）。 */
const isSmall = (p) => SMALL_KINDS.has(p.kind) && p.pads.length === 2 && Math.max(G.rectWidth(p.bbox), G.rectHeight(p.bbox)) <= 170;

export function partClearance(a, b) {
  if (oppositeSides(a, b)) return 0;
  return (isSmall(a) && BIG_KINDS.has(b.kind)) || (isSmall(b) && BIG_KINDS.has(a.kind)) ? 20 : 12;
}

// 先镜像封装，再按摆放坐标旋转、平移；不可用本体框代替占位框。
export function clearanceBox(place, localBBox) {
  return localBBox ? G.placeRect(place, localBBox) : null;
}

// 预筛候选时同一旋转、同一面的限值可以复用。对角间距按两框的欧氏距离算。
export function spacingViolation(a, b, limit = partClearance(a, b)) {
  if (!limit) return false;
  const x = a.bbox, y = b.bbox;
  if (x.x1-y.x2 >= limit || y.x1-x.x2 >= limit || x.y1-y.y2 >= limit || y.y1-x.y2 >= limit) return false;
  return G.rectGap(x, y) < limit;
}

export function spacingPairs(list) {
  const pairs = [];
  for (let i = 0; i < list.length; i++) for (let j = i+1; j < list.length; j++) {
    const a = list[i], b = list[j];
    if (spacingViolation(a, b)) pairs.push([a, b]);
  }
  return pairs;
}

/** WL-DFM-001 器件间距满足贴片和返修 */
function dfm001(ctx) {
  const g = needGeometry(ctx);
  if (g) return g;
  const list = placedParts(ctx).sort((a, b) => a.id.localeCompare(b.id));
  if (list.length < 2) return na(['板上器件少于两个']);
  const general = [];
  const smallBig = [];
  for (const [a, b] of spacingPairs(list)) {
    const gap = G.rectGap(a.bbox, b.bbox);
    const tag = G.intersectRect(a.bbox, b.bbox) ? '外框重叠（官方 D013）' : `${f1(gap)} mil`;
    (gap < 12 ? general : smallBig).push({ gap, t: `${a.id}–${b.id} ${tag}` });
  }
  const ev = [`检查 ${list.length} 个器件、${list.reduce((n, a, i) => n + list.slice(i + 1).filter((b) => !oppositeSides(a, b)).length, 0)} 对同面外框间隙（外框是 --geometry 的 bbox，可能包含丝印框，比真实本体略大；一面在顶、一面在底的不比较）`];
  if (!general.length && !smallBig.length) return pass(ev.concat('所有外框间隙 ≥ 12 mil，小件到连接器、开关、IC ≥ 20 mil'));
  general.sort((x, y) => x.gap - y.gap);
  smallBig.sort((x, y) => x.gap - y.gap);
  if (general.length) ev.push(`间隙 < 12 mil 的 ${general.length} 对：${listText(general.map((x) => x.t), 10)}`);
  if (smallBig.length) ev.push(`小件到连接器、开关、IC 在 12–20 mil 之间的 ${smallBig.length} 对：${listText(smallBig.map((x) => x.t), 10)}`);
  ev.push('未检查：0402 以下密集阵列可以降到 8 mil 的例外');
  return fail(ctx.placementOnly ? ev.slice(1, -1) : ev, '拉开这些器件，外框间隙 ≥ 12 mil；0603 及以下小件离连接器、开关、大 IC ≥ 20 mil');
}

const orient = (angle) => (Math.round(G.normAngle(angle)) % 180 === 0 ? '横' : '竖');

// 用实物中心归排，不依赖代摆明细。没有唯一主件或几何信息时仍查整个块。
function rowKey(ctx,block) {
  const hosts = block.parts.map(id => ctx.parts.get(id)).filter(p => ['ic','connector'].includes(p?.kind));
  // 多个芯片/接口混在同一块时，没有各成员对应哪颗主件的信息，保留整块比较。
  if (hosts.length!==1 || (block.main && hosts[0].id!==block.main)) return () => '';
  const root = hosts[0];
  if (!root?.bbox) return () => '';
  const body = root.fp.bodyBBox ? G.placeRect(root.place,root.fp.bodyBBox) : root.bbox;
  const edge = at => edges(ctx,{body,bbox:root.bbox},at)[0];
  if (new Set(root.pads.map(q => edge(q.at).name)).size<2) return () => '';
  const rows = [], tol = ctx.layout.passiveAlign.alignTol.v;
  return p => {
    if (!p.bbox) return '';
    const center = G.rectCenter(p.padEnv || p.bbox), e = edge(center);
    const face = ctx.design.meta?.wishboard?.bottomParts?.[p.id] ? '背' : '正';
    const key = `${face}${e.name}`, n = center[e.i];
    const found = rows.find(r => r.key===key && Math.abs(r.n-n)<=tol);
    if (!found) rows.push({key,n});
    return ` ${key} ${e.i?'Y':'X'}=${f1(found?.n ?? n)}`;
  };
}

/** WL-DFM-002 同类无源件朝向统一 */
function dfm002(ctx) {
  const passives = ctx.partList.filter((p) => PASSIVE.has(p.kind) && p.place);
  if (!passives.length) return na(['没有有坐标的两端无源件']);
  const blocks = functionalBlocks(ctx);
  const groups = new Map();
  for (const block of blocks) {
    const row = rowKey(ctx,block);
    for (const p of passives) {
      if (!block.parts.includes(p.id)) continue;
      const k = `${block.title}${row(p)} ${p.kind}`;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(p);
    }
  }
  const ang = new Map();
  for (const p of passives) { const a = Math.round(G.normAngle(p.place[2])); ang.set(a, (ang.get(a) || 0) + 1); }
  const h = passives.filter((p) => orient(p.place[2]) === '横').length;
  const ev = [`${passives.length} 颗电阻、电容、电感：${[...ang.entries()].sort((a, b) => a[0] - b[0]).map(([a, n]) => `${a}° ${n} 颗`).join('、')}；横放 ${h} 颗、竖放 ${passives.length - h} 颗`];
  const mixed = [];
  const shares = [];
  for (const [k, list] of groups) {
    const hh = list.filter((p) => orient(p.place[2]) === '横');
    const vv = list.filter((p) => orient(p.place[2]) === '竖');
    const main = hh.length >= vv.length ? hh : vv;
    const minor = main === hh ? vv : hh;
    const share = main.length / list.length;
    shares.push(`${k} ${Math.round(share * 100)}%`);
    if (minor.length) mixed.push(`${k}：主方向${main === hh ? '横' : '竖'} ${main.length}/${list.length}，例外 ${minor.map((p) => p.id).join('、')}`);
  }
  ev.push(groups.size ? `各块主方向占比：${shares.join('、')}` : '无法判断（未分块）');
  if (mixed.length) ev.push(`块内横竖混放：${mixed.join('；')}`);
  ev.push('为贴近引脚而转向的去耦电容可以例外（WL-PWR-001 优先），lint 不自动豁免，需要人工确认');
  if (mixed.length) return fail(ctx.placementOnly ? ev.slice(2, -1) : ev, '同类件在同边同排内统一方向，非多边主件按整块统一；改角度后焊盘位置会互换，走线端点要同步修改');
  return groups.size ? pass(ev) : unknown(ev);
}

/** WL-DFM-003 极性器件和 IC 的 1 脚方向一致 */
function dfm003(ctx) {
  const g = needGeometry(ctx);
  if (g) return g;
  const blocks = functionalBlocks(ctx);
  if (!blocks.length) return unknown(['无法判断（未分块）']);
  const classes = [
    ['二极管和 LED 的阴极', (p) => p.kind === 'diode' && p.polarity, (p) => Object.keys(p.polarity).find((k) => /^(-|K|cathode|neg)/i.test(String(p.polarity[k])))],
    ['有极性电容的正极', (p) => p.kind === 'capacitor' && p.polarity, (p) => Object.keys(p.polarity).find((k) => /^(\+|A|anode|pos)/i.test(String(p.polarity[k])))],
    ['IC 的 1 脚', p => p.kind === 'ic', () => '1'],
    ['晶体管的 1 脚', p => p.kind === 'transistor', () => '1']
  ];
  const ev = [];
  const conflicts = [];
  let any = false;
  for (const block of blocks) for (const [label, sel, pinOf] of classes) {
    const name = `${block.title} ${label}`;
    const dirs = new Map();
    const skipped = [];
    for (const p of ctx.partList.filter((x) => block.parts.includes(x.id) && x.place && x.pads.length && sel(x))) {
      const num = pinOf(p);
      const pad = p.pads.find((x) => x.num === String(num));
      if (!pad) { skipped.push(p.id); continue; }
      const c = G.rectCenter(p.padEnv);
      const v = [pad.x - c[0], pad.y - c[1]];
      if (Math.hypot(v[0], v[1]) < 1) { skipped.push(p.id); continue; }
      const d = G.axisDir(v);
      if (!dirs.has(d)) dirs.set(d, []);
      dirs.get(d).push(p.id);
    }
    if (!dirs.size) continue;
    any = true;
    const txt = [...dirs.entries()].map(([d, ids]) => `${ids.join('、')} 朝 ${d}`).join('；');
    if (dirs.size > 1) {
      const conflict = `${name}有 ${dirs.size} 种朝向：${txt}`;
      conflicts.push(conflict);
      ev.push(conflict);
    } else ev.push(`${name}朝向一致：${txt}`);
    if (skipped.length) ev.push(`${name}：${skipped.join('、')} 找不到对应焊盘或焊盘在中心，未计入`);
  }
  if (!any) return na(['分块内没有带 polarity 的二极管、有极性电容，也没有 IC 和晶体管']);
  ev.push('方向取焊盘相对焊盘包络中心的主方向（+X、−X、+Y、−Y）');
  if (conflicts.length) return fail(ctx.placementOnly ? conflicts : ev, '至少在功能块内统一同类件的阴极、正极或 1 脚方向，优先调整位置自由度大的器件');
  return pass(ev);
}

/** WL-DFM-004 坐标落在网格上，或与相连焊盘对齐 */
function dfm004(ctx) {
  const fixed = new Set(mountingHoles(ctx).filter(p => p.place));
  const list = ctx.partList.filter(p => p.place && !fixed.has(p));
  const skipped = fixed.size ? [`固定件不计：${[...fixed].map(p => p.id).join('、')}`] : [];
  if (!list.length) return na(fixed.size ? skipped : ['pcb.place 为空']);
  // wish import 把原点平移到了板框左下角（meta.wishboard.import.origin，工程坐标 = design 坐标 + origin）；网格按作者原来的坐标判断，否则板高不是 5 mil 整数倍时全部器件都“不在网格上”
  const meta = ctx.design && ctx.design.meta;
  const org = meta && meta.wishboard && meta.wishboard.import && Array.isArray(meta.wishboard.import.origin) && meta.wishboard.import.origin.length === 2 ? meta.wishboard.import.origin.map(Number) : null;
  const [ox, oy] = org && org.every(Number.isFinite) ? org : [0, 0];
  const gridTol = org ? 0.002 : 1e-6; // 导入坐标取了 3 位小数，平移量也是 3 位小数
  const onG = (v) => Math.abs(v / 5 - Math.round(v / 5)) < gridTol;
  const off = list.filter((p) => !onG(p.place[0] + ox) || !onG(p.place[1] + oy));
  const ev = [`${list.length} 个器件中 ${off.length} 个坐标不在 5 mil 网格上${org ? '（按导入前工程里的坐标判断）' : ''}${off.length ? `：${off.map((p) => p.id).join('、')}` : ''}`];
  ev.push(...skipped);
  if (!off.length) return pass(ev);
  if (!ctx.hasGeometry) return unknown(ev.concat('缺少 --geometry，无法检查焊盘对齐'));
  const bad = [];
  const ok = [];
  for (const p of off) {
    let hit = null;
    for (const a of p.pads) {
      if (!a.net) continue;
      const q = ctx.pads.find((b) => b.ref !== p.id && b.net === a.net && (Math.abs(a.x - b.x) <= 0.5 || Math.abs(a.y - b.y) <= 0.5));
      if (q) { hit = `${p.id}.${a.num} 与 ${q.ref}.${q.num} 在 ${Math.abs(a.x - q.x) <= 0.5 ? 'X' : 'Y'} 方向对齐`; break; }
    }
    if (hit) ok.push(hit); else bad.push(p.id);
  }
  if (bad.length) return fail((ctx.placementOnly ? skipped : ev).concat(`既不在网格上、也没有焊盘与同网络焊盘对齐：${bad.join('、')}`), '把这些器件的原点放到 5 mil 网格上，或让一个焊盘与相连焊盘对齐');
  return pass(ev.concat(`不在网格上的器件都有焊盘与同网络焊盘对齐：${listText(ok, 5)}`));
}

/** WL-DFM-005 电源轨留测试点 */
function dfm005(ctx) {
  const nets = Object.keys(ctx.powers).filter((n) => ctx.partsOnNet(n).length);
  if (!nets.length) return na(['powers 中没有电源网络']);
  const missing = [];
  const found = [];
  const probes = [];
  for (const net of nets) {
    const tp = ctx.partList.filter((p) => (p.kind === 'testPoint' || Object.keys(p.pins).length === 1) && Object.values(p.pins).map(String).includes(net));
    const reg = ctx.layout.testPoints.filter((t) => String(t.net) === net);
    if (tp.length || reg.length) found.push(`${net}：${[...tp.map((p) => p.id), ...reg.map((t) => `${t.pad || '登记'}（meta.layout.testPoints）`)].join('、')}`);
    else {
      const pads = ctx.pads.filter(p => p.net === net && p.tht && ['connector', 'header'].includes(p.part.kind));
      if (pads.length) probes.push(`${net}：${[...new Set(pads.map(p => `${p.ref}.${p.num}`))].join('、')}`);
      else missing.push(net);
    }
  }
  const ev = [];
  if (found.length) ev.push(`有测试点：${found.join('；')}`);
  if (probes.length) ev.push(`可探测的通孔焊盘：${probes.join('；')}`, '丝印是否标出网络名，需要人工确认');
  if (missing.length) {
    ev.unshift(`没有测试点或可探测的连接器、排针通孔焊盘：${missing.join('、')}`);
    return fail(ev, '每个电源轨和 GND 加一个测试焊盘（≥ 40 mil），或把可探测的通孔焊盘登记进 meta.layout.testPoints 并在旁边标丝印');
  }
  return probes.length ? result(MANUAL, ev) : pass(ev);
}

export const rules = { 'WL-DFM-001': dfm001, 'WL-DFM-002': dfm002, 'WL-DFM-003': dfm003, 'WL-DFM-004': dfm004, 'WL-DFM-005': dfm005 };
