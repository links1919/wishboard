// 流水线状态机：正常推进、失败计数、连续 3 次失败后的降级建议、断点续跑、文件改动后回退、换档位。
// 这里用注入的假实现（impls），不依赖规格、架构等具体步骤的实现。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initWork, loadState, saveState, reconcile, setLevel } from '../src/pipeline/state.js';
import { runCheck } from '../src/pipeline/runner.js';
import { renderNext } from '../src/pipeline/cards.js';
import { issue } from '../src/pipeline/issues.js';

const tmpWork = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-state-'));
  return path.join(dir, 'work');
};
const pass = { check: () => ({ issues: [issue('X-INFO', 'info', 'a', '说明')] }) };
const fail = { check: () => ({ issues: [issue('X-001', 'error', 'spec.json', '错了', '改对')] }) };
const all = (impl) => ({ spec: impl, confirm: impl, architecture: impl });
const write = (work, f, data) => fs.writeFileSync(path.join(work, f), JSON.stringify(data));

test('init：创建 wish.txt、state.json、reports/，当前步骤为 spec，默认 L2', () => {
  const work = tmpWork();
  const s = initWork(work, { wish: '  做一块呼吸灯  ' });
  assert.equal(fs.readFileSync(path.join(work, 'wish.txt'), 'utf8'), '做一块呼吸灯\n');
  assert.ok(fs.existsSync(path.join(work, 'reports')));
  assert.equal(s.current, 'spec');
  assert.equal(s.level, 'L2');
  assert.equal(s.steps.floorplan.status, 'pending');
  assert.throws(() => initWork(work, { wish: 'x' }), /已经初始化过/);
  assert.throws(() => initWork(tmpWork(), { wish: ' ' }), /愿望不能为空/);
  assert.throws(() => initWork(tmpWork(), { wish: 'x', level: 'L4' }), /档位只能是/);
});

test('L1：floorplan 记为跳过', () => {
  const s = initWork(tmpWork(), { wish: 'x', level: 'L1' });
  assert.equal(s.steps.floorplan.status, 'skipped');
});

test('正常推进：通过后进入下一步，记录尝试次数和产出文件哈希', async () => {
  const work = tmpWork();
  initWork(work, { wish: 'x' });
  write(work, 'spec.json', { a: 1 });
  const r = await runCheck(work, { impls: all(pass) });
  assert.equal(r.ok, true);
  const s = loadState(work);
  assert.equal(s.current, 'confirm');
  assert.equal(s.steps.spec.status, 'passed');
  assert.equal(s.steps.spec.attempts, 1);
  assert.ok(s.files['spec.json'].hash);
  assert.equal(s.history.at(-1).event, 'check');
});

test('校验失败：尝试次数和连续失败次数各加 1，当前步骤不变；通过后连续失败清零', async () => {
  const work = tmpWork();
  initWork(work, { wish: 'x' });
  const r = await runCheck(work, { impls: all(fail) });
  assert.equal(r.ok, false);
  let s = loadState(work);
  assert.equal(s.current, 'spec');
  assert.equal(s.steps.spec.status, 'failed');
  assert.deepEqual([s.steps.spec.attempts, s.steps.spec.failures], [1, 1]);
  assert.deepEqual(s.steps.spec.last.codes, ['X-001']);
  await runCheck(work, { impls: all(fail) });
  s = loadState(work);
  assert.deepEqual([s.steps.spec.attempts, s.steps.spec.failures], [2, 2]);
  await runCheck(work, { impls: all(pass) });
  s = loadState(work);
  assert.deepEqual([s.steps.spec.attempts, s.steps.spec.failures, s.current], [3, 0, 'confirm']);
});

test('连续 3 次失败：L2 二选一（降一级或询问用户）；L1 已是最低档，只有“下一步：询问用户”，标题与选项数一致', async () => {
  const work = tmpWork();
  initWork(work, { wish: 'x' });
  for (let i = 0; i < 2; i += 1) await runCheck(work, { impls: all(fail) });
  let card = renderNext(work, loadState(work), { implemented: () => true });
  assert.doesNotMatch(card, /连续/);
  assert.match(card, /上次检查：不通过（1 个错误：X-001）/);
  await runCheck(work, { impls: all(fail) });
  card = renderNext(work, loadState(work), { implemented: () => true });
  assert.match(card, /已连续 3 次不通过/);
  assert.match(card, /不要再猜，二选一：/);
  assert.match(card, /① 从 L2 降一级：node .*level --work .* L1 --reason "第 1 步连续 3 次不通过"/);
  assert.match(card, /② 把 check 的错误原文发给用户/);
  assert.doesNotMatch(card, /③/);

  const w1 = tmpWork();
  initWork(w1, { wish: 'x', level: 'L1' });
  for (let i = 0; i < 3; i += 1) await runCheck(w1, { impls: all(fail) });
  const c1 = renderNext(w1, loadState(w1), { implemented: () => true });
  assert.doesNotMatch(c1, /降一级|二选一|①/);
  assert.match(c1, /已连续 3 次不通过。不要再猜，下一步：把 check 的错误原文发给用户，问用户怎么办（L1 已是最低档，不能再降）/);
});

test('断点续跑：进度只在磁盘上，重新读取 state.json 后从同一步继续', async () => {
  const work = tmpWork();
  initWork(work, { wish: 'x' });
  write(work, 'spec.json', { a: 1 });
  await runCheck(work, { impls: all(pass) });
  await runCheck(work, { impls: all(pass) });
  // 模拟会话中断：只剩磁盘上的文件
  const s = loadState(work);
  assert.equal(s.current, 'architecture');
  const card = renderNext(work, s, { implemented: () => true });
  assert.match(card, /^WishBoard 第 3\/10 步：architecture/);
  assert.doesNotMatch(card, /现在停下/);
  // 已实现但前提不满足（blocked）：卡片让模型停下
  assert.match(renderNext(work, s, { implemented: () => true, blocked: '功能块库是空的' }), /现在停下：功能块库是空的。向用户报告“流水线停在第 3 步 architecture”/);
  // 尚未实现的步骤：如实提示，runCheck 不记尝试次数
  s.steps.architecture.status = 'passed';
  saveState(work, s);
  const r = await runCheck(work, { impls: {} });
  assert.equal(r.notImplemented, true);
  assert.equal(r.step.id, 'compose');
  assert.equal(loadState(work).steps.compose.attempts, 0);
  assert.match(renderNext(work, loadState(work), { implemented: () => false }), /尚未实现（任务 03b）/);
});

test('已通过步骤的产出文件被改过：从负责它的最早一步重来；当前步骤自己负责的文件不算', async () => {
  const work = tmpWork();
  initWork(work, { wish: 'x' });
  write(work, 'spec.json', { a: 1 });
  await runCheck(work, { impls: all(pass) }); // spec
  write(work, 'spec.json', { a: 1, answers: {} }); // confirm 本来就要改 spec.json
  let s = loadState(work);
  assert.deepEqual(reconcile(work, s), []);
  assert.equal(s.current, 'confirm');
  await runCheck(work, { impls: all(pass) }); // confirm
  write(work, 'spec.json', { a: 2 }); // 到了 architecture 再改 spec.json
  s = loadState(work);
  const notes = reconcile(work, s);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /spec.json 在通过检查后被改过，回到第 1 步 spec/);
  assert.equal(s.current, 'spec');
  assert.equal(s.steps.confirm.status, 'pending');
  assert.match(s.steps.confirm.stale_reason, /spec.json/);
});

test('不能跳步检查；重新检查前面的步骤失败时，后面已通过的步骤作废', async () => {
  const work = tmpWork();
  initWork(work, { wish: 'x' });
  await assert.rejects(runCheck(work, { step: 'architecture', impls: all(pass) }), /第 1 步 spec 还没有通过/);
  await runCheck(work, { impls: all(pass) });
  await runCheck(work, { impls: all(pass) });
  await runCheck(work, { step: 'spec', impls: all(fail) });
  const s = loadState(work);
  assert.equal(s.current, 'spec');
  assert.equal(s.steps.confirm.status, 'pending');
});

test('换档位：L2→L1 跳过 floorplan，与档位有关的已通过步骤作废；L1→L2 恢复 floorplan；历史里记旧档位、新档位、时间、原因', () => {
  const work = tmpWork();
  initWork(work, { wish: 'x' });
  const s = loadState(work);
  for (const id of ['spec', 'confirm', 'architecture', 'compose', 'floorplan']) s.steps[id].status = 'passed';
  s.steps.architecture.failures = 3;
  const notes = setLevel(s, 'L1', { reason: '第 3 步连续 3 次不通过', now: '2026-12-07T08:00:00Z' });
  const h = s.history.at(-1);
  assert.deepEqual([h.event, h.from, h.to, h.reason, h.at], ['level', 'L2', 'L1', '第 3 步连续 3 次不通过', '2026-12-07T08:00:00.000Z']);
  assert.equal(s.steps.floorplan.status, 'skipped');
  assert.equal(s.steps.compose.status, 'passed');
  assert.equal(s.steps.architecture.failures, 0);
  assert.equal(s.current, 'expand');
  assert.match(notes[0], /L2 → L1/);
  setLevel(s, 'L2');
  assert.equal(s.history.at(-1).reason, '未说明', '不写原因时记为“未说明”');
  assert.equal(s.steps.floorplan.status, 'pending');
  assert.equal(s.current, 'floorplan');
  assert.throws(() => setLevel(s, 'L9'), /档位只能是/);
});
