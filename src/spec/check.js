// 第 1 步 spec 的验收：格式校验 + 一致性规则。
// 工具会直接改 spec.json 的三处地方（都会在结果里说明）：
//   1. wish 与 wish.txt 不一致时改回用户原话；
//   2. 一致性规则要求的问题（例如成本 Q-COST、矛盾问题）追加到 questions；
//   3. 检测到的矛盾写进 conflicts（source 为 "wish check"），复查时不再触发的标为已解决。
import path from 'node:path';
import { validateWith } from '../schema/index.js';
import { readJsonFile, writeJsonFile } from '../pipeline/files.js';
import { issue } from '../pipeline/issues.js';
import { runConsistency } from './consistency.js';

export const TOOL = 'wish check';

const arr = (v) => (Array.isArray(v) ? v : []);
const safeId = (s) => String(s).replace(/[^A-Za-z0-9_-]/g, '_');

/** 读 spec.json；读不了时返回 issues。prefix 用于区分步骤（SPEC 或 CONF）。 */
export function readSpec(work, prefix = 'SPEC') {
  const file = path.join(work, 'spec.json');
  const r = readJsonFile(file);
  if (r.ok) {
    if (!r.data || typeof r.data !== 'object' || Array.isArray(r.data)) {
      return { issues: [issue(`${prefix}-F02`, 'error', 'spec.json', '顶层必须是一个对象 { ... }', '按 wish schema spec 的字段表重写')] };
    }
    return { spec: r.data, file };
  }
  if (r.missing) return { issues: [issue(`${prefix}-F01`, 'error', 'spec.json', '文件不存在', '按步骤卡写出 spec.json，再运行 check')] };
  return { issues: [issue(`${prefix}-F02`, 'error', `spec.json 第 ${r.parse.line} 行第 ${r.parse.col} 列`, `不是合法的 JSON：${r.parse.msg}`,
    '检查这一行附近：多余或缺少的逗号、没配对的括号、中文引号“”、注释（JSON 不允许注释）')] };
}

function duplicateIds(spec) {
  const out = [];
  for (const key of ['functions', 'interfaces', 'constraints', 'assumptions', 'questions', 'conflicts']) {
    const seen = new Map();
    arr(spec[key]).forEach((x, i) => {
      if (!x || typeof x.id !== 'string') return;
      if (seen.has(x.id)) out.push(issue('SPEC-S02', 'error', `${key}[${i}].id`, `编号 ${x.id} 与 ${key}[${seen.get(x.id)}] 重复`, '每个编号只能用一次，改成不重复的编号'));
      else seen.set(x.id, i);
    });
  }
  const rails = new Map();
  arr(spec.power && spec.power.rails).forEach((r, i) => {
    if (!r || typeof r.name !== 'string') return;
    if (rails.has(r.name)) out.push(issue('SPEC-S02', 'error', `power.rails[${i}].name`, `电源轨 ${r.name} 写了两次`, '合并成一条'));
    else rails.set(r.name, i);
  });
  return out;
}

/**
 * 在内存中检查并补全一份规格（不读写文件）。
 * @returns {{issues: object[], notes: string[], changed: boolean, schemaOk: boolean}}
 */
export function checkSpecObject(spec, { wishText = null } = {}) {
  const issues = [];
  const notes = [];
  let changed = false;

  if (wishText !== null && typeof spec.wish === 'string' && spec.wish.trim() !== wishText.trim()) {
    spec.wish = wishText.trim();
    changed = true;
    notes.push('wish 与 wish.txt 不一致，工具已改回用户原话');
  } else if (wishText !== null && spec.wish === undefined) {
    spec.wish = wishText.trim();
    changed = true;
    notes.push('缺少 wish，工具已从 wish.txt 补上用户原话');
  }

  const schemaErrors = validateWith('spec', spec);
  for (const e of schemaErrors) issues.push(issue('SPEC-S01', 'error', e.path || '（根）', e.msg, e.fix || null));
  if (schemaErrors.length) {
    notes.push(`格式错误 ${schemaErrors.length} 处，先改格式；一致性规则在格式正确后才运行`);
    return { issues, notes, changed, schemaOk: false };
  }
  issues.push(...duplicateIds(spec));

  const findings = runConsistency(spec);
  const triggered = new Set();
  spec.questions = arr(spec.questions);
  spec.conflicts = arr(spec.conflicts);
  for (const f of findings) {
    issues.push(issue(f.rule, f.level, f.where, f.msg, f.fix || null));
    if (f.conflict) {
      const id = `C${f.rule.slice(-2)}-${safeId(f.conflict.subject)}`;
      triggered.add(id);
      const existing = spec.conflicts.find((c) => c.id === id);
      if (!existing) {
        spec.conflicts.push({ id, rule: f.rule, text: f.conflict.text, resolved: false, source: TOOL });
        notes.push(`工具已把矛盾 ${id} 写进 conflicts`);
        changed = true;
      } else if (existing.resolved) {
        existing.resolved = false;
        delete existing.resolution;
        changed = true;
      }
    }
    if (f.question) {
      const q = f.question;
      const dup = spec.questions.some((x) => x && (x.id === q.id || (q.field && x.field === q.field)));
      if (!dup) {
        const entry = { id: q.id, q: q.q, ...(q.field ? { field: q.field } : {}), default: q.default,
          ...(q.options ? { options: q.options } : {}), ...(q.kind ? { kind: q.kind } : {}),
          ...(f.conflict ? { about: `C${f.rule.slice(-2)}-${safeId(f.conflict.subject)}` } : {}), added_by: TOOL };
        spec.questions.push(entry);
        notes.push(`工具已在 questions 里加入 ${q.id}${q.kind === 'conflict' ? '（矛盾，必须问用户）' : ''}`);
        changed = true;
      }
    }
  }
  // 工具记下的矛盾，复查时不再触发：标为已解决
  for (const c of spec.conflicts) {
    if (c && c.source === TOOL && !c.resolved && !triggered.has(c.id)) {
      c.resolved = true;
      c.resolution = '复查时规则不再触发（spec 已按回答修改）';
      notes.push(`矛盾 ${c.id} 已不再触发，工具标为已解决`);
      changed = true;
    }
  }
  // 模型自己记下、还没解决的矛盾
  spec.conflicts.forEach((c, i) => {
    if (c && c.source !== TOOL && c.resolved !== true) {
      issues.push(issue('SPEC-C00', 'error', `conflicts[${i}]（${c.id}）`, `矛盾还没有解决：${c.text}`,
        '把它写成一个问题（kind: "conflict"）问用户，按回答修改 spec，再把 resolved 改成 true 并写 resolution'));
    }
  });
  if (!spec.conflicts.length) delete spec.conflicts;
  return { issues, notes, changed, schemaOk: true };
}

/** 第 1 步：读 spec.json，检查，把工具补的内容写回。 */
export function checkSpecFile(work, { wishText = null } = {}) {
  const r = readSpec(work);
  if (!r.spec) return { issues: r.issues, notes: [] };
  const res = checkSpecObject(r.spec, { wishText });
  if (res.changed) {
    writeJsonFile(r.file, r.spec);
    res.notes.push('spec.json 已由工具更新（见上面几条说明），不要删掉工具加的内容');
  }
  return { ...res, spec: r.spec };
}
