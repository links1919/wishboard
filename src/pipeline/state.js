// state.json：流水线进度。进度只记在磁盘上——会话中断、上下文清空后，再运行 wish next 就能接着做。
//
// 规则（全部由工具执行，模型不要手改 state.json）：
//   - 当前步骤 = 按顺序第一个“适用于当前档位、且还没有通过”的步骤；
//   - 检查通过：这一步记为 passed，记下产出文件的哈希；
//   - 完成分两级：verify 通过 → verified = { at, hashes }（spec.json、design.json、geometry.json、project/ 的哈希）；
//     export 通过、且这些哈希仍与 verified 一致 → done = true。verify 之后这些文件又被改过：清掉 verified，
//     记 verify_stale，status 和 next 都提示“已校验，但之后文件有改动，需要重新 verify”，第 9、10 步重做；
//   - 检查不通过：尝试次数和连续失败次数各加 1；后面已通过的步骤作废（回到 pending）；
//   - 已通过步骤的产出文件被改过（哈希变了），且当前步骤不负责这个文件：从负责它的最早一步重来；
//   - 换档位：不适用的步骤记为 skipped；与档位有关的步骤（从 floorplan 起）已通过的作废。
import fs from 'node:fs';
import path from 'node:path';
import { InputError, displayPath } from '../lint/load.js';
import { STEPS, STEP_IDS, getStep, applicable, filesOf, checkLevel, DEFAULT_LEVEL } from './steps.js';
import { readJsonFile, writeJsonFile, fileHash, treeHash, readText } from './files.js';

export const STATE_FILE = 'state.json';
export const WISH_FILE = 'wish.txt';
export const FAIL_LIMIT = 3;
const LEVEL_SENSITIVE_FROM = 'floorplan';
const HISTORY_MAX = 200;

const iso = (now) => (now ? new Date(now) : new Date()).toISOString();

/** verified 记录哪些文件的哈希：存在的才记；project/ 按整个目录算。 */
export const VERIFIED_FILES = ['spec.json', 'route-plan.json', 'design.json', 'geometry.json', 'project/'];
export const VERIFY_STALE_TEXT = '已校验，但之后文件有改动，需要重新 verify';

export function verifiedHashes(work) {
  const out = {};
  for (const f of VERIFIED_FILES) {
    const h = f.endsWith('/') ? treeHash(path.join(work, f.slice(0, -1))) : fileHash(path.join(work, f));
    if (h) out[f] = h;
  }
  return out;
}

/** 与 verified 记录相比改动过的文件（新增、删除、内容变了）。 */
export function changedSinceVerified(work, verified) {
  const now = verifiedHashes(work);
  const keys = new Set([...Object.keys(verified.hashes || {}), ...Object.keys(now)]);
  return [...keys].filter((k) => (verified.hashes || {})[k] !== now[k]).sort();
}

function blankStep() {
  return { status: 'pending', attempts: 0, failures: 0, last: null, passed_at: null };
}

export function newState({ level = DEFAULT_LEVEL, now } = {}) {
  checkLevel(level);
  const at = iso(now);
  const state = {
    schema: 'wishboard-state/1',
    level,
    current: 'spec',
    done: false,
    created_at: at,
    updated_at: at,
    steps: Object.fromEntries(STEPS.map((s) => [s.id, blankStep()])),
    files: {},
    history: [{ at, event: 'init', detail: `档位 ${level}` }]
  };
  applyLevel(state);
  state.current = deriveCurrent(state);
  return state;
}

/** 创建工作目录：wish.txt、state.json、reports/。 */
export function initWork(work, { wish, level = DEFAULT_LEVEL, now } = {}) {
  checkLevel(level);
  if (typeof wish !== 'string' || !wish.trim()) throw new InputError('愿望不能为空：用 --wish "一句话" 或 --wish-file <文件>');
  const stateFile = path.join(work, STATE_FILE);
  if (fs.existsSync(stateFile)) throw new InputError(`${displayPath(work)} 已经初始化过（有 state.json）：用 wish next 继续，或换一个目录`);
  fs.mkdirSync(path.join(work, 'reports'), { recursive: true });
  const wishFile = path.join(work, WISH_FILE);
  const text = `${wish.trim()}\n`;
  if (fs.existsSync(wishFile) && readText(wishFile) !== text) throw new InputError(`${displayPath(wishFile)} 已存在且内容不同；请换一个目录`);
  fs.writeFileSync(wishFile, text, 'utf8');
  const state = newState({ level, now });
  saveState(work, state);
  return state;
}

export function loadState(work) {
  const r = readJsonFile(path.join(work, STATE_FILE));
  if (!r.ok && r.missing) throw new InputError(`${displayPath(work)} 不是 WishBoard 工作目录（没有 state.json）：先运行 wish init`);
  if (!r.ok) throw new InputError(`state.json 不是合法的 JSON（第 ${r.parse.line} 行第 ${r.parse.col} 列）。state.json 由工具维护，不要手改`);
  const s = r.data;
  if (!s || s.schema !== 'wishboard-state/1' || !s.steps || typeof s.steps !== 'object') {
    throw new InputError('state.json 格式不对（schema 应为 wishboard-state/1）。state.json 由工具维护，不要手改');
  }
  checkLevel(s.level);
  for (const id of STEP_IDS) if (!s.steps[id]) s.steps[id] = blankStep();
  s.files = s.files || {};
  s.history = s.history || [];
  return s;
}

export function saveState(work, state, now) {
  state.current = deriveCurrent(state);
  state.updated_at = iso(now);
  if (state.history.length > HISTORY_MAX) state.history = state.history.slice(-HISTORY_MAX);
  writeJsonFile(path.join(work, STATE_FILE), state);
}

export function readWish(work) {
  const f = path.join(work, WISH_FILE);
  if (!fs.existsSync(f)) throw new InputError(`缺少 ${WISH_FILE}：先运行 wish init`);
  return readText(f).trim();
}

export function deriveCurrent(state) {
  for (const s of STEPS) {
    if (!applicable(s, state.level)) continue;
    const st = state.steps[s.id].status;
    if (st !== 'passed' && st !== 'skipped') return s.id;
  }
  return null;
}

export const indexOf = (id) => (id === null ? STEPS.length : STEP_IDS.indexOf(id));

function log(state, entry, now) {
  state.history.push({ at: iso(now), ...entry });
}

/** 把 fromIndex 及之后已通过的步骤作废。 */
function invalidateFrom(state, fromIndex, reason) {
  const hit = [];
  for (let i = fromIndex; i < STEPS.length; i += 1) {
    const rec = state.steps[STEPS[i].id];
    if (rec.status === 'passed') {
      rec.status = 'pending';
      rec.stale_reason = reason;
      hit.push(STEPS[i].id);
    }
  }
  if (hit.length || fromIndex <= indexOf('verify')) state.done = false;
  if (fromIndex <= indexOf('verify') && state.verified) delete state.verified;
  return hit;
}

function applyLevel(state) {
  for (const s of STEPS) {
    const rec = state.steps[s.id];
    if (!applicable(s, state.level)) rec.status = 'skipped';
    else if (rec.status === 'skipped') rec.status = 'pending';
  }
}

/**
 * 检查已通过步骤的产出文件有没有被改过。改过的，从负责这个文件的最早一步重来。
 * 当前步骤自己负责的文件不算（这一步本来就在改它，例如 confirm 会改 spec.json）。
 * @returns {string[]} 给模型看的说明
 */
export function reconcile(work, state, now) {
  const notes = [];
  if (state.verified) {
    const changed = changedSinceVerified(work, state.verified);
    if (changed.length) {
      const reason = `${VERIFY_STALE_TEXT}（改动：${changed.join('、')}）`;
      delete state.verified;
      state.verify_stale = { at: iso(now), files: changed };
      const hit = invalidateFrom(state, indexOf('verify'), reason);
      log(state, { event: 'reset', step: 'verify', detail: `${reason}${hit.length ? `；作废：${hit.join('、')}` : ''}` }, now);
    }
  }
  for (const [file, rec] of Object.entries(state.files)) {
    const current = deriveCurrent(state);
    const curStep = current ? getStep(current) : null;
    if (curStep && filesOf(curStep, state.level).includes(file)) continue;
    const h = fileHash(path.join(work, file));
    if (h === rec.hash) continue;
    const owner = STEPS.find((s) => applicable(s, state.level) && filesOf(s, state.level).includes(file));
    delete state.files[file];
    if (!owner || indexOf(owner.id) >= indexOf(current)) continue;
    const reason = `${file} 在通过检查后被${h ? '改过' : '删除'}`;
    const hit = invalidateFrom(state, indexOf(owner.id), reason);
    log(state, { event: 'reset', step: owner.id, detail: `${reason}；作废：${hit.join('、')}` }, now);
    notes.push(`${reason}，回到第 ${owner.n} 步 ${owner.id} 重新检查（作废：${hit.join('、')}）`);
  }
  // route-plan.json 是可选规划文件：若第 7 步通过时它尚不存在，事后新建它也要触发第 7 步及后续作废
  const curAfter = deriveCurrent(state);
  if (state.steps.route && state.steps.route.status === 'passed' && !state.files['route-plan.json']) {
    const planHash = fileHash(path.join(work, 'route-plan.json'));
    if (planHash && indexOf('route') < indexOf(curAfter)) {
      const reason = 'route-plan.json 在第 7 步通过后被新增';
      const hit = invalidateFrom(state, indexOf('route'), reason);
      log(state, { event: 'reset', step: 'route', detail: `${reason}；作废：${hit.join('、')}` }, now);
      notes.push(`${reason}，回到第 7 步 route 重新检查（作废：${hit.join('、')}）`);
    }
  }
  state.current = deriveCurrent(state);
  return notes;
}

/**
 * 记录一次检查的结果，并推进或回退流水线。
 * @param {{ok: boolean, errors?: number, warnings?: number, codes?: string[]}} result
 */
export function recordResult(work, state, stepId, result, now) {
  const step = getStep(stepId);
  const rec = state.steps[stepId];
  const at = iso(now);
  rec.attempts += 1;
  rec.last = { at, ok: !!result.ok, errors: result.errors || 0, warnings: result.warnings || 0, codes: (result.codes || []).slice(0, 12) };
  if (result.ok) {
    rec.status = 'passed';
    rec.failures = 0;
    rec.passed_at = at;
    delete rec.stale_reason;
    for (const f of filesOf(step, state.level)) {
      const h = fileHash(path.join(work, f));
      if (h) state.files[f] = { hash: h, by: stepId, at };
    }
    if (stepId === 'verify') {
      state.verified = { at, hashes: verifiedHashes(work) };
      delete state.verify_stale;
      state.done = false;
    }
    if (stepId === 'export') {
      const same = state.verified && changedSinceVerified(work, state.verified).length === 0;
      state.done = !!same;
      if (same) state.done_at = at;
    }
  } else {
    rec.status = 'failed';
    rec.failures += 1;
    const hit = invalidateFrom(state, indexOf(stepId) + 1, `第 ${step.n} 步 ${stepId} 重新检查未通过`);
    if (stepId === 'verify') { state.done = false; delete state.verified; }
    if (hit.length) log(state, { event: 'reset', step: stepId, detail: `作废：${hit.join('、')}` }, now);
  }
  log(state, { event: 'check', step: stepId, ok: !!result.ok, detail: `${rec.last.errors} 个错误，${rec.last.warnings} 个提醒` }, now);
  state.current = deriveCurrent(state);
  return state;
}

/**
 * 换档位。在历史里记一条 { event: 'level', from, to, reason, at }。返回说明。
 * @param {{reason?: string, now?: any}} [opts]
 */
export function setLevel(state, level, { reason, now } = {}) {
  checkLevel(level);
  if (level === state.level) return [`档位已经是 ${level}`];
  const from = state.level;
  state.level = level;
  applyLevel(state);
  const hit = invalidateFrom(state, indexOf(LEVEL_SENSITIVE_FROM), `档位由 ${from} 改为 ${level}`);
  for (const s of STEPS) state.steps[s.id].failures = 0;
  const why = reason && String(reason).trim() ? String(reason).trim() : '未说明';
  log(state, { event: 'level', from, to: level, reason: why, detail: `${from} → ${level}（原因：${why}）${hit.length ? `；作废：${hit.join('、')}` : ''}` }, now);
  state.current = deriveCurrent(state);
  return [`档位 ${from} → ${level}`].concat(hit.length ? [`与档位有关、已作废需重做的步骤：${hit.join('、')}`] : []);
}
