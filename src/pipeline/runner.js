// 一次 wish check：找到这一步的实现，运行它，把结果记进 state.json。
// 每一步的实现是 src/pipeline/impl/<步骤 id>.js，导出 check(ctx)（模型写文件的步骤）或 run(ctx)（工具步骤，运行后自检）。
// 文件不存在就是“尚未实现”：wish next 会如实提示由哪个任务实现。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { InputError } from '../lint/load.js';
import { getStep, applicable } from './steps.js';
import { loadState, saveState, reconcile, recordResult, indexOf } from './state.js';
import { errorsOf, warningsOf } from './issues.js';

export const IMPL_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'impl');

export function isImplemented(stepId) {
  return fs.existsSync(path.join(IMPL_DIR, `${stepId}.js`));
}

export async function loadImpl(stepId) {
  if (!isImplemented(stepId)) return null;
  return import(pathToFileURL(path.join(IMPL_DIR, `${stepId}.js`)).href);
}

/**
 * @param {string} work 工作目录
 * @param {object} o
 * @param {string} [o.step] 要检查的步骤，默认当前步骤
 * @param {boolean} [o.assumeDefaults] confirm 步骤：没人可问时用默认值
 * @param {object} [o.impls] 测试用：{ 步骤 id: { check(ctx) } }，代替 impl/ 下的实现
 * @param {object} [o.extra] 传给实现的其他参数（例如 verify 的 project）
 */
export async function runCheck(work, { step, assumeDefaults = false, impls = null, extra = {}, now } = {}) {
  const state = loadState(work);
  const notes = reconcile(work, state, now);
  const current = state.current;
  if (!step && current === null) {
    saveState(work, state, now);
    return { state, notes, allDone: true };
  }
  const target = step || current;
  const def = getStep(target);
  if (indexOf(target) > indexOf(current)) {
    const cur = getStep(current);
    saveState(work, state, now);
    throw new InputError(`第 ${cur.n} 步 ${cur.id} 还没有通过，不能检查后面的第 ${def.n} 步 ${def.id}。先运行 wish next 看当前步骤`);
  }
  if (!applicable(def, state.level)) {
    saveState(work, state, now);
    throw new InputError(`第 ${def.n} 步 ${def.id} 在档位 ${state.level} 下跳过，不需要检查`);
  }
  const impl = impls ? impls[target] : await loadImpl(target);
  const fn = impl && (impl.check || impl.run);
  if (!fn) {
    saveState(work, state, now);
    return { state, notes, step: def, notImplemented: true };
  }
  const result = await fn({ work, state, level: state.level, step: def, assumeDefaults, now, ...extra });
  // 实现返回 stop（例如第 8、10 步找不到客户端）：这一步做不了，但不是模型的错，不记检查结果、不算失败
  if (result && result.stop) {
    saveState(work, state, now);
    return { state, notes, step: def, stopped: result.stop, result: { ...result, issues: result.issues || [] } };
  }
  const issues = result.issues || [];
  const ok = result.ok !== undefined ? !!result.ok : errorsOf(issues).length === 0;
  const codes = [...new Set(errorsOf(issues).map((i) => i.code))];
  recordResult(work, state, target, { ok, errors: errorsOf(issues).length, warnings: warningsOf(issues).length, codes }, now);
  saveState(work, state, now);
  return { state, notes, step: def, ok, result: { ...result, issues } };
}
