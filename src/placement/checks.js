// 考场运行时才读取规则，不改变题包。混合规则仅执行摆放子项。
import { runLint } from '../lint/index.js';
import { DEFAULT_RULES, loadRules } from '../lint/load.js';

const rulesDoc = loadRules(DEFAULT_RULES);
// 白名单：新增的走线或铺铜规则不会因为没有布线就被误计为通过。
const placementRules = {
  MECH: [1,2,3,5,6,8], OUT: [1,2,3], PART: [1,2,3,4,5,6,7,8,9,10,11],
  PWR: [1,4,5,6,7], THM: [2], SIG: [2,5], DFM: [1,2,3,4,5]
};
const only = Object.entries(placementRules).flatMap(([group, ids]) =>
  ids.map(n => `WL-${group}-${String(n).padStart(3, '0')}`));

export function layoutChecks({ design, geometry }, groups, assist = false) {
  // 机械禁布圆等混合检查仍要看焊盘，但不能把已有的走线或过孔算进去。
  const pcb = { ...design.pcb, tracks: [], vias: [] };
  const { results, summary: { counts } } = runLint({ design: { ...design, pcb }, geometry, rulesDoc, only, placementOnly: true, groups, assist });
  const failed = results.filter(r => r.status === 'fail');
  const advisory = failed.filter(r => r.severity === 'advisory').map(r => r.id);
  const failures = failed.filter(r => r.severity === 'must' || r.severity === 'should').map(r =>
    `${r.id} ${r.title}：${r.evidence[0]}。建议：${r.fix}`.replace(/[\r\n\u2028\u2029]+/g, ' '));
  if (advisory.length) failures.push(`建议级未通过 ${advisory.length} 条：${advisory.join('、')}（详见 lint）`);
  const totals = `通过 ${counts.pass}，未通过 ${counts.fail}，需人工确认 ${counts.manual}，无法判断 ${counts.unknown}，不适用 ${counts.na}`;
  return { failures, totals, results };
}

export function layoutText({ failures, totals }) {
  return ['布局检查（不影响合法性）', ...failures, totals].join('\n');
}
