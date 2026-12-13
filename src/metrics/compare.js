// 布线质量逐级比较（任务 04d1 第 2.1 节）：wish route compare 与 wish route edit 报告共用。
// 优先级：
//   1. 能不能用：DRC 错误、没布通的网络（无容差）；
//   2. 电气：晶振和电感下方的其他网络（无容差）、地平面碎裂（最大占比容差 1 个百分点，岛数、死铜数/面积）；
//   3. 美观和代价：非地过孔、短跳线、线长（容差 1%）、弯数、斜线例外。
import * as G from '../geom/index.js';

export const COMPARE_DEFAULTS = {
  planeMaxShareTol: 0.01,      // 1 个百分点（WishBoard 默认值，待校准）
  planeIslandsTol: 1,          // ±1 个（WishBoard 默认值，待校准）
  planeDeadCountTol: 1,        // ±1 个（WishBoard 默认值，待校准）
  planeDeadAreaShareTol: 0.01, // 该层可铺面积的 1%（WishBoard 默认值，待校准）
  lengthRelTol: 0.01,          // ±1%（WishBoard 默认值，待校准）
  bendsRelTol: 0.02,           // ±2%（WishBoard 默认值，待校准）
  bendsAbsTol: 2,              // 至少 ±2 个（WishBoard 默认值，待校准）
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
  return list.find((p) => p.layer === layer) || { layer, islands: 0, maxShare: null, deadCount: 0, deadArea_mil2: 0 };
}

/**
 * 比较两份布线质量指标（b 相对 a）。
 * @param {object} a measureRouting 的返回值
 * @param {object} b measureRouting 的返回值
 * @param {{ planeMaxShareTol?: number, lengthRelTol?: number }} [opts]
 */
export function compareRouting(a, b, opts = {}) {
  const planeMaxShareTol = opts.planeMaxShareTol ?? COMPARE_DEFAULTS.planeMaxShareTol;
  const planeIslandsTol = opts.planeIslandsTol ?? COMPARE_DEFAULTS.planeIslandsTol;
  const planeDeadCountTol = opts.planeDeadCountTol ?? COMPARE_DEFAULTS.planeDeadCountTol;
  const planeDeadAreaShareTol = opts.planeDeadAreaShareTol ?? COMPARE_DEFAULTS.planeDeadAreaShareTol;
  const lengthRelTol = opts.lengthRelTol ?? COMPARE_DEFAULTS.lengthRelTol;
  const bendsRelTol = opts.bendsRelTol ?? COMPARE_DEFAULTS.bendsRelTol;
  const bendsAbsTol = opts.bendsAbsTol ?? COMPARE_DEFAULTS.bendsAbsTol;

  const item = (key, label, va, vb, cfg) => {
    const c = cmpMetric(va, vb, cfg);
    return { key, label, a: va, b: vb, delta: c.delta, status: c.status, ...(cfg.tolLabel ? { tolerance: cfg.tolLabel } : {}) };
  };

  // 第 1 级：能不能用（无容差）
  const t1 = summarizeTier(1, '能不能用', [
    item('drcErrors', 'DRC 错误', a.drc.errors, b.drc.errors, { lowerIsBetter: true, absTol: 0 }),
    item('unconnected', '未布通网络', a.connectivity.unconnected.length, b.connectivity.unconnected.length, { lowerIsBetter: true, absTol: 0 })
  ]);

  // 第 2 级：电气
  const t2Items = [
    item('sensitiveForeign', '晶振/电感下方异网铜', a.sensitiveZones.count, b.sensitiveZones.count, { lowerIsBetter: true, absTol: 0 })
  ];
  for (const layer of [1, 2]) {
    const pa = planeByLayer(a, layer);
    const pb = planeByLayer(b, layer);
    const ln = layer === 1 ? '顶层' : '底层';
    const pourable = pa.pourableArea_mil2 ?? (pa.totalCells != null ? pa.totalCells * 100 : null) ?? pb.pourableArea_mil2 ?? (pb.totalCells != null ? pb.totalCells * 100 : 0);
    const deadAreaTol = pourable > 0 ? pourable * planeDeadAreaShareTol : 0;
    t2Items.push(
      item(`planeL${layer}MaxShare`, `${ln}地平面最大占比`, pa.maxShare, pb.maxShare, {
        lowerIsBetter: false,
        absTol: planeMaxShareTol,
        tolLabel: `±${r3(planeMaxShareTol * 100)} 个百分点（${COMPARE_DEFAULTS.tolNote}）`
      }),
      item(`planeL${layer}Islands`, `${ln}地平面岛数`, pa.islands, pb.islands, {
        lowerIsBetter: true,
        absTol: planeIslandsTol,
        tolLabel: `±${planeIslandsTol}（${COMPARE_DEFAULTS.tolNote}）`
      }),
      item(`planeL${layer}DeadCount`, `${ln}地平面死铜数`, pa.deadCount, pb.deadCount, {
        lowerIsBetter: true,
        absTol: planeDeadCountTol,
        tolLabel: `±${planeDeadCountTol}（${COMPARE_DEFAULTS.tolNote}）`
      }),
      item(`planeL${layer}DeadArea`, `${ln}地平面死铜面积(mil²)`, pa.deadArea_mil2, pb.deadArea_mil2, {
        lowerIsBetter: true,
        absTol: deadAreaTol,
        tolLabel: `±${r3(planeDeadAreaShareTol * 100)}% 可铺面积（${Math.round(deadAreaTol)} mil²，${COMPARE_DEFAULTS.tolNote}）`
      })
    );
  }
  const t2 = summarizeTier(2, '电气', t2Items);

  // 第 3 级：美观和代价
  const aStepZig = (a.bends.smallSteps || 0) + (a.bends.zigzags || 0);
  const bStepZig = (b.bends.smallSteps || 0) + (b.bends.zigzags || 0);
  const t3 = summarizeTier(3, '美观和代价', [
    item('nonGndVias', '非地过孔', a.vias.nonGnd, b.vias.nonGnd, { lowerIsBetter: true, absTol: 0 }),
    item('shortJumpers', '短跳线', a.shortJumpers.count, b.shortJumpers.count, { lowerIsBetter: true, absTol: 0 }),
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
    item('smallStepsAndZigzags', '小台阶+锯齿', aStepZig, bStepZig, { lowerIsBetter: true, absTol: 0 }),
    item('diagExceptions', '斜线例外', a.diagonals.overDiagMax, b.diagonals.overDiagMax, { lowerIsBetter: true, absTol: 0 })
  ]);

  const tiers = [t1, t2, t3];
  const deciding = tiers.find((t) => t.verdict !== 'same') || null;
  const verdict = deciding ? deciding.verdict : 'same';

  return {
    verdict,
    verdict_cn: VERDICT_CN[verdict],
    decidedByTier: deciding ? deciding.tier : null,
    decidedByName: deciding ? deciding.name : null,
    tolerances: {
      planeMaxShare: planeMaxShareTol,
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
  if (key.endsWith('MaxShare')) return `${(v * 100).toFixed(1)}%`;
  return String(v);
}

/** 格式化为给模型和人看的分级对比文本。 */
export function formatCompare(cmp, { labelA = 'A', labelB = 'B' } = {}) {
  const lines = [];
  lines.push(`结论（${labelB} 相对 ${labelA}）：${cmp.verdict_cn}${cmp.decidedByTier ? `（由第 ${cmp.decidedByTier} 级「${cmp.decidedByName}」决定）` : '（三级指标均在容差内持平）'}`);
  lines.push(`容差说明：地平面最大占比 ±${(cmp.tolerances.planeMaxShare * 100).toFixed(1)} 个百分点、岛数/死铜数 ±${cmp.tolerances.planeIslands}、死铜面积 ±${(cmp.tolerances.planeDeadAreaShare * 100).toFixed(1)}% 可铺面积、线长 ±${(cmp.tolerances.lengthRel * 100).toFixed(1)}%、弯数 ±${(cmp.tolerances.bendsRel * 100).toFixed(0)}%（至少 ±${cmp.tolerances.bendsAbs}）（${cmp.tolerances.note}）；DRC、布通、晶振/电感下方异网铜、小台阶+锯齿无容差。`);
  for (const t of cmp.tiers) {
    lines.push('');
    lines.push(`第 ${t.tier} 级 · ${t.name}：${t.verdict_cn}`);
    for (const it of t.items) {
      const mark = it.status === 'better' ? '↑更好' : it.status === 'worse' ? '↓更差' : '·持平';
      lines.push(`  [${mark}] ${it.label}：${fmtVal(it.key, it.a)} → ${fmtVal(it.key, it.b)}`);
    }
  }
  return lines.join('\n');
}
