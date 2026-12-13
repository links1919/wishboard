// wish route 的文字输出：结果摘要和失败报告（选择题）。wish route 命令和流水线第 7 步共用。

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
  verify: '复核不通过',
  loop: '连接次数超过上限'
};

/** 结果摘要（wish route 的标准输出）。 */
export function formatRoute(report, { wrote = null, reportPath = null } = {}) {
  const s = report.stats;
  const lines = [];
  lines.push(`wish route ${report.version}：网格 ${report.grid} mil，输入哈希 ${report.inputHash}${report.routesHash ? `，routesHash ${report.routesHash}` : ''}，耗时 ${(report.elapsed_ms / 1000).toFixed(1)} s`);
  for (const n of report.notes) lines.push(`  ${n}`);
  lines.push(`网络 ${s.nets_total} 个：新布通 ${s.nets_routed}，原本已连通 ${s.nets_already}，布不通 ${s.nets_failed}`);
  lines.push(`工具走线 ${s.tracks} 条、总长 ${s.length_mil} mil；过孔 ${s.vias} 个（换层 ${s.route_vias}，GND 扇出 ${s.fanout_vias}${s.stitch_vias ? `，GND 缝合 ${s.stitch_vias}` : ''}）；90° 拐角 ${s.corners_90} 个`);
  lines.push(`复核：${report.verify.segments} 段走线、${report.verify.vias} 个过孔逐个用 querySegment 检查，退回 ${report.verify.rejected.length} 个网络；drc-lite 错误 ${report.drc.errors} 个`);
  if (report.ripups.length) lines.push(`拆线重布 ${report.ripups.length} 轮：${report.ripups.map((r) => `${r.net} 拆 ${r.ripped.join('、')}${r.ok ? '' : `（${r.why}）`}`).join('；')}`);
  if (report.optimization && report.optimization.totalImprovements > 0) {
    const opt = report.optimization;
    lines.push(`布完优化 ${opt.rounds.length} 轮：改进 ${opt.totalImprovements} 次，节省代价 ${opt.costSaved}，减少过孔 ${opt.viasSaved} 个`);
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
  if (report.failures.length) {
    lines.push('');
    lines.push('失败报告：');
    for (const f of report.failures) lines.push(...formatFailure(f, { indent: '  ' }));
  }
  if (wrote) lines.push(`已写入 ${wrote}${reportPath ? `；报告 ${reportPath}` : ''}`);
  return lines.join('\n');
}
