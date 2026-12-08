// 第 2 步 confirm 的验收。两种出口：
//   1. 每个问题都在 answers 里有回答 → 工具把有 field 的回答填进对应字段；
//   2. 加 --assume-defaults（评测时没人可问）→ 没回答的问题用默认值，并在 assumptions 里记一条 A-<问题 id>。
// 矛盾问题（kind: conflict）不能用默认值，必须由用户决定。
// 填完以后，整份规格再跑一遍第 1 步的全部检查。
import { writeJsonFile } from '../pipeline/files.js';
import { issue } from '../pipeline/issues.js';
import { isAnswered, pendingQuestions, defaultAssumptionId, formatDefault, questionLine } from '../pipeline/questions.js';
import { readSpec, checkSpecObject } from './check.js';

const arr = (v) => (Array.isArray(v) ? v : []);
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

export function getPath(obj, p) {
  return p.split('.').reduce((o, k) => (isObj(o) ? o[k] : undefined), obj);
}

export function setPath(obj, p, value) {
  const keys = p.split('.');
  let o = obj;
  for (let i = 0; i < keys.length - 1; i += 1) {
    if (!isObj(o[keys[i]])) o[keys[i]] = {};
    o = o[keys[i]];
  }
  const last = keys[keys.length - 1];
  if (JSON.stringify(o[last]) === JSON.stringify(value)) return false;
  o[last] = value;
  return true;
}

/**
 * 按字段现有值或默认值的类型理解回答：数字字段接受 "500"、"500mAh"、"30 元" 这类写法。
 * @returns {{ok: true, value: any, note?: string} | {ok: false, error: string}}
 */
export function coerceAnswer(answer, template) {
  if (typeof answer !== 'string') return { ok: true, value: answer };
  const s = answer.trim();
  const num = /^([+-]?\d+(?:\.\d+)?)\s*[^\d\s.]*$/.exec(s);
  if (typeof template === 'number' || (template === null && num)) {
    if (!num) return { ok: false, error: `应该是数字，收到 "${answer}"` };
    return { ok: true, value: Number(num[1]), note: s === num[1] ? null : `"${answer}" 按数字 ${num[1]} 填入` };
  }
  if (typeof template === 'boolean') {
    if (/^(true|yes|y|是|对|要|需要)$/i.test(s)) return { ok: true, value: true };
    if (/^(false|no|n|否|不|不要|不需要)$/i.test(s)) return { ok: true, value: false };
    return { ok: false, error: `应该是 是/否，收到 "${answer}"` };
  }
  return { ok: true, value: answer };
}

export function checkConfirmFile(work, { assumeDefaults = false, wishText = null } = {}) {
  const r = readSpec(work, 'CONF');
  if (!r.spec) return { issues: r.issues, notes: [] };
  const spec = r.spec;
  const issues = [];
  const notes = [];
  let changed = false;

  if (spec.answers !== undefined && !isObj(spec.answers)) {
    return { issues: [issue('CONF-S01', 'error', 'answers', 'answers 必须是对象：{ "Q1": 回答, ... }', '改成对象，键是问题 id')], notes };
  }
  const qs = arr(spec.questions).filter((q) => isObj(q) && q.id);
  const ids = new Set(qs.map((q) => q.id));
  for (const k of Object.keys(spec.answers || {})) {
    if (!ids.has(k)) issues.push(issue('CONF-003', 'warning', `answers.${k}`, `没有 id 为 ${k} 的问题，这个回答没有用处`, `检查拼写；问题 id 有：${[...ids].join('、') || '（无）'}`));
  }

  // 出口 1：把回答填进字段
  for (const q of qs) {
    if (!isAnswered(spec, q)) continue;
    const ans = spec.answers[q.id];
    if (q.kind === 'conflict') {
      notes.push(`矛盾问题 ${q.id} 已回答 ${JSON.stringify(ans)}：按回答修改 spec（工具不会自动改需求），复查会确认矛盾是否消失`);
      continue;
    }
    if (!q.field) continue;
    const cur = getPath(spec, q.field);
    const c = coerceAnswer(ans, typeof cur === 'number' || typeof cur === 'boolean' ? cur : q.default);
    if (!c.ok) {
      issues.push(issue('CONF-004', 'error', `answers.${q.id}`, `问题 ${q.id}（${q.q}）的回答${c.error}`, '改成合适类型的值，例如数字不要带引号'));
      continue;
    }
    if (setPath(spec, q.field, c.value)) {
      changed = true;
      notes.push(`${q.id} 的回答已填入 ${q.field}${c.note ? `（${c.note}）` : ''}`);
    }
  }

  // 出口 2：没回答的问题
  const pend = pendingQuestions(spec);
  if (pend.length && assumeDefaults) {
    spec.assumptions = arr(spec.assumptions);
    for (const q of pend) {
      if (q.kind === 'conflict') {
        issues.push(issue('CONF-002', 'error', `questions（${q.id}）`, `矛盾问题不能用默认值：${q.q}`,
          '必须把这个问题问用户，把回答写进 answers，再按回答修改 spec。没有人可问时，流水线只能停在这里'));
        continue;
      }
      if (q.field) setPath(spec, q.field, q.default);
      spec.assumptions.push({
        id: defaultAssumptionId(q.id),
        text: `未询问用户，按默认值处理：${q.q} → ${formatDefault(q.default)}`,
        ...(q.field ? { field: q.field } : {}),
        value: q.default === undefined ? null : q.default,
        source: 'default'
      });
      changed = true;
      notes.push(`${q.id} 没有回答，按默认值 ${formatDefault(q.default)} 处理，已记入 assumptions（${defaultAssumptionId(q.id)}）`);
    }
  } else if (pend.length) {
    for (const q of pend) {
      issues.push(issue('CONF-001', 'error', `questions（${q.id}）`, `还没有回答：${questionLine(q)}`,
        '把所有没回答的问题合成一条消息一次问用户，回答写进 answers；评测时没人可问，就加 --assume-defaults'));
    }
  }

  if (changed) writeJsonFile(r.file, spec);
  const sc = checkSpecObject(spec, { wishText });
  if (sc.changed) writeJsonFile(r.file, spec);
  if (changed || sc.changed) notes.push('spec.json 已由工具更新');
  if (!qs.length) notes.push('spec.json 里没有问题，确认步骤直接通过');
  return { issues: [...issues, ...sc.issues], notes: [...notes, ...sc.notes], spec };
}
