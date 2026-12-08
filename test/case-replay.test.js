// 用例回放：用例 01 停在第 3 步之前；用例 04 在第 1 步查出矛盾。另测比较逻辑和“模型自己改掉矛盾”的情形。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listCases, findCase, replayCase, compare, formatReplay, CASES_DIR } from '../src/cases/replay.js';
import { runCheck } from '../src/pipeline/runner.js';
import { workWith, readSpecFile } from './spec-helpers.js';
import { questionLine } from '../src/pipeline/questions.js';

test('用例列表与按编号查找', () => {
  const ids = listCases().map((c) => c.id);
  assert.ok(ids.includes('01-555-breathing-typec') && ids.includes('04-conflict-boost'));
  assert.equal(findCase('01').id, '01-555-breathing-typec');
  assert.equal(findCase('04-conflict-boost').id, '04-conflict-boost');
  assert.throws(() => findCase('99'), /没有用例 99/);
});

test('用例 01：spec、confirm 通过，停在第 3 步 architecture（待任务 03b），与 expected.json 一致', async () => {
  const r = await replayCase('01');
  assert.equal(r.ok, true, formatReplay(r));
  assert.deepEqual(r.steps.map((s) => [s.step, s.ok]), [['spec', true], ['confirm', true]]);
  assert.deepEqual(r.stopped, { step: 'architecture', n: 3, reason: 'pending', text: '待实现（任务 03b：真正的功能块库与 golden/blocks.json）' });
  assert.equal(r.steps[1].assumeDefaults, true);
  assert.equal(r.work, null, '不加 --keep 时临时目录已删除');
  // 默认值的显示与 confirm 步骤卡一致（同一个格式化函数）：null 显示为“无（不设）”
  const text = formatReplay(r);
  assert.match(text, /Q-COST：.*（默认：无（不设））/);
  assert.doesNotMatch(text, /默认：null/);
  assert.match(questionLine({ id: 'Q-COST', q: '目标成本？', default: null }), /（默认：无（不设））/);
});

test('用例 01：L1 档同样停在第 3 步；--keep 保留工作目录', async () => {
  const r = await replayCase('01', { level: 'L1', keep: true });
  assert.equal(r.ok, true);
  assert.equal(r.level, 'L1');
  assert.ok(fs.existsSync(path.join(r.work, 'state.json')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(r.work, 'state.json'), 'utf8')).current, 'architecture');
  fs.rmSync(path.dirname(r.work), { recursive: true, force: true });
});

test('用例 04：第 1 步不通过，报 SPEC-C01，写入矛盾和必须由用户回答的选择题', async () => {
  const r = await replayCase('04');
  assert.equal(r.ok, true, formatReplay(r));
  assert.deepEqual(r.stopped, { step: 'spec', n: 1, reason: 'check-failed', text: '检查不通过' });
  assert.deepEqual(r.steps[0].errors, ['SPEC-C01']);
  const q = r.questions.find((x) => x.id === 'Q-C01-V12_OUT');
  assert.equal(q.kind, 'conflict');
  assert.equal(q.default, null);
  assert.deepEqual(q.options.map((o) => o.id), ['A', 'B', 'C', 'D']);
  assert.match(formatReplay(r), /结论：与预期一致/);
});

test('用例 04：模型不问用户、自己删掉约束时，第 1 步通过，但第 2 步矛盾题不能用默认值（CONF-002）', async () => {
  const golden = JSON.parse(fs.readFileSync(path.join(CASES_DIR, '04-conflict-boost', 'golden', 'spec.json'), 'utf8'));
  const work = await workWith(golden, { wish: golden.wish });
  assert.equal((await runCheck(work)).ok, false);
  const s = readSpecFile(work);
  s.constraints = [];
  s.functions.push({ id: 'boost', kind: 'boost', desc: '升压到 12 V' });
  s.power.rails.find((x) => x.name === 'V12_OUT').via = 'boost';
  fs.writeFileSync(path.join(work, 'spec.json'), JSON.stringify(s));
  const r1 = await runCheck(work);
  assert.equal(r1.ok, true, JSON.stringify(r1.result.issues));
  assert.equal(readSpecFile(work).conflicts[0].resolved, true);
  const r2 = await runCheck(work, { assumeDefaults: true });
  assert.equal(r2.ok, false);
  assert.ok(r2.result.issues.some((i) => i.code === 'CONF-002' && i.where.includes('Q-C01-V12_OUT')), JSON.stringify(r2.result.issues));
});

test('比较逻辑：不一致时逐项列出；缺少 golden 文件时停下并说明', async () => {
  const got = { stopped: { step: 'spec', reason: 'check-failed' }, steps: [{ step: 'spec', ok: false }], lastIssues: [{ code: 'SPEC-C04', level: 'error' }], spec: { questions: [] }, state: { done: false } };
  const c = compare({ stop_at: 'confirm', passed: ['spec'], errors_include: ['SPEC-C01'], questions_include: ['Q1'], done: false }, got);
  assert.deepEqual(c.map((x) => x.ok), [false, false, false, false, true]);
  assert.match(c[2].actual, /没有（实际：SPEC-C04）/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-cases-'));
  const cdir = path.join(dir, '09-no-golden');
  fs.mkdirSync(path.join(cdir, 'golden'), { recursive: true });
  fs.writeFileSync(path.join(cdir, 'wish.txt'), '做一块板');
  fs.writeFileSync(path.join(cdir, 'expected.json'), JSON.stringify({ version: 1, replay: { stop_at: 'spec', reason: 'no-golden' } }));
  const r = await replayCase('09', { casesDir: dir });
  assert.equal(r.ok, true);
  assert.equal(r.stopped.text, 'golden 里没有 spec.json');
});
