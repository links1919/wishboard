// wish lint-pcb 的核心：按 rules.json 逐条运行检查，汇总结论。离线、确定性，不修改输入。
import { buildContext } from './context.js';
import { IMPLEMENTATIONS, registryWarnings } from './registry.js';
import { InputError } from './load.js';

export const STATUSES = ['pass', 'fail', 'unknown', 'na', 'manual'];
export const SEVERITIES = ['must', 'should', 'advisory'];
export const PRIORITIES = ['P0', 'P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7'];

function emptyCounts() {
  return { pass: 0, fail: 0, unknown: 0, na: 0, manual: 0 };
}

export function summarize(results) {
  const counts = emptyCounts();
  const bySeverity = Object.fromEntries(SEVERITIES.map((s) => [s, emptyCounts()]));
  const byPriority = Object.fromEntries(PRIORITIES.map((p) => [p, emptyCounts()]));
  for (const r of results) {
    counts[r.status] += 1;
    if (bySeverity[r.severity]) bySeverity[r.severity][r.status] += 1;
    if (byPriority[r.priority]) byPriority[r.priority][r.status] += 1;
  }
  const judged = counts.pass + counts.fail + counts.unknown;
  return {
    total: results.length,
    counts,
    passRate: { pass: counts.pass, of: judged, ratio: judged ? counts.pass / judged : null, note: '不计“不适用”和“人工检查”' },
    passRateDecided: { pass: counts.pass, of: counts.pass + counts.fail, ratio: counts.pass + counts.fail ? counts.pass / (counts.pass + counts.fail) : null, note: '“不适用”“人工检查”“无法判断”都不计' },
    bySeverity,
    byPriority
  };
}

/**
 * 运行检查。
 * @param {object} p
 * @param {object} p.design design.json 对象
 * @param {object|null} p.geometry --geometry 输出（可选）
 * @param {object} p.rulesDoc rules.json 对象
 * @param {Array} [p.groups] 已确定的摆放分组，用于块内朝向和整齐度检查
 * @param {boolean} [p.assist] 在改法中附加工具提示
 * @param {boolean} [p.placementOnly] 只运行摆放阶段可判定的子项
 * @param {string[]} [p.only] 只检查这些规则 ID
 */
export function runLint({ design, geometry = null, rulesDoc, only = null, placementOnly = false, groups, assist = false, localPower }) {
  const warnings = registryWarnings(rulesDoc);
  let rules = rulesDoc.rules;
  if (only && only.length) {
    const known = new Set(rules.map((r) => r.id));
    const missing = only.filter((id) => !known.has(id));
    if (missing.length) throw new InputError(`--only 中的规则 ID 在 rules.json 中不存在：${missing.join('、')}`);
    const want = new Set(only);
    rules = rules.filter((r) => want.has(r.id));
  }
  const ctx = buildContext({ design, geometry });
  ctx.placementOnly = placementOnly;
  ctx.groups = groups;
  ctx.assist = assist;
  ctx.localPower = localPower;
  const results = [];
  for (const rule of rules) {
    const base = { id: rule.id, title: rule.title, category: rule.category, priority: rule.priority, severity: rule.severity };
    const auto = rule.check && rule.check.auto === true;
    if (!auto) {
      results.push({ ...base, status: 'manual', evidence: [`需要人工检查：${rule.check?.method || '见规则说明'}`], fix: null });
      continue;
    }
    const impl = IMPLEMENTATIONS[rule.id];
    if (!impl) {
      results.push({ ...base, status: 'unknown', evidence: ['lint 中没有这条规则的实现'], fix: null });
      continue;
    }
    let r;
    try {
      r = impl(ctx, rule);
    } catch (e) {
      warnings.push(`规则 ${rule.id} 检查时出错：${e.message}`);
      r = { status: 'unknown', evidence: [`检查时出错：${e.message}`], fix: null };
    }
    const severity = r.severity || rule.severity;
    results.push({
      ...base,
      severity,
      ...(severity !== rule.severity ? { severityDeclared: rule.severity } : {}),
      status: r.status,
      evidence: r.evidence || [],
      ...(r.problems && { problems:r.problems }),
      fix: r.fix || null
    });
  }
  return { results, summary: summarize(results), notes: ctx.notes, warnings };
}

/** 按 --fail-on 计算退出码：0 没有违反，1 有违反。 */
export function exitCodeFor(results, failOn = 'must') {
  if (failOn === 'none') return 0;
  const levels = failOn === 'should' ? new Set(['must', 'should']) : new Set(['must']);
  return results.some((r) => r.status === 'fail' && levels.has(r.severity)) ? 1 : 0;
}
