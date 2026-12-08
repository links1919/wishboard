// 检查结果中的“编号错误”：每条写明 编号、规则代码、位置、问题、修改建议。
// level：error（阻止通过）、warning（提醒，不阻止）、info（工具做了什么，仅告知）。

export function issue(code, level, where, msg, fix = null) {
  return { code, level, where: where || '（整个文件）', msg, fix };
}

export const errorsOf = (list) => list.filter((i) => i.level === 'error');
export const warningsOf = (list) => list.filter((i) => i.level === 'warning');

/** 按 错误 → 提醒 → 说明 排序并编号（E1、W1、I1）。 */
export function numberIssues(list) {
  const order = { error: 0, warning: 1, info: 2 };
  const sorted = [...list].sort((a, b) => order[a.level] - order[b.level]);
  const n = { error: 0, warning: 0, info: 0 };
  const prefix = { error: 'E', warning: 'W', info: 'I' };
  return sorted.map((i) => {
    n[i.level] += 1;
    return { no: `${prefix[i.level]}${n[i.level]}`, ...i };
  });
}

export function formatIssues(list) {
  const mark = { error: '✗', warning: '!', info: '·' };
  const lines = [];
  for (const i of numberIssues(list)) {
    lines.push(`${mark[i.level]} ${i.no} [${i.code}] 位置：${i.where}`);
    lines.push(`     问题：${i.msg}`);
    if (i.fix) lines.push(`     修改：${i.fix}`);
  }
  return lines;
}

export function summaryLine(list) {
  const e = errorsOf(list).length;
  const w = warningsOf(list).length;
  return e ? `结论：不通过（${e} 个错误，${w} 个提醒）` : `结论：通过（${w} 个提醒）`;
}
