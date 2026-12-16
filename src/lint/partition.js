// 功能分区类规则：WL-PART-001～007。
import * as G from '../geom/index.js';
import { functionalBlocks, pass, fail, na, unknown, needGeometry, combine, itemEvidence, listText, f1, pt, PASS, FAIL } from './common.js';

/** 两脚无源件与小器件（R、C、L、磁珠、二极管、LED、保险丝等），供 WL-PART-005～007 与 wish tidy 共用。 */
export const PASSIVE_TWO_PIN_KINDS = new Set(['resistor', 'capacitor', 'inductor', 'ferrite', 'diode', 'fuse']);

export function isTwoPinPassive(p) {
  return !!(p && p.bbox && p.place && PASSIVE_TWO_PIN_KINDS.has(p.kind) && p.pads.length === 2);
}

/**
 * 无源件的对齐中心：优先用焊盘包络中心（避免二极管/LED 丝印极性线导致 bbox 不对称偏移），
 * 四舍五入到 0.01 mil 消除库封装焊盘 ±0.004 mil 级别的导出误差。
 */
export function passiveCenter(p) {
  const raw = p.padEnv ? G.rectCenter(p.padEnv) : [p.place[0], p.place[1]];
  return [Math.round(raw[0] * 100) / 100, Math.round(raw[1] * 100) / 100];
}

export function blockRects(ctx, blocks = ctx.blocks) {
  return blocks.map((b) => {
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
  return fail(ctx.placementOnly ? ev.slice(1) : ev, '去耦电容归入它所服务的芯片所在的块；把闯入别的块的器件移回本块区域；块与块之间留 ≥ 50 mil');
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
  return fail(ctx.placementOnly ? ev.slice(1) : ev, '按“输入 → 保护 → 充电或稳压 → 电池和开关 → 负载”的顺序重新排列功能块，或在 meta.layout.flow 中写明实际流向');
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
  return { status, evidence: itemEvidence(ctx, items), fix: status === PASS ? null : `把支撑器件移到所服务的 IC 外框外扩 ${LIMIT} mil 内；CC 下拉电阻距连接器 CC 脚 ≤ ${CC_LIMIT} mil` };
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
  if (bad.length) return fail((ctx.placementOnly ? [] : ev).concat(`噪声源与敏感器件间距 < ${LIMIT} mil：${listText(bad)}`), '把噪声源和敏感电路分开摆放；只有一个 GND 时不要割地');
  if (!min) return na(ev);
  return pass(ev.concat(`最近的是 ${min.a.id} 与 ${min.b.id} ${f1(min.d)} mil ≥ ${LIMIT} mil`));
}

const optHow = (opt) => (opt.declared ? opt.key : 'WishBoard 默认值，待校准');

/** 每个功能块内的两脚无源件（默认来自 blocks[].parts，检查时也可传入确定分组）。 */
export function blockPassives(ctx, blocks = ctx.blocks) {
  return blockRects(ctx, blocks).map((b) => ({
    ...b,
    passives: b.members.filter(isTwoPinPassive),
    nonPassives: b.members.filter((p) => !isTwoPinPassive(p))
  }));
}

/**
 * 找出一个功能块内对齐的连续行（同 Y）和列（同 X）。
 * 同轴中心差 ≤ alignTol 归为同一条线；沿线按坐标排序，相邻外框间距 > breakGap 或中间隔着本块非无源件时拆成两段。
 */
export function alignedLines(block, { alignTol = 0.5, breakGap = 150 } = {}) {
  const list = block.passives.map((p) => ({ p, c: passiveCenter(p) }));
  const lines = [];
  for (const axis of ['row', 'col']) {
    const k = axis === 'row' ? 1 : 0; // 对齐坐标轴（row 看 Y，col 看 X）
    const along = axis === 'row' ? 0 : 1; // 排列方向轴（row 沿 X，col 沿 Y）
    const sorted = [...list].sort((a, b) => a.c[k] - b.c[k] || a.c[along] - b.c[along] || a.p.id.localeCompare(b.p.id));
    const groups = [];
    for (const item of sorted) {
      const last = groups[groups.length - 1];
      if (last && Math.abs(item.c[k] - last[0].c[k]) <= alignTol + 1e-6) last.push(item);
      else groups.push([item]);
    }
    for (const grp of groups) {
      if (grp.length < 2) continue;
      grp.sort((a, b) => a.c[along] - b.c[along] || a.p.id.localeCompare(b.p.id));
      const runs = [[grp[0]]];
      for (let i = 1; i < grp.length; i += 1) {
        const prev = grp[i - 1];
        const curr = grp[i];
        const gap = G.rectGap(prev.p.bbox, curr.p.bbox);
        const blocked = block.nonPassives.some((o) => G.segmentLengthInRect(prev.c, curr.c, o.bbox) > 1e-6);
        if (gap > breakGap + 1e-6 || blocked) runs.push([curr]);
        else runs[runs.length - 1].push(curr);
      }
      for (const run of runs) {
        if (run.length < 2) continue;
        const pitches = [];
        const gaps = [];
        for (let i = 1; i < run.length; i += 1) {
          pitches.push(run[i].c[along] - run[i - 1].c[along]);
          gaps.push(G.rectGap(run[i - 1].p.bbox, run[i].p.bbox));
        }
        const coord = run.reduce((s, x) => s + x.c[k], 0) / run.length;
        lines.push({ axis, coord, parts: run.map((x) => x.p), centers: run.map((x) => x.c), pitches, gaps });
      }
    }
  }
  return lines;
}

const tidyHint = ctx => ctx.assist ? '；可用 wish tidy 自动整理' : '';

/** WL-PART-005 同组无源件成排对齐，不允许“差一点对齐”（作者布线经验 E10） */
function part005(ctx) {
  const scope = functionalBlocks(ctx);
  if (!scope.length) return unknown(['未分块，也没有确定分组']);
  const g = needGeometry(ctx);
  if (g) return g;
  const pa = ctx.layout.passiveAlign;
  const pairMax = pa.pairMaxDist.v;
  const alignTol = pa.alignTol.v;
  const nearMax = pa.nearAlignMax.v;
  const blocks = blockPassives(ctx, scope).filter((b) => b.passives.length >= 2);
  if (!blocks.length) return na(['没有包含 ≥ 2 个两脚无源件的功能块']);
  const bad = [];
  let pairs = 0;
  for (const b of blocks) {
    const ms = b.passives;
    for (let i = 0; i < ms.length; i += 1) {
      for (let j = i + 1; j < ms.length; j += 1) {
        const a = ms[i];
        const c = ms[j];
        const gap = G.rectGap(a.bbox, c.bbox);
        if (gap > pairMax + 1e-6) continue;
        pairs += 1;
        const ca = passiveCenter(a);
        const cc = passiveCenter(c);
        const dx = Math.abs(ca[0] - cc[0]);
        const dy = Math.abs(ca[1] - cc[1]);
        const issues = [];
        if (dx > alignTol + 1e-6 && dx <= nearMax + 1e-6) issues.push(`X 偏差 ${f1(dx)} mil`);
        if (dy > alignTol + 1e-6 && dy <= nearMax + 1e-6) issues.push(`Y 偏差 ${f1(dy)} mil`);
        if (issues.length) {
          bad.push({
            dev: Math.min(dx > alignTol + 1e-6 ? dx : Infinity, dy > alignTol + 1e-6 ? dy : Infinity),
            text: `${b.title}：${a.id}–${c.id} ${issues.join('、')}（外框间距 ${f1(gap)} mil）`
          });
        }
      }
    }
  }
  const ev = [
    `检查 ${blocks.length} 个功能块内、外框间距 ≤ ${pairMax} mil（${optHow(pa.pairMaxDist)}）的两脚无源件共 ${pairs} 对；中心取焊盘包络中心，不允许偏差落在 (${alignTol}, ${nearMax}] mil（${optHow(pa.nearAlignMax)}）`
  ];
  if (bad.length) {
    bad.sort((a, b) => a.dev - b.dev || a.text.localeCompare(b.text));
    ev.push(`“差一点对齐”共 ${bad.length} 对：${listText(bad.map((x) => x.text), 12)}`);
    return fail(ctx.placementOnly ? ev.slice(1) : ev, `把差一点对齐的无源件中心对齐到同一条 X 或 Y 轴（偏差 ≤ ${alignTol} mil），或拉开明确间距${tidyHint(ctx)}`);
  }
  return pass(ev.concat(`没有中心偏差落在 (${alignTol}, ${nearMax}] mil 的无源件对`));
}

/** WL-PART-006 同一排等间距（作者布线经验 E10） */
function part006(ctx) {
  const scope = functionalBlocks(ctx);
  if (!scope.length) return unknown(['未分块，也没有确定分组']);
  const g = needGeometry(ctx);
  if (g) return g;
  const pa = ctx.layout.passiveAlign;
  const alignTol = pa.alignTol.v;
  const breakGap = pa.pairMaxDist.v;
  const pitchTol = pa.pitchTol.v;
  const minGap = pa.minBodyGap.v;
  const blocks = blockPassives(ctx, scope).filter((b) => b.passives.length >= 2);
  const rows3 = [];
  for (const b of blocks) {
    for (const line of alignedLines(b, { alignTol, breakGap })) {
      if (line.parts.length >= 3) rows3.push({ block: b, line });
    }
  }
  if (!rows3.length) return na(['没有包含 ≥ 3 个对齐两脚无源件的连续行或列']);
  const items = [];
  for (const { block, line } of rows3) {
    const spread = Math.max(...line.pitches) - Math.min(...line.pitches);
    const minFound = Math.min(...line.gaps);
    const label = `${block.title} ${line.axis === 'row' ? '行 Y=' : '列 X='}${f1(line.coord)} [${line.parts.map((p) => p.id).join('、')}]`;
    const detail = `中心间距 ${line.pitches.map(f1).join(' / ')} mil（差 ${f1(spread)} mil），本体间隙 ${line.gaps.map(f1).join(' / ')} mil`;
    const errs = [];
    if (spread > pitchTol + 1e-6) errs.push(`间距差 > ${pitchTol} mil`);
    if (minFound < minGap - 1e-6) errs.push(`最小本体间隙 ${f1(minFound)} mil < ${minGap} mil`);
    items.push(errs.length ? [FAIL, `${label}：${detail}（${errs.join('；')}）`] : [PASS, `${label}：${detail}，通过`]);
  }
  const ev = [
    `检查 ≥ 3 个无源件的连续对齐行/列共 ${rows3.length} 排；要求相邻中心间距差 ≤ ${pitchTol} mil（${optHow(pa.pitchTol)}），相邻本体外框间隙 ≥ ${minGap} mil（${optHow(pa.minBodyGap)}）`,
    ...items.map((x) => x[1])
  ];
  const status = combine(items.map((x) => x[0]));
  return {
    status,
    evidence: ctx.placementOnly ? itemEvidence(ctx, items) : ev,
    fix: status === PASS ? null : `调整同一排无源件的坐标使相邻中心间距差 ≤ ${pitchTol} mil，且本体外框间隙 ≥ ${minGap} mil（便于手工焊接）${tidyHint(ctx)}`
  };
}

/** WL-PART-007 组内紧凑，没有掉队的器件（作者布线经验 E10） */
function part007(ctx) {
  const scope = functionalBlocks(ctx);
  if (!scope.length) return unknown(['未分块，也没有确定分组']);
  const g = needGeometry(ctx);
  if (g) return g;
  const pa = ctx.layout.passiveAlign;
  const minFill = pa.minFillRatio.v;
  const stragglerMax = pa.stragglerDist.v;
  const blocks = blockPassives(ctx, scope).filter((b) => b.passives.length >= 2);
  if (!blocks.length) return na(['没有包含 ≥ 2 个两脚无源件的功能块']);
  const items = [];
  for (const b of blocks) {
    const ms = b.passives;
    const sumArea = ms.reduce((s, p) => s + G.rectArea(p.bbox), 0);
    const env = G.unionRect(ms.map((p) => p.bbox));
    const envArea = G.rectArea(env);
    const fill = envArea > 0 ? sumArea / envArea : 1;
    const stragglers = [];
    let maxNearest = 0;
    for (const p of ms) {
      let best = null;
      for (const q of ms) {
        if (q === p) continue;
        const d = G.rectGap(p.bbox, q.bbox);
        if (!best || d < best.d) best = { q, d };
      }
      if (best.d > maxNearest) maxNearest = best.d;
      if (best.d > stragglerMax + 1e-6) stragglers.push(`${p.id}（距本块最近无源件 ${best.q.id} ${f1(best.d)} mil）`);
    }
    const pct = `${(fill * 100).toFixed(1)}%`;
    const errs = [];
    if (fill < minFill - 1e-9) errs.push(`填充率 ${pct} < ${(minFill * 100).toFixed(1)}%`);
    if (stragglers.length) errs.push(`掉队器件（距其余无源件均 > ${stragglerMax} mil）：${stragglers.join('、')}`);
    const base = `${b.title}（${ms.length} 颗无源件）：填充率 ${pct}（外框面积和 ${Math.round(sumArea)} / 外接矩形 ${Math.round(envArea)} mil²），最大邻近间隙 ${f1(maxNearest)} mil`;
    items.push(errs.length ? [FAIL, `${base}；${errs.join('；')}`] : [PASS, base]);
  }
  const ev = [
    `检查 ${blocks.length} 个功能块内两脚无源件的紧凑度：填充率 ≥ ${(minFill * 100).toFixed(1)}%（${optHow(pa.minFillRatio)}），且无距本块其余无源件均 > ${stragglerMax} mil（${optHow(pa.stragglerDist)}）的掉队器件`,
    ...items.map((x) => x[1])
  ];
  const status = combine(items.map((x) => x[0]));
  return {
    status,
    evidence: ctx.placementOnly ? itemEvidence(ctx, items) : ev,
    fix: status === PASS ? null : `收紧松散功能块内无源件的外接矩形（填充率 ≥ ${(minFill * 100).toFixed(1)}%），把掉队的无源件靠拢到本块其余无源件 ${stragglerMax} mil 内${tidyHint(ctx)}`
  };
}

export const rules = {
  'WL-PART-001': part001,
  'WL-PART-002': part002,
  'WL-PART-003': part003,
  'WL-PART-004': part004,
  'WL-PART-005': part005,
  'WL-PART-006': part006,
  'WL-PART-007': part007
};
