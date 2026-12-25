// 布线质量逐级比较（任务 04d1 第 2.1 节 + 任务 04e 审核意见第 1 节）：wish route compare、route edit 与多方案/复查共用。
// 优先级：
//   1. 能不能用：DRC 错误、没布通的网络（无容差）；
//   2. 电气：晶振和电感下方的其他网络（无容差）、地平面质量：
//      - 底层（默认主地平面）：最大占比（±1 个百分点）、岛数（±1）、死铜数（±1）、死铜面积（±可铺面积 1%）；
//      - 顶层：只看接到地的铜占可铺面积的比例（±1 个百分点）；最大占比、岛数、死铜数、死铜面积照常输出，标“参考，不参与判定”；
//   3. 整齐（作者经验 E15）；4. 代价，整齐改善时另查增量预算。
import * as G from '../geom/index.js';
import { layerName } from '../geom/layers.js';

export const COMPARE_DEFAULTS = {
  planeMaxShareTol: 0.01,      // 底层最大占比 ±1 个百分点（WishBoard 默认值，待校准）
  planeLiveShareTol: 0.01,     // 顶层接地铜占比 ±1 个百分点（WishBoard 默认值，待校准；与死铜面积占比 ±1% 同口径，避免单条信号走线微小扰动触发误判）
  planeIslandsTol: 1,          // 底层岛数 ±1 个（WishBoard 默认值，待校准）
  planeDeadCountTol: 1,        // 死铜数 ±1 个（WishBoard 默认值，待校准）
  planeDeadAreaShareTol: 0.01, // 死铜面积 ±该层可铺面积的 1%（WishBoard 默认值，待校准）
  excessAbsTol: 100, excessRelTol: 0.05,
  viaBudgetAbs: 3, viaBudgetRel: 0.2, lengthBudgetRel: 0.2,
  lengthRelTol: 0.01,          // 线长 ±1%（WishBoard 默认值，待校准）
  bendsRelTol: 0.02,           // 弯数 ±2%（WishBoard 默认值，待校准）
  bendsAbsTol: 2,              // 弯数至少 ±2 个（WishBoard 默认值，待校准）
  tolNote: 'WishBoard 默认值，待校准'
};

export const VERDICT_CN = {
  better: '更好',
  worse: '更差',
  mixed: '需要判断',
  same: '持平'
};

const r3 = (v) => (v == null ? null : G.round(v, 3));
const r4 = (v) => (v == null ? null : G.round(v, 4));
const r5 = (v) => (v == null ? null : G.round(v, 5));

/**
 * 单项指标比较：比较 b 相对 a 是 better / worse / same。
 * @param {number|null} a
 * @param {number|null} b
 * @param {{ lowerIsBetter?: boolean, absTol?: number, relTol?: number }} o
 */
function cmpMetric(a, b, { lowerIsBetter = true, absTol = 0, relTol = 0 } = {}) {
  if (a == null && b == null) return { status: 'same', delta: 0 };
  if (a == null) return { status: 'same', delta: null };
  if (b == null) return { status: 'same', delta: null };
  const diff = b - a;
  const tol = Math.max(absTol, relTol > 0 ? Math.abs(a) * relTol : 0);
  if (Math.abs(diff) <= tol + 1e-12) return { status: 'same', delta: r4(diff) };
  const improved = lowerIsBetter ? diff < 0 : diff > 0;
  return { status: improved ? 'better' : 'worse', delta: r4(diff) };
}

function summarizeTier(tier, name, items) {
  let better = 0;
  let worse = 0;
  for (const it of items) {
    if (it.referenceOnly) continue;
    if (it.status === 'better') better += 1;
    else if (it.status === 'worse') worse += 1;
  }
  const verdict = better > 0 && worse === 0 ? 'better'
    : worse > 0 && better === 0 ? 'worse'
    : better > 0 && worse > 0 ? 'mixed'
    : 'same';
  return { tier, name, verdict, verdict_cn: VERDICT_CN[verdict], better, worse, items };
}

function planeByLayer(metrics, layer) {
  const list = metrics.planes || [];
  return list.find((p) => p.layer === layer) || { layer, islands: 0, maxShare: null, liveShare: null, deadCount: 0, deadArea_mil2: 0 };
}

function pourableAreaOf(p) {
  if (!p) return null;
  if (p.pourableArea_mil2 != null) return p.pourableArea_mil2;
  if (p.totalCells != null) return p.totalCells * 100;
  return null;
}

/** 两边都有整层铜的内层。 */
function innerPlanes(a, b) {
  const of = (m) => (m.planes || []).filter((p) => p.net);
  return of(a).flatMap((pa) => { const pb = of(b).find((p) => p.layer === pa.layer && p.net === pa.net); return pb ? [[pa, pb]] : []; });
}

/** 计算某层“接到地的铜占可铺面积的比例”：优先读 liveShare，缺省时按 1 - deadArea/pourableArea 推算。 */
function liveShareOf(p) {
  if (!p) return null;
  if (p.liveShare != null) return p.liveShare;
  const pourable = pourableAreaOf(p);
  if (pourable != null && pourable > 0 && p.deadArea_mil2 != null) {
    return r5(Math.max(0, Math.min(1, (pourable - p.deadArea_mil2) / pourable)));
  }
  if (p.maxShare != null && (p.deadArea_mil2 || 0) === 0 && (p.deadCount || 0) === 0) return 1;
  return null;
}

/**
 * 比较两份布线质量指标（b 相对 a）。
 * @param {object} a measureRouting 的返回值
 * @param {object} b measureRouting 的返回值
 * @param {{ planeMaxShareTol?: number, planeLiveShareTol?: number, lengthRelTol?: number }} [opts]
 */
export function compareRouting(a, b, opts = {}) {
  const planeMaxShareTol = opts.planeMaxShareTol ?? COMPARE_DEFAULTS.planeMaxShareTol;
  const planeLiveShareTol = opts.planeLiveShareTol ?? COMPARE_DEFAULTS.planeLiveShareTol;
  const planeIslandsTol = opts.planeIslandsTol ?? COMPARE_DEFAULTS.planeIslandsTol;
  const planeDeadCountTol = opts.planeDeadCountTol ?? COMPARE_DEFAULTS.planeDeadCountTol;
  const planeDeadAreaShareTol = opts.planeDeadAreaShareTol ?? COMPARE_DEFAULTS.planeDeadAreaShareTol;
  const lengthRelTol = opts.lengthRelTol ?? COMPARE_DEFAULTS.lengthRelTol;
  const bendsRelTol = opts.bendsRelTol ?? COMPARE_DEFAULTS.bendsRelTol;
  const bendsAbsTol = opts.bendsAbsTol ?? COMPARE_DEFAULTS.bendsAbsTol;

  const item = (key, label, va, vb, cfg) => {
    const c = cmpMetric(va, vb, cfg);
    return {
      key,
      label,
      a: va,
      b: vb,
      delta: c.delta,
      status: cfg.referenceOnly ? 'info' : c.status,
      ...(cfg.referenceOnly ? { referenceOnly: true, note: cfg.note || '参考，不参与判定' } : {}),
      ...(cfg.tolLabel ? { tolerance: cfg.tolLabel } : {})
    };
  };

  // 第 1 级：能不能用（无容差）
  const t1 = summarizeTier(1, '能不能用', [
    item('drcErrors', 'DRC 错误', a.drc.errors, b.drc.errors, { lowerIsBetter: true, absTol: 0 }),
    item('unconnected', '未布通网络', a.connectivity.unconnected.length, b.connectivity.unconnected.length, { lowerIsBetter: true, absTol: 0 })
  ]);

  // 第 2 级：电气
  const t2Items = [
    item('powerPins', '电源干线穿芯片引脚', a.powerPins?.count, b.powerPins?.count, {}),
    item('sensitiveForeign', '晶振/电感下方异网铜', a.sensitiveZones.count, b.sensitiveZones.count, { lowerIsBetter: true, absTol: 0 })
  ];
  // 顶层（层 1）：只看“接到地的铜占可铺面积的比例”（±1 个百分点）；死铜数、死铜面积、最大占比与岛数照常输出，标“参考，不参与判定”
  {
    const pa = planeByLayer(a, 1);
    const pb = planeByLayer(b, 1);
    t2Items.push(
      item('planeL1LiveShare', '顶层接地铜占比', liveShareOf(pa), liveShareOf(pb), {
        lowerIsBetter: false,
        absTol: planeLiveShareTol,
        tolLabel: `±${r3(planeLiveShareTol * 100)} 个百分点（${COMPARE_DEFAULTS.tolNote}）`
      }),
      item('planeL1DeadCount', '顶层地平面死铜数', pa.deadCount, pb.deadCount, {
        lowerIsBetter: true,
        referenceOnly: true,
        note: '参考，不参与判定'
      }),
      item('planeL1DeadArea', '顶层地平面死铜面积(mil²)', pa.deadArea_mil2, pb.deadArea_mil2, {
        lowerIsBetter: true,
        referenceOnly: true,
        note: '参考，不参与判定'
      }),
      item('planeL1MaxShare', '顶层地平面最大占比', pa.maxShare, pb.maxShare, {
        lowerIsBetter: false,
        referenceOnly: true,
        note: '参考，不参与判定'
      }),
      item('planeL1Islands', '顶层地平面岛数', pa.islands, pb.islands, {
        lowerIsBetter: true,
        referenceOnly: true,
        note: '参考，不参与判定'
      })
    );
  }
  const inner = innerPlanes(a, b);
  for (const [left, right] of [[a, b], [b, a]]) for (const p of left.planes || []) {
    if (!p.net || right.planes?.some(q => q.layer === p.layer && q.net === p.net)) continue;
    t2Items.push(item(`planeL${p.layer}:${p.net}`, `${layerName(p.layer)} ${p.net} 整层铺铜`,
      Number(left === a), Number(left === b), { lowerIsBetter: false }));
  }
  // 四层板的内层整层铜是主平面，看它有没有被切碎；底层退为普通信号层，和顶层一样只看接地铜占比。
  for (const [pa, pb] of inner) t2Items.push(
    item(`planeL${pa.layer}MaxShare`, `${layerName(pa.layer)} ${pa.net} 整层铜最大占比`, pa.maxShare, pb.maxShare, {
      lowerIsBetter: false, absTol: planeMaxShareTol, tolLabel: `±${r3(planeMaxShareTol * 100)} 个百分点（${COMPARE_DEFAULTS.tolNote}）` }),
    item(`planeL${pa.layer}Islands`, `${layerName(pa.layer)} ${pa.net} 整层铜岛数`, pa.islands, pb.islands, {
      absTol: planeIslandsTol, tolLabel: `±${planeIslandsTol}（${COMPARE_DEFAULTS.tolNote}）` }));
  if (inner.length) t2Items.push(item('planeL2LiveShare', '底层接地铜占比', liveShareOf(planeByLayer(a, 2)), liveShareOf(planeByLayer(b, 2)), {
    lowerIsBetter: false, absTol: planeLiveShareTol, tolLabel: `±${r3(planeLiveShareTol * 100)} 个百分点（${COMPARE_DEFAULTS.tolNote}）` }));
  // 底层（层 2，默认主地平面）：维持原判定（最大占比、岛数、死铜数、死铜面积）
  else {
    const pa = planeByLayer(a, 2);
    const pb = planeByLayer(b, 2);
    const pourable = pourableAreaOf(pa) ?? pourableAreaOf(pb) ?? 0;
    const deadAreaTol = pourable > 0 ? pourable * planeDeadAreaShareTol : 0;
    t2Items.push(
      item('planeL2MaxShare', '底层地平面最大占比', pa.maxShare, pb.maxShare, {
        lowerIsBetter: false,
        absTol: planeMaxShareTol,
        tolLabel: `±${r3(planeMaxShareTol * 100)} 个百分点（${COMPARE_DEFAULTS.tolNote}）`
      }),
      item('planeL2Islands', '底层地平面岛数', pa.islands, pb.islands, {
        lowerIsBetter: true,
        absTol: planeIslandsTol,
        tolLabel: `±${planeIslandsTol}（${COMPARE_DEFAULTS.tolNote}）`
      }),
      item('planeL2DeadCount', '底层地平面死铜数', pa.deadCount, pb.deadCount, {
        lowerIsBetter: true,
        absTol: planeDeadCountTol,
        tolLabel: `±${planeDeadCountTol}（${COMPARE_DEFAULTS.tolNote}）`
      }),
      item('planeL2DeadArea', '底层地平面死铜面积(mil²)', pa.deadArea_mil2, pb.deadArea_mil2, {
        lowerIsBetter: true,
        absTol: deadAreaTol,
        tolLabel: `±${r3(planeDeadAreaShareTol * 100)}% 可铺面积（${Math.round(deadAreaTol)} mil²，${COMPARE_DEFAULTS.tolNote}）`
      })
    );
  }
  const t2 = summarizeTier(2, '电气', t2Items);

  const { excessAbsTol, excessRelTol, viaBudgetAbs, viaBudgetRel, lengthBudgetRel } = { ...COMPARE_DEFAULTS, ...opts };
  const t3 = summarizeTier(3, '整齐', [
    item('shortJumpers', '短跳线', a.shortJumpers.count, b.shortJumpers.count, {}),
    item('diagExcess', '斜线超出总长(mil)', a.diagonals.excess_mil, b.diagonals.excess_mil, {
      absTol: excessAbsTol, relTol: excessRelTol, tolLabel: `±max(${excessAbsTol} mil, ${excessRelTol * 100}%)`
    })
  ]);
  const aStepZig = (a.bends.smallSteps || 0) + (a.bends.zigzags || 0);
  const bStepZig = (b.bends.smallSteps || 0) + (b.bends.zigzags || 0);
  const t4 = summarizeTier(4, '代价', [
    item('nonGndVias', '非地过孔', a.vias.nonGnd, b.vias.nonGnd, { lowerIsBetter: true, absTol: 0 }),
    item('nonGndLength_mil', '非地线长(mil)', a.length.nonGnd_mil, b.length.nonGnd_mil, {
      lowerIsBetter: true,
      relTol: lengthRelTol,
      tolLabel: `±${r3(lengthRelTol * 100)}%（${COMPARE_DEFAULTS.tolNote}）`
    }),
    item('bends', '弯数', a.bends.total, b.bends.total, {
      lowerIsBetter: true,
      absTol: bendsAbsTol,
      relTol: bendsRelTol,
      tolLabel: `±${r3(bendsRelTol * 100)}% 且至少 ±${bendsAbsTol}（${COMPARE_DEFAULTS.tolNote}）`
    }),
    item('smallStepsAndZigzags', '小台阶+锯齿', aStepZig, bStepZig, { lowerIsBetter: true, absTol: 0 })
  ]);

  const tiers = [t1, t2, t3, t4];
  const deciding = tiers.find((t) => t.verdict !== 'same') || null;
  const overBudget = [];
  if (deciding === t3 && t3.verdict === 'better') {
    const viaLimit = Math.max(viaBudgetAbs, viaBudgetRel * a.vias.nonGnd);
    if (b.vias.nonGnd - a.vias.nonGnd > viaLimit) overBudget.push(`非地过孔增加超过 ${r3(viaLimit)} 个`);
    if (b.length.nonGnd_mil > a.length.nonGnd_mil * (1 + lengthBudgetRel) + 1e-9) overBudget.push(`非地线长增加超过 ${lengthBudgetRel * 100}%`);
  }
  const verdict = overBudget.length ? 'mixed' : deciding?.verdict ?? 'same';

  return {
    verdict,
    verdict_cn: VERDICT_CN[verdict],
    decidedByTier: deciding ? deciding.tier : null,
    decidedByName: deciding ? deciding.name : null,
    overBudget,
    tolerances: {
      excessAbsTol, excessRelTol, viaBudgetAbs, viaBudgetRel, lengthBudgetRel,
      planeMaxShare: planeMaxShareTol,
      planeLiveShare: planeLiveShareTol,
      planeIslands: planeIslandsTol,
      planeDeadCount: planeDeadCountTol,
      planeDeadAreaShare: planeDeadAreaShareTol,
      lengthRel: lengthRelTol,
      bendsRel: bendsRelTol,
      bendsAbs: bendsAbsTol,
      note: COMPARE_DEFAULTS.tolNote
    },
    tiers
  };
}

function fmtVal(key, v) {
  if (v == null) return '—';
  if (key.endsWith('Share')) return `${(v * 100).toFixed(1)}%`;
  return String(v);
}

/** 格式化为给模型和人看的分级对比文本。 */
export function formatCompare(cmp, { labelA = 'A', labelB = 'B' } = {}) {
  const lines = [];
  lines.push(`结论（${labelB} 相对 ${labelA}）：${cmp.verdict_cn}${cmp.decidedByTier ? `（由第 ${cmp.decidedByTier} 级「${cmp.decidedByName}」决定）` : '（四级指标均在容差内持平）'}`);
  lines.push(`容差说明：底层最大占比 ±${(cmp.tolerances.planeMaxShare * 100).toFixed(1)} 个百分点、顶层接地铜占比 ±${(cmp.tolerances.planeLiveShare * 100).toFixed(1)} 个百分点（顶层死铜数/死铜面积/最大占比/岛数仅供参考，不参与判定）、底层岛数/底层死铜数 ±${cmp.tolerances.planeIslands}、底层死铜面积 ±${(cmp.tolerances.planeDeadAreaShare * 100).toFixed(1)}% 可铺面积、线长 ±${(cmp.tolerances.lengthRel * 100).toFixed(1)}%、弯数 ±${(cmp.tolerances.bendsRel * 100).toFixed(0)}%（至少 ±${cmp.tolerances.bendsAbs}）（${cmp.tolerances.note}）；DRC、布通、晶振/电感下方异网铜、小台阶+锯齿无容差。`);
  if (cmp.overBudget?.length) lines.push(`整齐改善但代价超预算：${cmp.overBudget.join('、')}`);
  for (const t of cmp.tiers) {
    lines.push('');
    lines.push(`第 ${t.tier} 级 · ${t.name}：${t.verdict_cn}`);
    for (const it of t.items) {
      const mark = it.referenceOnly ? '参考' : it.status === 'better' ? '↑更好' : it.status === 'worse' ? '↓更差' : '·持平';
      const note = it.referenceOnly ? `（${it.note || '参考，不参与判定'}）` : '';
      lines.push(`  [${mark}] ${it.label}：${fmtVal(it.key, it.a)} → ${fmtVal(it.key, it.b)}${note}${it.key === 'diagExcess' ? `（${it.tolerance}）` : ''}`);
    }
  }
  return lines.join('\n');
}
