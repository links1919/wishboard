// spec.json 里“还没处理的问题”：既没有回答（answers 里没有），也没有按默认值处理（assumptions 里没有 A-<问题 id>）。
// confirm 步骤的检查和 wish next 的步骤卡都用这一份判断。

export const defaultAssumptionId = (qid) => `A-${qid}`;

export function isAnswered(spec, q) {
  const answers = spec && spec.answers && typeof spec.answers === 'object' ? spec.answers : {};
  return Object.prototype.hasOwnProperty.call(answers, q.id) && answers[q.id] !== undefined;
}

export function isDefaulted(spec, q) {
  const list = Array.isArray(spec && spec.assumptions) ? spec.assumptions : [];
  return list.some((a) => a && a.id === defaultAssumptionId(q.id));
}

export function pendingQuestions(spec) {
  const qs = Array.isArray(spec && spec.questions) ? spec.questions : [];
  return qs.filter((q) => q && q.id && !isAnswered(spec, q) && !isDefaulted(spec, q));
}

export function formatDefault(v) {
  if (v === null || v === undefined) return '无（不设）';
  if (typeof v === 'string') return v;
  return JSON.stringify(v);
}

/** 一行一个问题，给用户看的格式。 */
export function questionLine(q) {
  const opts = Array.isArray(q.options) && q.options.length ? ` 可选：${q.options.map((o) => `${o.id} ${o.text}`).join('；')}` : '';
  const def = q.kind === 'conflict' ? '（需要用户决定，不能用默认值）' : `（默认：${formatDefault(q.default)}）`;
  return `${q.id}：${q.q}${opts}${def}`;
}
