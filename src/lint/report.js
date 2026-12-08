// lint 报告输出：text、json、md。输出不含时间戳，同样的输入得到同样的输出。
import { SEVERITIES, PRIORITIES } from './index.js';

export const STATUS_CN = { pass: '通过', fail: '不通过', unknown: '无法判断', na: '不适用', manual: '人工检查' };
export const CATEGORY_CN = {
  mechanical: '机械', outline: '板框', partition: '功能分区', power: '电源', thermal: '热',
  signal: '信号', routing: '布线', dfm: '可制造性', silkscreen: '丝印'
};
const CATEGORY_ORDER = ['mechanical', 'outline', 'partition', 'power', 'thermal', 'signal', 'routing', 'dfm', 'silkscreen'];

const pct = (r) => (r === null ? '—' : `${(r * 100).toFixed(1)}%`);

export function toJson(report, meta) {
  return `${JSON.stringify({ tool: 'wish lint-pcb', version: meta.version, inputs: meta.inputs, notes: report.notes, warnings: report.warnings, summary: report.summary, results: report.results }, null, 2)}\n`;
}

export function toText(report, meta) {
  const out = [];
  out.push(`wish lint-pcb ${meta.version}`);
  out.push(`design:   ${meta.inputs.design}`);
  out.push(`geometry: ${meta.inputs.geometry || '（未提供）'}`);
  out.push(`rules:    ${meta.inputs.rules}（${meta.inputs.rulesUpdated || ''}）`);
  for (const n of report.notes) out.push(`说明：${n}`);
  out.push('');
  for (const r of report.results) {
    out.push(`[${STATUS_CN[r.status]}] ${r.id} ${r.title}（${r.priority}，${r.severity}${r.severityDeclared ? `，rules.json 为 ${r.severityDeclared}` : ''}）`);
    for (const e of r.evidence) out.push(`    - ${e}`);
    if (r.fix) out.push(`    修改：${r.fix}`);
  }
  out.push('');
  out.push(...summaryText(report.summary));
  return `${out.join('\n')}\n`;
}

function summaryText(s) {
  const c = s.counts;
  const lines = [];
  lines.push(`汇总：共 ${s.total} 条；通过 ${c.pass}，不通过 ${c.fail}，无法判断 ${c.unknown}，不适用 ${c.na}，人工检查 ${c.manual}`);
  lines.push(`通过率（不计不适用和人工检查）：${s.passRate.pass} / ${s.passRate.of} = ${pct(s.passRate.ratio)}`);
  lines.push(`通过率（再不计无法判断）：${s.passRateDecided.pass} / ${s.passRateDecided.of} = ${pct(s.passRateDecided.ratio)}`);
  lines.push('按 severity：' + SEVERITIES.map((k) => `${k} ${fmtCounts(s.bySeverity[k])}`).join('；'));
  lines.push('按 priority：' + PRIORITIES.map((k) => `${k} ${fmtCounts(s.byPriority[k])}`).join('；'));
  return lines;
}

const fmtCounts = (c) => `通过 ${c.pass}/不通过 ${c.fail}/无法判断 ${c.unknown}/不适用 ${c.na}/人工 ${c.manual}`;

const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');

export function toMarkdown(report, meta) {
  const out = [];
  out.push('# wish lint-pcb 布局检查报告');
  out.push('');
  out.push(`- **工具**：wish lint-pcb ${meta.version}（离线、确定性；不调用 EDA，不修改输入文件）`);
  out.push(`- **design**：\`${meta.inputs.design}\``);
  out.push(`- **geometry**：${meta.inputs.geometry ? `\`${meta.inputs.geometry}\`` : '未提供'}`);
  out.push(`- **rules**：\`${meta.inputs.rules}\`（updated ${meta.inputs.rulesUpdated || '—'}，共 ${meta.inputs.rulesCount} 条）`);
  out.push(`- **命令**：\`${meta.command}\``);
  out.push('- **结论口径**：通过 / 不通过 / 无法判断 / 不适用 / 人工检查。“人工检查”是 check.auto = false 的规则，lint 只列出来提醒。所有阈值都没有经过实板校准。');
  if (report.notes.length) {
    out.push('- **数据说明**：');
    for (const n of report.notes) out.push(`  - ${n}`);
  }
  if (report.warnings.length) {
    out.push('- **警告**：');
    for (const w of report.warnings) out.push(`  - ${w}`);
  }
  out.push('');
  const cats = [...new Set(report.results.map((r) => r.category))].sort((a, b) => CATEGORY_ORDER.indexOf(a) - CATEGORY_ORDER.indexOf(b));
  let n = 0;
  for (const cat of cats) {
    n += 1;
    out.push(`## ${n}. ${CATEGORY_CN[cat] || cat}（${cat}）`);
    out.push('');
    out.push('| 规则 | 结论 | 证据 | 修改建议 |');
    out.push('|---|---|---|---|');
    for (const r of report.results.filter((x) => x.category === cat)) {
      const sev = r.severityDeclared ? `${r.severity}（rules.json 为 ${r.severityDeclared}）` : r.severity;
      out.push(`| ${cell(`${r.id} ${r.title}（${r.priority}，${sev}）`)} | ${STATUS_CN[r.status]} | ${cell(r.evidence.join('<br>'))} | ${cell(r.fix || '无')} |`);
    }
    out.push('');
  }
  const s = report.summary;
  out.push(`## ${n + 1}. 汇总`);
  out.push('');
  out.push('| 结论 | 数量 | 规则 |');
  out.push('|---|---|---|');
  for (const st of ['pass', 'fail', 'unknown', 'na', 'manual']) {
    const ids = report.results.filter((r) => r.status === st).map((r) => r.id.replace(/^WL-/, ''));
    out.push(`| ${STATUS_CN[st]} | ${ids.length} | ${ids.join('、') || '—'} |`);
  }
  out.push('');
  out.push('（表中省略了前缀 WL-。）');
  out.push('');
  out.push(`- **通过率（不计“不适用”和“人工检查”）：${s.passRate.pass} / ${s.passRate.of} = ${pct(s.passRate.ratio)}**`);
  out.push(`- 通过率（“不适用”“人工检查”“无法判断”都不计）：${s.passRateDecided.pass} / ${s.passRateDecided.of} = ${pct(s.passRateDecided.ratio)}`);
  out.push('');
  out.push('按 severity：');
  out.push('');
  out.push('| severity | 通过 | 不通过 | 无法判断 | 不适用 | 人工检查 |');
  out.push('|---|---|---|---|---|---|');
  for (const k of SEVERITIES) { const c = s.bySeverity[k]; out.push(`| ${k} | ${c.pass} | ${c.fail} | ${c.unknown} | ${c.na} | ${c.manual} |`); }
  out.push('');
  out.push('按优先级：');
  out.push('');
  out.push('| 优先级 | 通过 | 不通过 | 无法判断 | 不适用 | 人工检查 |');
  out.push('|---|---|---|---|---|---|');
  for (const k of PRIORITIES) { const c = s.byPriority[k]; out.push(`| ${k} | ${c.pass} | ${c.fail} | ${c.unknown} | ${c.na} | ${c.manual} |`); }
  out.push('');
  return `${out.join('\n')}`;
}
