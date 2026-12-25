// wish route 的文字输出：结果摘要和失败报告（选择题）。wish route 命令和流水线第 7 步共用。
import { formatPlanCompliance } from './plan.js';
import { formatVariantsSummary } from './variants.js';

const GND_PURPOSE_CN = {
  fanout: '扇出',
  dead_copper: '死铜/孤岛',
  crystal_guard: '晶振外围',
  return_via: '回流',
  gnd_pad: '地焊盘',
  grid_fill: '网格补匀'
};

/** 失败报告的文字（一个网络一段）。 */
export function formatFailure(f, { indent = '' } = {}) {
  const lines = [];
  lines.push(`${indent}网络 ${f.net} 布不通（${REASON_CN[f.reason] || f.reason}）`);
  if (f.islands.length) lines.push(`${indent}  要连的两个岛：${f.islands.join('  ↔  ')}`);
  for (const v of (f.verify || []).slice(0, 3)) lines.push(`${indent}  复核：${v}`);
  for (const b of f.blockages) lines.push(`${indent}  卡点：${b.text}`);
  lines.push(`${indent}  可选的修改（选一个）：`);
  for (const o of f.options) lines.push(`${indent}    ${o.id}. ${o.text}`);
  return lines;
}

export const REASON_CN = {
  blocked: '没有通道',
  limit: '搜索超过上限',
  'no-source': '起点焊盘出不了线',
  'no-target': '终点焊盘进不了线',
  'chain-strict': '连接顺序硬约束下布不通',
  'plan-hard': '被规划硬约束拦断',
  locked_unconnected: '锁定的网络本身没有连通',
  unconnected: '复核后仍未连通',
  verify: '复核不通过',
  loop: '连接次数超过上限'
};

/** 结果摘要（wish route 的标准输出）。 */
export function formatRoute(report, { wrote = null, reportPath = null } = {}) {
  const s = report.stats;
  const lines = [];
  if (report.localReroute && report.localReroute.compare && report.localReroute.compare.verdict === 'worse') {
    const cmp = report.localReroute.compare;
    const worseDesc = (cmp.worseItems || []).map((it) => `${it.label} ${it.a} → ${it.b}`).join('、');
    lines.push(`比重布前更差（${cmp.decidedByName || '综合指标'}${worseDesc ? `：${worseDesc}` : ''}）`);
  }
  lines.push(`wish route ${report.version}：网格 ${report.grid} mil，输入哈希 ${report.inputHash}${report.routesHash ? `，routesHash ${report.routesHash}` : ''}，耗时 ${(report.elapsed_ms / 1000).toFixed(1)} s`);
  for (const n of report.notes) lines.push(`  ${n}`);
  lines.push(`网络 ${s.nets_total} 个：新布通 ${s.nets_routed}，原本已连通 ${s.nets_already}，布不通 ${s.nets_failed}`);
  lines.push(`工具走线 ${s.tracks} 条、总长 ${s.length_mil} mil；过孔 ${s.vias} 个（换层 ${s.route_vias}，GND 扇出 ${s.fanout_vias}${s.stitch_vias ? `，GND 缝合 ${s.stitch_vias}` : ''}）；90° 拐角 ${s.corners_90} 个`);
  if (s.gnd_vias_by_purpose) {
    const parts = Object.entries(s.gnd_vias_by_purpose)
      .filter(([, n]) => n > 0)
      .map(([k, n]) => `${GND_PURPOSE_CN[k] || k} ${n}`);
    if (parts.length) lines.push(`地过孔按用途：${parts.join('、')}`);
  }
  if (report.stitch && report.stitch.crystalGaps && report.stitch.crystalGaps.length) {
    lines.push(`晶振外围地过孔缺口 ${report.stitch.crystalGaps.length} 处：${report.stitch.crystalGaps.slice(0, 6).map((g) => `${g.part}@(${g.at.join(', ')})（${g.blocker}）`).join('；')}`);
  }
  if (report.stitch && report.stitch.ungroundableIslands && report.stitch.ungroundableIslands.length) {
    lines.push(`无法接地的死铜岛 ${report.stitch.ungroundableIslands.length} 块：${report.stitch.ungroundableIslands.slice(0, 5).map((u) => `层${u.layer} ${u.area_mil2} mil²@(${u.center.join(', ')})（${u.reason}）`).join('；')}`);
  }
  lines.push(`复核：${report.verify.segments} 段走线、${report.verify.vias} 个过孔逐个用 querySegment 检查，退回 ${report.verify.rejected.length} 个网络；drc-lite 错误 ${report.drc.errors} 个`);
  if (report.negotiation && report.negotiation.enabled) {
    const ng = report.negotiation;
    lines.push(`协商式布线：${ng.rounds} 轮${ng.converged ? '收敛' : `未完全收敛（上限 ${ng.maxRounds} 轮）`}${ng.fellBack ? `，退回拆线重布处理 ${ng.fallbackNets.length} 个网络（${ng.fallbackNets.join('、')}）` : ''}`);
  }
  if (report.ripups.length) lines.push(`拆线重布 ${report.ripups.length} 轮：${report.ripups.map((r) => `${r.net} 拆 ${r.ripped.join('、')}${r.ok ? '' : `（${r.why}）`}`).join('；')}`);
  if (report.optimization && report.optimization.totalImprovements > 0) {
    const opt = report.optimization;
    lines.push(`布完优化 ${opt.rounds.length} 轮：改进 ${opt.totalImprovements} 次，节省代价 ${opt.costSaved}，减少过孔 ${opt.viasSaved} 个`);
  }
  if (report.viaElimination && report.viaElimination.attempted > 0) {
    const ve = report.viaElimination;
    lines.push(`消除过孔 ${ve.passes} 轮：尝试 ${ve.attempted} 次，采纳 ${ve.accepted.length} 次，减少过孔 ${ve.viasSaved} 个`);
  }
  if (report.localReroute) {
    const lr = report.localReroute;
    const cmpSuffix = lr.compare
      ? `；前后 compare：${lr.compare.verdict_cn}${lr.compare.decidedByName ? `（${lr.compare.decidedByName}）` : ''}`
      : '';
    lines.push(`局部重布（--only ${lr.spec}）：目标 ${lr.targetNets.join('、') || '无'}；拆过 ${lr.rippedNets?.join('、') || '无'}；挤动 ${lr.pushedNets.length ? lr.pushedNets.join('、') : '无'}${lr.expandedToWholeNet.length ? `；边界接不上扩至整网：${lr.expandedToWholeNet.join('、')}` : ''}${cmpSuffix}`);
    if (lr.changedNets) lines.push(`实际改变：${lr.changedNets.join('、') || '无'}`);
    if (lr.compare?.cost) lines.push(`第 4 级代价：${lr.compare.cost.map(i => `${i.label} ${i.a}→${i.b}`).join('，')}`);
    if (lr.compare?.overBudget?.length) lines.push(`超预算：${lr.compare.overBudget.join('、')}`);
  }
  if (report.plan) {
    lines.push(formatPlanCompliance(report.plan));
  }
  if (report.skipped.length) lines.push(`不走线：${report.skipped.map((x) => `${x.net}（${x.why.split('：')[0]}）`).join('、')}`);
  if (report.necks.length) lines.push(`焊盘处收窄 ${report.necks.length} 处：${report.necks.slice(0, 4).map((n) => `${n.net}@${n.pad} ${n.width} mil × ${n.length} mil`).join('、')}${report.necks.length > 4 ? ' …' : ''}`);
  if (report.diagExceptions && report.diagExceptions.length) lines.push(`斜线正交化例外（> ${report.diagMax || 50} mil）${report.diagExceptions.length} 处：${report.diagExceptions.slice(0, 4).map((e) => `${e.net} 层 ${e.layer} (${e.from.join(', ')})→(${e.to.join(', ')}) ${e.length} mil（${e.reason}）`).join('；')}${report.diagExceptions.length > 4 ? ' …' : ''}`);
  if (report.trim && report.trim.trimmed.length) {
    const cut = report.trim.trimmed.reduce((a, e) => a + e.removed_mil, 0);
    lines.push(`清理死头 ${report.trim.trimmed.length} 处（块内锚点引线没被布线用到，共剪掉 ${Math.round(cut * 10) / 10} mil）：${report.trim.trimmed.map((e) => `${e.net}${e.block ? `（${e.block} 块）` : ''}@(${e.at.join(', ')}) 剪掉 ${e.removed_mil} mil${e.whole ? '（整条删除）' : ''}`).join('；')}`);
  }
  if (report.trim) lines.push(`T 形接头 ${report.trim.tees.before} → ${report.trim.tees.after} 处，泪滴声明 ${report.trim.teardrops.before} → ${report.trim.teardrops.after} 处（清理死头后按实际 T 形接头筛选）`);
  if (report.teardrops && report.teardrops.length) lines.push(`T 形接头泪滴声明 ${report.teardrops.length} 处（已写入 meta.layout.teardrops，泪滴由任务 04 在客户端生成）`);
  if (report.detours.length) lines.push(`绕远（长度 / 曼哈顿距离 > 1.3，WL-RTE-004）：${report.detours.map((d) => `${d.net} ${d.ratio}`).join('、')}`);
  const far = report.detours.filter((d) => d.warn);
  if (far.length) lines.push(`提醒：绕得很远（> 3 倍，不算失败）：${far.map((d) => `${d.net} (${d.from.join(', ')}) → (${d.to.join(', ')}) ${d.length} mil，曼哈顿 ${d.manhattan} mil，${d.ratio} 倍`).join('；')}`);
  if (report.fanout && report.fanout.failed && report.fanout.failed.length) lines.push(`GND 扇出打不下：${report.fanout.failed.map((x) => x.pads.join('+')).join('、')}`);
  if (s.unconnected.length) lines.push(`仍未连通：${s.unconnected.join('、')}`);
  // 逐网络摘要（各层线长、过孔数、绕远比、规划是否做到）
  if (Array.isArray(report.nets) && report.nets.length) {
    lines.push('逐网络摘要：');
    for (const row of report.nets) {
      const topL = row.top_mil ?? Math.round(((row.length_mil || 0) - (row.bottom_mil || 0)) * 10) / 10;
      const botL = row.bottom_mil ?? 0;
      const ratioStr = row.ratio_max != null ? `，绕远 ${row.ratio_max}` : '';
      const planStr = row.plan_ok === true ? '，规划✓' : row.plan_ok === false ? `，规划✗(${(row.plan_notes || []).join(';')})` : '';
      const lockStr = row.locked ? ' [锁定]' : '';
      lines.push(`  ${row.net}${lockStr}：${row.status}，顶层 ${topL} /${row.inner_mil !== undefined ? ` 内层 ${row.inner_mil} /` : ''} 底层 ${botL} mil，过孔 ${row.vias}${ratioStr}${planStr}`);
    }
  }
  if (report.failures.length) {
    lines.push('');
    lines.push('失败报告：');
    for (const f of report.failures) lines.push(...formatFailure(f, { indent: '  ' }));
  }
  if (report.variants && report.variants.count > 1) {
    lines.push('');
    lines.push(formatVariantsSummary(report.variants));
  }
  if (wrote) lines.push(`已写入 ${wrote}${reportPath ? `；报告 ${reportPath}` : ''}`);
  return lines.join('\n');
}
