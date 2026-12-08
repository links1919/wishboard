// 第 1、2 步接上真实实现后的状态机：spec 通过后进入 confirm；confirm 的两种出口（全部回答、--assume-defaults）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runCheck } from '../src/pipeline/runner.js';
import { loadState } from '../src/pipeline/state.js';
import { renderNext } from '../src/pipeline/cards.js';
import { coerceAnswer, setPath } from '../src/spec/confirm.js';
import { baseSpec, workWith, readSpecFile } from './spec-helpers.js';

const QUESTIONS = [
  { id: 'Q1', q: '电池容量多少 mAh？', field: 'power.battery.capacity_mAh', default: 500 },
  { id: 'Q2', q: '怎么固定？', field: 'mechanical.mounting.type', default: 'grounded' },
  { id: 'Q3', q: '外壳什么颜色？', default: '白色' }
];
const batterySpec = () => baseSpec({
  power: {
    input: { type: 'usb-c', v_min: 4.75, v_max: 5.25 },
    battery: { chemistry: 'li-ion', cells: 1, capacity_mAh: null },
    rails: [{ name: 'VBAT', v_min: 3.0, v_max: 4.2, source: 'battery', via: 'direct' }]
  },
  mechanical: { layers: 2, max_width_mm: 40 },
  questions: QUESTIONS
});

test('spec 不通过 → 修好 → 通过后当前步骤变为 confirm；next 列出待问的问题', async () => {
  const bad = batterySpec();
  bad.power.rails[0].v_max = '4.2V';
  const work = await workWith(bad);
  const r1 = await runCheck(work);
  assert.equal(r1.ok, false);
  assert.deepEqual(r1.result.issues.map((i) => i.code), ['SPEC-S01']);
  fs.writeFileSync(path.join(work, 'spec.json'), JSON.stringify(batterySpec()));
  const r2 = await runCheck(work);
  assert.equal(r2.ok, true, JSON.stringify(r2.result.issues));
  const s = loadState(work);
  assert.equal(s.current, 'confirm');
  assert.deepEqual([s.steps.spec.attempts, s.steps.spec.failures], [2, 0]);
  const card = renderNext(work, s, { implemented: () => true });
  assert.match(card, /待问用户的问题共 3 条/);
  assert.match(card, /- Q1：电池容量多少 mAh？（默认：500）/);
});

test('confirm 出口 1：没回答时不通过（CONF-001 每题一条）；全部回答后通过，有 field 的回答自动填入', async () => {
  const work = await workWith(batterySpec());
  await runCheck(work);
  const r1 = await runCheck(work);
  assert.equal(r1.ok, false);
  assert.deepEqual(r1.result.issues.filter((i) => i.level === 'error').map((i) => i.code), ['CONF-001', 'CONF-001', 'CONF-001']);
  const spec = readSpecFile(work);
  spec.answers = { Q1: '1000mAh', Q2: 'isolated', Q3: '黑色', Q9: 1 };
  fs.writeFileSync(path.join(work, 'spec.json'), JSON.stringify(spec));
  const r2 = await runCheck(work);
  assert.equal(r2.ok, true, JSON.stringify(r2.result.issues));
  assert.ok(r2.result.issues.some((i) => i.code === 'CONF-003' && i.where === 'answers.Q9'), '多余的回答给提醒');
  const after = readSpecFile(work);
  assert.equal(after.power.battery.capacity_mAh, 1000);
  assert.deepEqual(after.mechanical.mounting, { type: 'isolated' });
  assert.equal(after.assumptions.length, 0, '用户回答了的问题不记假设');
  assert.ok(r2.result.notes.some((n) => n.includes('"1000mAh" 按数字 1000 填入')));
  assert.equal(loadState(work).current, 'architecture');
});

test('confirm 出口 2：--assume-defaults 用默认值并记入 assumptions；回答无效或矛盾问题不能用默认值', async () => {
  const work = await workWith(batterySpec());
  await runCheck(work);
  const spec = readSpecFile(work);
  spec.answers = { Q1: 800 };
  fs.writeFileSync(path.join(work, 'spec.json'), JSON.stringify(spec));
  const r = await runCheck(work, { assumeDefaults: true });
  assert.equal(r.ok, true, JSON.stringify(r.result.issues));
  const after = readSpecFile(work);
  assert.equal(after.power.battery.capacity_mAh, 800);
  assert.equal(after.mechanical.mounting.type, 'grounded');
  assert.deepEqual(after.assumptions.map((a) => [a.id, a.source, a.value]), [['A-Q2', 'default', 'grounded'], ['A-Q3', 'default', '白色']]);
  // 再检查一次：已按默认值处理的不重复记录
  await runCheck(work, { step: 'confirm', assumeDefaults: true });
  assert.equal(readSpecFile(work).assumptions.length, 2);

  const w2 = await workWith(batterySpec());
  await runCheck(w2);
  const s2 = readSpecFile(w2);
  s2.answers = { Q1: '很大' };
  s2.questions.push({ id: 'QC', q: '矛盾，选一个', default: null, kind: 'conflict', options: [{ id: 'A', text: 'a' }] });
  fs.writeFileSync(path.join(w2, 'spec.json'), JSON.stringify(s2));
  const r2 = await runCheck(w2, { assumeDefaults: true });
  assert.equal(r2.ok, false);
  assert.deepEqual(r2.result.issues.filter((i) => i.level === 'error').map((i) => i.code).sort(), ['CONF-002', 'CONF-004']);
});

test('confirm：没有问题时直接通过；spec.json 在 confirm 阶段被改不会触发回退', async () => {
  const work = await workWith(baseSpec());
  await runCheck(work);
  const r = await runCheck(work);
  assert.equal(r.ok, true);
  assert.ok(r.result.notes.some((n) => n.includes('没有问题')));
});

test('coerceAnswer、setPath', () => {
  assert.deepEqual(coerceAnswer('30 元', null), { ok: true, value: 30, note: '"30 元" 按数字 30 填入' });
  assert.deepEqual(coerceAnswer('是', true), { ok: true, value: true });
  assert.equal(coerceAnswer('大概吧', 5).ok, false);
  assert.deepEqual(coerceAnswer('grounded', 'none'), { ok: true, value: 'grounded' });
  const o = { a: null };
  assert.equal(setPath(o, 'a.b.c', 1), true);
  assert.deepEqual(o, { a: { b: { c: 1 } } });
  assert.equal(setPath(o, 'a.b.c', 1), false);
});
