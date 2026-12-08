// 用例回放：把 cases/<id>/golden/ 里存好的“模型产出”依次放进临时工作目录，逐步运行 wish check，
// 遇到工具步骤就由工具执行，遇到未实现的步骤或缺少 golden 文件就停下，最后与 expected.json 比较。
// 评委不需要模型就能复现每一步的检查结果。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { InputError } from '../lint/load.js';
import { initWork, loadState } from '../pipeline/state.js';
import { runCheck, isImplemented } from '../pipeline/runner.js';
import { getStep, actorOf, filesOf, DEFAULT_LEVEL } from '../pipeline/steps.js';
import { errorsOf, warningsOf } from '../pipeline/issues.js';
import { readJsonFile } from '../pipeline/files.js';
import { formatDefault } from '../pipeline/questions.js';

export const CASES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'cases');
const MAX_STEPS = 20;

/** 用例目录：环境变量 WISH_CASES_DIR 可以改（测试用），默认是仓库的 cases/。 */
export const casesDir = () => process.env.WISH_CASES_DIR || CASES_DIR;

export function listCases(dir = casesDir()) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(dir, d.name, 'wish.txt')))
    .map((d) => {
      const exp = readJsonFile(path.join(dir, d.name, 'expected.json'));
      return { id: d.name, dir: path.join(dir, d.name), title: exp.ok ? exp.data.title || '' : '', expected: exp.ok ? exp.data : null };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** 按完整 id 或前缀（如 "01"）找用例。 */
export function findCase(id, dir = casesDir()) {
  const all = listCases(dir);
  const exact = all.find((c) => c.id === id);
  if (exact) return exact;
  const pre = all.filter((c) => c.id.startsWith(`${id}-`) || c.id.startsWith(id));
  if (pre.length === 1) return pre[0];
  throw new InputError(pre.length ? `用例 ${id} 不唯一：${pre.map((c) => c.id).join('、')}` : `没有用例 ${id}；现有：${all.map((c) => c.id).join('、') || '（无）'}`);
}

/** 把 golden 的文件放进工作目录。confirm 步骤的回答可以放在 golden/answers.json，合并进 spec.answers。 */
function placeGolden(c, step, level, work) {
  const golden = path.join(c.dir, 'golden');
  if (step.id === 'confirm') {
    const ans = path.join(golden, 'answers.json');
    if (!fs.existsSync(ans)) return { placed: [] };
    const spec = JSON.parse(fs.readFileSync(path.join(work, 'spec.json'), 'utf8'));
    spec.answers = { ...(spec.answers || {}), ...JSON.parse(fs.readFileSync(ans, 'utf8')) };
    fs.writeFileSync(path.join(work, 'spec.json'), `${JSON.stringify(spec, null, 2)}\n`);
    return { placed: ['golden/answers.json → spec.json 的 answers'] };
  }
  const placed = [];
  const missing = [];
  for (const f of filesOf(step, level)) {
    const src = path.join(golden, f);
    if (!fs.existsSync(src)) { missing.push(f); continue; }
    fs.copyFileSync(src, path.join(work, f));
    placed.push(`golden/${f}`);
  }
  return { placed, missing };
}

/**
 * 回放一个用例。
 * @param {string} id 用例 id 或前缀
 * @param {{level?, keep?, now?, extra?, casesDir?}} o
 */
export async function replayCase(id, o = {}) {
  const c = findCase(id, o.casesDir);
  const exp = c.expected;
  if (!exp) throw new InputError(`用例 ${c.id} 缺少 expected.json 或格式有误`);
  const level = o.level || exp.level || DEFAULT_LEVEL;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `wish-case-${c.id.slice(0, 2)}-`));
  const work = path.join(root, 'work');
  const wish = fs.readFileSync(path.join(c.dir, 'wish.txt'), 'utf8').replace(/^﻿/, '');
  initWork(work, { wish, level, now: o.now });
  const steps = [];
  let stopped = null;
  let lastIssues = [];
  try {
    for (let guard = 0; guard < MAX_STEPS && !stopped; guard += 1) {
      const state = loadState(work);
      if (!state.current) { stopped = { step: null, reason: 'all-done', text: '全部步骤完成' }; break; }
      const step = getStep(state.current);
      if (!isImplemented(step.id)) {
        stopped = { step: step.id, n: step.n, reason: 'not-implemented', text: `尚未实现（${step.plannedIn || '未排期'}）` };
        break;
      }
      let placed = [];
      if (actorOf(step, level) !== 'tool') {
        const g = placeGolden(c, step, level, work);
        placed = g.placed;
        if (g.missing && g.missing.length) {
          const pend = exp.pending && exp.pending[step.id];
          stopped = pend
            ? { step: step.id, n: step.n, reason: 'pending', text: `待实现（${pend}）` }
            : { step: step.id, n: step.n, reason: 'no-golden', text: `golden 里没有 ${g.missing.join('、')}` };
          break;
        }
      }
      const assumeDefaults = step.id === 'confirm' && exp.confirm === 'assume-defaults';
      const r = await runCheck(work, { assumeDefaults, now: o.now, extra: o.extra || {} });
      const issues = r.result ? r.result.issues : [];
      lastIssues = issues;
      steps.push({
        step: step.id, n: step.n, ok: !!r.ok, placed, assumeDefaults,
        errors: errorsOf(issues).map((i) => i.code), warnings: warningsOf(issues).map((i) => i.code),
        notes: r.result ? r.result.notes || [] : []
      });
      if (!r.ok) stopped = { step: step.id, n: step.n, reason: 'check-failed', text: '检查不通过' };
    }
    const finalState = loadState(work);
    const spec = readJsonFile(path.join(work, 'spec.json'));
    const comparisons = compare(exp.replay || {}, { stopped, steps, lastIssues, spec: spec.ok ? spec.data : null, state: finalState });
    return {
      case: c.id, title: exp.title || '', level, wish: wish.trim(), work: o.keep ? work : null,
      steps, stopped, comparisons, ok: comparisons.every((x) => x.ok),
      questions: spec.ok ? (spec.data.questions || []) : []
    };
  } finally {
    if (!o.keep) fs.rmSync(root, { recursive: true, force: true });
  }
}

/** 与 expected.json 的 replay 段逐项比较。 */
export function compare(want, got) {
  const out = [];
  const add = (what, expected, actual, ok) => out.push({ what, expected, actual, ok });
  if (want.stop_at !== undefined) add('停在哪一步', want.stop_at, got.stopped ? got.stopped.step : null, (got.stopped ? got.stopped.step : null) === want.stop_at);
  if (want.reason !== undefined) add('停下的原因', want.reason, got.stopped ? got.stopped.reason : null, (got.stopped && got.stopped.reason) === want.reason);
  if (want.passed !== undefined) {
    const passed = got.steps.filter((s) => s.ok).map((s) => s.step);
    add('通过的步骤', want.passed.join('、') || '（无）', passed.join('、') || '（无）', JSON.stringify(passed) === JSON.stringify(want.passed));
  }
  if (want.errors_include) {
    const codes = errorsOf(got.lastIssues).map((i) => i.code);
    for (const code of want.errors_include) add(`最后一次检查报出 ${code}`, '有', codes.includes(code) ? '有' : `没有（实际：${codes.join('、') || '无'}）`, codes.includes(code));
  }
  if (want.questions_include) {
    const ids = got.spec ? (got.spec.questions || []).map((q) => q.id) : [];
    for (const q of want.questions_include) add(`spec.json 里有问题 ${q}`, '有', ids.includes(q) ? '有' : '没有', ids.includes(q));
  }
  if (want.conflicts_include) {
    const ids = got.spec ? (got.spec.conflicts || []).map((x) => x.id) : [];
    for (const q of want.conflicts_include) add(`spec.json 里记录了矛盾 ${q}`, '有', ids.includes(q) ? '有' : '没有', ids.includes(q));
  }
  if (want.assumptions_include) {
    const ids = got.spec ? (got.spec.assumptions || []).map((x) => x.id) : [];
    for (const q of want.assumptions_include) add(`spec.json 里记录了假设 ${q}`, '有', ids.includes(q) ? '有' : '没有', ids.includes(q));
  }
  if (want.done !== undefined) add('state.json 的 done', String(want.done), String(!!got.state.done), !!got.state.done === want.done);
  return out;
}

export function formatReplay(r) {
  const L = [`用例 ${r.case}${r.title ? `（${r.title}）` : ''}：回放，档位 ${r.level}`, `愿望：${r.wish}`];
  for (const s of r.steps) {
    const extra = [s.placed.length ? `放入 ${s.placed.join('、')}` : '', s.assumeDefaults ? '--assume-defaults' : ''].filter(Boolean).join('；');
    const tail = [s.errors.length ? `错误 ${s.errors.join('、')}` : '', s.warnings.length ? `提醒 ${s.warnings.join('、')}` : ''].filter(Boolean).join('；');
    L.push(`  ${s.ok ? '✓' : '✗'} 第 ${s.n} 步 ${s.step}：${s.ok ? '通过' : '不通过'}${tail ? `（${tail}）` : ''}${extra ? `　[${extra}]` : ''}`);
  }
  if (r.stopped && r.stopped.reason !== 'check-failed') L.push(`  ■ 停在第 ${r.stopped.n} 步 ${r.stopped.step}：${r.stopped.text}`);
  if (r.stopped && r.stopped.reason === 'check-failed') L.push(`  ■ 停在第 ${r.stopped.n} 步 ${r.stopped.step}：检查不通过`);
  const added = r.questions.filter((q) => q.added_by === 'wish check');
  if (added.length) {
    L.push('工具加入的问题（要问用户）：');
    for (const q of added) {
      L.push(`  - ${q.id}：${q.q}${q.kind === 'conflict' ? '（矛盾，必须由用户决定）' : `（默认：${formatDefault(q.default)}）`}`);
      for (const op of q.options || []) L.push(`      ${op.id}. ${op.text}`);
    }
  }
  L.push('与 expected.json 比较：');
  for (const c of r.comparisons) L.push(`  ${c.ok ? '✓' : '✗'} ${c.what}：预期 ${c.expected}，实际 ${c.actual}`);
  if (r.work) L.push(`工作目录已保留：${r.work.split(path.sep).join('/')}`);
  L.push(`结论：${r.ok ? '与预期一致' : '与预期不一致'}`);
  return L.join('\n');
}

